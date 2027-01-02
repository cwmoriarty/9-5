import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../cloudflare/worker.js";

const noopCtx = { waitUntil() {} };

function stubCaches() {
  const map = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        return map.get(req.url)?.clone() || undefined;
      },
      async put(req, res) {
        map.set(req.url, res.clone());
      },
    },
  };
}

test("9-5 Worker blocks /hours/mapkit-token and /hours/social without Origin and sets Permissions-Policy", async () => {
  stubCaches();
  const env = {};

  const noOrigToken = await worker.fetch(
    new Request("https://9-5.app/hours/mapkit-token"),
    env,
    noopCtx
  );
  assert.equal(noOrigToken.status, 403);
  assert.match(noOrigToken.headers.get("Permissions-Policy") || "", /geolocation=\(self\)/);

  const localhostToken = await worker.fetch(
    new Request("https://9-5.app/hours/mapkit-token", {
      headers: { Origin: "http://localhost:8791" },
    }),
    env,
    noopCtx
  );
  assert.equal(localhostToken.status, 403);

  const noOrigSocial = await worker.fetch(
    new Request("https://9-5.app/hours/social?placeId=osm-node-123"),
    env,
    noopCtx
  );
  assert.equal(noOrigSocial.status, 403);
});

test("9-5 Worker enforces API_LIMITER on JSON endpoints while keeping .ics feeds exempt", async () => {
  stubCaches();
  const blockingLimiter = {
    limit: async () => ({ success: false }),
  };
  const env = { API_LIMITER: blockingLimiter };

  const tokenRes = await worker.fetch(
    new Request("https://9-5.app/hours/mapkit-token", {
      headers: { Origin: "https://9-5.app", "CF-Connecting-IP": "198.51.100.10" },
    }),
    env,
    noopCtx
  );
  assert.equal(tokenRes.status, 429);
  assert.equal(tokenRes.headers.get("Retry-After"), "60");

  const placeRes = await worker.fetch(
    new Request("https://9-5.app/hours/place?name=Test+Cafe", {
      headers: { Origin: "https://9-5.app", "CF-Connecting-IP": "198.51.100.10" },
    }),
    env,
    noopCtx
  );
  assert.equal(placeRes.status, 429);

  // Calendar .ics feeds must NOT be blocked by API_LIMITER so calendar clients always sync cleanly
  const icsRes = await worker.fetch(
    new Request("https://9-5.app/hours/custom.ics?name=Shop&h=Mo-Fr+09:00-17:00&tz=America/New_York", {
      headers: { "CF-Connecting-IP": "198.51.100.10" },
    }),
    env,
    noopCtx
  );
  assert.equal(icsRes.status, 200);
  assert.match(icsRes.headers.get("Content-Type") || "", /text\/calendar/);
});

test("9-5 Worker enforces SSRF allowlist on /hours/expand-link, multiline custom.ics, style=allday, weak ETag, and scheduled GC", async () => {
  stubCaches();
  const env = {
    SOCIAL_LIMITER: { limit: async () => ({ success: false }) },
    HINT_LIMITER: { limit: async () => ({ success: false }) },
  };

  // Reject non-Maps URLs on /hours/expand-link (SSRF protection)
  const ssrfRes = await worker.fetch(
    new Request("https://9-5.app/hours/expand-link?url=https%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data", {
      headers: { Origin: "https://9-5.app" },
    }),
    env,
    noopCtx
  );
  assert.equal(ssrfRes.status, 400);

  // Reject /hours/expand-link without Origin/Referer/Sec-Fetch-Site
  const noOrigExpand = await worker.fetch(
    new Request("https://9-5.app/hours/expand-link?url=https%3A%2F%2Fmaps.app.goo.gl%2Fabc"),
    env,
    noopCtx
  );
  assert.equal(noOrigExpand.status, 403);

  // Enforce SOCIAL_LIMITER on /hours/social
  const socialRl = await worker.fetch(
    new Request("https://9-5.app/hours/social?placeId=osm-node-123", {
      headers: { Origin: "https://9-5.app", "CF-Connecting-IP": "2001:db8:abcd:1::42" },
    }),
    env,
    noopCtx
  );
  assert.equal(socialRl.status, 429);

  // International Google Maps origin allowed in OPTIONS preflight
  const ukCors = await worker.fetch(
    new Request("https://9-5.app/hours/resolve?q=Test", {
      method: "OPTIONS",
      headers: { Origin: "https://www.google.co.uk" },
    }),
    env,
    noopCtx
  );
  assert.equal(ukCors.status, 204);
  assert.equal(ukCors.headers.get("Access-Control-Allow-Origin"), "https://www.google.co.uk");

  // Multiline /hours/custom.ics + style=allday + weak ETag 304 comparison
  const mlUrl = "https://9-5.app/hours/custom.ics?name=Bakery&h=Monday%2C%207%20AM%20to%203%20PM%0ATuesday%2C%207%20AM%20to%203%20PM&tz=America/New_York&style=allday";
  const mlRes = await worker.fetch(new Request(mlUrl), env, noopCtx);
  assert.equal(mlRes.status, 200);
  const etag = mlRes.headers.get("ETag");
  assert.ok(etag && etag.startsWith('W/"'));
  const icsBody = (await mlRes.text()).replace(/\r\n /g, "");
  assert.match(icsBody, /SUMMARY:Bakery · 7a–3p\r\n/);
  assert.match(icsBody, /RRULE:FREQ=WEEKLY;BYDAY=MO,TU\r\n/);

  // Strong-quoted If-None-Match matches weak ETag per RFC 9110 §13.1.2
  const strongTag = etag.replace(/^W\//, "");
  const notMod = await worker.fetch(
    new Request(mlUrl, { headers: { "If-None-Match": strongTag } }),
    env,
    noopCtx
  );
  assert.equal(notMod.status, 304);

  // Scheduled cron GC executes DELETE FROM query_cache WHERE expires_at < ?1
  let ranSql = "";
  const pending = [];
  await worker.scheduled(
    { scheduledTime: Date.now() },
    {
      HOURS_DB: {
        prepare(sql) {
          ranSql = sql;
          return { bind() { return { async run() { return { success: true }; } }; } };
        },
      },
    },
    { waitUntil(p) { pending.push(p); } }
  );
  await Promise.all(pending);
  assert.match(ranSql, /DELETE FROM query_cache WHERE expires_at < \?1/);
});
