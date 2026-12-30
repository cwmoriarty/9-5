# 9–5 (`9-5.app`)

Live: **https://9-5.app** · Dev preview: **https://cwmoriarty.com/9-5/** · Firefox Add-on: **https://addons.mozilla.org/en-US/firefox/addon/9-5/** · Privacy: **https://cwmoriarty.com/privacy/**

A web app and Chrome/Firefox extension that adds opening hours for any place to **Apple Calendar** (`webcal://`), **Google Calendar**, or **Outlook** as weekly recurring events marked **Free** (`TRANSP:TRANSPARENT`, `X-MICROSOFT-CDO-BUSYSTATUS:FREE`).

## Features

- **Interactive map, search & Maps link pasting**: Apple MapKit JS on the right (top on mobile) with automatic Leaflet + OpenStreetMap fallback (`?map=osm`). Click any business icon, search by place or city, or paste a Google Maps or Apple Maps URL.
- **Shrinkable map**: Collapse the desktop map to a bottom-right corner pane, or hide the mobile map into a compact search bar.
- **Live 7-day calendar preview**: Shows open hours in the place's local time zone (with local-time display when traveling), next opening time when closed, optional sample user events, and a modal event inspector.
- **Holiday handling**: Infers regional public holidays from the place's time zone for OpenStreetMap `PH` rules, and supports US major (6), US federal (11) with observed weekend dates, Canada statutory holidays, UK bank holidays (with substitute weekdays), and EU public holidays via RFC 5545 `EXDATE` exclusions and Free holiday notices.
- **Manual / custom hours**: Enter or edit hours inline to generate an instant `.ics` download or a stateless `/hours/custom.ics` subscription feed.
- **Multi-place bundles**: Combine up to 8 places into one named `webcal://`, Google Calendar, or Outlook feed (`/hours/bundle.ics?ids=...&name=...`) with shareable `?bundle=...` links.
- **Offline PWA**: Service worker caches the app shell and non-Google place lookups for 7 days for instant repeat loads.
- **Browser extension**: Adds **"Add hours to calendar"** on Google Maps place pages (Apple Calendar, Google Calendar, Outlook, Copy feed URL, and local `.ics` download).

## Architecture

```
public/               Static site served directly from Cloudflare Workers Static Assets
  _headers            Security and cache headers for Cloudflare Static Assets
  index.html          Calendar UI, Holidays selector, map pane, modal inspector & hours editor
  app.mjs             MapKit JS / Leaflet map, Maps URL paste, search, calendar rendering
  preview.mjs         Pure calendar layout, next-open calculation, and DST-aware time zone helpers
  hourscal.js         Synced copy of functions/hourscal.js (npm run sync)
  app.css             Self-contained vintage timetable & split/mobile stylesheet
  sw.js               Offline shell + 7-day CacheFirst place cache (skips Google BYPASS)
  og-card.png         1200×630 Open Graph share card
cloudflare/
  worker.js           Edge proxy for 9-5.app (Edge Cache, D1 cache, edge .ics + custom.ics, ETag/304, verified OG tags)
  hourscal.js         Synced copy of functions/hourscal.js for zero-origin edge .ics generation
  wrangler.jsonc      Wrangler deploy config for worker nine-to-five (Static Assets + D1 + 5% observability sampling)
functions/            Firebase Cloud Functions v2 (Node 22, us-central1, X-Origin-Secret authenticated)
  hourscal.js         Canonical hours parser, holiday calculator, RFC 5545/7986 .ics builder
  providers.js        OSM/HERE parsers, MapKit ES256 JWT signer, Cloudflare IPv4/IPv6 check
  index.js            /hours/mapkit-token, /hours/place, /hours/resolve, /hours/<id>.ics
  cache.js            LRU TTL cache, in-flight dedupe, IPv6 /64 weighted rate limiter, daily budgets
extension/            Chrome & Firefox MV3 extension (0.4.0)
  manifest.json       Matches international Google Maps domains
  src/content.js      Injects "Add hours to calendar" dialog with Apple, Google, Outlook & .ics
  src/config.js       Points to https://9-5.app (leave empty for local .ics download)
scripts/
  build.mjs           Builds dist/9-5-{chrome,firefox}-<version>.zip
```

### Scale & Caching Architecture

1. **Cloudflare Workers Static Assets (`public/*`)**: All CSS, JS, icons, and service worker files serve directly from Cloudflare's CDN with zero Worker invocations and zero origin egress.
2. **Cloudflare Edge Cache + D1 (`HOURS_DB`, `nine-to-five-cache`)**: Canonicalizes queries on a 50 m geo-grid, caches OSM/HERE places for 180 days (14 days when no hours are listed), negative-caches 404 lookups for 72 hours, and synthesizes `/hours/<id>.ics`, `/hours/bundle.ics`, and stateless `/hours/custom.ics` at the edge with `ETag`/`304 Not Modified`, `REFRESH-INTERVAL: P1D`, and zero database writes on `.ics` reads. Google Places responses never write to persistent cache (`X-Hours-Cache: BYPASS`, `max-age=300`) and use one-time `.ics` download only to comply with Google Maps Platform ToS §3.2.3(b).
3. **Origin Authentication (`X-Origin-Secret`)**: Firebase Cloud Functions verify a shared secret from the Cloudflare Worker via `crypto.timingSafeEqual`, preventing direct-to-origin bypass and header spoofing.
4. **Tier 1 — OpenStreetMap (Overpass)**: Free sequential mirror fallback (`overpass.private.coffee` → `overpass-api.de`) with a `429`/`504` cooldown circuit breaker and offline `@photostructure/tz-lookup` IANA time zone resolution.
5. **Tier 2 — HERE Places API**: 30k free requests/month, \$0.88/1k after, capped by `DailyBudget`.
6. **Tier 3 — Google Places API (New)**: Budget-checked before Text Search and capped inside the free tier, never persistently cached.

## Develop

```sh
npm test         # syncs hourscal.js and runs node:test suite
npm run build    # builds dist/9-5-{chrome,firefox}-<version>.zip
npm run serve    # serves public/ at http://127.0.0.1:8791
```

### Deploy

```sh
# Firebase Functions & Hosting
npx firebase-tools deploy --only functions,hosting --force

# Cloudflare Edge Worker + Static Assets (nine-to-five)
npx wrangler deploy --config cloudflare/wrangler.jsonc
```

## Limitations

- The Google Maps extension currently parses English weekday strings on Google Maps place pages (international Google Maps domains are matched).
- Holiday presets cover US (major/federal + observed), Canada, UK (with substitute weekdays), and EU public holidays (plus OpenStreetMap `PH` rules when present).
- Generated `.ics` feeds include RFC 5545 `VTIMEZONE` definitions (covering standard DST, abolished-DST, and lunar-DST zones), `DURATION`-based weekly events immune to DST transition drift, RFC 7986 `COLOR:seagreen`/`NAME`/`SOURCE`, `X-MICROSOFT-CDO-BUSYSTATUS:FREE` for Outlook, and Apple Maps `GEO`/`X-APPLE-STRUCTURED-LOCATION` cards.
