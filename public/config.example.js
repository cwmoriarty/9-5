// Copy to config.js for local testing, or let scripts/write-config.mjs generate it
// from environment variables at deploy time. config.js is ignored by git.
//
// The Maps key is visible to anyone who opens the page; that is true of every site
// that shows a Google map. Protect it with restrictions in Google Cloud Console:
//   - Application restriction: HTTP referrers (your Pages/Firebase domains, localhost)
//   - API restriction: Maps JavaScript API and Places API (New) only
globalThis.HoursCalConfig = {
    mapsApiKey: "",
    mapId: "DEMO_MAP_ID",
    backendUrl: "", // e.g. "https://hours-calendar.web.app" to enable webcal subscriptions
};
