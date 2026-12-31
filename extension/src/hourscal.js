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

    /** Normalize Unicode (NFC) and the odd whitespace/dash characters Google Maps uses, stripping control chars. */
    function clean(s) {
        return String(s == null ? "" : s)
            .normalize("NFC")
            .replace(/[\x00-\x1f\x7f]/g, " ")
            .replace(/[\u00a0\u2007\u2009\u202f]/g, " ")
            .replace(/[\u2010-\u2015\u2212]/g, "–")
            .replace(/\s+/g, " ")
            .trim();
    }

    const OSM_ID_RE = /^osm-(?:node|way|relation)-\d{1,18}$/;
    const HERE_ID_RE = /^here:[A-Za-z0-9:_-]{8,240}$/;
    const GOOGLE_ID_RE = /^[A-Za-z0-9_-]{10,300}$/;

    function isValidFeedId(id) {
        return Boolean(id) && (OSM_ID_RE.test(id) || HERE_ID_RE.test(id) || GOOGLE_ID_RE.test(id));
    }

    function sourceForPlaceId(id) {
        if (!id) return "";
        if (OSM_ID_RE.test(id)) return "osm";
        if (HERE_ID_RE.test(id)) return "here";
        if (GOOGLE_ID_RE.test(id)) return "google";
        return "";
    }

    function parseBundleIds(raw, max = 8) {
        const parts = String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
        const seen = new Set();
        const out = [];
        for (const id of parts) {
            if (!isValidFeedId(id) || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
            if (out.length >= max) break;
        }
        return out;
    }

    function googleSearchUrl(name, address) {
        const q = [name, address].filter(Boolean).join(", ");
        return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q || "place")}`;
    }

    function sitePlaceUrl(name, placeId) {
        const qs = new URLSearchParams();
        if (name) qs.set("name", name);
        if (placeId) qs.set("place", placeId);
        const q = qs.toString();
        return q ? `https://9-5.app/?${q}` : "https://9-5.app/";
    }

    /** True when at least one weekday or public-holiday range has open hours. */
    function hasOpenHours(days, publicHoliday) {
        if (Array.isArray(days) && days.some((r) => Array.isArray(r) && r.length > 0)) return true;
        return Array.isArray(publicHoliday) && publicHoliday.length > 0;
    }

    const OSM_DAY_MAP = { su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6 };
    const OSM_DAY_TOKEN = "(?:mo|tu|we|th|fr|sa|su)";
    const OSM_DAY_SPEC_RE = new RegExp(
        `^(${OSM_DAY_TOKEN}(?:\\s*-\\s*${OSM_DAY_TOKEN})?(?:\\s*,\\s*${OSM_DAY_TOKEN}(?:\\s*-\\s*${OSM_DAY_TOKEN})?)*)\\s+(.+)$`,
        "i",
    );
    const OSM_RANGE_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
    const OSM_COMPLEX_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sunrise|sunset|dawn|dusk|week|easter|sh)\b/i;
    const OSM_COMMA_CLAUSE_RE = /(?<=(?:\d{1,2}:\d{2}|off|closed|open|24\/7))\s*,\s*(?=(?:(?:mo|tu|we|th|fr|sa|su|ph)\b[\s,-]*)+(?:off\b|closed\b|open\b|24\/7\b|\d{1,2}:\d{2}))/i;

    function expandOsmDaySpec(spec) {
        const out = new Set();
        for (const part of spec.toLowerCase().split(",")) {
            const trimmed = part.trim();
            if (trimmed.includes("-")) {
                const [a, b] = trimmed.split("-").map((s) => OSM_DAY_MAP[s.trim()]);
                if (a === undefined || b === undefined) return null;
                let d = a;
                for (let i = 0; i < 7; i++) {
                    out.add(d);
                    if (d === b) break;
                    d = (d + 1) % 7;
                }
            } else {
                const d = OSM_DAY_MAP[trimmed];
                if (d === undefined) return null;
                out.add(d);
            }
        }
        return [...out];
    }

    function parseOsmTimeRanges(str) {
        const t = str.trim().toLowerCase();
        if (t === "off" || t === "closed") return [];
        if (t === "open" || t === "24/7" || t === "00:00-24:00") return [{ start: 0, end: 1440 }];
        const ranges = [];
        for (const seg of t.split(",")) {
            const m = OSM_RANGE_RE.exec(seg.trim());
            if (!m) return null;
            const sh = Number(m[1]);
            const sm = Number(m[2]);
            const eh = Number(m[3]);
            const em = Number(m[4]);
            if (sh > 23 || sm > 59 || eh > 29 || em > 59) return null;
            const start = sh * 60 + sm;
            let end = eh * 60 + em;
            if (end <= start) end += 1440;
            ranges.push({ start, end });
        }
        return ranges.length ? ranges : null;
    }

    function applyOsmRanges(days, targetDays, ranges, additive) {
        for (const d of targetDays) {
            if (!additive || !Array.isArray(days[d]) || ranges.length === 0) {
                days[d] = ranges.map((r) => ({ ...r }));
            } else {
                const merged = [...days[d]];
                for (const r of ranges) {
                    if (!merged.some((x) => x.start === r.start && x.end === r.end)) merged.push({ ...r });
                }
                merged.sort((a, b) => a.start - b.start);
                days[d] = merged;
            }
        }
    }

    /**
     * Parse an OpenStreetMap `opening_hours` string into { days, found, publicHoliday } or null if complex/unparseable.
     * Semicolons override prior day rules; commas between day specs are additive per OSM opening_hours syntax.
     */
    function parseOsmOpeningHoursFull(raw) {
        if (!raw || typeof raw !== "string" || /"/.test(raw)) return null;
        const cleaned = raw.normalize("NFC").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, " ").trim();
        if (!cleaned || OSM_COMPLEX_RE.test(cleaned)) return null;
        if (/^24\/7$/i.test(cleaned)) {
            return { days: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]), found: 7, publicHoliday: undefined };
        }

        const days = Array.from({ length: 7 }, () => undefined);
        let publicHoliday = undefined;
        let parsedAny = false;
        const semiClauses = cleaned.split(";");

        for (const semiRaw of semiClauses) {
            const subClauses = semiRaw.trim().split(OSM_COMMA_CLAUSE_RE);
            for (let subIdx = 0; subIdx < subClauses.length; subIdx++) {
                const clause = subClauses[subIdx].trim();
                if (!clause) continue;
                const additive = subIdx > 0;
                const phOnly = /^ph\s+(.+)$/i.exec(clause);
                if (phOnly) {
                    const phRanges = parseOsmTimeRanges(phOnly[1]);
                    if (phRanges === null) return null;
                    publicHoliday = phRanges.map((r) => ({ ...r }));
                    continue;
                }
                if (/^ph$/i.test(clause)) continue;

                const hasPh = /\bph\b/i.test(clause);
                const withoutPh = clause.replace(/\bph\s*,\s*/gi, "").replace(/\s*,\s*ph\b/gi, "").trim();
                const dayMatch = OSM_DAY_SPEC_RE.exec(withoutPh);
                if (dayMatch) {
                    const targetDays = expandOsmDaySpec(dayMatch[1]);
                    const ranges = parseOsmTimeRanges(dayMatch[2]);
                    if (!targetDays || ranges === null) return null;
                    applyOsmRanges(days, targetDays, ranges, additive);
                    if (hasPh) publicHoliday = ranges.map((r) => ({ ...r }));
                    parsedAny = true;
                    continue;
                }
                const bare = parseOsmTimeRanges(withoutPh);
                if (bare !== null) {
                    applyOsmRanges(days, [0, 1, 2, 3, 4, 5, 6], bare, additive);
                    parsedAny = true;
                    continue;
                }
                return null;
            }
        }
        if (!parsedAny) return null;
        let found = 0;
        for (let d = 0; d < 7; d++) {
            if (days[d] === undefined) days[d] = [];
            else found += 1;
        }
        return { days, found, publicHoliday };
    }

    function parseOsmOpeningHours(raw) {
        return parseOsmOpeningHoursFull(raw)?.days || null;
    }

    function formatOsmAddress(tags = {}) {
        const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
        const cityState = [tags["addr:city"], tags["addr:state"]].filter(Boolean).join(", ");
        const tail = [cityState, tags["addr:postcode"]].filter(Boolean).join(" ");
        return [street, tail].filter(Boolean).join(", ");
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

    /** Resolve "5–9 PM", "11–2 PM", "6–2 AM", "5 PM–12", "6 PM–2", "9:30 AM–6 PM", "18:00–02:00" into minutes. */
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
                else if (endMer === "am" && toMinutes(a, "am") > toMinutes(b, "am") && a.h >= 4 && a.h <= 11) startMer = "pm";
            }
            if (!endMer) {
                endMer = startMer;
                if (startMer === "am" && toMinutes(b, "am") <= toMinutes(a, "am")) endMer = "pm";
                else if (startMer === "pm" && (b.h === 12 || toMinutes(b, "pm") <= toMinutes(a, "pm"))) endMer = "am";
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
        const raw = clean(text);
        // Strip parenthetical annotations (e.g. "(24 hours notice)" or "(Closed for lunch 12–1 PM)") before parsing.
        const t = clean(raw.replace(/\([^)]*\)/g, " "));
        if (/open 24 hours|24\/7/i.test(t) || /^\s*24 hours\s*$/i.test(t)) return [{ start: 0, end: 1440 }];
        const ranges = [];
        for (const m of t.matchAll(RANGE_RE)) {
            const a = parseTime(m[1]);
            const b = parseTime(m[2]);
            if (a && b) ranges.push(resolveRange(a, b));
        }
        if (ranges.length) return ranges;
        if (/\b24 hours\b/i.test(t)) return [{ start: 0, end: 1440 }];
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
            if (day < 0 || day >= 7) continue;
            if (end - start >= 7 * 1440) {
                return Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]);
            }
            if (end <= 2880) {
                days[day].push({ start, end });
            } else {
                // Split multi-day continuous runs (e.g. Fri 8 AM -> Sun 10 PM) across days so intermediate days show open.
                let curDay = day;
                let curStart = start;
                let remEnd = end;
                while (remEnd > 2880) {
                    days[curDay].push({ start: curStart, end: 1440 });
                    curDay = (curDay + 1) % 7;
                    curStart = 0;
                    remEnd -= 1440;
                }
                if (remEnd > 1440 && curStart === 0) {
                    days[curDay].push({ start: 0, end: 1440 });
                    curDay = (curDay + 1) % 7;
                    days[curDay].push({ start: 0, end: remEnd - 1440 });
                } else if (remEnd > curStart) {
                    days[curDay].push({ start: curStart, end: remEnd });
                }
            }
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
        if (ranges.length === 1 && ranges[0].start === 0 && ranges[0].end === 1440) return "Open 24 hours";
        return ranges.map((r) => `${formatMinutes(r.start)}–${formatMinutes(r.end)}`).join(", ");
    }

    /** Monday-first lines like "Monday: 9:30 AM–6 PM". */
    function formatWeek(days) {
        return [1, 2, 3, 4, 5, 6, 0].map((d) => `${DAY_NAMES[d]}: ${formatDay(days[d])}`);
    }

    const TZ_CHARS_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;
    const REFRESH_RE = /^P(?:\d{1,3}D|T\d{1,4}[HMS])$/;
    const MAX_FMT_CACHE = 128;
    const tzValidCache = new Map();
    const ymdFmtCache = new Map();
    const tzOffsetFmtCache = new Map();
    const tzShortFmtCache = new Map();
    const holidayYearCache = new Map();
    const vtimezoneCache = new Map();

    function cachePut(map, key, val) {
        if (map.size >= MAX_FMT_CACHE) map.delete(map.keys().next().value);
        map.set(key, val);
        return val;
    }

    function isValidTimeZone(tz) {
        if (!tz || typeof tz !== "string" || tz.length > 64 || !TZ_CHARS_RE.test(tz)) return false;
        const hit = tzValidCache.get(tz);
        if (hit !== undefined) return hit;
        try {
            new Intl.DateTimeFormat("en-US", { timeZone: tz });
            return cachePut(tzValidCache, tz, true);
        } catch {
            return cachePut(tzValidCache, tz, false);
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

    const PRIVATE_TLD_RE = /\.(?:local|internal|localhost|arpa|home|lan|corp|intranet|localdomain)$/i;
    const IPV4_OR_NUM_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){1,3}|0x[0-9a-f]+|\d+)$/i;

    /** Validate a public http(s) website URL (rejecting credentials, custom ports, IPs, and private hosts). */
    function sanitizePublicWebUrl(value) {
        if (!value || typeof value !== "string") return "";
        let trimmed = value.trim();
        if (!trimmed || trimmed.length > 500 || /[\x00-\x20\x7f]/.test(trimmed)) return "";
        if (!/^https?:\/\//i.test(trimmed)) {
            if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:[/?#].*)?$/i.test(trimmed)) {
                trimmed = `https://${trimmed}`;
            } else {
                return "";
            }
        }
        try {
            const u = new URL(trimmed);
            if (u.protocol !== "https:" && u.protocol !== "http:") return "";
            if (u.username || u.password) return "";
            if (u.port && u.port !== "80" && u.port !== "443") return "";
            const host = u.hostname.toLowerCase().replace(/\.$/, "");
            if (!host || !host.includes(".") || host.includes(":") || host.includes("[") || host.length > 253) return "";
            if (IPV4_OR_NUM_HOST_RE.test(host) || PRIVATE_TLD_RE.test(host)) return "";
            return u.toString();
        } catch {
            return "";
        }
    }

    /** Clean and validate a phone number string (7–15 ASCII digits, safe punctuation only). */
    function sanitizePhone(value) {
        if (!value || typeof value !== "string") return "";
        let s = value.replace(/^tel:\s*/i, "");
        try { s = decodeURIComponent(s); } catch { /* keep raw */ }
        s = s
            .replace(/[\x00-\x1f\x7f]/g, " ")
            .replace(/[\u00a0\u2007\u2009\u202f]/g, " ")
            .replace(/[\u2010-\u2015\u2212]/g, "-")
            .replace(/\s+/g, " ")
            .trim();
        if (!s || s.length > 32 || !/^[+\d().\s-]+$/.test(s)) return "";
        const digits = s.replace(/\D/g, "");
        if (digits.length < 7 || digits.length > 15) return "";
        return s;
    }

    /** Build a strict RFC 3966 tel: href (only optional leading + and 7–15 digits), or "". */
    function sanitizeTelHref(value) {
        const cleaned = sanitizePhone(value);
        if (!cleaned) return "";
        const hasPlus = cleaned.startsWith("+");
        const digits = cleaned.replace(/\D/g, "");
        return `tel:${hasPlus ? "+" : ""}${digits}`;
    }

    /** Format bare E.164/digit North American numbers cleanly while preserving already-formatted international strings. */
    function formatPhoneDisplay(value) {
        const cleaned = sanitizePhone(value);
        if (!cleaned) return "";
        const digits = cleaned.replace(/\D/g, "");
        if (/^\+1\d{10}$/.test(cleaned)) {
            return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
        }
        if (/^\d{10}$/.test(cleaned)) {
            return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
        }
        return cleaned;
    }

    const SOCIAL_TEMPLATE_HANDLES = new Set([
        "instagram", "facebook", "meta", "wix", "squarespace", "shopify", "wordpress",
        "godaddy", "weebly", "toasttab", "bentobox", "clover", "clovercommerce",
        "squareup", "square", "webflow", "framer", "mailchimp", "constantcontact",
        "linktree", "example", "username", "yourusername", "yourhandle", "yourpage",
        "handle", "instagramhandle", "facebookpage", "shopifyplus", "wixstudio",
    ]);

    const IG_NON_PROFILE_SEGMENTS = new Set([
        "p", "reel", "reels", "stories", "story", "explore", "accounts", "about",
        "legal", "developer", "developers", "direct", "share", "sharer", "tv",
        "tags", "locations", "oauth", "api", "static", "intent", "embed",
        "embed.js", "graphql", "web", "challenge", "privacy", "terms", "help",
        "press", "blog", "jobs", "download", "nametag", "ar", "directory",
        "lite", "s", "a", "v1", "v2", "channel", "channels", "popular",
        "session", "login", "signup", "emails", "safety",
    ]);

    const FB_NON_PROFILE_SEGMENTS = new Set([
        "sharer", "sharer.php", "share", "share.php", "dialog", "plugins", "tr",
        "2008", "fbml", "policy", "policies", "privacy", "terms", "legal",
        "help", "login", "login.php", "reg", "recover", "r.php", "l.php", "flx",
        "events", "watch", "marketplace", "gaming", "ads", "business", "hashtag",
        "photo", "photo.php", "photos", "video", "video.php", "videos", "posts",
        "permalink.php", "story.php", "groups", "settings", "notifications",
        "messages", "ajax", "connect", "oauth", "home.php", "index.php", "me",
        "search", "public", "directory", "unsupportedbrowser", "cookie", "cookies",
        "bookmarks", "fundraisers", "reel", "reels", "stories", "notes", "pages",
        "profile.php", "people", "p", "pg", "about", "careers", "developers",
    ]);

    const IG_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._]{0,28}[A-Za-z0-9])?$/;
    const FB_HANDLE_RE = /^[A-Za-z0-9._-]{3,80}$/;

    function isInstagramHost(host) {
        return host === "instagram.com" || host === "www.instagram.com" || host === "m.instagram.com" || host === "instagr.am" || host === "www.instagr.am";
    }

    function isFacebookHost(host) {
        if (host === "facebook.com" || host === "fb.com" || host === "fb.me") return true;
        return /^(?:www|m|mobile|web|business|touch|[a-z]{2}-[a-z]{2})\.(?:facebook|fb)\.com$/i.test(host)
            || host === "www.fb.me";
    }

    /** Normalize an Instagram profile URL (or @handle when allowBareHandle is true) to https://www.instagram.com/<handle>/. */
    function normalizeInstagramUrl(raw, { allowBareHandle = false } = {}) {
        if (!raw || typeof raw !== "string") return "";
        let s = raw.trim().replace(/[\x00-\x1f\x7f]/g, "");
        if (!s || s.length > 300) return "";
        if (allowBareHandle && !/^https?:\/\//i.test(s) && !/(?:instagram\.com|instagr\.am)\//i.test(s)) {
            const handle = s.replace(/^@+/, "").replace(/\/+$/, "");
            const low = handle.toLowerCase();
            if (!IG_HANDLE_RE.test(handle) || handle.includes("..") || IG_NON_PROFILE_SEGMENTS.has(low) || SOCIAL_TEMPLATE_HANDLES.has(low)) {
                return "";
            }
            return `https://www.instagram.com/${handle}/`;
        }
        if (!/^https?:\/\//i.test(s)) {
            if (/^(?:(?:www|m)\.)?(?:instagram\.com|instagr\.am)\//i.test(s)) s = `https://${s}`;
            else return "";
        }
        let u;
        try { u = new URL(s); } catch { return ""; }
        if (u.protocol !== "https:" && u.protocol !== "http:") return "";
        if (!isInstagramHost(u.hostname.toLowerCase())) return "";
        const segs = u.pathname.split("/").filter(Boolean);
        if (!segs.length) return "";
        let handle = segs[0].replace(/^@+/, "");
        if (handle.toLowerCase() === "_u" && segs[1]) handle = segs[1].replace(/^@+/, "");
        const low = handle.toLowerCase();
        if (!IG_HANDLE_RE.test(handle) || handle.includes("..") || /\.(?:js|css|png|jpg|jpeg|svg|ico|php|html)$/i.test(handle)) return "";
        if (IG_NON_PROFILE_SEGMENTS.has(low) || SOCIAL_TEMPLATE_HANDLES.has(low)) return "";
        return `https://www.instagram.com/${handle}/`;
    }

    /** Normalize a Facebook Page/profile URL (or handle when allowBareHandle is true) to https://www.facebook.com/... */
    function normalizeFacebookUrl(raw, { allowBareHandle = false } = {}) {
        if (!raw || typeof raw !== "string") return "";
        let s = raw.trim().replace(/[\x00-\x1f\x7f]/g, "");
        if (!s || s.length > 350) return "";
        if (allowBareHandle && !/^https?:\/\//i.test(s) && !/(?:facebook\.com|fb\.com|fb\.me)\//i.test(s)) {
            const handle = s.replace(/^@+/, "").replace(/\/+$/, "");
            const low = handle.toLowerCase();
            if (!FB_HANDLE_RE.test(handle) || FB_NON_PROFILE_SEGMENTS.has(low) || SOCIAL_TEMPLATE_HANDLES.has(low)) {
                return "";
            }
            return `https://www.facebook.com/${handle}/`;
        }
        if (!/^https?:\/\//i.test(s)) {
            if (/^(?:(?:www|m|mobile|web|business)\.)?(?:facebook\.com|fb\.com|fb\.me)\//i.test(s)) s = `https://${s}`;
            else return "";
        }
        let u;
        try { u = new URL(s); } catch { return ""; }
        if (u.protocol !== "https:" && u.protocol !== "http:") return "";
        if (!isFacebookHost(u.hostname.toLowerCase())) return "";
        const segs = u.pathname.split("/").filter(Boolean);
        if (!segs.length) return "";
        const first = segs[0].toLowerCase();
        if (first === "profile.php") {
            const id = (u.searchParams.get("id") || "").trim();
            return /^\d{5,22}$/.test(id) ? `https://www.facebook.com/profile.php?id=${id}` : "";
        }
        if (first === "p" && segs[1] && /^[A-Za-z0-9._%-]{3,120}$/.test(segs[1])) {
            const lowSlug = segs[1].toLowerCase();
            if (SOCIAL_TEMPLATE_HANDLES.has(lowSlug)) return "";
            return `https://www.facebook.com/p/${segs[1]}/`;
        }
        if (first === "pages" && segs.length >= 3) {
            if (segs[1].toLowerCase() === "category" && segs.length >= 4 && /^[A-Za-z0-9._%-]{2,120}$/.test(segs[3])) {
                return `https://www.facebook.com/pages/category/${segs[2]}/${segs[3]}/`;
            }
            if (/^[A-Za-z0-9._%-]{2,120}$/.test(segs[1]) && /^\d{5,22}$/.test(segs[2])) {
                return `https://www.facebook.com/pages/${segs[1]}/${segs[2]}/`;
            }
            return "";
        }
        if (first === "people" && segs.length >= 3 && /^[A-Za-z0-9._%-]{2,120}$/.test(segs[1]) && /^\d{5,22}$/.test(segs[2])) {
            return `https://www.facebook.com/people/${segs[1]}/${segs[2]}/`;
        }
        if (first === "pg" && segs[1]) {
            const h = segs[1];
            const low = h.toLowerCase();
            if (!FB_HANDLE_RE.test(h) || FB_NON_PROFILE_SEGMENTS.has(low) || SOCIAL_TEMPLATE_HANDLES.has(low)) return "";
            return `https://www.facebook.com/${h}/`;
        }
        if (/^v\d+(?:\.\d+)?$/i.test(first) || /\.(?:php|js|css|png|jpg|jpeg|svg|ico|xml|html)$/i.test(first)) return "";
        if (FB_NON_PROFILE_SEGMENTS.has(first) || SOCIAL_TEMPLATE_HANDLES.has(first)) return "";
        if (!FB_HANDLE_RE.test(segs[0])) return "";
        return `https://www.facebook.com/${segs[0]}/`;
    }

    /** Classify one or more website URLs into { website, instagram, facebook }. */
    function classifyContactUrls(urls) {
        let website = "";
        let instagram = "";
        let facebook = "";
        for (const raw of Array.isArray(urls) ? urls : [urls]) {
            if (!raw || typeof raw !== "string") continue;
            const ig = normalizeInstagramUrl(raw);
            if (ig) {
                if (!instagram) instagram = ig;
                continue;
            }
            const fb = normalizeFacebookUrl(raw);
            if (fb) {
                if (!facebook) facebook = fb;
                continue;
            }
            const web = sanitizePublicWebUrl(raw);
            if (web && !website) website = web;
        }
        return { website, instagram, facebook };
    }

    /** Extract clean phone, website, Instagram, and Facebook from OpenStreetMap tags. */
    function extractContactsFromOsmTags(tags) {
        if (!tags || typeof tags !== "object") return { phone: "", website: "", instagram: "", facebook: "" };
        const phone = formatPhoneDisplay(
            tags["contact:phone"] || tags.phone || tags["contact:mobile"] || tags.mobile || "",
        );
        const fromUrls = classifyContactUrls([
            tags["contact:website"],
            tags.website,
            tags["contact:url"],
            tags.url,
        ]);
        const instagram = normalizeInstagramUrl(tags["contact:instagram"] || tags.instagram || "", { allowBareHandle: true })
            || fromUrls.instagram;
        const facebook = normalizeFacebookUrl(tags["contact:facebook"] || tags.facebook || "", { allowBareHandle: true })
            || fromUrls.facebook;
        return {
            phone,
            website: fromUrls.website,
            instagram,
            facebook,
        };
    }

    function scoreSocialCandidate(url, placeTokens) {
        if (!placeTokens.length) return 0;
        const low = url.toLowerCase();
        let score = 0;
        for (const tok of placeTokens) {
            if (low.includes(tok)) score += tok.length;
        }
        return score;
    }

    function pickBestSocial(candidates, placeTokens) {
        if (!candidates.length) return "";
        const deduped = [...new Set(candidates)];
        if (deduped.length === 1 || !placeTokens.length) return deduped[0];
        let best = deduped[0];
        let bestScore = scoreSocialCandidate(best, placeTokens);
        for (let i = 1; i < deduped.length; i++) {
            const sc = scoreSocialCandidate(deduped[i], placeTokens);
            if (sc > bestScore) {
                best = deduped[i];
                bestScore = sc;
            }
        }
        return best;
    }

    function collectJsonLdSignals(node, out, depth = 0) {
        if (!node || depth > 6) return;
        if (Array.isArray(node)) {
            for (let i = 0; i < Math.min(node.length, 40); i++) collectJsonLdSignals(node[i], out, depth + 1);
            return;
        }
        if (typeof node !== "object") return;
        const sameAs = node.sameAs;
        if (typeof sameAs === "string") out.sameAs.push(sameAs);
        else if (Array.isArray(sameAs)) {
            for (const s of sameAs.slice(0, 20)) if (typeof s === "string") out.sameAs.push(s);
        }
        const tel = node.telephone;
        if (!out.phone) {
            const rawTel = typeof tel === "string" ? tel : (Array.isArray(tel) && typeof tel[0] === "string" ? tel[0] : "");
            const cleanTel = formatPhoneDisplay(rawTel);
            if (cleanTel) out.phone = cleanTel;
        }
        if (node["@graph"]) collectJsonLdSignals(node["@graph"], out, depth + 1);
        if (node.publisher) collectJsonLdSignals(node.publisher, out, depth + 1);
        if (node.department) collectJsonLdSignals(node.department, out, depth + 1);
        if (node.contactPoint) collectJsonLdSignals(node.contactPoint, out, depth + 1);
    }

    /**
     * Extract official Instagram, Facebook, and fallback phone from bounded HTML (<= 768 KiB).
     * Priority: (1) Schema.org JSON-LD sameAs/telephone, (2) <a>/<link> hrefs, (3) raw/escaped script URLs.
     */
    function extractSocialFromHtml(rawHtml, placeName = "") {
        const html = String(rawHtml || "").slice(0, 786432);
        if (!html) return { instagram: "", facebook: "", phone: "" };
        const placeTokens = clean(placeName)
            .toLowerCase()
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, " ")
            .trim()
            .split(/\s+/)
            .filter((t) => t.length >= 3 && t !== "the" && t !== "and" && t !== "cafe" && t !== "coffee" && t !== "shop" && t !== "store");

        const ldSignals = { sameAs: [], phone: "" };
        const ldRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]{1,65536}?)<\/script>/gi;
        let ldMatch;
        let ldCount = 0;
        while ((ldMatch = ldRe.exec(html)) !== null && ldCount < 16) {
            ldCount += 1;
            try {
                const parsed = JSON.parse(ldMatch[1].trim());
                collectJsonLdSignals(parsed, ldSignals, 0);
            } catch { /* ignore malformed JSON-LD */ }
        }

        const ldIg = [];
        const ldFb = [];
        for (const u of ldSignals.sameAs) {
            const ig = normalizeInstagramUrl(u);
            if (ig) ldIg.push(ig);
            const fb = normalizeFacebookUrl(u);
            if (fb) ldFb.push(fb);
        }

        const linkIg = [];
        const linkFb = [];
        let linkPhone = "";
        const hrefRe = /<(?:a|link)\b[^>]{0,1000}\bhref\s*=\s*(?:"([^"<>]{4,350})"|'([^'<>]{4,350})')/gi;
        let hm;
        let linkCount = 0;
        while ((hm = hrefRe.exec(html)) !== null && linkCount < 1500) {
            linkCount += 1;
            const rawHref = (hm[1] || hm[2] || "").replace(/&amp;/gi, "&").trim();
            if (!rawHref) continue;
            if (!linkPhone && /^tel:/i.test(rawHref)) {
                const p = formatPhoneDisplay(rawHref);
                if (p) linkPhone = p;
                continue;
            }
            const low = rawHref.toLowerCase();
            if (low.includes("instagram.com") || low.includes("instagr.am")) {
                const ig = normalizeInstagramUrl(rawHref);
                if (ig) linkIg.push(ig);
            } else if (low.includes("facebook.com") || low.includes("fb.com") || low.includes("fb.me")) {
                const fb = normalizeFacebookUrl(rawHref);
                if (fb) linkFb.push(fb);
            }
        }

        let instagram = pickBestSocial(ldIg, placeTokens) || pickBestSocial(linkIg, placeTokens);
        let facebook = pickBestSocial(ldFb, placeTokens) || pickBestSocial(linkFb, placeTokens);
        const phone = ldSignals.phone || linkPhone;

        // Tier 3 fallback for SPA/JSON-hydrated pages (Wix/Squarespace/Next.js) where links live in inline JSON.
        if (!instagram || !facebook) {
            const rawIg = [];
            const rawFb = [];
            const rawUrlRe = /https?:(?:\\\/|\\u002[fF]|\/){2}(?:[a-z0-9-]+\.)?(?:instagram\.com|instagr\.am|facebook\.com|fb\.com|fb\.me)(?:\\\/|\\u002[fF]|\/)(?:\\\/|\\u002[fF]|[^\s"'<>\\){}\]]){1,220}/gi;
            let rm;
            let rawCount = 0;
            while ((rm = rawUrlRe.exec(html)) !== null && rawCount < 200) {
                rawCount += 1;
                const candidate = rm[0]
                    .replace(/\\\//g, "/")
                    .replace(/\\u002[fF]/g, "/")
                    .replace(/&amp;/gi, "&");
                if (!instagram) {
                    const ig = normalizeInstagramUrl(candidate);
                    if (ig) rawIg.push(ig);
                }
                if (!facebook) {
                    const fb = normalizeFacebookUrl(candidate);
                    if (fb) rawFb.push(fb);
                }
            }
            if (!instagram) instagram = pickBestSocial(rawIg, placeTokens);
            if (!facebook) facebook = pickBestSocial(rawFb, placeTokens);
        }

        return { instagram, facebook, phone };
    }

    const MATCH_STOP_WORDS = new Set([
        "the", "and", "for", "with", "inc", "llc", "ltd", "corp", "company",
        "cafe", "coffee", "restaurant", "bar", "grill", "kitchen", "pub",
        "shop", "store", "market", "bakery", "deli", "pizza", "bistro",
        "salon", "spa", "hotel", "inn", "house", "club", "center", "centre",
        "street", "avenue", "road", "boulevard", "drive", "lane", "way",
        "suite", "unit", "united", "states", "usa", "north", "south", "east", "west",
    ]);

    function distinctiveTokens(str, minLen = 3) {
        return clean(str)
            .toLowerCase()
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]+/g, " ")
            .trim()
            .split(/\s+/)
            .filter((t) => t.length >= minLen && !MATCH_STOP_WORDS.has(t));
    }

    /**
     * Verify fetched HTML plausibly belongs to the target business before trusting a client-supplied hintUrl.
     * Returns { ok, strong } where `ok` requires name match and `strong` also verifies location/phone/domain.
     */
    function htmlMatchesPlace(rawHtml, { name = "", address = "", phone = "", url = "" } = {}) {
        const html = String(rawHtml || "").slice(0, 786432);
        if (!html) return { ok: false, strong: false };
        const low = html.toLowerCase();
        const nameToks = [...new Set(distinctiveTokens(name, 3))];
        if (!nameToks.length) return { ok: false, strong: false };

        let nameHits = 0;
        for (const tok of nameToks) {
            if (low.includes(tok)) nameHits += 1;
        }
        const neededNameHits = nameToks.length === 1 ? 1 : Math.min(2, nameToks.length);
        const matchesName = nameHits >= neededNameHits;
        if (!matchesName) return { ok: false, strong: false };

        // Check hostname overlap (e.g. pickledattheonion.com or starbucks.com).
        let hostMatch = false;
        try {
            const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
            hostMatch = nameToks.some((t) => t.length >= 4 && host.includes(t));
        } catch { /* ignore */ }

        // Check street/city/postal or phone digits in HTML.
        let locMatch = false;
        const addrStr = clean(address);
        if (addrStr) {
            const zipM = /\b(\d{5})\b/.exec(addrStr);
            if (zipM && low.includes(zipM[1])) locMatch = true;
            if (!locMatch) {
                const addrToks = [...new Set(distinctiveTokens(addrStr, 4))].filter((t) => !/^\d+$/.test(t));
                for (const t of addrToks) {
                    if (low.includes(t)) { locMatch = true; break; }
                }
            }
        }
        if (!locMatch && phone) {
            const digits = String(phone).replace(/\D/g, "");
            const last7 = digits.slice(-7);
            if (last7.length === 7) {
                const formatted7 = `${last7.slice(0, 3)}-${last7.slice(3)}`;
                if (low.includes(last7) || low.includes(formatted7)) locMatch = true;
            }
        }

        return { ok: true, strong: Boolean(locMatch || hostMatch) };
    }

    const FRACTIONAL_OFFSET_TZ = {
        "-210": "America/St_Johns",
        "-150": "America/St_Johns",
        "210": "Asia/Tehran",
        "270": "Asia/Kabul",
        "330": "Asia/Kolkata",
        "345": "Asia/Kathmandu",
        "390": "Asia/Yangon",
        "570": "Australia/Adelaide",
        "630": "Australia/Adelaide",
        "765": "Pacific/Chatham",
        "825": "Pacific/Chatham",
    };

    /** Fixed-offset fallback when only utcOffsetMinutes is known. */
    function offsetToTimeZone(offsetMinutes) {
        const n = Number(offsetMinutes);
        if (!Number.isFinite(n)) return "UTC";
        if (n % 60 !== 0) {
            const mapped = FRACTIONAL_OFFSET_TZ[String(Math.round(n))];
            return mapped && isValidTimeZone(mapped) ? mapped : "UTC";
        }
        const h = n / 60;
        if (h === 0 || h < -12 || h > 14) return "UTC";
        return `Etc/GMT${h > 0 ? "-" : "+"}${Math.abs(h)}`; // Etc/GMT signs are inverted
    }

    function localToday(now, timeZone) {
        let fmt = ymdFmtCache.get(timeZone);
        if (!fmt) {
            fmt = cachePut(ymdFmtCache, timeZone, new Intl.DateTimeFormat("en-US", {
                timeZone, year: "numeric", month: "2-digit", day: "2-digit",
            }));
        }
        const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
        return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day) };
    }

    function parseGmtOffsetMinutes(label) {
        const s = String(label || "").trim();
        if (s === "GMT" || s === "UTC") return 0;
        const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::(\d{2}))?$/.exec(s);
        if (!m) return 0;
        const sign = m[1] === "-" ? -1 : 1;
        return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
    }

    function formatIcsOffset(offsetMin) {
        const sign = offsetMin < 0 ? "-" : "+";
        const abs = Math.abs(offsetMin);
        return `${sign}${pad2(Math.floor(abs / 60))}${pad2(abs % 60)}`;
    }

    function zoneOffsetAt(timeZone, utcMs) {
        let fmt = tzOffsetFmtCache.get(timeZone);
        if (!fmt) {
            fmt = cachePut(tzOffsetFmtCache, timeZone, new Intl.DateTimeFormat("en-US", {
                timeZone, timeZoneName: "shortOffset", year: "numeric", month: "2-digit", day: "2-digit",
                hour: "2-digit", minute: "2-digit", hourCycle: "h23",
            }));
        }
        const parts = fmt.formatToParts(new Date(utcMs));
        const tzPart = parts.find((p) => p.type === "timeZoneName")?.value || "GMT";
        return parseGmtOffsetMinutes(tzPart);
    }

    function zoneShortNameAt(timeZone, utcMs) {
        let fmt = tzShortFmtCache.get(timeZone);
        if (!fmt) {
            fmt = cachePut(tzShortFmtCache, timeZone, new Intl.DateTimeFormat("en-US", {
                timeZone, timeZoneName: "short",
            }));
        }
        const raw = fmt.formatToParts(new Date(utcMs)).find((p) => p.type === "timeZoneName")?.value || "";
        return raw.replace(/[^A-Za-z0-9+:.-]/g, "").slice(0, 12) || "LOCAL";
    }

    function formatWallClockFromUtc(utcMs, offsetMin) {
        const dt = new Date(utcMs + offsetMin * 60000);
        return {
            y: dt.getUTCFullYear(),
            m: dt.getUTCMonth() + 1,
            d: dt.getUTCDate(),
            dow: dt.getUTCDay(),
            h: dt.getUTCHours(),
            mi: dt.getUTCMinutes(),
            stamp: `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}00`,
        };
    }

    function findYearTransitions(timeZone, targetYear) {
        const startMs = Date.UTC(targetYear, 0, 1, 12, 0, 0);
        const endMs = Date.UTC(targetYear + 1, 0, 1, 12, 0, 0);
        const stepMs = 14 * 86400000;
        const samples = [];
        for (let ms = startMs; ms < endMs; ms += stepMs) {
            samples.push({ ms, off: zoneOffsetAt(timeZone, ms) });
        }
        samples.push({ ms: endMs, off: zoneOffsetAt(timeZone, endMs) });

        const transitions = [];
        for (let i = 0; i < samples.length - 1; i++) {
            if (samples[i].off === samples[i + 1].off) continue;
            let lo = samples[i].ms;
            let hi = samples[i + 1].ms;
            const loOff = samples[i].off;
            while (hi - lo > 60000) {
                const mid = lo + Math.floor((hi - lo) / 120000) * 60000;
                if (zoneOffsetAt(timeZone, mid) === loOff) lo = mid;
                else hi = mid;
            }
            const fromOff = zoneOffsetAt(timeZone, hi - 60000);
            const toOff = zoneOffsetAt(timeZone, hi);
            if (fromOff === toOff) continue;
            const onset = formatWallClockFromUtc(hi, fromOff);
            if (onset.y !== targetYear) continue;
            const daysInMo = new Date(Date.UTC(onset.y, onset.m, 0)).getUTCDate();
            const nth = onset.d + 7 > daysInMo ? -1 : Math.ceil(onset.d / 7);
            transitions.push({
                kind: toOff > fromOff ? "DAYLIGHT" : "STANDARD",
                fromOff,
                toOff,
                tzName: zoneShortNameAt(timeZone, hi + 3600000),
                dtstart: onset.stamp,
                rrule: `FREQ=YEARLY;BYMONTH=${onset.m};BYDAY=${nth}${BYDAY[onset.dow]}`,
            });
        }
        return { samples, transitions };
    }

    /** Synthesize a valid RFC 5545 VTIMEZONE block for any IANA zone (handles regular DST, abolished DST, and lunar DST). */
    function buildVtimezone(timeZone, year) {
        if (!timeZone || timeZone === "UTC" || !isValidTimeZone(timeZone)) return [];
        const y = Math.max(1971, Number(year) || new Date().getUTCFullYear());
        const cacheKey = `${timeZone}|${y}`;
        const hit = vtimezoneCache.get(cacheKey);
        if (hit) return hit;

        const cur = findYearTransitions(timeZone, y);
        const next = findYearTransitions(timeZone, y + 1);
        const out = ["BEGIN:VTIMEZONE", `TZID:${timeZone}`];

        if (next.transitions.length === 0) {
            // No recurring future DST (either non-DST zone or zone abolishing DST in `y`, e.g. Yukon/BC/etc.).
            if (cur.transitions.length === 0) {
                const off = cur.samples[0].off;
                const tzName = zoneShortNameAt(timeZone, cur.samples[0].ms);
                out.push(
                    "BEGIN:STANDARD",
                    "DTSTART:19700101T000000",
                    `TZOFFSETFROM:${formatIcsOffset(off)}`,
                    `TZOFFSETTO:${formatIcsOffset(off)}`,
                    `TZNAME:${tzName}`,
                    "END:STANDARD",
                );
            } else {
                const initialOff = cur.samples[0].off;
                out.push(
                    "BEGIN:STANDARD",
                    "DTSTART:19700101T000000",
                    `TZOFFSETFROM:${formatIcsOffset(initialOff)}`,
                    `TZOFFSETTO:${formatIcsOffset(initialOff)}`,
                    `TZNAME:${zoneShortNameAt(timeZone, cur.samples[0].ms)}`,
                    "END:STANDARD",
                );
                for (const tr of cur.transitions) {
                    out.push(
                        `BEGIN:${tr.kind}`,
                        `DTSTART:${tr.dtstart}`,
                        `TZOFFSETFROM:${formatIcsOffset(tr.fromOff)}`,
                        `TZOFFSETTO:${formatIcsOffset(tr.toOff)}`,
                        `TZNAME:${tr.tzName}`,
                        `END:${tr.kind}`,
                    );
                }
            }
        } else if (next.transitions.length === 2 && next.transitions[0].kind !== next.transitions[1].kind) {
            // Standard paired annual DST. Prefer `y - 1` anchor when its transition pair matches `y + 1`
            // so VTIMEZONE DTSTART strictly precedes Jan 1 of `y` (RFC 5545 §3.6.5).
            const prev = findYearTransitions(timeZone, y - 1);
            const samePair = (a, b) => a.length === 2 && b.length === 2 &&
                a[0].kind === b[0].kind && a[1].kind === b[1].kind &&
                a[0].fromOff === b[0].fromOff && a[0].toOff === b[0].toOff &&
                a[1].fromOff === b[1].fromOff && a[1].toOff === b[1].toOff;
            const useTransitions = samePair(prev.transitions, next.transitions)
                ? prev.transitions
                : (samePair(cur.transitions, next.transitions) ? cur.transitions : next.transitions);
            for (const tr of useTransitions) {
                out.push(
                    `BEGIN:${tr.kind}`,
                    `DTSTART:${tr.dtstart}`,
                    `TZOFFSETFROM:${formatIcsOffset(tr.fromOff)}`,
                    `TZOFFSETTO:${formatIcsOffset(tr.toOff)}`,
                    `TZNAME:${tr.tzName}`,
                    `RRULE:${tr.rrule}`,
                    `END:${tr.kind}`,
                );
            }
        } else {
            // Complex / lunar DST (e.g. Ramadan pause in Morocco/Palestine): emit exact non-recurring transitions across y-1..y+1.
            const prev = findYearTransitions(timeZone, y - 1);
            const initialOff = prev.samples[0].off;
            out.push(
                "BEGIN:STANDARD",
                "DTSTART:19700101T000000",
                `TZOFFSETFROM:${formatIcsOffset(initialOff)}`,
                `TZOFFSETTO:${formatIcsOffset(initialOff)}`,
                `TZNAME:${zoneShortNameAt(timeZone, prev.samples[0].ms)}`,
                "END:STANDARD",
            );
            for (const tr of [...prev.transitions, ...cur.transitions, ...next.transitions]) {
                out.push(
                    `BEGIN:${tr.kind}`,
                    `DTSTART:${tr.dtstart}`,
                    `TZOFFSETFROM:${formatIcsOffset(tr.fromOff)}`,
                    `TZOFFSETTO:${formatIcsOffset(tr.toOff)}`,
                    `TZNAME:${tr.tzName}`,
                    `END:${tr.kind}`,
                );
            }
        }

        out.push("END:VTIMEZONE");
        return cachePut(vtimezoneCache, cacheKey, out);
    }

    /** Compact Monday-first summary like "Mon–Fri 9:30 AM–6 PM · Sat 10 AM–5 PM · Sun Closed". */
    function formatCompactWeek(days) {
        if (!Array.isArray(days)) return "";
        const shortDays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        const order = [1, 2, 3, 4, 5, 6, 0];
        const runs = [];
        for (const d of order) {
            const label = formatDay(days[d]);
            const prev = runs[runs.length - 1];
            if (prev && prev.label === label) prev.days.push(d);
            else runs.push({ days: [d], label });
        }
        if (runs.length === 1) {
            if (runs[0].label === "Unknown") return "";
            return `Daily ${runs[0].label}`;
        }
        return runs
            .filter((r) => r.label !== "Unknown")
            .map((r) => {
                const dayStr = r.days.length === 1
                    ? shortDays[r.days[0]]
                    : r.days.length === 2
                        ? `${shortDays[r.days[0]]}, ${shortDays[r.days[1]]}`
                        : `${shortDays[r.days[0]]}–${shortDays[r.days[r.days.length - 1]]}`;
                return `${dayStr} ${r.label}`;
            })
            .join(" · ");
    }

    function pad2(n) {
        return n < 10 ? `0${n}` : `${n}`;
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

    const HOLIDAY_MODES = new Set(["major", "us", "ca", "uk", "eu"]);

    function isHolidayMode(mode) {
        return HOLIDAY_MODES.has(mode);
    }

    /** Anonymous Gregorian algorithm for Easter Sunday (1-based month). */
    function easterSunday(year) {
        const a = year % 19;
        const b = Math.floor(year / 100);
        const c = year % 100;
        const d = Math.floor(b / 4);
        const e = b % 4;
        const f = Math.floor((b + 8) / 25);
        const g = Math.floor((b - f + 1) / 3);
        const h = (19 * a + b - d - g + 15) % 30;
        const i = Math.floor(c / 4);
        const k = c % 4;
        const l = (32 + 2 * e + 2 * i - h - k) % 7;
        const m = Math.floor((a + 11 * h + 22 * l) / 451);
        const month = Math.floor((h + l - 7 * m + 114) / 31);
        const day = ((h + l - 7 * m + 114) % 31) + 1;
        return { y: year, m: month, d: day };
    }

    function shiftHolidayDate(base, offsetDays, name, major = true) {
        const dt = new Date(Date.UTC(base.y, base.m - 1, base.d + offsetDays));
        const y = dt.getUTCFullYear();
        const m = dt.getUTCMonth() + 1;
        const d = dt.getUTCDate();
        return { y, m, d, dow: dt.getUTCDay(), key: dateKey(y, m, d), name, major };
    }

    /** Push a fixed-date holiday plus its Friday/Monday US federal observed day if it falls on a weekend. */
    function fixedUsWithObserved(list, year, month, day, name, major) {
        const literal = fixedHoliday(year, month, day, name, major);
        list.push(literal);
        if (literal.dow === 6) {
            const obs = shiftHolidayDate(literal, -1, `${name} (Observed)`, major);
            if (obs.y === year) list.push(obs);
        } else if (literal.dow === 0) {
            const obs = shiftHolidayDate(literal, 1, `${name} (Observed)`, major);
            if (obs.y === year) list.push(obs);
        }
    }

    /** Push a UK fixed holiday plus substitute weekday(s) when it lands on a weekend. */
    function addUkSubstitute(list, year, month, day, name, takenKeys) {
        const literal = fixedHoliday(year, month, day, name, true);
        list.push(literal);
        takenKeys.add(literal.key);
        if (literal.dow === 6 || literal.dow === 0) {
            let offset = literal.dow === 6 ? 2 : 1;
            let cand = shiftHolidayDate(literal, offset, `${name} (Substitute)`, true);
            while (takenKeys.has(cand.key) || cand.dow === 6 || cand.dow === 0) {
                offset += 1;
                cand = shiftHolidayDate(literal, offset, `${name} (Substitute)`, true);
            }
            if (cand.y === year) {
                list.push(cand);
                takenKeys.add(cand.key);
            }
        }
    }

    /** Last Monday strictly before May 25 (Canada Victoria Day). */
    function victoriaDay(year) {
        const dt = new Date(Date.UTC(year, 4, 24));
        const dow = dt.getUTCDay();
        const d = 24 - ((dow - 1 + 7) % 7);
        return { y: year, m: 5, d, dow: 1, key: dateKey(year, 5, d), name: "Victoria Day", major: true };
    }

    /** Deduplicate holidays by date key (keeping the first entry if two coincide) and sort chronologically. */
    function finalizeHolidayList(raw) {
        const seen = new Set();
        const out = [];
        for (const h of raw) {
            if (seen.has(h.key)) continue;
            seen.add(h.key);
            out.push(h);
        }
        return out.sort((a, b) => a.key.localeCompare(b.key));
    }

    /** Holidays for a calendar year (cached). mode: "major" | "us" | "ca" | "uk" | "eu". */
    function holidaysForYear(year, mode = "us") {
        if (!isHolidayMode(mode)) return [];
        const cacheKey = `${year}|${mode}`;
        const hit = holidayYearCache.get(cacheKey);
        if (hit) return hit;

        const list = [];
        if (mode === "major" || mode === "us") {
            fixedUsWithObserved(list, year, 1, 1, "New Year's Day", true);
            // If next year's Jan 1 is a Saturday, Dec 31 of `year` is the federal observed New Year's Day.
            if (new Date(Date.UTC(year + 1, 0, 1)).getUTCDay() === 6) {
                list.push(fixedHoliday(year, 12, 31, "New Year's Day (Observed)", true));
            }
            list.push(
                { ...nthWeekdayOfMonth(year, 1, 1, 3), name: "Martin Luther King Jr. Day", major: false },
                { ...nthWeekdayOfMonth(year, 2, 1, 3), name: "Presidents' Day", major: false },
                { ...nthWeekdayOfMonth(year, 5, 1, -1), name: "Memorial Day", major: true },
            );
            fixedUsWithObserved(list, year, 6, 19, "Juneteenth", false);
            fixedUsWithObserved(list, year, 7, 4, "Independence Day", true);
            list.push(
                { ...nthWeekdayOfMonth(year, 9, 1, 1), name: "Labor Day", major: true },
                { ...nthWeekdayOfMonth(year, 10, 1, 2), name: "Columbus Day", major: false },
            );
            fixedUsWithObserved(list, year, 11, 11, "Veterans Day", false);
            list.push({ ...nthWeekdayOfMonth(year, 11, 4, 4), name: "Thanksgiving Day", major: true });
            fixedUsWithObserved(list, year, 12, 25, "Christmas Day", true);
            const filtered = mode === "major" ? list.filter((h) => h.major) : list;
            return cachePut(holidayYearCache, cacheKey, finalizeHolidayList(filtered));
        }

        const easter = easterSunday(year);
        if (mode === "ca") {
            list.push(
                fixedHoliday(year, 1, 1, "New Year's Day", true),
                shiftHolidayDate(easter, -2, "Good Friday", true),
                victoriaDay(year),
                fixedHoliday(year, 7, 1, "Canada Day", true),
                { ...nthWeekdayOfMonth(year, 9, 1, 1), name: "Labour Day", major: true },
                fixedHoliday(year, 9, 30, "Truth & Reconciliation Day", true),
                { ...nthWeekdayOfMonth(year, 10, 1, 2), name: "Thanksgiving", major: true },
                fixedHoliday(year, 11, 11, "Remembrance Day", true),
                fixedHoliday(year, 12, 25, "Christmas Day", true),
            );
            return cachePut(holidayYearCache, cacheKey, finalizeHolidayList(list));
        }

        if (mode === "uk") {
            const taken = new Set([dateKey(year, 12, 25), dateKey(year, 12, 26)]);
            addUkSubstitute(list, year, 1, 1, "New Year's Day", taken);
            const gf = shiftHolidayDate(easter, -2, "Good Friday", true);
            const em = shiftHolidayDate(easter, 1, "Easter Monday", true);
            list.push(
                gf,
                em,
                { ...nthWeekdayOfMonth(year, 5, 1, 1), name: "Early May Bank Holiday", major: true },
                { ...nthWeekdayOfMonth(year, 5, 1, -1), name: "Spring Bank Holiday", major: true },
                { ...nthWeekdayOfMonth(year, 8, 1, -1), name: "Summer Bank Holiday", major: true },
            );
            addUkSubstitute(list, year, 12, 25, "Christmas Day", taken);
            addUkSubstitute(list, year, 12, 26, "Boxing Day", taken);
            return cachePut(holidayYearCache, cacheKey, finalizeHolidayList(list));
        }

        // "eu": widely observed European public holidays
        list.push(
            fixedHoliday(year, 1, 1, "New Year's Day", true),
            shiftHolidayDate(easter, -2, "Good Friday", true),
            shiftHolidayDate(easter, 1, "Easter Monday", true),
            fixedHoliday(year, 5, 1, "Labour Day", true),
            shiftHolidayDate(easter, 39, "Ascension Day", true),
            shiftHolidayDate(easter, 50, "Whit Monday", true),
            fixedHoliday(year, 12, 25, "Christmas Day", true),
            fixedHoliday(year, 12, 26, "St. Stephen's Day", true),
        );
        return cachePut(holidayYearCache, cacheKey, finalizeHolidayList(list));
    }

    /** Backwards-compatible alias for US holidays (returns 6 major or 11 federal + observed weekend dates). */
    function usHolidaysForYear(year, mode = "us") {
        return holidaysForYear(year, mode);
    }

    /** Upcoming holidays between startDate (inclusive) and startDate + daysAhead. */
    function upcomingHolidays(startDate, daysAhead = 400, mode = "us") {
        if (!isHolidayMode(mode)) return [];
        const startMs = Date.UTC(startDate.y, startDate.m - 1, startDate.d);
        const endMs = startMs + daysAhead * 86400000;
        const years = [startDate.y, startDate.y + 1, startDate.y + 2];
        const out = [];
        for (const yr of years) {
            for (const h of holidaysForYear(yr, mode)) {
                const ms = Date.UTC(h.y, h.m - 1, h.d);
                if (ms >= startMs && ms <= endMs) out.push(h);
            }
        }
        return out;
    }

    /** Look up a holiday by "YYYY-MM-DD" date key. */
    function holidayOnDateKey(key, mode = "us") {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ""));
        if (!m || !isHolidayMode(mode)) return null;
        return holidaysForYear(Number(m[1]), mode).find((h) => h.key === key) || null;
    }

    function icsDate(date, offsetDays = 0) {
        const dt = new Date(Date.UTC(date.y, date.m - 1, date.d + offsetDays));
        return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`;
    }

    function icsLocal(date, minutes) {
        const dt = new Date(Date.UTC(date.y, date.m - 1, date.d) + minutes * 60000);
        return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}` +
            `T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}00`;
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

    const ASCII_LINE_RE = /^[\x20-\x7e]*$/;

    function utf8ByteLength(str) {
        let bytes = 0;
        for (let i = 0; i < str.length; i++) {
            const code = str.charCodeAt(i);
            if (code < 0x80) bytes += 1;
            else if (code < 0x800) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i += 1; }
            else bytes += 3;
        }
        return bytes;
    }

    /** Fold lines at 75 octets (RFC 5545 §3.1) without splitting UTF-8 characters or per-char concat. */
    function foldLine(line) {
        const len = line.length;
        if (len <= 75 && ASCII_LINE_RE.test(line)) return line;
        if (ASCII_LINE_RE.test(line)) {
            const out = [line.slice(0, 75)];
            for (let i = 75; i < len; i += 74) out.push(line.slice(i, i + 74));
            return out.join("\r\n ");
        }
        if (utf8ByteLength(line) <= 75) return line;
        const out = [];
        let start = 0;
        let bytes = 0;
        let limit = 75;
        for (let i = 0; i < len; ) {
            const code = line.charCodeAt(i);
            let step = 1;
            let n;
            if (code < 0x80) n = 1;
            else if (code < 0x800) n = 2;
            else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) { n = 4; step = 2; }
            else n = 3;
            if (bytes + n > limit) {
                out.push(line.slice(start, i));
                start = i;
                bytes = 0;
                limit = 74; // continuation lines start with a space
            }
            bytes += n;
            i += step;
        }
        if (start < len) out.push(line.slice(start));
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

    function escapeParam(value) {
        return clean(value).replace(/"/g, "'").replace(/[\r\n]/g, " ").slice(0, 200);
    }

    const US_TZ_RE = /^(?:America\/(?:New_York|Detroit|Kentucky\/|Indiana\/|Chicago|Menominee|North_Dakota\/|Denver|Boise|Phoenix|Los_Angeles|Anchorage|Juneau|Sitka|Metlakatla|Yakutat|Nome|Adak)|Pacific\/Honolulu|US\/)/;
    const CA_TZ_RE = /^(?:America\/(?:Toronto|Vancouver|Edmonton|Winnipeg|Halifax|St_Johns|Regina|Moncton|Glace_Bay|Goose_Bay|Blanc-Sablon|Thunder_Bay|Nipigon|Rainy_River|Atikokan|Iqaluit|Pangnirtung|Rankin_Inlet|Resolute|Yellowknife|Inuvik|Cambridge_Bay|Swift_Current|Dawson_Creek|Fort_Nelson|Creston|Whitehorse|Dawson)|Canada\/)/;
    const UK_TZ_RE = /^(?:Europe\/London|Europe\/Belfast|Europe\/Guernsey|Europe\/Jersey|Europe\/Isle_of_Man|GB)$/;

    /** Infer a matching regional holiday preset ("us" | "ca" | "uk" | "eu" | "") from timeZone or address. */
    function inferHolidayMode(timeZone, address = "") {
        const tz = String(timeZone || "").trim();
        if (UK_TZ_RE.test(tz)) return "uk";
        if (CA_TZ_RE.test(tz)) return "ca";
        if (US_TZ_RE.test(tz)) return "us";
        if (tz.startsWith("Europe/")) return "eu";
        const addr = String(address || "");
        if (/\b(?:United Kingdom|England|Scotland|Wales|Northern Ireland)\b/i.test(addr)) return "uk";
        if (/\bCanada\b/i.test(addr)) return "ca";
        if (/\b(?:United States|USA)\b/i.test(addr) || /,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/.test(addr)) return "us";
        return "";
    }

    function formatIcsDuration(minutes) {
        const m = Math.max(1, Math.round(minutes));
        const h = Math.floor(m / 60);
        const rem = m % 60;
        if (h && rem) return `PT${h}H${rem}M`;
        if (h) return `PT${h}H`;
        return `PT${rem}M`;
    }

    function preparePlaceMeta(opts, now, timeZone, today) {
        const name = clean(opts.name).slice(0, 160) || "Place";
        const address = clean(opts.address).slice(0, 240);
        const safeUrl = sanitizeHttpsUrl(opts.url);
        const safeSiteUrl = sanitizeHttpsUrl(opts.siteUrl);
        const safePhone = formatPhoneDisplay(opts.phone);
        const safeWebsite = sanitizePublicWebUrl(opts.website);
        const safeInstagram = normalizeInstagramUrl(opts.instagram);
        const safeFacebook = normalizeFacebookUrl(opts.facebook);
        const hasFeed = Boolean(sanitizeHttpsUrl(opts.feedUrl));
        const lat = Number(opts.lat);
        const lng = Number(opts.lng);
        const hasGeo = opts.lat !== null && opts.lat !== undefined && opts.lat !== "" &&
            opts.lng !== null && opts.lng !== undefined && opts.lng !== "" &&
            Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
        const appleMapsUrl = hasGeo
            ? `https://maps.apple.com/?ll=${lat.toFixed(6)},${lng.toFixed(6)}&q=${encodeURIComponent(name)}`
            : "";
        const key = String(opts.key || `${name}|${address}`);
        const asOf = `${today.y}-${pad2(today.m)}-${pad2(today.d)}`;

        const hasOsmPh = Array.isArray(opts.publicHoliday);
        const rawHolidayOpt = opts.holidays === undefined ? "" : String(opts.holidays);
        const inferredMode = inferHolidayMode(timeZone, address);
        const holidayMode = rawHolidayOpt === "none"
            ? ""
            : (isHolidayMode(rawHolidayOpt)
                ? rawHolidayOpt
                : (hasOsmPh ? inferredMode : ""));
        // Keep OSM modified public-holiday hours when present (even if user explicitly chose a regional calendar).
        const holidayRanges = hasOsmPh && opts.publicHoliday.length > 0 && rawHolidayOpt !== "none"
            ? opts.publicHoliday
            : [];
        const yearStart = { y: today.y, m: 1, d: 1 };
        const daysFromJan1 = Math.ceil((Date.UTC(today.y, today.m - 1, today.d) - Date.UTC(today.y, 0, 1)) / 86400000);
        const holidaysList = holidayMode ? upcomingHolidays(yearStart, daysFromJan1 + 400, holidayMode) : [];

        const holidayNotes = {
            major: "Holidays: Excludes 6 major US holidays (plus observed weekend dates). Holiday hours vary — check before going.",
            us: hasOsmPh && !rawHolidayOpt
                ? "Holidays: Applies OpenStreetMap public-holiday rules on US federal holidays (plus observed dates). Check before going."
                : "Holidays: Excludes 11 US federal holidays (plus observed weekend dates). Holiday hours vary — check before going.",
            ca: "Holidays: Excludes Canada statutory holidays. Provincial and holiday weekend hours may differ — check before going.",
            uk: "Holidays: Excludes UK bank holidays (including substitute weekdays). Check local holiday hours before going.",
            eu: "Holidays: Excludes major EU public holidays. Local holiday hours may differ — check before going.",
        };

        let holidayPolicyNote;
        if (holidayMode && holidayRanges.length > 0) {
            holidayPolicyNote = `Holidays: Modified public holiday hours (${formatDay(holidayRanges)}) on public holidays. Double-check holiday weekend hours before going.`;
        } else if (holidayNotes[holidayMode]) {
            holidayPolicyNote = holidayNotes[holidayMode];
        } else {
            holidayPolicyNote = "Holidays: Regular weekly hours only — holiday and long-weekend hours may differ. Check before going.";
        }
        if (holidayMode && !hasFeed) {
            holidayPolicyNote += " Downloaded files include ~13 months of holiday dates; subscribe via feed URL for automatic yearly updates.";
        }

        const contactLines = [
            ...(safePhone ? [`Phone: ${safePhone}`] : []),
            ...(safeInstagram ? [`Instagram: ${safeInstagram}`] : []),
            ...(safeFacebook ? [`Facebook: ${safeFacebook}`] : []),
            ...(safeWebsite ? [`Website: ${safeWebsite}`] : []),
        ];
        const weekLines = formatWeek(opts.days);
        const escapedDescTail = escapeText([
            "Shown as Free on your calendar (does not block your schedule).",
            "",
            `Weekly hours (as of ${asOf}):`,
            ...weekLines,
            "",
            holidayPolicyNote,
            ...(contactLines.length ? ["", ...contactLines] : []),
            ...(appleMapsUrl || safeUrl || safeSiteUrl ? [""] : []),
            ...(appleMapsUrl ? [`Apple Maps: ${appleMapsUrl}`] : []),
            ...(safeUrl ? [`Google Maps: ${safeUrl}`] : []),
            ...(safeSiteUrl ? [`View or share calendar: ${safeSiteUrl}`] : []),
        ].join("\n"));

        return {
            name,
            address,
            escapedLocation: address ? `LOCATION:${escapeText(address)}` : "",
            geoLine: hasGeo ? `GEO:${lat.toFixed(6)};${lng.toFixed(6)}` : "",
            structuredLoc: hasGeo
                ? `X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS="${escapeParam(address || name)}";X-APPLE-RADIUS=72;X-TITLE="${escapeParam(name)}":geo:${lat.toFixed(6)},${lng.toFixed(6)}`
                : "",
            safeUrl,
            urlLine: safeUrl ? `URL:${safeUrl}` : "",
            uidHash: hash(key),
            holidayPolicyNote,
            holidayRanges,
            holidaysList,
            escapedDescTail,
        };
    }

    /** Append all VEVENT lines for one place directly into `lines` (no double folding or regex scraping). */
    function appendPlaceEventLines(opts, { timeZone, today, dtstamp, emitEmptyNotice = true }, lines) {
        const meta = preparePlaceMeta(opts, null, timeZone, today);
        const yearStartMs = Date.UTC(today.y, 0, 1);
        const yearStartDow = new Date(yearStartMs).getUTCDay();
        const todayMs = Date.UTC(today.y, today.m - 1, today.d);

        const appendEventLocationAndMeta = (headline, isAllDay = false) => {
            if (meta.escapedLocation) lines.push(meta.escapedLocation);
            if (meta.geoLine) lines.push(meta.geoLine, meta.structuredLoc);
            lines.push(
                `DESCRIPTION:${escapeText(headline)}\\n${meta.escapedDescTail}`,
                "CATEGORIES:Opening Hours",
                "STATUS:CONFIRMED",
            );
            if (meta.urlLine) lines.push(meta.urlLine);
            if (isAllDay) lines.push("X-MICROSOFT-CDO-ALLDAYEVENT:TRUE");
            lines.push("X-MICROSOFT-CDO-BUSYSTATUS:FREE", "TRANSP:TRANSPARENT", "END:VEVENT");
        };

        const groups = groupWeek(opts.days);
        const excludedKeys = meta.holidaysList.length ? new Set(meta.holidaysList.map((h) => h.key)) : null;
        const openWeekdays = new Set();
        let eventCount = 0;
        const regularHeadline = `${meta.name} — Opening hours`;

        for (const g of groups) {
            eventCount += 1;
            for (const d of g.days) openWeekdays.add(d);
            // Anchor DTSTART stably to the first non-excluded matching weekday in today's year so:
            // (1) UID + DTSTART stay stable across refreshes, (2) active overnight shifts are included,
            // (3) early January never collides with a spring-forward/fall-back DST instant.
            let offset = 0;
            let baseMs = yearStartMs;
            while (offset < 370) {
                const candDow = (yearStartDow + offset) % 7;
                if (g.days.includes(candDow)) {
                    baseMs = yearStartMs + offset * 86400000;
                    if (!excludedKeys) break;
                    const dt = new Date(baseMs);
                    const candKey = dateKey(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
                    if (!excludedKeys.has(candKey)) break;
                }
                offset += 1;
            }
            const baseDt = new Date(baseMs);
            const base = { y: baseDt.getUTCFullYear(), m: baseDt.getUTCMonth() + 1, d: baseDt.getUTCDate() };
            const byday = g.days.map((d) => BYDAY[d]).join(",");
            const summaryLabel = g.start === 0 && g.end === 1440 ? `${meta.name} (Open 24h)` : `${meta.name} (Open)`;
            const durProp = `DURATION:${formatIcsDuration(g.end - g.start)}`;
            lines.push(
                "BEGIN:VEVENT",
                `UID:${meta.uidHash}-${byday.replace(/,/g, "")}-${g.start}-${g.end}@9-5.app`,
                `DTSTAMP:${dtstamp}`,
                "SEQUENCE:1",
                icsDateTimeProp("DTSTART", timeZone, base, g.start),
                durProp,
                `RRULE:FREQ=WEEKLY;BYDAY=${byday}`,
            );
            for (const h of meta.holidaysList) {
                if (g.days.includes(h.dow) && Date.UTC(h.y, h.m - 1, h.d) > baseMs) {
                    lines.push(icsDateTimeProp("EXDATE", timeZone, h, g.start));
                }
            }
            lines.push(`SUMMARY:${escapeText(summaryLabel)}`);
            appendEventLocationAndMeta(regularHeadline, false);
        }

        // Emit explicit holiday exceptions (either all-day Closed notice or modified holiday hours)
        // for holidays from yesterday onward (avoiding past-year clutter while covering today & next 400 days).
        const noticeCutoffMs = todayMs - 86400000;
        for (const h of meta.holidaysList) {
            if (Date.UTC(h.y, h.m - 1, h.d) < noticeCutoffMs) continue;
            if (meta.holidayRanges.length > 0) {
                for (const r of meta.holidayRanges) {
                    eventCount += 1;
                    lines.push(
                        "BEGIN:VEVENT",
                        `UID:${meta.uidHash}-hol-${h.key}-${r.start}-${r.end}@9-5.app`,
                        `DTSTAMP:${dtstamp}`,
                        icsDateTimeProp("DTSTART", timeZone, h, r.start),
                        icsDateTimeProp("DTEND", timeZone, h, r.end),
                        `SUMMARY:${escapeText(`${meta.name} — Holiday Hours (${h.name})`)}`,
                    );
                    appendEventLocationAndMeta(`${meta.name} — Holiday hours for ${h.name} (${formatDay([r])})`, false);
                }
            } else if (openWeekdays.has(h.dow)) {
                eventCount += 1;
                lines.push(
                    "BEGIN:VEVENT",
                    `UID:${meta.uidHash}-hol-${h.key}-closed@9-5.app`,
                    `DTSTAMP:${dtstamp}`,
                    `DTSTART;VALUE=DATE:${icsDate(h, 0)}`,
                    `DTEND;VALUE=DATE:${icsDate(h, 1)}`,
                    `SUMMARY:${escapeText(`${meta.name} — Holiday (${h.name})`)}`,
                );
                appendEventLocationAndMeta(`${meta.name} — Excluded for ${h.name} (check holiday hours before going)`, true);
            }
        }

        // RFC 5545 §3.6 requires at least one component inside VCALENDAR. If a place has no open hours
        // (e.g. a subscribed business later closed), emit a single Free notice so clients refresh cleanly.
        if (eventCount === 0 && emitEmptyNotice) {
            eventCount = 1;
            lines.push(
                "BEGIN:VEVENT",
                `UID:${meta.uidHash}-no-hours@9-5.app`,
                `DTSTAMP:${dtstamp}`,
                `DTSTART;VALUE=DATE:${icsDate(today, 0)}`,
                `DTEND;VALUE=DATE:${icsDate(today, 1)}`,
                `SUMMARY:${escapeText(`${meta.name} — Hours Not Listed`)}`,
            );
            appendEventLocationAndMeta(`${meta.name} — No opening hours currently listed`, true);
        }

        return { meta, eventCount };
    }

    /**
     * Build an .ics calendar with one weekly recurring event per group of
     * identical opening ranges, plus optional holiday exclusions/overrides,
     * RFC 5545 VTIMEZONE, RFC 7986 calendar metadata/color, and Apple Maps GEO metadata.
     * opts: { name, address, url, siteUrl, feedUrl, lat, lng, days, timeZone, key, now, refresh, holidays, publicHoliday, calName }
     */
    function buildIcs(opts) {
        const timeZone = isValidTimeZone(opts.timeZone) ? opts.timeZone : "UTC";
        const now = opts.now || new Date();
        const today = localToday(now, timeZone);
        const dtstamp = icsUtc(now);
        const safeFeedUrl = sanitizeHttpsUrl(opts.feedUrl);
        const eventLines = [];
        const { meta } = appendPlaceEventLines(opts, { timeZone, today, dtstamp, emitEmptyNotice: true }, eventLines);

        const compactSummary = formatCompactWeek(opts.days);
        const calDesc = `${meta.name} opening hours${compactSummary ? ` (${compactSummary})` : ""} — shown as Free. ${meta.holidayPolicyNote}`;
        const calName = escapeText(clean(opts.calName).slice(0, 120) || `${meta.name} — Hours`);

        const lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//9-5.app//9-5//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            `NAME:${calName}`,
            `X-WR-CALNAME:${calName}`,
            `DESCRIPTION:${escapeText(calDesc)}`,
            `X-WR-CALDESC:${escapeText(calDesc)}`,
            `X-WR-TIMEZONE:${timeZone}`,
            "COLOR:seagreen",
            "X-APPLE-CALENDAR-COLOR:#2D6A4F",
        ];
        if (safeFeedUrl) lines.push(`SOURCE;VALUE=URI:${safeFeedUrl}`);
        if (opts.refresh && REFRESH_RE.test(opts.refresh)) {
            lines.push(`REFRESH-INTERVAL;VALUE=DURATION:${opts.refresh}`, `X-PUBLISHED-TTL:${opts.refresh}`);
        }
        const vtzLines = buildVtimezone(timeZone, today.y);
        if (vtzLines.length) lines.push(...vtzLines);
        lines.push(...eventLines, "END:VCALENDAR");
        return lines.map(foldLine).join("\r\n") + "\r\n";
    }

    /**
     * Build a single combined RFC 5545 .ics calendar for multiple places (up to 8).
     * Deduplicates VTIMEZONE blocks across places and emits VEVENTs directly with a single fold pass.
     */
    function buildBundleIcs(opts) {
        const places = Array.isArray(opts.places) ? opts.places.slice(0, 8) : [];
        if (places.length === 1) {
            const p = places[0];
            return buildIcs({
                ...p,
                calName: clean(opts.name).slice(0, 120) || undefined,
                timeZone: isValidTimeZone(p.timeZone) ? p.timeZone : opts.timeZone,
                siteUrl: opts.siteUrl || p.siteUrl,
                feedUrl: opts.feedUrl,
                now: opts.now,
                refresh: opts.refresh,
                holidays: opts.holidays,
            });
        }
        const now = opts.now || new Date();
        const dtstamp = icsUtc(now);
        const calLabel = clean(opts.name).slice(0, 120) || (places.length ? `9–5 — Saved Places (${places.length})` : "9–5 — Saved Places");
        const primaryTz = places.map((p) => (isValidTimeZone(p.timeZone) ? p.timeZone : "")).find(Boolean)
            || (isValidTimeZone(opts.timeZone) ? opts.timeZone : "UTC");
        const safeFeedUrl = sanitizeHttpsUrl(opts.feedUrl);
        const placeNames = places.map((p) => clean(p.name)).filter(Boolean);
        const calDesc = `Opening hours for ${placeNames.join(", ") || "saved places"} (shown as Free).`;

        const lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//9-5.app//9-5//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            `NAME:${escapeText(calLabel)}`,
            `X-WR-CALNAME:${escapeText(calLabel)}`,
            `DESCRIPTION:${escapeText(calDesc)}`,
            `X-WR-CALDESC:${escapeText(calDesc)}`,
            `X-WR-TIMEZONE:${primaryTz}`,
            "COLOR:seagreen",
            "X-APPLE-CALENDAR-COLOR:#2D6A4F",
        ];
        if (safeFeedUrl) lines.push(`SOURCE;VALUE=URI:${safeFeedUrl}`);
        if (opts.refresh && REFRESH_RE.test(opts.refresh)) {
            lines.push(`REFRESH-INTERVAL;VALUE=DURATION:${opts.refresh}`, `X-PUBLISHED-TTL:${opts.refresh}`);
        }

        const seenTz = new Set();
        const todayByTz = new Map();
        const eventsOut = [];

        for (const p of places) {
            const tz = isValidTimeZone(p.timeZone) ? p.timeZone : primaryTz;
            let today = todayByTz.get(tz);
            if (!today) {
                today = localToday(now, tz);
                todayByTz.set(tz, today);
            }
            if (tz !== "UTC" && !seenTz.has(tz)) {
                seenTz.add(tz);
                lines.push(...buildVtimezone(tz, today.y));
            }
            appendPlaceEventLines(
                { ...p, siteUrl: opts.siteUrl || p.siteUrl, feedUrl: opts.feedUrl, holidays: opts.holidays },
                { timeZone: tz, today, dtstamp, emitEmptyNotice: true },
                eventsOut,
            );
        }

        if (eventsOut.length === 0) {
            return buildIcs({
                name: calLabel,
                days: new Array(7).fill(undefined),
                timeZone: primaryTz,
                siteUrl: opts.siteUrl,
                feedUrl: opts.feedUrl,
                now,
                refresh: opts.refresh,
            });
        }

        lines.push(...eventsOut, "END:VCALENDAR");
        return lines.map(foldLine).join("\r\n") + "\r\n";
    }

    return {
        DAY_NAMES,
        clean,
        isValidFeedId,
        sourceForPlaceId,
        parseBundleIds,
        googleSearchUrl,
        sitePlaceUrl,
        inferHolidayMode,
        hasOpenHours,
        parseDayHours,
        parseWeek,
        periodsToDays,
        parseOsmOpeningHours,
        parseOsmOpeningHoursFull,
        formatOsmAddress,
        groupWeek,
        formatMinutes,
        formatDay,
        formatWeek,
        formatCompactWeek,
        buildVtimezone,
        isValidTimeZone,
        sanitizeHttpsUrl,
        sanitizePublicWebUrl,
        sanitizePhone,
        sanitizeTelHref,
        formatPhoneDisplay,
        normalizeInstagramUrl,
        normalizeFacebookUrl,
        classifyContactUrls,
        extractContactsFromOsmTags,
        extractSocialFromHtml,
        htmlMatchesPlace,
        offsetToTimeZone,
        isHolidayMode,
        holidaysForYear,
        usHolidaysForYear,
        upcomingHolidays,
        holidayOnDateKey,
        buildIcs,
        buildBundleIcs,
        slugify,
        hash,
    };
});
