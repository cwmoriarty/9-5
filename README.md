# Maps Hours to Calendar

A Chrome and Firefox extension that replaces the **Nearby** button on Google Maps place pages (`https://www.google.com/maps/place/*`) with **Add hours to calendar**. Clicking it opens a dialog that shows the parsed hours and offers **Apple Calendar** or **Google Calendar**.

## How it works today (file mode)

- Reads the weekly hours from the place panel. It uses the hours `aria-label` first and falls back to the hours table. If the hours are collapsed, it expands them.
- Groups days that share the same hours into one weekly recurring event. Beverly Bootstraps gives two events: Mon–Fri 9:30 AM–6 PM and Sat 10 AM–5 PM.
- Events are marked *free* (`TRANSP:TRANSPARENT`) so they don't block your schedule.
- **Apple Calendar**: downloads `<place>-hours.ics`. Open it to import.
- **Google Calendar**: downloads the same file and opens Google Calendar's Import page.
- Time zone defaults to your browser's zone. You can change it in the dialog if the place is somewhere else.

## Subscribe mode (needs the Firebase backend)

Set `backendUrl` in [extension/src/config.js](extension/src/config.js). The buttons then subscribe instead of downloading:

- Apple: `webcal://<host>/hours/<placeId>.ics`
- Google: `https://calendar.google.com/calendar/r?cid=webcal://<host>/hours/<placeId>.ics`

The feed is rebuilt from the Places API, so calendars pick up hour changes on their next refresh.

## Layout

```
extension/            MV3 extension, one manifest for both browsers
  src/content.js      button injection, scraping, dialog
  src/hourscal.js     copy of functions/hourscal.js (npm run sync)
  src/config.js       backendUrl setting
functions/            Firebase Cloud Functions (Node 22)
  hourscal.js         shared parser + .ics builder (canonical copy)
  index.js            /hours/resolve and /hours/<placeId>.ics
  cache.js            in-memory TTL cache
firebase.json         Hosting rewrite /hours/** -> hours function
scripts/build.mjs     builds dist/chrome and dist/firefox zips
```

## Website (`public/`)

A single page with an OpenStreetMap map (Leaflet) on the left and a 7-day sunblock.app-style calendar preview on the right. Click a nearby place on the map (or search via Nominatim) and the calendar shows its weekly hours next to a sample schedule.

- **OSM first (free)**: uses OpenStreetMap tiles, Overpass nearby POIs, and Nominatim search. Places with a valid `opening_hours` tag load directly from OSM with zero Google API calls.
- **Google Places fallback**: if an OSM place has no hours (or unparseable/seasonal hours), or you pick "Search Google Places" in the search box, it calls Places API (New) REST directly (no Maps JavaScript API loads). Results are cached in `sessionStorage`.
- Works even with no API key (OSM-only mode).

- `index.html`, `app.mjs`: page, Leaflet map, Overpass/Nominatim, Google Places fallback
- `osm-hours.mjs`: OSM `opening_hours` parser (tested in Node)
- `preview.mjs`: calendar layout math (tested in Node)
- `app.css`: two-column layout and 7-day calendar styles (on top of `sunblock.css`)
- `config.js`: generated, not in git (see below)

### The API key

A browser can't show a Google map without receiving the key, so it's visible to anyone who opens the page. Google's answer is to restrict the key, not hide it. What this repo does:

1. **Keeps the key out of git.** `public/config.js` is generated at deploy time by `scripts/write-config.mjs` from `MAPS_API_KEY` (a GitHub secret, or `.env` locally). Both files are in `.gitignore`.
2. **Restricts the key** (do this in Google Cloud Console → Credentials):
   - Application restriction: HTTP referrers, for example `https://cwmoriarty.github.io/*`, `https://<project>.web.app/*`, `http://127.0.0.1:8791/*`
   - API restriction: Maps JavaScript API and Places API (New) only
   - Optional: daily quota caps on both APIs
3. **Keeps the server key separate.** The feed function uses `PLACES_API_KEY`, a Firebase secret that never reaches the browser.

### Run locally

```sh
echo 'MAPS_API_KEY=your-browser-key' > .env
npm run serve        # http://127.0.0.1:8791
```

### Host on GitHub Pages

Add repository secret `MAPS_API_KEY` (and optionally `MAPS_MAP_ID`, plus variable `HOURS_BACKEND_URL`), then set Pages → Source to "GitHub Actions". [.github/workflows/pages.yml](.github/workflows/pages.yml) runs the tests, writes `config.js`, and deploys `public/`.

### Host on Firebase

`firebase deploy` runs `write-config.mjs` as a Hosting predeploy step, using `MAPS_API_KEY` from your shell or `.env`. Hosting serves the page and the `/hours/**` feed from the same domain.

## Develop

```sh
npm test         # syncs hourscal.js, runs node:test suite
npm run build    # dist/maps-hours-calendar-{chrome,firefox}-<version>.zip
```

Fake place page for checking the button and dialog without loading the extension: run `python3 -m http.server 8791` from the repo root, then open http://127.0.0.1:8791/test/fixture/maps/place/.

Load unpacked:

- **Chrome**: `chrome://extensions` → Developer mode → Load unpacked → `dist/chrome` (or `extension/`).
- **Firefox**: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`. On first use, allow the extension to run on google.com if Firefox asks.

## Backend

Follows the same pattern as the sunblock functions (in-memory cache, Hosting rewrite, plain `.ics` output with `TZID` and `REFRESH-INTERVAL`).

| Endpoint | Places API call | Billing |
| --- | --- | --- |
| `GET /hours/resolve?q=<name, address>` | Text Search (New), field mask `places.id` | Text Search Essentials (IDs Only), no charge |
| `GET /hours/<placeId>.ics` | Place Details (New) with `regularOpeningHours,timeZone,...` | Place Details Enterprise SKU |

Why resolve is needed: Maps URLs carry a feature ID (`!1s0x…:0x…`), not a Place ID (`ChIJ…`). The extension sends the name and address, and the backend finds the Place ID once.

Setup:

```sh
firebase use --add                              # pick or create a project (Blaze plan required)
firebase functions:secrets:set PLACES_API_KEY   # key restricted to Places API (New)
cd functions && npm install && cd ..
firebase deploy --only functions,hosting
```

Caching: the function caches details for 24 hours in memory, and responses send `s-maxage=86400` so Firebase Hosting's CDN serves repeat requests. Calendar apps poll feeds every few hours, so the CDN absorbs most requests.

### Planned improvements

- Firestore cache for Place Details, shared across instances, to cut Places API cost further.
- Use `currentOpeningHours.specialDays` to add holiday closures as exceptions.
- Options page for `backendUrl` instead of editing `config.js`.
- Support other Google domains (`google.co.uk/maps`, etc.) and non-English Maps.

## Limitations

- English Maps UI only. The button lookup and hours parser expect English day names and "Nearby".
- Google Maps markup changes often. The script uses `data-value`, `aria-label`, and text matches rather than generated class names, but it can still break.
- Hours scraped during a holiday week may reflect holiday hours.
- Files use `TZID` with an IANA zone name and no `VTIMEZONE` block. Apple Calendar and Google Calendar both accept this.
- Imported files don't update. Re-import, or use subscribe mode.
