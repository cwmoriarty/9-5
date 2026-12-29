"use strict";
// In-memory TTL cache, in-flight request deduplication, per-IP fixed-window
// rate limiter, and UTC-day upstream call budget.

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
        // Refresh insertion order so eviction is true O(1) LRU rather than FIFO.
        this.map.delete(key);
        this.map.set(key, hit);
        return hit.value;
    }

    set(key, value, ttlMs) {
        if (this.map.has(key)) {
            this.map.delete(key);
        } else if (this.map.size >= this.maxEntries) {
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
            const resolvedTtl = typeof ttlMs === "function" ? ttlMs(value) : ttlMs;
            if (value != null && resolvedTtl > 0) cache.set(key, value, resolvedTtl);
            return value;
        } finally {
            inFlight.delete(key);
        }
    })();
    inFlight.set(key, promise);
    return promise;
}

class RateLimiter {
    constructor({ windowMs, max, maxKeys = 4096 }) {
        this.windowMs = windowMs;
        this.max = max;
        this.maxKeys = maxKeys;
        this.hits = new Map();
    }

    allow(key, now = Date.now()) {
        const cur = this.hits.get(key);
        if (!cur || cur.resetAt <= now) {
            if (cur) {
                // Delete expired entry first so refreshing an existing IP never evicts another active IP's counter,
                // and keeps Map insertion order sorted monotonically by resetAt.
                this.hits.delete(key);
            } else if (this.hits.size >= this.maxKeys) {
                this.hits.delete(this.hits.keys().next().value);
            }
            this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
            return true;
        }
        if (cur.count >= this.max) return false;
        cur.count += 1;
        return true;
    }
}

class DailyBudget {
    constructor(maxPerUtcDay) {
        this.max = maxPerUtcDay;
        this.day = "";
        this.count = 0;
    }

    consume(now = new Date()) {
        const utcDay = now.toISOString().slice(0, 10);
        if (utcDay !== this.day) {
            this.day = utcDay;
            this.count = 0;
        }
        if (this.count >= this.max) return false;
        this.count += 1;
        return true;
    }
}

module.exports = { TtlCache, getOrFetch, RateLimiter, DailyBudget };
