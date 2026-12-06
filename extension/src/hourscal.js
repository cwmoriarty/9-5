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

    function icsLocal(date, minutes) {
        const dt = new Date(Date.UTC(date.y, date.m - 1, date.d) + minutes * 60000);
        const p = (n) => String(n).padStart(2, "0");
        return `${dt.getUTCFullYear()}${p(dt.getUTCMonth() + 1)}${p(dt.getUTCDate())}` +
            `T${p(dt.getUTCHours())}${p(dt.getUTCMinutes())}00`;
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

    /** Fold lines at 75 octets (RFC 5545 §3.1) without splitting UTF-8 characters. */
    function foldLine(line) {
        const enc = new TextEncoder();
        if (enc.encode(line).length <= 75) return line;
        const out = [];
        let cur = "";
        let bytes = 0;
        for (const ch of line) {
            const n = enc.encode(ch).length;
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
     * identical opening ranges.
     * opts: { name, address, url, days, timeZone, key, now, refresh }
     *   refresh: optional ISO duration (e.g. "PT12H") for subscribed feeds.
     */
    function buildIcs(opts) {
        const name = clean(opts.name).slice(0, 160) || "Place";
        const address = clean(opts.address).slice(0, 240);
        const safeUrl = sanitizeHttpsUrl(opts.url);
        const timeZone = isValidTimeZone(opts.timeZone) ? opts.timeZone : "UTC";
        const now = opts.now || new Date();
        const key = String(opts.key || `${name}|${address}`);
        const today = localToday(now, timeZone);
        const todayDow = new Date(Date.UTC(today.y, today.m - 1, today.d)).getUTCDay();
        const asOf = `${today.y}-${String(today.m).padStart(2, "0")}-${String(today.d).padStart(2, "0")}`;
        const description = [
            `Opening hours as of ${asOf}:`,
            ...formatWeek(opts.days),
            ...(safeUrl ? ["", safeUrl] : []),
        ].join("\n");

        const lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//9-5.app//9-5//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            `X-WR-CALNAME:${escapeText(`${name} hours`)}`,
            `X-WR-TIMEZONE:${timeZone}`,
        ];
        if (opts.refresh && REFRESH_RE.test(opts.refresh)) {
            lines.push(`REFRESH-INTERVAL;VALUE=DURATION:${opts.refresh}`, `X-PUBLISHED-TTL:${opts.refresh}`);
        }

        for (const g of groupWeek(opts.days)) {
            // First date on or after today that falls on one of the group's days,
            // so DTSTART is itself an occurrence of the RRULE.
            let offset = 0;
            while (!g.days.includes((todayDow + offset) % 7)) offset += 1;
            const startDate = icsLocal(today, offset * 1440);
            const base = { y: Number(startDate.slice(0, 4)), m: Number(startDate.slice(4, 6)), d: Number(startDate.slice(6, 8)) };
            const byday = g.days.map((d) => BYDAY[d]).join(",");
            lines.push(
                "BEGIN:VEVENT",
                `UID:${hash(key)}-${byday.replace(/,/g, "")}-${g.start}-${g.end}@9-5.app`,
                `DTSTAMP:${icsUtc(now)}`,
                `DTSTART;TZID=${timeZone}:${icsLocal(base, g.start)}`,
                `DTEND;TZID=${timeZone}:${icsLocal(base, g.end)}`,
                `RRULE:FREQ=WEEKLY;BYDAY=${byday}`,
                `SUMMARY:${escapeText(`${name} open`)}`,
            );
            if (address) lines.push(`LOCATION:${escapeText(address)}`);
            lines.push(`DESCRIPTION:${escapeText(description)}`);
            if (safeUrl) lines.push(`URL:${safeUrl}`);
            lines.push("TRANSP:TRANSPARENT", "END:VEVENT");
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
        buildIcs,
        slugify,
        hash,
    };
});
