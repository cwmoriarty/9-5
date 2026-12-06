import {
    WEEKDAY_SHORT, WEEKDAY_LONG, SAMPLE_TEMPLATES,
    allDayLabel, blocksForWeekday, timeWindow, gutterLabels, layoutDay,
    placeNow, addDays, openStatus, rangeLabel, longTime, shortTime, guessTimeZone,
} from "./preview.mjs";
import { parseOsmHours, formatOsmAddress } from "./osm-hours.mjs";

const HC = globalThis.HoursCal;
const CONFIG = {
    mapsApiKey: "",
    backendUrl: "",
    center: { lat: 42.5584, lng: -70.8800 },
    ...(globalThis.HoursCalConfig || {}),
};
const GOOGLE_IMPORT_URL = "https://calendar.google.com/calendar/r/settings/export";
const STORAGE_KEY = "hours_prefs_v1";
const GOOGLE_CACHE_KEY = "hours_google_cache_v1";
const VISIBLE_DAYS = 7;
const MAX_OFFSET = 21; // 4 weeks total (current + 3 ahead)
const OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
];
const PLACES_FIELDS = "id,displayName,formattedAddress,location,regularOpeningHours,utcOffsetMinutes,googleMapsUri";

const SAMPLE_PLACE = {
    sample: true,
    source: "sample",
    placeId: "",
    name: "Beverly Bootstraps Thrift Shop",
    address: "198 Rantoul St, Beverly, MA 01915",
    url: "https://www.openstreetmap.org/search?query=198%20Rantoul%20St%2C%20Beverly%2C%20MA%2001915",
    utcOffsetMinutes: null,
    days: HC.parseWeek("Sunday, Closed; Monday, 9:30 AM to 6 PM; Tuesday, 9:30 AM to 6 PM; " +
        "Wednesday, 9:30 AM to 6 PM; Thursday, 9:30 AM to 6 PM; Friday, 9:30 AM to 6 PM; Saturday, 10 AM to 5 PM").days,
};

const state = { place: SAMPLE_PLACE, dayOffset: 0, showSample: true };
const $ = (id) => document.getElementById(id);

function loadPrefs() {
    try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    } catch {
        return {};
    }
}

function savePrefs(patch) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadPrefs(), ...patch }));
    } catch { /* private mode */ }
}

function loadGoogleCache() {
    try {
        return JSON.parse(sessionStorage.getItem(GOOGLE_CACHE_KEY)) || {};
    } catch {
        return {};
    }
}

function saveGoogleCache(key, value) {
    try {
        const cache = loadGoogleCache();
        cache[key] = value;
        sessionStorage.setItem(GOOGLE_CACHE_KEY, JSON.stringify(cache));
    } catch { /* quota/private mode */ }
}

// ---------- Calendar preview ----------

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function renderCalendar() {
    const { place } = state;
    const now = placeNow(place.utcOffsetMinutes);
    const weekStart = state.dayOffset - now.weekday; // Sunday–Saturday like macOS Calendar week view
    const dates = Array.from({ length: VISIBLE_DAYS }, (_, i) => addDays(now.date, weekStart + i));
    const todayKey = addDays(now.date, 0).key;
    const win = timeWindow(place.days);

    $("prevDaysBtn").disabled = state.dayOffset <= 0;
    $("todayBtn").disabled = state.dayOffset === 0;
    $("nextDaysBtn").disabled = state.dayOffset >= MAX_OFFSET;

    const last = dates[dates.length - 1];
    const monthName = (d, style) => new Date(Date.UTC(d.y, d.m, d.d)).toLocaleDateString(undefined, { month: style, timeZone: "UTC" });
    $("calMonthTitle").textContent = dates[0].m === last.m
        ? `${monthName(dates[0], "long")} ${last.y}`
        : `${monthName(dates[0], "short")} – ${monthName(last, "short")} ${last.y}`;

    // Header + all-day strip
    const header = $("calHeaderRow");
    const allDay = $("calAllDayRow");
    header.replaceChildren(el("div", "cal-gutter-col"));
    allDay.replaceChildren(el("div", "allday-gutter", "all-day"));
    for (const d of dates) {
        const isToday = d.key === todayKey;
        const h = el("div", `cal-day-header${isToday ? " day-header-today" : ""}`);
        h.append(el("span", "day-name", WEEKDAY_SHORT[d.weekday]),
            el("span", `day-number${isToday ? " active-day" : ""}`, String(d.d)));
        header.append(h);

        const ranges = place.days[d.weekday];
        const cell = el("div", "allday-cell", allDayLabel(ranges));
        if (Array.isArray(ranges) && ranges.length === 0) cell.dataset.closed = "";
        allDay.append(cell);
    }

    // Time gutter
    const labels = gutterLabels(win);
    const gutter = $("calGutter");
    gutter.dataset.count = String(labels.length);
    gutter.replaceChildren(...labels.map((t) => el("div", "time-slot-label", t)));

    // Day columns
    const grid = $("calDaysGrid");
    grid.replaceChildren();
    dates.forEach((d, idx) => {
        const col = el("div", "cal-day-col");
        const lines = el("div", "grid-lines");
        lines.setAttribute("aria-hidden", "true");
        labels.forEach((_, i) => {
            const line = el("div", "grid-line");
            line.style.top = `${((i / (labels.length - 1)) * 100).toFixed(2)}%`;
            lines.append(line);
        });
        const layer = el("div", "events-layer");
        col.append(lines, layer);
        grid.append(col);

        if (d.key === todayKey) {
            const startMin = win.startHour * 60;
            const endMin = win.endHour * 60;
            if (now.minutes >= startMin && now.minutes <= endMin) {
                const line = el("div", "now-line");
                line.style.top = `${(((now.minutes - startMin) / (endMin - startMin)) * 100).toFixed(1)}%`;
                layer.append(line);
            }
        }

        const samples = state.showSample ? SAMPLE_TEMPLATES[(state.dayOffset + idx) % 3] : [];
        const { open, personal } = layoutDay({ blocks: blocksForWeekday(place.days, d.weekday), samples, win });

        for (const p of personal) {
            const ev = el("div", `cal-event cal-event-${p.type}`);
            ev.style.top = `${p.topPct.toFixed(1)}%`;
            ev.style.minHeight = `${p.heightPct.toFixed(1)}%`;
            ev.style.left = "0";
            ev.style.width = p.collides ? "47%" : "100%";
            ev.append(el("span", "event-time", p.time), el("span", "event-title", p.title));
            layer.append(ev);
        }

        for (const o of open) {
            const btn = el("button", "cal-event cal-event-sunblock");
            btn.type = "button";
            btn.dataset.kind = "open";
            btn.style.top = `${o.topPct.toFixed(1)}%`;
            btn.style.height = `${o.heightPct.toFixed(1)}%`;
            if (o.collides) {
                btn.style.right = "0";
                btn.style.width = "50%";
            } else {
                btn.style.left = "0";
                btn.style.right = "0";
            }
            const timeText = o.rangeStart === 0 && o.rangeEnd === 1440
                ? "24h"
                : `${shortTime(o.rangeStart)}–${shortTime(o.rangeEnd)}`;
            btn.append(el("span", "event-sunblock-text", "Open"), el("span", "event-time", timeText));
            btn.addEventListener("click", () => openInspector(d, o));
            layer.append(btn);
        }
    });

    renderStatus(now);
}

function renderStatus(now) {
    const { place } = state;
    $("placeLabel").textContent = place.name;
    const sub = $("placeSubline");
    sub.replaceChildren();
    const status = openStatus(place.days, now.weekday, now.minutes);
    if (status.open) {
        const s = el("span", null, "Open now");
        s.dataset.open = "true";
        sub.append(s, status.closes == null ? "" : ` · closes ${longTime(status.closes)}`);
    } else if (status.known) {
        const s = el("span", null, "Closed now");
        s.dataset.open = "false";
        sub.append(s);
    } else {
        sub.append("No opening hours listed");
    }
    if (place.address) sub.append(` · ${place.address}`);
    if (place.source === "osm") sub.append(" · via OpenStreetMap");
    else if (place.source === "google") sub.append(" · via Google Places");
    else if (place.sample) sub.append(" · sample place");

    // Weekly table, Monday first.
    const list = $("weekHours");
    list.replaceChildren();
    for (const d of [1, 2, 3, 4, 5, 6, 0]) {
        const row = el("div", "week-hours-row");
        if (d === now.weekday) row.dataset.today = "";
        const ranges = place.days[d];
        const dd = el("dd", null, allDayLabel(ranges).replace("Hours not listed", "—"));
        if (Array.isArray(ranges) && ranges.length === 0) dd.dataset.closed = "";
        if (Array.isArray(ranges) && ranges.length && !(ranges[0].start === 0 && ranges[0].end >= 1440)) {
            dd.textContent = ranges.map((r) => `${longTime(r.start)} – ${longTime(r.end)}`).join(", ");
        }
        row.append(el("dt", null, WEEKDAY_LONG[d]), dd);
        list.append(row);
    }
}

function openInspector(date, block) {
    const { place } = state;
    $("inspectorTitle").textContent = `${place.name} open`;
    const dateText = new Date(Date.UTC(date.y, date.m, date.d))
        .toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
    $("inspectorTime").textContent = `${dateText} · ${rangeLabel(block.rangeStart, block.rangeEnd)} · repeats weekly`;
    $("inspectorDesc").textContent = HC.formatWeek(place.days).join("\n");
    $("inspectorLoc").textContent = place.address || "";
    const inspector = $("eventInspector");
    if (typeof inspector.showPopover === "function") inspector.showPopover();
    else inspector.classList.add("is-open");
}

$("inspectorClose").addEventListener("click", () => {
    const inspector = $("eventInspector");
    if (typeof inspector.hidePopover === "function" && inspector.matches(":popover-open")) inspector.hidePopover();
    inspector.classList.remove("is-open");
});

// ---------- Calendar links ----------

const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;

function feedUrls() {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base || !PLACE_ID_RE.test(state.place.placeId || "")) return null;
    const https = `${base}/hours/${encodeURIComponent(state.place.placeId)}.ics`;
    return { https, webcal: https.replace(/^https:/, "webcal:") };
}

function buildIcsText() {
    const { place } = state;
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timeZone = guessTimeZone(place.utcOffsetMinutes, browserZone, -new Date().getTimezoneOffset());
    return HC.buildIcs({
        name: place.name,
        address: place.address,
        url: place.url,
        days: place.days,
        timeZone,
        key: place.placeId || place.osmKey || `${place.name}|${place.address}`,
    });
}

function syncLinks() {
    const { place } = state;
    const filename = `${HC.slugify(place.name)}-hours.ics`;
    const dataUrl = `data:text/calendar;charset=utf-8,${encodeURIComponent(buildIcsText())}`;
    const feed = feedUrls();
    const apple = $("appleCalBtn");
    const google = $("googleCalBtn");

    if (feed) {
        apple.href = feed.webcal;
        apple.removeAttribute("download");
        google.href = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(feed.webcal)}`;
        $("webCal").value = feed.https;
    } else {
        apple.href = dataUrl;
        apple.download = filename;
        google.href = GOOGLE_IMPORT_URL;
        $("webCal").value = "";
    }
    $("showUrlAction").hidden = !feed;
    $("showUrlSep").hidden = !feed;
    $("clockToggle").hidden = !feed;
    if (!feed) {
        $("urlBoxContainer").hidden = true;
        $("clockToggle").setAttribute("aria-expanded", "false");
    }

    const dl = $("downloadIcsLink");
    dl.href = dataUrl;
    dl.download = filename;
    const mapsLink = $("mapsLink");
    mapsLink.href = HC.sanitizeHttpsUrl(place.url) || "https://www.openstreetmap.org";
    mapsLink.textContent = place.source === "google" ? "Open in Google Maps" : "Open in OpenStreetMap";
    $("actionNote").textContent = "";
}

function triggerDownload() {
    const a = document.createElement("a");
    a.href = $("downloadIcsLink").href;
    a.download = $("downloadIcsLink").download;
    document.body.append(a);
    a.click();
    a.remove();
}

$("appleCalBtn").addEventListener("click", () => {
    if (!feedUrls()) $("actionNote").textContent = "Downloaded. Open the file to add it to Apple Calendar.";
});

$("googleCalBtn").addEventListener("click", () => {
    if (feedUrls()) return;
    triggerDownload(); // the link itself opens Google Calendar's Import page in a new tab
    $("actionNote").textContent = "Downloaded. In the Google Calendar tab, choose the file under Import.";
});

function toggleUrlBox(force) {
    const box = $("urlBoxContainer");
    const show = force ?? box.hidden;
    box.hidden = !show;
    $("clockToggle").setAttribute("aria-expanded", String(show));
    if (show) $("webCal").select();
}
$("clockToggle").addEventListener("click", () => toggleUrlBox());
$("showUrlAction").addEventListener("click", () => toggleUrlBox(true));
$("copyBtn").addEventListener("click", async () => {
    const btn = $("copyBtn");
    try {
        await navigator.clipboard.writeText($("webCal").value);
        btn.setAttribute("data-copied", "");
        $("copyStatus").textContent = "Copied";
    } catch {
        $("copyStatus").textContent = "Copy failed";
    }
    setTimeout(() => {
        btn.removeAttribute("data-copied");
        $("copyStatus").textContent = "";
    }, 2000);
});

// ---------- Controls ----------

function step(delta) {
    state.dayOffset = Math.max(0, Math.min(MAX_OFFSET, state.dayOffset + delta));
    renderCalendar();
}
$("prevDaysBtn").addEventListener("click", () => step(-VISIBLE_DAYS));
$("nextDaysBtn").addEventListener("click", () => step(VISIBLE_DAYS));
$("todayBtn").addEventListener("click", () => { state.dayOffset = 0; renderCalendar(); });
$("optSample").addEventListener("change", (e) => {
    state.showSample = e.target.checked;
    savePrefs({ showSample: state.showSample });
    renderCalendar();
});
document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
    if (document.activeElement?.closest?.("#map")) return;
    if (e.key === "ArrowLeft") step(-VISIBLE_DAYS);
    else if (e.key === "ArrowRight") step(VISIBLE_DAYS);
    else if (e.key === "t" || e.key === "T") { state.dayOffset = 0; renderCalendar(); }
});

function setPlace(place) {
    state.place = place;
    state.dayOffset = 0;
    document.title = `${place.name} — 9–5${CONFIG.env ? ` (${CONFIG.env})` : ""}`;
    $("calSyncStatus").dataset.state = "synced";
    $("calSyncText").textContent = "";
    syncLinks();
    renderCalendar();
}

// ---------- Google Places API (New) fallback (REST, no Maps JS API needed) ----------

async function googlePlacesFetch(url, { method = "GET", body, fieldMask }) {
    const res = await fetch(url, {
        method,
        headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": CONFIG.mapsApiKey,
            "X-Goog-FieldMask": fieldMask,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Google Places HTTP ${res.status}`);
    return res.json();
}

function googlePlaceToModel(g) {
    const periods = (g.regularOpeningHours?.periods || []).map((p) => ({
        open: p.open && { day: p.open.day, hour: p.open.hour, minute: p.open.minute },
        close: p.close && { day: p.close.day, hour: p.close.hour, minute: p.close.minute },
    }));
    return {
        sample: false,
        source: "google",
        placeId: g.id,
        name: g.displayName?.text || "Place",
        address: g.formattedAddress || "",
        url: g.googleMapsUri || `https://www.google.com/maps/place/?q=place_id:${g.id}`,
        lat: g.location?.latitude,
        lng: g.location?.longitude,
        utcOffsetMinutes: Number.isFinite(g.utcOffsetMinutes) ? g.utcOffsetMinutes : null,
        days: HC.periodsToDays(periods),
    };
}

async function fetchGooglePlaceById(placeId) {
    const cache = loadGoogleCache();
    if (cache[`id:${placeId}`]) return cache[`id:${placeId}`];
    const data = await googlePlacesFetch(
        `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
        { fieldMask: PLACES_FIELDS },
    );
    const model = googlePlaceToModel(data);
    saveGoogleCache(`id:${placeId}`, model);
    return model;
}

async function fetchGoogleFallback(query, lat, lng) {
    if (!CONFIG.mapsApiKey) return null;
    const cacheKey = `q:${query.toLowerCase()}|${lat?.toFixed?.(3) || ""}|${lng?.toFixed?.(3) || ""}`;
    const cache = loadGoogleCache();
    if (cache[cacheKey]) return cache[cacheKey];

    // Step 1: Text Search (IDs Only SKU — free)
    const body = { textQuery: query, pageSize: 1 };
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        body.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius: 500 } };
    }
    const search = await googlePlacesFetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        body,
        fieldMask: "places.id",
    });
    const placeId = search.places?.[0]?.id;
    if (!placeId) return null;

    // Step 2: Place Details (Enterprise SKU — 1,000 free/mo, capped at 50/day)
    const model = await fetchGooglePlaceById(placeId);
    saveGoogleCache(cacheKey, model);
    return model;
}

// ---------- OpenStreetMap (Leaflet + Overpass + Nominatim) ----------

let map;
let selectedMarker;
let poiLayer;
let overpassAbort = null;
let overpassTimer = null;

function setMapStatus(text) {
    $("mapStatusText").textContent = text;
}

function focusPin(lat, lng, pan = true) {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (!selectedMarker) {
        selectedMarker = L.marker([lat, lng]).addTo(map);
    } else {
        selectedMarker.setLatLng([lat, lng]);
    }
    if (pan) map.panTo([lat, lng]);
}

async function selectOsmPlace(item) {
    const parsed = parseOsmHours(item.openingHours);
    focusPin(item.lat, item.lng);

    if (parsed) {
        const place = {
            sample: false,
            source: "osm",
            placeId: "",
            osmKey: item.osmKey,
            name: item.name,
            address: item.address,
            url: item.url,
            utcOffsetMinutes: null,
            days: parsed.days,
        };
        setPlace(place);
        return;
    }

    // No valid OSM hours — fall back to Google Places if a key is configured.
    if (CONFIG.mapsApiKey) {
        setMapStatus("Fetching hours via Google Places…");
        try {
            const query = [item.name, item.address].filter(Boolean).join(", ");
            const googlePlace = await fetchGoogleFallback(query, item.lat, item.lng);
            if (googlePlace) {
                if (Number.isFinite(googlePlace.lat) && Number.isFinite(googlePlace.lng)) {
                    focusPin(googlePlace.lat, googlePlace.lng, false);
                }
                setPlace(googlePlace);
                setMapStatus("Loaded hours via Google Places");
                return;
            }
        } catch (err) {
            console.error("Google fallback failed:", err);
            $("calSyncText").textContent = "Fallback failed";
            $("calSyncStatus").dataset.state = "offline";
        }
    }

    // Still show the OSM place even if no hours were found anywhere.
    setPlace({
        sample: false,
        source: "osm",
        placeId: "",
        osmKey: item.osmKey,
        name: item.name,
        address: item.address,
        url: item.url,
        utcOffsetMinutes: null,
        days: new Array(7).fill(undefined),
    });
    setMapStatus(CONFIG.mapsApiKey ? "No hours found on OSM or Google" : "No OSM hours listed");
}

function elementToOsmItem(el) {
    const tags = el.tags || {};
    const lat = el.lat ?? el.center?.lat;
    const lng = el.lon ?? el.center?.lon;
    const type = el.type || "node";
    return {
        osmKey: `${type}/${el.id}`,
        name: tags.name,
        address: formatOsmAddress(tags),
        openingHours: tags.opening_hours || "",
        lat,
        lng,
        url: `https://www.openstreetmap.org/${type}/${el.id}`,
    };
}

async function fetchOverpass(query, signal) {
    let lastErr;
    for (const endpoint of OVERPASS_ENDPOINTS) {
        try {
            const res = await fetch(endpoint, {
                method: "POST",
                body: new URLSearchParams({ data: query }),
                signal,
            });
            if (res.ok) return await res.json();
            lastErr = new Error(`Overpass HTTP ${res.status}`);
        } catch (err) {
            if (err.name === "AbortError") throw err;
            lastErr = err;
        }
    }
    throw lastErr;
}

async function loadNearbyPois() {
    if (!map) return;
    if (map.getZoom() < 15) {
        poiLayer.clearLayers();
        setMapStatus("Zoom in to click places");
        return;
    }
    if (overpassAbort) overpassAbort.abort();
    overpassAbort = new AbortController();

    const b = map.getBounds();
    const bbox = `${b.getSouth().toFixed(5)},${b.getWest().toFixed(5)},${b.getNorth().toFixed(5)},${b.getEast().toFixed(5)}`;
    const query = `[out:json][timeout:12];(nwr["name"]["shop"](${bbox});nwr["name"]["amenity"~"cafe|restaurant|bar|pub|fast_food|bakery|pharmacy|library|bank|post_office|cinema|ice_cream"](${bbox}););out tags center 90;`;
    setMapStatus("Loading nearby places…");

    try {
        const data = await fetchOverpass(query, overpassAbort.signal);
        poiLayer.clearLayers();
        const isDark = matchMedia("(prefers-color-scheme: dark)").matches;
        const osmColor = isDark ? "#74c69d" : "#2d6a4f";
        let withHours = 0;
        let total = 0;
        for (const raw of data.elements || []) {
            const item = elementToOsmItem(raw);
            if (!item.name || !Number.isFinite(item.lat) || !Number.isFinite(item.lng)) continue;
            const hasOsmHours = Boolean(parseOsmHours(item.openingHours));
            if (hasOsmHours) withHours += 1;
            total += 1;
            const dot = L.circleMarker([item.lat, item.lng], {
                radius: hasOsmHours ? 6 : 5,
                color: "#ffffff",
                weight: 1.5,
                fillColor: hasOsmHours ? osmColor : "#8e8e93",
                fillOpacity: hasOsmHours ? 0.95 : 0.75,
            });
            dot.bindTooltip(hasOsmHours ? `${item.name} (OSM hours)` : item.name, { direction: "top", offset: [0, -6] });
            dot.on("click", () => selectOsmPlace(item));
            dot.addTo(poiLayer);
        }
        setMapStatus(total ? `${total} places (${withHours} with OSM hours)` : "No mapped places here");
    } catch (err) {
        if (err.name === "AbortError") return;
        console.warn("Overpass error:", err);
        setMapStatus("Use search to pick a place");
    }
}

// ---------- Nominatim search + Google Places search fallback ----------

const searchInput = $("placeSearchInput");
const searchResults = $("placeSearchResults");
let searchAbort = null;
let searchTimer = null;

function closeSearch() {
    searchResults.hidden = true;
    searchInput.setAttribute("aria-expanded", "false");
}

function renderSearchOptions(items, query) {
    searchResults.replaceChildren();
    for (const item of items) {
        const hasOsmHours = Boolean(parseOsmHours(item.openingHours));
        const li = el("li", "search-option");
        li.setAttribute("role", "option");
        li.append(
            el("span", "search-option-name", item.name),
            el("span", "search-option-sub", [
                hasOsmHours ? "OSM hours" : (CONFIG.mapsApiKey ? "Google fallback" : "No OSM hours"),
                item.address,
            ].filter(Boolean).join(" · ")),
        );
        li.addEventListener("mousedown", (e) => {
            e.preventDefault();
            searchInput.value = item.name;
            closeSearch();
            selectOsmPlace(item);
        });
        searchResults.append(li);
    }

    if (CONFIG.mapsApiKey && query.length >= 2) {
        const li = el("li", "search-option");
        li.setAttribute("role", "option");
        li.append(
            el("span", "search-option-name", `Search Google Places for "${query}"`),
            el("span", "search-option-sub", "Fallback when a place isn't on OpenStreetMap"),
        );
        li.addEventListener("mousedown", async (e) => {
            e.preventDefault();
            closeSearch();
            setMapStatus("Searching Google Places…");
            try {
                const c = map?.getCenter();
                const googlePlace = await fetchGoogleFallback(query, c?.lat, c?.lng);
                if (googlePlace) {
                    if (Number.isFinite(googlePlace.lat) && Number.isFinite(googlePlace.lng)) {
                        focusPin(googlePlace.lat, googlePlace.lng);
                    }
                    setPlace(googlePlace);
                    setMapStatus("Loaded via Google Places");
                } else {
                    setMapStatus("No match on Google Places");
                }
            } catch (err) {
                console.error("Google search fallback failed:", err);
                setMapStatus("Google Places lookup failed");
            }
        });
        searchResults.append(li);
    }

    if (searchResults.children.length === 0) {
        searchResults.append(el("li", "search-empty", "No matching places"));
    }
    searchResults.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
}

async function runSearch(query) {
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const params = new URLSearchParams({
        q: query,
        format: "jsonv2",
        extratags: "1",
        addressdetails: "1",
        limit: "6",
    });
    if (map) {
        const b = map.getBounds();
        params.set("viewbox", `${b.getWest()},${b.getNorth()},${b.getEast()},${b.getSouth()}`);
    }
    try {
        const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
            signal: searchAbort.signal,
            headers: { Accept: "application/json" },
        });
        if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
        const data = await res.json();
        const items = data.map((r) => {
            const addr = r.address || {};
            const street = [addr.house_number, addr.road].filter(Boolean).join(" ");
            const city = addr.city || addr.town || addr.village || "";
            const address = [street, city, addr.state, addr.postcode].filter(Boolean).join(", ") || r.display_name;
            return {
                osmKey: `${r.osm_type}/${r.osm_id}`,
                name: r.name || r.display_name.split(",")[0],
                address,
                openingHours: r.extratags?.opening_hours || "",
                lat: Number(r.lat),
                lng: Number(r.lon),
                url: `https://www.openstreetmap.org/${r.osm_type}/${r.osm_id}`,
            };
        });
        renderSearchOptions(items, query);
    } catch (err) {
        if (err.name === "AbortError") return;
        console.warn("Nominatim search error:", err);
        renderSearchOptions([], query);
    }
}

searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (q.length < 2) {
        closeSearch();
        return;
    }
    searchTimer = setTimeout(() => runSearch(q), 280);
});
searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeSearch();
    if (e.key === "Enter") {
        const first = searchResults.querySelector('[role="option"]');
        if (first) {
            e.preventDefault();
            first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        }
    }
});
searchInput.addEventListener("blur", () => setTimeout(closeSearch, 150));

// ---------- Map init ----------

function initMap() {
    if (typeof L === "undefined") {
        $("map").hidden = true;
        $("mapStatus").hidden = true;
        const notice = $("mapNotice");
        notice.textContent = "Could not load OpenStreetMap (Leaflet failed to load).";
        notice.hidden = false;
        return;
    }

    const prefs = loadPrefs();
    const startCenter = prefs.center || CONFIG.center;
    map = L.map("map", { zoomControl: true }).setView([startCenter.lat, startCenter.lng], prefs.zoom || 16);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    poiLayer = L.layerGroup().addTo(map);

    map.on("moveend", () => {
        const c = map.getCenter();
        savePrefs({ center: { lat: c.lat, lng: c.lng }, zoom: map.getZoom() });
        clearTimeout(overpassTimer);
        overpassTimer = setTimeout(loadNearbyPois, 350);
    });
    loadNearbyPois();

    const requested = new URLSearchParams(location.search).get("place");
    if (requested && CONFIG.mapsApiKey) {
        fetchGooglePlaceById(requested).then((p) => {
            if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) focusPin(p.lat, p.lng);
            setPlace(p);
        }).catch((err) => console.error("Initial place lookup failed:", err));
    }
}

$("placeTrigger").addEventListener("click", () => {
    searchInput.focus();
    searchInput.select();
});

$("locateBtn").addEventListener("click", () => {
    if (!map || !("geolocation" in navigator)) return;
    navigator.geolocation.getCurrentPosition(
        (pos) => map.setView([pos.coords.latitude, pos.coords.longitude], 16),
        (err) => console.warn("Geolocation failed:", err.message),
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
});

// ---------- Boot ----------

if (CONFIG.env) {
    const h1 = document.querySelector(".site-header h1");
    if (h1) h1.append(" ", el("span", "env-badge", CONFIG.env));
}
state.showSample = loadPrefs().showSample ?? true;
$("optSample").checked = state.showSample;
setPlace(SAMPLE_PLACE);
initMap();
