// Copy to config.js for local testing, or let scripts/write-config.mjs generate it
// from environment variables at deploy time. config.js is ignored by git.
globalThis.HoursCalConfig = {
    backendUrl: "", // e.g. "https://9-5.app" to enable Apple MapKit JS and webcal subscriptions
    env: "",
};
