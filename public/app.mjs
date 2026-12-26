import {
    WEEKDAY_SHORT, WEEKDAY_LONG, SAMPLE_TEMPLATES,
    allDayLabel, blocksForWeekday, timeWindow, gutterLabels, layoutDay,
    placeNow, addDays, openStatus, rangeLabel, longTime, shortTime, guessTimeZone,
} from "./preview.mjs?v=7";
import { parseOsmHours, formatOsmAddress } from "./osm-hours.mjs?v=7";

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
const PLACE_CACHE_KEY = "hours_place_cache_v2";
const VISIBLE_DAYS = 7;
const MAX_OFFSET = 21; // 4 weeks total (current + 3 ahead)
const PLACE_ID_RE = /^[A-Za-z0-9:_-]{8,300}$/;
// Fastest reliable Overpass mirror first, with automatic fallback.
const OVERPASS_ENDPOINTS = [
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass-api.de/api/interpreter",
];
const PLACES_FIELDS = "id,displayName,formattedAddress,location,businessStatus,regularOpeningHours,utcOffsetMinutes,googleMapsUri";
const POI_TAG_FILTER = '[~"^(shop|amenity|tourism|leisure|craft|office|healthcare)$"~"."]["amenity"!~"^(parking|parking_space|bench|waste_basket|bicycle_parking|shelter|toilets|post_box|fountain|recycling|drinking_water|vending_machine)$"]';

function googleSearchUrl(name, address) {
    const q = [name, address].filter(Boolean).join(", ");
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q || "place")}`;
}

const ALLOW_CLIENT_GOOGLE = Boolean(CONFIG.mapsApiKey && !CONFIG.backendUrl);

const SAMPLE_PLACE = {
    placeId: "here:pds:place:840drtd5-ba5b17f56d874dcaa5df9bbce1cbe990",
    name: "Atomic Cafe",
    address: "265 Cabot St, Beverly, MA 01915",
    url: googleSearchUrl("Atomic Cafe", "265 Cabot St, Beverly, MA 01915"),
    lat: 42.55035,
    lng: -70.87764,
    timeZone: "America/New_York",
    utcOffsetMinutes: -300,
    days: HC.parseWeek("Sunday, 8 AM to 5 PM; Monday, 7 AM to 6 PM; Tuesday, 7 AM to 6 PM; " +
        "Wednesday, 7 AM to 6 PM; Thursday, 7 AM to 6 PM; Friday, 7 AM to 6 PM; Saturday, 8 AM to 6 PM").days,
};

const state = { place: SAMPLE_PLACE, dayOffset: 0, showSample: false, holidays: "", bundle: [], preserveBundleUrl: false };
const MAX_BUNDLE = 8;
const $ = (id) => document.getElementById(id);

function validCenter(c) {
    return c && Number.isFinite(c.lat) && Number.isFinite(c.lng) && Math.abs(c.lat) <= 90 && Math.abs(c.lng) <= 180
        ? { lat: c.lat, lng: c.lng }
        : CONFIG.center;
}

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
        const keys = Object.keys(cache);
        if (keys.length >= 50) delete cache[keys[0]];
        cache[key] = value;
        sessionStorage.setItem(GOOGLE_CACHE_KEY, JSON.stringify(cache));
    } catch { /* quota/private mode */ }
}

const placeMemCache = new Map();

function hydratePlaceCache(raw) {
    if (!raw || !Array.isArray(raw.days)) return null;
    return { ...raw, days: raw.days.map((r) => (r == null ? undefined : r)) };
}

function getCachedPlace(key) {
    if (!key) return null;
    const mem = placeMemCache.get(key);
    if (mem) return mem;
    try {
        const store = JSON.parse(sessionStorage.getItem(PLACE_CACHE_KEY) || "{}");
        const hit = hydratePlaceCache(store[key]);
        if (hit) placeMemCache.set(key, hit);
        return hit;
    } catch {
        return null;
    }
}

function putCachedPlace(keys, model, persistSession = true) {
    if (!model) return;
    const validKeys = keys.filter(Boolean);
    for (const k of validKeys) {
        if (placeMemCache.size >= 120) placeMemCache.delete(placeMemCache.keys().next().value);
        placeMemCache.set(k, model);
    }
    if (!persistSession) return;
    try {
        const store = JSON.parse(sessionStorage.getItem(PLACE_CACHE_KEY) || "{}");
        for (const k of validKeys) store[k] = model;
        const allKeys = Object.keys(store);
        while (allKeys.length > 80) delete store[allKeys.shift()];
        sessionStorage.setItem(PLACE_CACHE_KEY, JSON.stringify(store));
    } catch { /* quota/private mode */ }
}

const monthLongFmt = new Intl.DateTimeFormat(undefined, { month: "long", timeZone: "UTC" });
const monthShortFmt = new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" });
const inspectorDateFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });

function distanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

// ---------- Calendar preview ----------

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function activeHolidayRule(place = state.place) {
    const hasOsmPh = Array.isArray(place.publicHoliday);
    if (HC.isHolidayMode(state.holidays)) {
        return { mode: state.holidays, ranges: [], source: "user" };
    }
    if (hasOsmPh) {
        return { mode: "us", ranges: place.publicHoliday, source: "osm" };
    }
    return { mode: "", ranges: [], source: "none" };
}

function holidayPolicySummary(place = state.place) {
    const rule = activeHolidayRule(place);
    if (rule.mode && rule.ranges.length > 0) {
        return `Holiday hours (${HC.formatDay(rule.ranges)}) on public holidays`;
    }
    if (rule.mode === "major") return "Skips 6 major US holidays (+ observed)";
    if (rule.mode === "us") {
        return rule.source === "osm"
            ? "Skips US federal holidays (from OpenStreetMap)"
            : "Skips 11 US federal holidays (+ observed)";
    }
    if (rule.mode === "ca") return "Skips Canada statutory holidays";
    if (rule.mode === "uk") return "Skips UK bank holidays (+ substitute days)";
    if (rule.mode === "eu") return "Skips major EU public holidays";
    return "Regular weekly hours — check holiday hours before going";
}

const SHORT_HOLIDAY_NAMES = {
    "New Year's Day": "New Year's",
    "New Year's Day (Observed)": "New Year's*",
    "New Year's Day (Substitute)": "New Year's*",
    "Martin Luther King Jr. Day": "MLK Jr.",
    "Presidents' Day": "Presidents'",
    "Good Friday": "Good Fri",
    "Easter Monday": "Easter Mon",
    "Victoria Day": "Victoria",
    "Early May Bank Holiday": "May Bank",
    "Spring Bank Holiday": "Spring Bank",
    "Memorial Day": "Memorial",
    "Juneteenth": "Juneteenth",
    "Juneteenth (Observed)": "Juneteenth*",
    "Canada Day": "Canada Day",
    "Independence Day": "July 4",
    "Independence Day (Observed)": "July 4*",
    "Summer Bank Holiday": "Summer Bank",
    "Labor Day": "Labor Day",
    "Labour Day": "Labour Day",
    "Truth & Reconciliation Day": "Truth & Rec",
    "Columbus Day": "Columbus",
    "Thanksgiving": "Thanksgiving",
    "Thanksgiving Day": "Thanksgiving",
    "Veterans Day": "Veterans",
    "Veterans Day (Observed)": "Veterans*",
    "Remembrance Day": "Remembrance",
    "Ascension Day": "Ascension",
    "Whit Monday": "Whit Mon",
    "Christmas Day": "Christmas",
    "Christmas Day (Observed)": "Christmas*",
    "Christmas Day (Substitute)": "Christmas*",
    "Boxing Day": "Boxing Day",
    "Boxing Day (Substitute)": "Boxing*",
    "St. Stephen's Day": "St. Stephen's",
};

function shortHolidayName(name) {
    return SHORT_HOLIDAY_NAMES[name] || String(name || "Holiday").replace(/ Day$/, "").replace(/ \((Observed|Substitute)\)$/, "*");
}

let lastRenderedClock = "";

function renderCalendar() {
    const { place } = state;
    const now = placeNow(place.utcOffsetMinutes, new Date(), place.timeZone);
    lastRenderedClock = `${now.date.y}-${now.date.m}-${now.date.d}-${now.minutes}`;
    const weekStart = state.dayOffset - now.weekday; // Sunday–Saturday like macOS Calendar week view
    const dates = Array.from({ length: VISIBLE_DAYS }, (_, i) => addDays(now.date, weekStart + i));
    const todayKey = addDays(now.date, 0).key;
    const holRule = activeHolidayRule(place);
    const win = timeWindow(place.days, holRule.ranges);

    $("prevDaysBtn").disabled = state.dayOffset <= 0;
    $("todayBtn").disabled = state.dayOffset === 0;
    $("nextDaysBtn").disabled = state.dayOffset >= MAX_OFFSET;

    const last = dates[dates.length - 1];
    const monthName = (d, style) => (style === "long" ? monthLongFmt : monthShortFmt).format(new Date(Date.UTC(d.y, d.m, d.d)));
    $("calMonthTitle").textContent = dates[0].m === last.m
        ? `${monthName(dates[0], "long")} ${last.y}`
        : `${monthName(dates[0], "short")} – ${monthName(last, "short")} ${last.y}`;

    // Header + all-day strip
    const header = $("calHeaderRow");
    const allDay = $("calAllDayRow");
    header.replaceChildren(el("div", "cal-gutter-col"));
    allDay.replaceChildren(el("div", "allday-gutter", "all-day"));
    const dayHolidays = dates.map((d) => {
        const applied = holRule.mode ? HC.holidayOnDateKey(d.key, holRule.mode) : null;
        const notice = !applied ? HC.holidayOnDateKey(d.key, "major") : null;
        return { applied, notice };
    });

    dates.forEach((d, i) => {
        const isToday = d.key === todayKey;
        const h = el("div", `cal-day-header${isToday ? " day-header-today" : ""}`);
        h.append(el("span", "day-name", WEEKDAY_SHORT[d.weekday]),
            el("span", `day-number${isToday ? " active-day" : ""}`, String(d.d)));
        header.append(h);

        const ranges = place.days[d.weekday];
        const { applied, notice } = dayHolidays[i];
        const cell = el("div", "allday-cell");
        if (applied && holRule.ranges.length > 0) {
            cell.textContent = `${shortHolidayName(applied.name)} · ${allDayLabel(holRule.ranges)}`;
            cell.title = `${applied.name}: ${HC.formatDay(holRule.ranges)}`;
            cell.dataset.holiday = "modified";
        } else if (applied && Array.isArray(ranges) && ranges.length > 0) {
            cell.textContent = `Closed · ${shortHolidayName(applied.name)}`;
            cell.title = `Marked closed for ${applied.name}`;
            cell.dataset.holiday = "closed";
        } else {
            cell.textContent = allDayLabel(ranges);
            if (Array.isArray(ranges) && ranges.length === 0) cell.dataset.closed = "";
            if (notice && Array.isArray(ranges) && ranges.length > 0) {
                cell.dataset.holiday = "notice";
                cell.title = `${notice.name} — regular hours shown; check holiday hours before going`;
            }
        }
        allDay.append(cell);
    });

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

        const { applied, notice } = dayHolidays[idx];
        const normalRanges = place.days[d.weekday];
        const normallyOpen = Array.isArray(normalRanges) && normalRanges.length > 0;
        const prevDate = addDays(d, -1);
        const prevApplied = holRule.mode ? HC.holidayOnDateKey(prevDate.key, holRule.mode) : null;
        const prevRanges = prevApplied ? holRule.ranges : (place.days[(d.weekday + 6) % 7] || []);
        const blocks = [];
        for (const r of prevRanges) {
            if (r.end > 1440) {
                const isPrevHol = Boolean(prevApplied && holRule.ranges.length > 0);
                blocks.push({
                    start: 0,
                    end: Math.min(r.end - 1440, 1440),
                    rangeStart: r.start,
                    rangeEnd: r.end,
                    carry: true,
                    blockKind: isPrevHol ? "holiday" : "open",
                    blockHoliday: isPrevHol ? prevApplied : null,
                });
            }
        }
        let holidayClosedBanner = false;
        if (applied && holRule.ranges.length > 0) {
            for (const r of holRule.ranges) {
                blocks.push({
                    start: r.start,
                    end: Math.min(r.end, 1440),
                    rangeStart: r.start,
                    rangeEnd: r.end,
                    carry: false,
                    blockKind: "holiday",
                    blockHoliday: applied,
                });
            }
        } else if (applied && normallyOpen) {
            holidayClosedBanner = true;
        } else {
            for (const r of normalRanges || []) {
                blocks.push({
                    start: r.start,
                    end: Math.min(r.end, 1440),
                    rangeStart: r.start,
                    rangeEnd: r.end,
                    carry: false,
                    blockKind: "open",
                    blockHoliday: null,
                });
            }
        }
        blocks.sort((a, b) => a.start - b.start);

        const samples = state.showSample ? SAMPLE_TEMPLATES[(state.dayOffset + idx) % 3] : [];
        const { open, personal } = layoutDay({ blocks, samples, win });
        const carryBottom = open.reduce((max, o) => (o.carry ? Math.max(max, o.bottomPct) : max), 0);
        const bannerTop = carryBottom > 0 ? Math.min(80, carryBottom + 1) : 0;
        const bannerHeight = 18;
        let bannerCollides = false;
        if (holidayClosedBanner) {
            for (const p of personal) {
                if (p.topPct < bannerTop + bannerHeight && bannerTop < p.bottomPct) {
                    p.collides = true;
                    bannerCollides = true;
                }
            }
        }

        for (const p of personal) {
            const ev = el("div", `cal-event cal-event-${p.type}`);
            ev.style.top = `${p.topPct.toFixed(1)}%`;
            ev.style.minHeight = `${p.heightPct.toFixed(1)}%`;
            ev.style.left = "0";
            ev.style.width = p.collides ? "47%" : "100%";
            ev.append(el("span", "event-time", p.time), el("span", "event-title", p.title));
            layer.append(ev);
        }

        if (holidayClosedBanner) {
            const btn = el("button", "cal-event cal-event-sunblock");
            btn.type = "button";
            btn.dataset.kind = "holiday-closed";
            btn.style.top = `${bannerTop.toFixed(1)}%`;
            btn.style.height = `${bannerHeight}%`;
            if (bannerCollides) {
                btn.style.right = "0";
                btn.style.width = "50%";
            } else {
                btn.style.left = "0";
                btn.style.right = "0";
            }
            btn.title = `${place.name} — Closed (${applied.name})`;
            btn.append(
                el("span", "event-sunblock-text", place.name),
                el("span", "event-time", `Closed · ${shortHolidayName(applied.name)}`),
            );
            btn.addEventListener("click", () => openInspector(d, { holidayClosed: applied }));
            layer.append(btn);
        }

        for (const o of open) {
            const kind = o.blockKind || "open";
            const btn = el("button", "cal-event cal-event-sunblock");
            btn.type = "button";
            btn.dataset.kind = kind;
            btn.style.top = `${o.topPct.toFixed(1)}%`;
            btn.style.height = `${o.heightPct.toFixed(1)}%`;
            if (o.collides) {
                btn.style.right = "0";
                btn.style.width = "50%";
            } else {
                btn.style.left = "0";
                btn.style.right = "0";
            }
            const timeText = o.rangeStart === 0 && o.rangeEnd >= 1440
                ? "24h"
                : `${shortTime(o.rangeStart)}–${shortTime(o.rangeEnd)}`;
            const summaryTitle = kind === "holiday"
                ? `${place.name} — Holiday Hours (${o.blockHoliday.name})`
                : `${place.name} (Open)`;
            btn.title = `${summaryTitle} · ${rangeLabel(o.rangeStart, o.rangeEnd)} — Shown as Free`;
            btn.append(
                el("span", "event-sunblock-text", place.name),
                el("span", "event-time", kind === "holiday" ? `${timeText} · Holiday` : timeText),
            );
            btn.addEventListener("click", () => openInspector(d, { ...o, holidayModified: o.blockHoliday, holidayNotice: notice }));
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
    const holRule = activeHolidayRule(place);
    const todayKey = addDays(now.date, 0).key;
    const yestKey = addDays(now.date, -1).key;
    const todayHol = holRule.mode ? HC.holidayOnDateKey(todayKey, holRule.mode) : null;
    const yestHol = holRule.mode ? HC.holidayOnDateKey(yestKey, holRule.mode) : null;
    const effectiveDays = [...place.days];
    if (todayHol) effectiveDays[now.weekday] = holRule.ranges;
    if (yestHol) effectiveDays[(now.weekday + 6) % 7] = holRule.ranges;
    const status = openStatus(effectiveDays, now.weekday, now.minutes);
    const normallyOpenToday = Array.isArray(place.days[now.weekday]) && place.days[now.weekday].length > 0;

    if (place.businessStatus === "CLOSED_PERMANENTLY") {
        const s = el("span", null, "Permanently closed");
        s.dataset.open = "false";
        sub.append(s);
    } else if (place.businessStatus === "CLOSED_TEMPORARILY") {
        const s = el("span", null, "Temporarily closed");
        s.dataset.open = "false";
        sub.append(s);
    } else if (status.open) {
        const label = todayHol && holRule.ranges.length > 0 ? "Open now (holiday hours)" : "Open now";
        const s = el("span", null, label);
        s.dataset.open = "true";
        sub.append(s, status.closes == null ? "" : ` · closes ${longTime(status.closes)}`);
    } else if (todayHol && normallyOpenToday && holRule.ranges.length === 0) {
        const s = el("span", null, `Closed today (${todayHol.name})`);
        s.dataset.open = "false";
        sub.append(s);
    } else if (status.known) {
        const s = el("span", null, "Closed now");
        s.dataset.open = "false";
        sub.append(s);
    } else {
        sub.append("No opening hours listed");
    }
    if (place.address) sub.append(` · ${place.address}`);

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
    const displayDate = block.carry ? addDays(date, -1) : date;
    const dateText = inspectorDateFmt.format(new Date(Date.UTC(displayDate.y, displayDate.m, displayDate.d)));

    if (block.holidayClosed) {
        $("inspectorTitle").textContent = `${place.name} — Closed (${block.holidayClosed.name})`;
        $("inspectorTime").textContent = `${dateText} · All day · Holiday closure`;
    } else if (block.holidayModified) {
        $("inspectorTitle").textContent = `${place.name} — Holiday Hours (${block.holidayModified.name})`;
        $("inspectorTime").textContent = `${dateText} · ${rangeLabel(block.rangeStart, block.rangeEnd)}`;
    } else {
        $("inspectorTitle").textContent = `${place.name} (Open)`;
        const note = block.holidayNotice ? ` · ${block.holidayNotice.name} (check hours)` : "";
        $("inspectorTime").textContent = `${dateText} · ${rangeLabel(block.rangeStart, block.rangeEnd)} · repeats weekly${note}`;
    }

    const locRow = $("inspectorLocRow");
    if (place.address) {
        $("inspectorLoc").textContent = place.address;
        locRow.hidden = false;
    } else {
        $("inspectorLoc").textContent = "";
        locRow.hidden = true;
    }
    $("inspectorDesc").textContent = HC.formatWeek(place.days).join("\n");
    $("inspectorHoliday").textContent = holidayPolicySummary(place);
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
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base || !PLACE_ID_RE.test(state.place.placeId || "")) return null;
    const qs = new URLSearchParams();
    // OSM records carry no time zone, so tell the feed which zone to use.
    if (state.place.placeId.startsWith("osm-")) {
        qs.set("tz", Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
    if (HC.isHolidayMode(state.holidays)) {
        qs.set("holidays", state.holidays);
    }
    const query = qs.toString();
    const https = `${base}/hours/${encodeURIComponent(state.place.placeId)}.ics${query ? `?${query}` : ""}`;
    return { https, webcal: https.replace(/^https:/, "webcal:") };
}

function buildIcsText() {
    const { place } = state;
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timeZone = HC.isValidTimeZone(place.timeZone)
        ? place.timeZone
        : guessTimeZone(place.utcOffsetMinutes, browserZone, -new Date().getTimezoneOffset());
    const feed = feedUrls();
    return HC.buildIcs({
        name: place.name,
        address: place.address,
        url: place.url,
        siteUrl: location.href,
        feedUrl: feed?.https || "",
        lat: place.lat,
        lng: place.lng,
        days: place.days,
        timeZone,
        key: place.placeId || place.osmKey || `${place.name}|${place.address}`,
        holidays: state.holidays,
        publicHoliday: place.publicHoliday,
    });
}

function downloadBlobIcs(text, filename) {
    const blob = new Blob([text], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function downloadCurrentIcs() {
    downloadBlobIcs(buildIcsText(), `${HC.slugify(state.place.name)}-hours.ics`);
}

function syncLinks() {
    const { place } = state;
    const filename = `${HC.slugify(place.name)}-hours.ics`;
    const canAdd = HC.hasOpenHours(place.days, place.publicHoliday);
    const feed = canAdd ? feedUrls() : null;
    const apple = $("appleCalBtn");
    const google = $("googleCalBtn");
    const dl = $("downloadIcsLink");

    for (const ctrl of [apple, google, dl]) {
        if (canAdd) ctrl.removeAttribute("aria-disabled");
        else ctrl.setAttribute("aria-disabled", "true");
    }

    if (!canAdd) {
        apple.href = "#";
        apple.removeAttribute("download");
        google.href = "#";
        dl.href = "#";
        dl.removeAttribute("download");
        $("webCal").value = "";
    } else if (feed) {
        apple.href = feed.webcal;
        apple.removeAttribute("download");
        google.href = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(feed.webcal)}`;
        $("webCal").value = feed.https;
        dl.href = feed.https;
        dl.download = filename;
    } else {
        apple.href = "#download-ics";
        apple.removeAttribute("download");
        google.href = GOOGLE_IMPORT_URL;
        $("webCal").value = "";
        dl.href = "#download-ics";
        dl.download = filename;
    }
    $("showUrlAction").hidden = !feed;
    $("showUrlSep").hidden = !feed;
    $("clockToggle").hidden = !feed;
    if (!feed) {
        $("urlBoxContainer").hidden = true;
        $("clockToggle").setAttribute("aria-expanded", "false");
    }

    const mapsLink = $("mapsLink");
    mapsLink.href = HC.sanitizeHttpsUrl(place.url) || googleSearchUrl(place.name, place.address);
    mapsLink.textContent = "Open in Google Maps";
    $("feedHint").textContent = !canAdd
        ? (place.businessStatus === "CLOSED_PERMANENTLY"
            ? "This place is permanently closed — no opening hours to add."
            : place.businessStatus === "CLOSED_TEMPORARILY"
                ? "This place is temporarily closed — no opening hours to add."
                : "No opening hours listed for this place yet.")
        : `Events include the place name, address in Location, and Free availability. ${holidayPolicySummary(place)}.`;
    const bundleBtn = $("bundleAddBtn");
    if (bundleBtn) {
        const inBundle = Boolean(place.placeId && state.bundle.some((b) => b.placeId === place.placeId));
        bundleBtn.textContent = inBundle ? "In bundle" : "Add to bundle";
    }
    renderBundleBar();
    $("actionNote").textContent = "";
}

// ---------- Multi-place bundle ----------

function bundleFeedUrls() {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    const ids = state.bundle.map((b) => b.placeId).filter((id) => PLACE_ID_RE.test(id || ""));
    if (!base || ids.length === 0) return null;
    const qs = new URLSearchParams({ ids: ids.join(",") });
    if (ids.some((id) => id.startsWith("osm-"))) {
        qs.set("tz", Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
    if (HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
    const https = `${base}/hours/bundle.ics?${qs.toString()}`;
    return { https, webcal: https.replace(/^https:/, "webcal:"), ids };
}

function saveBundle() {
    savePrefs({ bundle: state.bundle.slice(0, MAX_BUNDLE) });
}

function renderBundleBar() {
    const bar = $("bundleBar");
    if (!bar) return;
    if (state.bundle.length === 0) {
        bar.hidden = true;
        return;
    }
    bar.hidden = false;
    $("bundleTitle").textContent = `Bundle (${state.bundle.length})`;
    const list = $("bundleList");
    list.replaceChildren();
    for (const item of state.bundle) {
        const li = el("li", "bundle-chip");
        const pick = el("button", "bundle-chip-name", item.name || item.placeId);
        pick.type = "button";
        pick.title = `View ${item.name || "place"}`;
        pick.addEventListener("click", () => {
            selectCandidate({ placeId: item.placeId, name: item.name }, { pan: true });
        });
        const rm = el("button", "bundle-chip-remove", "×");
        rm.type = "button";
        rm.setAttribute("aria-label", `Remove ${item.name || "place"} from bundle`);
        rm.addEventListener("click", () => {
            state.bundle = state.bundle.filter((b) => b.placeId !== item.placeId);
            saveBundle();
            syncLinks();
        });
        li.append(pick, rm);
        list.append(li);
    }
    const urls = bundleFeedUrls();
    const apple = $("bundleAppleBtn");
    const google = $("bundleGoogleBtn");
    if (urls) {
        apple.href = urls.webcal;
        google.href = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(urls.webcal)}`;
    } else {
        apple.href = "#";
        google.href = "#";
    }
}

$("bundleAddBtn").addEventListener("click", () => {
    const { place } = state;
    if (!HC.hasOpenHours(place.days, place.publicHoliday)) {
        $("actionNote").textContent = "This place has no open hours to bundle.";
        return;
    }
    if (!place.placeId || !PLACE_ID_RE.test(place.placeId)) {
        $("actionNote").textContent = "Wait a moment for this place ID to load, then try again.";
        return;
    }
    if (state.bundle.some((b) => b.placeId === place.placeId)) {
        $("actionNote").textContent = `${place.name} is already in your bundle.`;
        return;
    }
    if (state.bundle.length >= MAX_BUNDLE) {
        $("actionNote").textContent = `Bundles hold up to ${MAX_BUNDLE} places.`;
        return;
    }
    state.bundle.push({ placeId: place.placeId, name: place.name });
    saveBundle();
    syncLinks();
    $("actionNote").textContent = `Added ${place.name} to bundle (${state.bundle.length}).`;
});

$("bundleShareBtn").addEventListener("click", async () => {
    const ids = state.bundle.map((b) => b.placeId).filter(Boolean);
    if (!ids.length) return;
    const qs = new URLSearchParams({ bundle: ids.join(",") });
    if (HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
    const url = `${location.origin}${location.pathname}?${qs.toString()}`;
    try {
        await navigator.clipboard.writeText(url);
        $("actionNote").textContent = "Bundle share link copied.";
    } catch {
        $("actionNote").textContent = url;
    }
});

$("bundleClearBtn").addEventListener("click", () => {
    state.bundle = [];
    state.preserveBundleUrl = false;
    saveBundle();
    syncUrl(state.place);
    syncLinks();
    $("actionNote").textContent = "Bundle cleared.";
});

$("downloadIcsLink").addEventListener("click", (e) => {
    e.preventDefault();
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    downloadCurrentIcs();
    $("actionNote").textContent = "Downloaded .ics file.";
});

$("appleCalBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
    }
    if (!feedUrls()) {
        e.preventDefault();
        downloadCurrentIcs();
        $("actionNote").textContent = "Downloaded. Open the file to add it to Apple Calendar.";
    }
});

$("googleCalBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
    }
    if (feedUrls()) return;
    downloadCurrentIcs();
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
function currentShareUrl() {
    const { place } = state;
    const qs = new URLSearchParams();
    if (place?.name) qs.set("name", place.name);
    if (place?.placeId && PLACE_ID_RE.test(place.placeId)) qs.set("place", place.placeId);
    if (HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
    const q = qs.toString();
    return `${location.origin}${location.pathname}${q ? `?${q}` : ""}`;
}
$("shareLinkBtn").addEventListener("click", async () => {
    const shareUrl = currentShareUrl();
    const title = `${state.place.name} — Opening Hours (9–5)`;
    try {
        if (navigator.share && matchMedia("(pointer: coarse)").matches) {
            await navigator.share({ title, url: shareUrl });
            $("actionNote").textContent = "Shared link.";
            return;
        }
        await navigator.clipboard.writeText(shareUrl);
        $("actionNote").textContent = "Share link copied.";
    } catch {
        $("actionNote").textContent = shareUrl;
    }
});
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
    savePrefs({ showSampleUserCal: state.showSample });
    renderCalendar();
});
$("optHolidays").addEventListener("change", (e) => {
    const v = e.target.value;
    state.holidays = HC.isHolidayMode(v) ? v : "";
    savePrefs({ holidays: state.holidays });
    syncUrl(state.place);
    syncLinks();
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

function syncUrl(place) {
    if (!place || !place.name) return;
    try {
        const url = new URL(location.href);
        const next = new URLSearchParams();
        if (state.preserveBundleUrl && state.bundle.length && state.bundle.some((b) => b.placeId === place.placeId)) {
            next.set("bundle", state.bundle.map((b) => b.placeId).join(","));
        } else {
            state.preserveBundleUrl = false;
            if (place === SAMPLE_PLACE && !HC.isHolidayMode(state.holidays)) {
                const mapParam = url.searchParams.get("map");
                if (mapParam) next.set("map", mapParam);
                url.search = next.toString();
                history.replaceState(null, "", url.pathname + url.search + url.hash);
                return;
            }
            next.set("name", place.name);
            if (place.placeId && PLACE_ID_RE.test(place.placeId)) {
                next.set("place", place.placeId);
            }
        }
        if (HC.isHolidayMode(state.holidays)) next.set("holidays", state.holidays);
        // Preserve any explicit map override (?map=osm / ?map=google).
        const mapParam = url.searchParams.get("map");
        if (mapParam) next.set("map", mapParam);
        url.search = next.toString();
        history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch { /* ignore history restrictions */ }
}

function setPlace(place) {
    state.place = place;
    state.dayOffset = 0;
    document.title = `${place.name} — 9–5${CONFIG.env ? ` (${CONFIG.env})` : ""}`;
    $("calSyncStatus").dataset.state = "synced";
    $("calSyncText").textContent = "";
    syncUrl(place);
    syncLinks();
    renderCalendar();

    // If hours came directly from OSM without an ID and we have a feed backend, quietly resolve
    // the Place ID in the background so webcal:// subscriptions work too.
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (base && !place.placeId && place.name && HC.hasOpenHours(place.days, place.publicHoliday)) {
        const q = new URLSearchParams({ q: [place.name, place.address].filter(Boolean).join(", ").slice(0, 200) });
        q.set("name", place.name.slice(0, 140));
        if (Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
            q.set("lat", place.lat.toFixed(6));
            q.set("lng", place.lng.toFixed(6));
        }
        fetch(`${base}/hours/resolve?${q}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
                if (d?.placeId && PLACE_ID_RE.test(d.placeId) && state.place === place) {
                    place.placeId = d.placeId;
                    savePrefs({ placeId: d.placeId });
                    syncUrl(place);
                    syncLinks();
                }
            })
            .catch(() => { /* keep .ics download fallback */ });
    }
}

// ---------- Places API fallback (silent, only when needed) ----------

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
    if (!res.ok) throw new Error(`Places HTTP ${res.status}`);
    return res.json();
}

function googlePlaceToModel(g) {
    const periods = (g.regularOpeningHours?.periods || []).map((p) => ({
        open: p.open && { day: p.open.day, hour: p.open.hour, minute: p.open.minute },
        close: p.close && { day: p.close.day, hour: p.close.hour, minute: p.close.minute },
    }));
    const name = g.displayName?.text || "Place";
    const address = g.formattedAddress || "";
    return {
        placeId: g.id,
        name,
        address,
        businessStatus: g.businessStatus || "",
        url: g.googleMapsUri || googleSearchUrl(name, address),
        lat: g.location?.latitude,
        lng: g.location?.longitude,
        utcOffsetMinutes: Number.isFinite(g.utcOffsetMinutes) ? g.utcOffsetMinutes : null,
        days: g.businessStatus === "CLOSED_PERMANENTLY"
            ? Array.from({ length: 7 }, () => [])
            : HC.periodsToDays(periods),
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
    if (!ALLOW_CLIENT_GOOGLE) return null;
    const cacheKey = `q:${query.toLowerCase()}|${lat?.toFixed?.(3) || ""}|${lng?.toFixed?.(3) || ""}`;
    const cache = loadGoogleCache();
    if (cache[cacheKey]) return cache[cacheKey];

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

    const model = await fetchGooglePlaceById(placeId);
    saveGoogleCache(cacheKey, model);
    return model;
}

const EXCLUDED_NEARBY_TYPES = ["bus_stop", "transit_station", "transit_stop", "parking", "atm"];

async function fetchGoogleNearbyCandidates(lat, lng, radiusMeters) {
    if (!ALLOW_CLIENT_GOOGLE) return [];
    const search = await googlePlacesFetch("https://places.googleapis.com/v1/places:searchNearby", {
        method: "POST",
        body: {
            locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: radiusMeters } },
            excludedTypes: EXCLUDED_NEARBY_TYPES,
            maxResultCount: 6,
            rankPreference: "DISTANCE",
        },
        fieldMask: "places.id,places.displayName,places.formattedAddress,places.location",
    });
    return (search.places || []).map((p) => {
        const pLat = p.location?.latitude;
        const pLng = p.location?.longitude;
        return {
            placeId: p.id,
            name: p.displayName?.text || "Place",
            address: p.formattedAddress || "",
            lat: pLat,
            lng: pLng,
            dist: Number.isFinite(pLat) ? distanceMeters(lat, lng, pLat, pLng) : 0,
        };
    });
}

async function searchGoogleCandidates(query, lat, lng) {
    if (!ALLOW_CLIENT_GOOGLE) return [];
    const body = { textQuery: query, pageSize: 5 };
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        body.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius: 15000 } };
    }
    const data = await googlePlacesFetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        body,
        fieldMask: "places.id,places.displayName,places.formattedAddress,places.location",
    });
    return (data.places || []).map((p) => ({
        placeId: p.id,
        name: p.displayName?.text || "Place",
        address: p.formattedAddress || "",
        lat: p.location?.latitude,
        lng: p.location?.longitude,
    }));
}

// ---------- Map, POI pins, and click-anywhere place selection ----------

let mapMode = "osm"; // "apple", "google", or "osm"
let amap = null;
let amarker = null;
let asearch = null;
let lastAppleSelectAt = 0;
let appleTapTimer = null;
let gmap = null;
let gmarker = null;
let GMarkerClass = null;
let map; // Leaflet map when in "osm" mode
let selectedMarker;
let poiLayer;
let poiRenderer;
let loadedBounds = null;
let loadedPois = [];
let overpassAbort = null;
let overpassTimer = null;
let clickLookupId = 0;

function setMapStatus(text) {
    $("mapStatusText").textContent = text;
}

function getMapCenter() {
    if (mapMode === "apple" && amap) {
        const c = amap.center;
        return c ? { lat: c.latitude, lng: c.longitude } : null;
    }
    if (mapMode === "google" && gmap) {
        const c = gmap.getCenter();
        return c ? { lat: c.lat(), lng: c.lng() } : null;
    }
    if (map) {
        const c = map.getCenter();
        return { lat: c.lat, lng: c.lng };
    }
    return null;
}

function getMapViewbox() {
    if (mapMode === "apple" && amap?.region) {
        const { center, span } = amap.region;
        const west = center.longitude - span.longitudeDelta / 2;
        const east = center.longitude + span.longitudeDelta / 2;
        const north = center.latitude + span.latitudeDelta / 2;
        const south = center.latitude - span.latitudeDelta / 2;
        return `${west},${north},${east},${south}`;
    }
    if (mapMode === "google" && gmap) {
        const b = gmap.getBounds();
        if (!b) return null;
        const sw = b.getSouthWest();
        const ne = b.getNorthEast();
        return `${sw.lng()},${ne.lat()},${ne.lng()},${sw.lat()}`;
    }
    if (map) {
        const b = map.getBounds();
        return `${b.getWest()},${b.getNorth()},${b.getEast()},${b.getSouth()}`;
    }
    return null;
}

function makeApplePinEl() {
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 30");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "30");
    svg.setAttribute("class", "apple-pin");
    svg.setAttribute("aria-hidden", "true");
    svg.style.pointerEvents = "none";
    svg.style.display = "block";
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M12 1C6.5 1 2 5.4 2 10.9c0 7.2 10 17.8 10 17.8s10-10.6 10-17.8C22 5.4 17.5 1 12 1z");
    path.setAttribute("fill", "#2d6a4f");
    path.setAttribute("stroke", "#ffffff");
    path.setAttribute("stroke-width", "1.75");
    const dot = document.createElementNS(svgNS, "circle");
    dot.setAttribute("cx", "12");
    dot.setAttribute("cy", "11");
    dot.setAttribute("r", "3.5");
    dot.setAttribute("fill", "#ffffff");
    svg.append(path, dot);
    return svg;
}

function focusPin(lat, lng, pan = true) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (mapMode === "apple" && amap && globalThis.mapkit) {
        const coord = new mapkit.Coordinate(lat, lng);
        if (amarker) amap.removeAnnotation(amarker);
        // Use a non-interactive, collision-free Annotation so our pin never blocks clicks
        // on nearby businesses or hides Apple's built-in POI icons.
        if (typeof mapkit.Annotation === "function") {
            amarker = new mapkit.Annotation(coord, makeApplePinEl, {
                size: { width: 24, height: 30 },
                anchorOffset: new DOMPoint(0, -15),
                enabled: false,
                calloutEnabled: false,
                collisionMode: mapkit.Annotation.CollisionMode?.None,
                displayPriority: 1,
            });
        } else {
            amarker = new mapkit.MarkerAnnotation(coord, {
                color: "#2d6a4f",
                enabled: false,
                calloutEnabled: false,
                collisionMode: mapkit.Annotation.CollisionMode?.None,
                displayPriority: 1,
            });
        }
        amap.addAnnotation(amarker);
        if (pan) {
            if ((amap.region?.span?.latitudeDelta || 0) > 0.05) {
                amap.setRegionAnimated(new mapkit.CoordinateRegion(coord, new mapkit.CoordinateSpan(0.012, 0.012)), true);
            } else {
                amap.setCenterAnimated(coord, true);
            }
        }
        return;
    }
    if (mapMode === "google" && gmap) {
        if (gmarker) gmarker.position = { lat, lng };
        else if (GMarkerClass) gmarker = new GMarkerClass({ map: gmap, position: { lat, lng } });
        if (pan) {
            gmap.panTo({ lat, lng });
            if ((gmap.getZoom() || 16) < 14) gmap.setZoom(16);
        }
        return;
    }
    if (!map) return;
    if (!selectedMarker) {
        selectedMarker = L.marker([lat, lng]).addTo(map);
    } else {
        selectedMarker.closePopup();
        selectedMarker.unbindPopup();
        selectedMarker.setLatLng([lat, lng]);
    }
    if (pan) {
        if (map.getZoom() < 14) map.setView([lat, lng], 16);
        else map.panTo([lat, lng]);
    }
}

function placeQueryCacheKey({ name = "", address = "", lat, lng, nearLat, nearLng, placeId = "" }) {
    if (placeId) return `pid:${placeId}`;
    const n = String(name || "").normalize("NFC").trim().toLowerCase();
    const a = String(address || "").normalize("NFC").trim().toLowerCase();
    if (Number.isFinite(lat) && Number.isFinite(lng)) return `q:${n}|${lat.toFixed(4)}|${lng.toFixed(4)}`;
    if (Number.isFinite(nearLat) && Number.isFinite(nearLng)) return `qn:${n}|${a}|${nearLat.toFixed(2)}|${nearLng.toFixed(2)}`;
    return n ? `q:${n}|${a}` : "";
}

const inFlightPlaceFetch = new Map();

async function fetchBackendPlace({ name = "", address = "", lat, lng, nearLat, nearLng, placeId = "" }) {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return null;
    const qKey = placeQueryCacheKey({ name, address, lat, lng, nearLat, nearLng, placeId });
    const cached = getCachedPlace(qKey);
    if (cached) return cached;
    if (qKey && inFlightPlaceFetch.has(qKey)) return inFlightPlaceFetch.get(qKey);

    const reqPromise = (async () => {
        const qs = new URLSearchParams();
        if (placeId) qs.set("placeId", placeId);
        if (name) qs.set("name", name.slice(0, 140));
        if (address) qs.set("address", address.slice(0, 200));
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
            qs.set("lat", lat.toFixed(6));
            qs.set("lng", lng.toFixed(6));
        } else if (Number.isFinite(nearLat) && Number.isFinite(nearLng)) {
            qs.set("near", `${nearLat.toFixed(2)},${nearLng.toFixed(2)}`);
        }
        const res = await fetch(`${base}/hours/place?${qs}`);
        if (!res.ok) return null;
        const bypassed = res.headers.get("X-Hours-Cache") === "BYPASS";
        const d = await res.json();
        if (!d || !Array.isArray(d.days)) return null;
        const model = {
            placeId: d.placeId || "",
            name: d.name || name || "Place",
            address: d.address || address || "",
            businessStatus: d.businessStatus || "",
            url: d.url || googleSearchUrl(d.name || name, d.address || address),
            lat: Number.isFinite(d.lat) ? d.lat : lat,
            lng: Number.isFinite(d.lng) ? d.lng : lng,
            timeZone: HC.isValidTimeZone(d.timeZone) ? d.timeZone : "",
            utcOffsetMinutes: Number.isFinite(d.utcOffsetMinutes) ? d.utcOffsetMinutes : null,
            days: d.days.map((r) => (r == null ? undefined : r)),
            ...(Array.isArray(d.publicHoliday) ? { publicHoliday: d.publicHoliday } : {}),
        };
        putCachedPlace([
            qKey,
            model.placeId ? `pid:${model.placeId}` : "",
            Number.isFinite(model.lat) && Number.isFinite(model.lng)
                ? placeQueryCacheKey({ name: model.name, lat: model.lat, lng: model.lng })
                : "",
        ], model, !bypassed);
        return model;
    })();
    if (qKey) {
        inFlightPlaceFetch.set(qKey, reqPromise);
        reqPromise.finally(() => inFlightPlaceFetch.delete(qKey));
    }
    return reqPromise;
}

function showNearbyChooser(choices) {
    if (!selectedMarker || choices.length < 2) return;
    const wrap = el("div", "pin-chooser");
    wrap.append(el("div", "pin-chooser-title", "Places at this spot"));
    for (const c of choices.slice(0, 6)) {
        const btn = el("button", "pin-chooser-btn", c.name);
        btn.type = "button";
        btn.addEventListener("click", () => {
            selectedMarker.closePopup();
            selectCandidate(c, { pan: false });
        });
        wrap.append(btn);
    }
    selectedMarker.bindPopup(wrap, { closeButton: true, offset: [0, -24], maxWidth: 240 }).openPopup();
}

let selectSeq = 0;

/** Show the clicked place right away so the page never looks stuck on the old one. */
function showPending(name) {
    if (name && name !== "place") $("placeLabel").textContent = name;
    $("placeSubline").textContent = "Loading hours…";
    setMapStatus(name && name !== "place" ? `Loading ${name}…` : "Loading…");
}

function showLookupFailed(failedName) {
    const { place } = state;
    renderStatus(placeNow(place.utcOffsetMinutes, new Date(), place.timeZone));
    if (Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
        focusPin(place.lat, place.lng, false);
    }
    const label = failedName && failedName !== "place" ? `"${failedName}"` : "that place";
    $("actionNote").textContent = `Couldn't load hours for ${label}.`;
    setMapStatus(`Could not load hours for ${label}`);
}

async function selectCandidate(item, { pan = true } = {}) {
    // Each selection cancels any pending map tap or older lookup so stale responses never overwrite newer picks.
    clearTimeout(appleTapTimer);
    clickLookupId += 1;
    const seq = ++selectSeq;
    const stale = () => seq !== selectSeq;
    showPending(item.name);

    if (item.placeId && !item.osmKey) {
        if (Number.isFinite(item.lat) && Number.isFinite(item.lng)) focusPin(item.lat, item.lng, pan);
        try {
            let p = await fetchBackendPlace({ placeId: item.placeId, name: item.name, lat: item.lat, lng: item.lng });
            if (stale()) return false;
            if (!p && !CONFIG.backendUrl && CONFIG.mapsApiKey && !item.placeId.includes(":") && !item.placeId.startsWith("osm-")) {
                p = await fetchGooglePlaceById(item.placeId);
                if (stale()) return false;
            }
            if (!p) {
                showLookupFailed(item.name);
                return false;
            }
            if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) focusPin(p.lat, p.lng, pan);
            if (p.placeId) savePrefs({ placeId: p.placeId });
            setPlace(p);
            setMapStatus(p.name);
            return true;
        } catch (err) {
            if (stale()) return false;
            console.error("Place lookup failed:", err);
            showLookupFailed(item.name);
            return false;
        }
    }

    const parsed = parseOsmHours(item.openingHours);
    focusPin(item.lat, item.lng, pan);

    if (parsed) {
        const osmPlaceId = item.osmKey && /^(node|way|relation)\/\d+$/.test(item.osmKey)
            ? `osm-${item.osmKey.replace("/", "-")}`
            : "";
        setPlace({
            placeId: osmPlaceId,
            osmKey: item.osmKey,
            name: item.name,
            address: item.address,
            url: googleSearchUrl(item.name, item.address),
            lat: item.lat,
            lng: item.lng,
            utcOffsetMinutes: null,
            days: parsed.days,
            ...(Array.isArray(parsed.publicHoliday) ? { publicHoliday: parsed.publicHoliday } : {}),
        });
        if (osmPlaceId) savePrefs({ placeId: osmPlaceId });
        setMapStatus(item.name);
        return true;
    }

    // Try shared 30-day cached backend waterfall (OSM -> HERE -> Google) first
    try {
        const backendHit = await fetchBackendPlace({
            name: item.name,
            address: item.address,
            lat: item.lat,
            lng: item.lng,
            nearLat: item.nearLat,
            nearLng: item.nearLng,
        });
        if (stale()) return false;
        if (backendHit) {
            if (Number.isFinite(backendHit.lat) && Number.isFinite(backendHit.lng)) {
                focusPin(backendHit.lat, backendHit.lng, pan && !Number.isFinite(item.lat));
            }
            if (backendHit.placeId) savePrefs({ placeId: backendHit.placeId });
            setPlace(backendHit);
            setMapStatus(backendHit.name);
            return true;
        }
    } catch (err) {
        if (stale()) return false;
        console.warn("Backend waterfall lookup error:", err);
    }

    if (!CONFIG.backendUrl && CONFIG.mapsApiKey) {
        try {
            const query = [item.name, item.address].filter(Boolean).join(", ");
            const googlePlace = await fetchGoogleFallback(query, item.lat ?? item.nearLat, item.lng ?? item.nearLng);
            if (stale()) return false;
            if (googlePlace) {
                if (Number.isFinite(googlePlace.lat) && Number.isFinite(googlePlace.lng)) {
                    focusPin(googlePlace.lat, googlePlace.lng, pan && !Number.isFinite(item.lat));
                }
                savePrefs({ placeId: googlePlace.placeId });
                setPlace(googlePlace);
                setMapStatus(googlePlace.name);
                return true;
            }
        } catch (err) {
            if (stale()) return false;
            console.error("Hours lookup failed:", err);
        }
    }

    if (stale()) return false;
    setPlace({
        placeId: "",
        osmKey: item.osmKey,
        name: item.name,
        address: item.address,
        url: googleSearchUrl(item.name, item.address),
        lat: item.lat,
        lng: item.lng,
        utcOffsetMinutes: null,
        days: new Array(7).fill(undefined),
    });
    setMapStatus(`No hours listed for ${item.name}`);
    return true;
}

function elementToOsmItem(raw) {
    const tags = raw.tags || {};
    const lat = raw.lat ?? raw.center?.lat;
    const lng = raw.lon ?? raw.center?.lon;
    const type = raw.type || "node";
    return {
        osmKey: `${type}/${raw.id}`,
        name: tags.name,
        address: formatOsmAddress(tags),
        openingHours: tags.opening_hours || "",
        lat,
        lng,
    };
}

async function fetchOverpass(query, outerSignal, timeoutMs = 4500) {
    if (outerSignal?.aborted) throw outerSignal.reason || new DOMException("Aborted", "AbortError");
    const controllers = [];
    const onOuterAbort = () => controllers.forEach((c) => c.abort());
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
    try {
        return await Promise.any(OVERPASS_ENDPOINTS.map(async (endpoint) => {
            const ctrl = new AbortController();
            controllers.push(ctrl);
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const res = await fetch(endpoint, {
                    method: "POST",
                    body: new URLSearchParams({ data: query }),
                    signal: ctrl.signal,
                });
                if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
                return await res.json();
            } finally {
                clearTimeout(timer);
            }
        }));
    } catch (err) {
        if (outerSignal?.aborted) throw outerSignal.reason || new DOMException("Aborted", "AbortError");
        throw err;
    } finally {
        outerSignal?.removeEventListener("abort", onOuterAbort);
        for (const c of controllers) {
            try { c.abort(); } catch { /* ignore */ }
        }
    }
}

function dedupeCandidates(list) {
    const seen = new Set();
    const out = [];
    for (const c of list) {
        const key = String(c.name || "")
            .normalize("NFKD")
            .replace(/\p{M}+/gu, "")
            .toLowerCase()
            .replace(/['’`]/g, "")
            .replace(/[^\p{L}\p{N}]+/gu, "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(c);
    }
    return out;
}

/** Handle clicking directly anywhere on the map (including tile labels and multi-tenant buildings). */
async function selectAtMapPoint(lat, lng) {
    let reqId = ++clickLookupId;
    focusPin(lat, lng, false);

    const zoom = map?.getZoom() || 16;
    const radius = zoom >= 18 ? 42 : zoom >= 16 ? 60 : zoom >= 14 ? 95 : 160;
    const candidates = [];

    // 1. Instant 0ms check against already-loaded POIs in the current view
    if (loadedBounds?.contains([lat, lng]) && loadedPois.length) {
        for (const p of loadedPois) {
            const dist = distanceMeters(lat, lng, p.lat, p.lng);
            if (dist <= radius) candidates.push({ ...p, dist });
        }
    }

    // 2. If view cache wasn't populated yet, run a fast bounded lookup
    if (candidates.length === 0) {
        setMapStatus("Finding place…");
        const aroundQuery = `[out:json][timeout:3];nwr(around:${radius},${lat.toFixed(6)},${lng.toFixed(6)})["name"]${POI_TAG_FILTER};out tags center 8;`;
        const reverseUrl = `https://nominatim.openstreetmap.org/reverse?lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&zoom=18&format=jsonv2&extratags=1&addressdetails=1`;
        const [overpassRes, reverseRes] = await Promise.allSettled([
            fetchOverpass(aroundQuery, null, 1800),
            fetch(reverseUrl, { headers: { Accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)),
        ]);
        if (reqId !== clickLookupId) return;

        if (overpassRes.status === "fulfilled") {
            for (const raw of overpassRes.value.elements || []) {
                const item = elementToOsmItem(raw);
                if (item.name && Number.isFinite(item.lat) && Number.isFinite(item.lng)) {
                    candidates.push({ ...item, dist: distanceMeters(lat, lng, item.lat, item.lng) });
                }
            }
        }
        if (reverseRes.status === "fulfilled" && reverseRes.value?.name) {
            const r = reverseRes.value;
            if (r.category && !["highway", "boundary", "place", "natural", "landuse"].includes(r.category)) {
                const addr = r.address || {};
                const street = [addr.house_number, addr.road].filter(Boolean).join(" ");
                const city = addr.city || addr.town || addr.village || "";
                const rLat = Number(r.lat);
                const rLng = Number(r.lon);
                candidates.push({
                    osmKey: `${r.osm_type}/${r.osm_id}`,
                    name: r.name,
                    address: [street, city, addr.state, addr.postcode].filter(Boolean).join(", "),
                    openingHours: r.extratags?.opening_hours || "",
                    lat: Number.isFinite(rLat) ? rLat : lat,
                    lng: Number.isFinite(rLng) ? rLng : lng,
                    dist: Number.isFinite(rLat) ? distanceMeters(lat, lng, rLat, rLng) : 0,
                });
            }
        }
    }

    // 3. Also pull active nearby Places when OSM has nothing at that spot or multiple tenants share a building
    if (ALLOW_CLIENT_GOOGLE && candidates.length === 0) {
        setMapStatus("Finding place…");
        try {
            const gNear = await fetchGoogleNearbyCandidates(lat, lng, Math.min(radius, 50));
            if (reqId !== clickLookupId) return;
            candidates.push(...gNear);
        } catch (err) {
            console.warn("Nearby lookup failed:", err);
        }
    }

    candidates.sort((a, b) => a.dist - b.dist);
    const unique = dedupeCandidates(candidates);
    if (unique.length === 0) {
        setMapStatus("No business found right there — zoom in closer or use search");
        return;
    }

    const expectedSeq = selectSeq + 1;
    const ok = await selectCandidate(unique[0], { pan: false });
    if (!ok || selectSeq !== expectedSeq) return;
    reqId = clickLookupId;

    // If the top match was permanently closed (stale tile label like "Back East") or several places
    // share the same building within 25m, offer a quick chooser popup right on the pin.
    let choices = unique.filter((c) => c.dist <= 28);
    if (state.place.businessStatus === "CLOSED_PERMANENTLY" && ALLOW_CLIENT_GOOGLE) {
        try {
            const fresh = await fetchGoogleNearbyCandidates(lat, lng, 40);
            if (reqId !== clickLookupId) return;
            choices = dedupeCandidates([...fresh, ...choices]);
        } catch { /* ignore */ }
    }
    if (choices.length >= 2 && (choices[0].dist > 8 || state.place.businessStatus === "CLOSED_PERMANENTLY")) {
        showNearbyChooser(choices);
    }
}

async function loadNearbyPois() {
    if (!map) return;
    if (map.getZoom() < 15) {
        poiLayer.clearLayers();
        loadedBounds = null;
        loadedPois = [];
        return;
    }
    const viewBounds = map.getBounds();
    if (loadedBounds && loadedBounds.contains(viewBounds)) return;

    if (overpassAbort) overpassAbort.abort();
    overpassAbort = new AbortController();

    const fetchBounds = viewBounds.pad(0.35);
    const bbox = `${fetchBounds.getSouth().toFixed(5)},${fetchBounds.getWest().toFixed(5)},${fetchBounds.getNorth().toFixed(5)},${fetchBounds.getEast().toFixed(5)}`;
    const query = `[out:json][timeout:6];nwr["name"]${POI_TAG_FILTER}(${bbox});out tags center 140;`;

    try {
        const data = await fetchOverpass(query, overpassAbort.signal, 4500);
        poiLayer.clearLayers();
        const isDark = matchMedia("(prefers-color-scheme: dark)").matches;
        const pinColor = isDark ? "#74c69d" : "#2d6a4f";
        const nextPois = [];
        for (const raw of data.elements || []) {
            const item = elementToOsmItem(raw);
            if (!item.name || !Number.isFinite(item.lat) || !Number.isFinite(item.lng)) continue;
            nextPois.push(item);
            const dot = L.circleMarker([item.lat, item.lng], {
                renderer: poiRenderer,
                radius: 6,
                color: "#ffffff",
                weight: 1.5,
                fillColor: pinColor,
                fillOpacity: 0.92,
            });
            dot.bindTooltip(item.name, { direction: "top", offset: [0, -6] });
            dot.on("click", (e) => {
                L.DomEvent.stopPropagation(e);
                selectCandidate(item, { pan: false });
            });
            dot.addTo(poiLayer);
        }
        loadedBounds = fetchBounds;
        loadedPois = nextPois;
    } catch (err) {
        if (err.name === "AbortError") return;
    }
}

// ---------- Unified place search ----------

const searchInput = $("placeSearchInput");
const searchResults = $("placeSearchResults");
let searchAbort = null;
let searchTimer = null;

let activeSearchIndex = -1;

function setActiveSearchOption(index) {
    const opts = [...searchResults.querySelectorAll('[role="option"]')];
    if (!opts.length) {
        activeSearchIndex = -1;
        searchInput.removeAttribute("aria-activedescendant");
        return;
    }
    activeSearchIndex = ((index % opts.length) + opts.length) % opts.length;
    opts.forEach((opt, i) => {
        const selected = i === activeSearchIndex;
        opt.setAttribute("aria-selected", String(selected));
        if (selected) {
            searchInput.setAttribute("aria-activedescendant", opt.id);
            opt.scrollIntoView({ block: "nearest" });
        }
    });
}

function closeSearch() {
    searchResults.hidden = true;
    activeSearchIndex = -1;
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.removeAttribute("aria-activedescendant");
}

function renderSearchOptions(items) {
    searchResults.replaceChildren();
    activeSearchIndex = -1;
    searchInput.removeAttribute("aria-activedescendant");
    items.forEach((item, idx) => {
        const li = el("li", "search-option");
        li.id = `search-opt-${idx}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", "false");
        li.append(
            el("span", "search-option-name", item.name),
            item.address ? el("span", "search-option-sub", item.address) : null,
        );
        // Keep input focused on pointer down; trigger selection on click so VoiceOver/touch work cleanly.
        li.addEventListener("mousedown", (e) => e.preventDefault());
        li.addEventListener("click", () => {
            searchInput.value = item.name;
            closeSearch();
            selectCandidate(item, { pan: true });
        });
        searchResults.append(li);
    });

    if (searchResults.children.length === 0) {
        searchResults.append(el("li", "search-empty", "No matching places"));
    }
    searchResults.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
}

function searchAppleNearbyPois(lat, lng, maxDistMeters) {
    return new Promise((resolve) => {
        if (!globalThis.mapkit?.PointsOfInterestSearch) {
            resolve([]);
            return;
        }
        let settled = false;
        const finish = (items) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(items);
        };
        const timer = setTimeout(() => finish([]), 3000);
        try {
            const spanDeg = Math.max(0.0012, Math.min(0.005, (maxDistMeters * 2.5) / 111000));
            const region = new mapkit.CoordinateRegion(
                new mapkit.Coordinate(lat, lng),
                new mapkit.CoordinateSpan(spanDeg, spanDeg),
            );
            const poiSearch = new mapkit.PointsOfInterestSearch({ region });
            poiSearch.search((err, data) => {
                if (err || !data?.places) {
                    finish([]);
                    return;
                }
                const list = data.places
                    .map((p) => {
                        const pLat = p.coordinate?.latitude;
                        const pLng = p.coordinate?.longitude;
                        if (!p.name || !Number.isFinite(pLat) || !Number.isFinite(pLng)) return null;
                        return {
                            name: p.name,
                            address: p.formattedAddress || "",
                            lat: pLat,
                            lng: pLng,
                            dist: distanceMeters(lat, lng, pLat, pLng),
                        };
                    })
                    .filter((p) => p && p.dist <= maxDistMeters)
                    .sort((a, b) => a.dist - b.dist);
                finish(list);
            });
        } catch {
            finish([]);
        }
    });
}

/** Fallback when tapping slightly off an Apple POI icon (e.g. on a label or building). */
async function selectAtApplePoint(lat, lng) {
    const reqId = ++clickLookupId;
    const spanMeters = (amap?.region?.span?.latitudeDelta || 0.012) * 111000;
    const maxDist = Math.max(45, Math.min(200, spanMeters * 0.075));
    setMapStatus("Finding place…");

    let candidates = await searchAppleNearbyPois(lat, lng, maxDist);
    if (reqId !== clickLookupId) return;

    if (candidates.length === 0) {
        const aroundQuery = `[out:json][timeout:3];nwr(around:${Math.round(maxDist)},${lat.toFixed(6)},${lng.toFixed(6)})["name"]${POI_TAG_FILTER};out tags center 6;`;
        try {
            const data = await fetchOverpass(aroundQuery, null, 2000);
            if (reqId !== clickLookupId) return;
            candidates = (data.elements || [])
                .map(elementToOsmItem)
                .filter((it) => it.name && Number.isFinite(it.lat) && Number.isFinite(it.lng))
                .map((it) => ({ ...it, dist: distanceMeters(lat, lng, it.lat, it.lng) }))
                .sort((a, b) => a.dist - b.dist);
        } catch { /* ignore */ }
    }

    if (reqId !== clickLookupId) return;
    if (candidates.length === 0) {
        setMapStatus("No business found right there — click a place icon or search above");
        return;
    }
    selectCandidate(candidates[0], { pan: false });
}

function searchAppleCandidates(query, signal) {
    return new Promise((resolve) => {
        if (!asearch || !amap || signal?.aborted) {
            resolve([]);
            return;
        }
        let settled = false;
        let reqId = null;
        const finish = (items) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(items);
        };
        const onAbort = () => {
            if (reqId != null && typeof asearch.cancel === "function") {
                try { asearch.cancel(reqId); } catch { /* ignore */ }
            }
            finish([]);
        };
        const timer = setTimeout(onAbort, 4000);
        signal?.addEventListener("abort", onAbort, { once: true });
        reqId = asearch.search(query, (err, data) => {
            if (err || !data?.places) {
                finish([]);
                return;
            }
            finish(data.places.slice(0, 6).map((p) => ({
                applePlace: true,
                name: p.name || "Place",
                address: p.formattedAddress || "",
                lat: p.coordinate?.latitude,
                lng: p.coordinate?.longitude,
            })));
        }, { region: amap.region });
    });
}

async function runSearch(query) {
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const signal = searchAbort.signal;
    const center = getMapCenter();

    if (mapMode === "apple" && asearch) {
        const aItems = await searchAppleCandidates(query, signal);
        if (!signal.aborted && aItems.length) {
            renderSearchOptions(aItems);
            return;
        }
    }

    if (mapMode === "google" && ALLOW_CLIENT_GOOGLE) {
        try {
            const gItems = await searchGoogleCandidates(query, center?.lat, center?.lng);
            if (!signal.aborted) renderSearchOptions(gItems);
            return;
        } catch (err) {
            console.warn("Places search error, falling back:", err);
        }
    }

    const params = new URLSearchParams({
        q: query,
        format: "jsonv2",
        extratags: "1",
        addressdetails: "1",
        limit: "6",
    });
    const viewbox = getMapViewbox();
    if (viewbox) params.set("viewbox", viewbox);

    let items = [];
    try {
        const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
            signal,
            headers: { Accept: "application/json" },
        });
        if (res.ok) {
            const data = await res.json();
            items = data.map((r) => {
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
                };
            });
        }
    } catch (err) {
        if (err.name === "AbortError") return;
    }
    if (signal.aborted) return;

    // Sort local matches near the current map view first; if none are nearby, check Places silently.
    if (center && items.length) {
        items.sort((a, b) => distanceMeters(center.lat, center.lng, a.lat, a.lng) -
            distanceMeters(center.lat, center.lng, b.lat, b.lng));
    }
    const nearbyCount = center
        ? items.filter((it) => distanceMeters(center.lat, center.lng, it.lat, it.lng) < 25000).length
        : items.length;

    if (nearbyCount === 0 && ALLOW_CLIENT_GOOGLE) {
        try {
            const gItems = await searchGoogleCandidates(query, center?.lat, center?.lng);
            if (signal.aborted) return;
            if (gItems.length) items = [...gItems, ...items].slice(0, 6);
        } catch (err) {
            console.warn("Search fallback error:", err);
        }
    }

    renderSearchOptions(items);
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
    if (e.key === "Escape") {
        closeSearch();
        return;
    }
    if (e.key === "ArrowDown" && !searchResults.hidden) {
        e.preventDefault();
        setActiveSearchOption(activeSearchIndex + 1);
        return;
    }
    if (e.key === "ArrowUp" && !searchResults.hidden) {
        e.preventDefault();
        setActiveSearchOption(activeSearchIndex <= 0 ? -1 : activeSearchIndex - 1);
        return;
    }
    if (e.key === "Enter") {
        const opts = [...searchResults.querySelectorAll('[role="option"]')];
        const target = opts[activeSearchIndex >= 0 ? activeSearchIndex : 0];
        if (target) {
            e.preventDefault();
            target.click();
        }
    }
});
document.addEventListener("pointerdown", (e) => {
    if (!searchResults.hidden && !e.target.closest?.(".map-search-box")) closeSearch();
});
document.addEventListener("focusin", (e) => {
    if (!searchResults.hidden && !e.target.closest?.(".map-search-box")) closeSearch();
});

// ---------- Map init (Google Maps primary, automatic OpenStreetMap fallback) ----------

const LEAFLET_CSS_URL = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
const LEAFLET_CSS_SRI = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
const LEAFLET_JS_URL = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
const LEAFLET_JS_SRI = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";

function loadLeafletAssets() {
    if (typeof globalThis.L !== "undefined") return Promise.resolve();
    const css = new Promise((resolve, reject) => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = LEAFLET_CSS_URL;
        link.integrity = LEAFLET_CSS_SRI;
        link.crossOrigin = "anonymous";
        link.onload = resolve;
        link.onerror = reject;
        document.head.append(link);
    });
    const js = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = LEAFLET_JS_URL;
        script.integrity = LEAFLET_JS_SRI;
        script.crossOrigin = "anonymous";
        script.onload = resolve;
        script.onerror = reject;
        document.head.append(script);
    });
    return Promise.all([css, js]);
}

function loadGoogleMapsBootstrap(params) {
    /* eslint-disable */
    ((g) => { var h, a, k, p = "The Google Maps JavaScript API", c = "google", l = "importLibrary", q = "__ib__", m = document, b = window; b = b[c] || (b[c] = {}); var d = b.maps || (b.maps = {}), r = new Set, e = new URLSearchParams, u = () => h || (h = new Promise(async (f, n) => { await (a = m.createElement("script")); e.set("libraries", [...r] + ""); for (k in g) e.set("key" === k ? k : k.replace(/[A-Z]/g, t => "_" + t[0].toLowerCase()), g[k]); e.set("callback", c + ".maps." + q); a.src = `https://maps.${c}apis.com/maps/api/js?` + e; d[q] = f; a.onerror = () => h = n(Error(p + " could not load.")); a.nonce = m.querySelector("script[nonce]")?.nonce || ""; m.head.append(a) })); d[l] ? console.warn(p + " only loads once. Ignoring:", g) : d[l] = (f, ...n) => r.add(f) && u().then(() => d[l](f, ...n)) })(params);
    /* eslint-enable */
}

async function initOsmMap() {
    mapMode = "osm";
    gmap = null;
    gmarker = null;
    $("map").replaceChildren();
    try {
        await loadLeafletAssets();
    } catch {
        $("map").hidden = true;
        $("mapStatus").hidden = true;
        const notice = $("mapNotice");
        notice.textContent = "Map failed to load.";
        notice.hidden = false;
        return;
    }

    const prefs = loadPrefs();
    const startCenter = validCenter(prefs.center);
    map = L.map("map", { zoomControl: true }).setView([startCenter.lat, startCenter.lng], prefs.zoom || 16);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    poiRenderer = L.canvas({ padding: 0.4, tolerance: 10 });
    poiLayer = L.layerGroup().addTo(map);

    map.on("click", (e) => {
        selectAtMapPoint(e.latlng.lat, e.latlng.lng);
    });
    map.on("moveend", () => {
        const c = map.getCenter();
        savePrefs({ center: { lat: c.lat, lng: c.lng }, zoom: map.getZoom() });
        clearTimeout(overpassTimer);
        overpassTimer = setTimeout(loadNearbyPois, 550);
    });
    loadNearbyPois();
}

async function initGoogleMap() {
    mapMode = "google";
    let fellBack = false;
    const fallback = () => {
        if (fellBack) return;
        fellBack = true;
        initOsmMap();
    };
    window.gm_authFailure = fallback;

    try {
        loadGoogleMapsBootstrap({ key: CONFIG.mapsApiKey, v: "weekly" });
        const [{ Map }, { AdvancedMarkerElement }] = await Promise.all([
            google.maps.importLibrary("maps"),
            google.maps.importLibrary("marker"),
        ]);
        if (fellBack) return;
        GMarkerClass = AdvancedMarkerElement;
        const prefs = loadPrefs();
        const startCenter = validCenter(prefs.center);
        gmap = new Map($("map"), {
            center: startCenter,
            zoom: prefs.zoom || 16,
            mapId: CONFIG.mapId || "DEMO_MAP_ID",
            colorScheme: "FOLLOW_SYSTEM",
            clickableIcons: true,
            mapTypeControl: false,
            streetViewControl: false,
            fullscreenControl: false,
        });

        gmap.addListener("click", (e) => {
            if (!e.placeId) return;
            e.stop();
            selectCandidate({ placeId: e.placeId, name: "place" }, { pan: false });
        });
        gmap.addListener("idle", () => {
            const c = gmap.getCenter();
            if (c) savePrefs({ center: { lat: c.lat(), lng: c.lng() }, zoom: gmap.getZoom() });
        });
    } catch (err) {
        console.warn("Google Map unavailable, switching to OpenStreetMap:", err);
        fallback();
    }
}

async function fetchMapKitToken() {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return null;
    try {
        const res = await fetch(`${base}/hours/mapkit-token`);
        if (!res.ok) return null;
        const data = await res.json();
        return data?.token || null;
    } catch {
        return null;
    }
}

function loadAppleMapKitScript() {
    if (globalThis.mapkit?.Map) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "https://cdn.apple-mapkit.com/mk/5.x.x/mapkit.core.js";
        s.crossOrigin = "anonymous";
        s.dataset.libraries = "map,annotations,services";
        s.dataset.callback = "__initAppleMapKit";
        globalThis.__initAppleMapKit = () => resolve();
        s.onerror = reject;
        document.head.append(s);
    });
}

async function initAppleMap(initialToken) {
    mapMode = "apple";
    await loadAppleMapKitScript();
    mapkit.init({
        authorizationCallback(done) {
            if (initialToken) {
                const tok = initialToken;
                initialToken = null;
                done(tok);
                return;
            }
            fetchMapKitToken().then((t) => { if (t) done(t); });
        },
    });

    const prefs = loadPrefs();
    const startCenter = validCenter(prefs.center);
    const savedSpan = Number(prefs.appleSpan);
    const startSpan = Number.isFinite(savedSpan) && savedSpan >= 0.001 && savedSpan <= 20 ? savedSpan : 0.012;
    const isDark = matchMedia("(prefers-color-scheme: dark)").matches;
    const region = new mapkit.CoordinateRegion(
        new mapkit.Coordinate(startCenter.lat, startCenter.lng),
        new mapkit.CoordinateSpan(startSpan, startSpan),
    );
    const opts = {
        region,
        colorScheme: isDark ? mapkit.Map.ColorSchemes.Dark : mapkit.Map.ColorSchemes.Light,
        showsMapTypeControl: false,
        showsCompass: mapkit.FeatureVisibility.Adaptive,
    };
    if (mapkit.MapFeatureType?.PointOfInterest) {
        // Makes Apple's built-in business icons clickable (fires "select" with a MapFeatureAnnotation).
        opts.selectableMapFeatures = [mapkit.MapFeatureType.PointOfInterest];
    }
    amap = new mapkit.Map("map", opts);
    asearch = new mapkit.Search();

    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
        if (amap) amap.colorScheme = e.matches ? mapkit.Map.ColorSchemes.Dark : mapkit.Map.ColorSchemes.Light;
    });

    amap.addEventListener("select", (e) => {
        const ann = e.annotation;
        if (!ann || ann === amarker) return;
        lastAppleSelectAt = Date.now();
        clearTimeout(appleTapTimer);
        // Clear Apple's selection right away so clicking the same or next POI is never eaten by a deselect.
        setTimeout(() => {
            if (amap && amap.selectedAnnotation === ann) amap.selectedAnnotation = null;
        }, 40);
        const lat = ann.coordinate?.latitude;
        const lng = ann.coordinate?.longitude;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const name = (ann.title || ann.place?.name || "").trim();
        if (!name) {
            selectAtApplePoint(lat, lng);
            return;
        }
        // Apple MapFeatureAnnotation.subtitle is usually a category ("Bakery"), not a street address.
        const rawSub = (ann.subtitle || "").trim();
        const address = /\d/.test(rawSub) || rawSub.includes(",") ? rawSub : "";
        clickLookupId += 1; // cancel any earlier single-tap lookup
        selectCandidate({ name, address, lat, lng }, { pan: false });
    });

    amap.addEventListener("single-tap", (e) => {
        if (!e?.pointOnPage || typeof amap.convertPointOnPageToCoordinate !== "function") return;
        let coord;
        try {
            coord = amap.convertPointOnPageToCoordinate(e.pointOnPage);
        } catch {
            return;
        }
        if (!coord || !Number.isFinite(coord.latitude) || !Number.isFinite(coord.longitude)) return;
        const { latitude, longitude } = coord;
        clearTimeout(appleTapTimer);
        // Wait briefly so native POI "select" wins when the user clicked directly on a POI icon.
        appleTapTimer = setTimeout(() => {
            if (Date.now() - lastAppleSelectAt < 250) return;
            selectAtApplePoint(latitude, longitude);
        }, 120);
    });

    amap.addEventListener("double-tap", () => clearTimeout(appleTapTimer));
    amap.addEventListener("region-change-start", () => clearTimeout(appleTapTimer));

    amap.addEventListener("region-change-end", () => {
        const c = amap.center;
        const span = amap.region?.span?.latitudeDelta;
        if (c) {
            savePrefs({
                center: { lat: c.latitude, lng: c.longitude },
                ...(Number.isFinite(span) ? { appleSpan: span } : {}),
            });
        }
    });
}

async function initMap() {
    const params = new URLSearchParams(location.search);
    const modeParam = params.get("map");

    if (modeParam !== "google" && modeParam !== "osm") {
        // Fetch the short-lived MapKit token and load Apple's script in parallel to save ~300-500ms.
        const [mkToken] = await Promise.all([
            fetchMapKitToken(),
            loadAppleMapKitScript().catch(() => null),
        ]);
        if (mkToken) {
            try {
                await initAppleMap(mkToken);
            } catch (err) {
                console.warn("Apple MapKit JS failed, falling back:", err);
                amap = null;
            }
        }
    }

    if (!amap) {
        if (!ALLOW_CLIENT_GOOGLE || modeParam === "osm") {
            await initOsmMap();
        } else {
            await initGoogleMap();
        }
    }

    // If the initial place finished loading before the map was ready, place its pin now.
    if (Number.isFinite(state.place?.lat) && Number.isFinite(state.place?.lng)) {
        const hasUrlTarget = Boolean(params.get("place") || (params.get("name") || "").trim().length >= 2);
        focusPin(state.place.lat, state.place.lng, hasUrlTarget);
    }
}

$("placeTrigger").addEventListener("click", () => {
    searchInput.scrollIntoView({ block: "nearest", behavior: "smooth" });
    searchInput.focus();
    searchInput.select();
});

$("locateBtn").addEventListener("click", () => {
    if (!("geolocation" in navigator)) {
        setMapStatus("Location isn't available in this browser.");
        return;
    }
    setMapStatus("Locating…");
    navigator.geolocation.getCurrentPosition(
        (pos) => {
            const lat = pos.coords.latitude;
            const lng = pos.coords.longitude;
            if (mapMode === "apple" && amap && globalThis.mapkit) {
                amap.setRegionAnimated(new mapkit.CoordinateRegion(
                    new mapkit.Coordinate(lat, lng),
                    new mapkit.CoordinateSpan(0.01, 0.01),
                ), true);
            } else if (mapMode === "google" && gmap) {
                gmap.panTo({ lat, lng });
                gmap.setZoom(16);
            } else if (map) {
                map.setView([lat, lng], 16);
            }
            setMapStatus("Click any place on the map, or search above");
        },
        (err) => {
            console.warn("Geolocation failed:", err.message);
            setMapStatus("Location access was blocked.");
        },
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
});

// ---------- Map size (full right pane, or shrunk to the bottom-right corner) ----------

function applyMapSize(size) {
    const mini = size === "mini";
    document.querySelector(".split").dataset.mapSize = mini ? "mini" : "full";
    const btn = $("mapSizeBtn");
    btn.setAttribute("aria-pressed", String(mini));
    btn.setAttribute("aria-label", mini ? "Expand map" : "Shrink map to corner");
    btn.title = mini ? "Expand map" : "Shrink map";
    // Leaflet caches its size; Apple and Google maps track container size on their own.
    if (map) requestAnimationFrame(() => map.invalidateSize());
}

$("mapSizeBtn").addEventListener("click", () => {
    const next = document.querySelector(".split").dataset.mapSize === "mini" ? "full" : "mini";
    applyMapSize(next);
    savePrefs({ mapSize: next });
});

// ---------- Boot ----------

applyMapSize(loadPrefs().mapSize);
if (CONFIG.env) {
    const h1 = document.querySelector(".site-header h1");
    if (h1) h1.append(" ", el("span", "env-badge", CONFIG.env));
}
state.showSample = loadPrefs().showSampleUserCal ?? false;
$("optSample").checked = state.showSample;
const bootParams = new URLSearchParams(location.search);
const urlHoliday = (bootParams.get("holidays") || "").trim().toLowerCase();
const savedHolidays = loadPrefs().holidays;
state.holidays = HC.isHolidayMode(urlHoliday)
    ? urlHoliday
    : (HC.isHolidayMode(savedHolidays) ? savedHolidays : "");
$("optHolidays").value = state.holidays;
const urlBundleIds = (bootParams.get("bundle") || "")
    .split(",")
    .map((s) => s.trim())
    .filter((id, idx, arr) => PLACE_ID_RE.test(id) && arr.indexOf(id) === idx)
    .slice(0, MAX_BUNDLE);
const savedBundle = Array.isArray(loadPrefs().bundle)
    ? loadPrefs().bundle.filter((b) => b && PLACE_ID_RE.test(b.placeId || "")).slice(0, MAX_BUNDLE)
    : [];
state.preserveBundleUrl = urlBundleIds.length > 0;
state.bundle = urlBundleIds.length
    ? urlBundleIds.map((placeId) => ({
        placeId,
        name: savedBundle.find((b) => b.placeId === placeId)?.name || "Loading…",
    }))
    : savedBundle;
if (urlBundleIds.length) {
    // Hydrate bundled place labels quietly in parallel so shared ?bundle= links show real names.
    Promise.all(urlBundleIds.map((placeId) => fetchBackendPlace({ placeId }).catch(() => null)))
        .then((places) => {
            places.forEach((p, idx) => {
                if (p?.name && state.bundle[idx]?.placeId === urlBundleIds[idx]) {
                    state.bundle[idx].name = p.name;
                }
            });
            saveBundle();
            renderBundleBar();
        });
}
const urlPlaceId = bootParams.get("place") || urlBundleIds[0] || "";
const initialPlaceName = (bootParams.get("name") || "").trim().slice(0, 140);
const savedPlaceId = !urlPlaceId && initialPlaceName.length < 2 ? loadPrefs().placeId : "";
const initialPlaceId = urlPlaceId || savedPlaceId;
if (initialPlaceId && PLACE_ID_RE.test(initialPlaceId)) {
    // Load the saved or requested place immediately in parallel with the map instead of flashing the sample place.
    selectCandidate({ placeId: initialPlaceId, name: initialPlaceName || "place" }, { pan: Boolean(urlPlaceId) })
        .then((ok) => {
            if (ok || selectSeq > 1) return;
            if (!urlPlaceId) savePrefs({ placeId: "" });
            setPlace(SAMPLE_PLACE);
            if (urlPlaceId) {
                $("actionNote").textContent = "Couldn't load that shared place link. Showing sample place instead.";
            }
        });
} else if (initialPlaceName.length >= 2) {
    const bias = validCenter(loadPrefs().center);
    selectCandidate({ name: initialPlaceName, nearLat: bias.lat, nearLng: bias.lng }, { pan: true })
        .then((ok) => {
            if (ok || selectSeq > 1) return;
            setPlace(SAMPLE_PLACE);
            $("actionNote").textContent = `Couldn't find "${initialPlaceName}". Showing sample place instead.`;
        });
} else {
    setPlace(SAMPLE_PLACE);
}
initMap();

// Keep "Open now" and the red now-line live while the tab stays open.
function refreshLiveClock() {
    if (document.hidden) return;
    const now = placeNow(state.place.utcOffsetMinutes, new Date(), state.place.timeZone);
    const key = `${now.date.y}-${now.date.m}-${now.date.d}-${now.minutes}`;
    if (key !== lastRenderedClock) renderCalendar();
}
setInterval(refreshLiveClock, 60000);
document.addEventListener("visibilitychange", refreshLiveClock);

if ("serviceWorker" in navigator && location.protocol === "https:") {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
    }, { once: true });
}
