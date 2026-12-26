"use strict";
/*
 * 9–5 calendar backend (https://9-5.app).
 *
 *   GET /hours/mapkit-token                                -> { token } (ES256 Apple MapKit JS JWT)
 *   GET /hours/place?name=...&lat=...&lng=...&address=...  -> 30-day cached OSM -> HERE -> Google waterfall
 *   GET /hours/resolve?q=<name, address>                   -> { placeId }
 *   GET /hours/<id>.ics                                    -> text/calendar feed (OSM, HERE, or Google ID)
 */
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const HC = require("./hourscal");
const { TtlCache, getOrFetch, RateLimiter, DailyBudget } = require("./cache");
const {
    parseOsmOpeningHoursFull,
    formatOsmAddress,
    stripHereAddressPrefix,
    parseHereOpeningHours,
    parseUtcOffsetString,
    signMapKitToken,
    isCloudflareIp,
} = require("./providers");

const PLACES_API_KEY = defineSecret("PLACES_API_KEY");
const MAPKIT_PRIVATE_KEY = defineSecret("MAPKIT_PRIVATE_KEY");
const HERE_API_KEY = defineSecret("HERE_API_KEY");
const FETCH_TIMEOUT_MS = 7500;
const RESOLVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DETAILS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_DETAILS_TTL_MS = 10 * 60 * 1000; // Short transient memory cache only (Google Maps Platform ToS §3.2.3(b))
const PLACE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;
const HERE_ID_RE = /^here:[A-Za-z0-9:_-]{8,240}$/;
const OSM_ID_RE = /^osm-(node|way|relation)-(\d{1,18})$/;
const DETAILS_FIELDS = "id,displayName,formattedAddress,location,businessStatus,regularOpeningHours,timeZone,utcOffsetMinutes,googleMapsUri";

const ALLOWED_ORIGINS = new Set([
    "https://9-5.app",
    "https://www.9-5.app",
    "https://hours-calendar-516220.web.app",
    "https://hours-calendar-516220.firebaseapp.com",
    "https://cwmoriarty.com",
    "https://cwmoriarty.github.io",
    "https://www.google.com",
    "https://maps.google.com",
    "http://127.0.0.1:8791",
    "http://localhost:8791",
]);

const resolveCache = new TtlCache(1024);
const detailsCache = new TtlCache(1024);
const placeWaterfallCache = new TtlCache(2048);
const inFlightResolve = new Map();
const inFlightDetails = new Map();
const inFlightPlace = new Map();

const apiLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 45 });
const icsLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
const hereDailyBudget = new DailyBudget(460); // x3 maxInstances <= 1,380/day (~41k/mo -> <= $10/mo past 30k free)
const googleDailyBudget = new DailyBudget(10); // x3 maxInstances <= 30/day (<= 930/mo -> $0/mo inside 1k free tier)

function googleSearchUrl(name, address) {
    const q = [name, address].filter(Boolean).join(", ");
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q || "place")}`;
}

async function fetchJson(url, { method = "GET", headers = {}, body, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method,
            signal: controller.signal,
            headers,
            body,
        });
        if (!res.ok) {
            const err = new Error(`Upstream HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

// ---------- Tier 1: OpenStreetMap ($0) ----------

function foldLatinLigatures(s) {
    return s
        .replace(/ß/g, "ss")
        .replace(/æ/g, "ae")
        .replace(/œ/g, "oe")
        .replace(/ø/g, "o")
        .replace(/ł/g, "l")
        .replace(/đ/g, "d");
}

function nameTokens(s) {
    return foldLatinLigatures(
        String(s || "")
            .normalize("NFKD")
            .replace(/\p{M}+/gu, "")
            .toLowerCase(),
    )
        .replace(/['’`]/g, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .split(/\s+/)
        .filter((t) => t && t !== "the");
}

function nameMatches(candidate, query) {
    const ct = nameTokens(candidate);
    const qt = nameTokens(query);
    if (!ct.length || !qt.length) return false;
    const cs = ct.join("");
    const qs = qt.join("");
    if (cs === qs) return true;
    const cSet = new Set(ct);
    const qSet = new Set(qt);
    let overlap = 0;
    for (const t of qSet) {
        if (cSet.has(t)) overlap += 1;
    }
    if (overlap === 0) return false;
    // Dice similarity >= 0.75 prevents "The Cabot" from matching "The Cabot Lodge" (2/3 = 0.67)
    // while still allowing minor suffixes like "Atomic Cafe" vs "Atomic Cafe Beverly" (4/5 = 0.80).
    const dice = (2 * overlap) / (cSet.size + qSet.size);
    return dice >= 0.75;
}

const OVERPASS_ENDPOINTS = [
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass-api.de/api/interpreter",
];

async function raceOverpass(query, timeoutMs) {
    const controllers = [];
    const body = new URLSearchParams({ data: query }).toString();
    try {
        return await Promise.any(OVERPASS_ENDPOINTS.map(async (endpoint) => {
            const ctrl = new AbortController();
            controllers.push(ctrl);
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const res = await fetch(endpoint, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/x-www-form-urlencoded",
                        "User-Agent": "9-5.app/1.0 (+https://9-5.app)",
                    },
                    body,
                    signal: ctrl.signal,
                });
                if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
                return await res.json();
            } finally {
                clearTimeout(timer);
            }
        }));
    } finally {
        for (const c of controllers) {
            try { c.abort(); } catch { /* ignore */ }
        }
    }
}

async function lookupOsmPlace({ name, lat, lng }) {
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const query = `[out:json][timeout:2];nwr(around:60,${lat.toFixed(6)},${lng.toFixed(6)})["name"]["opening_hours"];out tags center 10;`;
    let data;
    try {
        data = await raceOverpass(query, 1200);
    } catch {
        return null;
    }
    const distSq = (el) => {
        const eLat = el.lat ?? el.center?.lat;
        const eLng = el.lon ?? el.center?.lon;
        if (!Number.isFinite(eLat) || !Number.isFinite(eLng)) return Infinity;
        return (eLat - lat) ** 2 + (eLng - lng) ** 2;
    };
    const elements = [...(data.elements || [])].sort((a, b) => distSq(a) - distSq(b));
    for (const el of elements) {
        const elName = el.tags?.name;
        if (!nameMatches(elName, name)) continue;
        const parsed = parseOsmOpeningHoursFull(el.tags?.opening_hours);
        if (!parsed) continue;
        const address = formatOsmAddress(el.tags);
        const osmId = `osm-${el.type || "node"}-${el.id}`;
        const eLat = el.lat ?? el.center?.lat;
        const eLng = el.lon ?? el.center?.lon;
        const url = googleSearchUrl(elName, address);
        const pLat = Number.isFinite(eLat) ? eLat : null;
        const pLng = Number.isFinite(eLng) ? eLng : null;
        // Seed detailsCache so an immediate .ics subscription or placeId lookup avoids a second Overpass hit.
        detailsCache.set(osmId, {
            id: osmId,
            name: elName,
            address,
            url,
            lat: pLat,
            lng: pLng,
            days: parsed.days,
            publicHoliday: parsed.publicHoliday,
        }, DETAILS_TTL_MS);
        return {
            feedId: osmId,
            placeId: osmId,
            name: elName,
            address,
            url,
            lat: pLat,
            lng: pLng,
            timeZone: "",
            utcOffsetMinutes: null,
            businessStatus: "OPERATIONAL",
            days: parsed.days,
            publicHoliday: parsed.publicHoliday,
        };
    }
    return null;
}

async function getOsmDetailsById(osmId, timeZone = "UTC") {
    const m = OSM_ID_RE.exec(osmId);
    if (!m) return null;
    const base = await getOrFetch(detailsCache, inFlightDetails, osmId, DETAILS_TTL_MS, async () => {
        const [, kind, numId] = m;
        const query = `[out:json][timeout:4];${kind}(${numId});out tags center;`;
        let data;
        try {
            data = await raceOverpass(query, 3500);
        } catch {
            return null;
        }
        const el = data.elements?.[0];
        if (!el) return null;
        const name = el.tags?.name || "Place";
        const address = formatOsmAddress(el.tags);
        const parsed = parseOsmOpeningHoursFull(el.tags?.opening_hours);
        const days = parsed?.days || new Array(7).fill(undefined);
        const eLat = el.lat ?? el.center?.lat;
        const eLng = el.lon ?? el.center?.lon;
        return {
            id: osmId,
            name,
            address,
            url: googleSearchUrl(name, address),
            lat: Number.isFinite(eLat) ? eLat : null,
            lng: Number.isFinite(eLng) ? eLng : null,
            days,
            publicHoliday: parsed?.publicHoliday,
        };
    });
    if (!base) return null;
    return {
        ...base,
        timeZone: HC.isValidTimeZone(timeZone) ? timeZone : "UTC",
    };
}

// ---------- Tier 2: HERE Places API (30k/mo free, $0.88/1k after) ----------

function hereItemToModel(item) {
    const days = parseHereOpeningHours(item.openingHours);
    if (!days) return null;
    const name = item.title || "Place";
    const address = stripHereAddressPrefix(name, item.address?.label);
    const tzName = HC.isValidTimeZone(item.timeZone?.name) ? item.timeZone.name : "";
    const utcOffsetMinutes = parseUtcOffsetString(item.timeZone?.utcOffset);
    const pLat = item.position?.lat;
    const pLng = item.position?.lng;
    return {
        feedId: HERE_ID_RE.test(item.id || "") ? item.id : "",
        placeId: HERE_ID_RE.test(item.id || "") ? item.id : "",
        name,
        address,
        url: googleSearchUrl(name, address),
        lat: Number.isFinite(pLat) ? pLat : null,
        lng: Number.isFinite(pLng) ? pLng : null,
        timeZone: tzName,
        utcOffsetMinutes,
        businessStatus: "OPERATIONAL",
        days,
    };
}

function isValidFeedId(id) {
    return Boolean(id) && (OSM_ID_RE.test(id) || HERE_ID_RE.test(id) || GOOGLE_ID_RE.test(id));
}

function parseLatLng(rawLat, rawLng) {
    if (rawLat === undefined || rawLng === undefined) return { lat: NaN, lng: NaN };
    const sLat = String(rawLat).trim();
    const sLng = String(rawLng).trim();
    if (!sLat || !sLng) return { lat: NaN, lng: NaN };
    const lat = Number(sLat);
    const lng = Number(sLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return { lat: NaN, lng: NaN };
    }
    return { lat, lng };
}

function parseNearParam(raw) {
    const m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(String(raw || "").trim());
    if (!m) return { nearLat: NaN, nearLng: NaN };
    const lat = Number(m[1]);
    const lng = Number(m[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return { nearLat: NaN, nearLng: NaN };
    }
    return { nearLat: lat, nearLng: lng };
}

function hereTitleMatchesQuery(title, name, rawQuery) {
    if (name && nameMatches(title, name)) return true;
    if (!rawQuery) return !name;
    if (nameMatches(title, rawQuery)) return true;
    // Handle combined "Name, Street, City" queries — including names containing commas ("Smith, Jones & Co, 123 Main St").
    const parts = rawQuery.split(",").map((s) => s.trim()).filter(Boolean);
    let prefix = "";
    for (let i = 0; i < Math.min(parts.length, 3); i++) {
        prefix = prefix ? `${prefix}, ${parts[i]}` : parts[i];
        if (nameMatches(title, prefix)) return true;
    }
    return false;
}

async function lookupHerePlace({ name, address, lat, lng, nearLat = NaN, nearLng = NaN, rawQuery = "" }) {
    const q = rawQuery || [name, address].filter(Boolean).join(", ");
    if (!q) return null;
    const apiKey = HERE_API_KEY.value() || process.env.HERE_API_KEY;
    if (!apiKey || !hereDailyBudget.consume()) return null;
    const hasExactCoords = Number.isFinite(lat) && Number.isFinite(lng);
    const hasNearCoords = Number.isFinite(nearLat) && Number.isFinite(nearLng);
    const params = new URLSearchParams({ q, limit: "5", show: "tz", apiKey });
    if (hasExactCoords) {
        params.set("at", `${lat.toFixed(6)},${lng.toFixed(6)}`);
    } else if (hasNearCoords) {
        params.set("at", `${nearLat.toFixed(4)},${nearLng.toFixed(4)}`);
    } else {
        params.set("at", "39.8283,-98.5795");
    }
    const data = await fetchJson(`https://discover.search.hereapi.com/v1/discover?${params}`, { timeoutMs: 5000 });
    for (const item of data.items || []) {
        if (hasExactCoords && Number.isFinite(item.distance) && item.distance > 250) continue;
        if ((name || rawQuery) && !hereTitleMatchesQuery(item.title, name, rawQuery || (address ? "" : name))) continue;
        const model = hereItemToModel(item);
        if (model) {
            if (model.feedId) {
                // Seed detailsCache so subscribing to .ics right after viewing never triggers a second HERE call.
                detailsCache.set(model.feedId, {
                    id: model.feedId,
                    name: model.name,
                    address: model.address,
                    url: model.url,
                    lat: model.lat,
                    lng: model.lng,
                    timeZone: model.timeZone || HC.offsetToTimeZone(model.utcOffsetMinutes),
                    utcOffsetMinutes: model.utcOffsetMinutes,
                    days: model.days,
                }, DETAILS_TTL_MS);
            }
            return model;
        }
    }
    return null;
}

function getHereDetailsById(hereId) {
    return getOrFetch(detailsCache, inFlightDetails, hereId, DETAILS_TTL_MS, async () => {
        const apiKey = HERE_API_KEY.value() || process.env.HERE_API_KEY;
        if (!apiKey) {
            const err = new Error("HERE unavailable");
            err.status = 404;
            throw err;
        }
        if (!hereDailyBudget.consume()) {
            const err = new Error("HERE daily lookup cap reached");
            err.status = 503;
            throw err;
        }
        const params = new URLSearchParams({ id: hereId, show: "tz", apiKey });
        const item = await fetchJson(`https://lookup.search.hereapi.com/v1/lookup?${params}`, { timeoutMs: 5000 });
        const name = item.title || "Place";
        const address = stripHereAddressPrefix(name, item.address?.label);
        const utcOffsetMinutes = parseUtcOffsetString(item.timeZone?.utcOffset);
        const timeZone = HC.isValidTimeZone(item.timeZone?.name)
            ? item.timeZone.name
            : HC.offsetToTimeZone(utcOffsetMinutes);
        const days = parseHereOpeningHours(item.openingHours) || new Array(7).fill(undefined);
        const pLat = item.position?.lat;
        const pLng = item.position?.lng;
        return {
            id: hereId,
            name,
            address,
            url: googleSearchUrl(name, address),
            lat: Number.isFinite(pLat) ? pLat : null,
            lng: Number.isFinite(pLng) ? pLng : null,
            timeZone,
            utcOffsetMinutes,
            days,
        };
    });
}

// ---------- Tier 3: Google Places API (1,000/mo free, capped at 30/day = $0) ----------

function placesFetch(url, { method = "GET", body, fieldMask }) {
    return fetchJson(url, {
        method,
        headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": PLACES_API_KEY.value(),
            "X-Goog-FieldMask": fieldMask,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
}

function resolveGooglePlaceId(query, lat, lng, radius = 600) {
    const key = `g:${query.toLowerCase()}|${Number.isFinite(lat) ? lat.toFixed(3) : ""}|${Number.isFinite(lng) ? lng.toFixed(3) : ""}|${radius}`;
    return getOrFetch(resolveCache, inFlightResolve, key, RESOLVE_TTL_MS, async () => {
        const body = { textQuery: query, pageSize: 1 };
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
            body.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius } };
        }
        const data = await placesFetch("https://places.googleapis.com/v1/places:searchText", {
            method: "POST",
            body,
            fieldMask: "places.id",
        });
        const id = data.places?.[0]?.id || null;
        return id && GOOGLE_ID_RE.test(id) ? id : null;
    });
}

function resolvePlaceIdCached({ q, name = "", lat = NaN, lng = NaN }) {
    const key = `r:${q.toLowerCase()}|${name.toLowerCase()}|${Number.isFinite(lat) ? lat.toFixed(4) : ""}|${Number.isFinite(lng) ? lng.toFixed(4) : ""}`;
    return getOrFetch(resolveCache, inFlightResolve, key, RESOLVE_TTL_MS, async () => {
        if (HERE_API_KEY.value() || process.env.HERE_API_KEY) {
            try {
                const hereHit = await lookupHerePlace({ name, address: "", lat, lng, rawQuery: q });
                if (hereHit?.feedId) return hereHit.feedId;
            } catch { /* fall through to Google IDs-only search */ }
        }
        return resolveGooglePlaceId(q, lat, lng, Number.isFinite(lat) ? 600 : 25000);
    });
}

function sourceForPlaceId(id) {
    if (OSM_ID_RE.test(id || "")) return "osm";
    if (HERE_ID_RE.test(id || "")) return "here";
    if (GOOGLE_ID_RE.test(id || "")) return "google";
    return "";
}

function getGoogleDetails(placeId) {
    return getOrFetch(detailsCache, inFlightDetails, placeId, GOOGLE_DETAILS_TTL_MS, async () => {
        if (!googleDailyBudget.consume()) {
            const err = new Error("Daily Google Place Details cap reached");
            err.status = 429;
            throw err;
        }
        return placesFetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
            fieldMask: DETAILS_FIELDS,
        });
    });
}

function googlePlaceToWaterfallModel(place) {
    const name = place.displayName?.text || "Place";
    const address = place.formattedAddress || "";
    const timeZone = HC.isValidTimeZone(place.timeZone?.id) ? place.timeZone.id : "";
    const utcOffsetMinutes = Number.isFinite(place.utcOffsetMinutes) ? place.utcOffsetMinutes : null;
    const businessStatus = place.businessStatus || "OPERATIONAL";
    const days = businessStatus === "CLOSED_PERMANENTLY"
        ? Array.from({ length: 7 }, () => [])
        : HC.periodsToDays(place.regularOpeningHours?.periods);
    const gLat = place.location?.latitude;
    const gLng = place.location?.longitude;
    return {
        feedId: place.id,
        placeId: place.id,
        name,
        address,
        url: place.googleMapsUri || googleSearchUrl(name, address),
        lat: Number.isFinite(gLat) ? gLat : null,
        lng: Number.isFinite(gLng) ? gLng : null,
        timeZone,
        utcOffsetMinutes,
        businessStatus,
        days,
    };
}

async function resolvePlaceWaterfall({ name, address, lat, lng, nearLat = NaN, nearLng = NaN, placeId }) {
    const cacheKey = placeId
        ? `pid:${placeId}`
        : `wf:${name.toLowerCase()}|${address.toLowerCase()}|${Number.isFinite(lat) ? lat.toFixed(4) : ""}|${Number.isFinite(lng) ? lng.toFixed(4) : ""}|${Number.isFinite(nearLat) ? nearLat.toFixed(2) : ""}|${Number.isFinite(nearLng) ? nearLng.toFixed(2) : ""}`;

    const ttlForModel = (val) => (sourceForPlaceId(val?.placeId) === "google" ? GOOGLE_DETAILS_TTL_MS : PLACE_TTL_MS);
    return getOrFetch(placeWaterfallCache, inFlightPlace, cacheKey, ttlForModel, async () => {
        // Saved IDs can come from any provider. Check OSM first: "osm-node-1" also matches the Google pattern.
        if (placeId && OSM_ID_RE.test(placeId)) {
            const m = await getOsmDetailsById(placeId);
            return m ? detailsModelToWaterfall(m) : null;
        }
        if (placeId && HERE_ID_RE.test(placeId)) {
            return detailsModelToWaterfall(await getHereDetailsById(placeId));
        }
        if (placeId && GOOGLE_ID_RE.test(placeId)) {
            return googlePlaceToWaterfallModel(await getGoogleDetails(placeId));
        }
        if (placeId) return null;

        // 1. OpenStreetMap ($0) — only when we have exact pin coordinates
        const osmHit = await lookupOsmPlace({ name, lat, lng });
        if (osmHit) return osmHit;

        // 2. HERE Places API ($0 up to 30k/mo, $0.88/1k after)
        try {
            const hereHit = await lookupHerePlace({ name, address, lat, lng, nearLat, nearLng });
            if (hereHit) return hereHit;
        } catch (err) {
            console.warn("HERE lookup skipped:", err.message);
        }

        // 3. Google Places API ($0 inside 30/day free cap)
        const query = [name, address].filter(Boolean).join(", ");
        if (!query) return null;
        const gLat = Number.isFinite(lat) ? lat : nearLat;
        const gLng = Number.isFinite(lng) ? lng : nearLng;
        const gRadius = Number.isFinite(lat) ? 600 : 25000;
        const gId = await resolveGooglePlaceId(query, gLat, gLng, gRadius);
        if (!gId) return null;
        return googlePlaceToWaterfallModel(await getGoogleDetails(gId));
    });
}

function detailsModelToWaterfall(m) {
    return {
        feedId: m.id,
        placeId: m.id,
        name: m.name,
        address: m.address,
        url: m.url,
        lat: Number.isFinite(m.lat) ? m.lat : null,
        lng: Number.isFinite(m.lng) ? m.lng : null,
        timeZone: m.timeZone && m.timeZone !== "UTC" ? m.timeZone : "",
        utcOffsetMinutes: Number.isFinite(m.utcOffsetMinutes) ? m.utcOffsetMinutes : null,
        businessStatus: "OPERATIONAL",
        days: m.days,
        ...(m.publicHoliday !== undefined ? { publicHoliday: m.publicHoliday } : {}),
    };
}

function sitePlaceUrl(name, placeId) {
    const qs = new URLSearchParams();
    if (name) qs.set("name", name);
    if (placeId) qs.set("place", placeId);
    const q = qs.toString();
    return q ? `https://9-5.app/?${q}` : "https://9-5.app/";
}

function normalizeHolidaysParam(val) {
    const v = String(val || "").trim().toLowerCase();
    return v === "none" || HC.isHolidayMode(v) ? v : "";
}

function parseBundleIds(raw) {
    const parts = String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const id of parts) {
        if (!isValidFeedId(id) || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (out.length >= 8) break;
    }
    return out;
}

async function fetchPlaceModelById(rawId, fallbackTz = "UTC") {
    if (OSM_ID_RE.test(rawId)) {
        return getOsmDetailsById(rawId, fallbackTz);
    }
    if (HERE_ID_RE.test(rawId)) {
        return getHereDetailsById(rawId);
    }
    if (GOOGLE_ID_RE.test(rawId)) {
        return googlePlaceToWaterfallModel(await getGoogleDetails(rawId));
    }
    return null;
}

function modelToIcs(model, { now = new Date(), holidays = "" } = {}) {
    const timeZone = HC.isValidTimeZone(model.timeZone)
        ? model.timeZone
        : HC.offsetToTimeZone(model.utcOffsetMinutes);
    const id = model.id || model.placeId || "";
    const normHol = normalizeHolidaysParam(holidays);
    const feedQs = new URLSearchParams();
    if (OSM_ID_RE.test(id) && timeZone && timeZone !== "UTC") feedQs.set("tz", timeZone);
    if (normHol) feedQs.set("holidays", normHol);
    const feedQuery = feedQs.toString();
    const feedUrl = id ? `https://9-5.app/hours/${encodeURIComponent(id)}.ics${feedQuery ? `?${feedQuery}` : ""}` : "";
    return HC.buildIcs({
        name: model.name,
        address: model.address,
        url: model.url,
        siteUrl: sitePlaceUrl(model.name, id),
        feedUrl,
        lat: model.lat,
        lng: model.lng,
        days: model.days,
        timeZone,
        key: id,
        now,
        refresh: "PT12H",
        holidays: normHol,
        publicHoliday: model.publicHoliday,
    });
}

function detailsToIcs(place, now = new Date(), holidays = "") {
    return modelToIcs(googlePlaceToWaterfallModel(place), { now, holidays });
}

// ---------- HTTP routing, CORS, and rate limiting ----------

function clientIp(req) {
    const fastly = typeof req.headers["fastly-client-ip"] === "string" ? req.headers["fastly-client-ip"].trim() : "";
    const xffRaw = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"] : "";
    const xffParts = xffRaw ? xffRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const peerIp = fastly || (xffParts.length ? xffParts[xffParts.length - 1] : "") || req.ip || "";
    const cf = typeof req.headers["cf-connecting-ip"] === "string" ? req.headers["cf-connecting-ip"].trim() : "";
    // Only trust CF-Connecting-IP when the connecting peer is actually a Cloudflare edge IP.
    if (cf && isCloudflareIp(peerIp)) return cf;
    return peerIp || "unknown";
}

function applyCors(req, res, isRestrictedJson) {
    const origin = req.headers.origin;
    if (!isRestrictedJson) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        return true;
    }
    if (!origin) return true;
    if (ALLOWED_ORIGINS.has(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        res.setHeader("Vary", "Origin");
        return true;
    }
    return false;
}

function send(res, status, type, body, cache = "no-store") {
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", cache);
    res.status(status).send(body);
}

exports.hours = onRequest(
    { secrets: [PLACES_API_KEY, MAPKIT_PRIVATE_KEY, HERE_API_KEY], maxInstances: 3, memory: "256MiB", timeoutSeconds: 15 },
    async (req, res) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

        if (req.url && req.url.length > 2048) {
            send(res, 414, "text/plain; charset=utf-8", "URI Too Long");
            return;
        }

        const path = req.path.replace(/^\/hours(?=\/|$)/, "");
        const isJsonApi = path === "/resolve" || path === "/place" || path === "/mapkit-token";

        if (!applyCors(req, res, isJsonApi)) {
            send(res, 403, "application/json", { error: "Origin not allowed" });
            return;
        }
        if (req.method === "OPTIONS") {
            res.status(204).send("");
            return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
            send(res, 405, "text/plain; charset=utf-8", "Method Not Allowed");
            return;
        }

        const ip = clientIp(req);

        try {
            if (path === "/mapkit-token") {
                if (!apiLimiter.allow(`mk:${ip}`)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "application/json", { error: "Too many requests" });
                    return;
                }
                const privateKeyPem = MAPKIT_PRIVATE_KEY.value() || "";
                const teamId = process.env.MAPKIT_TEAM_ID || "H6PKD5RFCR";
                const keyId = process.env.MAPKIT_KEY_ID || "2TR324FNP5";
                const reqOrigin = req.headers.origin;
                const tokenOrigin = reqOrigin && ALLOWED_ORIGINS.has(reqOrigin) ? reqOrigin : "https://9-5.app";
                const token = signMapKitToken({ teamId, keyId, privateKeyPem, origin: tokenOrigin, ttlSec: 3600 });
                if (!token) {
                    send(res, 404, "application/json", { error: "MapKit not configured" });
                    return;
                }
                res.setHeader("Vary", "Origin");
                send(res, 200, "application/json", { token }, "public, max-age=1500, s-maxage=1500");
                return;
            }

            if (path === "/place") {
                if (!apiLimiter.allow(`pl:${ip}`)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "application/json", { error: "Too many requests" });
                    return;
                }
                const name = HC.clean(req.query.name).slice(0, 140);
                const address = HC.clean(req.query.address).slice(0, 200);
                const placeId = HC.clean(req.query.placeId).slice(0, 300);
                const { lat, lng } = parseLatLng(req.query.lat, req.query.lng);
                const { nearLat, nearLng } = parseNearParam(req.query.near);
                if (placeId && !isValidFeedId(placeId)) {
                    send(res, 400, "application/json", { error: "Invalid placeId" });
                    return;
                }
                if (!placeId && name.length < 2) {
                    send(res, 400, "application/json", { error: "Missing name or placeId" });
                    return;
                }
                const result = await resolvePlaceWaterfall({ name, address, lat, lng, nearLat, nearLng, placeId });
                if (!result) {
                    send(res, 404, "application/json", { error: "Place not found" });
                    return;
                }
                const source = sourceForPlaceId(result.placeId);
                if (source) res.setHeader("X-Hours-Source", source);
                // Respect Google Maps Platform ToS §3.2.3(b): do not persistently cache Google Places hours.
                const cacheHdr = source === "google"
                    ? "public, max-age=300"
                    : "public, max-age=86400, s-maxage=2592000";
                send(res, 200, "application/json", result, cacheHdr);
                return;
            }

            if (path === "/resolve") {
                if (!apiLimiter.allow(`rs:${ip}`)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "application/json", { error: "Too many requests" });
                    return;
                }
                const q = HC.clean(req.query.q).slice(0, 200);
                const name = HC.clean(req.query.name).slice(0, 140);
                const { lat, lng } = parseLatLng(req.query.lat, req.query.lng);
                if (q.length < 2) {
                    send(res, 400, "application/json", { error: "Invalid q" });
                    return;
                }
                const placeId = await resolvePlaceIdCached({ q, name, lat, lng });
                if (!placeId) {
                    send(res, 404, "application/json", { error: "Place not found" });
                    return;
                }
                send(res, 200, "application/json", { placeId }, "public, max-age=86400, s-maxage=2592000");
                return;
            }

            if (path === "/bundle.ics") {
                if (!icsLimiter.allow(ip)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "text/plain; charset=utf-8", "Too Many Requests");
                    return;
                }
                const ids = parseBundleIds(req.query.ids);
                if (ids.length === 0) {
                    send(res, 400, "text/plain; charset=utf-8", "Missing valid place ids");
                    return;
                }
                const holidays = normalizeHolidaysParam(req.query.holidays);
                const tz = HC.clean(req.query.tz).slice(0, 64);
                const fallbackTz = HC.isValidTimeZone(tz) ? tz : "UTC";
                const bundleName = HC.clean(req.query.name).slice(0, 120);
                const settled = await Promise.allSettled(ids.map((id) => fetchPlaceModelById(id, fallbackTz)));
                const models = settled
                    .filter((r) => r.status === "fulfilled" && r.value)
                    .map((r) => r.value);
                if (models.length === 0) {
                    send(res, 404, "text/plain; charset=utf-8", "No places found");
                    return;
                }
                const hasGoogle = ids.some((id) => sourceForPlaceId(id) === "google");
                if (hasGoogle) res.setHeader("X-Hours-Source", "google");
                const feedQs = new URLSearchParams({ ids: ids.join(",") });
                if (holidays) feedQs.set("holidays", holidays);
                if (fallbackTz !== "UTC") feedQs.set("tz", fallbackTz);
                if (bundleName) feedQs.set("name", bundleName);
                const ics = HC.buildBundleIcs({
                    name: bundleName,
                    places: models.map((m) => ({
                        name: m.name,
                        address: m.address,
                        url: m.url,
                        siteUrl: sitePlaceUrl(m.name, m.id || m.placeId || ""),
                        lat: m.lat,
                        lng: m.lng,
                        days: m.days,
                        timeZone: HC.isValidTimeZone(m.timeZone) ? m.timeZone : HC.offsetToTimeZone(m.utcOffsetMinutes),
                        key: m.id || m.placeId || m.name,
                        publicHoliday: m.publicHoliday,
                    })),
                    timeZone: fallbackTz,
                    siteUrl: `https://9-5.app/?bundle=${encodeURIComponent(ids.join(","))}`,
                    feedUrl: `https://9-5.app/hours/bundle.ics?${feedQs.toString()}`,
                    refresh: "PT12H",
                    holidays,
                });
                send(res, 200, "text/calendar; charset=utf-8", ics, hasGoogle ? "public, max-age=300" : "public, max-age=3600, s-maxage=604800");
                return;
            }

            const m = /^\/([^/]+)\.ics$/.exec(path);
            if (m) {
                let rawId;
                try {
                    rawId = decodeURIComponent(m[1]);
                } catch {
                    send(res, 400, "text/plain; charset=utf-8", "Bad Request");
                    return;
                }
                if (!icsLimiter.allow(ip)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "text/plain; charset=utf-8", "Too Many Requests");
                    return;
                }
                const holidays = normalizeHolidaysParam(req.query.holidays);
                if (OSM_ID_RE.test(rawId)) {
                    const osmModel = await getOsmDetailsById(rawId, HC.clean(req.query.tz).slice(0, 64));
                    if (!osmModel) {
                        send(res, 404, "text/plain; charset=utf-8", "Place not found");
                        return;
                    }
                    res.setHeader("X-Hours-Source", "osm");
                    send(res, 200, "text/calendar; charset=utf-8", modelToIcs(osmModel, { holidays }), "public, max-age=3600, s-maxage=604800");
                    return;
                }
                if (HERE_ID_RE.test(rawId)) {
                    const hereModel = await getHereDetailsById(rawId);
                    res.setHeader("X-Hours-Source", "here");
                    send(res, 200, "text/calendar; charset=utf-8", modelToIcs(hereModel, { holidays }), "public, max-age=3600, s-maxage=604800");
                    return;
                }
                if (GOOGLE_ID_RE.test(rawId)) {
                    const ics = detailsToIcs(await getGoogleDetails(rawId), new Date(), holidays);
                    res.setHeader("X-Hours-Source", "google");
                    send(res, 200, "text/calendar; charset=utf-8", ics, "public, max-age=300");
                    return;
                }
            }

            send(res, 404, "text/plain; charset=utf-8", "Not Found");
        } catch (err) {
            console.error("hours error:", err.message);
            if (err.status === 429 || err.status === 503) {
                res.setHeader("Retry-After", err.status === 429 ? "3600" : "300");
                send(res, err.status, "text/plain; charset=utf-8", err.status === 429
                    ? "Daily lookup limit reached; try again tomorrow"
                    : "Lookup service temporarily busy; try again shortly");
                return;
            }
            const status = err.status === 400 || err.status === 404 ? 404 : 502;
            send(res, status, "text/plain; charset=utf-8", status === 404 ? "Place not found" : "Upstream error");
        }
    },
);

exports._test = { detailsToIcs, nameMatches, hereTitleMatchesQuery, parseLatLng, isValidFeedId, parseBundleIds, sourceForPlaceId, clientIp, ALLOWED_RESOLVE_ORIGINS: ALLOWED_ORIGINS };
