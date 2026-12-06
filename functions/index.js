"use strict";
/*
 * 9–5 calendar backend (https://9-5.app).
 *
 *   GET /hours/resolve?q=<name, address>&ftid=<0x..:0x..>  -> { placeId }
 *   GET /hours/<placeId>.ics                               -> text/calendar feed
 *
 * Emulator: http://127.0.0.1:5001/<project>/us-central1/hours/ChIJ....ics
 * Secret:   firebase functions:secrets:set PLACES_API_KEY
 */
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const HC = require("./hourscal");
const { TtlCache, getOrFetch, RateLimiter, DailyBudget } = require("./cache");

const PLACES_API_KEY = defineSecret("PLACES_API_KEY");
const FETCH_TIMEOUT_MS = 8000;
const RESOLVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DETAILS_TTL_MS = 24 * 60 * 60 * 1000; // Place Details is the Enterprise SKU; cache 24h
const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;
const DETAILS_FIELDS = "id,displayName,formattedAddress,regularOpeningHours,timeZone,utcOffsetMinutes,googleMapsUri";

const ALLOWED_RESOLVE_ORIGINS = new Set([
    "https://9-5.app",
    "https://www.9-5.app",
    "https://hours-calendar-516220.web.app",
    "https://hours-calendar-516220.firebaseapp.com",
    "https://cwmoriarty.com",
    "https://cwmoriarty.github.io",
    "https://www.google.com",
    "http://127.0.0.1:8791",
    "http://localhost:8791",
]);

const resolveCache = new TtlCache(1024);
const detailsCache = new TtlCache(512);
const inFlightResolve = new Map();
const inFlightDetails = new Map();
const resolveLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });
const icsLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
const detailsDailyBudget = new DailyBudget(48); // stays inside 50/day GCP quota

async function placesFetch(url, { method = "GET", body, fieldMask }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, {
            method,
            signal: controller.signal,
            headers: {
                "Content-Type": "application/json",
                "X-Goog-Api-Key": PLACES_API_KEY.value(),
                "X-Goog-FieldMask": fieldMask,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        if (!res.ok) {
            const err = new Error(`Places API HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

/** Text Search with an IDs-only field mask (Essentials IDs Only SKU). */
function resolvePlaceId(query) {
    return getOrFetch(resolveCache, inFlightResolve, query.toLowerCase(), RESOLVE_TTL_MS, async () => {
        const data = await placesFetch("https://places.googleapis.com/v1/places:searchText", {
            method: "POST",
            body: { textQuery: query, pageSize: 1 },
            fieldMask: "places.id",
        });
        const id = data.places?.[0]?.id || null;
        return id && PLACE_ID_RE.test(id) ? id : null;
    });
}

function getDetails(placeId) {
    return getOrFetch(detailsCache, inFlightDetails, placeId, DETAILS_TTL_MS, async () => {
        if (!detailsDailyBudget.consume()) {
            const err = new Error("Daily Place Details budget reached");
            err.status = 429;
            throw err;
        }
        return placesFetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
            fieldMask: DETAILS_FIELDS,
        });
    });
}

function detailsToIcs(place, now = new Date()) {
    const timeZone = HC.isValidTimeZone(place.timeZone?.id)
        ? place.timeZone.id
        : HC.offsetToTimeZone(place.utcOffsetMinutes);
    return HC.buildIcs({
        name: place.displayName?.text,
        address: place.formattedAddress,
        url: place.googleMapsUri,
        days: HC.periodsToDays(place.regularOpeningHours?.periods),
        timeZone,
        key: place.id,
        now,
        refresh: "PT12H",
    });
}

function clientIp(req) {
    const fastly = req.headers["fastly-client-ip"];
    if (typeof fastly === "string" && fastly) return fastly.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff) {
        const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length) return parts[0];
    }
    return req.ip || "unknown";
}

function applyCors(req, res, isResolve) {
    const origin = req.headers.origin;
    if (!isResolve) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        return true;
    }
    if (!origin) return true; // non-browser or same-origin navigation
    if (ALLOWED_RESOLVE_ORIGINS.has(origin)) {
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
    { secrets: [PLACES_API_KEY], maxInstances: 3, memory: "256MiB", timeoutSeconds: 15 },
    async (req, res) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

        if (req.url && req.url.length > 512) {
            send(res, 414, "text/plain; charset=utf-8", "URI Too Long");
            return;
        }

        // Hosting rewrites keep the /hours prefix; direct function URLs do not.
        const path = req.path.replace(/^\/hours(?=\/|$)/, "");
        const isResolve = path === "/resolve";

        if (!applyCors(req, res, isResolve)) {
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
            if (isResolve) {
                if (!resolveLimiter.allow(ip)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "application/json", { error: "Too many requests" });
                    return;
                }
                const q = HC.clean(req.query.q).slice(0, 200);
                if (q.length < 2) {
                    send(res, 400, "application/json", { error: "Invalid q" });
                    return;
                }
                const placeId = await resolvePlaceId(q);
                if (!placeId) {
                    send(res, 404, "application/json", { error: "Place not found" });
                    return;
                }
                send(res, 200, "application/json", { placeId }, "public, max-age=86400");
                return;
            }

            const m = /^\/([^/]+)\.ics$/.exec(path);
            if (m && PLACE_ID_RE.test(m[1])) {
                if (!icsLimiter.allow(ip)) {
                    res.setHeader("Retry-After", "60");
                    send(res, 429, "text/plain; charset=utf-8", "Too Many Requests");
                    return;
                }
                const ics = detailsToIcs(await getDetails(m[1]));
                send(res, 200, "text/calendar; charset=utf-8", ics, "public, max-age=3600, s-maxage=86400");
                return;
            }

            send(res, 404, "text/plain; charset=utf-8", "Not Found");
        } catch (err) {
            console.error("hours error:", err.message);
            if (err.status === 429) {
                res.setHeader("Retry-After", "3600");
                send(res, 429, "text/plain; charset=utf-8", "Daily lookup limit reached; try again tomorrow");
                return;
            }
            const status = err.status === 400 || err.status === 404 ? 404 : 502;
            send(res, status, "text/plain; charset=utf-8", status === 404 ? "Place not found" : "Upstream error");
        }
    },
);

exports._test = { detailsToIcs, ALLOWED_RESOLVE_ORIGINS };
