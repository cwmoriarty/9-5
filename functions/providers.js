"use strict";
/*
 * Multi-provider helpers for 9–5:
 *   - parseOsmOpeningHours(raw): OpenStreetMap opening_hours -> days[7]
 *   - parseHereOpeningHours(openingHours): HERE v7 openingHours[].structured -> days[7]
 *   - signMapKitToken(opts): ES256 JWT for Apple MapKit JS using built-in node:crypto
 */
const crypto = require("node:crypto");
const HC = require("./hourscal");

const BYDAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function stripHereAddressPrefix(name, label) {
    if (!label) return "";
    if (!name) return label;
    const re = new RegExp(`^${String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},\\s*`, "i");
    return String(label).replace(re, "").trim();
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
            const rawDur = String(rule?.duration || "").trim();
            let durMin = 0;
            if (/^P1D$/i.test(rawDur)) {
                durMin = 1440;
            } else {
                const dm = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(rawDur);
                if (!dm) continue;
                durMin = Number(dm[1] || 0) * 60 + Number(dm[2] || 0) + (Number(dm[3] || 0) >= 30 ? 1 : 0);
            }
            if (!sm || durMin <= 0 || durMin > 1440) continue;
            const start = Number(sm[1]) * 60 + Number(sm[2]);
            if (start < 0 || start >= 1440) continue;
            if (start === 0 && durMin === 1439) durMin = 1440;

            const rec = String(rule.recurrence || "");
            // Skip seasonal, monthly, or ordinal (e.g. 1MO, -1FR) rules rather than applying them every week.
            if (/BYMONTH[:=]|FREQ[:=](?:YEARLY|MONTHLY)|BYMONTHDAY[:=]|BYSETPOS[:=]|BYDAY[:=][^;]*[+-]?\d/i.test(rec)) continue;
            const bydayMatch = /BYDAY[:=]([A-Z,\s]+)/i.exec(rec);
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
    "2400:cb00:", "2606:4700:", "2803:f800:", "2405:b500:", "2405:8100:",
    "2a06:98c0:", "2a06:98c1:", "2a06:98c2:", "2a06:98c3:",
    "2a06:98c4:", "2a06:98c5:", "2a06:98c6:", "2a06:98c7:",
    "2c0f:f248:",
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
    parseOsmOpeningHours: HC.parseOsmOpeningHours,
    parseOsmOpeningHoursFull: HC.parseOsmOpeningHoursFull,
    formatOsmAddress: HC.formatOsmAddress,
    stripHereAddressPrefix,
    parseHereOpeningHours,
    parseUtcOffsetString,
    signMapKitToken,
    isCloudflareIp,
};
