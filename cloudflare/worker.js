// Cloudflare Edge Worker serving https://9-5.app and https://www.9-5.app
// - Static assets (`public/*`) served via Workers Static Assets (0 Worker invocations, 0 origin egress)
// - Durable place cache & negative cache via Cloudflare D1 (`HOURS_DB`), with read-only `HOURS_KV` fallback
// - Edge-synthesized RFC 5545 .ics feeds (single, bundle, and stateless /hours/custom.ics) with ETag/304
// - Edge-to-origin `X-Origin-Secret` authentication and verified Open Graph metadata rewriting
import HC from "./hourscal.js";

const ORIGIN = "https://hours-calendar-516220.web.app";
const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob: https://cdn.apple-mapkit.com https://*.apple-mapkit.com https://unpkg.com/leaflet@1.9.4/ https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://cdn.apple-mapkit.com https://*.apple-mapkit.com https://unpkg.com/leaflet@1.9.4/; img-src 'self' data: blob: https://*.apple-mapkit.com https://*.ls.apple.com https://tile.openstreetmap.org https://unpkg.com/leaflet@1.9.4/; font-src 'self' https://*.apple-mapkit.com; connect-src 'self' blob: https://*.apple-mapkit.com https://*.ls.apple.com https://nominatim.openstreetmap.org https://overpass-api.de https://overpass.private.coffee https://overpass.kumi.systems https://9-5.app https://cloudflareinsights.com; worker-src 'self' blob: https://*.apple-mapkit.com; frame-src https://*.apple-mapkit.com; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'";

const ALLOWED_ORIGINS = new Set([
    "https://9-5.app",
    "https://www.9-5.app",
    "https://cwmoriarty.com",
    "https://cwmoriarty.github.io",
    "https://www.google.com",
    "https://maps.google.com",
]);

const MAPKIT_TOKEN_ORIGINS = new Set([
    "https://9-5.app",
    "https://www.9-5.app",
    "https://cwmoriarty.com",
    "https://cwmoriarty.github.io",
]);

const OSM_ICS_PATH_RE = /^\/hours\/osm-(?:node|way|relation)-\d{1,18}\.ics$/;
const SAFE_TZ_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
const PLACE_KV_PREFIX = "p9:";
const EDGE_CACHE_VER = "e11";

const TTL_PLACE_OPEN_SEC = 180 * 86400;   // 180 days for OSM/HERE places with hours
const TTL_PLACE_EMPTY_SEC = 14 * 86400;   // 14 days for 200 places with no listed hours
const TTL_NEGATIVE_SEC = 72 * 3600;       // 72 hours for 404 / unlisted queries
const TTL_RESOLVE_SEC = 90 * 86400;       // 90 days for placeId resolution
const TTL_MAPKIT_EDGE_SEC = 900;          // 15 min edge cache (with remaining-age max-age <= 25 min total)

const isValidFeedId = HC.isValidFeedId;
const parseBundleIds = HC.parseBundleIds;
const sitePlaceUrl = HC.sitePlaceUrl;
const isGooglePlaceId = (id) => HC.sourceForPlaceId(id) === "google";
const isOsmPlaceId = (id) => HC.sourceForPlaceId(id) === "osm";

function baseHeaders(contentType, cacheControl) {
    return new Headers({
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
    });
}

function applyApiCors(request, headers, isPublicIcs, allowedSet = ALLOWED_ORIGINS) {
    const origin = request.headers.get("Origin");
    if (isPublicIcs) {
        headers.set("Access-Control-Allow-Origin", "*");
        headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        return true;
    }
    headers.set("Vary", "Origin");
    headers.set("Access-Control-Expose-Headers", "X-Hours-Cache, X-Hours-Source");
    if (!origin) return true;
    if (allowedSet.has(origin)) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        return true;
    }
    return false;
}

function normText(raw, maxLen, lower = true) {
    const s = String(raw || "").normalize("NFC").replace(/\s+/g, " ").trim();
    return (lower ? s.toLowerCase() : s).slice(0, maxLen);
}

function parseCoord(raw) {
    if (raw === null || raw === undefined) return NaN;
    const s = String(raw).trim();
    return s ? Number(s) : NaN;
}

function snap50m(v) {
    return (Math.round(v * 2500) / 2500).toFixed(4);
}

function normalizeHolidays(raw) {
    const hol = normText(raw, 16, true);
    return hol === "none" || HC.isHolidayMode(hol) ? hol : "";
}

function canonicalCacheQuery(path, searchParams, isIcs) {
    const out = new URLSearchParams();
    if (isIcs) {
        if (path === "/hours/bundle.ics") {
            const ids = parseBundleIds(searchParams.get("ids"))
                .filter((id) => !isGooglePlaceId(id))
                .sort();
            if (ids.length) out.set("ids", ids.join(","));
            const tz = normText(searchParams.get("tz"), 64, false);
            if (tz && SAFE_TZ_RE.test(tz)) out.set("tz", tz);
            const name = normText(searchParams.get("name"), 120, false);
            if (name) out.set("name", name);
        } else if (OSM_ICS_PATH_RE.test(path)) {
            const tz = normText(searchParams.get("tz"), 64, false);
            if (tz && SAFE_TZ_RE.test(tz)) out.set("tz", tz);
        }
        const hol = normalizeHolidays(searchParams.get("holidays"));
        if (hol) out.set("holidays", hol);
    } else if (path === "/hours/place") {
        const placeId = normText(searchParams.get("placeId"), 300, false);
        if (placeId) {
            out.set("placeId", placeId);
        } else {
            const name = normText(searchParams.get("name"), 140, true);
            const lat = parseCoord(searchParams.get("lat"));
            const lng = parseCoord(searchParams.get("lng"));
            if (name) out.set("name", name);
            if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
                // Drop address when exact coordinates exist so clicking a POI and searching it share one cache key.
                out.set("lat", snap50m(lat));
                out.set("lng", snap50m(lng));
            } else {
                const address = normText(searchParams.get("address"), 200, true);
                if (address) out.set("address", address);
                const nearM = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec((searchParams.get("near") || "").trim());
                if (nearM) {
                    const nLat = Number(nearM[1]);
                    const nLng = Number(nearM[2]);
                    if (Number.isFinite(nLat) && Number.isFinite(nLng) && Math.abs(nLat) <= 90 && Math.abs(nLng) <= 180) {
                        out.set("near", `${nLat.toFixed(2)},${nLng.toFixed(2)}`);
                    }
                }
            }
        }
    } else if (path === "/hours/resolve") {
        const q = normText(searchParams.get("q"), 200, true);
        const name = normText(searchParams.get("name"), 140, true);
        const lat = parseCoord(searchParams.get("lat"));
        const lng = parseCoord(searchParams.get("lng"));
        if (q) out.set("q", q);
        if (name) out.set("name", name);
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            out.set("lat", snap50m(lat));
            out.set("lng", snap50m(lng));
        }
    }
    const qs = out.toString();
    return qs ? `?${qs}` : "";
}

/** Forward exact user coordinates to origin (never truncated to 50m grid) while stripping unknown params. */
function buildOriginQuery(path, searchParams, isIcs) {
    if (isIcs) return canonicalCacheQuery(path, searchParams, true);
    const out = new URLSearchParams();
    if (path === "/hours/place") {
        const placeId = normText(searchParams.get("placeId"), 300, false);
        if (placeId) {
            out.set("placeId", placeId);
        } else {
            const name = normText(searchParams.get("name"), 140, false);
            const address = normText(searchParams.get("address"), 200, false);
            const lat = parseCoord(searchParams.get("lat"));
            const lng = parseCoord(searchParams.get("lng"));
            if (name) out.set("name", name);
            if (address) out.set("address", address);
            if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
                out.set("lat", lat.toFixed(6));
                out.set("lng", lng.toFixed(6));
            } else {
                const nearM = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec((searchParams.get("near") || "").trim());
                if (nearM) out.set("near", `${Number(nearM[1]).toFixed(4)},${Number(nearM[2]).toFixed(4)}`);
            }
        }
    } else if (path === "/hours/resolve") {
        const q = normText(searchParams.get("q"), 200, false);
        const name = normText(searchParams.get("name"), 140, false);
        const lat = parseCoord(searchParams.get("lat"));
        const lng = parseCoord(searchParams.get("lng"));
        if (q) out.set("q", q);
        if (name) out.set("name", name);
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            out.set("lat", lat.toFixed(6));
            out.set("lng", lng.toFixed(6));
        }
    }
    const qs = out.toString();
    return qs ? `?${qs}` : "";
}

async function sha256Hex(str) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function originHeaders(request, env, accept, originOverride) {
    const h = {
        Accept: accept,
        "User-Agent": request.headers.get("User-Agent") || "9-5-Edge/2.0",
    };
    const ip = request.headers.get("CF-Connecting-IP") || "";
    if (ip) h["CF-Connecting-IP"] = ip;
    if (originOverride) h.Origin = originOverride;
    if (env.ORIGIN_SECRET) h["X-Origin-Secret"] = env.ORIGIN_SECRET;
    return h;
}

// ---------- Safe D1 + read-only KV fallback helpers (never throw uncaught 500s) ----------

async function dbGetQuery(env, cacheKey) {
    if (!env.HOURS_DB) return null;
    try {
        const row = await env.HOURS_DB
            .prepare("SELECT place_id, status, body, source, updated_at, expires_at FROM query_cache WHERE cache_key = ?1")
            .bind(cacheKey)
            .first();
        if (!row) return null;
        if (row.expires_at <= Math.floor(Date.now() / 1000)) return null;
        return row;
    } catch {
        return null;
    }
}

async function dbGetPlace(env, placeId) {
    if (!placeId || isGooglePlaceId(placeId)) return null;
    if (env.HOURS_DB) {
        try {
            const row = await env.HOURS_DB
                .prepare("SELECT place_id, json, source, updated_at FROM places WHERE place_id = ?1")
                .bind(placeId)
                .first();
            if (row?.json) {
                return { place: JSON.parse(row.json), raw: row.json, source: row.source, updatedAt: row.updated_at };
            }
        } catch { /* fall through */ }
    }
    // Read-only migration fallback to legacy HOURS_KV (zero KV writes).
    if (env.HOURS_KV) {
        try {
            const raw = await env.HOURS_KV.get(PLACE_KV_PREFIX + placeId);
            if (raw) {
                return { place: JSON.parse(raw), raw, source: HC.sourceForPlaceId(placeId), updatedAt: 0 };
            }
        } catch { /* ignore */ }
    }
    return null;
}

async function dbGetPlacesBatch(env, ids) {
    const out = new Map();
    const safeIds = ids.filter((id) => id && !isGooglePlaceId(id));
    if (!safeIds.length) return out;
    if (env.HOURS_DB) {
        try {
            const placeholders = safeIds.map((_, i) => `?${i + 1}`).join(",");
            const res = await env.HOURS_DB
                .prepare(`SELECT place_id, json, source, updated_at FROM places WHERE place_id IN (${placeholders})`)
                .bind(...safeIds)
                .all();
            for (const row of res?.results || []) {
                try {
                    out.set(row.place_id, { place: JSON.parse(row.json), updatedAt: row.updated_at });
                } catch { /* ignore malformed row */ }
            }
        } catch { /* fall through */ }
    }
    const missing = safeIds.filter((id) => !out.has(id));
    if (missing.length && env.HOURS_KV) {
        try {
            const kvHits = await Promise.all(missing.map((id) => env.HOURS_KV.get(PLACE_KV_PREFIX + id).catch(() => null)));
            kvHits.forEach((raw, i) => {
                if (!raw) return;
                try {
                    out.set(missing[i], { place: JSON.parse(raw), updatedAt: 0 });
                } catch { /* ignore */ }
            });
        } catch { /* ignore */ }
    }
    return out;
}

async function dbStorePlaceAndQuery(env, { cacheKey, placeId, bodyText, source, hasHours, ttlSec }) {
    if (!env.HOURS_DB || source === "google") return;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + ttlSec;
    const stmts = [];
    if (cacheKey) {
        stmts.push(
            env.HOURS_DB.prepare(
                "INSERT OR REPLACE INTO query_cache (cache_key, place_id, status, body, source, updated_at, expires_at) VALUES (?1, ?2, 200, ?3, ?4, ?5, ?6)",
            ).bind(cacheKey, placeId || null, bodyText, source || "", nowSec, expiresAt),
        );
    }
    if (placeId && !isGooglePlaceId(placeId)) {
        stmts.push(
            env.HOURS_DB.prepare(
                "INSERT OR REPLACE INTO places (place_id, json, source, has_hours, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            ).bind(placeId, bodyText, source || HC.sourceForPlaceId(placeId), hasHours ? 1 : 0, nowSec),
        );
    }
    if (!stmts.length) return;
    try {
        await env.HOURS_DB.batch(stmts);
    } catch { /* never crash request on cache write */ }
}

async function dbStoreNegativeQuery(env, cacheKey) {
    if (!env.HOURS_DB || !cacheKey) return;
    const nowSec = Math.floor(Date.now() / 1000);
    try {
        await env.HOURS_DB.prepare(
            "INSERT OR REPLACE INTO query_cache (cache_key, place_id, status, body, source, updated_at, expires_at) VALUES (?1, NULL, 404, ?2, '', ?3, ?4)",
        ).bind(cacheKey, JSON.stringify({ error: "Place not found" }), nowSec, nowSec + TTL_NEGATIVE_SEC).run();
    } catch { /* ignore */ }
}

function buildEdgeIcsFromPlace(place, rawId, searchParams) {
    if (!place || !Array.isArray(place.days)) return null;
    const isOsm = isOsmPlaceId(rawId);
    const requestedTz = isOsm ? normText(searchParams.get("tz"), 64, false) : "";
    const timeZone = HC.isValidTimeZone(place.timeZone)
        ? place.timeZone
        : (HC.isValidTimeZone(requestedTz)
            ? requestedTz
            : HC.offsetToTimeZone(place.utcOffsetMinutes));
    const holidays = normalizeHolidays(searchParams.get("holidays"));
    const feedQs = new URLSearchParams();
    if (isOsm && timeZone && timeZone !== "UTC") feedQs.set("tz", timeZone);
    if (holidays) feedQs.set("holidays", holidays);
    const feedQuery = feedQs.toString();
    const feedUrl = `https://9-5.app/hours/${encodeURIComponent(rawId)}.ics${feedQuery ? `?${feedQuery}` : ""}`;
    return HC.buildIcs({
        name: place.name,
        address: place.address,
        url: place.url,
        siteUrl: sitePlaceUrl(place.name, rawId),
        feedUrl,
        lat: place.lat,
        lng: place.lng,
        days: place.days.map((r) => (r == null ? undefined : r)),
        timeZone,
        key: rawId,
        refresh: "P1D",
        holidays,
        publicHoliday: place.publicHoliday,
    });
}

async function respondIcsWithEtag(request, bodyText, cacheState, cacheControl, etagSeed, edgeCache, edgeKey, ctx, isHead) {
    const etag = `W/"${(await sha256Hex(etagSeed)).slice(0, 20)}"`;
    const h = baseHeaders("text/calendar; charset=utf-8", cacheControl);
    applyApiCors(request, h, true);
    h.set("ETag", etag);
    h.set("X-Hours-Cache", cacheState);

    const inm = request.headers.get("If-None-Match");
    if (inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
        return new Response(null, { status: 304, headers: h });
    }
    if (edgeCache && edgeKey && cacheControl !== "no-store") {
        const storeH = new Headers(h);
        storeH.set("Cache-Control", "public, max-age=86400");
        ctx.waitUntil(edgeCache.put(edgeKey, new Response(bodyText, { status: 200, headers: storeH })).catch(() => {}));
    }
    return new Response(isHead ? null : bodyText, { status: 200, headers: h });
}

function rewriteShareMeta(response, { title, description, pageUrl }) {
    return new HTMLRewriter()
        .on("title", { element(el) { el.setInnerContent(title); } })
        .on('link[rel="canonical"]', { element(el) { el.setAttribute("href", pageUrl); } })
        .on('meta[name="description"]', { element(el) { el.setAttribute("content", description); } })
        .on('meta[property="og:title"]', { element(el) { el.setAttribute("content", title); } })
        .on('meta[property="og:description"]', { element(el) { el.setAttribute("content", description); } })
        .on('meta[property="og:url"]', { element(el) { el.setAttribute("content", pageUrl); } })
        .on('meta[name="twitter:title"]', { element(el) { el.setAttribute("content", title); } })
        .on('meta[name="twitter:description"]', { element(el) { el.setAttribute("content", description); } })
        .transform(response);
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.hostname === "www.9-5.app") {
            url.hostname = "9-5.app";
            return Response.redirect(url.toString(), 301);
        }
        if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
            const h = baseHeaders("text/plain; charset=utf-8", "no-store");
            h.set("Allow", "GET, HEAD, OPTIONS");
            return new Response("Method Not Allowed", { status: 405, headers: h });
        }

        const path = url.pathname;
        const isHead = request.method === "HEAD";
        const isIcs = path.startsWith("/hours/") && path.endsWith(".ics");
        const isPlaceOrResolve = path === "/hours/place" || path === "/hours/resolve";
        const isMapKitToken = path === "/hours/mapkit-token";
        const isApi = isIcs || isPlaceOrResolve || isMapKitToken;

        if (isApi && request.method === "OPTIONS") {
            const h = baseHeaders("text/plain; charset=utf-8", "max-age=86400");
            const allowedSet = isMapKitToken ? MAPKIT_TOKEN_ORIGINS : ALLOWED_ORIGINS;
            if (!applyApiCors(request, h, isIcs, allowedSet)) {
                return new Response("Forbidden", { status: 403, headers: baseHeaders("text/plain; charset=utf-8", "no-store") });
            }
            return new Response(null, { status: 204, headers: h });
        }

        const edgeCache = caches.default;

        // ---------- 1. Apple MapKit JS JWT endpoint (strict origin + remaining-TTL cache) ----------
        if (isMapKitToken && (request.method === "GET" || isHead)) {
            const reqOrigin = request.headers.get("Origin");
            const secFetchSite = request.headers.get("Sec-Fetch-Site") || "";
            const h = baseHeaders("application/json; charset=utf-8", "no-store");
            if (!applyApiCors(request, h, false, MAPKIT_TOKEN_ORIGINS)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: h });
            }
            // Reject script/scraper requests without an allowed Origin unless same-origin browser fetch.
            if (!reqOrigin && secFetchSite !== "same-origin") {
                return new Response(JSON.stringify({ error: "Origin required" }), { status: 403, headers: h });
            }
            const tokenOrigin = reqOrigin && MAPKIT_TOKEN_ORIGINS.has(reqOrigin) ? reqOrigin : "https://9-5.app";
            const cacheKey = new Request(`https://cache.9-5.internal/${EDGE_CACHE_VER}/mapkit-token/${encodeURIComponent(tokenOrigin)}`, { method: "GET" });

            const cached = await edgeCache.match(cacheKey);
            if (cached) {
                const cachedAt = Number(cached.headers.get("X-Cached-At") || 0);
                const ageSec = cachedAt ? Math.max(0, Math.floor(Date.now() / 1000) - cachedAt) : 0;
                const remSec = Math.max(60, TTL_MAPKIT_EDGE_SEC - ageSec);
                h.set("Cache-Control", `public, max-age=${Math.min(600, remSec)}`);
                h.set("X-Hours-Cache", "EDGE");
                return new Response(isHead ? null : cached.body, { status: 200, headers: h });
            }

            let upstreamRes;
            try {
                upstreamRes = await fetch(ORIGIN + path, {
                    method: "GET",
                    headers: originHeaders(request, env, "application/json", tokenOrigin),
                });
            } catch {
                return new Response(isHead ? null : JSON.stringify({ error: "Upstream unavailable" }), { status: 502, headers: h });
            }
            if (upstreamRes.status === 200) {
                const bodyText = await upstreamRes.text();
                const nowSec = Math.floor(Date.now() / 1000);
                const storeRes = new Response(bodyText, {
                    status: 200,
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        "Cache-Control": `public, max-age=${TTL_MAPKIT_EDGE_SEC}`,
                        "X-Cached-At": String(nowSec),
                    },
                });
                ctx.waitUntil(edgeCache.put(cacheKey, storeRes).catch(() => {}));
                h.set("Cache-Control", "public, max-age=600");
                h.set("X-Hours-Cache", "MISS");
                return new Response(isHead ? null : bodyText, { status: 200, headers: h });
            }
            return new Response(isHead ? null : upstreamRes.body, { status: upstreamRes.status, headers: h });
        }

        // ---------- 2. Stateless /hours/custom.ics for manually entered/edited hours (0 DB/origin cost) ----------
        if (path === "/hours/custom.ics" && (request.method === "GET" || isHead)) {
            const name = normText(url.searchParams.get("name"), 140, false) || "Custom Place";
            const address = normText(url.searchParams.get("addr"), 200, false);
            const rawHours = normText(url.searchParams.get("h"), 400, false);
            const tzRaw = normText(url.searchParams.get("tz"), 64, false);
            const timeZone = HC.isValidTimeZone(tzRaw) ? tzRaw : "UTC";
            const holidays = normalizeHolidays(url.searchParams.get("holidays"));
            const osmParsed = HC.parseOsmOpeningHoursFull(rawHours);
            const weekParsed = osmParsed ? null : HC.parseWeek(rawHours);
            const days = osmParsed?.days || (weekParsed?.found ? weekParsed.days : null);
            if (!days || !HC.hasOpenHours(days, osmParsed?.publicHoliday)) {
                const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                applyApiCors(request, errH, true);
                return new Response("Missing or invalid hours parameter", { status: 400, headers: errH });
            }
            const feedQs = new URLSearchParams({ name, h: rawHours, tz: timeZone });
            if (address) feedQs.set("addr", address);
            if (holidays) feedQs.set("holidays", holidays);
            const feedUrl = `https://9-5.app/hours/custom.ics?${feedQs.toString()}`;
            const ics = HC.buildIcs({
                name,
                address,
                url: HC.googleSearchUrl(name, address),
                siteUrl: "https://9-5.app/",
                feedUrl,
                days,
                timeZone,
                key: `custom:${name}|${address}|${rawHours}`,
                refresh: "P1D",
                holidays,
                publicHoliday: osmParsed?.publicHoliday,
            });
            return respondIcsWithEtag(
                request,
                ics,
                "EDGE-CUSTOM",
                "public, max-age=86400, s-maxage=604800",
                `custom|${new Date().getUTCFullYear()}|${feedQs.toString()}`,
                null,
                null,
                ctx,
                isHead,
            );
        }

        // ---------- 3. Place lookups, resolution, and .ics feeds ----------
        if ((isIcs || isPlaceOrResolve) && (request.method === "GET" || isHead)) {
            const checkHeaders = baseHeaders(
                isIcs ? "text/calendar; charset=utf-8" : "application/json; charset=utf-8",
                isIcs ? "public, max-age=86400, s-maxage=604800" : "public, max-age=86400, s-maxage=2592000",
            );
            if (!applyApiCors(request, checkHeaders, isIcs)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: checkHeaders });
            }

            const isBundleIcs = path === "/hours/bundle.ics";
            let rawIcsId = "";
            let bundleIds = [];
            if (isBundleIcs) {
                const parsedIds = parseBundleIds(url.searchParams.get("ids"));
                if (parsedIds.length === 0) {
                    const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                    applyApiCors(request, errH, true);
                    return new Response("Missing valid place ids", { status: 400, headers: errH });
                }
                bundleIds = parsedIds.filter((id) => !isGooglePlaceId(id)).sort();
                if (bundleIds.length === 0) {
                    const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                    applyApiCors(request, errH, true);
                    return new Response("Google-sourced places cannot be bundled in live feeds; download .ics instead", { status: 400, headers: errH });
                }
            } else if (isIcs) {
                const m = /^\/hours\/([^/]+)\.ics$/.exec(path);
                if (m) {
                    try { rawIcsId = decodeURIComponent(m[1]); } catch { rawIcsId = ""; }
                }
                if (!isValidFeedId(rawIcsId)) {
                    const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                    applyApiCors(request, errH, true);
                    return new Response("Not Found", { status: 404, headers: errH });
                }
            } else if (path === "/hours/place") {
                const pid = (url.searchParams.get("placeId") || "").trim();
                const nm = (url.searchParams.get("name") || "").trim();
                if (pid && !isValidFeedId(pid)) {
                    const errH = new Headers(checkHeaders);
                    errH.set("Cache-Control", "no-store");
                    return new Response(JSON.stringify({ error: "Invalid placeId" }), { status: 400, headers: errH });
                }
                if (!pid && nm.length < 2) {
                    const errH = new Headers(checkHeaders);
                    errH.set("Cache-Control", "no-store");
                    return new Response(JSON.stringify({ error: "Missing name or placeId" }), { status: 400, headers: errH });
                }
            } else if (path === "/hours/resolve") {
                const q = (url.searchParams.get("q") || "").trim();
                if (q.length < 2) {
                    const errH = new Headers(checkHeaders);
                    errH.set("Cache-Control", "no-store");
                    return new Response(JSON.stringify({ error: "Invalid q" }), { status: 400, headers: errH });
                }
            }

            // Google Place IDs must never be cached persistently (Google Maps Platform ToS §3.2.3(b)).
            const bypassPersistentCache = (isIcs && !isBundleIcs && isGooglePlaceId(rawIcsId))
                || (path === "/hours/place" && isGooglePlaceId((url.searchParams.get("placeId") || "").trim()));

            const canonicalSearch = canonicalCacheQuery(path, url.searchParams, isIcs);
            const cacheKey = `${EDGE_CACHE_VER}:${path}${canonicalSearch}`;
            const edgeCacheReq = new Request("https://cache.9-5.internal/" + await sha256Hex(cacheKey), { method: "GET" });

            // 3a. Tier 0: Cloudflare PoP Edge Cache (0 D1 reads, 0 origin hits)
            if (!bypassPersistentCache) {
                const edgeHit = await edgeCache.match(edgeCacheReq);
                if (edgeHit) {
                    const outH = new Headers(edgeHit.headers);
                    applyApiCors(request, outH, isIcs);
                    outH.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
                    outH.set("X-Hours-Cache", "EDGE");
                    const etag = outH.get("ETag");
                    const inm = request.headers.get("If-None-Match");
                    if (isIcs && etag && inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
                        return new Response(null, { status: 304, headers: outH });
                    }
                    return new Response(isHead ? null : edgeHit.body, { status: edgeHit.status, headers: outH });
                }
            }

            // 3b. Single .ics synthesis directly from D1 `places` (0 origin hits, 0 DB writes!)
            if (isIcs && !isBundleIcs && !bypassPersistentCache) {
                const hit = await dbGetPlace(env, rawIcsId);
                if (hit?.place) {
                    const synthesized = buildEdgeIcsFromPlace(hit.place, rawIcsId, url.searchParams);
                    if (synthesized) {
                        return respondIcsWithEtag(
                            request,
                            synthesized,
                            "EDGE-GEN",
                            "public, max-age=86400, s-maxage=604800",
                            `${cacheKey}|${new Date().getUTCFullYear()}|${hit.updatedAt}`,
                            edgeCache,
                            edgeCacheReq,
                            ctx,
                            isHead,
                        );
                    }
                }
            }

            // 3c. Bundle .ics synthesis from single D1 batch query + partial recovery for missing IDs!
            if (isBundleIcs) {
                const cachedMap = await dbGetPlacesBatch(env, bundleIds);
                const missingIds = bundleIds.filter((id) => !cachedMap.has(id));
                let partialFailure = false;

                if (missingIds.length > 0) {
                    const fetched = await Promise.allSettled(missingIds.map(async (id) => {
                        const res = await fetch(`${ORIGIN}/hours/place?placeId=${encodeURIComponent(id)}`, {
                            method: "GET",
                            headers: originHeaders(request, env, "application/json"),
                        });
                        if (res.status !== 200) return null;
                        const text = await res.text();
                        const parsed = JSON.parse(text);
                        const src = res.headers.get("X-Hours-Source") || HC.sourceForPlaceId(parsed?.placeId || id);
                        if (src !== "google" && parsed && Array.isArray(parsed.days)) {
                            const hasHours = parsed.days.some((d) => Array.isArray(d) && d.length > 0);
                            ctx.waitUntil(dbStorePlaceAndQuery(env, {
                                cacheKey: `${EDGE_CACHE_VER}:/hours/place?placeId=${encodeURIComponent(id)}`,
                                placeId: id,
                                bodyText: text,
                                source: src,
                                hasHours,
                                ttlSec: hasHours ? TTL_PLACE_OPEN_SEC : TTL_PLACE_EMPTY_SEC,
                            }));
                        }
                        return { id, place: parsed };
                    }));
                    for (const r of fetched) {
                        if (r.status === "fulfilled" && r.value?.place) {
                            cachedMap.set(r.value.id, { place: r.value.place, updatedAt: Math.floor(Date.now() / 1000) });
                        } else {
                            partialFailure = true;
                        }
                    }
                }

                const orderedPlaces = [];
                let maxUpdated = 0;
                const reqTz = normText(url.searchParams.get("tz"), 64, false);
                const fallbackTz = HC.isValidTimeZone(reqTz) ? reqTz : "UTC";
                for (const id of bundleIds) {
                    const entry = cachedMap.get(id);
                    if (!entry?.place || !Array.isArray(entry.place.days)) {
                        partialFailure = true;
                        continue;
                    }
                    if (entry.updatedAt > maxUpdated) maxUpdated = entry.updatedAt;
                    const p = entry.place;
                    const tz = HC.isValidTimeZone(p.timeZone)
                        ? p.timeZone
                        : (isOsmPlaceId(id) ? fallbackTz : HC.offsetToTimeZone(p.utcOffsetMinutes));
                    orderedPlaces.push({
                        name: p.name,
                        address: p.address,
                        url: p.url,
                        siteUrl: sitePlaceUrl(p.name, id),
                        lat: p.lat,
                        lng: p.lng,
                        days: p.days.map((r) => (r == null ? undefined : r)),
                        timeZone: tz,
                        key: id,
                        publicHoliday: p.publicHoliday,
                    });
                }

                if (orderedPlaces.length === 0) {
                    const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                    applyApiCors(request, errH, true);
                    return new Response(isHead ? null : "No places found", { status: 404, headers: errH });
                }

                const holidays = normalizeHolidays(url.searchParams.get("holidays"));
                const bundleName = normText(url.searchParams.get("name"), 120, false);
                const feedUrl = `https://9-5.app/hours/bundle.ics${canonicalSearch}`;
                const siteQs = new URLSearchParams({ bundle: bundleIds.join(",") });
                if (bundleName) siteQs.set("name", bundleName);
                if (holidays) siteQs.set("holidays", holidays);
                const synthesized = HC.buildBundleIcs({
                    name: bundleName,
                    places: orderedPlaces,
                    timeZone: fallbackTz,
                    siteUrl: `https://9-5.app/?${siteQs.toString()}`,
                    feedUrl,
                    refresh: "P1D",
                    holidays,
                });
                return respondIcsWithEtag(
                    request,
                    synthesized,
                    missingIds.length === 0 ? "EDGE-GEN" : "EDGE-MIX",
                    partialFailure ? "no-store" : "public, max-age=86400, s-maxage=604800",
                    `${cacheKey}|${new Date().getUTCFullYear()}|${maxUpdated}|${orderedPlaces.length}`,
                    partialFailure ? null : edgeCache,
                    partialFailure ? null : edgeCacheReq,
                    ctx,
                    isHead,
                );
            }

            // 3d. JSON API (`/hours/place`, `/hours/resolve`): check D1 `query_cache` (+ `places` for placeId)
            if (isPlaceOrResolve && !bypassPersistentCache) {
                const qHit = await dbGetQuery(env, cacheKey);
                if (qHit) {
                    if (qHit.status === 404) {
                        const negH = baseHeaders("application/json; charset=utf-8", "public, max-age=3600, s-maxage=86400");
                        applyApiCors(request, negH, false);
                        negH.set("X-Hours-Cache", "D1-NEG");
                        ctx.waitUntil(edgeCache.put(edgeCacheReq, new Response(qHit.body || '{"error":"Place not found"}', { status: 404, headers: negH })).catch(() => {}));
                        return new Response(isHead ? null : (qHit.body || '{"error":"Place not found"}'), { status: 404, headers: negH });
                    }
                    if (qHit.status === 200 && qHit.body) {
                        const hitH = new Headers(checkHeaders);
                        hitH.set("X-Hours-Cache", "D1");
                        if (qHit.source) hitH.set("X-Hours-Source", qHit.source);
                        const storeH = new Headers(hitH);
                        storeH.set("Cache-Control", "public, max-age=86400");
                        ctx.waitUntil(edgeCache.put(edgeCacheReq, new Response(qHit.body, { status: 200, headers: storeH })).catch(() => {}));
                        return new Response(isHead ? null : qHit.body, { status: 200, headers: hitH });
                    }
                }
                if (path === "/hours/place") {
                    const pid = normText(url.searchParams.get("placeId"), 300, false);
                    if (pid) {
                        const pHit = await dbGetPlace(env, pid);
                        if (pHit?.raw) {
                            const hitH = new Headers(checkHeaders);
                            hitH.set("X-Hours-Cache", "D1");
                            if (pHit.source) hitH.set("X-Hours-Source", pHit.source);
                            const storeH = new Headers(hitH);
                            storeH.set("Cache-Control", "public, max-age=86400");
                            ctx.waitUntil(edgeCache.put(edgeCacheReq, new Response(pHit.raw, { status: 200, headers: storeH })).catch(() => {}));
                            return new Response(isHead ? null : pHit.raw, { status: 200, headers: hitH });
                        }
                    }
                }
            }

            // 3e. Origin miss: fetch from authenticated Firebase Cloud Functions
            const originQuery = buildOriginQuery(path, url.searchParams, isIcs);
            let upstreamRes;
            try {
                upstreamRes = await fetch(ORIGIN + path + originQuery, {
                    method: "GET",
                    headers: originHeaders(request, env, isIcs ? "text/calendar" : "application/json"),
                });
            } catch {
                const errH = baseHeaders(isIcs ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "no-store");
                applyApiCors(request, errH, isIcs);
                return new Response(
                    isHead ? null : (isIcs ? "Upstream unavailable" : JSON.stringify({ error: "Upstream unavailable" })),
                    { status: 502, headers: errH },
                );
            }

            if (upstreamRes.status === 200) {
                const bodyText = await upstreamRes.text();
                const upstreamSource = upstreamRes.headers.get("X-Hours-Source") || "";
                const isGoogleResult = bypassPersistentCache || upstreamSource === "google";

                if (isIcs) {
                    if (isGoogleResult) {
                        const gh = baseHeaders("text/calendar; charset=utf-8", "public, max-age=300");
                        applyApiCors(request, gh, true);
                        gh.set("X-Hours-Cache", "BYPASS");
                        gh.set("X-Hours-Source", "google");
                        return new Response(isHead ? null : bodyText, { status: 200, headers: gh });
                    }
                    return respondIcsWithEtag(
                        request,
                        bodyText,
                        "MISS",
                        "public, max-age=86400, s-maxage=604800",
                        `${cacheKey}|${new Date().getUTCFullYear()}|${bodyText.length}`,
                        edgeCache,
                        edgeCacheReq,
                        ctx,
                        isHead,
                    );
                }

                const outH = new Headers(checkHeaders);
                if (upstreamSource) outH.set("X-Hours-Source", upstreamSource);
                if (isGoogleResult) {
                    outH.set("Cache-Control", "public, max-age=300");
                    outH.set("X-Hours-Cache", "BYPASS");
                    return new Response(isHead ? null : bodyText, { status: 200, headers: outH });
                }

                outH.set("X-Hours-Cache", "MISS");
                let placeId = "";
                let hasHours = true;
                let ttlSec = TTL_RESOLVE_SEC;
                if (path === "/hours/place") {
                    try {
                        const parsed = JSON.parse(bodyText);
                        placeId = typeof parsed?.placeId === "string" && isValidFeedId(parsed.placeId) ? parsed.placeId : "";
                        hasHours = Array.isArray(parsed?.days) && parsed.days.some((d) => Array.isArray(d) && d.length > 0);
                        ttlSec = hasHours ? TTL_PLACE_OPEN_SEC : TTL_PLACE_EMPTY_SEC;
                    } catch {
                        hasHours = false;
                        ttlSec = TTL_PLACE_EMPTY_SEC;
                    }
                }
                const storeH = new Headers(outH);
                storeH.set("Cache-Control", "public, max-age=86400");
                ctx.waitUntil(Promise.all([
                    edgeCache.put(edgeCacheReq, new Response(bodyText, { status: 200, headers: storeH })).catch(() => {}),
                    dbStorePlaceAndQuery(env, { cacheKey, placeId, bodyText, source: upstreamSource, hasHours, ttlSec }),
                ]));
                return new Response(isHead ? null : bodyText, { status: 200, headers: outH });
            }

            // Negative-cache 404 lookups on /hours/place & /hours/resolve to stop repeated Overpass/HERE/Google misses.
            if (upstreamRes.status === 404 && isPlaceOrResolve && !bypassPersistentCache) {
                const negBody = JSON.stringify({ error: "Place not found" });
                const negH = baseHeaders("application/json; charset=utf-8", "public, max-age=3600, s-maxage=86400");
                applyApiCors(request, negH, false);
                negH.set("X-Hours-Cache", "MISS-NEG");
                ctx.waitUntil(Promise.all([
                    edgeCache.put(edgeCacheReq, new Response(negBody, { status: 404, headers: negH })).catch(() => {}),
                    dbStoreNegativeQuery(env, cacheKey),
                ]));
                return new Response(isHead ? null : negBody, { status: 404, headers: negH });
            }

            const errH = baseHeaders(isIcs ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "no-store");
            applyApiCors(request, errH, isIcs);
            const retryAfter = upstreamRes.headers.get("Retry-After");
            if (retryAfter) errH.set("Retry-After", retryAfter);
            return new Response(isHead ? null : upstreamRes.body, { status: upstreamRes.status, headers: errH });
        }

        // ---------- 4. HTML shell (`/`, `/index.html`) from Workers Static Assets + verified OG rewriting ----------
        if ((request.method === "GET" || isHead) && (path === "/" || path === "/index.html")) {
            let assetRes;
            if (env.ASSETS) {
                assetRes = await env.ASSETS.fetch(new Request(new URL("/index.html", url), { method: "GET" }));
            } else {
                assetRes = await fetch(ORIGIN + "/index.html", { method: "GET" });
            }
            if (!assetRes || assetRes.status !== 200) {
                return new Response(isHead ? null : "Unavailable", {
                    status: 502,
                    headers: baseHeaders("text/plain; charset=utf-8", "no-store"),
                });
            }

            const outHeaders = baseHeaders("text/html; charset=utf-8", "no-cache");
            outHeaders.set("Content-Security-Policy", HTML_CSP);
            outHeaders.set("Permissions-Policy", "camera=(), microphone=(), payment=(), usb=(), geolocation=(self)");
            outHeaders.set("X-Hours-Cache", "ASSET");

            const qBundle = parseBundleIds(url.searchParams.get("bundle")).filter((id) => !isGooglePlaceId(id));
            const qBundleName = normText(url.searchParams.get("name"), 120, false);
            const qPlace = normText(url.searchParams.get("place"), 300, false);
            const qHol = normalizeHolidays(url.searchParams.get("holidays"));

            // Only rewrite OG tags from verified cached D1/KV place records (prevents OG phishing via arbitrary ?name=).
            if (qBundle.length >= 1) {
                const map = await dbGetPlacesBatch(env, qBundle);
                const names = qBundle.map((id) => map.get(id)?.place?.name).filter(Boolean).map(HC.clean);
                if (names.length > 0) {
                    const title = qBundleName
                        ? `${qBundleName} — Opening Hours (${names.length} places) · 9–5`
                        : `Opening Hours Bundle (${names.length} places) — 9–5`;
                    const description = `${names.join(", ")} — Add all opening hours to Apple Calendar, Google Calendar, or Outlook as Free weekly events.`;
                    const shareQs = new URLSearchParams({ bundle: qBundle.join(",") });
                    if (qBundleName) shareQs.set("name", qBundleName);
                    if (qHol) shareQs.set("holidays", qHol);
                    const rewritten = rewriteShareMeta(new Response(assetRes.body, { status: 200, headers: outHeaders }), {
                        title,
                        description: description.slice(0, 240),
                        pageUrl: `https://9-5.app/?${shareQs.toString()}`,
                    });
                    return isHead ? new Response(null, { status: 200, headers: outHeaders }) : rewritten;
                }
            }

            if (qPlace && isValidFeedId(qPlace) && !isGooglePlaceId(qPlace)) {
                const hit = await dbGetPlace(env, qPlace);
                const place = hit?.place;
                if (place?.name) {
                    const displayName = HC.clean(place.name);
                    const compact = place.days ? HC.formatCompactWeek(place.days.map((r) => (r == null ? undefined : r))) : "";
                    const addr = place.address ? ` · ${place.address}` : "";
                    const title = `${displayName} — Opening Hours (9–5)`;
                    const description = compact
                        ? `${compact}${addr}. Add weekly Free opening hours to Apple Calendar, Google Calendar, or Outlook.`
                        : `Add ${displayName}'s weekly opening hours to Apple Calendar, Google Calendar, or Outlook without blocking your schedule.`;
                    const pageUrl = sitePlaceUrl(displayName, qPlace) + (qHol ? `&holidays=${encodeURIComponent(qHol)}` : "");
                    const rewritten = rewriteShareMeta(new Response(assetRes.body, { status: 200, headers: outHeaders }), {
                        title,
                        description: description.slice(0, 240),
                        pageUrl,
                    });
                    return isHead ? new Response(null, { status: 200, headers: outHeaders }) : rewritten;
                }
            }

            return new Response(isHead ? null : assetRes.body, { status: 200, headers: outHeaders });
        }

        // ---------- 5. Any remaining static asset path (fallback if ASSETS binding matched) ----------
        if (env.ASSETS) {
            return env.ASSETS.fetch(request);
        }
        return new Response("Not Found", { status: 404, headers: baseHeaders("text/plain; charset=utf-8", "no-store") });
    },
};
