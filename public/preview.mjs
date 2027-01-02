// Pure layout helpers for the calendar preview. No DOM access, so Node tests can import this.
// `days` uses the hourscal.js model: Array(7), index 0 = Sunday, entries undefined | [] | [{start, end}].

export const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Same sample schedule as sunblock.app.
export const SAMPLE_TEMPLATES = [
    [
        { title: "Lunch", time: "12:00 PM", startHour: 12, startMin: 0, durationHours: 1, type: "lunch" },
        { title: "Meeting", time: "2:30 PM", startHour: 14, startMin: 30, durationHours: 1, type: "meeting" },
    ],
    [
        { title: "Lunch", time: "12:30 PM", startHour: 12, startMin: 30, durationHours: 1, type: "lunch" },
        { title: "Dinner", time: "6:30 PM", startHour: 18, startMin: 30, durationHours: 1.5, type: "dinner" },
    ],
    [
        { title: "Meeting", time: "10:00 AM", startHour: 10, startMin: 0, durationHours: 1, type: "meeting" },
        { title: "Dinner", time: "7:00 PM", startHour: 19, startMin: 0, durationHours: 1.5, type: "dinner" },
    ],
];

/** "9:30 AM", "6 PM". */
export function longTime(min) {
    const m = ((min % 1440) + 1440) % 1440;
    const h24 = Math.floor(m / 60);
    const mi = m % 60;
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${h12}${mi ? `:${String(mi).padStart(2, "0")}` : ""} ${h24 < 12 ? "AM" : "PM"}`;
}

/** "9:30a", "6p" — compact form used in the all-day strip, like sunblock's sunrise/sunset. */
export function shortTime(min) {
    return longTime(min).replace(" AM", "a").replace(" PM", "p");
}

export function rangeLabel(start, end) {
    if (start === 0 && end === 1440) return "Open 24 hours";
    return `${longTime(start)} – ${longTime(end)}`;
}

export function allDayLabel(ranges, { compact = false } = {}) {
    if (ranges === undefined || ranges === null) return compact ? "—" : "Hours not listed";
    if (ranges.length === 0) return "Closed";
    if (ranges.length === 1 && ranges[0].start === 0 && ranges[0].end === 1440) return compact ? "24h" : "Open 24 hours";
    return ranges.map((r) => `${shortTime(r.start)}–${shortTime(r.end)}`).join(", ");
}

/** Blocks to draw on a weekday, including the after-midnight part of the previous day's hours. */
export function blocksForWeekday(days, weekday) {
    const out = [];
    for (const r of days[weekday] || []) {
        out.push({ start: r.start, end: Math.min(r.end, 1440), rangeStart: r.start, rangeEnd: r.end, carry: false });
    }
    const prev = (weekday + 6) % 7;
    for (const r of days[prev] || []) {
        if (r.end > 1440) {
            out.push({ start: 0, end: Math.min(r.end - 1440, 1440), rangeStart: r.start, rangeEnd: r.end, carry: true });
        }
    }
    return out.sort((a, b) => a.start - b.start);
}

/**
 * Visible hour window. Starts from sunblock's 8 AM–8 PM and widens to fit the
 * hours, in 2-hour steps, so the gutter divides into evenly spaced labels.
 */
export function timeWindow(days, extraRanges = []) {
    let lo = 8 * 60;
    let hi = 20 * 60;
    for (let d = 0; d < 7; d++) {
        for (const b of blocksForWeekday(days, d)) {
            lo = Math.min(lo, b.start);
            hi = Math.max(hi, b.end);
        }
    }
    for (const r of extraRanges || []) {
        lo = Math.min(lo, r.start);
        hi = Math.max(hi, Math.min(r.end, 1440));
        if (r.end > 1440) lo = 0;
    }
    let startHour = Math.floor(lo / 120) * 2;
    let endHour = Math.min(24, Math.ceil(hi / 120) * 2);
    for (;;) {
        const span = endHour - startHour;
        const step = [2, 3, 4, 6].find((s) => span % s === 0 && span / s <= 8);
        if (step) return { startHour, endHour, step };
        if (endHour < 24) endHour += 2;
        else startHour -= 2;
    }
}

export function gutterLabels(win) {
    const labels = [];
    for (let h = win.startHour; h <= win.endHour; h += win.step) {
        labels.push(h === 24 ? "12 AM" : longTime(h * 60).replace(":00", ""));
    }
    return labels;
}

function overlaps(aTop, aBottom, bTop, bBottom) {
    return aTop < bBottom && bTop < aBottom;
}

/**
 * Position open-hours blocks and sample events for one day column, in percent
 * of the column height. Overlapping items split the column like Apple Calendar.
 */
export function layoutDay({ blocks, samples, win }) {
    const spanMin = (win.endHour - win.startHour) * 60;
    const pct = (min) => Math.max(0, Math.min(100, ((min - win.startHour * 60) / spanMin) * 100));

    const open = blocks.map((b) => {
        const rawTop = pct(b.start);
        const topPct = Math.min(96, rawTop);
        const bottomPct = Math.min(100, Math.max(topPct + 4, pct(b.end)));
        return { ...b, topPct, heightPct: bottomPct - topPct, bottomPct };
    });
    const personal = samples.map((s) => {
        const startMin = s.startHour * 60 + s.startMin;
        const topPct = Math.min(93, pct(startMin));
        const heightPct = Math.max(7, ((s.durationHours * 60) / spanMin) * 100);
        return { ...s, topPct, heightPct, bottomPct: topPct + heightPct };
    });
    for (const p of personal) {
        p.collides = open.some((o) => overlaps(p.topPct, p.bottomPct, o.topPct, o.bottomPct));
    }
    for (const o of open) {
        o.collides = personal.some((p) => overlaps(p.topPct, p.bottomPct, o.topPct, o.bottomPct));
    }
    return { open, personal };
}

const placeNowFmtCache = new Map();

/**
 * Current date and time at the place. Prefers the place's IANA timeZone (DST-aware),
 * then its UTC offset when known, otherwise the browser's local time.
 */
export function placeNow(utcOffsetMinutes, now = new Date(), timeZone = "") {
    let y; let m; let d; let minutes;
    if (timeZone && typeof timeZone === "string") {
        try {
            let fmt = placeNowFmtCache.get(timeZone);
            if (!fmt) {
                if (placeNowFmtCache.size >= 64) placeNowFmtCache.delete(placeNowFmtCache.keys().next().value);
                fmt = new Intl.DateTimeFormat("en-US", {
                    timeZone,
                    year: "numeric",
                    month: "numeric",
                    day: "numeric",
                    hour: "numeric",
                    minute: "numeric",
                    hourCycle: "h23",
                });
                placeNowFmtCache.set(timeZone, fmt);
            }
            const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
            y = Number(parts.year);
            m = Number(parts.month) - 1;
            d = Number(parts.day);
            minutes = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
            return { date: { y, m, d }, minutes, weekday: new Date(Date.UTC(y, m, d)).getUTCDay() };
        } catch { /* fall back below */ }
    }
    if (Number.isFinite(utcOffsetMinutes)) {
        const shifted = new Date(now.getTime() + utcOffsetMinutes * 60000);
        y = shifted.getUTCFullYear(); m = shifted.getUTCMonth(); d = shifted.getUTCDate();
        minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
    } else {
        y = now.getFullYear(); m = now.getMonth(); d = now.getDate();
        minutes = now.getHours() * 60 + now.getMinutes();
    }
    return { date: { y, m, d }, minutes, weekday: new Date(Date.UTC(y, m, d)).getUTCDay() };
}

/** Calendar date `offset` days after `date`, as {y, m (0-based), d, weekday, key}. */
export function addDays(date, offset) {
    const t = new Date(Date.UTC(date.y, date.m, date.d + offset));
    const y = t.getUTCFullYear();
    const m = t.getUTCMonth();
    const d = t.getUTCDate();
    return { y, m, d, weekday: t.getUTCDay(), key: `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
}

/** Open/closed status at a place-local weekday + minute, including carry-over and next opening time. */
export function openStatus(days, weekday, minutes) {
    for (const b of blocksForWeekday(days, weekday)) {
        if (minutes >= b.start && minutes < b.end) {
            const allDay = b.rangeStart === 0 && b.rangeEnd === 1440;
            return { open: true, closes: allDay ? null : b.rangeEnd, carry: Boolean(b.carry) };
        }
    }
    const known = days.some((r) => r !== undefined && r !== null);
    let nextOpen = null;
    if (known) {
        for (let offset = 0; offset < 7; offset++) {
            const wd = (weekday + offset) % 7;
            const ranges = days[wd];
            if (!Array.isArray(ranges) || ranges.length === 0) continue;
            for (const r of ranges) {
                if (offset === 0 && r.start <= minutes) continue;
                nextOpen = { weekday: wd, start: r.start, isToday: offset === 0, isTomorrow: offset === 1 };
                break;
            }
            if (nextOpen) break;
        }
    }
    return { open: false, known, nextOpen };
}

const FRACTIONAL_OFFSET_TZ = {
    "-570": "Pacific/Marquesas",
    "-210": "America/St_Johns",
    "-150": "America/St_Johns",
    "210": "Asia/Tehran",
    "270": "Asia/Kabul",
    "330": "Asia/Kolkata",
    "345": "Asia/Kathmandu",
    "390": "Asia/Yangon",
    "525": "Australia/Eucla",
    "570": "Australia/Adelaide",
    "630": "Australia/Adelaide",
    "765": "Pacific/Chatham",
    "825": "Pacific/Chatham",
};

/** Pick an IANA zone for the downloaded file from the place's UTC offset. */
export function guessTimeZone(utcOffsetMinutes, browserZone, browserOffsetMinutes) {
    if (!Number.isFinite(utcOffsetMinutes) || utcOffsetMinutes === browserOffsetMinutes) return browserZone;
    if (utcOffsetMinutes % 60 !== 0) {
        return FRACTIONAL_OFFSET_TZ[String(Math.round(utcOffsetMinutes))] || "UTC";
    }
    const h = utcOffsetMinutes / 60;
    if (h === 0 || h < -12 || h > 14) return "UTC";
    return `Etc/GMT${h > 0 ? "-" : "+"}${Math.abs(h)}`;
}
