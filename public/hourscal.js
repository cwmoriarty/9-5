/*
 * hourscal.js — parse opening hours and build an iCalendar (.ics) feed.
 *
 * Shared by the browser extension (extension/src/hourscal.js) and the Firebase
 * functions (functions/hourscal.js). The copy in functions/ is canonical; run
 * `npm run sync` after editing it. A test fails if the two copies differ.
 *
 * Data model:
 *   days: Array(7), index 0 = Sunday. Each entry is
 *     undefined/null -> hours unknown for that day (no events emitted)
 *     []             -> closed
 *     [{start, end}] -> minutes from local midnight; end may exceed 1440
 *                       for ranges that run past midnight.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.HoursCal = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
    "use strict";

    const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const BYDAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
    const DAY_LOOKUP = Object.fromEntries(DAY_NAMES.map((d, i) => [d.toLowerCase(), i]));
    const DAY_PREFIX_RE = /^\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b\s*(?:\([^)]*\))?\s*[,:]?\s*([\s\S]*)$/i;
    const TIME = String.raw`(?:noon|midnight|\d{1,2}(?:[:.]\d{2})?(?:\s*[ap]\.?\s*m\.?)?)`;
    const RANGE_RE = new RegExp(`(${TIME})\\s*(?:–|-|to|until)\\s*(${TIME})`, "gi");

    /** Normalize the odd whitespace and dash characters Google Maps uses, stripping control chars. */
    function clean(s) {
        return String(s == null ? "" : s)
            .replace(/[\x00-\x1f\x7f]/g, " ")
            .replace(/[\u00a0\u2007\u2009\u202f]/g, " ")
            .replace(/[\u2010-\u2015\u2212]/g, "–")
            .replace(/\s+/g, " ")
            .trim();
    }

    function parseTime(token) {
        const t = token.toLowerCase().replace(/\s+/g, "");
        if (t === "noon") return { h: 12, mi: 0, mer: "pm" };
        if (t === "midnight") return { h: 12, mi: 0, mer: "am" };
        const m = /^(\d{1,2})(?:[:.](\d{2}))?(?:([ap])\.?m\.?)?$/.exec(t);
        if (!m) return null;
        const h = Number(m[1]);
        const mi = Number(m[2] || 0);
        if (h > 24 || mi > 59) return null;
        return { h, mi, mer: m[3] ? (m[3] === "a" ? "am" : "pm") : null };
    }

    function toMinutes(t, mer) {
        let h = t.h;
        if (mer) h = (h % 12) + (mer === "pm" ? 12 : 0);
        return h * 60 + t.mi;
    }

    /** Resolve "5–9 PM", "11–2 PM", "9:30 AM–6 PM", "18:00–02:00" into minutes. */
    function resolveRange(a, b) {
        let start;
        let end;
        if (!a.mer && !b.mer) {
            start = toMinutes(a, null); // 24-hour clock
            end = toMinutes(b, null);
        } else {
            let startMer = a.mer;
            let endMer = b.mer;
            if (!startMer) {
                startMer = endMer;
                if (endMer === "pm" && toMinutes(a, "pm") > toMinutes(b, "pm")) startMer = "am";
            }
            if (!endMer) {
                endMer = startMer;
                if (startMer === "am" && toMinutes(b, "am") <= toMinutes(a, "am")) endMer = "pm";
            }
            start = toMinutes(a, startMer);
            end = toMinutes(b, endMer);
        }
        if (end <= start) end += 1440;
        return { start, end };
    }

    /**
     * Parse one day's hours text. Returns [] for closed, an array of ranges,
     * or null when the text cannot be understood.
     */
    function parseDayHours(text) {
        const t = clean(text);
        if (/open 24 hours|\b24 hours\b|24\/7/i.test(t)) return [{ start: 0, end: 1440 }];
        const ranges = [];
        for (const m of t.matchAll(RANGE_RE)) {
            const a = parseTime(m[1]);
            const b = parseTime(m[2]);
            if (a && b) ranges.push(resolveRange(a, b));
        }
        if (ranges.length) return ranges;
        if (/\bclosed\b/i.test(t)) return [];
        return null;
    }

    /**
     * Parse a week of hours. Accepts either
     *  - a Google Maps aria-label: "Sunday, Closed; Monday, 9:30 AM to 6 PM; ..."
     *  - rows: [["Monday", "9:30 AM–6 PM"], ...]
     * Returns { days: Array(7), found: number of days recognized }.
     */
    function parseWeek(input) {
        const rows = typeof input === "string"
            ? clean(input).split(/[;\n]/).map((seg) => {
                const m = DAY_PREFIX_RE.exec(seg);
                return m ? [m[1], m[2]] : null;
            }).filter(Boolean)
            : (input || []).map(([d, h]) => {
                const m = DAY_PREFIX_RE.exec(clean(d));
                return m ? [m[1], h] : null;
            }).filter(Boolean);
        const days = new Array(7).fill(undefined);
        let found = 0;
        for (const [dayName, hoursText] of rows) {
            const idx = DAY_LOOKUP[dayName.toLowerCase()];
            if (days[idx] !== undefined) continue;
            const ranges = parseDayHours(hoursText);
            if (ranges === null) continue;
            days[idx] = ranges;
            found += 1;
        }
        return { days, found };
    }

    /**
     * Convert Places API (New) regularOpeningHours.periods into days.
     * Periods: [{ open: {day, hour, minute}, close?: {day, hour, minute} }].
     * A single period with no close means open 24/7.
     */
    function periodsToDays(periods) {
        if (!Array.isArray(periods) || periods.length === 0) return new Array(7).fill(undefined);
        const days = Array.from({ length: 7 }, () => []);
        if (periods.length === 1 && !periods[0].close) {
            return days.map(() => [{ start: 0, end: 1440 }]);
        }
        for (const p of periods) {
            if (!p || !p.open) continue;
            const day = Number(p.open.day);
            const start = Number(p.open.hour || 0) * 60 + Number(p.open.minute || 0);
            let end;
            if (p.close) {
                const delta = (Number(p.close.day) - day + 7) % 7;
                end = delta * 1440 + Number(p.close.hour || 0) * 60 + Number(p.close.minute || 0);
                if (end <= start) end += 7 * 1440;
            } else {
                end = start + 1440;
            }
            if (day >= 0 && day < 7) days[day].push({ start, end });
        }
        days.forEach((r) => r.sort((x, y) => x.start - y.start));
        return days;
    }

    /** Group identical ranges across days so each becomes one weekly event. */
    function groupWeek(days) {
        const map = new Map();
        days.forEach((ranges, d) => {
            if (!ranges) return;
            for (const r of ranges) {
                const key = `${r.start}-${r.end}`;
                if (!map.has(key)) map.set(key, { start: r.start, end: r.end, days: [] });
                map.get(key).days.push(d);
            }
        });
        const mondayFirst = (d) => (d + 6) % 7;
        return [...map.values()].sort((x, y) =>
            mondayFirst(x.days[0]) - mondayFirst(y.days[0]) || x.start - y.start);
    }

    function formatMinutes(min) {
        const m = ((min % 1440) + 1440) % 1440;
        const h24 = Math.floor(m / 60);
        const mi = m % 60;
        const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
        return `${h12}${mi ? `:${String(mi).padStart(2, "0")}` : ""} ${h24 < 12 ? "AM" : "PM"}`;
    }

    function formatDay(ranges) {
        if (!ranges) return "Unknown";
        if (ranges.length === 0) return "Closed";
        if (ranges.length === 1 && ranges[0].start === 0 && ranges[0].end >= 1440) return "Open 24 hours";
        return ranges.map((r) => `${formatMinutes(r.start)}–${formatMinutes(r.end)}`).join(", ");
    }

    /** Monday-first lines like "Monday: 9:30 AM–6 PM". */
    function formatWeek(days) {
        return [1, 2, 3, 4, 5, 6, 0].map((d) => `${DAY_NAMES[d]}: ${formatDay(days[d])}`);
    }

    const TZ_CHARS_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
    const REFRESH_RE = /^PT\d{1,4}[HMS]$/;

    function isValidTimeZone(tz) {
        if (!tz || typeof tz !== "string" || tz.length > 64 || !TZ_CHARS_RE.test(tz)) return false;
        try {
            new Intl.DateTimeFormat("en-US", { timeZone: tz });
            return true;
        } catch {
            return false;
        }
    }

    /** Return a clean https:// URL with no whitespace or control chars, or "". */
    function sanitizeHttpsUrl(value) {
        if (!value || typeof value !== "string") return "";
        const trimmed = value.trim();
        if (!trimmed || trimmed.length > 500 || /[\x00-\x20\x7f]/.test(trimmed)) return "";
        try {
            const u = new URL(trimmed);
            return u.protocol === "https:" ? u.toString() : "";
        } catch {
            return "";
        }
    }

    /** Fixed-offset fallback when only utcOffsetMinutes is known. */
    function offsetToTimeZone(offsetMinutes) {
        const n = Number(offsetMinutes);
        if (!Number.isFinite(n) || n % 60 !== 0) return "UTC";
        const h = n / 60;
        if (h === 0) return "UTC";
        return `Etc/GMT${h > 0 ? "-" : "+"}${Math.abs(h)}`; // Etc/GMT signs are inverted
    }

    function localToday(now, timeZone) {
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
            timeZone, year: "numeric", month: "2-digit", day: "2-digit",
        }).formatToParts(now).map((p) => [p.type, p.value]));
        return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
    }

    function pad2(n) {
        return String(n).padStart(2, "0");
    }

    function dateKey(y, m, d) {
        return `${y}-${pad2(m)}-${pad2(d)}`;
    }

    /** Nth weekday of a 1-based month (nth > 0 for 1st/2nd/3rd/4th, -1 for last). */
    function nthWeekdayOfMonth(year, month, dow, nth) {
        if (nth > 0) {
            const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
            const d = 1 + ((dow - firstDow + 7) % 7) + (nth - 1) * 7;
            return { y: year, m: month, d, dow, key: dateKey(year, month, d) };
        }
        const lastDate = new Date(Date.UTC(year, month, 0));
        const lastD = lastDate.getUTCDate();
        const lastDow = lastDate.getUTCDay();
        const d = lastD - ((lastDow - dow + 7) % 7);
        return { y: year, m: month, d, dow, key: dateKey(year, month, d) };
    }

    function fixedHoliday(year, month, day, name, major) {
        const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
        return { y: year, m: month, d: day, dow, key: dateKey(year, month, day), name, major };
    }

    /** US federal holidays for a calendar year. mode: "major" (6) or "us" (all 11). */
    function usHolidaysForYear(year, mode = "us") {
        const all = [
            fixedHoliday(year, 1, 1, "New Year's Day", true),
            { ...nthWeekdayOfMonth(year, 1, 1, 3), name: "Martin Luther King Jr. Day", major: false },
            { ...nthWeekdayOfMonth(year, 2, 1, 3), name: "Presidents' Day", major: false },
            { ...nthWeekdayOfMonth(year, 5, 1, -1), name: "Memorial Day", major: true },
            fixedHoliday(year, 6, 19, "Juneteenth", false),
            fixedHoliday(year, 7, 4, "Independence Day", true),
            { ...nthWeekdayOfMonth(year, 9, 1, 1), name: "Labor Day", major: true },
            { ...nthWeekdayOfMonth(year, 10, 1, 2), name: "Columbus Day", major: false },
            fixedHoliday(year, 11, 11, "Veterans Day", false),
            { ...nthWeekdayOfMonth(year, 11, 4, 4), name: "Thanksgiving Day", major: true },
            fixedHoliday(year, 12, 25, "Christmas Day", true),
        ];
        return mode === "major" ? all.filter((h) => h.major) : all;
    }

    /** Upcoming US holidays between startDate (inclusive) and startDate + daysAhead. */
    function upcomingHolidays(startDate, daysAhead = 400, mode = "us") {
        if (mode !== "major" && mode !== "us") return [];
        const startMs = Date.UTC(startDate.y, startDate.m - 1, startDate.d);
        const endMs = startMs + daysAhead * 86400000;
        const years = [startDate.y, startDate.y + 1, startDate.y + 2];
        const out = [];
        for (const yr of years) {
            for (const h of usHolidaysForYear(yr, mode)) {
                const ms = Date.UTC(h.y, h.m - 1, h.d);
                if (ms >= startMs && ms <= endMs) out.push(h);
            }
        }
        return out;
    }

    /** Look up a US holiday by "YYYY-MM-DD" date key. */
    function holidayOnDateKey(key, mode = "us") {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
        if (!m || (mode !== "major" && mode !== "us")) return null;
        return usHolidaysForYear(Number(m[1]), mode).find((h) => h.key === key) || null;
    }

    function icsDate(date, offsetDays = 0) {
        const dt = new Date(Date.UTC(date.y, date.m - 1, date.d + offsetDays));
        return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`;
    }

    function icsLocal(date, minutes) {
        const dt = new Date(Date.UTC(date.y, date.m - 1, date.d) + minutes * 60000);
        const p = (n) => String(n).padStart(2, "0");
        return `${dt.getUTCFullYear()}${p(dt.getUTCMonth() + 1)}${p(dt.getUTCDate())}` +
            `T${p(dt.getUTCHours())}${p(dt.getUTCMinutes())}00`;
    }

    /** RFC 5545 §3.2.19: UTC uses trailing Z without TZID; IANA zones use TZID. */
    function icsDateTimeProp(prop, timeZone, date, minutes) {
        const stamp = icsLocal(date, minutes);
        return timeZone === "UTC" ? `${prop}:${stamp}Z` : `${prop};TZID=${timeZone}:${stamp}`;
    }

    function icsUtc(date) {
        return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    }

    function escapeText(value) {
        return String(value == null ? "" : value)
            .replace(/\\/g, "\\\\")
            .replace(/;/g, "\\;")
            .replace(/,/g, "\\,")
            .replace(/\r?\n/g, "\\n");
    }

    const TEXT_ENCODER = new TextEncoder();
    const ASCII_LINE_RE = /^[\x20-\x7e]*$/;

    /** Fold lines at 75 octets (RFC 5545 §3.1) without splitting UTF-8 characters. */
    function foldLine(line) {
        if (line.length <= 75 && ASCII_LINE_RE.test(line)) return line;
        if (TEXT_ENCODER.encode(line).length <= 75) return line;
        const out = [];
        let cur = "";
        let bytes = 0;
        for (const ch of line) {
            const n = TEXT_ENCODER.encode(ch).length;
            const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
            if (bytes + n > limit) {
                out.push(cur);
                cur = "";
                bytes = 0;
            }
            cur += ch;
            bytes += n;
        }
        out.push(cur);
        return out.join("\r\n ");
    }

    function hash(str) {
        let h = 0x811c9dc5;
        for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, "0");
    }

    function slugify(s) {
        return clean(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "place";
    }

    /**
     * Build an .ics calendar with one weekly recurring event per group of
     * identical opening ranges, plus optional holiday exclusions/overrides.
     * opts: { name, address, url, siteUrl, days, timeZone, key, now, refresh, holidays, publicHoliday }
     *   refresh:       optional ISO duration (e.g. "PT12H") for subscribed feeds.
     *   holidays:      "" | "major" (6 US holidays) | "us" (11 US federal holidays) | "none"
     *   publicHoliday: optional OSM PH rule: [] (closed) or [{start, end}] (holiday hours)
     */
    function buildIcs(opts) {
        const name = clean(opts.name).slice(0, 160) || "Place";
        const address = clean(opts.address).slice(0, 240);
        const safeUrl = sanitizeHttpsUrl(opts.url);
        const safeSiteUrl = sanitizeHttpsUrl(opts.siteUrl);
        const timeZone = isValidTimeZone(opts.timeZone) ? opts.timeZone : "UTC";
        const now = opts.now || new Date();
        const key = String(opts.key || `${name}|${address}`);
        const today = localToday(now, timeZone);
        const todayDow = new Date(Date.UTC(today.y, today.m - 1, today.d)).getUTCDay();
        const asOf = `${today.y}-${pad2(today.m)}-${pad2(today.d)}`;

        const hasOsmPh = Array.isArray(opts.publicHoliday);
        const rawHolidayOpt = opts.holidays === undefined ? "" : String(opts.holidays);
        const holidayMode = rawHolidayOpt === "none"
            ? ""
            : (rawHolidayOpt === "major" || rawHolidayOpt === "us"
                ? rawHolidayOpt
                : (hasOsmPh ? "us" : ""));
        const holidayRanges = hasOsmPh && rawHolidayOpt !== "major" && rawHolidayOpt !== "us"
            ? opts.publicHoliday
            : [];
        const holidaysList = holidayMode ? upcomingHolidays(today, 400, holidayMode) : [];

        let holidayPolicyNote;
        if (holidayMode && holidayRanges.length > 0) {
            holidayPolicyNote = `Holidays: Modified public holiday hours (${formatDay(holidayRanges)}) on US federal holidays. Double-check holiday weekend hours before going.`;
        } else if (holidayMode === "major") {
            holidayPolicyNote = "Holidays: Marked closed on 6 major US holidays (New Year's Day, Memorial Day, Independence Day, Labor Day, Thanksgiving, Christmas). Double-check long-weekend hours before going.";
        } else if (holidayMode === "us") {
            holidayPolicyNote = hasOsmPh && !rawHolidayOpt
                ? "Holidays: Marked closed on US federal holidays (per OpenStreetMap). Double-check long-weekend hours before going."
                : "Holidays: Marked closed on 11 US federal holidays. Double-check long-weekend hours before going.";
        } else {
            holidayPolicyNote = "Holidays: Regular weekly hours only — holiday and long-weekend hours may differ. Check before going.";
        }

        const buildDesc = (headline) => [
            headline,
            "Shown as Free on your calendar (does not block your schedule).",
            "",
            `Weekly hours (as of ${asOf}):`,
            ...formatWeek(opts.days),
            "",
            holidayPolicyNote,
            ...(safeUrl || safeSiteUrl ? [""] : []),
            ...(safeUrl ? [`Directions: ${safeUrl}`] : []),
            ...(safeSiteUrl ? [`View or update calendar: ${safeSiteUrl}`] : []),
        ].join("\n");

        const regularDesc = buildDesc(`${name} — Opening hours`);
        const calDesc = `${name} opening hours (shown as Free). ${holidayPolicyNote}`;

        const lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//9-5.app//9-5//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            `X-WR-CALNAME:${escapeText(`${name} — Hours`)}`,
            `X-WR-CALDESC:${escapeText(calDesc)}`,
            `X-WR-TIMEZONE:${timeZone}`,
        ];
        if (opts.refresh && REFRESH_RE.test(opts.refresh)) {
            lines.push(`REFRESH-INTERVAL;VALUE=DURATION:${opts.refresh}`, `X-PUBLISHED-TTL:${opts.refresh}`);
        }

        const groups = groupWeek(opts.days);
        const excludedKeys = new Set(holidaysList.map((h) => h.key));
        const openWeekdays = new Set();
        for (const g of groups) {
            for (const d of g.days) openWeekdays.add(d);
            // First non-excluded date on or after today that falls on one of the group's days,
            // so DTSTART is always a real open occurrence and never collides with an EXDATE.
            let offset = 0;
            while (offset < 370) {
                const candDow = (todayDow + offset) % 7;
                const candYmd = icsDate(today, offset);
                const candKey = `${candYmd.slice(0, 4)}-${candYmd.slice(4, 6)}-${candYmd.slice(6, 8)}`;
                if (g.days.includes(candDow) && !excludedKeys.has(candKey)) break;
                offset += 1;
            }
            const startDate = icsLocal(today, offset * 1440);
            const base = { y: Number(startDate.slice(0, 4)), m: Number(startDate.slice(4, 6)), d: Number(startDate.slice(6, 8)) };
            const baseMs = Date.UTC(base.y, base.m - 1, base.d);
            const byday = g.days.map((d) => BYDAY[d]).join(",");
            lines.push(
                "BEGIN:VEVENT",
                `UID:${hash(key)}-${byday.replace(/,/g, "")}-${g.start}-${g.end}@9-5.app`,
                `DTSTAMP:${icsUtc(now)}`,
                icsDateTimeProp("DTSTART", timeZone, base, g.start),
                icsDateTimeProp("DTEND", timeZone, base, g.end),
                `RRULE:FREQ=WEEKLY;BYDAY=${byday}`,
            );
            for (const h of holidaysList) {
                if (g.days.includes(h.dow) && Date.UTC(h.y, h.m - 1, h.d) > baseMs) {
                    lines.push(icsDateTimeProp("EXDATE", timeZone, h, g.start));
                }
            }
            lines.push(`SUMMARY:${escapeText(`${name} (Open)`)}`);
            if (address) lines.push(`LOCATION:${escapeText(address)}`);
            lines.push(
                `DESCRIPTION:${escapeText(regularDesc)}`,
                "CATEGORIES:Opening Hours",
                "STATUS:CONFIRMED",
            );
            if (safeUrl) lines.push(`URL:${safeUrl}`);
            lines.push("TRANSP:TRANSPARENT", "END:VEVENT");
        }

        // Emit explicit holiday exceptions (either all-day Closed notice or modified holiday hours)
        // for upcoming holidays when the place would normally be open (or has holiday hours).
        for (const h of holidaysList) {
            if (holidayRanges.length > 0) {
                for (const r of holidayRanges) {
                    const holDesc = buildDesc(`${name} — Holiday hours for ${h.name} (${formatDay([r])})`);
                    lines.push(
                        "BEGIN:VEVENT",
                        `UID:${hash(key)}-hol-${h.key}-${r.start}-${r.end}@9-5.app`,
                        `DTSTAMP:${icsUtc(now)}`,
                        icsDateTimeProp("DTSTART", timeZone, h, r.start),
                        icsDateTimeProp("DTEND", timeZone, h, r.end),
                        `SUMMARY:${escapeText(`${name} — Holiday Hours (${h.name})`)}`,
                    );
                    if (address) lines.push(`LOCATION:${escapeText(address)}`);
                    lines.push(
                        `DESCRIPTION:${escapeText(holDesc)}`,
                        "CATEGORIES:Opening Hours",
                        "STATUS:CONFIRMED",
                    );
                    if (safeUrl) lines.push(`URL:${safeUrl}`);
                    lines.push("TRANSP:TRANSPARENT", "END:VEVENT");
                }
            } else if (openWeekdays.has(h.dow)) {
                const holDesc = buildDesc(`${name} — Marked closed for ${h.name}`);
                lines.push(
                    "BEGIN:VEVENT",
                    `UID:${hash(key)}-hol-${h.key}-closed@9-5.app`,
                    `DTSTAMP:${icsUtc(now)}`,
                    `DTSTART;VALUE=DATE:${icsDate(h, 0)}`,
                    `DTEND;VALUE=DATE:${icsDate(h, 1)}`,
                    `SUMMARY:${escapeText(`${name} — Closed (${h.name})`)}`,
                );
                if (address) lines.push(`LOCATION:${escapeText(address)}`);
                lines.push(
                    `DESCRIPTION:${escapeText(holDesc)}`,
                    "CATEGORIES:Opening Hours",
                    "STATUS:CONFIRMED",
                );
                if (safeUrl) lines.push(`URL:${safeUrl}`);
                lines.push("TRANSP:TRANSPARENT", "END:VEVENT");
            }
        }

        lines.push("END:VCALENDAR");
        return lines.map(foldLine).join("\r\n") + "\r\n";
    }

    return {
        DAY_NAMES,
        clean,
        parseDayHours,
        parseWeek,
        periodsToDays,
        groupWeek,
        formatMinutes,
        formatDay,
        formatWeek,
        isValidTimeZone,
        sanitizeHttpsUrl,
        offsetToTimeZone,
        usHolidaysForYear,
        upcomingHolidays,
        holidayOnDateKey,
        buildIcs,
        slugify,
        hash,
    };
});
