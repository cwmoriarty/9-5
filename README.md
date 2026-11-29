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

Caching: the function caches details for 6 hours in memory, and responses send `s-maxage=21600` so Firebase Hosting's CDN serves repeat requests. Calendar apps poll feeds every few hours, so the CDN absorbs most requests.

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
