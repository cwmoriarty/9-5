import {
    WEEKDAY_SHORT, WEEKDAY_LONG, SAMPLE_TEMPLATES,
    allDayLabel, blocksForWeekday, timeWindow, gutterLabels, layoutDay,
    placeNow, addDays, openStatus, rangeLabel, longTime, shortTime, guessTimeZone,
} from "./preview.mjs";

const HC = globalThis.HoursCal;
const CONFIG = {
    mapsApiKey: "",
    mapId: "DEMO_MAP_ID",
    backendUrl: "",
    center: { lat: 42.5584, lng: -70.8800 },
    ...(globalThis.HoursCalConfig || {}),
};
const GOOGLE_IMPORT_URL = "https://calendar.google.com/calendar/r/settings/export";
const STORAGE_KEY = "hours_prefs_v1";
const VISIBLE_DAYS = 7;
const MAX_OFFSET = 21; // 4 weeks total (current + 3 ahead)

const SAMPLE_PLACE = {
    sample: true,
    placeId: "",
    name: "Beverly Bootstraps Thrift Shop",
    address: "198 Rantoul St, Beverly, MA 01915",
    url: "https://www.google.com/maps/search/?api=1&query=Beverly%20Bootstraps%20Thrift%20Shop%2C%20198%20Rantoul%20St",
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
    if (place.sample) sub.append(" · sample place");

    // Weekly table, Monday first, like the hours list on Google Maps.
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

function feedUrls() {
    if (!CONFIG.backendUrl || !state.place.placeId) return null;
    const https = `${CONFIG.backendUrl.replace(/\/+$/, "")}/hours/${encodeURIComponent(state.place.placeId)}.ics`;
    return { https, webcal: https.replace(/^https?:/, "webcal:") };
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
        key: place.placeId || `${place.name}|${place.address}`,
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
    $("mapsLink").href = place.url;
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
    if (document.activeElement?.closest?.("#map, gmp-place-autocomplete")) return;
    if (e.key === "ArrowLeft") step(-VISIBLE_DAYS);
    else if (e.key === "ArrowRight") step(VISIBLE_DAYS);
    else if (e.key === "t" || e.key === "T") { state.dayOffset = 0; renderCalendar(); }
});

function setPlace(place) {
    state.place = place;
    state.dayOffset = 0;
    document.title = `${place.name} hours — Hours`;
    syncLinks();
    renderCalendar();
}

// ---------- Google Map ----------

function loadMapsApi(params) {
    // Google's dynamic library import bootstrap
    // (https://developers.google.com/maps/documentation/javascript/load-maps-js-api).
    /* eslint-disable */
    ((g) => { var h, a, k, p = "The Google Maps JavaScript API", c = "google", l = "importLibrary", q = "__ib__", m = document, b = window; b = b[c] || (b[c] = {}); var d = b.maps || (b.maps = {}), r = new Set, e = new URLSearchParams, u = () => h || (h = new Promise(async (f, n) => { await (a = m.createElement("script")); e.set("libraries", [...r] + ""); for (k in g) e.set(k.replace(/[A-Z]/g, t => "_" + t[0].toLowerCase()), g[k]); e.set("callback", c + ".maps." + q); a.src = `https://maps.${c}apis.com/maps/api/js?` + e; d[q] = f; a.onerror = () => h = n(Error(p + " could not load.")); a.nonce = m.querySelector("script[nonce]")?.nonce || ""; m.head.append(a) })); d[l] ? console.warn(p + " only loads once. Ignoring:", g) : d[l] = (f, ...n) => r.add(f) && u().then(() => d[l](f, ...n)) })(params);
    /* eslint-enable */
}

function showMapNotice(html) {
    $("map").hidden = true;
    const notice = $("mapNotice");
    notice.innerHTML = html;
    notice.hidden = false;
}

let map;
let marker;
let autocomplete;

async function loadPlaceObject(place) {
    await place.fetchFields({
        fields: ["id", "displayName", "formattedAddress", "location", "regularOpeningHours", "utcOffsetMinutes", "googleMapsURI"],
    });
    const periods = (place.regularOpeningHours?.periods || []).map((p) => ({
        open: p.open && { day: p.open.day, hour: p.open.hour, minute: p.open.minute },
        close: p.close && { day: p.close.day, hour: p.close.hour, minute: p.close.minute },
    }));
    if (place.location) {
        marker.position = place.location;
        map.panTo(place.location);
    }
    savePrefs({ placeId: place.id });
    const url = new URL(location.href);
    url.searchParams.set("place", place.id);
    history.replaceState(null, "", url);
    setPlace({
        sample: false,
        placeId: place.id,
        name: place.displayName || "Place",
        address: place.formattedAddress || "",
        url: place.googleMapsURI || `https://www.google.com/maps/place/?q=place_id:${place.id}`,
        utcOffsetMinutes: Number.isFinite(place.utcOffsetMinutes) ? place.utcOffsetMinutes : null,
        days: HC.periodsToDays(periods),
    });
}

async function selectPlaceId(placeId) {
    const { Place } = await google.maps.importLibrary("places");
    try {
        await loadPlaceObject(new Place({ id: placeId }));
    } catch (err) {
        console.error("Place lookup failed:", err);
        $("calSyncText").textContent = "Offline";
        $("calSyncStatus").dataset.state = "offline";
    }
}

async function initMap() {
    if (!CONFIG.mapsApiKey) {
        showMapNotice("Add a Google Maps API key to <code>config.js</code> to pick places on the map. " +
            "The calendar shows a sample place until then.");
        $("locateBtn").hidden = true;
        return;
    }
    loadMapsApi({ key: CONFIG.mapsApiKey, v: "weekly" });
    const [{ Map }, { AdvancedMarkerElement }, places] = await Promise.all([
        google.maps.importLibrary("maps"),
        google.maps.importLibrary("marker"),
        google.maps.importLibrary("places"),
    ]);
    const prefs = loadPrefs();
    map = new Map($("map"), {
        center: prefs.center || CONFIG.center,
        zoom: prefs.zoom || 15,
        mapId: CONFIG.mapId,
        colorScheme: "FOLLOW_SYSTEM",
        clickableIcons: true,
        mapTypeControl: false,
        streetViewControl: false,
        fullscreenControl: false,
    });
    marker = new AdvancedMarkerElement({ map });

    // Clicking a business icon on the map selects it.
    map.addListener("click", (e) => {
        if (!e.placeId) return;
        e.stop();
        selectPlaceId(e.placeId);
    });
    map.addListener("idle", () => {
        const c = map.getCenter();
        savePrefs({ center: { lat: c.lat(), lng: c.lng() }, zoom: map.getZoom() });
        if (autocomplete) autocomplete.locationBias = map.getBounds();
    });

    autocomplete = new places.PlaceAutocompleteElement({});
    autocomplete.setAttribute("placeholder", "Search for a place");
    $("autocompleteSlot").replaceWith(autocomplete);
    autocomplete.addEventListener("gmp-select", async ({ placePrediction }) => {
        await loadPlaceObject(placePrediction.toPlace());
    });
    // Older event name, still emitted by some API versions.
    autocomplete.addEventListener("gmp-placeselect", async ({ place }) => {
        if (place) await loadPlaceObject(place);
    });

    const requested = new URLSearchParams(location.search).get("place") || prefs.placeId;
    if (requested) selectPlaceId(requested);
}

$("placeTrigger").addEventListener("click", () => {
    if (autocomplete) autocomplete.focus();
});

$("locateBtn").addEventListener("click", () => {
    if (!map || !("geolocation" in navigator)) return;
    navigator.geolocation.getCurrentPosition(
        (pos) => {
            map.panTo({ lat: pos.coords.latitude, lng: pos.coords.longitude });
            map.setZoom(16);
        },
        (err) => console.warn("Geolocation failed:", err.message),
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
});

// ---------- Boot ----------

state.showSample = loadPrefs().showSample ?? true;
$("optSample").checked = state.showSample;
setPlace(SAMPLE_PLACE);
initMap().catch((err) => {
    console.error(err);
    showMapNotice("The map could not load. Check that the API key allows this site and the Maps JavaScript API.");
});
