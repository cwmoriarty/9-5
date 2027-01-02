"use strict";
/*
 * 9–5 calendar backend (https://9-5.app).
 *
 *   GET /hours/mapkit-token                                -> { token } (ES256 Apple MapKit JS JWT)
 *   GET /hours/place?name=...&lat=...&lng=...&address=...  -> 30-day cached OSM -> HERE -> Google waterfall
 *   GET /hours/resolve?q=<name, address>                   -> { placeId }
 *   GET /hours/<id>.ics                                    -> text/calendar feed (OSM, HERE, or Google ID)
 */
const crypto = require("node:crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const tzLookup = require("@photostructure/tz-lookup");
const HC = require("./hourscal");
const { TtlCache, getOrFetch, RateLimiter, DailyBudget, normalizeIpKey } = require("./cache");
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
const ORIGIN_SECRET = defineSecret("ORIGIN_SECRET");
const FETCH_TIMEOUT_MS = 6500;
const RESOLVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DETAILS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_DETAILS_TTL_MS = 0; // Zero persistent/memory caching of Google Places data (ToS §3.2.3(b)); inFlight dedup only.
const PLACE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;
const HERE_ID_RE = /^here:[A-Za-z0-9:_-]{8,240}$/;
const OSM_ID_RE = /^osm-(node|way|relation)-(\d{1,18})$/;
const DETAILS_FIELDS = "id,displayName,formattedAddress,location,businessStatus,regularOpeningHours,timeZone,utcOffsetMinutes,googleMapsUri,nationalPhoneNumber,internationalPhoneNumber,websiteUri";
const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === "true";

const ALLOWED_ORIGINS = new Set([
    "https://9-5.app",
    "https://www.9-5.app",
    "https://cwmoriarty.com",
    "https://cwmoriarty.github.io",
    "https://www.google.com",
    "https://maps.google.com",
    "https://www.google.co.uk",
    "https://www.google.ca",
    "https://www.google.com.au",
    "https://www.google.de",
    "https://www.google.fr",
    "https://www.google.co.jp",
    "https://www.google.it",
    "https://www.google.es",
    "https://www.google.nl",
    "https://www.google.com.br",
    "https://www.google.com.mx",
    "https://www.google.co.in",
    "https://www.google.co.nz",
    "https://www.google.ie",
    "https://www.google.com.sg",
    "https://www.google.co.za",
    ...(IS_EMULATOR ? ["http://127.0.0.1:8791", "http://localhost:8791"] : []),
]);

const MAPKIT_TOKEN_ORIGINS = new Set([
    "https://9-5.app",
    "https://www.9-5.app",
    "https://cwmoriarty.com",
    "https://cwmoriarty.github.io",
    ...(IS_EMULATOR ? ["http://127.0.0.1:8791", "http://localhost:8791"] : []),
]);

function inferTimeZoneFromCoords(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "";
    try {
        const tz = tzLookup(lat, lng);
        return HC.isValidTimeZone(tz) ? tz : "";
    } catch {
        return "";
    }
}

function timingSafeMatch(actual, expected) {
    if (!actual || !expected || typeof actual !== "string" || typeof expected !== "string") return false;
    const a = Buffer.from(actual, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

const resolveCache = new TtlCache(1024);
const detailsCache = new TtlCache(1024);
const placeWaterfallCache = new TtlCache(2048);
const inFlightResolve = new Map();
const inFlightDetails = new Map();
const inFlightPlace = new Map();

const apiLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 45 });
const icsLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });   // per (ip, calendarId)
const icsIpLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 600 }); // generous per-IP ceiling for Google/Apple crawler proxies
const hereDailyBudget = new DailyBudget(460); // x3 maxInstances <= 1,380/day (~41k/mo -> <= $10/mo past 30k free)
const googleDailyBudget = new DailyBudget(10); // x3 maxInstances <= 30/day (<= 930/mo -> $0/mo inside 1k free tier)

const { googleSearchUrl, isValidFeedId, sourceForPlaceId, parseBundleIds, sitePlaceUrl } = HC;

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

const GENERIC_CHAIN_WORDS = new Set([
    "coffee", "cafe", "pharmacy", "store", "market", "restaurant", "shop", "bar",
    "grill", "bakery", "kitchen", "deli", "inc", "llc", "co", "company", "express",
    "superstore", "supermarket", "foods", "grocery", "bank", "branch",
]);

function nameMatches(candidate, query) {
    const ct = nameTokens(candidate);
    const qt = nameTokens(query);
    if (!ct.length || !qt.length) return false;
    const cs = ct.join("");
    const qs = qt.join("");
    if (cs === qs) return true;
    // Handle non-spaced CJK/script prefix names (e.g. "東京カフェ渋谷店" vs "東京カフェ").
    if (ct.length === 1 && qt.length === 1 && Math.min(cs.length, qs.length) >= 3) {
        if (cs.startsWith(qs) || qs.startsWith(cs)) return true;
    }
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
    if (dice >= 0.75) return true;
    // Also allow exact subset match when the extra token(s) are purely generic chain suffixes
    // (e.g. "Starbucks Coffee" vs "Starbucks", "CVS Pharmacy" vs "CVS", "Target Store" vs "Target").
    const smaller = cSet.size <= qSet.size ? cSet : qSet;
    const larger = cSet.size <= qSet.size ? qSet : cSet;
    if (overlap === smaller.size) {
        const extras = [...larger].filter((t) => !smaller.has(t));
        if (extras.length > 0 && extras.every((t) => GENERIC_CHAIN_WORDS.has(t))) return true;
    }
    return false;
}

// Sequential Overpass mirrors with a per-mirror cooldown circuit breaker so we never dual-blast public mirrors.
const OVERPASS_ENDPOINTS = [
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
];
const overpassCooldownUntil = new Map();

async function queryOverpass(query, timeoutMs) {
    const body = new URLSearchParams({ data: query }).toString();
    const now = Date.now();
    let lastErr = new Error("Overpass unavailable");
    for (const endpoint of OVERPASS_ENDPOINTS) {
        if ((overpassCooldownUntil.get(endpoint) || 0) > now) continue;
        const ctrl = new AbortController();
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
            if (res.status === 429 || res.status === 503 || res.status === 504) {
                await res.body?.cancel().catch(() => {});
                const retrySec = Math.min(600, Math.max(60, Number(res.headers.get("Retry-After")) || 180));
                overpassCooldownUntil.set(endpoint, Date.now() + retrySec * 1000);
                lastErr = new Error(`Overpass HTTP ${res.status}`);
                continue;
            }
            if (!res.ok) {
                await res.body?.cancel().catch(() => {});
                lastErr = new Error(`Overpass HTTP ${res.status}`);
                continue;
            }
            return await res.json();
        } catch (err) {
            overpassCooldownUntil.set(endpoint, Date.now() + 60_000);
            lastErr = err;
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastErr;
}

async function lookupOsmPlace({ name, lat, lng }) {
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const query = `[out:json][timeout:2];nwr(around:100,${lat.toFixed(6)},${lng.toFixed(6)})["name"]["opening_hours"];out tags center 25;`;
    let data;
    try {
        data = await queryOverpass(query, 1400);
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
        const candNames = [
            el.tags?.name,
            el.tags?.["name:en"],
            el.tags?.official_name,
            el.tags?.alt_name,
            el.tags?.short_name,
        ].filter(Boolean);
        if (!candNames.some((cn) => nameMatches(cn, name))) continue;
        const elName = el.tags?.name || candNames[0];
        const parsed = parseOsmOpeningHoursFull(el.tags?.opening_hours);
        if (!parsed) continue;
        const address = formatOsmAddress(el.tags);
        const osmId = `osm-${el.type || "node"}-${el.id}`;
        const eLat = el.lat ?? el.center?.lat;
        const eLng = el.lon ?? el.center?.lon;
        const url = googleSearchUrl(elName, address);
        const contacts = HC.extractContactsFromOsmTags(el.tags);
        const pLat = Number.isFinite(eLat) ? eLat : null;
        const pLng = Number.isFinite(eLng) ? eLng : null;
        const timeZone = inferTimeZoneFromCoords(pLat ?? lat, pLng ?? lng);
        // Seed detailsCache so an immediate .ics subscription or placeId lookup avoids a second Overpass hit.
        detailsCache.set(osmId, {
            id: osmId,
            name: elName,
            address,
            url,
            ...contacts,
            contactVer: 1,
            lat: pLat,
            lng: pLng,
            timeZone,
            days: parsed.days,
            publicHoliday: parsed.publicHoliday,
        }, DETAILS_TTL_MS);
        return {
            feedId: osmId,
            placeId: osmId,
            name: elName,
            address,
            url,
            ...contacts,
            contactVer: 1,
            lat: pLat,
            lng: pLng,
            timeZone,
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
            data = await queryOverpass(query, 3500);
        } catch {
            return null;
        }
        const el = data.elements?.[0];
        if (!el || !el.tags) return null;
        const name = el.tags.name || el.tags["name:en"] || el.tags.brand || el.tags.operator || "";
        if (!name && !el.tags.opening_hours) return null;
        const displayName = name || "Place";
        const address = formatOsmAddress(el.tags);
        const parsed = parseOsmOpeningHoursFull(el.tags.opening_hours);
        const days = parsed?.days || new Array(7).fill(undefined);
        const eLat = el.lat ?? el.center?.lat;
        const eLng = el.lon ?? el.center?.lon;
        const pLat = Number.isFinite(eLat) ? eLat : null;
        const pLng = Number.isFinite(eLng) ? eLng : null;
        const contacts = HC.extractContactsFromOsmTags(el.tags);
        return {
            id: osmId,
            name: displayName,
            address,
            url: googleSearchUrl(displayName, address),
            ...contacts,
            contactVer: 1,
            lat: pLat,
            lng: pLng,
            timeZone: inferTimeZoneFromCoords(pLat, pLng),
            days,
            publicHoliday: parsed?.publicHoliday,
        };
    });
    if (!base) return null;
    const resolvedTz = HC.isValidTimeZone(base.timeZone)
        ? base.timeZone
        : (HC.isValidTimeZone(timeZone) ? timeZone : "UTC");
    return {
        ...base,
        timeZone: resolvedTz,
    };
}

// ---------- Tier 2: HERE Places API (30k/mo free, $0.88/1k after) ----------

function extractContactsFromHere(contacts) {
    let phone = "";
    const wwwUrls = [];
    for (const block of Array.isArray(contacts) ? contacts : []) {
        if (!block || typeof block !== "object") continue;
        if (!phone) {
            for (const list of [block.phone, block.mobile]) {
                for (const entry of Array.isArray(list) ? list : []) {
                    const p = HC.formatPhoneDisplay(entry?.value || "");
                    if (p) { phone = p; break; }
                }
                if (phone) break;
            }
        }
        for (const entry of Array.isArray(block.www) ? block.www : []) {
            if (typeof entry?.value === "string" && entry.value.trim()) wwwUrls.push(entry.value.trim());
        }
    }
    const { website, instagram, facebook } = HC.classifyContactUrls(wwwUrls);
    return { phone, website, instagram, facebook };
}

function hereItemToModel(item) {
    const days = parseHereOpeningHours(item.openingHours);
    if (!days) return null;
    const name = item.title || "Place";
    const address = stripHereAddressPrefix(name, item.address?.label);
    const pLat = item.position?.lat;
    const pLng = item.position?.lng;
    const tzName = HC.isValidTimeZone(item.timeZone?.name)
        ? item.timeZone.name
        : inferTimeZoneFromCoords(pLat, pLng);
    const utcOffsetMinutes = parseUtcOffsetString(item.timeZone?.utcOffset);
    const contacts = extractContactsFromHere(item.contacts);
    return {
        feedId: HERE_ID_RE.test(item.id || "") ? item.id : "",
        placeId: HERE_ID_RE.test(item.id || "") ? item.id : "",
        name,
        address,
        url: googleSearchUrl(name, address),
        ...contacts,
        contactVer: 1,
        lat: Number.isFinite(pLat) ? pLat : null,
        lng: Number.isFinite(pLng) ? pLng : null,
        timeZone: tzName,
        utcOffsetMinutes,
        businessStatus: "OPERATIONAL",
        days,
    };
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
                    phone: model.phone || "",
                    website: model.website || "",
                    instagram: model.instagram || "",
                    facebook: model.facebook || "",
                    contactVer: 1,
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
        const pLat = item.position?.lat;
        const pLng = item.position?.lng;
        const utcOffsetMinutes = parseUtcOffsetString(item.timeZone?.utcOffset);
        const timeZone = HC.isValidTimeZone(item.timeZone?.name)
            ? item.timeZone.name
            : (inferTimeZoneFromCoords(pLat, pLng) || HC.offsetToTimeZone(utcOffsetMinutes));
        const days = parseHereOpeningHours(item.openingHours) || new Array(7).fill(undefined);
        const contacts = extractContactsFromHere(item.contacts);
        return {
            id: hereId,
            name,
            address,
            url: googleSearchUrl(name, address),
            ...contacts,
            contactVer: 1,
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
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
            const osmName = name || q.split(",")[0].trim();
            const osmHit = await lookupOsmPlace({ name: osmName, lat, lng });
            if (osmHit?.feedId) return osmHit.feedId;
        }
        if (HERE_API_KEY.value() || process.env.HERE_API_KEY) {
            try {
                const hereHit = await lookupHerePlace({ name, address: "", lat, lng, rawQuery: q });
                if (hereHit?.feedId) return hereHit.feedId;
            } catch { /* fall through to Google IDs-only search */ }
        }
        return resolveGooglePlaceId(q, lat, lng, Number.isFinite(lat) ? 600 : 25000);
    });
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
    const gLat = place.location?.latitude;
    const gLng = place.location?.longitude;
    // Infer IANA time zone server-side before omitting Google coordinates (ToS §3.2.3(c)/(f): never plot Google coords on non-Google maps).
    const timeZone = HC.isValidTimeZone(place.timeZone?.id)
        ? place.timeZone.id
        : inferTimeZoneFromCoords(gLat, gLng);
    const utcOffsetMinutes = Number.isFinite(place.utcOffsetMinutes) ? place.utcOffsetMinutes : null;
    const businessStatus = place.businessStatus || "OPERATIONAL";
    const days = businessStatus === "CLOSED_PERMANENTLY" || businessStatus === "CLOSED_TEMPORARILY"
        ? Array.from({ length: 7 }, () => [])
        : HC.periodsToDays(place.regularOpeningHours?.periods);
    const phone = HC.formatPhoneDisplay(place.nationalPhoneNumber || place.internationalPhoneNumber || "");
    const urls = HC.classifyContactUrls(place.websiteUri || "");
    return {
        feedId: place.id,
        placeId: place.id,
        name,
        address,
        url: place.googleMapsUri || googleSearchUrl(name, address),
        phone,
        website: urls.website,
        instagram: urls.instagram,
        facebook: urls.facebook,
        contactVer: 1,
        lat: null,
        lng: null,
        timeZone,
        utcOffsetMinutes,
        businessStatus,
        days,
    };
}

async function resolvePlaceWaterfall({ name, address, lat, lng, nearLat = NaN, nearLng = NaN, placeId }) {
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
    const snap50m = (v) => (Math.round(v * 2500) / 2500).toFixed(4);
    const cacheKey = placeId
        ? `pid:${placeId}`
        : (hasCoords
            ? `wf:${name.toLowerCase()}|${snap50m(lat)}|${snap50m(lng)}`
            : `wf:${name.toLowerCase()}|${address.toLowerCase()}|${Number.isFinite(nearLat) ? nearLat.toFixed(2) : ""}|${Number.isFinite(nearLng) ? nearLng.toFixed(2) : ""}`);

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

        // 3. Google Places API ($0 inside 30/day free cap) — check budget before calling TextSearch!
        const query = [name, address].filter(Boolean).join(", ");
        if (!query) return null;
        if (!googleDailyBudget.canConsume()) {
            const err = new Error("Daily lookup budget reached");
            err.status = 503;
            throw err;
        }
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
        phone: m.phone || "",
        website: m.website || "",
        instagram: m.instagram || "",
        facebook: m.facebook || "",
        contactVer: m.contactVer || 1,
        lat: Number.isFinite(m.lat) ? m.lat : null,
        lng: Number.isFinite(m.lng) ? m.lng : null,
        timeZone: m.timeZone && m.timeZone !== "UTC" ? m.timeZone : "",
        utcOffsetMinutes: Number.isFinite(m.utcOffsetMinutes) ? m.utcOffsetMinutes : null,
        businessStatus: "OPERATIONAL",
        days: m.days,
        ...(m.publicHoliday !== undefined ? { publicHoliday: m.publicHoliday } : {}),
    };
}

function normalizeHolidaysParam(val) {
    const v = String(val || "").trim().toLowerCase();
    return v === "none" || HC.isHolidayMode(v) ? v : "";
}

function normalizeStyleParam(val) {
    return String(val || "").trim().toLowerCase() === "allday" ? "allday" : "blocks";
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

function modelToIcs(model, { now = new Date(), holidays = "", style = "blocks" } = {}) {
    const timeZone = HC.isValidTimeZone(model.timeZone)
        ? model.timeZone
        : HC.offsetToTimeZone(model.utcOffsetMinutes);
    const id = model.id || model.placeId || "";
    const normHol = normalizeHolidaysParam(holidays);
    const normStyle = normalizeStyleParam(style);
    const feedQs = new URLSearchParams();
    if (OSM_ID_RE.test(id) && timeZone && timeZone !== "UTC") feedQs.set("tz", timeZone);
    if (normHol) feedQs.set("holidays", normHol);
    if (normStyle === "allday") feedQs.set("style", "allday");
    const feedQuery = feedQs.toString();
    const feedUrl = id ? `https://9-5.app/hours/${encodeURIComponent(id)}.ics${feedQuery ? `?${feedQuery}` : ""}` : "";
    return HC.buildIcs({
        name: model.name,
        address: model.address,
        url: model.url,
        phone: model.phone,
        website: model.website,
        instagram: model.instagram,
        facebook: model.facebook,
        siteUrl: sitePlaceUrl(model.name, id),
        feedUrl,
        lat: model.lat,
        lng: model.lng,
        days: model.days,
        timeZone,
        key: id,
        now,
        refresh: "P1D",
        holidays: normHol,
        style: normStyle,
        publicHoliday: model.publicHoliday,
    });
}

function detailsToIcs(place, now = new Date(), holidays = "", style = "blocks") {
    return modelToIcs(googlePlaceToWaterfallModel(place), { now, holidays, style });
}

// ---------- HTTP routing, CORS, and rate limiting ----------

function clientIp(req, trustedEdge = false) {
    const cf = typeof req.headers["cf-connecting-ip"] === "string" ? req.headers["cf-connecting-ip"].trim() : "";
    if (trustedEdge && cf) return normalizeIpKey(cf);
    const xffRaw = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"] : "";
    const xffParts = xffRaw ? xffRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const peerIp = (xffParts.length ? xffParts[xffParts.length - 1] : "") || req.ip || "";
    if (cf && isCloudflareIp(peerIp)) return normalizeIpKey(cf);
    return normalizeIpKey(peerIp || "unknown");
}

function applyCors(req, res, isRestrictedJson, allowedSet = ALLOWED_ORIGINS) {
    const origin = req.headers.origin;
    if (!isRestrictedJson) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        return true;
    }
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "X-Hours-Cache, X-Hours-Source");
    if (!origin) return true;
    if (allowedSet.has(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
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
    { secrets: [PLACES_API_KEY, MAPKIT_PRIVATE_KEY, HERE_API_KEY, ORIGIN_SECRET], maxInstances: 3, memory: "256MiB", timeoutSeconds: 15 },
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

        // Fail closed in production unless authenticated by Cloudflare edge via X-Origin-Secret.
        const expectedSecret = ORIGIN_SECRET.value() || "";
        const providedSecret = typeof req.headers["x-origin-secret"] === "string" ? req.headers["x-origin-secret"] : "";
        const trustedEdge = Boolean(expectedSecret && timingSafeMatch(providedSecret, expectedSecret));
        if (!IS_EMULATOR && !trustedEdge) {
            send(res, 403, isJsonApi ? "application/json" : "text/plain; charset=utf-8", isJsonApi ? { error: "Forbidden" } : "Forbidden");
            return;
        }
        // Cloudflare Worker owns public caching; never allow intermediate proxies/CDNs to cache edge-authenticated responses.
        const edgeCacheHdr = (fallback) => (trustedEdge ? "private, no-store" : fallback);

        const originSet = path === "/mapkit-token" ? MAPKIT_TOKEN_ORIGINS : ALLOWED_ORIGINS;
        if (!applyCors(req, res, isJsonApi, originSet)) {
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

        const ip = clientIp(req, trustedEdge);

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
                const tokenOrigin = reqOrigin && MAPKIT_TOKEN_ORIGINS.has(reqOrigin) ? reqOrigin : "https://9-5.app";
                const token = signMapKitToken({ teamId, keyId, privateKeyPem, origin: tokenOrigin, ttlSec: 3600 });
                if (!token) {
                    send(res, 404, "application/json", { error: "MapKit not configured" });
                    return;
                }
                res.setHeader("Vary", "Origin");
                send(res, 200, "application/json", { token }, edgeCacheHdr("public, max-age=600, s-maxage=600"));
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
                // Respect Google Maps Platform ToS §3.2.3(b): never cache Google Places responses.
                const cacheHdr = source === "google"
                    ? "private, no-store"
                    : edgeCacheHdr("public, max-age=86400, s-maxage=2592000");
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
                const resolveSource = sourceForPlaceId(placeId);
                const cacheHdr = resolveSource === "google"
                    ? "private, no-store"
                    : edgeCacheHdr("public, max-age=86400, s-maxage=2592000");
                send(res, 200, "application/json", { placeId }, cacheHdr);
                return;
            }

            if (path === "/bundle.ics") {
                const rawIds = parseBundleIds(req.query.ids);
                const ids = rawIds.filter((id) => sourceForPlaceId(id) !== "google");
                if (rawIds.length === 0) {
                    send(res, 400, "text/plain; charset=utf-8", "Missing valid place ids");
                    return;
                }
                if (ids.length === 0) {
                    send(res, 400, "text/plain; charset=utf-8", "Google-sourced places cannot be bundled in live feeds; download .ics instead");
                    return;
                }
                if (!icsIpLimiter.allowCost(ip, ids.length) || !icsLimiter.allow(`b:${ip}:${ids.join(",")}`)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "text/plain; charset=utf-8", "Too Many Requests");
                    return;
                }
                const holidays = normalizeHolidaysParam(req.query.holidays);
                const style = normalizeStyleParam(req.query.style);
                const tz = HC.clean(req.query.tz).slice(0, 64);
                const fallbackTz = HC.isValidTimeZone(tz) ? tz : "UTC";
                const bundleName = HC.clean(req.query.name).slice(0, 120);
                const settled = await Promise.allSettled(ids.map((id) => fetchPlaceModelById(id, fallbackTz)));
                const models = settled
                    .filter((r) => r.status === "fulfilled" && r.value)
                    .map((r) => r.value);
                const partialFailure = models.length < ids.length;
                if (models.length === 0) {
                    send(res, 404, "text/plain; charset=utf-8", "No places found");
                    return;
                }
                const feedQs = new URLSearchParams({ ids: ids.join(",") });
                if (holidays) feedQs.set("holidays", holidays);
                if (style === "allday") feedQs.set("style", "allday");
                if (fallbackTz !== "UTC") feedQs.set("tz", fallbackTz);
                if (bundleName) feedQs.set("name", bundleName);
                const ics = HC.buildBundleIcs({
                    name: bundleName,
                    places: models.map((m) => ({
                        name: m.name,
                        address: m.address,
                        url: m.url,
                        phone: m.phone,
                        website: m.website,
                        instagram: m.instagram,
                        facebook: m.facebook,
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
                    refresh: "P1D",
                    holidays,
                    style,
                });
                // Never cache a partial transient failure for 7 days.
                send(res, 200, "text/calendar; charset=utf-8", ics, partialFailure ? "no-store" : edgeCacheHdr("public, max-age=86400, s-maxage=604800"));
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
                if (!icsIpLimiter.allow(ip) || !icsLimiter.allow(`i:${ip}:${rawId}`)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "text/plain; charset=utf-8", "Too Many Requests");
                    return;
                }
                const holidays = normalizeHolidaysParam(req.query.holidays);
                const style = normalizeStyleParam(req.query.style);
                if (OSM_ID_RE.test(rawId)) {
                    const osmModel = await getOsmDetailsById(rawId, HC.clean(req.query.tz).slice(0, 64));
                    if (!osmModel) {
                        send(res, 404, "text/plain; charset=utf-8", "Place not found");
                        return;
                    }
                    res.setHeader("X-Hours-Source", "osm");
                    send(res, 200, "text/calendar; charset=utf-8", modelToIcs(osmModel, { holidays, style }), edgeCacheHdr("public, max-age=86400, s-maxage=604800"));
                    return;
                }
                if (HERE_ID_RE.test(rawId)) {
                    const hereModel = await getHereDetailsById(rawId);
                    res.setHeader("X-Hours-Source", "here");
                    send(res, 200, "text/calendar; charset=utf-8", modelToIcs(hereModel, { holidays, style }), edgeCacheHdr("public, max-age=86400, s-maxage=604800"));
                    return;
                }
                if (GOOGLE_ID_RE.test(rawId)) {
                    const ics = detailsToIcs(await getGoogleDetails(rawId), new Date(), holidays, style);
                    res.setHeader("X-Hours-Source", "google");
                    send(res, 200, "text/calendar; charset=utf-8", ics, "private, no-store");
                    return;
                }
            }

            send(res, 404, isJsonApi ? "application/json" : "text/plain; charset=utf-8", isJsonApi ? { error: "Not Found" } : "Not Found");
        } catch (err) {
            console.error("hours error:", err.message);
            const sendErr = (status, msg) => send(
                res,
                status,
                isJsonApi ? "application/json" : "text/plain; charset=utf-8",
                isJsonApi ? { error: msg } : msg,
            );
            if (err.status === 429 || err.status === 503) {
                res.setHeader("Retry-After", err.status === 429 ? "3600" : "300");
                sendErr(err.status, err.status === 429
                    ? "Daily lookup limit reached; try again tomorrow"
                    : "Lookup service temporarily busy; try again shortly");
                return;
            }
            const status = err.status === 400 || err.status === 404 ? 404 : 502;
            sendErr(status, status === 404 ? "Place not found" : "Upstream error");
        }
    },
);

exports._test = { detailsToIcs, extractContactsFromHere, nameMatches, hereTitleMatchesQuery, parseLatLng, isValidFeedId, parseBundleIds, sourceForPlaceId, clientIp, ALLOWED_RESOLVE_ORIGINS: ALLOWED_ORIGINS };
