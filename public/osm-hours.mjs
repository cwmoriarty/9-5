// Pure parser for OpenStreetMap `opening_hours` tags.
// Outputs the same `days` model as hourscal.js: Array(7), index 0 = Sunday,
// entries are undefined (unknown) | [] (closed) | [{start, end}] (minutes from midnight).
//
// Returns null if the tag is missing or uses complex rules (seasonal months,
// "by appointment", sunrise/sunset, etc.) so the caller can fall back to Google Places.

const DAY_MAP = { su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6 };
const DAY_TOKEN = "(?:mo|tu|we|th|fr|sa|su)";
const DAY_SPEC_RE = new RegExp(`^(${DAY_TOKEN}(?:\\s*-\\s*${DAY_TOKEN})?(?:\\s*,\\s*${DAY_TOKEN}(?:\\s*-\\s*${DAY_TOKEN})?)*)\\s+(.+)$`, "i");
const RANGE_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
const MONTH_OR_COMPLEX_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sunrise|sunset|dawn|dusk|week|easter|sh)\b/i;

function expandDaySpec(spec) {
    const out = new Set();
    for (const part of spec.toLowerCase().split(",")) {
        const trimmed = part.trim();
        if (trimmed.includes("-")) {
            const [a, b] = trimmed.split("-").map((s) => DAY_MAP[s.trim()]);
            if (a === undefined || b === undefined) return null;
            let d = a;
            for (let i = 0; i < 7; i++) {
                out.add(d);
                if (d === b) break;
                d = (d + 1) % 7;
            }
        } else {
            const d = DAY_MAP[trimmed];
            if (d === undefined) return null;
            out.add(d);
        }
    }
    return [...out];
}

function parseTimeRanges(str) {
    const t = str.trim().toLowerCase();
    if (t === "off" || t === "closed") return [];
    if (t === "open" || t === "24/7" || t === "00:00-24:00") return [{ start: 0, end: 1440 }];
    const ranges = [];
    for (const seg of t.split(",")) {
        const m = RANGE_RE.exec(seg.trim());
        if (!m) return null;
        const sh = Number(m[1]);
        const sm = Number(m[2]);
        const eh = Number(m[3]);
        const em = Number(m[4]);
        if (sh > 24 || sm > 59 || eh > 29 || em > 59) return null;
        const start = sh * 60 + sm;
        let end = eh * 60 + em;
        if (end <= start) end += 1440;
        ranges.push({ start, end });
    }
    return ranges.length ? ranges : null;
}

/**
 * Parse an OSM opening_hours string into { days, found } or null if unsupported.
 */
export function parseOsmHours(raw) {
    if (!raw || typeof raw !== "string") return null;
    // Strip quoted comments like "by appointment" -> if anything quoted remains, bail out
    if (/"/.test(raw)) return null;
    const cleaned = raw.replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, " ").trim();
    if (!cleaned || MONTH_OR_COMPLEX_RE.test(cleaned)) return null;

    if (/^24\/7$/i.test(cleaned)) {
        return { days: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]), found: 7, publicHoliday: undefined };
    }

    const days = Array.from({ length: 7 }, () => undefined);
    let publicHoliday = undefined;
    let parsedAny = false;

    for (const rawClause of cleaned.split(";")) {
        const clause = rawClause.trim();
        if (!clause) continue;
        const phOnly = /^ph\s+(.+)$/i.exec(clause);
        if (phOnly) {
            const phRanges = parseTimeRanges(phOnly[1]);
            if (phRanges !== null) publicHoliday = phRanges.map((r) => ({ ...r }));
            continue;
        }
        if (/^ph$/i.test(clause)) continue;

        const hasPh = /\bph\b/i.test(clause);
        // Strip leading "PH," or ",PH" attached to day lists (e.g. "Su,PH off" -> "Su off").
        const withoutPh = clause.replace(/\bph\s*,\s*/gi, "").replace(/\s*,\s*ph\b/gi, "").trim();

        const dayMatch = DAY_SPEC_RE.exec(withoutPh);
        if (dayMatch) {
            const targetDays = expandDaySpec(dayMatch[1]);
            const ranges = parseTimeRanges(dayMatch[2]);
            if (!targetDays || ranges === null) return null;
            for (const d of targetDays) days[d] = ranges.map((r) => ({ ...r }));
            if (hasPh) publicHoliday = ranges.map((r) => ({ ...r }));
            parsedAny = true;
            continue;
        }

        // Bare time range applies to all 7 days (e.g. "09:00-17:00")
        const bareRanges = parseTimeRanges(withoutPh);
        if (bareRanges !== null) {
            for (let d = 0; d < 7; d++) days[d] = bareRanges.map((r) => ({ ...r }));
            parsedAny = true;
            continue;
        }

        return null;
    }

    if (!parsedAny) return null;

    // In OSM, days omitted from a weekly spec (e.g. "Mo-Fr 09:00-17:00") are closed.
    let found = 0;
    for (let d = 0; d < 7; d++) {
        if (days[d] === undefined) days[d] = [];
        else found += 1;
    }
    return { days, found, publicHoliday };
}

/** Format an OSM element's address tags into a single readable line. */
export function formatOsmAddress(tags = {}) {
    const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
    const cityState = [tags["addr:city"], tags["addr:state"]].filter(Boolean).join(", ");
    const tail = [cityState, tags["addr:postcode"]].filter(Boolean).join(" ");
    return [street, tail].filter(Boolean).join(", ");
}
