"use strict";
// Small in-memory TTL cache with in-flight request de-duplication
// (same approach as sunblock's functions).

class TtlCache {
    constructor(maxEntries = 256) {
        this.maxEntries = maxEntries;
        this.map = new Map();
    }

    get(key) {
        const hit = this.map.get(key);
        if (!hit) return undefined;
        if (hit.expires < Date.now()) {
            this.map.delete(key);
            return undefined;
        }
        return hit.value;
    }

    set(key, value, ttlMs) {
        if (this.map.size >= this.maxEntries) {
            this.map.delete(this.map.keys().next().value);
        }
        this.map.set(key, { value, expires: Date.now() + ttlMs });
    }
}

async function getOrFetch(cache, inFlight, key, ttlMs, fetcher) {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = (async () => {
        try {
            const value = await fetcher();
            if (value != null) cache.set(key, value, ttlMs);
            return value;
        } finally {
            inFlight.delete(key);
        }
    })();
    inFlight.set(key, promise);
    return promise;
}

module.exports = { TtlCache, getOrFetch };
