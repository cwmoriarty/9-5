// Lightweight PWA Service Worker for 9-5.app
// - Navigations: NetworkFirst with cached offline shell fallback
// - Versioned static assets & icons: CacheFirst
// - Non-bypassed /hours/place responses: StaleWhileRevalidate (bounded to 80 entries)
const SHELL_CACHE = "nine-to-five-shell-v7";
const API_CACHE = "nine-to-five-api-v1";
const MAX_API_ENTRIES = 80;
const PRECACHE_URLS = [
    "/",
    "./app.css?v=7",
    "./hourscal.js?v=7",
    "./app.mjs?v=7",
    "./preview.mjs?v=7",
    "./osm-hours.mjs?v=7",
    "./manifest.webmanifest",
    "./favicon.svg",
    "./icon-192.png",
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches.open(SHELL_CACHE)
            .then((cache) => cache.addAll(PRECACHE_URLS))
            .catch(() => {})
            .then(() => self.skipWaiting()),
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k !== SHELL_CACHE && k !== API_CACHE).map((k) => caches.delete(k)),
            ))
            .then(() => self.clients.claim()),
    );
});

async function trimCache(cacheName, maxEntries) {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length > maxEntries) {
        await Promise.all(keys.slice(0, keys.length - maxEntries).map((k) => cache.delete(k)));
    }
}

self.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET") return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname === "/sw.js" || url.pathname === "/config.js" || url.pathname.endsWith(".ics")) return;
    if (url.pathname.startsWith("/hours/") && url.pathname !== "/hours/place") return;

    if (request.mode === "navigate") {
        event.respondWith(
            fetch(request)
                .then((res) => {
                    if (res.ok && url.pathname === "/" && !url.search) {
                        const copy = res.clone();
                        caches.open(SHELL_CACHE).then((c) => c.put("/", copy)).catch(() => {});
                    }
                    return res;
                })
                .catch(async () => (await caches.match("/")) || new Response("Offline", {
                    status: 503,
                    headers: { "Content-Type": "text/plain; charset=utf-8" },
                })),
        );
        return;
    }

    if (url.pathname === "/hours/place") {
        const reval = (async () => {
            const cache = await caches.open(API_CACHE);
            const res = await fetch(request);
            // Respect X-Hours-Cache: BYPASS (Google Places ToS non-persistent policy).
            if (res.ok && res.headers.get("X-Hours-Cache") !== "BYPASS") {
                await cache.put(request, res.clone());
                await trimCache(API_CACHE, MAX_API_ENTRIES);
            }
            return res;
        })().catch(() => null);
        event.waitUntil(reval);
        event.respondWith((async () => {
            const cache = await caches.open(API_CACHE);
            const cached = await cache.match(request);
            return cached || (await reval) || new Response(JSON.stringify({ error: "Offline" }), {
                status: 503,
                headers: { "Content-Type": "application/json" },
            });
        })());
        return;
    }

    event.respondWith((async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        const res = await fetch(request);
        if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(request, copy)).catch(() => {});
        }
        return res;
    })());
});
