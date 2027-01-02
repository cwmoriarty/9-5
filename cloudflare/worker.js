// Cloudflare Edge Worker serving https://9-5.app and https://www.9-5.app
// - Static assets (`public/*`) served via Workers Static Assets (0 Worker invocations, 0 origin egress)
// - Durable place cache & negative cache via Cloudflare D1 (`HOURS_DB`), with read-only `HOURS_KV` fallback
// - Edge-synthesized RFC 5545 .ics feeds (single, bundle, and stateless /hours/custom.ics) with weak ETag/304
// - Direct Cloud Run origin with `X-Origin-Secret` auth, rate limits, daily D1 GC, and verified OG rewriting
import HC from "./hourscal.js";

const ORIGIN = "https://hours-ymigfjj3jq-uc.a.run.app";
const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob: https://cdn.apple-mapkit.com https://*.apple-mapkit.com https://unpkg.com/leaflet@1.9.4/ https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://cdn.apple-mapkit.com https://*.apple-mapkit.com https://unpkg.com/leaflet@1.9.4/; img-src 'self' data: blob: https://*.apple-mapkit.com https://*.ls.apple.com https://tile.openstreetmap.org https://unpkg.com/leaflet@1.9.4/; font-src 'self' https://*.apple-mapkit.com; connect-src 'self' blob: https://*.apple-mapkit.com https://*.ls.apple.com https://nominatim.openstreetmap.org https://overpass-api.de https://overpass.private.coffee https://9-5.app https://cloudflareinsights.com; worker-src 'self' blob: https://*.apple-mapkit.com; frame-src https://*.apple-mapkit.com; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'";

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
// Stable D1 query_cache namespace (bump only on breaking schema changes so deploys keep D1 warm).
const D1_QUERY_VER = "q12";
// PoP Edge Cache namespace (safe to bump on Worker releases without invalidating D1).
const EDGE_CACHE_VER = "e15";

const TTL_PLACE_OPEN_SEC = 180 * 86400;       // 180 days D1 query_cache for OSM/HERE places with hours
const TTL_PLACE_EMPTY_SEC = 14 * 86400;       // 14 days for 200 places with no listed hours
const TTL_PLACE_SWR_OPEN_SEC = 60 * 86400;    // Background refresh places older than 60 days
const TTL_PLACE_SWR_EMPTY_SEC = 14 * 86400;   // Background refresh empty-hours places older than 14 days
const TTL_NEGATIVE_SEC = 72 * 3600;           // 72 hours for 404 / unlisted queries
const TTL_RESOLVE_SEC = 90 * 86400;           // 90 days for placeId resolution
const TTL_MAPKIT_EDGE_SEC = 900;              // 15 min edge cache (with remaining-age max-age <= 25 min total)
const TTL_SOCIAL_FOUND_SEC = 30 * 86400;      // 30 days for extracted business social profiles
const TTL_SOCIAL_EMPTY_SEC = 7 * 86400;       // 7 days for websites without IG/FB or confirmed dead
const TTL_SOCIAL_TRANSIENT_SEC = 900;         // 15 min for 5xx/timeout transient fetch errors
const SOCIAL_TOKEN_TTL_SEC = 600;             // 10 min HMAC token for non-D1 (Google) websites
const SOCIAL_HEAD_BYTES = 524288;             // 512 KiB head capture (<head>, JSON-LD, nav)
const SOCIAL_TAIL_BYTES = 262144;             // 256 KiB rolling tail capture (<footer> on large CMS sites)
const SOCIAL_MAX_READ_BYTES = 1572864;        // 1.5 MiB hard total stream read cap

const SOCIAL_SKIP_SUFFIXES = [
    "9-5.app", "google.com", "goo.gl", "apple.com", "instagram.com", "instagr.am",
    "facebook.com", "fb.com", "fb.me", "yelp.com", "tripadvisor.com",
    "doordash.com", "ubereats.com", "grubhub.com", "foursquare.com",
    "web.app", "firebaseapp.com", "workers.dev", "run.app", "pages.dev", "appspot.com",
];

function isSkippedSocialHost(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
    return SOCIAL_SKIP_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

function normalizeIpKey(rawIp) {
    const ip = String(rawIp || "unknown").trim().toLowerCase().replace(/^::ffff:/, "");
    if (!ip.includes(":")) return ip.slice(0, 64) || "unknown";
    const parts = ip.split("::");
    const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
    const right = parts[1] ? parts[1].split(":").filter(Boolean) : [];
    const fill = parts.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0;
    const full = [...left, ...Array(fill).fill("0"), ...right].slice(0, 4).map((g) => g.padStart(4, "0"));
    return `${full.join(":")}::/64`;
}

function isAllowedBrowserRequest(request, allowedSet) {
    const origin = request.headers.get("Origin");
    if (origin) return allowedSet.has(origin);
    if ((request.headers.get("Sec-Fetch-Site") || "") === "same-origin") return true;
    const referer = request.headers.get("Referer") || "";
    if (referer) {
        try {
            return allowedSet.has(new URL(referer).origin);
        } catch { /* ignore */ }
    }
    return false;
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
        const payloadB64 = toBase64Url(new TextEncoder().encode(payload));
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

/**
 * Fetch a single public URL with strict SSRF & redirect bounds.
 * Returns { html, status } where status is "ok" | "blocked" | "dead" | "transient".
 */
async function fetchSinglePublicHtml(startUrl) {
    let currentUrl = HC.sanitizePublicWebUrl(startUrl);
    if (!currentUrl) return { html: "", status: "dead" };
    for (let hop = 0; hop <= 3; hop++) {
        let parsed;
        try { parsed = new URL(currentUrl); } catch { return { html: "", status: "dead" }; }
        if (isSkippedSocialHost(parsed.hostname)) return { html: "", status: "blocked" };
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
        } catch (err) {
            const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
            return { html: "", status: isTimeout ? "transient" : "dead" };
        }
        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("Location");
            await res.body?.cancel().catch(() => {});
            if (!loc || hop === 3) return { html: "", status: "dead" };
            try {
                currentUrl = HC.sanitizePublicWebUrl(new URL(loc, currentUrl).toString());
            } catch {
                return { html: "", status: "dead" };
            }
            if (!currentUrl) return { html: "", status: "dead" };
            continue;
        }
        if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            if (res.status === 401 || res.status === 403 || res.status === 405 || res.status === 406 || res.status === 429) {
                return { html: "", status: "blocked" };
            }
            if (res.status >= 500) {
                return { html: "", status: "transient" };
            }
            return { html: "", status: "dead" };
        }
        const ct = (res.headers.get("Content-Type") || "").toLowerCase();
        if (ct && !ct.includes("text/html") && !ct.includes("application/xhtml+xml")) {
            await res.body?.cancel().catch(() => {});
            return { html: "", status: "ok" };
        }
        const html = await readBoundedHtml(res);
        return { html, status: "ok" };
    }
    return { html: "", status: "dead" };
}

const STATUS_RANK = { ok: 3, blocked: 2, transient: 1, dead: 0 };

/** SSRF-hardened, redirect-validated, byte-bounded public HTML fetch with http -> https -> https://www retry ladder. */
async function fetchPublicHtmlBounded(startUrl) {
    const cleanStart = HC.sanitizePublicWebUrl(startUrl);
    if (!cleanStart) return { html: "", status: "dead" };
    const candidates = [cleanStart];
    try {
        const u = new URL(cleanStart);
        if (u.protocol === "http:") {
            const httpsU = new URL(cleanStart);
            httpsU.protocol = "https:";
            candidates.push(httpsU.toString());
        }
        if (!u.hostname.toLowerCase().startsWith("www.")) {
            const wwwU = new URL(cleanStart);
            wwwU.protocol = "https:";
            wwwU.hostname = `www.${u.hostname}`;
            candidates.push(wwwU.toString());
        }
    } catch { /* ignore */ }

    let best = { html: "", status: "dead" };
    for (const cand of candidates) {
        const res = await fetchSinglePublicHtml(cand);
        if (res.status === "ok" || res.status === "blocked") return res;
        if ((STATUS_RANK[res.status] ?? 0) > (STATUS_RANK[best.status] ?? 0)) best = res;
    }
    return best;
}

function canonicalWebsiteCacheKey(rawUrl) {
    const clean = HC.sanitizePublicWebUrl(rawUrl);
    if (!clean) return "";
    try {
        const u = new URL(clean);
        const host = u.hostname.toLowerCase().replace(/^www\./, "");
        const path = u.pathname.replace(/\/+$/, "") || "/";
        return `social:v4:${host}${path}`;
    } catch {
        return "";
    }
}

function buildCompactMatchText(html) {
    if (!html) return "";
    const parts = [];
    const titleM = /<title\b[^>]*>([\s\S]{1,300}?)<\/title>/i.exec(html);
    if (titleM) parts.push(titleM[1]);
    const ldRe = /<script\b[^>]*type\s*=\s*["']application\/ld\+json(?:\s*;[^"']*)?["'][^>]*>([\s\S]{1,4000}?)<\/script>/gi;
    let m;
    let n = 0;
    while ((m = ldRe.exec(html)) !== null && n < 4) {
        n += 1;
        parts.push(m[1].replace(/"[^"]+"\s*:/g, " "));
    }
    const stripped = html
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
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

async function dbStoreSocialCache(env, cacheKey, data, status, foundAny) {
    if (!env.HOURS_DB || !cacheKey) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const ttl = status === "transient"
        ? TTL_SOCIAL_TRANSIENT_SEC
        : (foundAny ? TTL_SOCIAL_FOUND_SEC : TTL_SOCIAL_EMPTY_SEC);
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

async function extractAndCacheWebsiteSocial(env, websiteUrl, placeName, ctx, verifyMeta = null, { skipCache = false } = {}) {
    const cleanUrl = HC.sanitizePublicWebUrl(websiteUrl);
    const cacheKey = canonicalWebsiteCacheKey(cleanUrl);
    if (!cacheKey) return { instagram: "", facebook: "", phone: "", status: "dead", cached: false, match: { ok: false, strong: false } };
    if (!skipCache) {
        const hit = await dbGetQuery(env, cacheKey);
        if (hit?.status === 200 && hit.body) {
            try {
                const parsed = JSON.parse(hit.body);
                const matchText = typeof parsed.matchText === "string" ? parsed.matchText : "";
                const match = verifyMeta
                    ? HC.htmlMatchesPlace(matchText, { ...verifyMeta, url: cleanUrl })
                    : { ok: true, strong: true };
                const status = parsed.status || (parsed.reachable === false ? "dead" : "ok");
                return {
                    instagram: HC.normalizeInstagramUrl(parsed.instagram || ""),
                    facebook: HC.normalizeFacebookUrl(parsed.facebook || ""),
                    phone: HC.formatPhoneDisplay(parsed.phone || ""),
                    status,
                    cached: true,
                    match,
                };
            } catch { /* fall through */ }
        }
    }
    const { html, status } = await fetchPublicHtmlBounded(cleanUrl);
    const extracted = html ? HC.extractSocialFromHtml(html, placeName) : { instagram: "", facebook: "", phone: "" };
    const match = verifyMeta
        ? HC.htmlMatchesPlace(html, { ...verifyMeta, url: cleanUrl })
        : { ok: true, strong: true };
    const payload = {
        instagram: extracted.instagram || "",
        facebook: extracted.facebook || "",
        phone: extracted.phone || "",
        status,
        matchText: html ? buildCompactMatchText(html) : "",
    };
    const foundAny = Boolean(payload.instagram || payload.facebook || payload.phone);
    // Never write unverified hintUrl probes or Google-derived results into D1 cache.
    const shouldCache = !skipCache && (!verifyMeta || match.ok);
    if (shouldCache) {
        if (ctx) ctx.waitUntil(dbStoreSocialCache(env, cacheKey, payload, status, foundAny));
        else await dbStoreSocialCache(env, cacheKey, payload, status, foundAny);
    }
    return {
        instagram: payload.instagram,
        facebook: payload.facebook,
        phone: payload.phone,
        status,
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

async function enforceRateLimit(request, env, bindingName, scope) {
    const limiter = env?.[bindingName];
    if (!limiter) return true;
    const ip = normalizeIpKey(request.headers.get("CF-Connecting-IP") || "unknown");
    try {
        const { success } = await limiter.limit({ key: `${scope}:${ip}` });
        return Boolean(success);
    } catch {
        return true;
    }
}

function applyApiCors(request, headers, isPublicIcs, allowedSet = ALLOWED_ORIGINS) {
    headers.delete("Access-Control-Allow-Origin");
    headers.delete("Access-Control-Allow-Methods");
    headers.delete("Access-Control-Expose-Headers");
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

/** Put a CORS-free copy into PoP Edge Cache so cached responses never leak another Origin's ACAO header. */
function putEdgeCacheClean(edgeCache, cacheReq, body, status, headers, maxAgeSec, ctx) {
    if (!edgeCache || !cacheReq) return;
    const storeH = new Headers(headers);
    storeH.delete("Access-Control-Allow-Origin");
    storeH.delete("Access-Control-Allow-Methods");
    storeH.delete("Access-Control-Expose-Headers");
    storeH.delete("Set-Cookie");
    storeH.set("Cache-Control", `public, max-age=${maxAgeSec}`);
    const p = edgeCache.put(cacheReq, new Response(body, { status, headers: storeH })).catch(() => {});
    if (ctx) ctx.waitUntil(p);
}

function normText(raw, maxLen, lower = true) {
    const s = String(raw || "").normalize("NFC").replace(/\s+/g, " ").trim();
    return (lower ? s.toLowerCase() : s).slice(0, maxLen);
}

/** Preserve line breaks for custom schedules while stripping unsafe control characters. */
function normMultilineText(raw, maxLen) {
    return String(raw || "")
        .normalize("NFC")
        .replace(/\r\n?/g, "\n")
        .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ")
        .trim()
        .slice(0, maxLen);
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

function normalizeStyle(raw) {
    return normText(raw, 16, true) === "allday" ? "allday" : "blocks";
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
        const style = normalizeStyle(searchParams.get("style"));
        if (style === "allday") out.set("style", "allday");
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
        "User-Agent": request.headers.get("User-Agent") || "9-5-Edge/2.1",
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
        // LEFT JOIN places so healed contacts or SWR-refreshed hours immediately propagate to name/coord queries.
        const row = await env.HOURS_DB
            .prepare(
                "SELECT q.place_id, q.status, COALESCE(p.json, q.body) AS body, COALESCE(p.source, q.source) AS source, COALESCE(p.updated_at, q.updated_at) AS updated_at, q.expires_at FROM query_cache q LEFT JOIN places p ON p.place_id = q.place_id WHERE q.cache_key = ?1",
            )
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
                .prepare("SELECT place_id, json, source, has_hours, updated_at FROM places WHERE place_id = ?1")
                .bind(placeId)
                .first();
            if (row?.json) {
                return { place: JSON.parse(row.json), raw: row.json, source: row.source, hasHours: Boolean(row.has_hours), updatedAt: row.updated_at };
            }
        } catch { /* fall through */ }
    }
    if (env.HOURS_KV) {
        try {
            const raw = await env.HOURS_KV.get(PLACE_KV_PREFIX + placeId);
            if (raw) {
                return { place: JSON.parse(raw), raw, source: HC.sourceForPlaceId(placeId), hasHours: true, updatedAt: 0 };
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
                .prepare(`SELECT place_id, json, source, has_hours, updated_at FROM places WHERE place_id IN (${placeholders})`)
                .bind(...safeIds)
                .all();
            for (const row of res?.results || []) {
                try {
                    out.set(row.place_id, { place: JSON.parse(row.json), hasHours: Boolean(row.has_hours), updatedAt: row.updated_at });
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
                    out.set(missing[i], { place: JSON.parse(raw), hasHours: true, updatedAt: 0 });
                } catch { /* ignore */ }
            });
        } catch { /* ignore */ }
    }
    return out;
}

async function dbGetNegativeIds(env, ids) {
    const neg = new Set();
    if (!env.HOURS_DB || !ids.length) return neg;
    const keys = ids.map((id) => `${D1_QUERY_VER}:missing-id:${id}`);
    const nowSec = Math.floor(Date.now() / 1000);
    try {
        const placeholders = keys.map((_, i) => `?${i + 1}`).join(",");
        const res = await env.HOURS_DB
            .prepare(`SELECT cache_key FROM query_cache WHERE cache_key IN (${placeholders}) AND status = 404 AND expires_at > ?${keys.length + 1}`)
            .bind(...keys, nowSec)
            .all();
        const prefix = `${D1_QUERY_VER}:missing-id:`;
        for (const row of res?.results || []) {
            if (typeof row.cache_key === "string" && row.cache_key.startsWith(prefix)) {
                neg.add(row.cache_key.slice(prefix.length));
            }
        }
    } catch { /* ignore */ }
    return neg;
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

/** Preserve previously verified/healed contacts when fresh origin hours overwrite an existing D1 `places` row. */
function mergeHealedPlaceContacts(fresh, prev) {
    if (!fresh || !prev || typeof prev !== "object") return fresh;
    const prevWasHealed = Boolean(
        prev.websiteStatus === "ok"
        && prev.website
        && (!fresh.website || prev.website !== fresh.website),
    );
    const sameProviderSite = Boolean(fresh.website && prev.website && fresh.website === prev.website);
    return {
        ...fresh,
        phone: (prevWasHealed && prev.phone) ? prev.phone : (fresh.phone || prev.phone || ""),
        website: prevWasHealed ? prev.website : (fresh.website || prev.website || ""),
        instagram: fresh.instagram || prev.instagram || "",
        facebook: fresh.facebook || prev.facebook || "",
        ...((prevWasHealed || sameProviderSite) && prev.websiteStatus ? { websiteStatus: prev.websiteStatus } : {}),
        ...((prevWasHealed || sameProviderSite) && prev.websiteReachable !== undefined ? { websiteReachable: prev.websiteReachable } : {}),
        ...((prevWasHealed || sameProviderSite) && prev.socialChecked ? { socialChecked: prev.socialChecked } : {}),
    };
}

/** Background stale-while-revalidate refresh for aged D1 `places` rows (60d open / 14d empty). */
function maybeRefreshPlaceBackground(env, ctx, request, placeId, existing) {
    if (!env.HOURS_DB || !ctx || !placeId || isGooglePlaceId(placeId) || !existing?.updatedAt) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const maxAge = existing.hasHours ? TTL_PLACE_SWR_OPEN_SEC : TTL_PLACE_SWR_EMPTY_SEC;
    if (nowSec - existing.updatedAt < maxAge) return;
    ctx.waitUntil((async () => {
        try {
            const res = await fetch(`${ORIGIN}/hours/place?placeId=${encodeURIComponent(placeId)}`, {
                method: "GET",
                headers: originHeaders(request, env, "application/json"),
            });
            if (res.status !== 200) {
                await res.body?.cancel().catch(() => {});
                return;
            }
            const fresh = await res.json();
            const src = res.headers.get("X-Hours-Source") || HC.sourceForPlaceId(fresh?.placeId || placeId);
            if (src === "google" || !fresh || !Array.isArray(fresh.days)) return;
            const merged = mergeHealedPlaceContacts(fresh, existing.place);
            await dbUpdatePlaceJson(env, placeId, merged, src);
        } catch { /* ignore background refresh errors */ }
    })());
}

/** Purge PoP Edge Cache entries for a place right after `/hours/social` heals its D1 record. */
async function invalidatePlaceEdgeCaches(edgeCache, placeId) {
    if (!edgeCache || !placeId) return;
    const keys = [
        `${EDGE_CACHE_VER}:/hours/place?placeId=${encodeURIComponent(placeId)}`,
        `${EDGE_CACHE_VER}:/hours/${encodeURIComponent(placeId)}.ics`,
        `${EDGE_CACHE_VER}:/hours/${encodeURIComponent(placeId)}.ics?style=allday`,
    ];
    await Promise.all(keys.map(async (k) => {
        try {
            const req = new Request("https://cache.9-5.internal/" + await sha256Hex(k), { method: "GET" });
            await edgeCache.delete(req);
        } catch { /* ignore */ }
    }));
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
    const style = normalizeStyle(searchParams.get("style"));
    const feedQs = new URLSearchParams();
    if (isOsm && timeZone && timeZone !== "UTC") feedQs.set("tz", timeZone);
    if (holidays) feedQs.set("holidays", holidays);
    if (style === "allday") feedQs.set("style", "allday");
    const feedQuery = feedQs.toString();
    const feedUrl = `https://9-5.app/hours/${encodeURIComponent(rawId)}.ics${feedQuery ? `?${feedQuery}` : ""}`;
    const safeWebsite = place.websiteStatus === "dead" ? "" : place.website;
    return HC.buildIcs({
        name: place.name,
        address: place.address,
        url: place.url,
        phone: place.phone,
        website: safeWebsite,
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
        style,
        publicHoliday: place.publicHoliday,
    });
}

function weakEtagMatch(ifNoneMatch, etag) {
    if (!ifNoneMatch || !etag) return false;
    const strip = (t) => t.trim().replace(/^W\//i, "");
    const target = strip(etag);
    return ifNoneMatch.split(",").some((part) => {
        const trimmed = part.trim();
        return trimmed === "*" || strip(trimmed) === target;
    });
}

async function respondIcsWithEtag(request, bodyText, cacheState, cacheControl, edgeCache, edgeKey, ctx, isHead) {
    // Hash the stable .ics payload (minus volatile DTSTAMP) so healed contacts or hour updates immediately change ETag.
    const stableBody = bodyText.replace(/^DTSTAMP:[^\r\n]+$/gm, "");
    const etag = `W/"${(await sha256Hex(stableBody)).slice(0, 20)}"`;
    const h = baseHeaders("text/calendar; charset=utf-8", cacheControl);
    applyApiCors(request, h, true);
    h.set("ETag", etag);
    h.set("X-Hours-Cache", cacheState);

    if (weakEtagMatch(request.headers.get("If-None-Match"), etag)) {
        return new Response(null, { status: 304, headers: h });
    }
    if (edgeCache && edgeKey && cacheControl !== "no-store" && !cacheControl.includes("private")) {
        putEdgeCacheClean(edgeCache, edgeKey, bodyText, 200, h, 86400, ctx);
    }
    return new Response(isHead ? null : bodyText, { status: 200, headers: h });
}

// Strict host allowlist for mobile short-link unwrapping (/hours/expand-link).
function isExpandableMapsUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== "https:" && u.protocol !== "http:") return false;
        if (u.username || u.password || u.port) return false;
        const host = u.hostname.toLowerCase();
        if (host === "maps.app.goo.gl" || host === "maps.apple") return true;
        if (host === "goo.gl" && u.pathname.startsWith("/maps")) return true;
        if (host === "maps.apple.com") return true;
        return false;
    } catch {
        return false;
    }
}

function isAllowedExpandedMapsUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.protocol !== "https:" && u.protocol !== "http:") return false;
        const host = u.hostname.toLowerCase();
        return host === "maps.apple.com"
            || host === "maps.apple"
            || host === "maps.app.goo.gl"
            || host === "maps.google.com"
            || /^(?:www\.|maps\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/.test(host);
    } catch {
        return false;
    }
}

function rewriteHtmlHead(response, { meta = null, cfGeo = "" } = {}) {
    let rewriter = new HTMLRewriter();
    if (meta) {
        rewriter = rewriter
            .on("title", { element(el) { el.setInnerContent(meta.title); } })
            .on('link[rel="canonical"]', { element(el) { el.setAttribute("href", meta.pageUrl); } })
            .on('meta[name="description"]', { element(el) { el.setAttribute("content", meta.description); } })
            .on('meta[property="og:title"]', { element(el) { el.setAttribute("content", meta.title); } })
            .on('meta[property="og:description"]', { element(el) { el.setAttribute("content", meta.description); } })
            .on('meta[property="og:url"]', { element(el) { el.setAttribute("content", meta.pageUrl); } })
            .on('meta[name="twitter:title"]', { element(el) { el.setAttribute("content", meta.title); } })
            .on('meta[name="twitter:description"]', { element(el) { el.setAttribute("content", meta.description); } });
    }
    if (cfGeo) {
        rewriter = rewriter.on("head", {
            element(el) {
                el.append(`<meta name="cf-geo" content="${cfGeo}">`, { html: true });
            },
        });
    }
    return rewriter.transform(response);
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
        const isExpandLink = path === "/hours/expand-link";
        const isApi = isIcs || isPlaceOrResolve || isMapKitToken || isSocial || isExpandLink;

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
            const h = baseHeaders("application/json; charset=utf-8", "no-store");
            if (!applyApiCors(request, h, false, MAPKIT_TOKEN_ORIGINS) || !isAllowedBrowserRequest(request, MAPKIT_TOKEN_ORIGINS)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: h });
            }
            if (!(await enforceRateLimit(request, env, "API_LIMITER", "mapkit"))) {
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
                if (isHead) {
                    await cached.body?.cancel().catch(() => {});
                    return new Response(null, { status: 200, headers: h });
                }
                return new Response(cached.body, { status: 200, headers: h });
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
            if (isHead) {
                await upstreamRes.body?.cancel().catch(() => {});
                return new Response(null, { status: upstreamRes.status, headers: h });
            }
            return new Response(upstreamRes.body, { status: upstreamRes.status, headers: h });
        }

        // ---------- 1b. Mobile short Maps link unwrapper (strict Google/Apple Maps allowlist only) ----------
        if (isExpandLink && (request.method === "GET" || isHead)) {
            const h = baseHeaders("application/json; charset=utf-8", "no-store");
            if (!applyApiCors(request, h, false, MAPKIT_TOKEN_ORIGINS) || !isAllowedBrowserRequest(request, MAPKIT_TOKEN_ORIGINS)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: h });
            }
            if (!(await enforceRateLimit(request, env, "API_LIMITER", "expand"))) {
                h.set("Retry-After", "60");
                return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429, headers: h });
            }
            const rawTarget = (url.searchParams.get("url") || "").trim().slice(0, 500);
            if (!isExpandableMapsUrl(rawTarget)) {
                return new Response(JSON.stringify({ error: "Unsupported link" }), { status: 400, headers: h });
            }
            let current = rawTarget;
            for (let hop = 0; hop < 3; hop++) {
                let res;
                try {
                    res = await fetch(current, {
                        method: "GET",
                        redirect: "manual",
                        signal: AbortSignal.timeout(3000),
                        headers: { "User-Agent": "Mozilla/5.0 (compatible; 9-5.app/1.0; +https://9-5.app)" },
                    });
                } catch {
                    break;
                }
                const loc = res.status >= 300 && res.status < 400 ? res.headers.get("Location") : null;
                await res.body?.cancel().catch(() => {});
                if (!loc) break;
                let nextUrl;
                try { nextUrl = new URL(loc, current).toString(); } catch { break; }
                if (!isAllowedExpandedMapsUrl(nextUrl)) break;
                current = nextUrl;
            }
            if (!isAllowedExpandedMapsUrl(current)) {
                return new Response(JSON.stringify({ error: "Could not expand link" }), { status: 400, headers: h });
            }
            h.set("Cache-Control", "public, max-age=3600");
            return new Response(isHead ? null : JSON.stringify({ url: current }), { status: 200, headers: h });
        }

        // ---------- 2. Stateless /hours/custom.ics for manually entered/edited hours (0 DB/origin cost) ----------
        if (path === "/hours/custom.ics" && (request.method === "GET" || isHead)) {
            const name = normText(url.searchParams.get("name"), 140, false) || "Custom Place";
            const address = normText(url.searchParams.get("addr"), 200, false);
            const rawHours = normMultilineText(url.searchParams.get("h"), 500);
            const tzRaw = normText(url.searchParams.get("tz"), 64, false);
            const timeZone = HC.isValidTimeZone(tzRaw) ? tzRaw : "UTC";
            const holidays = normalizeHolidays(url.searchParams.get("holidays"));
            const style = normalizeStyle(url.searchParams.get("style"));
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
            if (style === "allday") feedQs.set("style", "allday");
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
                style,
                publicHoliday: osmParsed?.publicHoliday,
            });
            return respondIcsWithEtag(
                request,
                ics,
                "EDGE-CUSTOM",
                "public, max-age=86400, s-maxage=604800",
                null,
                null,
                ctx,
                isHead,
            );
        }

        // ---------- 2b. Social & fallback phone extraction for verified business websites ----------
        if (isSocial && (request.method === "GET" || isHead)) {
            const h = baseHeaders("application/json; charset=utf-8", "no-store");
            if (!applyApiCors(request, h, false) || !isAllowedBrowserRequest(request, ALLOWED_ORIGINS)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: h });
            }
            if (!(await enforceRateLimit(request, env, "SOCIAL_LIMITER", "social"))) {
                h.set("Retry-After", "60");
                return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429, headers: h });
            }

            const rawPid = normText(url.searchParams.get("placeId"), 300, false);
            const rawToken = (url.searchParams.get("st") || "").trim();
            const rawHint = (url.searchParams.get("hintUrl") || "").trim();
            const hintUrl = HC.sanitizePublicWebUrl(rawHint);
            if (hintUrl && !(await enforceRateLimit(request, env, "HINT_LIMITER", "hint"))) {
                h.set("Retry-After", "60");
                return new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429, headers: h });
            }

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
                    if (isHead) {
                        await edgeHit.body?.cancel().catch(() => {});
                        return new Response(null, { status: 200, headers: outH });
                    }
                    return new Response(edgeHit.body, { status: 200, headers: outH });
                }

                // Never backfill unknown arbitrary placeIds from origin (protects HERE budget from probing).
                const hit = await dbGetPlace(env, rawPid);
                let place = hit?.place || null;
                let source = hit?.source || HC.sourceForPlaceId(rawPid);

                // Only refresh an EXISTING D1 record once if it predates contact extraction (contactVer !== 1).
                if (place && place.contactVer !== 1) {
                    try {
                        const up = await fetch(`${ORIGIN}/hours/place?placeId=${encodeURIComponent(rawPid)}`, {
                            method: "GET",
                            headers: originHeaders(request, env, "application/json"),
                        });
                        if (up.status === 200) {
                            const parsed = await up.json();
                            const src = up.headers.get("X-Hours-Source") || HC.sourceForPlaceId(parsed?.placeId || rawPid);
                            if (src !== "google" && parsed && Array.isArray(parsed.days)) {
                                place = parsed;
                                source = src;
                            }
                        } else {
                            await up.body?.cancel().catch(() => {});
                        }
                    } catch { /* keep existing cached place */ }
                }

                if (!place) {
                    return new Response(isHead ? null : JSON.stringify({ error: "Place not found" }), { status: 404, headers: h });
                }

                let phone = HC.formatPhoneDisplay(place.phone || "");
                let website = HC.sanitizePublicWebUrl(place.website || "");
                let instagram = HC.normalizeInstagramUrl(place.instagram || "");
                let facebook = HC.normalizeFacebookUrl(place.facebook || "");
                let websiteStatus = place.websiteStatus || (place.websiteReachable ? "ok" : (website ? "transient" : "dead"));
                let cacheState = Number(place.socialChecked) >= 4 ? "D1" : "MISS";

                // 1. Evaluate the provider's own website first.
                let primaryStatus = websiteStatus;
                if (website && (Number(place.socialChecked) < 4 || primaryStatus === "transient" || (!instagram && !facebook))) {
                    const extracted = await extractAndCacheWebsiteSocial(env, website, place.name || "", ctx);
                    primaryStatus = extracted.status;
                    websiteStatus = extracted.status;
                    if (extracted.cached) cacheState = "D1";
                    if (!instagram && extracted.instagram) instagram = extracted.instagram;
                    if (!facebook && extracted.facebook) facebook = extracted.facebook;
                    if (!phone && extracted.phone) phone = extracted.phone;
                }

                // 2. Evaluate a client-supplied Apple MapKit JS website hint ONLY when:
                //    - provider has no website OR confirmed dead website (DNS/TLS/404/410), OR
                //    - provider site is alive but lacked IG/FB (in which case NEVER overwrite provider website/phone).
                let healedByHint = false;
                const providerAlive = Boolean(website && (primaryStatus === "ok" || primaryStatus === "blocked"));
                if (hintUrl && hintUrl !== website && (!providerAlive || (!instagram && !facebook))) {
                    const hintRes = await extractAndCacheWebsiteSocial(env, hintUrl, place.name || "", ctx, {
                        name: place.name || "",
                        address: place.address || "",
                        phone: place.phone || "",
                    });
                    if (hintRes.status === "ok" && hintRes.match.ok) {
                        if (!providerAlive) {
                            // Provider site was missing or confirmed dead: allow strong-match healing of website/phone too.
                            websiteStatus = "ok";
                            if (!instagram && hintRes.instagram) instagram = hintRes.instagram;
                            if (!facebook && hintRes.facebook) facebook = hintRes.facebook;
                            website = hintUrl;
                            if (hintRes.phone && (!phone || primaryStatus === "dead")) phone = hintRes.phone;
                            if (hintRes.match.strong) healedByHint = true;
                        } else if (hintRes.match.strong) {
                            // Provider site is alive: NEVER overwrite website/phone, only enrich missing IG/FB.
                            if (!instagram && hintRes.instagram) { instagram = hintRes.instagram; healedByHint = true; }
                            if (!facebook && hintRes.facebook) { facebook = hintRes.facebook; healedByHint = true; }
                        }
                    }
                }

                // Do not lock socialChecked when primary website hit a transient 5xx/timeout.
                const shouldLockChecked = websiteStatus !== "transient";
                if ((shouldLockChecked && Number(place.socialChecked) < 4) || healedByHint) {
                    const persistObj = healedByHint
                        ? {
                            ...place,
                            phone,
                            website,
                            instagram,
                            facebook,
                            websiteStatus,
                            websiteReachable: websiteStatus === "ok" || websiteStatus === "blocked",
                            contactVer: 1,
                            socialChecked: 4,
                        }
                        : {
                            ...place,
                            phone: place.phone || phone,
                            website: place.website || website,
                            instagram: place.instagram || instagram,
                            facebook: place.facebook || facebook,
                            websiteStatus: primaryStatus,
                            websiteReachable: primaryStatus === "ok" || primaryStatus === "blocked",
                            contactVer: 1,
                            ...(shouldLockChecked ? { socialChecked: 4 } : {}),
                        };
                    ctx.waitUntil(Promise.all([
                        dbUpdatePlaceJson(env, rawPid, persistObj, source),
                        healedByHint ? invalidatePlaceEdgeCaches(edgeCache, rawPid) : Promise.resolve(),
                    ]));
                }

                const websiteReachable = websiteStatus === "ok" || websiteStatus === "blocked";
                const body = JSON.stringify({
                    phone,
                    website: websiteStatus === "dead" ? "" : website,
                    instagram,
                    facebook,
                    websiteStatus,
                    websiteReachable,
                });
                const maxAge = websiteStatus === "transient" ? 900 : 86400;
                h.set("Cache-Control", `public, max-age=${maxAge}`);
                h.set("X-Hours-Cache", cacheState);
                putEdgeCacheClean(edgeCache, socialEdgeKey, body, 200, h, maxAge, ctx);
                return new Response(isHead ? null : body, { status: 200, headers: h });
            }

            // Ephemeral Google-place social extraction: strictly private, no-store, zero D1 or Edge Cache writes (ToS §3.2.3(b)).
            if (rawToken) {
                const verified = await verifySocialToken(rawToken, env.ORIGIN_SECRET || "");
                if (!verified) {
                    return new Response(JSON.stringify({ error: "Invalid or expired token" }), { status: 403, headers: h });
                }
                let website = verified.url;
                let instagram = "";
                let facebook = "";
                let phone = "";
                let websiteStatus = website ? "transient" : "dead";
                if (verified.url) {
                    const extracted = await extractAndCacheWebsiteSocial(env, verified.url, verified.name, ctx, null, { skipCache: true });
                    instagram = extracted.instagram || "";
                    facebook = extracted.facebook || "";
                    phone = extracted.phone || "";
                    websiteStatus = extracted.status;
                }
                const providerAlive = Boolean(website && (websiteStatus === "ok" || websiteStatus === "blocked"));
                if (hintUrl && hintUrl !== website && (!providerAlive || (!instagram && !facebook))) {
                    const hintRes = await extractAndCacheWebsiteSocial(
                        env,
                        hintUrl,
                        verified.name,
                        ctx,
                        { name: verified.name, address: verified.address },
                        { skipCache: true },
                    );
                    if (hintRes.status === "ok" && hintRes.match.ok) {
                        if (!providerAlive) {
                            websiteStatus = "ok";
                            website = hintUrl;
                            if (!instagram && hintRes.instagram) instagram = hintRes.instagram;
                            if (!facebook && hintRes.facebook) facebook = hintRes.facebook;
                            if (!phone && hintRes.phone) phone = hintRes.phone;
                        } else if (hintRes.match.strong) {
                            if (!instagram && hintRes.instagram) instagram = hintRes.instagram;
                            if (!facebook && hintRes.facebook) facebook = hintRes.facebook;
                        }
                    }
                }
                const websiteReachable = websiteStatus === "ok" || websiteStatus === "blocked";
                const body = JSON.stringify({
                    phone,
                    website: websiteStatus === "dead" ? "" : website,
                    instagram,
                    facebook,
                    websiteStatus,
                    websiteReachable,
                });
                h.set("Cache-Control", "private, no-store");
                h.set("X-Hours-Cache", "BYPASS");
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
            if (isPlaceOrResolve && !(await enforceRateLimit(request, env, "API_LIMITER", "place"))) {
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
            const d1Key = `${D1_QUERY_VER}:${path}${canonicalSearch}`;
            const edgeKeyStr = `${EDGE_CACHE_VER}:${path}${canonicalSearch}`;
            const edgeCacheReq = new Request("https://cache.9-5.internal/" + await sha256Hex(edgeKeyStr), { method: "GET" });

            // 3a. Tier 0: Cloudflare PoP Edge Cache (0 D1 reads, 0 origin hits)
            if (!bypassPersistentCache) {
                const edgeHit = await edgeCache.match(edgeCacheReq);
                if (edgeHit) {
                    const outH = new Headers(edgeHit.headers);
                    applyApiCors(request, outH, isIcs);
                    outH.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
                    outH.set("X-Hours-Cache", "EDGE");
                    const etag = outH.get("ETag");
                    if (isIcs && etag && weakEtagMatch(request.headers.get("If-None-Match"), etag)) {
                        await edgeHit.body?.cancel().catch(() => {});
                        return new Response(null, { status: 304, headers: outH });
                    }
                    if (isHead) {
                        await edgeHit.body?.cancel().catch(() => {});
                        return new Response(null, { status: edgeHit.status, headers: outH });
                    }
                    return new Response(edgeHit.body, { status: edgeHit.status, headers: outH });
                }
            }

            // 3b. Single .ics synthesis directly from D1 `places` (+ SWR background refresh, + D1 backfill on miss!)
            if (isIcs && !isBundleIcs && !bypassPersistentCache) {
                let hit = await dbGetPlace(env, rawIcsId);
                let cacheState = "EDGE-GEN";
                if (hit?.place) {
                    maybeRefreshPlaceBackground(env, ctx, request, rawIcsId, hit);
                } else {
                    // Cold D1 miss: fetch place JSON once from origin and persist into D1 `places` so future refreshes are 0-origin.
                    try {
                        const up = await fetch(`${ORIGIN}/hours/place?placeId=${encodeURIComponent(rawIcsId)}`, {
                            method: "GET",
                            headers: originHeaders(request, env, "application/json"),
                        });
                        if (up.status === 200) {
                            const text = await up.text();
                            const parsed = JSON.parse(text);
                            const src = up.headers.get("X-Hours-Source") || HC.sourceForPlaceId(parsed?.placeId || rawIcsId);
                            if (src !== "google" && parsed && Array.isArray(parsed.days)) {
                                const hasHours = parsed.days.some((d) => Array.isArray(d) && d.length > 0);
                                ctx.waitUntil(dbStorePlaceAndQuery(env, {
                                    cacheKey: `${D1_QUERY_VER}:/hours/place?placeId=${encodeURIComponent(rawIcsId)}`,
                                    placeId: rawIcsId,
                                    bodyText: text,
                                    source: src,
                                    hasHours,
                                    ttlSec: hasHours ? TTL_PLACE_OPEN_SEC : TTL_PLACE_EMPTY_SEC,
                                }));
                                hit = { place: parsed, source: src, hasHours, updatedAt: Math.floor(Date.now() / 1000) };
                                cacheState = "MISS";
                            }
                        } else if (up.status === 404) {
                            await up.body?.cancel().catch(() => {});
                            const errH = baseHeaders("text/plain; charset=utf-8", "no-store");
                            applyApiCors(request, errH, true);
                            return new Response(isHead ? null : "Place not found", { status: 404, headers: errH });
                        } else {
                            await up.body?.cancel().catch(() => {});
                        }
                    } catch { /* fall through to origin .ics */ }
                }

                if (hit?.place) {
                    const synthesized = buildEdgeIcsFromPlace(hit.place, rawIcsId, url.searchParams);
                    if (synthesized) {
                        return respondIcsWithEtag(
                            request,
                            synthesized,
                            cacheState,
                            "public, max-age=86400, s-maxage=604800",
                            edgeCache,
                            edgeCacheReq,
                            ctx,
                            isHead,
                        );
                    }
                }
            }

            // 3c. Bundle .ics synthesis from single D1 batch query + negative cache + partial recovery for missing IDs
            if (isBundleIcs) {
                const cachedMap = await dbGetPlacesBatch(env, bundleIds);
                for (const [pid, entry] of cachedMap.entries()) {
                    maybeRefreshPlaceBackground(env, ctx, request, pid, entry);
                }
                const allMissing = bundleIds.filter((id) => !cachedMap.has(id));
                let partialFailure = false;

                if (allMissing.length > 0) {
                    const negIds = await dbGetNegativeIds(env, allMissing);
                    const toFetch = allMissing.filter((id) => !negIds.has(id));
                    if (negIds.size > 0) partialFailure = true;

                    if (toFetch.length > 0) {
                        const fetched = await Promise.allSettled(toFetch.map(async (id) => {
                            const res = await fetch(`${ORIGIN}/hours/place?placeId=${encodeURIComponent(id)}`, {
                                method: "GET",
                                headers: originHeaders(request, env, "application/json"),
                            });
                            if (res.status === 404) {
                                await res.body?.cancel().catch(() => {});
                                ctx.waitUntil(dbStoreNegativeQuery(env, `${D1_QUERY_VER}:missing-id:${id}`));
                                return null;
                            }
                            if (res.status !== 200) {
                                await res.body?.cancel().catch(() => {});
                                return null;
                            }
                            const text = await res.text();
                            const parsed = JSON.parse(text);
                            const src = res.headers.get("X-Hours-Source") || HC.sourceForPlaceId(parsed?.placeId || id);
                            if (src !== "google" && parsed && Array.isArray(parsed.days)) {
                                const hasHours = parsed.days.some((d) => Array.isArray(d) && d.length > 0);
                                ctx.waitUntil(dbStorePlaceAndQuery(env, {
                                    cacheKey: `${D1_QUERY_VER}:/hours/place?placeId=${encodeURIComponent(id)}`,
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
                                cachedMap.set(r.value.id, { place: r.value.place, hasHours: true, updatedAt: Math.floor(Date.now() / 1000) });
                            } else {
                                partialFailure = true;
                            }
                        }
                    }
                }

                const orderedPlaces = [];
                const reqTz = normText(url.searchParams.get("tz"), 64, false);
                const fallbackTz = HC.isValidTimeZone(reqTz) ? reqTz : "UTC";
                for (const id of bundleIds) {
                    const entry = cachedMap.get(id);
                    if (!entry?.place || !Array.isArray(entry.place.days)) {
                        partialFailure = true;
                        continue;
                    }
                    const p = entry.place;
                    const tz = HC.isValidTimeZone(p.timeZone)
                        ? p.timeZone
                        : (isOsmPlaceId(id) ? fallbackTz : HC.offsetToTimeZone(p.utcOffsetMinutes));
                    orderedPlaces.push({
                        name: p.name,
                        address: p.address,
                        url: p.url,
                        phone: p.phone,
                        website: p.websiteStatus === "dead" ? "" : p.website,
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
                const style = normalizeStyle(url.searchParams.get("style"));
                const bundleName = normText(url.searchParams.get("name"), 120, false);
                const feedUrl = `https://9-5.app/hours/bundle.ics${canonicalSearch}`;
                const siteQs = new URLSearchParams({ bundle: bundleIds.join(",") });
                if (bundleName) siteQs.set("name", bundleName);
                if (holidays) siteQs.set("holidays", holidays);
                if (style === "allday") siteQs.set("style", "allday");
                const synthesized = HC.buildBundleIcs({
                    name: bundleName,
                    places: orderedPlaces,
                    timeZone: fallbackTz,
                    siteUrl: `https://9-5.app/?${siteQs.toString()}`,
                    feedUrl,
                    refresh: "P1D",
                    holidays,
                    style,
                });
                return respondIcsWithEtag(
                    request,
                    synthesized,
                    allMissing.length === 0 ? "EDGE-GEN" : "EDGE-MIX",
                    partialFailure ? "no-store" : "public, max-age=86400, s-maxage=604800",
                    partialFailure ? null : edgeCache,
                    partialFailure ? null : edgeCacheReq,
                    ctx,
                    isHead,
                );
            }

            // 3d. JSON API (`/hours/place`, `/hours/resolve`): check D1 `query_cache` (JOINed with `places`)
            if (isPlaceOrResolve && !bypassPersistentCache) {
                const qHit = await dbGetQuery(env, d1Key);
                if (qHit) {
                    if (qHit.status === 404) {
                        const negBody = qHit.body || '{"error":"Place not found"}';
                        const negH = baseHeaders("application/json; charset=utf-8", "public, max-age=3600, s-maxage=86400");
                        applyApiCors(request, negH, false);
                        negH.set("X-Hours-Cache", "D1-NEG");
                        putEdgeCacheClean(edgeCache, edgeCacheReq, negBody, 404, negH, 3600, ctx);
                        return new Response(isHead ? null : negBody, { status: 404, headers: negH });
                    }
                    if (qHit.status === 200 && qHit.body) {
                        const hitH = new Headers(checkHeaders);
                        hitH.set("X-Hours-Cache", "D1");
                        if (qHit.source) hitH.set("X-Hours-Source", qHit.source);
                        if (qHit.place_id) {
                            try {
                                const parsed = JSON.parse(qHit.body);
                                const hasH = Array.isArray(parsed?.days) && parsed.days.some((d) => Array.isArray(d) && d.length > 0);
                                maybeRefreshPlaceBackground(env, ctx, request, qHit.place_id, { place: parsed, hasHours: hasH, updatedAt: qHit.updated_at });
                            } catch { /* ignore */ }
                        }
                        putEdgeCacheClean(edgeCache, edgeCacheReq, qHit.body, 200, hitH, 86400, ctx);
                        return new Response(isHead ? null : qHit.body, { status: 200, headers: hitH });
                    }
                }
                if (path === "/hours/place") {
                    const pid = normText(url.searchParams.get("placeId"), 300, false);
                    if (pid) {
                        const pHit = await dbGetPlace(env, pid);
                        if (pHit?.raw && pHit.place?.contactVer === 1) {
                            maybeRefreshPlaceBackground(env, ctx, request, pid, pHit);
                            const hitH = new Headers(checkHeaders);
                            hitH.set("X-Hours-Cache", "D1");
                            if (pHit.source) hitH.set("X-Hours-Source", pHit.source);
                            putEdgeCacheClean(edgeCache, edgeCacheReq, pHit.raw, 200, hitH, 86400, ctx);
                            return new Response(isHead ? null : pHit.raw, { status: 200, headers: hitH });
                        }
                    }
                }
            }

            // 3e. Origin miss: fetch from authenticated Cloud Run backend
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
                        const gh = baseHeaders("text/calendar; charset=utf-8", "private, no-store");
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
                        edgeCache,
                        edgeCacheReq,
                        ctx,
                        isHead,
                    );
                }

                const outH = new Headers(checkHeaders);
                if (upstreamSource) outH.set("X-Hours-Source", upstreamSource);
                if (isGoogleResult) {
                    // Google Maps Platform ToS §3.2.3(b): strictly private, no-store.
                    outH.set("Cache-Control", "private, no-store");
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
                let outBody = bodyText;
                let placeId = "";
                let hasHours = true;
                let ttlSec = TTL_RESOLVE_SEC;
                if (path === "/hours/place") {
                    try {
                        let parsed = JSON.parse(bodyText);
                        placeId = typeof parsed?.placeId === "string" && isValidFeedId(parsed.placeId) ? parsed.placeId : "";
                        if (placeId) {
                            const existingPlace = await dbGetPlace(env, placeId);
                            if (existingPlace?.place) {
                                parsed = mergeHealedPlaceContacts(parsed, existingPlace.place);
                                outBody = JSON.stringify(parsed);
                            }
                        }
                        hasHours = Array.isArray(parsed?.days) && parsed.days.some((d) => Array.isArray(d) && d.length > 0);
                        ttlSec = hasHours ? TTL_PLACE_OPEN_SEC : TTL_PLACE_EMPTY_SEC;
                    } catch {
                        hasHours = false;
                        ttlSec = TTL_PLACE_EMPTY_SEC;
                    }
                } else if (path === "/hours/resolve") {
                    try {
                        const parsed = JSON.parse(bodyText);
                        if (isGooglePlaceId(parsed?.placeId)) {
                            outH.set("Cache-Control", "private, no-store");
                            outH.set("X-Hours-Cache", "BYPASS");
                            return new Response(isHead ? null : bodyText, { status: 200, headers: outH });
                        }
                    } catch { /* ignore */ }
                }
                putEdgeCacheClean(edgeCache, edgeCacheReq, outBody, 200, outH, 86400, ctx);
                ctx.waitUntil(dbStorePlaceAndQuery(env, { cacheKey: d1Key, placeId, bodyText: outBody, source: upstreamSource, hasHours, ttlSec }));
                return new Response(isHead ? null : outBody, { status: 200, headers: outH });
            }

            // Negative-cache 404 lookups on /hours/place & /hours/resolve to stop repeated Overpass/HERE/Google misses.
            if (upstreamRes.status === 404 && isPlaceOrResolve && !bypassPersistentCache) {
                await upstreamRes.body?.cancel().catch(() => {});
                const negBody = JSON.stringify({ error: "Place not found" });
                const negH = baseHeaders("application/json; charset=utf-8", "public, max-age=3600, s-maxage=86400");
                applyApiCors(request, negH, false);
                negH.set("X-Hours-Cache", "MISS-NEG");
                putEdgeCacheClean(edgeCache, edgeCacheReq, negBody, 404, negH, 3600, ctx);
                ctx.waitUntil(dbStoreNegativeQuery(env, d1Key));
                return new Response(isHead ? null : negBody, { status: 404, headers: negH });
            }

            const errH = baseHeaders(isIcs ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "no-store");
            applyApiCors(request, errH, isIcs);
            const retryAfter = upstreamRes.headers.get("Retry-After");
            if (retryAfter) errH.set("Retry-After", retryAfter);
            if (isHead) {
                await upstreamRes.body?.cancel().catch(() => {});
                return new Response(null, { status: upstreamRes.status, headers: errH });
            }
            return new Response(upstreamRes.body, { status: upstreamRes.status, headers: errH });
        }

        // ---------- 4. HTML shell (`/`, `/index.html`) from Workers Static Assets + verified OG + coarse Geo-IP ----------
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

            if (isHead) {
                await assetRes.body?.cancel().catch(() => {});
                return new Response(null, { status: 200, headers: outHeaders });
            }

            // Coarse (~1 km) Geo-IP hint so first-time users see their own city without any prompt or extra request.
            let cfGeo = "";
            const cfLat = Number(request.cf?.latitude);
            const cfLng = Number(request.cf?.longitude);
            if (Number.isFinite(cfLat) && Number.isFinite(cfLng) && !(cfLat === 0 && cfLng === 0) && Math.abs(cfLat) <= 90 && Math.abs(cfLng) <= 180) {
                cfGeo = `${cfLat.toFixed(2)},${cfLng.toFixed(2)}`;
            }

            const qBundle = parseBundleIds(url.searchParams.get("bundle")).filter((id) => !isGooglePlaceId(id));
            const qPlace = normText(url.searchParams.get("place"), 300, false);
            const qHol = normalizeHolidays(url.searchParams.get("holidays"));
            let ogMeta = null;

            // Only rewrite OG tags from verified cached D1/KV place records (never interpolate untrusted ?name=).
            if (qBundle.length >= 1) {
                const map = await dbGetPlacesBatch(env, qBundle);
                const names = qBundle.map((id) => map.get(id)?.place?.name).filter(Boolean).map(HC.clean);
                if (names.length > 0) {
                    const headNames = names.slice(0, 2).join(", ");
                    const extra = names.length > 2 ? ` + ${names.length - 2} more` : "";
                    const title = `${headNames}${extra} — Opening Hours · 9–5`;
                    const description = `${names.join(", ")} — Opening hours on your calendar without blocking your time.`;
                    const shareQs = new URLSearchParams({ bundle: qBundle.join(",") });
                    if (qHol) shareQs.set("holidays", qHol);
                    ogMeta = {
                        title: title.slice(0, 120),
                        description: description.slice(0, 240),
                        pageUrl: `https://9-5.app/?${shareQs.toString()}`,
                    };
                }
            } else if (qPlace && isValidFeedId(qPlace) && !isGooglePlaceId(qPlace)) {
                const hit = await dbGetPlace(env, qPlace);
                const place = hit?.place;
                if (place?.name) {
                    const displayName = HC.clean(place.name);
                    const compact = place.days ? HC.formatCompactWeek(place.days.map((r) => (r == null ? undefined : r))) : "";
                    const addr = place.address ? ` · ${place.address}` : "";
                    const title = `${displayName} — Opening Hours · 9–5`;
                    const description = compact
                        ? `${compact}${addr}. Add weekly opening hours to Apple Calendar, Google Calendar, or Outlook.`
                        : `Add ${displayName}'s weekly opening hours to Apple Calendar, Google Calendar, or Outlook without blocking your time.`;
                    const pageUrl = sitePlaceUrl(displayName, qPlace) + (qHol ? `&holidays=${encodeURIComponent(qHol)}` : "");
                    ogMeta = {
                        title: title.slice(0, 120),
                        description: description.slice(0, 240),
                        pageUrl,
                    };
                }
            }

            if (ogMeta || cfGeo) {
                return rewriteHtmlHead(new Response(assetRes.body, { status: 200, headers: outHeaders }), { meta: ogMeta, cfGeo });
            }
            return new Response(assetRes.body, { status: 200, headers: outHeaders });
        }

        // ---------- 5. Any remaining static asset path (fallback if ASSETS binding matched) ----------
        if (env.ASSETS) {
            return env.ASSETS.fetch(request);
        }
        return new Response("Not Found", { status: 404, headers: baseHeaders("text/plain; charset=utf-8", "no-store") });
    },

    // Daily Cron trigger (04:00 UTC) purges expired query_cache rows so D1 stays compact at scale.
    async scheduled(event, env, ctx) {
        if (!env.HOURS_DB) return;
        const nowSec = Math.floor(Date.now() / 1000);
        ctx.waitUntil(
            env.HOURS_DB
                .prepare("DELETE FROM query_cache WHERE expires_at < ?1")
                .bind(nowSec)
                .run()
                .catch(() => {}),
        );
    },
};
