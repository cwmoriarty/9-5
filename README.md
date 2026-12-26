# 9–5 (`9-5.app`)

Live: **https://9-5.app** · Dev preview: **https://cwmoriarty.com/9-5/** · Firefox Add-on: **https://addons.mozilla.org/en-US/firefox/addon/9-5/** · Privacy: **https://cwmoriarty.com/privacy/**

A web app and Chrome/Firefox extension that adds opening hours for any place to **Apple Calendar** (`webcal://`) or **Google Calendar** as weekly recurring events marked **Free** (`TRANSP:TRANSPARENT`).

## Features

- **Interactive map & search**: Apple MapKit JS on the right (top on mobile) with automatic Leaflet + OpenStreetMap fallback (`?map=osm`). Click any business icon, tap a map label, or search.
- **Shrinkable map**: Collapse the desktop map to a bottom-right corner pane, or collapse the mobile map into a compact search bar.
- **Live 7-day calendar preview**: Shows open hours in the place's local time zone, optional sample user events, and an event inspector.
- **Holiday handling**: Supports OpenStreetMap `PH` holiday rules plus US major (6), US federal (11) with observed weekend dates, Canada statutory holidays, UK bank holidays (with substitute days), and EU public holidays using RFC 5545 `EXDATE` exclusions and Free holiday notices.
- **Multi-place bundles**: Bundle up to 8 places into one combined `webcal://` or Google Calendar feed (`/hours/bundle.ics?ids=...`) with shareable `?bundle=...` links.
- **Offline PWA**: Service worker caches the app shell and non-Google place lookups for instant repeat loads.
- **Shareable URLs**: Selecting a place updates the URL with `?name=<place>&place=<id>` (plus `?holidays=<mode>` when selected) with dynamic Open Graph cards.
- **Browser extension**: Replaces the "Nearby" button on Google Maps place pages with **"Add hours to calendar"** (plus local `.ics` download fallback).

## Architecture

```
public/               Static site (Firebase Hosting + GitHub Pages dev preview)
  index.html          Calendar UI, Holidays selector, map pane, event inspector
  app.mjs             MapKit JS / Leaflet / Google map, search, calendar rendering
  preview.mjs         Pure calendar layout and DST-aware time zone helpers
  osm-hours.mjs       ES-module re-export of hourscal.js OSM opening_hours parser
  hourscal.js         Synced copy of functions/hourscal.js (npm run sync)
  app.css             Self-contained vintage timetable & split/mobile stylesheet
  og-card.png         1200×630 Open Graph share card
cloudflare/
  worker.js           Edge proxy for 9-5.app (Edge Cache, KV, edge .ics synthesis, dynamic OG tags)
  hourscal.js         Synced copy of functions/hourscal.js for zero-origin edge .ics generation
  wrangler.jsonc      Wrangler deploy config for worker nine-to-five
functions/            Firebase Cloud Functions v2 (Node 22, us-central1)
  hourscal.js         Canonical hours parser, US holiday calculator, and .ics builder
  providers.js        OSM/HERE parsers, MapKit ES256 JWT signer, Cloudflare IP check
  index.js            /hours/mapkit-token, /hours/place, /hours/resolve, /hours/<id>.ics
  cache.js            In-memory TTL cache, in-flight dedupe, rate limiter, daily budgets
extension/            Chrome & Firefox MV3 extension
  manifest.json       Matches www.google.com/maps/* and maps.google.com/*
  src/content.js      Replaces "Nearby" with "Add hours to calendar" dialog
  src/config.js       Points to https://9-5.app (leave empty for local .ics download)
scripts/
  write-config.mjs    Generates public/config.js from env vars or .env
  build.mjs           Builds dist/9-5-{chrome,firefox}-<version>.zip
```

### Hours Lookup Waterfall & Caching

1. **Cloudflare Edge + Workers KV (`HOURS_KV`)**: Canonicalizes and SHA-256 hashes cache keys (`v9:`). Caches OSM/HERE `/hours/place` and `/hours/resolve` for 30 days (1 day when no hours are listed), synthesizes `/hours/<id>.ics` and `/hours/bundle.ics` directly at the edge (`EDGE-GEN`), and caches `/hours/mapkit-token` at the edge for 25 minutes. Google Places hours bypass persistent KV (`X-Hours-Cache: BYPASS`, `max-age=300`) to comply with Google Maps Platform ToS §3.2.3(b).
2. **Tier 1 — OpenStreetMap (Overpass)**: Free. Races two public mirrors with a 1.2s lookup timeout.
3. **Tier 2 — HERE Places API**: 30k free requests/month, \$0.88/1k after, capped by per-instance `DailyBudget`.
4. **Tier 3 — Google Places API (New)**: Capped at 30 lookups/day to stay within the free tier, never persistently cached.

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

# Cloudflare Edge Worker (nine-to-five)
npx wrangler deploy --config cloudflare/wrangler.jsonc
```

Pushes to `main` also deploy the dev preview to GitHub Pages via [.github/workflows/pages.yml](.github/workflows/pages.yml).

### Load Extension Unpacked

- **Chrome**: `chrome://extensions` → Developer mode → Load unpacked → `dist/chrome` (or `extension/`).
- **Firefox**: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`.

## Limitations

- The Google Maps extension expects English day names and the English "Nearby" button label.
- Holiday presets cover US (major/federal + observed), Canada, UK (with substitute weekdays), and EU public holidays (plus OpenStreetMap `PH` rules when present).
- Generated `.ics` feeds include synthesized RFC 5545 `VTIMEZONE` definitions anchored to `year - 1` (covering Jan 1 onward cleanly), RFC 7986 `COLOR`/`NAME`/`SOURCE`, and Apple Maps `GEO`/`X-APPLE-STRUCTURED-LOCATION` cards when coordinates are available.
