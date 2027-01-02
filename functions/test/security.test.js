"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const HC = require("../hourscal");
const { TtlCache, getOrFetch, RateLimiter, DailyBudget, normalizeIpKey } = require("../cache");

test("sanitizeHttpsUrl rejects non-https, whitespace, CRLF, and control chars", () => {
    assert.equal(HC.sanitizeHttpsUrl("https://9-5.app/place?a=1"), "https://9-5.app/place?a=1");
    assert.equal(HC.sanitizeHttpsUrl("http://9-5.app/"), "");
    assert.equal(HC.sanitizeHttpsUrl("javascript:alert(1)"), "");
    assert.equal(HC.sanitizeHttpsUrl("data:text/html,<script>alert(1)</script>"), "");
    assert.equal(HC.sanitizeHttpsUrl("https://9-5.app/a\r\nBEGIN:VALARM"), "");
    assert.equal(HC.sanitizeHttpsUrl("https://9-5.app/a b"), "");
    assert.equal(HC.sanitizeHttpsUrl("https://" + "a".repeat(600) + ".com"), "");
});

test("sanitizePublicWebUrl and sanitizeTelHref reject SSRF hosts, private IPs, and XSS schemes", () => {
    assert.equal(HC.sanitizePublicWebUrl("https://www.atomicafe.com/"), "https://www.atomicafe.com/");
    assert.equal(HC.sanitizePublicWebUrl("http://atomicafe.com"), "http://atomicafe.com/");
    assert.equal(HC.sanitizePublicWebUrl("http://127.0.0.1/"), "");
    assert.equal(HC.sanitizePublicWebUrl("http://169.254.169.254/latest/meta-data/"), "");
    assert.equal(HC.sanitizePublicWebUrl("http://[::1]/"), "");
    assert.equal(HC.sanitizePublicWebUrl("http://localhost/admin"), "");
    assert.equal(HC.sanitizePublicWebUrl("https://metadata.google.internal/"), "");
    assert.equal(HC.sanitizePublicWebUrl("https://user:pass@example.com/"), "");
    assert.equal(HC.sanitizePublicWebUrl("https://example.com:8443/"), "");
    assert.equal(HC.sanitizePublicWebUrl("javascript:alert(1)"), "");

    assert.equal(HC.sanitizeTelHref("javascript:alert(1)"), "");
    assert.equal(HC.sanitizeTelHref("+1 (978) 922-0042\r\nBEGIN:VALARM"), "");
    assert.equal(HC.sanitizeTelHref("12345"), "");
    assert.equal(HC.sanitizeTelHref("1234567890123456"), "");
});

test("buildIcs strips CRLF injection in url, refresh, timeZone, name, and address", () => {
    const days = HC.parseWeek("Monday, 9 AM to 5 PM").days;
    const ics = HC.buildIcs({
        name: "Shop\r\nSUMMARY:Injected",
        address: "1 Main St\r\nBEGIN:VALARM",
        url: "https://evil.example/\r\nBEGIN:VALARM\r\nACTION:AUDIO",
        timeZone: "America/New_York;X-INJECT=1",
        refresh: "PT12H\r\nX-INJECT:1",
        days,
        now: new Date("2026-12-06T12:00:00Z"),
    });
    assert.doesNotMatch(ics, /\r\nBEGIN:VALARM/);
    assert.doesNotMatch(ics, /evil\.example/);
    assert.doesNotMatch(ics, /X-INJECT/);
    assert.doesNotMatch(ics, /\r\nSUMMARY:Injected/);
    assert.match(ics, /X-WR-TIMEZONE:UTC\r\n/);
    assert.doesNotMatch(ics, /^URL:/m);
    assert.match(ics, /PRODID:-\/\/9-5\.app\/\/9-5\/\/EN/);
    assert.match(ics, /@9-5\.app/);
});

test("RateLimiter enforces per-window limit, resets after window, and refreshes expired keys without evicting active peers", () => {
    const rl = new RateLimiter({ windowMs: 1000, max: 2, maxKeys: 2 });
    assert.equal(rl.allow("1.1.1.1", 100), true);
    // Fill second slot with an attacker hitting the rate limit at t=200
    assert.equal(rl.allow("2.2.2.2", 200), true);
    assert.equal(rl.allow("2.2.2.2", 250), true);
    assert.equal(rl.allow("2.2.2.2", 300), false);
    // At t=1150, 1.1.1.1's window expired (1100), while 2.2.2.2's window is still active (until 1200).
    // Refreshing 1.1.1.1 (or resetting 2.2.2.2 after expiry) must NOT evict the active peer!
    const rl2 = new RateLimiter({ windowMs: 1000, max: 1, maxKeys: 2 });
    assert.equal(rl2.allow("active-attacker", 500), true);
    assert.equal(rl2.allow("active-attacker", 600), false);
    // Insert a second key whose resetAt we expire by advancing past 1500? Wait: both have same windowMs,
    // so test updating the second key in Map when expired while first key was inserted later:
    rl2.hits.set("expired-second", { count: 1, resetAt: 400 });
    assert.equal(rl2.hits.size, 2);
    assert.equal(rl2.allow("expired-second", 700), true);
    // active-attacker must STILL be rate-limited (not evicted when expired-second refreshed in place)!
    assert.equal(rl2.allow("active-attacker", 750), false);
});

test("TtlCache evicts least-recently-used key and updates existing keys in place", () => {
    const cache = new TtlCache(2);
    cache.set("a", 1, 60000);
    cache.set("b", 2, 60000);
    // Access "a" so "b" becomes least recently used
    assert.equal(cache.get("a"), 1);
    // Updating "a" at capacity must NOT evict "b"
    cache.set("a", 10, 60000);
    assert.equal(cache.get("b"), 2);
    assert.equal(cache.get("a"), 10);
    // Now "b" was accessed before "a", so inserting "c" evicts "b" and keeps "a"
    cache.set("c", 3, 60000);
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a"), 10);
    assert.equal(cache.get("c"), 3);
});

test("DailyBudget caps daily calls and resets on next UTC day", () => {
    const budget = new DailyBudget(2);
    const d1 = new Date("2026-12-06T23:59:00Z");
    const d2 = new Date("2026-12-07T00:00:01Z");
    assert.equal(budget.consume(d1), true);
    assert.equal(budget.consume(d1), true);
    assert.equal(budget.consume(d1), false);
    assert.equal(budget.consume(d2), true);
});

test("clientIp rejects spoofed CF-Connecting-IP and Fastly-Client-Ip on direct origin requests", () => {
    const { _test } = require("../index");
    // Direct attacker spoofing BOTH fastly-client-ip (Cloudflare IP) and cf-connecting-ip -> ignored because peer req.ip is not Cloudflare
    assert.equal(_test.clientIp({
        headers: { "cf-connecting-ip": "1.1.1.1", "fastly-client-ip": "104.16.0.1" },
        ip: "203.0.113.42",
    }), "203.0.113.42");

    // Legitimate trusted edge hop (verified via X-Origin-Secret) -> uses CF-Connecting-IP
    assert.equal(_test.clientIp({
        headers: { "cf-connecting-ip": "198.51.100.77" },
        ip: "172.64.12.9",
    }, true), "198.51.100.77");

    // IPv6 host IIDs collapse to /64 so rotating addresses share one rate-limit bucket
    assert.equal(normalizeIpKey("2001:db8:abcd:1::42"), normalizeIpKey("2001:db8:abcd:1::9999"));
    assert.equal(normalizeIpKey("2001:db8:abcd:1::42"), "2001:0db8:abcd:0001::/64");

    // Weighted RateLimiter cost protects multi-place bundles against amplification
    const wrl = new RateLimiter({ windowMs: 1000, max: 10 });
    assert.equal(wrl.allowCost("ip1", 8, 100), true);
    assert.equal(wrl.allowCost("ip1", 3, 200), false);
    assert.equal(wrl.allowCost("ip1", 2, 200), true);
});

test("getOrFetch supports dynamic per-value TTLs and ttl=0 skips caching (Google ToS compliance)", async () => {
    const cache = new TtlCache(8);
    const inflight = new Map();
    const res = await getOrFetch(
        cache,
        inflight,
        "k1",
        (v) => (v.source === "google" ? 0 : 60000),
        async () => ({ source: "google", name: "Test" }),
    );
    assert.equal(res.name, "Test");
    assert.equal(cache.map.get("k1"), undefined);

    // International Google Maps origins are allowed for the browser extension
    const { _test } = require("../index");
    for (const origin of ["https://www.google.co.uk", "https://www.google.ca", "https://www.google.co.jp", "https://www.google.co.nz"]) {
        assert.ok(_test.ALLOWED_RESOLVE_ORIGINS.has(origin), `missing origin ${origin}`);
    }
    // Google-sourced ICS infers timeZone from coords while omitting Google GEO/Apple Maps links (ToS §3.2.3(c)/(f))
    const gIcs = _test.detailsToIcs({
        id: "ChIJpYzGhB8U44kRyEwhZcWP73M",
        displayName: { text: "Test Cafe" },
        formattedAddress: "1 Main St, Beverly, MA",
        location: { latitude: 42.55, longitude: -70.88 },
        regularOpeningHours: { periods: [{ open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } }] },
    }, new Date("2026-11-29T19:46:00Z")).replace(/\r\n /g, "");
    assert.match(gIcs, /X-WR-TIMEZONE:America\/New_York\r\n/);
    assert.doesNotMatch(gIcs, /\r\nGEO:/);
    assert.doesNotMatch(gIcs, /maps\.apple\.com/);
});
