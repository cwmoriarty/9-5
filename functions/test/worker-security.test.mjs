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
