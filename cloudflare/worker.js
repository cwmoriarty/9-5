// Cloudflare Edge Worker serving https://9-5.app and https://www.9-5.app
// Provides Edge Cache + 30-day Workers KV `HOURS_KV`, edge-generated RFC 5545 .ics feeds,
// edge-cached static assets, and dynamic Open Graph metadata for shared place links.
import HC from "./hourscal.js";

const ORIGIN = "https://hours-calendar-516220.web.app";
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

const OSM_ICS_PATH_RE = /^\/hours\/osm-(?:node|way|relation)-\d{1,18}\.ics$/;
const GOOGLE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;
const HERE_ID_RE = /^here:[A-Za-z0-9:_-]{8,240}$/;
const OSM_ID_RE = /^osm-(?:node|way|relation)-\d{1,18}$/;
const SAFE_TZ_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
const STATIC_ASSET_RE = /^\/(?:app\.css|(?:app|preview|osm-hours)\.mjs|hourscal\.js|manifest\.webmanifest|robots\.txt|favicon\.(?:svg|ico)|apple-touch-icon\.png|icon-(?:192|512)\.png|og-card\.png)$/;
const STATIC_CACHE_VER = "s7";
const KV_PREFIX = "v9:";
const PLACE_KV_PREFIX = "p9:";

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

function isGooglePlaceId(id) {
    return Boolean(id) && !OSM_ID_RE.test(id) && !HERE_ID_RE.test(id) && GOOGLE_ID_RE.test(id);
}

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

function applyApiCors(request, headers, isPublicIcs) {
    const origin = request.headers.get("Origin");
    if (isPublicIcs) {
        headers.set("Access-Control-Allow-Origin", "*");
        headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        return true;
    }
    if (!origin) return true;
    if (ALLOWED_ORIGINS.has(origin)) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        headers.set("Vary", "Origin");
        return true;
    }
    return false;
}

function isValidFeedId(id) {
    return Boolean(id) && (OSM_ID_RE.test(id) || HERE_ID_RE.test(id) || GOOGLE_ID_RE.test(id));
}

function normText(raw, maxLen, lower = true) {
    const s = String(raw || "").normalize("NFC").trim();
    return (lower ? s.toLowerCase() : s).slice(0, maxLen);
}

function parseCoord(raw) {
    if (raw === null || raw === undefined) return NaN;
    const s = String(raw).trim();
    return s ? Number(s) : NaN;
}

function canonicalizeQuery(path, searchParams, isIcs) {
    const out = new URLSearchParams();
    if (isIcs) {
        if (path === "/hours/bundle.ics") {
            const ids = parseBundleIds(searchParams.get("ids")).sort();
            if (ids.length) out.set("ids", ids.join(","));
            const tz = normText(searchParams.get("tz"), 64, false);
            if (tz && SAFE_TZ_RE.test(tz)) out.set("tz", tz);
            const name = normText(searchParams.get("name"), 120, false);
            if (name) out.set("name", name);
        } else if (OSM_ICS_PATH_RE.test(path)) {
            const tz = normText(searchParams.get("tz"), 64, false);
            if (tz && SAFE_TZ_RE.test(tz)) out.set("tz", tz);
        }
        const hol = normText(searchParams.get("holidays"), 16, true);
        if (hol === "none" || HC.isHolidayMode(hol)) out.set("holidays", hol);
    } else if (path === "/hours/place") {
        const placeId = normText(searchParams.get("placeId"), 300, false);
        if (placeId) {
            out.set("placeId", placeId);
        } else {
            const name = normText(searchParams.get("name"), 140, true);
            const address = normText(searchParams.get("address"), 200, true);
            const lat = parseCoord(searchParams.get("lat"));
            const lng = parseCoord(searchParams.get("lng"));
            if (name) out.set("name", name);
            if (address) out.set("address", address);
            if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
                out.set("lat", lat.toFixed(4));
                out.set("lng", lng.toFixed(4));
            } else {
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
            out.set("lat", lat.toFixed(4));
            out.set("lng", lng.toFixed(4));
        }
    }
    const qs = out.toString();
    return qs ? `?${qs}` : "";
}

async function sha256Hex(str) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function kvTtlForResponse(isIcs, path, bodyText) {
    if (isIcs) return 7 * 86400;
    if (path === "/hours/place") {
        try {
            const parsed = JSON.parse(bodyText);
            const hasHours = Array.isArray(parsed?.days) && parsed.days.some((d) => Array.isArray(d));
            if (!hasHours) return 86400; // 1 day for places without listed hours
        } catch {
            return 86400;
        }
    }
    return 30 * 86400;
}

function sitePlaceUrl(name, placeId) {
    const qs = new URLSearchParams();
    if (name) qs.set("name", name);
    if (placeId) qs.set("place", placeId);
    const q = qs.toString();
    return q ? `https://9-5.app/?${q}` : "https://9-5.app/";
}

function buildEdgeIcsFromPlace(place, rawId, searchParams) {
    if (!place || !Array.isArray(place.days)) return null;
    const isOsm = OSM_ID_RE.test(rawId);
    const requestedTz = isOsm ? normText(searchParams.get("tz"), 64, false) : "";
    const timeZone = HC.isValidTimeZone(requestedTz)
        ? requestedTz
        : (HC.isValidTimeZone(place.timeZone)
            ? place.timeZone
            : HC.offsetToTimeZone(place.utcOffsetMinutes));
    const holRaw = normText(searchParams.get("holidays"), 16, true);
    const holidays = holRaw === "none" || HC.isHolidayMode(holRaw) ? holRaw : "";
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
        refresh: "PT12H",
        holidays,
        publicHoliday: place.publicHoliday,
    });
}

function rewriteShareMeta(response, { title, description, pageUrl }) {
    return new HTMLRewriter()
        .on("title", {
            element(el) { el.setInnerContent(title); },
        })
        .on('meta[name="description"]', {
            element(el) { el.setAttribute("content", description); },
        })
        .on('meta[property="og:title"]', {
            element(el) { el.setAttribute("content", title); },
        })
        .on('meta[property="og:description"]', {
            element(el) { el.setAttribute("content", description); },
        })
        .on('meta[property="og:url"]', {
            element(el) { el.setAttribute("content", pageUrl); },
        })
        .on('meta[name="twitter:title"]', {
            element(el) { el.setAttribute("content", title); },
        })
        .on('meta[name="twitter:description"]', {
            element(el) { el.setAttribute("content", description); },
        })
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
            return new Response("Method Not Allowed", {
                status: 405,
                headers: { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD, OPTIONS" },
            });
        }

        const path = url.pathname;
        const isIcs = path.startsWith("/hours/") && path.endsWith(".ics");
        const isPlaceOrResolve = path === "/hours/place" || path === "/hours/resolve";
        const isApi = isIcs || isPlaceOrResolve || path === "/hours/mapkit-token";

        if (isApi && request.method === "OPTIONS") {
            const h = baseHeaders("text/plain; charset=utf-8", "max-age=86400");
            if (!applyApiCors(request, h, isIcs)) return new Response("Forbidden", { status: 403 });
            return new Response(null, { status: 204, headers: h });
        }

        const clientIp = request.headers.get("CF-Connecting-IP") || "";
        const edgeCache = caches.default;
        const isHead = request.method === "HEAD";

        // Edge-cache short-lived MapKit JWTs per allowed Origin (25 min) to avoid hitting Cloud Functions on every page load.
        if (path === "/hours/mapkit-token" && (request.method === "GET" || request.method === "HEAD")) {
            const h = baseHeaders("application/json; charset=utf-8", "public, max-age=1500, s-maxage=1500");
            if (!applyApiCors(request, h, false)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: h });
            }
            h.set("Vary", "Origin");
            const reqOrigin = request.headers.get("Origin");
            const tokenOrigin = reqOrigin && ALLOWED_ORIGINS.has(reqOrigin) ? reqOrigin : "https://9-5.app";
            const cacheKey = new Request("https://cache.9-5.internal/v3/mapkit-token/" + encodeURIComponent(tokenOrigin), { method: "GET" });

            const cached = await edgeCache.match(cacheKey);
            if (cached) {
                h.set("X-Hours-Cache", "EDGE");
                return new Response(isHead ? null : cached.body, { status: 200, headers: h });
            }

            const upstreamHeaders = {
                Accept: "application/json",
                Origin: tokenOrigin,
                "User-Agent": request.headers.get("User-Agent") || "9-5-Edge/1.0",
            };
            if (clientIp) upstreamHeaders["CF-Connecting-IP"] = clientIp;
            let upstreamRes;
            try {
                upstreamRes = await fetch(ORIGIN + path, { method: "GET", headers: upstreamHeaders });
            } catch {
                const errH = baseHeaders("application/json; charset=utf-8", "no-store");
                applyApiCors(request, errH, false);
                errH.set("Vary", "Origin");
                return new Response(isHead ? null : JSON.stringify({ error: "Upstream unavailable" }), { status: 502, headers: errH });
            }
            if (upstreamRes.status === 200) {
                const bodyText = await upstreamRes.text();
                const storeRes = new Response(bodyText, {
                    status: 200,
                    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=1500" },
                });
                ctx.waitUntil(edgeCache.put(cacheKey, storeRes));
                h.set("X-Hours-Cache", "MISS");
                return new Response(isHead ? null : bodyText, { status: 200, headers: h });
            }
            const errHeaders = new Headers(upstreamRes.headers);
            applyApiCors(request, errHeaders, false);
            errHeaders.set("Vary", "Origin");
            errHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
            return new Response(isHead ? null : upstreamRes.body, { status: upstreamRes.status, headers: errHeaders });
        }

        if ((isIcs || isPlaceOrResolve) && (request.method === "GET" || request.method === "HEAD") && env.HOURS_KV) {
            const checkHeaders = baseHeaders(
                isIcs ? "text/calendar; charset=utf-8" : "application/json; charset=utf-8",
                isIcs ? "public, max-age=3600, s-maxage=604800" : "public, max-age=86400, s-maxage=2592000",
            );
            if (!applyApiCors(request, checkHeaders, isIcs)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: checkHeaders });
            }

            // Reject invalid API queries at the edge before burning KV reads or Cloud Function invocations.
            const isBundleIcs = path === "/hours/bundle.ics";
            let rawIcsId = "";
            let bundleIds = [];
            if (isBundleIcs) {
                bundleIds = parseBundleIds(url.searchParams.get("ids"));
                if (bundleIds.length === 0) {
                    const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                    applyApiCors(request, errH, true);
                    return new Response("Missing valid place ids", { status: 400, headers: errH });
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

            const canonicalSearch = canonicalizeQuery(path, url.searchParams, isIcs);
            // Hash canonical path+query so KV keys stay fixed-length (67 bytes) and never hit KV's 512-byte key cap.
            const kvKey = KV_PREFIX + await sha256Hex(path + canonicalSearch);
            const cacheKey = new Request("https://cache.9-5.internal/" + kvKey, { method: "GET" });
            const reqPlaceId = path === "/hours/place" ? (url.searchParams.get("placeId") || "").trim() : "";
            const skipPersistentCache =
                (isBundleIcs && bundleIds.some(isGooglePlaceId)) ||
                (isIcs && !isBundleIcs && isGooglePlaceId(rawIcsId)) ||
                (path === "/hours/place" && isGooglePlaceId(reqPlaceId));

            if (!skipPersistentCache) {
                const cachedRes = await edgeCache.match(cacheKey);
                if (cachedRes) {
                    const h = new Headers(checkHeaders);
                    h.set("X-Hours-Cache", "EDGE");
                    return new Response(isHead ? null : cachedRes.body, { status: 200, headers: h });
                }

                const kvVal = await env.HOURS_KV.get(kvKey);
                if (kvVal !== null) {
                    const storeRes = new Response(kvVal, {
                        status: 200,
                        headers: { "Content-Type": checkHeaders.get("Content-Type"), "Cache-Control": "public, max-age=86400" },
                    });
                    ctx.waitUntil(edgeCache.put(cacheKey, storeRes));
                    const h = new Headers(checkHeaders);
                    h.set("X-Hours-Cache", "KV");
                    return new Response(isHead ? null : kvVal, { status: 200, headers: h });
                }
            }

            // Fast path: synthesize .ics directly at the Cloudflare Edge from cached place JSON (`p9:<id>`)
            // in <1ms without waking Firebase Cloud Functions or repeating upstream HERE/OSM lookups.
            if (isBundleIcs && bundleIds.length > 0 && !skipPersistentCache) {
                const rawPlaces = await Promise.all(bundleIds.map((id) => env.HOURS_KV.get(PLACE_KV_PREFIX + id)));
                if (rawPlaces.every(Boolean)) {
                    try {
                        const tzParam = normText(url.searchParams.get("tz"), 64, false);
                        const fallbackTz = HC.isValidTimeZone(tzParam) ? tzParam : "UTC";
                        const holRaw = normText(url.searchParams.get("holidays"), 16, true);
                        const holidays = holRaw === "none" || HC.isHolidayMode(holRaw) ? holRaw : "";
                        const bundleName = normText(url.searchParams.get("name"), 120, false);
                        const parsedPlaces = rawPlaces.map((raw, i) => {
                            const p = JSON.parse(raw);
                            const id = bundleIds[i];
                            const tz = HC.isValidTimeZone(p.timeZone)
                                ? p.timeZone
                                : (OSM_ID_RE.test(id) ? fallbackTz : HC.offsetToTimeZone(p.utcOffsetMinutes));
                            return {
                                name: p.name,
                                address: p.address,
                                url: p.url,
                                siteUrl: sitePlaceUrl(p.name, id),
                                lat: p.lat,
                                lng: p.lng,
                                days: Array.isArray(p.days) ? p.days.map((r) => (r == null ? undefined : r)) : new Array(7).fill(undefined),
                                timeZone: tz,
                                key: id,
                                publicHoliday: p.publicHoliday,
                            };
                        });
                        const ics = HC.buildBundleIcs({
                            name: bundleName,
                            places: parsedPlaces,
                            timeZone: fallbackTz,
                            siteUrl: `https://9-5.app/?bundle=${encodeURIComponent(bundleIds.join(","))}`,
                            feedUrl: `https://9-5.app${path}${canonicalSearch}`,
                            refresh: "PT12H",
                            holidays,
                        });
                        if (ics) {
                            ctx.waitUntil(env.HOURS_KV.put(kvKey, ics, { expirationTtl: 7 * 86400 }));
                            const storeRes = new Response(ics, {
                                status: 200,
                                headers: { "Content-Type": checkHeaders.get("Content-Type"), "Cache-Control": "public, max-age=86400" },
                            });
                            ctx.waitUntil(edgeCache.put(cacheKey, storeRes));
                            const h = new Headers(checkHeaders);
                            h.set("X-Hours-Cache", "EDGE-GEN");
                            return new Response(isHead ? null : ics, { status: 200, headers: h });
                        }
                    } catch { /* fall through to origin */ }
                }
            } else if (isIcs && rawIcsId && !skipPersistentCache) {
                const placeJson = await env.HOURS_KV.get(PLACE_KV_PREFIX + rawIcsId);
                if (placeJson) {
                    try {
                        const ics = buildEdgeIcsFromPlace(JSON.parse(placeJson), rawIcsId, url.searchParams);
                        if (ics) {
                            ctx.waitUntil(env.HOURS_KV.put(kvKey, ics, { expirationTtl: 7 * 86400 }));
                            const storeRes = new Response(ics, {
                                status: 200,
                                headers: { "Content-Type": checkHeaders.get("Content-Type"), "Cache-Control": "public, max-age=86400" },
                            });
                            ctx.waitUntil(edgeCache.put(cacheKey, storeRes));
                            const h = new Headers(checkHeaders);
                            h.set("X-Hours-Cache", "EDGE-GEN");
                            return new Response(isHead ? null : ics, { status: 200, headers: h });
                        }
                    } catch { /* fall through to origin */ }
                }
            }

            const upstreamHeaders = {
                Accept: request.headers.get("Accept") || "*/*",
                Origin: request.headers.get("Origin") || "https://9-5.app",
                "User-Agent": request.headers.get("User-Agent") || "9-5-Edge/1.0",
            };
            if (clientIp) upstreamHeaders["CF-Connecting-IP"] = clientIp;

            let upstreamRes;
            try {
                upstreamRes = await fetch(ORIGIN + path + canonicalSearch, {
                    method: "GET",
                    headers: upstreamHeaders,
                });
            } catch {
                const errH = baseHeaders(isIcs ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "no-store");
                applyApiCors(request, errH, isIcs);
                const errBody = isIcs ? "Upstream unavailable" : JSON.stringify({ error: "Upstream unavailable" });
                return new Response(isHead ? null : errBody, { status: 502, headers: errH });
            }
            if (upstreamRes.status === 200) {
                const bodyText = await upstreamRes.text();
                const hoursSource = (upstreamRes.headers.get("X-Hours-Source") || "").toLowerCase();
                const isGoogleContent = path !== "/hours/resolve" && (skipPersistentCache || hoursSource === "google");
                if (!isGoogleContent) {
                    const ttl = kvTtlForResponse(isIcs, path, bodyText);
                    ctx.waitUntil(env.HOURS_KV.put(kvKey, bodyText, { expirationTtl: ttl }));
                    const storeRes = new Response(bodyText, {
                        status: 200,
                        headers: { "Content-Type": checkHeaders.get("Content-Type"), "Cache-Control": "public, max-age=86400" },
                    });
                    ctx.waitUntil(edgeCache.put(cacheKey, storeRes));

                    // Dual-write OSM/HERE placeId JSON so shared URLs (`?place=<id>`) and edge `.ics` generation hit KV instantly.
                    if (path === "/hours/place") {
                        try {
                            const parsed = JSON.parse(bodyText);
                            const pid = parsed?.placeId;
                            if (pid && isValidFeedId(pid) && !isGooglePlaceId(pid)) {
                                ctx.waitUntil(env.HOURS_KV.put(PLACE_KV_PREFIX + pid, bodyText, { expirationTtl: ttl }));
                                const pidCanonical = `/hours/place?placeId=${encodeURIComponent(pid)}`;
                                if (path + canonicalSearch !== pidCanonical) {
                                    ctx.waitUntil((async () => {
                                        const pidKvKey = KV_PREFIX + await sha256Hex(pidCanonical);
                                        await env.HOURS_KV.put(pidKvKey, bodyText, { expirationTtl: ttl });
                                    })());
                                }
                            }
                        } catch { /* ignore */ }
                    }
                }

                const h = new Headers(checkHeaders);
                if (isGoogleContent) h.set("Cache-Control", "public, max-age=300");
                h.set("X-Hours-Cache", isGoogleContent ? "BYPASS" : "MISS");
                return new Response(isHead ? null : bodyText, { status: 200, headers: h });
            }
            const errHeaders = new Headers(upstreamRes.headers);
            applyApiCors(request, errHeaders, isIcs);
            errHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
            return new Response(isHead ? null : upstreamRes.body, { status: upstreamRes.status, headers: errHeaders });
        }

        // Edge-cache static assets (CSS, JS, MJS, icons). Versioned `?v=...` URLs cache immutably for 1 year.
        if ((request.method === "GET" || request.method === "HEAD") && STATIC_ASSET_RE.test(path)) {
            const ver = (url.searchParams.get("v") || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 16);
            const hasVer = Boolean(ver) && path !== "/config.js";
            const edgeTtl = hasVer ? 31536000 : (/\.(?:svg|png|ico)$/.test(path) ? 604800 : 300);
            const staticCacheKey = new Request(`https://cache.9-5.internal/${STATIC_CACHE_VER}${path}${hasVer ? `?v=${ver}` : ""}`, { method: "GET" });
            const hit = await edgeCache.match(staticCacheKey);
            if (hit) {
                const outH = new Headers(hit.headers);
                outH.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
                outH.set("X-Hours-Cache", "EDGE");
                return new Response(isHead ? null : hit.body, { status: hit.status, headers: outH });
            }
            const originUrl = ORIGIN + path + (hasVer ? `?v=${ver}` : "");
            let res;
            try {
                res = await fetch(originUrl, { method: "GET", headers: { "Cache-Control": "no-cache" } });
            } catch {
                return new Response(isHead ? null : "Upstream unavailable", {
                    status: 502,
                    headers: baseHeaders("text/plain; charset=utf-8", "no-store"),
                });
            }
            if (res.status === 200) {
                const body = await res.arrayBuffer();
                const outH = new Headers(res.headers);
                if (hasVer) outH.set("Cache-Control", "public, max-age=31536000, immutable");
                outH.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
                outH.set("X-Hours-Cache", "MISS");
                const storeH = new Headers(outH);
                storeH.set("Cache-Control", hasVer ? "public, max-age=31536000, immutable" : `public, max-age=${edgeTtl}`);
                ctx.waitUntil(edgeCache.put(staticCacheKey, new Response(body, { status: 200, headers: storeH })));
                return new Response(isHead ? null : body, { status: 200, headers: outH });
            }
            const outH = new Headers(res.headers);
            outH.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
            return new Response(isHead ? null : res.body, { status: res.status, headers: outH });
        }

        // Edge-cached HTML shell for `/` with dynamic Open Graph metadata for shared `?name=...&place=...` links.
        if ((request.method === "GET" || request.method === "HEAD") && (path === "/" || path === "/index.html")) {
            const htmlCacheKey = new Request(`https://cache.9-5.internal/${STATIC_CACHE_VER}/index.html`, { method: "GET" });
            let htmlRes = await edgeCache.match(htmlCacheKey);
            let cacheState = "EDGE";
            if (!htmlRes) {
                cacheState = "MISS";
                let originRes;
                try {
                    originRes = await fetch(ORIGIN + "/index.html", { method: "GET", headers: { "Cache-Control": "no-cache" } });
                } catch {
                    return new Response(isHead ? null : "Upstream unavailable", {
                        status: 502,
                        headers: baseHeaders("text/plain; charset=utf-8", "no-store"),
                    });
                }
                if (originRes.status === 200) {
                    const htmlText = await originRes.text();
                    const storeH = new Headers(originRes.headers);
                    storeH.set("Cache-Control", "public, max-age=60");
                    ctx.waitUntil(edgeCache.put(htmlCacheKey, new Response(htmlText, { status: 200, headers: storeH })));
                    const outH = new Headers(originRes.headers);
                    outH.set("Cache-Control", "no-cache");
                    htmlRes = new Response(htmlText, { status: 200, headers: outH });
                } else {
                    const outH = new Headers(originRes.headers);
                    outH.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
                    return new Response(isHead ? null : originRes.body, { status: originRes.status, headers: outH });
                }
            }

            const outHeaders = new Headers(htmlRes.headers);
            outHeaders.set("Cache-Control", "no-cache");
            outHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
            outHeaders.set("X-Hours-Cache", cacheState);

            const qBundle = parseBundleIds(url.searchParams.get("bundle"));
            const qName = normText(url.searchParams.get("name"), 140, false);
            const qPlace = normText(url.searchParams.get("place"), 300, false);
            if (qBundle.length >= 2) {
                const names = [];
                if (env.HOURS_KV) {
                    const raws = await Promise.all(qBundle.map((id) => env.HOURS_KV.get(PLACE_KV_PREFIX + id)));
                    for (const raw of raws) {
                        if (!raw) continue;
                        try {
                            const p = JSON.parse(raw);
                            if (p?.name) names.push(HC.clean(p.name));
                        } catch { /* ignore */ }
                    }
                }
                const title = `Opening Hours Bundle (${qBundle.length} places) — 9–5`;
                const description = names.length
                    ? `${names.join(", ")} — Add all opening hours to Apple Calendar or Google Calendar as Free weekly events.`
                    : `Subscribe to opening hours for ${qBundle.length} places in Apple Calendar or Google Calendar without blocking your schedule.`;
                const rewritten = rewriteShareMeta(new Response(htmlRes.body, { status: 200, headers: outHeaders }), {
                    title,
                    description: description.slice(0, 240),
                    pageUrl: `https://9-5.app/?bundle=${encodeURIComponent(qBundle.join(","))}`,
                });
                return isHead ? new Response(null, { status: 200, headers: outHeaders }) : rewritten;
            }
            if (qName || (qPlace && isValidFeedId(qPlace))) {
                let place = null;
                if (qPlace && isValidFeedId(qPlace) && !isGooglePlaceId(qPlace) && env.HOURS_KV) {
                    try {
                        const raw = await env.HOURS_KV.get(PLACE_KV_PREFIX + qPlace);
                        if (raw) place = JSON.parse(raw);
                    } catch { /* ignore */ }
                }
                const displayName = HC.clean(place?.name || qName);
                if (displayName) {
                    const compact = place?.days ? HC.formatCompactWeek(place.days.map((r) => (r == null ? undefined : r))) : "";
                    const addr = place?.address ? ` · ${place.address}` : "";
                    const title = `${displayName} — Opening Hours (9–5)`;
                    const description = compact
                        ? `${compact}${addr}. Add weekly Free opening hours to Apple Calendar or Google Calendar.`
                        : `Add ${displayName}'s weekly opening hours to Apple Calendar or Google Calendar without blocking your schedule.`;
                    const rewritten = rewriteShareMeta(new Response(htmlRes.body, { status: 200, headers: outHeaders }), {
                        title,
                        description: description.slice(0, 240),
                        pageUrl: sitePlaceUrl(displayName, qPlace && isValidFeedId(qPlace) ? qPlace : ""),
                    });
                    return isHead ? new Response(null, { status: 200, headers: outHeaders }) : rewritten;
                }
            }
            return new Response(isHead ? null : htmlRes.body, { status: 200, headers: outHeaders });
        }

        const fwdHeaders = new Headers();
        for (const h of [
            "accept", "accept-encoding", "accept-language",
            "if-none-match", "if-modified-since",
            "origin", "access-control-request-method", "access-control-request-headers",
            "user-agent",
        ]) {
            const v = request.headers.get(h);
            if (v) fwdHeaders.set(h, v);
        }
        if (clientIp) fwdHeaders.set("CF-Connecting-IP", clientIp);
        let res;
        try {
            res = await fetch(ORIGIN + path + url.search, { method: request.method, headers: fwdHeaders, redirect: "manual" });
        } catch {
            return new Response(isHead ? null : "Upstream unavailable", {
                status: 502,
                headers: baseHeaders("text/plain; charset=utf-8", "no-store"),
            });
        }
        const outHeaders = new Headers(res.headers);
        if (path === "/sw.js" || path === "/config.js") {
            outHeaders.set("Cache-Control", "no-cache");
        }
        outHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
    },
};
