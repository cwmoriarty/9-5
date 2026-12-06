// Cloudflare Edge Worker serving https://9-5.app and https://www.9-5.app
// Provides two-tier caching (Edge Cache API + 30-day Workers KV `HOURS_KV`) in front of Firebase.
const ORIGIN = "https://hours-calendar-516220.web.app";
const ALLOWED_ORIGINS = new Set([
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

        if ((isIcs || isPlaceOrResolve) && request.method === "GET" && env.HOURS_KV) {
            const checkHeaders = baseHeaders(
                isIcs ? "text/calendar; charset=utf-8" : "application/json; charset=utf-8",
                isIcs ? "public, max-age=3600, s-maxage=604800" : "public, max-age=86400, s-maxage=2592000",
            );
            if (!applyApiCors(request, checkHeaders, isIcs)) {
                return new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403, headers: checkHeaders });
            }

            const kvKey = "v1:" + path + url.search;
            const cacheKey = new Request("https://cache.9-5.internal/" + kvKey, { method: "GET" });
            const edgeCache = caches.default;

            const cachedRes = await edgeCache.match(cacheKey);
            if (cachedRes) {
                const h = new Headers(checkHeaders);
                h.set("X-Hours-Cache", "EDGE");
                return new Response(cachedRes.body, { status: 200, headers: h });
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
                return new Response(kvVal, { status: 200, headers: h });
            }

            const upstreamRes = await fetch(ORIGIN + path + url.search, {
                method: "GET",
                headers: {
                    Accept: request.headers.get("Accept") || "*/*",
                    Origin: request.headers.get("Origin") || "https://9-5.app",
                    "User-Agent": request.headers.get("User-Agent") || "9-5-Edge/1.0",
                },
            });
            if (upstreamRes.status === 200) {
                const bodyText = await upstreamRes.text();
                const ttl = isIcs ? 7 * 86400 : 30 * 86400;
                ctx.waitUntil(env.HOURS_KV.put(kvKey, bodyText, { expirationTtl: ttl }));
                const storeRes = new Response(bodyText, {
                    status: 200,
                    headers: { "Content-Type": checkHeaders.get("Content-Type"), "Cache-Control": "public, max-age=86400" },
                });
                ctx.waitUntil(edgeCache.put(cacheKey, storeRes));
                const h = new Headers(checkHeaders);
                h.set("X-Hours-Cache", "MISS");
                return new Response(bodyText, { status: 200, headers: h });
            }
            const errHeaders = new Headers(upstreamRes.headers);
            applyApiCors(request, errHeaders, isIcs);
            errHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
            return new Response(upstreamRes.body, { status: upstreamRes.status, headers: errHeaders });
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
        const res = await fetch(ORIGIN + path + url.search, { method: request.method, headers: fwdHeaders, redirect: "manual" });
        const outHeaders = new Headers(res.headers);
        outHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
    },
};
