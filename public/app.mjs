import {
    WEEKDAY_SHORT, WEEKDAY_LONG, SAMPLE_TEMPLATES,
    allDayLabel, timeWindow, gutterLabels, layoutDay,
    placeNow, addDays, openStatus, rangeLabel, longTime, shortTime, guessTimeZone,
} from "./preview.mjs?v=18";

const HC = globalThis.HoursCal;
const { parseOsmOpeningHoursFull: parseOsmHours, formatOsmAddress, googleSearchUrl } = HC;
const DEFAULT_BACKEND_URL = ["9-5.app", "www.9-5.app", "hours-calendar-516220.web.app"].includes(location.hostname)
    ? location.origin
    : (location.hostname === "127.0.0.1" || location.hostname === "localhost" ? "" : "https://9-5.app");
const CONFIG = {
    backendUrl: DEFAULT_BACKEND_URL,
    center: { lat: 42.55035, lng: -70.87764 },
    ...(globalThis.HoursCalConfig || {}),
};
const GOOGLE_IMPORT_URL = "https://calendar.google.com/calendar/r/settings/export";
const STORAGE_KEY = "hours_prefs_v1";
const PLACE_CACHE_KEY = "hours_place_cache_v6";
const VISIBLE_DAYS = 7;
const MAX_OFFSET = 21; // 4 weeks total (current + 3 ahead)
const PLACE_ID_RE = HC.isValidFeedId;
// Sequential Overpass fallback (private.coffee first, overpass-api.de second) to respect fair-use limits.
const OVERPASS_ENDPOINTS = [
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
];
const POI_TAG_FILTER = '[~"^(shop|amenity|tourism|leisure|craft|office|healthcare)$"~"."]["amenity"!~"^(parking|parking_space|bench|waste_basket|bicycle_parking|shelter|toilets|post_box|fountain|recycling|drinking_water|vending_machine)$"]';

function readCfGeoCenter() {
    const raw = document.querySelector('meta[name="cf-geo"]')?.content || "";
    const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw.trim());
    if (!m) return null;
    const lat = Number(m[1]);
    const lng = Number(m[2]);
    return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
        ? { lat, lng }
        : null;
}
const CF_GEO_CENTER = readCfGeoCenter();

function detectPlatform() {
    const ua = navigator.userAgent || "";
    if (/Android/i.test(ua)) return { id: "android", isMobile: true };
    if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
        return { id: "apple", isMobile: true };
    }
    if (/Macintosh|Mac OS X/i.test(ua)) return { id: "apple", isMobile: false };
    return { id: "windows", isMobile: /Mobile/i.test(ua) };
}
const PLATFORM = detectPlatform();

const SAMPLE_PLACE = {
    placeId: "here:pds:place:840drtd5-ba5b17f56d874dcaa5df9bbce1cbe990",
    name: "Atomic Cafe",
    address: "265 Cabot St, Beverly, MA 01915",
    url: googleSearchUrl("Atomic Cafe", "265 Cabot St, Beverly, MA 01915"),
    phone: "+1 (978) 922-0042",
    website: "https://www.atomicafe.com/",
    instagram: "https://www.instagram.com/atomiccafebeverly/",
    facebook: "",
    websiteStatus: "ok",
    contactVer: 1,
    socialChecked: 4,
    lat: 42.55035,
    lng: -70.87764,
    timeZone: "America/New_York",
    utcOffsetMinutes: -300,
    days: HC.parseWeek("Sunday, 8 AM to 5 PM; Monday, 7 AM to 6 PM; Tuesday, 7 AM to 6 PM; " +
        "Wednesday, 7 AM to 6 PM; Thursday, 7 AM to 6 PM; Friday, 7 AM to 6 PM; Saturday, 8 AM to 6 PM").days,
};

const state = { place: SAMPLE_PLACE, dayOffset: 0, showSample: false, holidays: "", style: "blocks", bundle: [], bundleName: "", preserveBundleUrl: false };
const MAX_BUNDLE = 8;
const $ = (id) => document.getElementById(id);
let isPendingLookup = false;

// ---------- Two-state light/dark theme toggle (syncs <meta name="color-scheme">, Maps, and tabs) ----------

const colorSchemeMql = matchMedia("(prefers-color-scheme: dark)");

function getStoredTheme() {
    try {
        const v = localStorage.getItem("color-scheme");
        return v === "dark" || v === "light" ? v : null;
    } catch {
        return null;
    }
}

function getEffectiveTheme() {
    const metaVal = document.querySelector('meta[name="color-scheme"]')?.content;
    if (metaVal === "dark" || metaVal === "light") return metaVal;
    return colorSchemeMql.matches ? "dark" : "light";
}

function syncThemeArtifacts() {
    const dark = getEffectiveTheme() === "dark";
    const metaVal = document.querySelector('meta[name="color-scheme"]')?.content || "light dark";
    const btn = $("themeToggleBtn");
    if (btn) btn.title = dark ? "Switch to light mode" : "Switch to dark mode";
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
        if (metaVal === "light dark") {
            m.content = m.media.includes("dark") ? "#151412" : "#f5f0e6";
        } else {
            m.content = dark ? "#151412" : "#f5f0e6";
        }
    }
    if (amap && globalThis.mapkit?.Map?.ColorSchemes) {
        amap.colorScheme = dark ? mapkit.Map.ColorSchemes.Dark : mapkit.Map.ColorSchemes.Light;
        if (amarker && Number.isFinite(state.place?.lat) && Number.isFinite(state.place?.lng)) {
            focusPin(state.place.lat, state.place.lng, false);
        }
    }
    if (poiLayer && mapMode === "osm") {
        const pinColor = dark ? "#74c69d" : "#2d6a4f";
        poiLayer.eachLayer((layer) => {
            if (typeof layer.setStyle === "function") layer.setStyle({ fillColor: pinColor });
        });
    }
}

function applyThemeOverride(value) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = value === "dark" || value === "light" ? value : "light dark";
    syncThemeArtifacts();
}

$("themeToggleBtn")?.addEventListener("click", () => {
    const current = getEffectiveTheme();
    const target = current === "dark" ? "light" : "dark";
    const system = colorSchemeMql.matches ? "dark" : "light";
    if (target === system) {
        try { localStorage.removeItem("color-scheme"); } catch { /* ignore */ }
        applyThemeOverride("light dark");
    } else {
        try { localStorage.setItem("color-scheme", target); } catch { /* ignore */ }
        applyThemeOverride(target);
    }
});

// Follow OS theme changes without retroactively wiping an explicit user override.
colorSchemeMql.addEventListener("change", () => syncThemeArtifacts());
window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") applyThemeOverride(getStoredTheme() || "light dark");
});

function validCenter(c) {
    return c && Number.isFinite(c.lat) && Number.isFinite(c.lng) && Math.abs(c.lat) <= 90 && Math.abs(c.lng) <= 180
        ? { lat: c.lat, lng: c.lng }
        : CONFIG.center;
}

let prefsCache = null;

function loadPrefs() {
    if (prefsCache) return prefsCache;
    try {
        prefsCache = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    } catch {
        prefsCache = {};
    }
    return prefsCache;
}

function savePrefs(patch) {
    prefsCache = { ...loadPrefs(), ...patch };
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(prefsCache));
    } catch { /* private mode */ }
}

const placeMemCache = new Map();
let sessionPlaceStore = null;

function hydratePlaceCache(raw) {
    if (!raw || !Array.isArray(raw.days)) return null;
    return { ...raw, days: raw.days.map((r) => (r == null ? undefined : r)) };
}

function loadSessionPlaceStore() {
    if (sessionPlaceStore) return sessionPlaceStore;
    try {
        sessionPlaceStore = JSON.parse(sessionStorage.getItem(PLACE_CACHE_KEY) || "{}");
    } catch {
        sessionPlaceStore = {};
    }
    return sessionPlaceStore;
}

function getCachedPlace(key) {
    if (!key) return null;
    const mem = placeMemCache.get(key);
    if (mem) return mem;
    const hit = hydratePlaceCache(loadSessionPlaceStore()[key]);
    if (hit) placeMemCache.set(key, hit);
    return hit;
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
        const store = loadSessionPlaceStore();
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
    if (state.holidays === "none") {
        return { mode: "", ranges: [], source: "none" };
    }
    const inferred = HC.inferHolidayMode(place.timeZone, place.address);
    const keepOsmRanges = hasOsmPh && place.publicHoliday.length > 0 ? place.publicHoliday : [];
    if (HC.isHolidayMode(state.holidays)) {
        return { mode: state.holidays, ranges: keepOsmRanges, source: "user" };
    }
    if (hasOsmPh && inferred) {
        return { mode: inferred, ranges: place.publicHoliday, source: "osm" };
    }
    return { mode: "", ranges: [], source: "none" };
}

function nextHolidayLabel(mode, place = state.place) {
    if (!mode) return "";
    const now = placeNow(place.utcOffsetMinutes, new Date(), place.timeZone);
    const next = HC.upcomingHolidays({ y: now.date.y, m: now.date.m + 1, d: now.date.d }, 370, mode)[0];
    if (!next) return "";
    const dt = new Date(Date.UTC(next.y, next.m - 1, next.d));
    const dateStr = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(dt);
    return `Next: ${shortHolidayName(next.name)} (${dateStr})`;
}

function holidayPolicySummary(place = state.place) {
    const rule = activeHolidayRule(place);
    const nextStr = rule.mode ? nextHolidayLabel(rule.mode, place) : "";
    const suffix = nextStr ? ` · ${nextStr}` : "";
    if (rule.mode && rule.ranges.length > 0) return `Holiday hours (${HC.formatDay(rule.ranges)})${suffix}`;
    if (rule.mode === "major") return `US major holidays${suffix}`;
    if (rule.mode === "us") return `US federal holidays${suffix}`;
    if (rule.mode === "ca") return `Canada holidays${suffix}`;
    if (rule.mode === "uk") return `UK bank holidays${suffix}`;
    if (rule.mode === "eu") return `EU holidays${suffix}`;
    return "Regular hours";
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

let lastRenderedDateKey = "";
let lastRenderedMinute = -1;
let lastRenderedWin = null;
let nowLineEl = null;

function positionNowLine(line, minutes, win) {
    const startMin = win.startHour * 60;
    const endMin = win.endHour * 60;
    if (minutes >= startMin && minutes <= endMin) {
        line.hidden = false;
        line.style.top = `${(((minutes - startMin) / (endMin - startMin)) * 100).toFixed(1)}%`;
    } else {
        line.hidden = true;
    }
}

function renderHoursRows(container, days, { rowClass, todayWeekday = -1 }) {
    const frag = document.createDocumentFragment();
    for (const d of [1, 2, 3, 4, 5, 6, 0]) {
        const row = el("div", rowClass);
        if (d === todayWeekday) row.dataset.today = "";
        const ranges = days[d];
        const dd = el("dd", null, allDayLabel(ranges).replace("Hours not listed", "—"));
        if (Array.isArray(ranges) && ranges.length === 0) dd.dataset.closed = "";
        if (Array.isArray(ranges) && ranges.length && !(ranges.length === 1 && ranges[0].start === 0 && ranges[0].end === 1440)) {
            dd.textContent = ranges.map((r) => `${longTime(r.start)} – ${longTime(r.end)}`).join(", ");
        }
        row.append(el("dt", null, WEEKDAY_LONG[d]), dd);
        frag.append(row);
    }
    container.replaceChildren(frag);
}

function renderCalendar({ centerToday = false } = {}) {
    const { place } = state;
    const now = placeNow(place.utcOffsetMinutes, new Date(), place.timeZone);
    lastRenderedDateKey = `${now.date.y}-${now.date.m}-${now.date.d}`;
    lastRenderedMinute = now.minutes;
    const weekStart = state.dayOffset - now.weekday; // Sunday–Saturday like macOS Calendar week view
    const dates = Array.from({ length: VISIBLE_DAYS }, (_, i) => addDays(now.date, weekStart + i));
    const todayKey = addDays(now.date, 0).key;
    const holRule = activeHolidayRule(place);
    const win = timeWindow(place.days, holRule.ranges);
    lastRenderedWin = win;
    nowLineEl = null;

    const sheet = $("calSheet");
    const isAllDay = state.style === "allday";
    if (sheet) sheet.dataset.style = state.style;
    const calBody = $("calBody");
    if (calBody) calBody.hidden = isAllDay && !state.showSample;

    const setNavDisabled = (btn, disabled) => {
        if (disabled) btn.setAttribute("aria-disabled", "true");
        else btn.removeAttribute("aria-disabled");
    };
    setNavDisabled($("prevDaysBtn"), state.dayOffset <= 0);
    setNavDisabled($("todayBtn"), state.dayOffset === 0);
    setNavDisabled($("nextDaysBtn"), state.dayOffset >= MAX_OFFSET);

    const last = dates[dates.length - 1];
    const monthName = (d, style) => (style === "long" ? monthLongFmt : monthShortFmt).format(new Date(Date.UTC(d.y, d.m, d.d)));
    $("calMonthTitle").textContent = dates[0].m === last.m
        ? `${monthName(dates[0], "long")} ${last.y}`
        : (dates[0].y !== last.y
            ? `${monthName(dates[0], "short")} ${dates[0].y} – ${monthName(last, "short")} ${last.y}`
            : `${monthName(dates[0], "short")} – ${monthName(last, "short")} ${last.y}`);

    // Header + all-day strip
    const header = $("calHeaderRow");
    const allDay = $("calAllDayRow");
    const headerFrag = document.createDocumentFragment();
    const allDayFrag = document.createDocumentFragment();
    headerFrag.append(el("div", "cal-gutter-col"));
    allDayFrag.append(el("div", "allday-gutter", "all-day"));
    const inferredNoticeMode = HC.inferHolidayMode(place.timeZone, place.address);
    const noticeMode = inferredNoticeMode === "us" ? "major" : inferredNoticeMode;
    const dayHolidays = dates.map((d) => {
        const applied = holRule.mode ? HC.holidayOnDateKey(d.key, holRule.mode) : null;
        const notice = !applied && noticeMode ? HC.holidayOnDateKey(d.key, noticeMode) : null;
        return { applied, notice };
    });

    dates.forEach((d, i) => {
        const isToday = d.key === todayKey;
        const h = el("div", `cal-day-header${isToday ? " day-header-today" : ""}`);
        h.append(el("span", "day-name", WEEKDAY_SHORT[d.weekday]),
            el("span", `day-number${isToday ? " active-day" : ""}`, String(d.d)));
        headerFrag.append(h);

        const ranges = place.days[d.weekday];
        const hasOpen = Array.isArray(ranges) && ranges.length > 0;
        const { applied, notice } = dayHolidays[i];
        const clickable = Boolean(
            (applied && (holRule.ranges.length > 0 || hasOpen))
            || (isAllDay && hasOpen),
        );
        const cell = el(clickable ? "button" : "div", clickable ? "allday-cell allday-cell-btn" : "allday-cell");
        if (clickable) cell.type = "button";
        if (applied && holRule.ranges.length > 0) {
            cell.textContent = `${shortHolidayName(applied.name)} · ${allDayLabel(holRule.ranges, { compact: true })}`;
            cell.title = `${applied.name}: ${HC.formatDay(holRule.ranges)}`;
            cell.dataset.holiday = "modified";
            const r0 = holRule.ranges[0];
            cell.addEventListener("click", () => openInspector(d, { rangeStart: r0.start, rangeEnd: r0.end, holidayModified: applied }));
        } else if (applied && hasOpen) {
            cell.textContent = `Closed · ${shortHolidayName(applied.name)}`;
            cell.title = `Marked closed for ${applied.name}`;
            cell.dataset.holiday = "closed";
            cell.addEventListener("click", () => openInspector(d, { holidayClosed: applied }));
        } else {
            const label = allDayLabel(ranges, { compact: true });
            if (Array.isArray(ranges) && ranges.length === 0) cell.dataset.closed = "";
            if (hasOpen) cell.dataset.open = "true";
            if (notice && hasOpen) {
                cell.dataset.holiday = "notice";
                cell.title = `${place.name} · ${HC.formatDay(ranges)} (${notice.name})`;
                cell.append(`${label}*`, el("span", "visually-hidden", ` (${notice.name})`));
            } else {
                cell.textContent = label;
                if (hasOpen) cell.title = `${place.name} · ${HC.formatDay(ranges)}`;
            }
            if (clickable && hasOpen) {
                const r0 = ranges[0];
                cell.addEventListener("click", () => openInspector(d, { rangeStart: r0.start, rangeEnd: r0.end, holidayNotice: notice }));
            }
        }
        allDayFrag.append(cell);
    });
    header.replaceChildren(headerFrag);
    allDay.replaceChildren(allDayFrag);

    // Time gutter
    const labels = gutterLabels(win);
    const gutter = $("calGutter");
    gutter.dataset.count = String(labels.length);
    gutter.replaceChildren(...labels.map((t) => el("div", "time-slot-label", t)));

    // Day columns
    const grid = $("calDaysGrid");
    const gridFrag = document.createDocumentFragment();
    dates.forEach((d, idx) => {
        const col = el("div", "cal-day-col");
        col.setAttribute("role", "group");
        col.setAttribute("aria-label", inspectorDateFmt.format(new Date(Date.UTC(d.y, d.m, d.d))));
        const lines = el("div", "grid-lines");
        lines.setAttribute("aria-hidden", "true");
        labels.forEach((_, i) => {
            const line = el("div", "grid-line");
            line.style.top = `${((i / (labels.length - 1)) * 100).toFixed(2)}%`;
            lines.append(line);
        });
        const layer = el("div", "events-layer");
        col.append(lines, layer);
        gridFrag.append(col);

        if (d.key === todayKey) {
            nowLineEl = el("div", "now-line");
            positionNowLine(nowLineEl, now.minutes, win);
            layer.append(nowLineEl);
        }

        const { applied, notice } = dayHolidays[idx];
        const normalRanges = place.days[d.weekday];
        const normallyOpen = Array.isArray(normalRanges) && normalRanges.length > 0;
        const prevDate = addDays(d, -1);
        const prevApplied = holRule.mode ? HC.holidayOnDateKey(prevDate.key, holRule.mode) : null;
        const prevNotice = !prevApplied && noticeMode ? HC.holidayOnDateKey(prevDate.key, noticeMode) : null;
        const prevRanges = prevApplied ? holRule.ranges : (place.days[(d.weekday + 6) % 7] || []);
        const blocks = [];
        if (!isAllDay) {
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
                        blockNotice: prevNotice,
                    });
                }
            }
        }
        let holidayClosedBanner = false;
        if (!isAllDay) {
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
            ev.style.height = `${p.heightPct.toFixed(1)}%`;
            ev.style.left = "0";
            ev.style.width = p.collides ? "47%" : "100%";
            ev.title = `${p.title} · ${p.time}`;
            if (p.heightPct < 14) {
                ev.append(el("span", "event-title", p.title));
            } else {
                const shortPTime = shortTime(p.startHour * 60 + p.startMin);
                ev.append(el("span", "event-title", p.title), el("span", "event-time", shortPTime));
            }
            layer.append(ev);
        }

        if (holidayClosedBanner) {
            const btn = el("button", "cal-event cal-event-open");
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
                el("span", "event-open-text", place.name),
                el("span", "event-time", `Closed · ${shortHolidayName(applied.name)}`),
            );
            btn.addEventListener("click", () => openInspector(d, { holidayClosed: applied }));
            layer.append(btn);
        }

        for (const o of open) {
            const kind = o.blockKind || "open";
            const btn = el("button", "cal-event cal-event-open");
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
            const timeText = o.carry
                ? `↳ until ${shortTime(o.end)}`
                : (o.rangeStart === 0 && o.rangeEnd === 1440
                    ? "24h"
                    : `${shortTime(o.rangeStart)}–${shortTime(o.rangeEnd)}`);
            const summaryTitle = kind === "holiday"
                ? `${place.name} — Holiday Hours (${o.blockHoliday.name})`
                : `${place.name} (Open)`;
            const blockDate = o.carry ? prevDate : d;
            const dayText = inspectorDateFmt.format(new Date(Date.UTC(blockDate.y, blockDate.m, blockDate.d)));
            const fullRange = rangeLabel(o.rangeStart, o.rangeEnd);
            btn.title = `${summaryTitle} · ${fullRange}`;
            const srExtra = el("span", "visually-hidden", ` — ${dayText}, ${fullRange}, does not block meetings. Show details.`);
            if (o.heightPct < 14) {
                btn.append(el("span", "event-open-text", `${place.name} ${timeText}`), srExtra);
            } else {
                btn.append(
                    el("span", "event-open-text", place.name),
                    el("span", "event-time", kind === "holiday" ? `${timeText} · Holiday` : timeText),
                    srExtra,
                );
            }
            const blockNotice = o.carry ? o.blockNotice : notice;
            btn.addEventListener("click", () => openInspector(d, { ...o, holidayModified: o.blockHoliday, holidayNotice: blockNotice }));
            layer.append(btn);
        }
    });
    grid.replaceChildren(gridFrag);

    renderStatus(now);

    // On narrow mobile viewports where the 7-day strip scrolls horizontally, center today's column on place load/Today.
    if (centerToday && state.dayOffset === 0) {
        const scroller = document.querySelector(".cal-scroll");
        const todayHeader = header.querySelector(".day-header-today");
        const gutterEl = header.querySelector(".cal-gutter-col");
        if (scroller && todayHeader && scroller.scrollWidth > scroller.clientWidth) {
            const gutterW = gutterEl ? gutterEl.offsetWidth : 0;
            const visibleW = scroller.clientWidth - gutterW;
            const targetLeft = Math.max(0, todayHeader.offsetLeft - gutterW - (visibleW - todayHeader.offsetWidth) / 2);
            scroller.scrollLeft = targetLeft;
        }
    }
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
    // Apply holiday overrides across the upcoming 7 calendar days so nextOpen skips tomorrow's holiday too.
    const effectiveDays = [...place.days];
    if (holRule.mode) {
        for (let offset = 0; offset < 7; offset++) {
            const dInfo = addDays(now.date, offset);
            if (HC.holidayOnDateKey(dInfo.key, holRule.mode)) {
                effectiveDays[dInfo.weekday] = holRule.ranges;
            }
        }
    }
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
        const holActive = status.carry ? Boolean(yestHol && holRule.ranges.length > 0) : Boolean(todayHol && holRule.ranges.length > 0);
        const label = holActive ? "Open now (holiday hours)" : "Open now";
        const s = el("span", null, label);
        s.dataset.open = "true";
        sub.append(s, status.closes == null ? "" : ` · closes ${longTime(status.closes)}`);
    } else if (todayHol && normallyOpenToday && holRule.ranges.length === 0) {
        const s = el("span", null, `Holiday (${todayHol.name}) · check hours`);
        s.dataset.open = "false";
        sub.append(s);
    } else if (status.known) {
        const s = el("span", null, "Closed now");
        s.dataset.open = "false";
        let nextStr = "";
        if (status.nextOpen) {
            const { weekday, start, isToday } = status.nextOpen;
            nextStr = isToday ? ` · opens ${longTime(start)}` : ` · opens ${WEEKDAY_SHORT[weekday]} ${longTime(start)}`;
        }
        sub.append(s, nextStr);
    } else {
        sub.append("No opening hours listed");
    }
    if (place.address) sub.append(` · ${place.address}`);

    const googleAttr = $("googleAttr");
    if (googleAttr) googleAttr.hidden = !isGoogleSourced(place);

    // Show place-local time & zone when viewing a place in a different time zone than the user's browser.
    const tzPill = $("placeLocalTime");
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const placeZone = HC.isValidTimeZone(place.timeZone) ? place.timeZone : "";
    if (placeZone && placeZone !== browserZone) {
        try {
            const parts = new Intl.DateTimeFormat(undefined, {
                timeZone: placeZone,
                hour: "numeric",
                minute: "2-digit",
                timeZoneName: "short",
            }).format(new Date());
            tzPill.textContent = `Local time: ${parts} (${placeZone.replace(/_/g, " ")})`;
            tzPill.hidden = false;
        } catch {
            tzPill.hidden = true;
        }
    } else {
        tzPill.hidden = true;
    }

    // Weekly table (Monday first) + mobile compact summary with non-breaking time tokens.
    renderPlaceContacts(place);
    renderHoursRows($("weekHours"), place.days, { rowClass: "week-hours-row", todayWeekday: now.weekday });
    const compactEl = $("weekHoursCompact");
    if (compactEl) {
        const rawCompact = HC.formatCompactWeek(place.days) || "Hours not listed";
        compactEl.textContent = rawCompact.replace(/(\d)\s+(AM|PM)/g, "$1\u00A0$2");
    }
}

function normalizedPlaceContacts(place = state.place) {
    const phoneDisplay = HC.formatPhoneDisplay(place?.phone || "");
    const telHref = HC.sanitizeTelHref(phoneDisplay);
    const instagram = HC.normalizeInstagramUrl(place?.instagram || "");
    const facebook = HC.normalizeFacebookUrl(place?.facebook || "");
    const website = place?.websiteStatus === "dead" ? "" : HC.sanitizePublicWebUrl(place?.website || "");
    return { phoneDisplay, telHref, instagram, facebook, website };
}

function renderInspectorContacts(place = state.place) {
    const wrap = $("inspectorContacts");
    if (!wrap) return;
    const { phoneDisplay, telHref, instagram, facebook, website } = normalizedPlaceContacts(place);
    wrap.replaceChildren();
    const addLink = (href, label, external) => {
        const a = el("a", "contact-link", label);
        a.href = href;
        if (external) {
            a.target = "_blank";
            a.rel = "noopener";
        }
        wrap.append(a);
    };
    if (telHref) addLink(telHref, phoneDisplay, false);
    if (instagram) addLink(instagram, "Instagram", true);
    if (facebook) addLink(facebook, "Facebook", true);
    if (website) addLink(website, "Website", true);
    wrap.hidden = wrap.children.length === 0;
}

function renderPlaceContacts(place = state.place) {
    const bar = $("placeContacts");
    if (!bar) return;
    const { phoneDisplay, telHref, instagram, facebook, website } = normalizedPlaceContacts(place);

    const phoneLink = $("placePhoneLink");
    if (telHref) {
        phoneLink.href = telHref;
        $("placePhoneText").textContent = phoneDisplay;
        phoneLink.hidden = false;
    } else {
        phoneLink.href = "";
        phoneLink.hidden = true;
    }

    const igLink = $("placeIgLink");
    if (instagram) {
        igLink.href = instagram;
        igLink.hidden = false;
    } else {
        igLink.href = "";
        igLink.hidden = true;
    }

    const fbLink = $("placeFbLink");
    if (facebook) {
        fbLink.href = facebook;
        fbLink.hidden = false;
    } else {
        fbLink.href = "";
        fbLink.hidden = true;
    }

    const webLink = $("placeWebLink");
    if (website) {
        webLink.href = website;
        webLink.hidden = false;
    } else {
        webLink.href = "";
        webLink.hidden = true;
    }

    bar.hidden = !(telHref || instagram || facebook || website);
    if ($("eventInspector")?.open && state.place === place) {
        renderInspectorContacts(place);
    }
}

const inFlightSocialFetch = new Map();
let resolveAppleSearchReady = null;
const appleSearchReady = new Promise((r) => { resolveAppleSearchReady = r; });

function appleNameOverlap(a, b) {
    const toks = (s) => HC.clean(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((t) => t.length >= 2 && t !== "the");
    const ta = new Set(toks(a));
    const tb = toks(b);
    if (!ta.size || !tb.length) return false;
    let hits = 0;
    for (const t of tb) if (ta.has(t)) hits += 1;
    return (2 * hits) / (ta.size + tb.length) >= 0.6;
}

async function lookupAppleContactsClient(place) {
    if (!place?.name || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) return null;
    if (!asearch) {
        const ready = await Promise.race([
            appleSearchReady,
            new Promise((r) => setTimeout(() => r(false), 3500)),
        ]);
        if (!ready || !asearch || !globalThis.mapkit) return null;
    }
    if (state.place !== place) return null;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (v) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(v);
        };
        const timer = setTimeout(() => finish(null), 3500);
        try {
            const region = new mapkit.CoordinateRegion(
                new mapkit.Coordinate(place.lat, place.lng),
                new mapkit.CoordinateSpan(0.01, 0.01),
            );
            asearch.search(place.name, (err, data) => {
                if (err || !data?.places) { finish(null); return; }
                const match = data.places
                    .map((p) => {
                        const pLat = p.coordinate?.latitude;
                        const pLng = p.coordinate?.longitude;
                        const dist = Number.isFinite(pLat) && Number.isFinite(pLng)
                            ? distanceMeters(place.lat, place.lng, pLat, pLng)
                            : Infinity;
                        return { p, dist };
                    })
                    .filter(({ p, dist }) => dist <= 250 && appleNameOverlap(p.name, place.name))
                    .sort((a, b) => a.dist - b.dist)[0]?.p;
                if (!match) { finish(null); return; }
                const urls = HC.classifyContactUrls(Array.isArray(match.urls) ? match.urls : [match.url || ""]);
                finish({
                    phone: HC.formatPhoneDisplay(match.telephone || ""),
                    ...urls,
                });
            }, { region });
        } catch {
            finish(null);
        }
    });
}

function hydratePlaceSocial(place, { force = false } = {}) {
    if (!place || (Number(place.socialChecked) >= 4 && !force)) return;
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return;
    const c = normalizedPlaceContacts(place);
    if (!force && c.instagram && c.facebook && c.telHref) {
        place.socialChecked = 4;
        return;
    }
    const hintUrl = HC.sanitizePublicWebUrl(place.appleWebsite || "");
    const qs = new URLSearchParams();
    let reqKey = "";
    if (place.placeId && PLACE_ID_RE(place.placeId) && !isGoogleSourced(place)) {
        qs.set("placeId", place.placeId);
        if (hintUrl) qs.set("hintUrl", hintUrl);
        reqKey = `pid:${place.placeId}|${hintUrl}`;
    } else if (place.socialToken) {
        qs.set("st", place.socialToken);
        if (hintUrl) qs.set("hintUrl", hintUrl);
        reqKey = `st:${c.website || place.socialToken.slice(0, 32)}|${hintUrl}`;
    } else {
        return;
    }

    let req = inFlightSocialFetch.get(reqKey);
    if (!req) {
        req = (async () => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 7000);
            try {
                const res = await fetch(`${base}/hours/social?${qs}`, { signal: ctrl.signal });
                if (!res.ok) return null;
                return await res.json();
            } catch {
                return null;
            } finally {
                clearTimeout(timer);
            }
        })();
        inFlightSocialFetch.set(reqKey, req);
        req.finally(() => inFlightSocialFetch.delete(reqKey));
    }

    req.then((data) => {
        if (!data) return;
        const wStatus = data.websiteStatus || (data.websiteReachable === false ? "dead" : "ok");
        if (wStatus !== "transient") place.socialChecked = 4;
        place.websiteStatus = wStatus;
        let changed = false;
        const nextPhone = HC.formatPhoneDisplay(data.phone || "");
        const nextWeb = HC.sanitizePublicWebUrl(data.website || "");
        const nextIg = HC.normalizeInstagramUrl(data.instagram || "");
        const nextFb = HC.normalizeFacebookUrl(data.facebook || "");
        if (nextPhone && (!place.phone || wStatus === "ok")) {
            if (nextPhone !== place.phone && !place.applePhone) { place.phone = nextPhone; changed = true; }
        }
        if (wStatus === "dead" && place.website && !nextWeb) {
            place.website = "";
            changed = true;
        } else if (nextWeb && nextWeb !== place.website && (wStatus === "ok" || wStatus === "blocked" || !place.website)) {
            place.website = nextWeb;
            changed = true;
        }
        if (nextIg && !place.instagram) { place.instagram = nextIg; changed = true; }
        if (nextFb && !place.facebook) { place.facebook = nextFb; changed = true; }
        if (place.placeId && !isGoogleSourced(place)) {
            putCachedPlace([
                `pid:${place.placeId}`,
                Number.isFinite(place.lat) && Number.isFinite(place.lng)
                    ? placeQueryCacheKey({ name: place.name, lat: place.lat, lng: place.lng })
                    : "",
            ], place, true);
        }
        if (changed && state.place === place) {
            renderPlaceContacts(place);
        }
        // Only fall back to Apple MapKit JS search when provider website is missing or confirmed dead
        // (preserves Apple MapKit JS 25k/day quota at scale while still healing stale HERE domains).
        if ((!place.website || wStatus === "dead") && !place.appleFallbackTried && !hintUrl && state.place === place) {
            place.appleFallbackTried = 1;
            lookupAppleContactsClient(place).then((ap) => {
                if (!ap || state.place !== place) return;
                let apChanged = false;
                if (ap.phone && (!place.phone || wStatus === "dead" || HC.sourceForPlaceId(place.placeId) === "here")) {
                    place.applePhone = ap.phone;
                    if (place.phone !== ap.phone) { place.phone = ap.phone; apChanged = true; }
                }
                if (ap.instagram && !place.instagram) { place.instagram = ap.instagram; apChanged = true; }
                if (ap.facebook && !place.facebook) { place.facebook = ap.facebook; apChanged = true; }
                if (ap.website && ap.website !== place.website) {
                    place.appleWebsite = ap.website;
                    place.website = ap.website;
                    place.websiteStatus = "ok";
                    apChanged = true;
                    renderPlaceContacts(place);
                    if (!place.instagram || !place.facebook) {
                        hydratePlaceSocial(place, { force: true });
                    }
                } else if (apChanged) {
                    renderPlaceContacts(place);
                }
            });
        }
    });
}

let lastInspectorTrigger = null;

function openInspector(date, block) {
    const { place } = state;
    lastInspectorTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const displayDate = block.carry ? addDays(date, -1) : date;
    const dateText = inspectorDateFmt.format(new Date(Date.UTC(displayDate.y, displayDate.m, displayDate.d)));

    if (block.holidayClosed) {
        $("inspectorTitle").textContent = `${place.name} — Holiday (${block.holidayClosed.name})`;
        $("inspectorTime").textContent = `${dateText} · All day · Excluded for holiday (check hours)`;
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
    renderInspectorContacts(place);
    renderHoursRows($("inspectorDesc"), place.days, { rowClass: "inspector-hours-row" });
    $("inspectorHoliday").textContent = holidayPolicySummary(place);
    const inspector = $("eventInspector");
    if (typeof inspector.showModal === "function") {
        if (!inspector.open) inspector.showModal();
    } else {
        inspector.setAttribute("open", "");
    }
    $("inspectorClose").focus({ preventScroll: true });
}

function closeModalDialog(dialog, restoreTrigger = null) {
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.removeAttribute("open");
    if (restoreTrigger && restoreTrigger.isConnected) restoreTrigger.focus({ preventScroll: true });
}

function wireBackdropClose(dialog) {
    // Fallback for browsers without native `closedby="any"` support (e.g. Safari).
    // Require both pointerdown and click outside the dialog box so drag-selecting text never closes the modal.
    if ("closedBy" in HTMLDialogElement.prototype) return;
    let startedOnBackdrop = false;
    const isOutside = (e) => {
        if (e.target !== dialog) return false;
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dialog.addEventListener("pointerdown", (e) => { startedOnBackdrop = isOutside(e); });
    dialog.addEventListener("click", (e) => {
        if (startedOnBackdrop && isOutside(e)) closeModalDialog(dialog);
        startedOnBackdrop = false;
    });
}

$("eventInspector").addEventListener("close", () => {
    if (lastInspectorTrigger && lastInspectorTrigger.isConnected) {
        lastInspectorTrigger.focus({ preventScroll: true });
    }
    lastInspectorTrigger = null;
});
wireBackdropClose($("eventInspector"));
$("inspectorClose").addEventListener("click", () => closeModalDialog($("eventInspector")));

// ---------- Inline Manual / Edit Hours Modal ----------

let lastEditorTrigger = null;
const edTzList = $("edPlaceTzList");
if (edTzList && typeof Intl.supportedValuesOf === "function") {
    const frag = document.createDocumentFragment();
    for (const z of Intl.supportedValuesOf("timeZone")) {
        const opt = document.createElement("option");
        opt.value = z;
        frag.append(opt);
    }
    edTzList.append(frag);
}

function daysToEditableText(days) {
    if (!Array.isArray(days) || !days.some((d) => Array.isArray(d))) return "";
    return [1, 2, 3, 4, 5, 6, 0]
        .map((d) => `${HC.DAY_NAMES[d]}, ${HC.formatDay(days[d])}`)
        .join("\n");
}

function clearEditorInvalid() {
    for (const id of ["edPlaceName", "edPlaceHours", "edPlaceTz"]) {
        const inp = $(id);
        if (!inp) continue;
        inp.removeAttribute("aria-invalid");
        inp.removeAttribute("aria-describedby");
    }
}

function setEditorError(fieldId, msg) {
    clearEditorInvalid();
    const errEl = $("edError");
    errEl.textContent = msg;
    errEl.hidden = false;
    const inp = $(fieldId);
    if (inp) {
        inp.setAttribute("aria-invalid", "true");
        inp.setAttribute("aria-describedby", "edError");
        inp.focus();
    }
}

for (const id of ["edPlaceName", "edPlaceHours", "edPlaceTz"]) {
    $(id)?.addEventListener("input", () => {
        $(id).removeAttribute("aria-invalid");
        $(id).removeAttribute("aria-describedby");
    });
}

function openHoursEditor() {
    const { place } = state;
    lastEditorTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $("edPlaceName").value = place.name || "";
    $("edPlaceAddr").value = place.address || "";
    $("edPlaceHours").value = place.customHoursText || daysToEditableText(place.days) || "Monday, 9 AM to 5 PM\nTuesday, 9 AM to 5 PM\nWednesday, 9 AM to 5 PM\nThursday, 9 AM to 5 PM\nFriday, 9 AM to 5 PM\nSaturday, Closed\nSunday, Closed";
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    $("edPlaceTz").value = HC.isValidTimeZone(place.timeZone) ? place.timeZone : browserZone;
    clearEditorInvalid();
    $("edError").hidden = true;
    $("edError").textContent = "";
    const dlg = $("hoursEditor");
    if (typeof dlg.showModal === "function") {
        if (!dlg.open) dlg.showModal();
    } else {
        dlg.setAttribute("open", "");
    }
    $("edPlaceHours").focus();
}

wireBackdropClose($("hoursEditor"));
$("hoursEditor").addEventListener("close", () => {
    if (lastEditorTrigger && lastEditorTrigger.isConnected) lastEditorTrigger.focus({ preventScroll: true });
    lastEditorTrigger = null;
});
$("hoursEditorClose").addEventListener("click", () => closeModalDialog($("hoursEditor")));
$("hoursEditorCancel").addEventListener("click", () => closeModalDialog($("hoursEditor")));
$("editHoursBtn").addEventListener("click", openHoursEditor);

$("hoursEditorForm").addEventListener("submit", (e) => {
    e.preventDefault();
    clearEditorInvalid();
    const name = HC.clean($("edPlaceName").value).slice(0, 140);
    const address = HC.clean($("edPlaceAddr").value).slice(0, 200);
    const rawHours = $("edPlaceHours").value.trim();
    const tz = $("edPlaceTz").value.trim();
    if (!name) {
        setEditorError("edPlaceName", "Enter a place name.");
        return;
    }
    if (!HC.isValidTimeZone(tz)) {
        setEditorError("edPlaceTz", `Unknown time zone "${tz}".`);
        return;
    }
    const osmParsed = parseOsmHours(rawHours);
    const weekParsed = osmParsed ? null : HC.parseWeek(rawHours);
    const days = osmParsed?.days || (weekParsed?.found ? weekParsed.days : null);
    if (!days) {
        setEditorError("edPlaceHours", "Could not parse hours. Use lines like \"Monday, 9 AM to 5 PM\" or \"Mo-Fr 09:00-17:00\".");
        return;
    }
    if (!HC.hasOpenHours(days, osmParsed?.publicHoliday)) {
        setEditorError("edPlaceHours", "Enter at least one open day.");
        return;
    }
    // Warn if user typed multiline rows and some non-empty lines did not match any day.
    let partialNote = "";
    if (!osmParsed && weekParsed) {
        const nonEmptyLines = rawHours.split(/[\r\n;]+/).map((s) => s.trim()).filter(Boolean).length;
        if (nonEmptyLines > weekParsed.found) {
            partialNote = ` (${nonEmptyLines - weekParsed.found} unrecognized line${nonEmptyLines - weekParsed.found > 1 ? "s" : ""} skipped)`;
        }
    }
    const samePlace = HC.clean(state.place.name).toLowerCase() === name.toLowerCase()
        && HC.clean(state.place.address).toLowerCase() === address.toLowerCase();
    const compactFeedSpec = osmParsed
        ? rawHours.replace(/\s+/g, " ").trim().slice(0, 380)
        : [1, 2, 3, 4, 5, 6, 0].map((d) => `${HC.DAY_NAMES[d]}, ${HC.formatDay(days[d])}`).join("; ").slice(0, 380);
    setPlace({
        ...(samePlace ? state.place : {}),
        placeId: "",
        customHoursText: rawHours,
        customFeedSpec: compactFeedSpec,
        name,
        address,
        timeZone: tz,
        utcOffsetMinutes: null,
        businessStatus: "OPERATIONAL",
        url: googleSearchUrl(name, address),
        days,
        publicHoliday: Array.isArray(osmParsed?.publicHoliday)
            ? osmParsed.publicHoliday
            : (samePlace ? state.place.publicHoliday : undefined),
    });
    closeModalDialog($("hoursEditor"));
    setActionNote(`Updated hours${partialNote}.`);
});

// ---------- Calendar links & platform-aware flows ----------

function setActionNote(text, { actionLabel, onAction } = {}) {
    const note = $("actionNote");
    note.replaceChildren();
    if (text) note.append(text);
    if (actionLabel && onAction) {
        const btn = el("button", "action-note-btn", actionLabel);
        btn.type = "button";
        btn.addEventListener("click", onAction);
        note.append(btn);
    }
}

function isGoogleSourced(place = state.place) {
    return HC.sourceForPlaceId(place?.placeId) === "google";
}

function feedUrls() {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return null;
    const { place } = state;
    // Stateless custom hours feed when user manually entered/edited hours.
    if (place.customFeedSpec) {
        const qs = new URLSearchParams({
            name: place.name,
            h: place.customFeedSpec,
            tz: HC.isValidTimeZone(place.timeZone) ? place.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        if (place.address) qs.set("addr", place.address);
        if (state.holidays === "none" || HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
        if (state.style === "allday") qs.set("style", "allday");
        const https = `${base}/hours/custom.ics?${qs.toString()}`;
        return { https, webcal: https.replace(/^https:/, "webcal:") };
    }
    // Google-sourced places use one-time .ics download only (ToS §3.2.3(b) & free-tier sustainability).
    if (!PLACE_ID_RE(place.placeId || "") || isGoogleSourced(place)) return null;
    const qs = new URLSearchParams();
    if (place.placeId.startsWith("osm-") && !HC.isValidTimeZone(place.timeZone)) {
        qs.set("tz", Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
    if (state.holidays === "none" || HC.isHolidayMode(state.holidays)) {
        qs.set("holidays", state.holidays);
    }
    if (state.style === "allday") qs.set("style", "allday");
    const query = qs.toString();
    const https = `${base}/hours/${encodeURIComponent(place.placeId)}.ics${query ? `?${query}` : ""}`;
    return { https, webcal: https.replace(/^https:/, "webcal:") };
}

function outlookSubscribeUrl(httpsFeedUrl, calTitle) {
    return `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(httpsFeedUrl)}&name=${encodeURIComponent(calTitle)}`;
}

function buildIcsText() {
    const { place } = state;
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const timeZone = HC.isValidTimeZone(place.timeZone)
        ? place.timeZone
        : guessTimeZone(place.utcOffsetMinutes, browserZone, -new Date().getTimezoneOffset());
    const feed = feedUrls();
    const safeWebsite = place.websiteStatus === "dead" ? "" : place.website;
    return HC.buildIcs({
        name: place.name,
        address: place.address,
        url: place.url,
        phone: place.phone,
        website: safeWebsite,
        instagram: place.instagram,
        facebook: place.facebook,
        siteUrl: location.href,
        feedUrl: feed?.https || "",
        lat: place.lat,
        lng: place.lng,
        days: place.days,
        timeZone,
        key: place.placeId || place.osmKey || `${place.name}|${place.address}`,
        holidays: state.holidays,
        style: state.style,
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
    const outlook = $("outlookCalBtn");
    const dl = $("downloadIcsLink");

    // Show "Ignore public holidays" and "Auto (public holidays)" when place carries OSM PH rules.
    const hasOsmPh = Array.isArray(place.publicHoliday);
    const noneOpt = $("optHolidaysNone");
    const defOpt = $("optHolidaysDefault");
    if (defOpt) {
        defOpt.textContent = hasOsmPh ? "Auto (public holidays)" : "Regular hours";
    }
    if (noneOpt) {
        noneOpt.hidden = !hasOsmPh;
        if (noneOpt.hidden && state.holidays === "none") {
            state.holidays = "";
            $("optHolidays").value = "";
        }
    }

    for (const ctrl of [apple, google, outlook, dl]) {
        if (canAdd) ctrl.removeAttribute("aria-disabled");
        else ctrl.setAttribute("aria-disabled", "true");
    }

    if (!canAdd) {
        for (const ctrl of [apple, google, outlook, dl]) {
            ctrl.removeAttribute("href");
            ctrl.removeAttribute("download");
        }
        $("webCal").value = "";
    } else if (feed) {
        apple.href = feed.webcal;
        apple.removeAttribute("download");
        google.href = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(feed.webcal)}`;
        outlook.href = outlookSubscribeUrl(feed.https, `${place.name} — Hours`);
        $("webCal").value = feed.https;
        dl.href = feed.https;
        dl.download = filename;
    } else {
        apple.href = "#download-ics";
        apple.removeAttribute("download");
        google.href = GOOGLE_IMPORT_URL;
        outlook.href = "#download-ics";
        $("webCal").value = "";
        dl.href = "#download-ics";
        dl.download = filename;
    }
    $("showUrlAction").hidden = !feed;
    if (!feed) $("urlBoxContainer").hidden = true;
    $("editHoursBtn").textContent = canAdd ? "Edit hours" : "Enter hours";

    const mapsLink = $("mapsLink");
    mapsLink.href = HC.sanitizeHttpsUrl(place.url) || googleSearchUrl(place.name, place.address);
    mapsLink.textContent = "Google Maps";

    const bundleBtn = $("bundleAddBtn");
    if (bundleBtn) {
        const canBundle = Boolean(place.placeId && PLACE_ID_RE(place.placeId) && !isGoogleSourced(place));
        const inBundle = Boolean(canBundle && state.bundle.some((b) => b.placeId === place.placeId));
        bundleBtn.textContent = inBundle ? "Remove from bundle" : "Add to bundle";
        bundleBtn.setAttribute("aria-pressed", String(inBundle));
        bundleBtn.hidden = !canBundle && !inBundle;
    }
    renderBundleBar();
    setActionNote("");
}

// ---------- Multi-place bundle ----------

function bundleFeedUrls() {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    const ids = state.bundle.map((b) => b.placeId).filter((id) => PLACE_ID_RE(id || "") && HC.sourceForPlaceId(id) !== "google");
    if (!base || ids.length === 0) return null;
    const qs = new URLSearchParams({ ids: ids.join(",") });
    if (ids.some((id) => id.startsWith("osm-"))) {
        qs.set("tz", Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
    if (state.holidays === "none" || HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
    if (state.style === "allday") qs.set("style", "allday");
    const bName = HC.clean(state.bundleName).slice(0, 80);
    if (bName) qs.set("name", bName);
    const https = `${base}/hours/bundle.ics?${qs.toString()}`;
    return { https, webcal: https.replace(/^https:/, "webcal:"), ids, name: bName };
}

function saveBundle() {
    const safeBundle = state.bundle
        .filter((b) => b && PLACE_ID_RE(b.placeId || "") && HC.sourceForPlaceId(b.placeId) !== "google")
        .slice(0, MAX_BUNDLE)
        .map((b) => ({ placeId: b.placeId, name: b.name === "Loading…" ? "" : b.name }));
    savePrefs({ bundle: safeBundle, bundleName: HC.clean(state.bundleName).slice(0, 80) });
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
    const nameInput = $("bundleNameInput");
    if (nameInput && document.activeElement !== nameInput) {
        nameInput.value = state.bundleName || "";
    }
    const list = $("bundleList");
    list.replaceChildren();
    for (const item of state.bundle) {
        const isCurrent = item.placeId === state.place?.placeId;
        const li = el("li", "bundle-chip");
        if (isCurrent) li.dataset.active = "true";
        const label = item.name || item.placeId.slice(0, 18);
        const pick = el("button", "bundle-chip-name", label);
        pick.type = "button";
        pick.title = `View ${label}`;
        if (isCurrent) pick.setAttribute("aria-current", "true");
        pick.addEventListener("click", () => {
            selectCandidate({ placeId: item.placeId, name: item.name || "place" }, { pan: true });
        });
        const rm = el("button", "bundle-chip-remove", "×");
        rm.type = "button";
        rm.setAttribute("aria-label", `Remove ${label} from bundle`);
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
    const outlook = $("bundleOutlookBtn");
    if (urls) {
        apple.href = urls.webcal;
        google.href = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(urls.webcal)}`;
        outlook.href = outlookSubscribeUrl(urls.https, urls.name || `9–5 Saved Places (${urls.ids.length})`);
        for (const a of [apple, google, outlook]) a.removeAttribute("aria-disabled");
    } else {
        for (const a of [apple, google, outlook]) {
            a.removeAttribute("href");
            a.setAttribute("aria-disabled", "true");
        }
    }
}

$("bundleNameInput").addEventListener("input", (e) => {
    state.bundleName = e.target.value.slice(0, 80);
    saveBundle();
    renderBundleBar();
    if (state.preserveBundleUrl) syncUrl(state.place);
});

$("bundleAddBtn").addEventListener("click", () => {
    const { place } = state;
    if (!place.placeId || !PLACE_ID_RE(place.placeId) || isGoogleSourced(place)) {
        setActionNote("This place can only be downloaded as a single .ics file.");
        return;
    }
    const exists = state.bundle.some((b) => b.placeId === place.placeId);
    if (exists) {
        state.bundle = state.bundle.filter((b) => b.placeId !== place.placeId);
        saveBundle();
        syncLinks();
        setActionNote(`Removed ${place.name} from bundle.`);
        return;
    }
    if (!HC.hasOpenHours(place.days, place.publicHoliday)) {
        setActionNote("This place has no open hours to bundle.");
        return;
    }
    if (state.bundle.length >= MAX_BUNDLE) {
        setActionNote(`Bundles hold up to ${MAX_BUNDLE} places.`);
        return;
    }
    state.bundle.push({ placeId: place.placeId, name: place.name });
    saveBundle();
    syncLinks();
    setActionNote(`Added ${place.name} to bundle (${state.bundle.length}).`);
});

$("bundleCopyBtn").addEventListener("click", async () => {
    const urls = bundleFeedUrls();
    if (!urls) return;
    const ok = await copyTextToClipboard(urls.https);
    setActionNote(ok ? "Bundle feed URL copied." : urls.https);
});

$("bundleDownloadBtn").addEventListener("click", async () => {
    const urls = bundleFeedUrls();
    if (!urls) return;
    const slug = HC.slugify(state.bundleName || `9-5-bundle-${urls.ids.length}`);
    try {
        const res = await fetch(urls.https);
        if (res.ok) {
            downloadBlobIcs(await res.text(), `${slug}.ics`);
            setActionNote("Downloaded bundle .ics file.");
            return;
        }
    } catch { /* fall through */ }
    setActionNote("Could not download bundle right now.");
});

$("bundleAppleBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") e.preventDefault();
});

$("bundleGoogleBtn").addEventListener("click", async (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
    }
    const urls = bundleFeedUrls();
    if (PLATFORM.isMobile && urls) {
        e.preventDefault();
        const slug = HC.slugify(state.bundleName || `9-5-bundle-${urls.ids.length}`);
        try {
            const res = await fetch(urls.https);
            if (res.ok) {
                downloadBlobIcs(await res.text(), `${slug}.ics`);
                setActionNote("Downloaded bundle .ics.", {
                    actionLabel: "Copy URL",
                    onAction: async () => {
                        const ok = await copyTextToClipboard(urls.https);
                        setActionNote(ok ? "Bundle URL copied." : urls.https);
                    },
                });
                return;
            }
        } catch { /* fall through */ }
        const ok = await copyTextToClipboard(urls.https);
        setActionNote(ok ? "Bundle URL copied." : urls.https);
    }
});

$("bundleOutlookBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") e.preventDefault();
});

$("bundleShareBtn").addEventListener("click", async () => {
    const ids = state.bundle.map((b) => b.placeId).filter(Boolean);
    if (!ids.length) return;
    const qs = new URLSearchParams({ bundle: ids.join(",") });
    const bName = HC.clean(state.bundleName).slice(0, 80);
    if (bName) qs.set("name", bName);
    if (HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
    if (state.style === "allday") qs.set("style", "allday");
    const url = `${location.origin}${location.pathname}?${qs.toString()}`;
    try {
        if (navigator.share && matchMedia("(pointer: coarse)").matches) {
            await navigator.share({ title: bName ? `${bName} — 9–5` : "Opening Hours Bundle — 9–5", url });
            setActionNote("Shared bundle link.");
            return;
        }
        const ok = await copyTextToClipboard(url);
        setActionNote(ok ? "Bundle share link copied." : url);
    } catch (err) {
        if (err?.name !== "AbortError") setActionNote(url);
    }
});

$("bundleClearBtn").addEventListener("click", () => {
    state.bundle = [];
    state.bundleName = "";
    state.preserveBundleUrl = false;
    saveBundle();
    syncUrl(state.place);
    syncLinks();
    setActionNote("Bundle cleared.");
});

$("downloadIcsLink").addEventListener("click", (e) => {
    e.preventDefault();
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    downloadCurrentIcs();
    setActionNote("Downloaded .ics file.");
});

$("appleCalBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
    }
    if (!feedUrls()) {
        e.preventDefault();
        downloadCurrentIcs();
        setActionNote("Downloaded .ics file.");
    }
});

$("googleCalBtn").addEventListener("click", async (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
    }
    const feed = feedUrls();
    if (!feed) {
        downloadCurrentIcs();
        setActionNote("Downloaded .ics — import it in Google Calendar.");
        return;
    }
    if (PLATFORM.isMobile) {
        e.preventDefault();
        downloadCurrentIcs();
        setActionNote("Downloaded .ics for mobile import.", {
            actionLabel: "Copy feed URL",
            onAction: async () => {
                const ok = await copyTextToClipboard(feed.https);
                $("urlBoxContainer").hidden = false;
                setActionNote(ok ? "Feed URL copied." : feed.https);
            },
        });
    }
});

$("outlookCalBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
    }
    if (!feedUrls()) {
        e.preventDefault();
        downloadCurrentIcs();
        setActionNote("Downloaded .ics — import it in Outlook under Add calendar → Upload from file.");
    }
});

// ---------- Accessible Clipboard + VoiceOver repeat-announcement handling ----------

let lastCopyMsg = "";
const copyTimers = new WeakMap();

async function copyTextToClipboard(text) {
    if (!text) return false;
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const previousFocus = document.activeElement;
        const field = Object.assign(document.createElement("textarea"), { value: text });
        field.setAttribute("readonly", "");
        field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
        document.body.append(field);
        field.select();
        try {
            return document.execCommand("copy");
        } catch {
            return false;
        } finally {
            field.remove();
            previousFocus?.focus?.({ preventScroll: true });
        }
    }
}

function reportCopyButton(button, ok) {
    const tip = button.nextElementSibling;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    let message = ok ? "Copied" : "Copy failed";
    if (message === lastCopyMsg) message += "\u00A0"; // VoiceOver re-announces changed text
    lastCopyMsg = message;
    if (tip) tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    requestAnimationFrame(() => { if (tip) tip.textContent = message; });
    copyTimers.set(button, setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        if (tip) tip.textContent = "";
    }, 2000));
}

async function handleCopyCommand(button, target) {
    const text = target.matches("input, textarea") ? target.value : target.innerText.trim();
    if (!text) return;
    reportCopyButton(button, await copyTextToClipboard(text));
}

if ("CommandEvent" in window) {
    document.addEventListener("command", (event) => {
        if (event.command === "--copy") handleCopyCommand(event.source, event.target);
    }, true);
} else {
    document.addEventListener("click", (event) => {
        if (event.defaultPrevented) return;
        const button = event.target.closest('button[command="--copy"]');
        if (!button) return;
        const target = document.getElementById(button.getAttribute("commandfor"));
        if (target) handleCopyCommand(button, target);
    });
}

$("showUrlAction").addEventListener("click", async () => {
    const box = $("urlBoxContainer");
    box.hidden = false;
    const val = $("webCal").value;
    if (val) {
        const ok = await copyTextToClipboard(val);
        reportCopyButton($("copyBtn"), ok);
        setActionNote(ok ? "Feed URL copied." : "Select and copy the feed URL above.");
    }
    $("webCal").select();
});

function currentShareUrl() {
    const { place } = state;
    const qs = new URLSearchParams();
    if (place?.name) qs.set("name", place.name);
    if (place?.customFeedSpec) {
        qs.set("h", place.customFeedSpec);
        if (place.address) qs.set("addr", place.address);
        if (HC.isValidTimeZone(place.timeZone)) qs.set("tz", place.timeZone);
    } else if (place?.placeId && PLACE_ID_RE(place.placeId)) {
        qs.set("place", place.placeId);
    }
    if (state.holidays === "none" || HC.isHolidayMode(state.holidays)) qs.set("holidays", state.holidays);
    if (state.style === "allday") qs.set("style", "allday");
    const q = qs.toString();
    return `${location.origin}${location.pathname}${q ? `?${q}` : ""}`;
}
$("shareLinkBtn").addEventListener("click", async () => {
    const shareUrl = currentShareUrl();
    const title = `${state.place.name} — Opening Hours (9–5)`;
    try {
        if (navigator.share && matchMedia("(pointer: coarse)").matches) {
            await navigator.share({ title, url: shareUrl });
            setActionNote("Shared link.");
            return;
        }
        const ok = await copyTextToClipboard(shareUrl);
        setActionNote(ok ? "Share link copied." : shareUrl);
    } catch (err) {
        if (err?.name !== "AbortError") setActionNote(shareUrl);
    }
});

// ---------- Controls ----------

function step(delta) {
    const next = Math.max(0, Math.min(MAX_OFFSET, state.dayOffset + delta));
    if (next === state.dayOffset) return;
    state.dayOffset = next;
    renderCalendar({ centerToday: next === 0 });
}
$("prevDaysBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    step(-VISIBLE_DAYS);
});
$("nextDaysBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    step(VISIBLE_DAYS);
});
$("todayBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    state.dayOffset = 0;
    renderCalendar({ centerToday: true });
});
$("optStyle").addEventListener("change", (e) => {
    state.style = e.target.value === "allday" ? "allday" : "blocks";
    savePrefs({ calStyle: state.style });
    syncUrl(state.place);
    syncLinks();
    renderCalendar({ centerToday: false });
});
$("optSample").addEventListener("change", (e) => {
    state.showSample = e.target.checked;
    savePrefs({ showSampleUserCal: state.showSample });
    renderCalendar({ centerToday: false });
});
$("optHolidays").addEventListener("change", (e) => {
    const v = e.target.value;
    state.holidays = v === "none" || HC.isHolidayMode(v) ? v : "";
    savePrefs({ holidays: state.holidays });
    syncUrl(state.place);
    syncLinks();
    renderCalendar({ centerToday: false });
});
$("weekHoursToggle").addEventListener("click", () => {
    const wrap = $("weekHoursToggle").closest(".week-hours-wrap");
    const next = wrap.dataset.expanded !== "true";
    wrap.dataset.expanded = String(next);
    $("weekHoursToggle").setAttribute("aria-expanded", String(next));
});
// Scope week-navigation keyboard shortcuts strictly to the calendar sheet (never inside dialogs/inputs/map).
document.querySelector(".cal-sheet").addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
    if ($("eventInspector").open || $("hoursEditor").open) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); step(-VISIBLE_DAYS); }
    else if (e.key === "ArrowRight") { e.preventDefault(); step(VISIBLE_DAYS); }
    else if (e.key === "t" || e.key === "T") { e.preventDefault(); state.dayOffset = 0; renderCalendar({ centerToday: true }); }
});

function syncUrl(place) {
    if (!place || !place.name) return;
    try {
        const url = new URL(location.href);
        const next = new URLSearchParams();
        if (state.preserveBundleUrl && state.bundle.length && state.bundle.some((b) => b.placeId === place.placeId)) {
            next.set("bundle", state.bundle.map((b) => b.placeId).join(","));
            const bName = HC.clean(state.bundleName).slice(0, 80);
            if (bName) next.set("name", bName);
        } else {
            state.preserveBundleUrl = false;
            if (place === SAMPLE_PLACE && !HC.isHolidayMode(state.holidays) && state.holidays !== "none" && state.style !== "allday") {
                const mapParam = url.searchParams.get("map");
                if (mapParam) next.set("map", mapParam);
                url.search = next.toString();
                history.replaceState(null, "", url.pathname + url.search + url.hash);
                return;
            }
            next.set("name", place.name);
            if (place.customFeedSpec) {
                next.set("h", place.customFeedSpec);
                if (place.address) next.set("addr", place.address);
                if (HC.isValidTimeZone(place.timeZone)) next.set("tz", place.timeZone);
            } else if (place.placeId && PLACE_ID_RE(place.placeId)) {
                next.set("place", place.placeId);
            }
        }
        if (state.holidays === "none" || HC.isHolidayMode(state.holidays)) next.set("holidays", state.holidays);
        if (state.style === "allday") next.set("style", "allday");
        // Preserve any explicit map override (?map=osm).
        const mapParam = url.searchParams.get("map");
        if (mapParam) next.set("map", mapParam);
        url.search = next.toString();
        history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch { /* ignore history restrictions */ }
}

function setPlace(place) {
    isPendingLookup = false;
    delete $("calSheet")?.dataset.loading;
    if ($("eventInspector")?.open) closeModalDialog($("eventInspector"));
    state.place = place;
    state.dayOffset = 0;
    document.title = `${place.name} — 9–5${CONFIG.env ? ` (${CONFIG.env})` : ""}`;
    syncUrl(place);
    syncLinks();
    renderCalendar({ centerToday: true });
    hydratePlaceSocial(place);

    // If hours came directly from OSM without an ID and we have a feed backend, quietly resolve
    // the Place ID in the background so webcal:// subscriptions work too.
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (base && !place.placeId && !place.customFeedSpec && place.name && HC.hasOpenHours(place.days, place.publicHoliday)) {
        const q = new URLSearchParams({ q: [place.name, place.address].filter(Boolean).join(", ").slice(0, 200) });
        q.set("name", place.name.slice(0, 140));
        if (Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
            q.set("lat", place.lat.toFixed(6));
            q.set("lng", place.lng.toFixed(6));
        }
        fetch(`${base}/hours/resolve?${q}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
                if (d?.placeId && PLACE_ID_RE(d.placeId) && state.place === place) {
                    place.placeId = d.placeId;
                    savePrefs({ placeId: d.placeId });
                    syncUrl(place);
                    syncLinks();
                    hydratePlaceSocial(place);
                }
            })
            .catch(() => { /* keep .ics download fallback */ });
    }
}

// ---------- Map, POI pins, and click-anywhere place selection ----------

let mapMode = "osm"; // "apple" or "osm"
let amap = null;
let amarker = null;
let asearch = null;
let lastAppleSelectAt = 0;
let appleTapTimer = null;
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
    const bar = $("mapStatus");
    const txt = $("mapStatusText");
    if (!bar || !txt) return;
    const cleanText = String(text || "").trim();
    txt.textContent = cleanText;
    bar.hidden = !cleanText;
}

function getMapCenter() {
    if (mapMode === "apple" && amap) {
        const c = amap.center;
        return c ? { lat: c.latitude, lng: c.longitude } : null;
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
    if (map) {
        const b = map.getBounds();
        return `${b.getWest()},${b.getNorth()},${b.getEast()},${b.getSouth()}`;
    }
    return null;
}

function makeApplePinEl() {
    const svgNS = "http://www.w3.org/2000/svg";
    const dark = getEffectiveTheme() === "dark";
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
    path.setAttribute("fill", dark ? "#74c69d" : "#2d6a4f");
    path.setAttribute("stroke", dark ? "#0c1f17" : "#ffffff");
    path.setAttribute("stroke-width", "1.75");
    const dot = document.createElementNS(svgNS, "circle");
    dot.setAttribute("cx", "12");
    dot.setAttribute("cy", "11");
    dot.setAttribute("r", "3.5");
    dot.setAttribute("fill", dark ? "#0c1f17" : "#ffffff");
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
    const n = String(name || "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    const a = String(address || "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
    const snap = (v) => (Math.round(v * 2500) / 2500).toFixed(4);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return `q:${n}|${snap(lat)}|${snap(lng)}`;
    if (Number.isFinite(nearLat) && Number.isFinite(nearLng)) return `qn:${n}|${a}|${nearLat.toFixed(2)}|${nearLng.toFixed(2)}`;
    return n ? `q:${n}|${a}` : "";
}

const inFlightPlaceFetch = new Map();

async function fetchBackendPlace({ name = "", address = "", lat, lng, nearLat, nearLng, placeId = "" }) {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return { ok: false, model: null, errorKind: "unconfigured" };
    const qKey = placeQueryCacheKey({ name, address, lat, lng, nearLat, nearLng, placeId });
    const cached = getCachedPlace(qKey);
    if (cached) return { ok: true, model: cached, errorKind: "" };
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
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        let res;
        try {
            res = await fetch(`${base}/hours/place?${qs}`, { signal: ctrl.signal });
        } catch {
            return { ok: false, model: null, errorKind: navigator.onLine ? "busy" : "offline" };
        } finally {
            clearTimeout(timer);
        }
        if (res.status === 429) return { ok: false, model: null, errorKind: "rate_limited" };
        if (res.status === 503 || res.status >= 500) return { ok: false, model: null, errorKind: "busy" };
        if (!res.ok) return { ok: false, model: null, errorKind: "not_found" };
        const bypassed = res.headers.get("X-Hours-Cache") === "BYPASS" || res.headers.get("X-Hours-Source") === "google";
        const d = await res.json();
        if (!d || !Array.isArray(d.days)) return { ok: false, model: null, errorKind: "not_found" };
        const model = {
            placeId: d.placeId || "",
            name: d.name || name || "Place",
            address: d.address || address || "",
            businessStatus: d.businessStatus || "",
            url: d.url || googleSearchUrl(d.name || name, d.address || address),
            phone: HC.formatPhoneDisplay(d.phone || ""),
            website: HC.sanitizePublicWebUrl(d.website || ""),
            instagram: HC.normalizeInstagramUrl(d.instagram || ""),
            facebook: HC.normalizeFacebookUrl(d.facebook || ""),
            contactVer: d.contactVer || 0,
            socialChecked: d.socialChecked || 0,
            ...(d.websiteStatus ? { websiteStatus: d.websiteStatus } : {}),
            ...(d.socialToken ? { socialToken: d.socialToken } : {}),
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
        return { ok: true, model, errorKind: "" };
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

/** Show the clicked place right away and clear old hours so a previous place's schedule never flashes underneath. */
function showPending(name) {
    isPendingLookup = true;
    const sheet = $("calSheet");
    if (sheet) sheet.dataset.loading = "true";
    if ($("eventInspector")?.open) closeModalDialog($("eventInspector"));
    for (const id of ["appleCalBtn", "googleCalBtn", "outlookCalBtn", "downloadIcsLink"]) {
        $(id)?.setAttribute("aria-disabled", "true");
    }
    $("placeLabel").textContent = name && name !== "place" ? name : "Loading…";
    $("placeSubline").textContent = "Loading hours…";
    $("placeLocalTime").hidden = true;
    const contacts = $("placeContacts");
    if (contacts) contacts.hidden = true;
    $("weekHours").replaceChildren();
    const compact = $("weekHoursCompact");
    if (compact) compact.textContent = "Loading hours…";
    setMapStatus(name && name !== "place" ? `Loading ${name}…` : "Loading…");
}

function showLookupFailed(item, errorKind = "not_found") {
    isPendingLookup = false;
    delete $("calSheet")?.dataset.loading;
    const { place } = state;
    syncLinks();
    renderStatus(placeNow(place.utcOffsetMinutes, new Date(), place.timeZone));
    if (Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
        focusPin(place.lat, place.lng, false);
    }
    const label = item?.name && item.name !== "place" ? `"${item.name}"` : "that place";
    const msg = errorKind === "offline"
        ? `You appear offline — couldn't load ${label}.`
        : errorKind === "rate_limited"
            ? "Too many lookups right now — try again in a minute."
            : errorKind === "busy"
                ? `Lookup service is busy — couldn't load ${label}.`
                : `Couldn't load hours for ${label}.`;
    setActionNote(msg, errorKind === "offline" || errorKind === "busy" || errorKind === "rate_limited"
        ? { actionLabel: "Retry", onAction: () => selectCandidate(item, { pan: false }) }
        : { actionLabel: "Enter hours", onAction: openHoursEditor });
    setMapStatus(msg);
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
        const res = await fetchBackendPlace({ placeId: item.placeId, name: item.name, lat: item.lat, lng: item.lng });
        if (stale()) return false;
        if (!res.ok || !res.model) {
            showLookupFailed(item, res.errorKind);
            return false;
        }
        const p = res.model;
        if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) focusPin(p.lat, p.lng, pan);
        if (p.placeId) savePrefs({ placeId: p.placeId });
        setPlace(p);
        setMapStatus("");
        return true;
    }

    const parsed = parseOsmHours(item.openingHours);
    focusPin(item.lat, item.lng, pan);

    if (parsed) {
        const osmPlaceId = item.osmKey && /^(node|way|relation)\/\d+$/.test(item.osmKey)
            ? `osm-${item.osmKey.replace("/", "-")}`
            : "";
        const osmPlace = {
            placeId: osmPlaceId,
            osmKey: item.osmKey,
            name: item.name,
            address: item.address,
            url: googleSearchUrl(item.name, item.address),
            phone: item.phone || "",
            website: item.website || "",
            instagram: item.instagram || "",
            facebook: item.facebook || "",
            contactVer: 1,
            lat: item.lat,
            lng: item.lng,
            timeZone: "",
            utcOffsetMinutes: null,
            days: parsed.days,
            ...(Array.isArray(parsed.publicHoliday) ? { publicHoliday: parsed.publicHoliday } : {}),
        };
        setPlace(osmPlace);
        if (osmPlaceId) {
            savePrefs({ placeId: osmPlaceId });
            // Quietly hydrate real IANA time zone (and D1 cache) from backend for non-local OSM places.
            fetchBackendPlace({ placeId: osmPlaceId }).then((tzRes) => {
                if (!tzRes?.ok || !tzRes.model || state.place !== osmPlace) return;
                let updated = false;
                if (HC.isValidTimeZone(tzRes.model.timeZone) && osmPlace.timeZone !== tzRes.model.timeZone) {
                    osmPlace.timeZone = tzRes.model.timeZone;
                    updated = true;
                }
                if (tzRes.model.instagram && !osmPlace.instagram) { osmPlace.instagram = tzRes.model.instagram; updated = true; }
                if (tzRes.model.facebook && !osmPlace.facebook) { osmPlace.facebook = tzRes.model.facebook; updated = true; }
                if (updated) {
                    syncLinks();
                    renderCalendar({ centerToday: false });
                }
            }).catch(() => {});
        }
        setMapStatus("");
        return true;
    }

    // Try shared edge-cached backend waterfall (OSM -> HERE -> Google) first.
    const backendRes = await fetchBackendPlace({
        name: item.name,
        address: item.address,
        lat: item.lat,
        lng: item.lng,
        nearLat: item.nearLat,
        nearLng: item.nearLng,
    });
    if (stale()) return false;
    if (backendRes.ok && backendRes.model) {
        const isHere = HC.sourceForPlaceId(backendRes.model.placeId) === "here";
        const preferItem = Boolean(item.applePlace && isHere);
        const backendHit = {
            ...backendRes.model,
            ...(item.applePlace && item.website ? { appleWebsite: item.website } : {}),
            ...(item.applePlace && item.phone ? { applePhone: item.phone } : {}),
            phone: preferItem ? (item.phone || backendRes.model.phone || "") : (backendRes.model.phone || item.phone || ""),
            website: preferItem ? (item.website || backendRes.model.website || "") : (backendRes.model.website || item.website || ""),
            instagram: backendRes.model.instagram || item.instagram || "",
            facebook: backendRes.model.facebook || item.facebook || "",
        };
        if (Number.isFinite(backendHit.lat) && Number.isFinite(backendHit.lng)) {
            focusPin(backendHit.lat, backendHit.lng, pan && !Number.isFinite(item.lat));
        }
        if (backendHit.placeId) savePrefs({ placeId: backendHit.placeId });
        setPlace(backendHit);
        setMapStatus("");
        return true;
    }

    if (stale()) return false;
    setPlace({
        placeId: "",
        osmKey: item.osmKey,
        ...(item.appleId ? { appleId: item.appleId } : {}),
        name: item.name,
        address: item.address,
        url: googleSearchUrl(item.name, item.address),
        phone: item.phone || "",
        website: item.website || "",
        instagram: item.instagram || "",
        facebook: item.facebook || "",
        lat: item.lat,
        lng: item.lng,
        utcOffsetMinutes: null,
        days: new Array(7).fill(undefined),
    });
    if (backendRes.errorKind === "busy" || backendRes.errorKind === "rate_limited" || backendRes.errorKind === "offline") {
        const busyMsg = backendRes.errorKind === "offline"
            ? "Offline — couldn't check hours."
            : "Hours lookup is temporarily busy.";
        setActionNote(busyMsg, { actionLabel: "Retry", onAction: () => selectCandidate(item, { pan: false }) });
        setMapStatus(busyMsg);
    } else {
        setActionNote(`No opening hours listed for ${item.name}.`, { actionLabel: "Enter hours", onAction: openHoursEditor });
        setMapStatus(`No hours listed for ${item.name}`);
    }
    return true;
}

function elementToOsmItem(raw) {
    const tags = raw.tags || {};
    const lat = raw.lat ?? raw.center?.lat;
    const lng = raw.lon ?? raw.center?.lon;
    const type = raw.type || "node";
    const contacts = HC.extractContactsFromOsmTags(tags);
    return {
        osmKey: `${type}/${raw.id}`,
        name: tags.name,
        address: formatOsmAddress(tags),
        openingHours: tags.opening_hours || "",
        ...contacts,
        lat,
        lng,
    };
}

/** Sequential Overpass fallback (never dual-blasts public mirrors simultaneously). */
async function fetchOverpass(query, outerSignal, timeoutMs = 4500) {
    if (outerSignal?.aborted) throw outerSignal.reason || new DOMException("Aborted", "AbortError");
    const body = new URLSearchParams({ data: query });
    let lastErr = new Error("Overpass unavailable");
    for (const endpoint of OVERPASS_ENDPOINTS) {
        if (outerSignal?.aborted) throw outerSignal.reason || new DOMException("Aborted", "AbortError");
        const ctrl = new AbortController();
        const onOuterAbort = () => ctrl.abort();
        outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(endpoint, { method: "POST", body, signal: ctrl.signal });
            if (res.ok) return await res.json();
            lastErr = new Error(`Overpass HTTP ${res.status}`);
        } catch (err) {
            if (outerSignal?.aborted) throw outerSignal.reason || new DOMException("Aborted", "AbortError");
            lastErr = err;
        } finally {
            clearTimeout(timer);
            outerSignal?.removeEventListener("abort", onOuterAbort);
        }
    }
    throw lastErr;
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
    const reqId = ++clickLookupId;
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

    // 2. If view cache wasn't populated yet (or was truncated at 140), run a fast bounded lookup
    if (candidates.length === 0) {
        setMapStatus("Finding place…");
        const aroundQuery = `[out:json][timeout:3];nwr(around:${radius},${lat.toFixed(6)},${lng.toFixed(6)})["name"]${POI_TAG_FILTER};out tags center 8;`;
        const reverseUrl = `https://nominatim.openstreetmap.org/reverse?lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&zoom=18&format=jsonv2&extratags=1&addressdetails=1`;
        const revCtrl = new AbortController();
        const revTimer = setTimeout(() => revCtrl.abort(), 3000);
        const [overpassRes, reverseRes] = await Promise.allSettled([
            fetchOverpass(aroundQuery, null, 2000),
            fetch(reverseUrl, { headers: { Accept: "application/json" }, signal: revCtrl.signal })
                .then((r) => (r.ok ? r.json() : null))
                .finally(() => clearTimeout(revTimer)),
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
                const contacts = HC.extractContactsFromOsmTags(r.extratags);
                candidates.push({
                    osmKey: `${r.osm_type}/${r.osm_id}`,
                    name: r.name,
                    address: [street, city, addr.state, addr.postcode].filter(Boolean).join(", "),
                    openingHours: r.extratags?.opening_hours || "",
                    ...contacts,
                    lat: Number.isFinite(rLat) ? rLat : lat,
                    lng: Number.isFinite(rLng) ? rLng : lng,
                    dist: Number.isFinite(rLat) ? distanceMeters(lat, lng, rLat, rLng) : 0,
                });
            }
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

    // If several places share the same building within 28m, offer a quick chooser popup right on the pin.
    const choices = unique.filter((c) => c.dist <= 28);
    if (choices.length >= 2 && (choices[0].dist > 8 || state.place.businessStatus === "CLOSED_PERMANENTLY")) {
        showNearbyChooser(choices);
    }
}

async function loadNearbyPois() {
    if (!map) return;
    if (map.getZoom() < 15) {
        if (overpassAbort) overpassAbort.abort();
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
        const isDark = getEffectiveTheme() === "dark";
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
const searchPopup = $("searchPopup");
const searchResults = $("placeSearchResults");
const searchEmpty = $("searchEmpty");
const searchLive = $("searchLive");
const searchCache = new Map();
let searchAbort = null;
let searchTimer = null;
let activeSearchQuery = "";

let activeSearchIndex = -1;

function announceSearch(msg) {
    if (searchLive) searchLive.textContent = msg;
}

function isShortMapsUrl(raw) {
    const s = String(raw || "").trim();
    if (!/^https?:\/\//i.test(s)) return false;
    try {
        const u = new URL(s);
        const h = u.hostname.toLowerCase();
        if (h === "maps.app.goo.gl" || h === "maps.apple") return true;
        if (h === "goo.gl" && u.pathname.startsWith("/maps")) return true;
        if (h === "maps.apple.com" && u.searchParams.has("auid") && !u.searchParams.has("q") && !u.searchParams.has("ll")) return true;
    } catch { /* ignore */ }
    return false;
}

async function expandShortMapsUrl(rawUrl) {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return null;
    try {
        const res = await fetch(`${base}/hours/expand-link?url=${encodeURIComponent(rawUrl)}`, { signal: AbortSignal.timeout(4500) });
        if (!res.ok) return null;
        const data = await res.json();
        return typeof data?.url === "string" ? data.url : null;
    } catch {
        return null;
    }
}

/** Parse pasted Google Maps or Apple Maps URLs directly into a place lookup candidate. */
function parsePastedMapsUrl(raw) {
    const s = String(raw || "").trim();
    if (!/^https?:\/\//i.test(s)) return null;
    try {
        const u = new URL(s);
        const host = u.hostname.toLowerCase();
        // Apple Maps: https://maps.apple.com/?q=Atomic+Cafe&ll=42.55,-70.87&address=...
        if (host === "maps.apple.com" || host === "beta.maps.apple.com") {
            const name = HC.clean(u.searchParams.get("q") || u.searchParams.get("name") || "");
            const address = HC.clean(u.searchParams.get("address") || "");
            const llM = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(u.searchParams.get("ll") || u.searchParams.get("coordinate") || "");
            const lat = llM ? Number(llM[1]) : NaN;
            const lng = llM ? Number(llM[2]) : NaN;
            if (name || (Number.isFinite(lat) && Number.isFinite(lng))) {
                return { name: name || address || "Selected place", address, lat, lng };
            }
        }
        // Google Maps: /maps/place/<Name>/@<lat>,<lng>... or !3d<lat>!4d<lng>
        if (host.includes("google.") && u.pathname.includes("/maps")) {
            const placePath = /\/maps\/place\/([^/@]+)/.exec(u.pathname);
            let name = "";
            if (placePath) {
                try { name = HC.clean(decodeURIComponent(placePath[1].replace(/\+/g, " "))); } catch { name = ""; }
            }
            if (!name) name = HC.clean(u.searchParams.get("q") || u.searchParams.get("query") || "");
            const allPins = [...s.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)];
            const lastPin = allPins.length ? allPins[allPins.length - 1] : null;
            const viewAt = !lastPin ? /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(s) : null;
            const lat = lastPin ? Number(lastPin[1]) : NaN;
            const lng = lastPin ? Number(lastPin[2]) : NaN;
            const nearLat = viewAt ? Number(viewAt[1]) : NaN;
            const nearLng = viewAt ? Number(viewAt[2]) : NaN;
            if (name) return { name, address: "", lat, lng, nearLat, nearLng };
        }
    } catch { /* not a URL */ }
    return null;
}

function panMapToArea(lat, lng, label) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (mapMode === "apple" && amap && globalThis.mapkit) {
        amap.setRegionAnimated(new mapkit.CoordinateRegion(
            new mapkit.Coordinate(lat, lng),
            new mapkit.CoordinateSpan(0.04, 0.04),
        ), true);
    } else if (map) {
        map.setView([lat, lng], 14);
    }
    setMapStatus(`Moved map to ${label} — click any place to view hours`);
}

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
    if (searchPopup) searchPopup.hidden = true;
    searchResults.hidden = true;
    if (searchEmpty) {
        searchEmpty.hidden = true;
        searchEmpty.textContent = "";
    }
    activeSearchIndex = -1;
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.removeAttribute("aria-activedescendant");
}

function renderSearchLoading() {
    searchResults.replaceChildren();
    searchResults.hidden = true;
    if (searchEmpty) {
        searchEmpty.textContent = "Searching…";
        searchEmpty.hidden = false;
    }
    if (searchPopup) searchPopup.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
    activeSearchIndex = -1;
    searchInput.removeAttribute("aria-activedescendant");
}

function renderSearchOptions(items, query = "") {
    searchResults.replaceChildren();
    if (searchEmpty) {
        searchEmpty.hidden = true;
        searchEmpty.textContent = "";
    }
    activeSearchIndex = -1;
    searchInput.removeAttribute("aria-activedescendant");
    items.forEach((item, idx) => {
        const li = el("li", "search-option");
        li.id = `search-opt-${idx}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", "false");
        li.append(
            el("span", "search-option-name", item.isArea ? `Pan map to ${item.name}` : item.name),
            item.address ? el("span", "search-option-sub", item.address) : null,
        );
        // Keep input focused on pointer down; trigger selection on click so VoiceOver/touch work cleanly.
        li.addEventListener("mousedown", (e) => e.preventDefault());
        li.addEventListener("click", () => {
            searchInput.value = item.name;
            closeSearch();
            if (item.isArea) panMapToArea(item.lat, item.lng, item.name);
            else selectCandidate(item, { pan: true });
        });
        searchResults.append(li);
    });

    if (searchResults.children.length === 0) {
        if (query && query.length >= 2) {
            const direct = el("li", "search-option");
            direct.id = "search-opt-0";
            direct.setAttribute("role", "option");
            direct.setAttribute("aria-selected", "false");
            direct.append(
                el("span", "search-option-name", `Look up "${query}" directly`),
                el("span", "search-option-sub", "Add city or street for best match"),
            );
            direct.addEventListener("mousedown", (e) => e.preventDefault());
            direct.addEventListener("click", () => {
                closeSearch();
                const c = getMapCenter() || validCenter(loadPrefs().center || CF_GEO_CENTER);
                selectCandidate({ name: query, nearLat: c.lat, nearLng: c.lng }, { pan: true });
            });
            searchResults.append(direct);
            searchResults.hidden = false;
            announceSearch(`No map matches for ${query}. Press Enter to look up directly.`);
        } else {
            searchResults.hidden = true;
            if (searchEmpty) {
                searchEmpty.textContent = "No matching places";
                searchEmpty.hidden = false;
            }
            announceSearch("No matching places");
        }
    } else {
        searchResults.hidden = false;
        announceSearch(`${searchResults.children.length} matching places`);
    }
    if (searchPopup) searchPopup.hidden = false;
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
                        const urls = HC.classifyContactUrls(Array.isArray(p.urls) ? p.urls : [p.url || ""]);
                        return {
                            applePlace: true,
                            appleId: p.id || "",
                            name: p.name,
                            address: p.formattedAddress || "",
                            phone: HC.formatPhoneDisplay(p.telephone || ""),
                            ...urls,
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
            finish(data.places.slice(0, 6).map((p) => {
                const isArea = !p.pointOfInterestCategory && Boolean(p.locality || p.administrativeArea || p.postCode) && !p.thoroughfare;
                const urls = HC.classifyContactUrls(Array.isArray(p.urls) ? p.urls : [p.url || ""]);
                return {
                    applePlace: true,
                    appleId: p.id || "",
                    isArea,
                    name: p.name || "Place",
                    address: p.formattedAddress || "",
                    phone: HC.formatPhoneDisplay(p.telephone || ""),
                    ...urls,
                    lat: p.coordinate?.latitude,
                    lng: p.coordinate?.longitude,
                };
            }));
        }, { region: amap.region });
    });
}

async function runSearch(query, { allowNominatim = false } = {}) {
    let pasted = parsePastedMapsUrl(query);
    if (!pasted && isShortMapsUrl(query)) {
        renderSearchLoading();
        const expanded = await expandShortMapsUrl(query);
        if (expanded) pasted = parsePastedMapsUrl(expanded);
        if (!pasted) {
            closeSearch();
            setActionNote("Couldn't read that Maps share link. Try searching by name.");
            return;
        }
    }
    if (pasted) {
        closeSearch();
        searchInput.value = pasted.name;
        selectCandidate(pasted, { pan: true });
        return;
    }
    activeSearchQuery = query;
    const center = getMapCenter();
    const cacheKey = `${mapMode}|${allowNominatim ? "n" : "a"}|${query.toLowerCase()}|${center ? `${center.lat.toFixed(1)},${center.lng.toFixed(1)}` : ""}`;
    const cached = searchCache.get(cacheKey);
    if (cached) {
        renderSearchOptions(cached, query);
        return;
    }

    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const signal = searchAbort.signal;
    renderSearchLoading();

    if (mapMode === "apple" && asearch) {
        const aItems = await searchAppleCandidates(query, signal);
        if (signal.aborted) return;
        if (aItems.length || !allowNominatim) {
            if (searchCache.size >= 60) searchCache.delete(searchCache.keys().next().value);
            searchCache.set(cacheKey, aItems);
            renderSearchOptions(aItems, query);
            return;
        }
    }

    // Never hit public Nominatim on live keystrokes (OSMF autocomplete policy); only on explicit submit or OSM fallback.
    if (!allowNominatim && mapMode === "apple") {
        renderSearchOptions([], query);
        return;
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
                const isArea = ["place", "boundary", "postcode"].includes(r.category) || ["city", "town", "village", "postcode", "state", "country", "suburb"].includes(r.addresstype);
                const contacts = HC.extractContactsFromOsmTags(r.extratags);
                return {
                    osmKey: `${r.osm_type}/${r.osm_id}`,
                    isArea,
                    name: r.name || r.display_name.split(",")[0],
                    address,
                    openingHours: r.extratags?.opening_hours || "",
                    ...contacts,
                    lat: Number(r.lat),
                    lng: Number(r.lon),
                };
            });
        }
    } catch (err) {
        if (err.name === "AbortError") return;
    }
    if (signal.aborted) return;

    if (searchCache.size >= 60) searchCache.delete(searchCache.keys().next().value);
    searchCache.set(cacheKey, items);
    renderSearchOptions(items, query);
}

searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = searchInput.value.trim();
    if (parsePastedMapsUrl(q) || isShortMapsUrl(q)) {
        runSearch(q, { allowNominatim: false });
        return;
    }
    if (q !== activeSearchQuery) {
        // Abort any in-flight search and clear stale results so cleared queries never reopen the dropdown.
        if (searchAbort) searchAbort.abort();
        activeSearchQuery = "";
        closeSearch();
    }
    if (q.length < 3) return;
    // 450ms debounce & 3-char min protects Apple MapKit JS 25k/day service quota at 10k DAU.
    searchTimer = setTimeout(() => runSearch(q, { allowNominatim: false }), 450);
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
        e.preventDefault();
        const q = searchInput.value.trim();
        if (!q) return;
        const opts = [...searchResults.querySelectorAll('[role="option"]')];
        if (!searchResults.hidden && q === activeSearchQuery && opts.length) {
            const target = opts[activeSearchIndex >= 0 ? activeSearchIndex : 0];
            if (target) {
                target.click();
                return;
            }
        }
        clearTimeout(searchTimer);
        runSearch(q, { allowNominatim: true });
    }
});
document.addEventListener("pointerdown", (e) => {
    if (searchPopup && !searchPopup.hidden && !e.target.closest?.(".map-search-box")) closeSearch();
});
document.addEventListener("focusin", (e) => {
    if (searchPopup && !searchPopup.hidden && !e.target.closest?.(".map-search-box")) closeSearch();
});

// ---------- Map init (Apple MapKit JS primary, automatic OpenStreetMap fallback) ----------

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

async function initOsmMap() {
    mapMode = "osm";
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

async function fetchMapKitToken() {
    const base = HC.sanitizeHttpsUrl(CONFIG.backendUrl).replace(/\/+$/, "");
    if (!base) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
        const res = await fetch(`${base}/hours/mapkit-token`, { signal: ctrl.signal });
        if (!res.ok) return null;
        const data = await res.json();
        return data?.token || null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

let appleScriptPromise = null;

function loadAppleMapKitScript() {
    if (globalThis.mapkit?.Map) return Promise.resolve();
    if (appleScriptPromise) return appleScriptPromise;
    appleScriptPromise = new Promise((resolve, reject) => {
        let settled = false;
        const finish = (ok, err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (ok) resolve();
            else {
                appleScriptPromise = null;
                reject(err || new Error("MapKit JS load failed"));
            }
        };
        const timer = setTimeout(() => finish(false, new Error("MapKit JS timeout")), 7000);
        const s = document.createElement("script");
        s.src = "https://cdn.apple-mapkit.com/mk/5.x.x/mapkit.core.js";
        s.crossOrigin = "anonymous";
        s.dataset.libraries = "map,annotations,services";
        s.dataset.callback = "__initAppleMapKit";
        globalThis.__initAppleMapKit = () => finish(true);
        s.onerror = (err) => finish(false, err);
        document.head.append(s);
    });
    return appleScriptPromise;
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
            fetchMapKitToken().then((t) => done(t || ""));
        },
    });

    const prefs = loadPrefs();
    const startCenter = validCenter(prefs.center);
    const savedSpan = Number(prefs.appleSpan);
    const startSpan = Number.isFinite(savedSpan) && savedSpan >= 0.001 && savedSpan <= 20 ? savedSpan : 0.012;
    const isDark = getEffectiveTheme() === "dark";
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
    resolveAppleSearchReady?.(true);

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
        // Apple MapFeatureAnnotation.subtitle is usually a category ("Bakery", "24-Hour Pharmacy"), not a street address.
        const rawSub = (ann.subtitle || "").trim();
        const address = (/^\d+\s+\S/.test(rawSub) || /,\s*[A-Z]{2}\b/.test(rawSub)) ? rawSub : "";
        clickLookupId += 1; // cancel any earlier single-tap lookup
        const clickSeq = selectSeq + 1;
        const candidate = { applePlace: true, name, address, lat, lng };
        selectCandidate(candidate, { pan: false });
        if (typeof ann.fetchPlace === "function") {
            try {
                ann.fetchPlace((err, ap) => {
                    if (err || !ap || selectSeq !== clickSeq) return;
                    const urls = HC.classifyContactUrls(Array.isArray(ap.urls) ? ap.urls : [ap.url || ""]);
                    const applePhone = HC.formatPhoneDisplay(ap.telephone || "");
                    if (applePhone) candidate.phone = applePhone;
                    if (urls.website) candidate.website = urls.website;
                    if (urls.instagram) candidate.instagram = urls.instagram;
                    if (urls.facebook) candidate.facebook = urls.facebook;
                    if (!isPendingLookup && state.place) {
                        const cur = state.place;
                        const isHere = HC.sourceForPlaceId(cur.placeId) === "here";
                        let changed = false;
                        if (applePhone) {
                            cur.applePhone = applePhone;
                            if (!cur.phone || isHere) { cur.phone = applePhone; changed = true; }
                        }
                        if (urls.website) {
                            cur.appleWebsite = urls.website;
                            if (!cur.website || isHere) { cur.website = urls.website; changed = true; }
                        }
                        if (urls.instagram && !cur.instagram) { cur.instagram = urls.instagram; changed = true; }
                        if (urls.facebook && !cur.facebook) { cur.facebook = urls.facebook; changed = true; }
                        if (changed) renderPlaceContacts(cur);
                        if (urls.website && (!cur.instagram || !cur.facebook)) hydratePlaceSocial(cur, { force: true });
                    }
                });
            } catch { /* ignore */ }
        }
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
            if (Date.now() - lastAppleSelectAt < 180) return;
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

async function initMap(tokenPromise, scriptPromise) {
    const params = new URLSearchParams(location.search);
    const modeParam = params.get("map");

    if (modeParam !== "osm") {
        const [mkToken] = await Promise.all([
            tokenPromise || fetchMapKitToken(),
            scriptPromise || loadAppleMapKitScript().catch(() => null),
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
        resolveAppleSearchReady?.(false);
        await initOsmMap();
    }

    // If the initial place finished loading before the map was ready, place its pin now.
    if (!isPendingLookup && Number.isFinite(state.place?.lat) && Number.isFinite(state.place?.lng)) {
        const hasUrlTarget = Boolean(params.get("place") || params.get("bundle") || (params.get("name") || "").trim().length >= 2);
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
            } else if (map) {
                map.setView([lat, lng], 16);
            }
            setMapStatus("");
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
    const isNarrow = matchMedia("(max-width: 960px)").matches;
    btn.setAttribute("aria-pressed", String(mini));
    btn.setAttribute("aria-label", isNarrow ? (mini ? "Show map" : "Hide map") : (mini ? "Expand map" : "Shrink map to corner"));
    btn.title = isNarrow ? (mini ? "Show map" : "Hide map") : (mini ? "Expand map" : "Shrink map");
    // Leaflet caches its size; Apple Maps tracks container size on its own.
    if (map) requestAnimationFrame(() => map.invalidateSize());
}

$("mapSizeBtn").addEventListener("click", () => {
    const next = document.querySelector(".split").dataset.mapSize === "mini" ? "full" : "mini";
    applyMapSize(next);
    savePrefs({ mapSize: next });
});
matchMedia("(max-width: 960px)").addEventListener("change", () => applyMapSize(document.querySelector(".split").dataset.mapSize));

// ---------- Boot ----------

$("subscribeButtons").dataset.platform = PLATFORM.id;
$("bundleBar").dataset.platform = PLATFORM.id;
syncThemeArtifacts();
const bootParams = new URLSearchParams(location.search);
// Start MapKit token + script fetch before initial calendar render so both overlap in parallel.
const earlyMkToken = bootParams.get("map") !== "osm" ? fetchMapKitToken() : null;
const earlyMkScript = bootParams.get("map") !== "osm" ? loadAppleMapKitScript().catch(() => null) : null;

applyMapSize(loadPrefs().mapSize);
if (CONFIG.env) {
    const h1 = document.querySelector(".site-header h1");
    if (h1) h1.append(" ", el("span", "env-badge", CONFIG.env));
}
state.showSample = loadPrefs().showSampleUserCal ?? false;
$("optSample").checked = state.showSample;
const urlStyle = (bootParams.get("style") || "").trim().toLowerCase();
const savedStyle = loadPrefs().calStyle;
state.style = urlStyle === "allday" ? "allday" : (urlStyle === "blocks" ? "blocks" : (savedStyle === "allday" ? "allday" : "blocks"));
$("optStyle").value = state.style;
const urlHoliday = (bootParams.get("holidays") || "").trim().toLowerCase();
const savedHolidays = loadPrefs().holidays;
state.holidays = urlHoliday === "none" || HC.isHolidayMode(urlHoliday)
    ? urlHoliday
    : (savedHolidays === "none" || HC.isHolidayMode(savedHolidays) ? savedHolidays : "");
$("optHolidays").value = state.holidays;
const urlBundleIds = HC.parseBundleIds(bootParams.get("bundle"), MAX_BUNDLE).filter((id) => HC.sourceForPlaceId(id) !== "google");
const savedBundle = Array.isArray(loadPrefs().bundle)
    ? loadPrefs().bundle.filter((b) => b && PLACE_ID_RE(b.placeId || "") && HC.sourceForPlaceId(b.placeId) !== "google").slice(0, MAX_BUNDLE)
    : [];
state.preserveBundleUrl = urlBundleIds.length > 0;
state.bundleName = urlBundleIds.length
    ? HC.clean(bootParams.get("name") || "").slice(0, 80)
    : HC.clean(loadPrefs().bundleName || "").slice(0, 80);
state.bundle = urlBundleIds.length
    ? urlBundleIds.map((placeId) => ({
        placeId,
        name: savedBundle.find((b) => b.placeId === placeId)?.name || "Loading…",
    }))
    : savedBundle;
if (urlBundleIds.length) {
    // Hydrate shared bundle labels without overwriting the user's saved localStorage bundle.
    Promise.all(urlBundleIds.map((placeId) => fetchBackendPlace({ placeId }).catch(() => ({ ok: false, model: null }))))
        .then((results) => {
            results.forEach((res, idx) => {
                const targetId = urlBundleIds[idx];
                const entry = state.bundle.find((b) => b.placeId === targetId);
                if (!entry) return;
                if (res?.ok && res.model?.name) entry.name = res.model.name;
                else if (entry.name === "Loading…") entry.name = "";
            });
            renderBundleBar();
        });
}
const urlCustomHours = (bootParams.get("h") || "").trim().slice(0, 450);
const urlPlaceId = bootParams.get("place") || urlBundleIds[0] || "";
const initialPlaceName = urlBundleIds.length ? "" : (bootParams.get("name") || "").trim().slice(0, 140);
const savedPlaceId = !urlPlaceId && !urlCustomHours && initialPlaceName.length < 2 ? loadPrefs().placeId : "";
const initialPlaceId = urlPlaceId || savedPlaceId;

let hydratedCustom = false;
if (urlCustomHours && initialPlaceName) {
    const osmP = parseOsmHours(urlCustomHours);
    const weekP = osmP ? null : HC.parseWeek(urlCustomHours);
    const days = osmP?.days || (weekP?.found ? weekP.days : null);
    if (days && HC.hasOpenHours(days, osmP?.publicHoliday)) {
        const urlAddr = HC.clean(bootParams.get("addr") || "").slice(0, 200);
        const urlTz = HC.clean(bootParams.get("tz") || "").slice(0, 64);
        const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        setPlace({
            placeId: "",
            customHoursText: urlCustomHours,
            customFeedSpec: urlCustomHours,
            name: initialPlaceName,
            address: urlAddr,
            url: googleSearchUrl(initialPlaceName, urlAddr),
            timeZone: HC.isValidTimeZone(urlTz) ? urlTz : browserTz,
            utcOffsetMinutes: null,
            businessStatus: "OPERATIONAL",
            days,
            ...(Array.isArray(osmP?.publicHoliday) ? { publicHoliday: osmP.publicHoliday } : {}),
        });
        hydratedCustom = true;
    }
}

if (hydratedCustom) {
    // Already rendered custom hours share link.
} else if (initialPlaceId && PLACE_ID_RE(initialPlaceId)) {
    // Load the saved or requested place immediately in parallel with the map instead of flashing the sample place.
    selectCandidate({ placeId: initialPlaceId, name: initialPlaceName || "place" }, { pan: Boolean(urlPlaceId) })
        .then((ok) => {
            if (ok || selectSeq > 1) return;
            if (!urlPlaceId) savePrefs({ placeId: "" });
            setPlace(SAMPLE_PLACE);
            if (urlPlaceId) {
                setActionNote("Couldn't load that shared place link. Showing sample place instead.");
            }
        });
} else if (initialPlaceName.length >= 2) {
    const bias = validCenter(loadPrefs().center || CF_GEO_CENTER);
    selectCandidate({ name: initialPlaceName, nearLat: bias.lat, nearLng: bias.lng }, { pan: true })
        .then((ok) => {
            if (ok || selectSeq > 1) return;
            setPlace(SAMPLE_PLACE);
            setActionNote(`Couldn't find "${initialPlaceName}". Showing sample place instead.`);
        });
} else {
    setPlace(SAMPLE_PLACE);
}
initMap(earlyMkToken, earlyMkScript);

// Keep "Open now" and the red now-line live without rebuilding the 7-day grid every minute.
function refreshLiveClock() {
    if (document.hidden || isPendingLookup) return;
    const now = placeNow(state.place.utcOffsetMinutes, new Date(), state.place.timeZone);
    const dateKey = `${now.date.y}-${now.date.m}-${now.date.d}`;
    if (dateKey !== lastRenderedDateKey) {
        renderCalendar();
        return;
    }
    if (now.minutes === lastRenderedMinute) return;
    lastRenderedMinute = now.minutes;
    if (nowLineEl && lastRenderedWin) positionNowLine(nowLineEl, now.minutes, lastRenderedWin);
    renderStatus(now);
}
setInterval(refreshLiveClock, 60000);
document.addEventListener("visibilitychange", refreshLiveClock);

if ("serviceWorker" in navigator && location.protocol === "https:") {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
    }, { once: true });
}
