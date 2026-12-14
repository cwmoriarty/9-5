"use strict";
/*
 * Multi-provider helpers for 9–5:
 *   - parseOsmOpeningHours(raw): OpenStreetMap opening_hours -> days[7]
 *   - parseHereOpeningHours(openingHours): HERE v7 openingHours[].structured -> days[7]
 *   - signMapKitToken(opts): ES256 JWT for Apple MapKit JS using built-in node:crypto
 */
const crypto = require("node:crypto");

const OSM_DAY_MAP = { su: 0, mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6 };
const BYDAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const DAY_TOKEN = "(?:mo|tu|we|th|fr|sa|su)";
const DAY_SPEC_RE = new RegExp(
    `^(${DAY_TOKEN}(?:\\s*-\\s*${DAY_TOKEN})?(?:\\s*,\\s*${DAY_TOKEN}(?:\\s*-\\s*${DAY_TOKEN})?)*)\\s+(.+)$`,
    "i",
);
const RANGE_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
const MONTH_OR_COMPLEX_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sunrise|sunset|dawn|dusk|week|easter|sh)\b/i;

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

function parseOsmOpeningHoursFull(raw) {
    if (!raw || typeof raw !== "string" || /"/.test(raw)) return null;
    const cleaned = raw.replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, " ").trim();
    if (!cleaned || MONTH_OR_COMPLEX_RE.test(cleaned)) return null;
    if (/^24\/7$/i.test(cleaned)) {
        return { days: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]), publicHoliday: undefined };
    }

    const days = Array.from({ length: 7 }, () => undefined);
    let publicHoliday = undefined;
    let parsedAny = false;
    for (const rawClause of cleaned.split(";")) {
        const clause = rawClause.trim();
        if (!clause) continue;

        // Standalone public holiday clause: "PH off", "PH closed", "PH 10:00-14:00"
        const phOnly = /^ph\s+(.+)$/i.exec(clause);
        if (phOnly) {
            const phRanges = parseOsmTimeRanges(phOnly[1]);
            if (phRanges !== null) publicHoliday = phRanges.map((r) => ({ ...r }));
            continue;
        }
        if (/^ph$/i.test(clause)) continue;

        const hasPh = /\bph\b/i.test(clause);
        const withoutPh = clause.replace(/\bph\s*,\s*/gi, "").replace(/\s*,\s*ph\b/gi, "").trim();
        const dayMatch = DAY_SPEC_RE.exec(withoutPh);
        if (dayMatch) {
            const targetDays = expandOsmDaySpec(dayMatch[1]);
            const ranges = parseOsmTimeRanges(dayMatch[2]);
            if (!targetDays || ranges === null) return null;
            for (const d of targetDays) days[d] = ranges.map((r) => ({ ...r }));
            if (hasPh) publicHoliday = ranges.map((r) => ({ ...r }));
            parsedAny = true;
            continue;
        }
        const bare = parseOsmTimeRanges(withoutPh);
        if (bare !== null) {
            for (let d = 0; d < 7; d++) days[d] = bare.map((r) => ({ ...r }));
            parsedAny = true;
            continue;
        }
        return null;
    }
    if (!parsedAny) return null;
    for (let d = 0; d < 7; d++) {
        if (days[d] === undefined) days[d] = [];
    }
    return { days, publicHoliday };
}

function parseOsmOpeningHours(raw) {
    return parseOsmOpeningHoursFull(raw)?.days || null;
}

function stripHereAddressPrefix(name, label) {
    if (!label) return "";
    if (!name) return label;
    const re = new RegExp(`^${String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},\\s*`, "i");
    return String(label).replace(re, "").trim();
}

function formatOsmAddress(tags = {}) {
    const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
    const cityState = [tags["addr:city"], tags["addr:state"]].filter(Boolean).join(", ");
    const tail = [cityState, tags["addr:postcode"]].filter(Boolean).join(" ");
    return [street, tail].filter(Boolean).join(", ");
}

/**
 * Parse HERE Geocoding & Search v7 `openingHours` array into days[7] or null.
 * Example structured entry:
 *   { start: "T093000", duration: "PT08H30M", recurrence: "FREQ:DAILY;BYDAY:MO,TU,WE,TH,FR" }
 */
function parseHereOpeningHours(openingHours) {
    if (!Array.isArray(openingHours) || openingHours.length === 0) return null;
    // Prefer the general openingHours block (without a specialized category) over e.g. drive-through.
    const ordered = [
        ...openingHours.filter((b) => b && !b.categories?.length),
        ...openingHours.filter((b) => b && b.categories?.length),
    ];

    for (const block of ordered) {
        if (!Array.isArray(block.structured) || block.structured.length === 0) continue;
        const days = Array.from({ length: 7 }, () => []);
        let matchedAny = false;
        for (const rule of block.structured) {
            const sm = /^T(\d{2})(\d{2})(?:\d{2})?$/.exec(rule?.start || "");
            const dm = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(rule?.duration || "");
            if (!sm || !dm) continue;
            const start = Number(sm[1]) * 60 + Number(sm[2]);
            const durMin = Number(dm[1] || 0) * 60 + Number(dm[2] || 0);
            if (durMin <= 0) continue;

            const rec = String(rule.recurrence || "");
            const bydayMatch = /BYDAY[:=]([A-Z,]+)/i.exec(rec);
            const dayIndices = bydayMatch
                ? bydayMatch[1].toUpperCase().split(",").map((tok) => BYDAY_MAP[tok.trim()]).filter((n) => n !== undefined)
                : [0, 1, 2, 3, 4, 5, 6];
            if (!dayIndices.length) continue;

            const end = start + durMin;
            for (const d of dayIndices) {
                if (!days[d].some((r) => r.start === start && r.end === end)) {
                    days[d].push({ start, end });
                }
                matchedAny = true;
            }
        }
        if (matchedAny) {
            for (const r of days) r.sort((a, b) => a.start - b.start);
            return days;
        }
    }
    return null;
}

/** Parse "+02:00" or "-05:00" UTC offset string from HERE timeZone.utcOffset into minutes. */
function parseUtcOffsetString(str) {
    const m = /^([+-])(\d{2}):(\d{2})$/.exec(String(str || "").trim());
    if (!m) return null;
    const sign = m[1] === "-" ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3]));
}

function base64UrlEncode(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
    return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Sign an ES256 Apple MapKit JS token.
 *   teamId: 10-char Apple Developer Team ID (iss)
 *   keyId:  10-char MapKit JS Key ID (kid)
 *   privateKeyPem: contents of AuthKey_<KEYID>.p8 (newlines or literal \n supported)
 *   origin: optional origin restriction (e.g. "https://9-5.app")
 */
function signMapKitToken({ teamId, keyId, privateKeyPem, origin, nowSec = Math.floor(Date.now() / 1000), ttlSec = 3600 }) {
    if (!teamId || !keyId || !privateKeyPem) return null;
    const pem = String(privateKeyPem).replace(/\\n/g, "\n").trim();
    const header = { alg: "ES256", typ: "JWT", kid: keyId };
    const payload = { iss: teamId, iat: nowSec, exp: nowSec + ttlSec };
    if (origin) payload.origin = origin;

    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
    const sig = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
        key: pem,
        dsaEncoding: "ieee-p1363",
    });
    return `${signingInput}.${base64UrlEncode(sig)}`;
}

// Published Cloudflare edge IPv4/IPv6 ranges (https://www.cloudflare.com/ips/)
const CF_IPV4_CIDRS = [
    ["173.245.48.0", 20], ["103.21.244.0", 22], ["103.22.200.0", 22], ["103.31.4.0", 22],
    ["141.101.64.0", 18], ["108.162.192.0", 18], ["190.93.240.0", 20], ["188.114.96.0", 20],
    ["197.234.240.0", 22], ["198.41.128.0", 17], ["162.158.0.0", 15], ["104.16.0.0", 13],
    ["104.24.0.0", 14], ["172.64.0.0", 13], ["131.0.72.0", 22],
].map(([ip, bits]) => {
    const n = ip.split(".").reduce((acc, o) => ((acc << 8) | Number(o)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return [n & mask, mask];
});

const CF_IPV6_PREFIXES = [
    "2400:cb00:", "2606:4700:", "2803:f800:", "2405:b500:", "2405:8100:", "2a06:98c0:", "2c0f:f248:",
];

function ipv4ToUint32(ip) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
    if (!m) return null;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => o > 255)) return null;
    return octets.reduce((acc, o) => ((acc << 8) | o) >>> 0, 0);
}

function isCloudflareIp(rawIp) {
    if (!rawIp || typeof rawIp !== "string") return false;
    const ip = rawIp.trim().toLowerCase().replace(/^::ffff:/, "");
    const v4 = ipv4ToUint32(ip);
    if (v4 !== null) {
        return CF_IPV4_CIDRS.some(([net, mask]) => (v4 & mask) === net);
    }
    return CF_IPV6_PREFIXES.some((prefix) => ip.startsWith(prefix));
}

module.exports = {
    parseOsmOpeningHours,
    parseOsmOpeningHoursFull,
    formatOsmAddress,
    stripHereAddressPrefix,
    parseHereOpeningHours,
    parseUtcOffsetString,
    signMapKitToken,
    isCloudflareIp,
};
