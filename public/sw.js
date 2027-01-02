// Lightweight PWA Service Worker for 9-5.app
// - Navigations: NetworkFirst with cached offline shell fallback (precached "/")
// - Versioned static assets & icons: CacheFirst with safe offline fallback
// - Non-Google /hours/place responses: Stale-While-Revalidate (1h fresh, 7d stale cap, bounded to 80 entries)
const SHELL_CACHE = "nine-to-five-shell-v18";
const API_CACHE = "nine-to-five-api-v6";
const MAX_API_ENTRIES = 80;
const API_FRESH_MS = 60 * 60 * 1000;
const API_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const PRECACHE_URLS = [
    "/",
    "./theme.js?v=18",
    "./app.css?v=18",
    "./hourscal.js?v=18",
    "./app.mjs?v=18",
    "./preview.mjs?v=18",
    "./manifest.webmanifest",
    "./favicon.svg",
    "./icon-192.png",
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches.open(SHELL_CACHE)
            .then((cache) => cache.addAll(PRECACHE_URLS))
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

async function trimCache(cache, maxEntries) {
    const keys = await cache.keys();
    if (keys.length > maxEntries) {
        await Promise.all(keys.slice(0, keys.length - maxEntries).map((k) => cache.delete(k)));
    }
}

function isCacheablePlaceRes(res) {
    const cc = (res.headers.get("Cache-Control") || "").toLowerCase();
    return res.ok
        && !cc.includes("no-store")
        && !cc.includes("private")
        && res.headers.get("X-Hours-Cache") !== "BYPASS"
        && res.headers.get("X-Hours-Source") !== "google";
}

async function putStamped(cache, request, res) {
    const headers = new Headers(res.headers);
    headers.set("X-Sw-Cached-At", String(Date.now()));
    const body = await res.clone().arrayBuffer();
    await cache.put(request, new Response(body, { status: res.status, statusText: res.statusText, headers }));
    await trimCache(cache, MAX_API_ENTRIES);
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
        event.respondWith((async () => {
            const cache = await caches.open(API_CACHE);
            const cached = await cache.match(request);
            const cachedAt = Number(cached?.headers.get("X-Sw-Cached-At") || 0);
            const age = cachedAt ? Date.now() - cachedAt : Infinity;
            if (cached && age < API_FRESH_MS) return cached;

            const fetchAndUpdate = (async () => {
                const res = await fetch(request);
                if (isCacheablePlaceRes(res)) {
                    await putStamped(cache, request, res);
                } else if (res.status === 404 || res.headers.get("X-Hours-Cache") === "BYPASS" || res.headers.get("X-Hours-Source") === "google") {
                    await cache.delete(request);
                }
                return res;
            })();

            if (cached && age < API_MAX_STALE_MS) {
                event.waitUntil(fetchAndUpdate.catch(() => {}));
                return cached;
            }
            try {
                return await fetchAndUpdate;
            } catch {
                if (cached) return cached;
                return new Response(JSON.stringify({ error: "Offline" }), {
                    status: 503,
                    headers: { "Content-Type": "application/json" },
                });
            }
        })());
        return;
    }

    event.respondWith((async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        try {
            const res = await fetch(request);
            if (res.ok) {
                const copy = res.clone();
                caches.open(SHELL_CACHE).then((c) => c.put(request, copy)).catch(() => {});
            }
            return res;
        } catch {
            return new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
        }
    })());
});
