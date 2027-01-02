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
const EDGE_CACHE_VER = "e14";

const TTL_PLACE_OPEN_SEC = 180 * 86400;   // 180 days for OSM/HERE places with hours
const TTL_PLACE_EMPTY_SEC = 14 * 86400;   // 14 days for 200 places with no listed hours
const TTL_NEGATIVE_SEC = 72 * 3600;       // 72 hours for 404 / unlisted queries
const TTL_RESOLVE_SEC = 90 * 86400;       // 90 days for placeId resolution
const TTL_MAPKIT_EDGE_SEC = 900;          // 15 min edge cache (with remaining-age max-age <= 25 min total)
const TTL_SOCIAL_FOUND_SEC = 30 * 86400;  // 30 days for extracted business social profiles
const TTL_SOCIAL_EMPTY_SEC = 7 * 86400;   // 7 days for websites without IG/FB or unreachable
const SOCIAL_TOKEN_TTL_SEC = 600;         // 10 min HMAC token for non-D1 (Google) websites
const SOCIAL_HEAD_BYTES = 524288;         // 512 KiB head capture (<head>, JSON-LD, nav)
const SOCIAL_TAIL_BYTES = 262144;         // 256 KiB rolling tail capture (<footer> on large CMS sites)
const SOCIAL_MAX_READ_BYTES = 1572864;    // 1.5 MiB hard total stream read cap

const SOCIAL_SKIP_SUFFIXES = [
    "9-5.app", "google.com", "goo.gl", "apple.com", "instagram.com", "instagr.am",
    "facebook.com", "fb.com", "fb.me", "yelp.com", "tripadvisor.com",
    "doordash.com", "ubereats.com", "grubhub.com", "foursquare.com",
];

function isSkippedSocialHost(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
    return SOCIAL_SKIP_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

function toBase64Url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
    const norm = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

async function importSocialHmacKey(secret) {
    return crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(`social-v1:${secret}`),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
    );
}

async function signSocialToken(websiteUrl, placeName, placeAddress, secret) {
    if (!secret || (!websiteUrl && !placeName)) return "";
    try {
        const payload = JSON.stringify({
            u: websiteUrl || "",
            n: String(placeName || "").slice(0, 120),
            a: String(placeAddress || "").slice(0, 160),
            e: Math.floor(Date.now() / 1000) + SOCIAL_TOKEN_TTL_SEC,
        });
        const payloadBytes = new TextEncoder().encode(payload);
        const payloadB64 = toBase64Url(payloadBytes);
        const key = await importSocialHmacKey(secret);
        const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
        return `${payloadB64}.${toBase64Url(sig)}`;
    } catch {
        return "";
    }
}

async function verifySocialToken(token, secret) {
    if (!secret || !token || typeof token !== "string" || token.length > 1000) return null;
    const dot = token.indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
    try {
        const payloadB64 = token.slice(0, dot);
        const sigBytes = fromBase64Url(token.slice(dot + 1));
        const key = await importSocialHmacKey(secret);
        const ok = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(payloadB64));
        if (!ok) return null;
        const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
        if (!parsed || typeof parsed.e !== "number") return null;
        if (parsed.e < Math.floor(Date.now() / 1000)) return null;
        const cleanUrl = parsed.u ? HC.sanitizePublicWebUrl(parsed.u) : "";
        const name = typeof parsed.n === "string" ? parsed.n.slice(0, 120) : "";
        const address = typeof parsed.a === "string" ? parsed.a.slice(0, 160) : "";
        if (!cleanUrl && !name) return null;
        return { url: cleanUrl, name, address };
    } catch {
        return null;
    }
}

/**
 * Stream up to SOCIAL_MAX_READ_BYTES while preserving both head (<= 512 KiB) and tail (<= 256 KiB)
 * so <head> JSON-LD and <footer> social links are both captured on large Wix/Squarespace/Elementor pages.
 */
async function readBoundedHtml(response) {
    if (!response?.body) return "";
    const reader = response.body.getReader();
    const headChunks = [];
    let headLen = 0;
    const tailChunks = [];
    let tailLen = 0;
    let totalRead = 0;
    try {
        while (totalRead < SOCIAL_MAX_READ_BYTES) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            const allowed = SOCIAL_MAX_READ_BYTES - totalRead;
            const slice = value.byteLength > allowed ? value.subarray(0, allowed) : value;
            totalRead += slice.byteLength;

            if (headLen < SOCIAL_HEAD_BYTES) {
                const needHead = SOCIAL_HEAD_BYTES - headLen;
                if (slice.byteLength <= needHead) {
                    headChunks.push(slice);
                    headLen += slice.byteLength;
                } else {
                    headChunks.push(slice.subarray(0, needHead));
                    headLen = SOCIAL_HEAD_BYTES;
                    const rem = slice.subarray(needHead);
                    tailChunks.push(rem);
                    tailLen += rem.byteLength;
                }
            } else {
                tailChunks.push(slice);
                tailLen += slice.byteLength;
                while (tailLen > SOCIAL_TAIL_BYTES && tailChunks.length > 1) {
                    const dropped = tailChunks.shift();
                    tailLen -= dropped.byteLength;
                }
            }

            if (totalRead >= SOCIAL_MAX_READ_BYTES) {
                await reader.cancel().catch(() => {});
                break;
            }
        }
    } catch {
        // Return whatever partial HTML was safely streamed before timeout/abort.
    } finally {
        reader.releaseLock();
    }

    const headMerged = new Uint8Array(headLen);
    let offset = 0;
    for (const c of headChunks) {
        headMerged.set(c, offset);
        offset += c.byteLength;
    }
    const dec = new TextDecoder("utf-8", { fatal: false });
    if (tailLen === 0) return dec.decode(headMerged);

    const tailMerged = new Uint8Array(Math.min(tailLen, SOCIAL_TAIL_BYTES));
    let skip = Math.max(0, tailLen - SOCIAL_TAIL_BYTES);
    let tOff = 0;
    for (const c of tailChunks) {
        if (skip >= c.byteLength) {
            skip -= c.byteLength;
            continue;
        }
        const part = skip > 0 ? c.subarray(skip) : c;
        skip = 0;
        tailMerged.set(part, tOff);
        tOff += part.byteLength;
    }
    return `${dec.decode(headMerged)}\n${dec.decode(tailMerged)}`;
}

async function fetchSinglePublicHtml(startUrl) {
    let currentUrl = HC.sanitizePublicWebUrl(startUrl);
    if (!currentUrl) return { html: "", reachable: false };
    for (let hop = 0; hop <= 3; hop++) {
        let parsed;
        try { parsed = new URL(currentUrl); } catch { return { html: "", reachable: false }; }
        if (isSkippedSocialHost(parsed.hostname)) return { html: "", reachable: false };
        let res;
        try {
            res = await fetch(currentUrl, {
                method: "GET",
                redirect: "manual",
                signal: AbortSignal.timeout(3500),
                headers: {
                    Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "en-US,en;q=0.9",
                    "User-Agent": "Mozilla/5.0 (compatible; 9-5.app/1.0; +https://9-5.app)",
                },
            });
        } catch {
            return { html: "", reachable: false };
        }
        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("Location");
            await res.body?.cancel().catch(() => {});
            if (!loc || hop === 3) return { html: "", reachable: false };
            try {
                currentUrl = HC.sanitizePublicWebUrl(new URL(loc, currentUrl).toString());
            } catch {
                return { html: "", reachable: false };
            }
            if (!currentUrl) return { html: "", reachable: false };
            continue;
        }
        if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return { html: "", reachable: false };
        }
        const ct = (res.headers.get("Content-Type") || "").toLowerCase();
        if (ct && !ct.includes("text/html") && !ct.includes("application/xhtml+xml")) {
            await res.body?.cancel().catch(() => {});
            return { html: "", reachable: true };
        }
        const html = await readBoundedHtml(res);
        return { html, reachable: true };
    }
    return { html: "", reachable: false };
}

/** SSRF-hardened, redirect-validated, byte-bounded public HTML fetch (with https://www. retry on apex DNS/TLS errors). */
async function fetchPublicHtmlBounded(startUrl) {
    const first = await fetchSinglePublicHtml(startUrl);
    if (first.reachable) return first;
    try {
        const u = new URL(HC.sanitizePublicWebUrl(startUrl));
        if (!u.hostname.toLowerCase().startsWith("www.")) {
            u.protocol = "https:";
            u.hostname = `www.${u.hostname}`;
            return fetchSinglePublicHtml(u.toString());
        }
    } catch { /* ignore */ }
    return first;
}

function canonicalWebsiteCacheKey(rawUrl) {
    const clean = HC.sanitizePublicWebUrl(rawUrl);
    if (!clean) return "";
    try {
        const u = new URL(clean);
        const path = u.pathname.replace(/\/+$/, "") || "/";
        return `social:v3:${u.origin.toLowerCase()}${path}`;
    } catch {
        return "";
    }
}

function buildCompactMatchText(html) {
    if (!html) return "";
    const parts = [];
    const titleM = /<title[^>]*>([\s\S]{1,300}?)<\/title>/i.exec(html);
    if (titleM) parts.push(titleM[1]);
    const ldRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]{1,4000}?)<\/script>/gi;
    let m;
    let n = 0;
    while ((m = ldRe.exec(html)) !== null && n < 4) {
        n += 1;
        parts.push(m[1]);
    }
    const stripped = html
        .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
        .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (stripped.length <= 2400) {
        parts.push(stripped);
    } else {
        parts.push(stripped.slice(0, 1200), stripped.slice(-1200));
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 4096);
}

async function dbStoreSocialCache(env, cacheKey, data, foundAny) {
    if (!env.HOURS_DB || !cacheKey) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const ttl = foundAny ? TTL_SOCIAL_FOUND_SEC : TTL_SOCIAL_EMPTY_SEC;
    try {
        await env.HOURS_DB.prepare(
            "INSERT OR REPLACE INTO query_cache (cache_key, place_id, status, body, source, updated_at, expires_at) VALUES (?1, NULL, 200, ?2, 'social', ?3, ?4)",
        ).bind(cacheKey, JSON.stringify(data), nowSec, nowSec + ttl).run();
    } catch { /* ignore */ }
}

async function dbUpdatePlaceJson(env, placeId, placeObj, source) {
    if (!env.HOURS_DB || !placeId || isGooglePlaceId(placeId)) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const hasHours = Array.isArray(placeObj?.days) && placeObj.days.some((d) => Array.isArray(d) && d.length > 0);
    try {
        await env.HOURS_DB.prepare(
            "INSERT OR REPLACE INTO places (place_id, json, source, has_hours, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        ).bind(placeId, JSON.stringify(placeObj), source || HC.sourceForPlaceId(placeId), hasHours ? 1 : 0, nowSec).run();
    } catch { /* ignore */ }
}

async function extractAndCacheWebsiteSocial(env, websiteUrl, placeName, ctx, verifyMeta = null) {
    const cleanUrl = HC.sanitizePublicWebUrl(websiteUrl);
    const cacheKey = canonicalWebsiteCacheKey(cleanUrl);
    if (!cacheKey) return { instagram: "", facebook: "", phone: "", reachable: false, cached: false, match: { ok: false, strong: false } };
    const hit = await dbGetQuery(env, cacheKey);
    if (hit?.status === 200 && hit.body) {
        try {
            const parsed = JSON.parse(hit.body);
            const matchText = typeof parsed.matchText === "string" ? parsed.matchText : "";
            const match = verifyMeta
                ? HC.htmlMatchesPlace(matchText, { ...verifyMeta, url: cleanUrl })
                : { ok: true, strong: true };
            return {
                instagram: HC.normalizeInstagramUrl(parsed.instagram || ""),
                facebook: HC.normalizeFacebookUrl(parsed.facebook || ""),
                phone: HC.formatPhoneDisplay(parsed.phone || ""),
                reachable: parsed.reachable !== false,
                cached: true,
                match,
            };
        } catch { /* fall through */ }
    }
    const { html, reachable } = await fetchPublicHtmlBounded(cleanUrl);
    const extracted = html ? HC.extractSocialFromHtml(html, placeName) : { instagram: "", facebook: "", phone: "" };
    const match = verifyMeta
        ? HC.htmlMatchesPlace(html, { ...verifyMeta, url: cleanUrl })
        : { ok: true, strong: true };
    const payload = {
        instagram: extracted.instagram || "",
        facebook: extracted.facebook || "",
        phone: extracted.phone || "",
        reachable,
        matchText: html ? buildCompactMatchText(html) : "",
    };
    const foundAny = Boolean(payload.instagram || payload.facebook || payload.phone);
    if (ctx) ctx.waitUntil(dbStoreSocialCache(env, cacheKey, payload, foundAny));
    else await dbStoreSocialCache(env, cacheKey, payload, foundAny);
    return {
        instagram: payload.instagram,
        facebook: payload.facebook,
        phone: payload.phone,
        reachable,
        cached: false,
        match,
    };
}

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
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(self), payment=(), usb=()",
    });
}

async function enforceApiRateLimit(request, env, scope) {
    if (!env?.API_LIMITER) return true;
    const ip = (request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64);
    try {
        const { success } = await env.API_LIMITER.limit({ key: `${scope}:${ip}` });
        return Boolean(success);
    } catch {
        return true;
    }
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
        phone: place.phone,
        website: place.website,
        instagram: place.instagram,
        facebook: place.facebook,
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
        const isSocial = path === "/hours/social";
        const isApi = isIcs || isPlaceOrResolve || isMapKitToken || isSocial;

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
            if (!(await enforceApiRateLimit(request, env, "mapkit"))) {
                h.set("Retry-After", "60");
                return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429, headers: h });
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

        // ---------- 2b. Social & fallback phone extraction for verified business websites ----------
        if (isSocial && (request.method === "GET" || isHead)) {
            const h = baseHeaders("application/json; charset=utf-8", "no-store");
            if (!applyApiCors(request, h, false)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: h });
            }
            const reqOrigin = request.headers.get("Origin");
            const secFetchSite = request.headers.get("Sec-Fetch-Site") || "";
            if (!reqOrigin && secFetchSite !== "same-origin") {
                return new Response(JSON.stringify({ error: "Origin required" }), { status: 403, headers: h });
            }
            if (!(await enforceApiRateLimit(request, env, "social"))) {
                h.set("Retry-After", "60");
                return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429, headers: h });
            }

            const rawPid = normText(url.searchParams.get("placeId"), 300, false);
            const rawToken = (url.searchParams.get("st") || "").trim();
            const rawHint = (url.searchParams.get("hintUrl") || "").trim();
            const hintUrl = HC.sanitizePublicWebUrl(rawHint);

            if (rawPid) {
                if (!isValidFeedId(rawPid) || isGooglePlaceId(rawPid)) {
                    return new Response(JSON.stringify({ error: "Invalid placeId" }), { status: 400, headers: h });
                }
                const socialEdgeKey = new Request(
                    `https://cache.9-5.internal/${EDGE_CACHE_VER}/social/pid/${await sha256Hex(`${rawPid}|${hintUrl}`)}`,
                    { method: "GET" },
                );
                const edgeHit = await edgeCache.match(socialEdgeKey);
                if (edgeHit) {
                    const outH = new Headers(edgeHit.headers);
                    applyApiCors(request, outH, false);
                    outH.set("X-Hours-Cache", "EDGE");
                    return new Response(isHead ? null : edgeHit.body, { status: 200, headers: outH });
                }

                let hit = await dbGetPlace(env, rawPid);
                let place = hit?.place || null;
                let source = hit?.source || HC.sourceForPlaceId(rawPid);

                // Refresh once from origin if missing or cached prior to contact extraction (contactVer !== 1).
                if (!place || place.contactVer !== 1) {
                    try {
                        const up = await fetch(`${ORIGIN}/hours/place?placeId=${encodeURIComponent(rawPid)}`, {
                            method: "GET",
                            headers: originHeaders(request, env, "application/json"),
                        });
                        if (up.status === 200) {
                            const text = await up.text();
                            const parsed = JSON.parse(text);
                            const src = up.headers.get("X-Hours-Source") || HC.sourceForPlaceId(parsed?.placeId || rawPid);
                            if (src !== "google" && parsed && Array.isArray(parsed.days)) {
                                place = parsed;
                                source = src;
                            }
                        }
                    } catch { /* fall back to existing place record if any */ }
                }

                if (!place) {
                    return new Response(isHead ? null : JSON.stringify({ error: "Place not found" }), { status: 404, headers: h });
                }

                let phone = HC.formatPhoneDisplay(place.phone || "");
                let website = HC.sanitizePublicWebUrl(place.website || "");
                let instagram = HC.normalizeInstagramUrl(place.instagram || "");
                let facebook = HC.normalizeFacebookUrl(place.facebook || "");
                let websiteReachable = Boolean(place.websiteReachable);
                let cacheState = Number(place.socialChecked) >= 3 ? "D1" : "MISS";

                // 1. Evaluate the provider's own website first (cached in D1 for 7–30 days).
                let primaryReachable = websiteReachable;
                if (website && (Number(place.socialChecked) < 3 || (!instagram && !facebook))) {
                    const extracted = await extractAndCacheWebsiteSocial(env, website, place.name || "", ctx);
                    primaryReachable = extracted.reachable;
                    websiteReachable = extracted.reachable;
                    if (extracted.cached) cacheState = "D1";
                    if (!instagram && extracted.instagram) instagram = extracted.instagram;
                    if (!facebook && extracted.facebook) facebook = extracted.facebook;
                    if (!phone && extracted.phone) phone = extracted.phone;
                }

                // 2. When provider website is missing, unreachable (stale HERE domain), or lacked IG/FB,
                //    evaluate a client-supplied Apple MapKit JS website hint ONLY after verifying HTML matches this place.
                let healedByHint = false;
                if (hintUrl && hintUrl !== website && (!website || !primaryReachable || (!instagram && !facebook))) {
                    const hintRes = await extractAndCacheWebsiteSocial(env, hintUrl, place.name || "", ctx, {
                        name: place.name || "",
                        address: place.address || "",
                        phone: place.phone || "",
                    });
                    if (hintRes.reachable && hintRes.match.ok) {
                        websiteReachable = true;
                        if (!instagram && hintRes.instagram) instagram = hintRes.instagram;
                        if (!facebook && hintRes.facebook) facebook = hintRes.facebook;
                        if (!website || !primaryReachable || hintRes.instagram || hintRes.facebook) {
                            website = hintUrl;
                        }
                        if (hintRes.phone && (!phone || !primaryReachable)) {
                            phone = hintRes.phone;
                        }
                        // Persist healed contacts back into D1 `places` only when BOTH name and location/domain verified.
                        if (hintRes.match.strong && (!place.website || !primaryReachable || (!place.instagram && !place.facebook))) {
                            healedByHint = true;
                        }
                    }
                }

                if (Number(place.socialChecked) < 3 || healedByHint) {
                    const persistObj = healedByHint
                        ? { ...place, phone, website, instagram, facebook, websiteReachable, contactVer: 1, socialChecked: 3 }
                        : {
                            ...place,
                            phone: place.phone || phone,
                            website: place.website || website,
                            instagram: place.instagram || instagram,
                            facebook: place.facebook || facebook,
                            websiteReachable: primaryReachable,
                            contactVer: 1,
                            socialChecked: 3,
                        };
                    ctx.waitUntil(dbUpdatePlaceJson(env, rawPid, persistObj, source));
                }

                const body = JSON.stringify({ phone, website, instagram, facebook, websiteReachable });
                h.set("Cache-Control", "public, max-age=86400, s-maxage=604800");
                h.set("X-Hours-Cache", cacheState);
                const storeH = new Headers(h);
                storeH.set("Cache-Control", "public, max-age=86400");
                ctx.waitUntil(edgeCache.put(socialEdgeKey, new Response(body, { status: 200, headers: storeH })).catch(() => {}));
                return new Response(isHead ? null : body, { status: 200, headers: h });
            }

            if (rawToken) {
                const verified = await verifySocialToken(rawToken, env.ORIGIN_SECRET || "");
                if (!verified) {
                    return new Response(JSON.stringify({ error: "Invalid or expired token" }), { status: 403, headers: h });
                }
                const socialEdgeKey = new Request(
                    `https://cache.9-5.internal/${EDGE_CACHE_VER}/social/url/${await sha256Hex(`${verified.url}|${hintUrl}`)}`,
                    { method: "GET" },
                );
                const edgeHit = await edgeCache.match(socialEdgeKey);
                if (edgeHit) {
                    const outH = new Headers(edgeHit.headers);
                    applyApiCors(request, outH, false);
                    outH.set("X-Hours-Cache", "EDGE");
                    return new Response(isHead ? null : edgeHit.body, { status: 200, headers: outH });
                }
                let website = verified.url;
                let instagram = "";
                let facebook = "";
                let phone = "";
                let websiteReachable = false;
                let wasCached = false;
                if (verified.url) {
                    const extracted = await extractAndCacheWebsiteSocial(env, verified.url, verified.name, ctx);
                    instagram = extracted.instagram || "";
                    facebook = extracted.facebook || "";
                    phone = extracted.phone || "";
                    websiteReachable = extracted.reachable;
                    wasCached = extracted.cached;
                }
                if (hintUrl && hintUrl !== website && (!website || !websiteReachable || (!instagram && !facebook))) {
                    const hintRes = await extractAndCacheWebsiteSocial(env, hintUrl, verified.name, ctx, {
                        name: verified.name,
                        address: verified.address,
                    });
                    if (hintRes.reachable && hintRes.match.ok) {
                        websiteReachable = true;
                        if (!instagram && hintRes.instagram) instagram = hintRes.instagram;
                        if (!facebook && hintRes.facebook) facebook = hintRes.facebook;
                        if (!website || !websiteReachable || hintRes.instagram || hintRes.facebook) website = hintUrl;
                        if (!phone && hintRes.phone) phone = hintRes.phone;
                    }
                }
                const body = JSON.stringify({ phone, website, instagram, facebook, websiteReachable });
                h.set("Cache-Control", "public, max-age=3600");
                h.set("X-Hours-Cache", wasCached ? "D1" : "MISS");
                ctx.waitUntil(edgeCache.put(socialEdgeKey, new Response(body, { status: 200, headers: h })).catch(() => {}));
                return new Response(isHead ? null : body, { status: 200, headers: h });
            }

            return new Response(JSON.stringify({ error: "Missing placeId or token" }), { status: 400, headers: h });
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
            if (isPlaceOrResolve && !(await enforceApiRateLimit(request, env, "place"))) {
                const rlH = new Headers(checkHeaders);
                rlH.set("Cache-Control", "no-store");
                rlH.set("Retry-After", "60");
                return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429, headers: rlH });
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
                        phone: p.phone,
                        website: p.website,
                        instagram: p.instagram,
                        facebook: p.facebook,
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
                        if (pHit?.raw && pHit.place?.contactVer === 1) {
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
                    let outBody = bodyText;
                    if (path === "/hours/place" && env.ORIGIN_SECRET) {
                        try {
                            const parsed = JSON.parse(bodyText);
                            if (parsed && (!parsed.instagram || !parsed.facebook)) {
                                const st = await signSocialToken(parsed.website || "", parsed.name || "", parsed.address || "", env.ORIGIN_SECRET);
                                if (st) outBody = JSON.stringify({ ...parsed, socialToken: st });
                            }
                        } catch { /* keep original body */ }
                    }
                    return new Response(isHead ? null : outBody, { status: 200, headers: outH });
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
