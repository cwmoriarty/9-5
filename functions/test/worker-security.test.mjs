import test from "node:test";
import assert from "node:assert/strict";
import worker from "../../cloudflare/worker.js";

const noopCtx = { waitUntil() {} };

function stubCaches() {
  const map = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const entry = map.get(req.url);
        return entry ? new Response(entry.body, { status: entry.status, headers: new Headers(entry.headers) }) : undefined;
      },
      async put(req, res) {
        map.set(req.url, {
          body: await res.arrayBuffer(),
          status: res.status,
          headers: new Headers(res.headers),
        });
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

const SAMPLE_D1_PLACE = {
  placeId: "osm-node-123456",
  name: "Bakery",
  address: "10 Main St, Beverly, MA",
  timeZone: "America/New_York",
  days: [
    [],
    [{ start: 420, end: 900 }],
    [{ start: 420, end: 900 }],
    [],
    [],
    [],
    [],
  ],
};

function stubPlaceDb(place = SAMPLE_D1_PLACE) {
  const row = {
    place_id: place.placeId,
    json: JSON.stringify(place),
    source: "osm",
    has_hours: 1,
    updated_at: Math.floor(Date.now() / 1000),
  };
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              return /FROM places WHERE place_id/i.test(sql) ? row : null;
            },
            async run() {
              return { success: true };
            },
          };
        },
      };
    },
  };
}

test("9-5 Worker enforces API_LIMITER on JSON endpoints while keeping .ics feeds exempt", async () => {
  stubCaches();
  const blockingLimiter = {
    limit: async () => ({ success: false }),
  };
  const env = { API_LIMITER: blockingLimiter, HOURS_DB: stubPlaceDb() };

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
    new Request("https://9-5.app/hours/osm-node-123456.ics", {
      headers: { "CF-Connecting-IP": "198.51.100.10" },
    }),
    env,
    noopCtx
  );
  assert.equal(icsRes.status, 200);
  assert.match(icsRes.headers.get("Content-Type") || "", /text\/calendar/);
});

test("9-5 Worker enforces SSRF allowlist, removes custom/bundle routes, serves weak ETag 304, and runs scheduled GC", async () => {
  stubCaches();
  const env = {
    HOURS_DB: stubPlaceDb(),
    SOCIAL_LIMITER: { limit: async () => ({ success: false }) },
    HINT_LIMITER: { limit: async () => ({ success: false }) },
  };

  // Reject non-Maps URLs and non-/maps/ goo.gl prefixes on /hours/expand-link (SSRF protection)
  const ssrfRes = await worker.fetch(
    new Request("https://9-5.app/hours/expand-link?url=https%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data", {
      headers: { Origin: "https://9-5.app" },
    }),
    env,
    noopCtx
  );
  assert.equal(ssrfRes.status, 400);

  const prefixRes = await worker.fetch(
    new Request("https://9-5.app/hours/expand-link?url=https%3A%2F%2Fgoo.gl%2Fmapsfoo", {
      headers: { Origin: "https://9-5.app" },
    }),
    env,
    noopCtx
  );
  assert.equal(prefixRes.status, 400);

  // Stop following redirects that introduce userinfo or non-default ports
  const origFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(null, {
        status: 302,
        headers: { Location: "https://user:pass@maps.google.com:8443/maps" },
      });
    };
    const redirRes = await worker.fetch(
      new Request("https://9-5.app/hours/expand-link?url=https%3A%2F%2Fmaps.app.goo.gl%2Fabc", {
        headers: { Origin: "https://9-5.app" },
      }),
      env,
      noopCtx
    );
    assert.equal(redirRes.status, 200);
    assert.equal(calls, 1);
    const body = await redirRes.json();
    assert.equal(body.url, "https://maps.app.goo.gl/abc");
  } finally {
    globalThis.fetch = origFetch;
  }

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

  // Removed /hours/custom.ics and /hours/bundle.ics routes return 404
  const customRes = await worker.fetch(
    new Request("https://9-5.app/hours/custom.ics?name=Shop&h=Mo-Fr+09:00-17:00"),
    env,
    noopCtx
  );
  assert.equal(customRes.status, 404);
  const bundleRes = await worker.fetch(
    new Request("https://9-5.app/hours/bundle.ics?ids=osm-node-123456"),
    env,
    noopCtx
  );
  assert.equal(bundleRes.status, 404);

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

  // Edge-synthesized /hours/<id>.ics + weak ETag 304 comparison
  const feedUrl = "https://9-5.app/hours/osm-node-123456.ics";
  const feedRes = await worker.fetch(new Request(feedUrl), env, noopCtx);
  assert.equal(feedRes.status, 200);
  const etag = feedRes.headers.get("ETag");
  assert.ok(etag && etag.startsWith('W/"'));
  const icsBody = (await feedRes.text()).replace(/\r\n /g, "");
  assert.match(icsBody, /SUMMARY:Bakery \(Open\)\r\n/);
  assert.match(icsBody, /RRULE:FREQ=WEEKLY;BYDAY=MO,TU\r\n/);

  // Strong-quoted If-None-Match matches weak ETag per RFC 9110 §13.1.2
  const strongTag = etag.replace(/^W\//, "");
  const notMod = await worker.fetch(
    new Request(feedUrl, { headers: { "If-None-Match": strongTag } }),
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
