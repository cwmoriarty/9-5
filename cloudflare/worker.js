// Cloudflare Edge Worker serving https://9-5.app and https://www.9-5.app
// Routes traffic to Firebase Hosting (hours-calendar-516220.web.app) with edge caching for .ics feeds.
const ORIGIN = "https://hours-calendar-516220.web.app";

export default {
    async fetch(request) {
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
        const upstreamUrl = ORIGIN + url.pathname + url.search;
        const headers = new Headers();
        for (const h of [
            "accept", "accept-encoding", "accept-language",
            "if-none-match", "if-modified-since",
            "origin", "access-control-request-method", "access-control-request-headers",
            "user-agent",
        ]) {
            const v = request.headers.get(h);
            if (v) headers.set(h, v);
        }
        const isIcs = url.pathname.startsWith("/hours/") && url.pathname.endsWith(".ics");
        const res = await fetch(upstreamUrl, {
            method: request.method,
            headers,
            redirect: "manual",
            cf: isIcs ? { cacheEverything: true, cacheTtl: 86400 } : undefined,
        });
        const outHeaders = new Headers(res.headers);
        outHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
    },
};
