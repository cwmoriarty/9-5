"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
    parseOsmOpeningHours,
    parseHereOpeningHours,
    parseUtcOffsetString,
    signMapKitToken,
} = require("../providers");

test("parseHereOpeningHours converts structured HERE v7 hours", () => {
    const days = parseHereOpeningHours([
        {
            structured: [
                { start: "T093000", duration: "PT08H30M", recurrence: "FREQ:DAILY;BYDAY:MO,TU,WE,TH,FR" },
                { start: "T100000", duration: "PT07H00M", recurrence: "FREQ:DAILY;BYDAY:SA" },
            ],
        },
    ]);
    assert.ok(days);
    assert.deepEqual(days[0], []); // Sunday closed
    assert.deepEqual(days[1], [{ start: 570, end: 1080 }]);
    assert.deepEqual(days[5], [{ start: 570, end: 1080 }]);
    assert.deepEqual(days[6], [{ start: 600, end: 1020 }]);
});

test("parseHereOpeningHours handles overnight hours and empty input", () => {
    const days = parseHereOpeningHours([
        { structured: [{ start: "T180000", duration: "PT08H00M", recurrence: "FREQ:DAILY;BYDAY:FR,SA" }] },
    ]);
    assert.deepEqual(days[5], [{ start: 1080, end: 1560 }]);
    assert.equal(parseHereOpeningHours([]), null);
    assert.equal(parseHereOpeningHours([{ text: ["Call for hours"] }]), null);
});

test("parseOsmOpeningHours and parseUtcOffsetString", () => {
    const osm = parseOsmOpeningHours("Mo-Fr 09:00-17:00; Su off");
    assert.deepEqual(osm[1], [{ start: 540, end: 1020 }]);
    assert.deepEqual(osm[0], []);
    assert.equal(parseUtcOffsetString("-05:00"), -300);
    assert.equal(parseUtcOffsetString("+05:30"), 330);
    assert.equal(parseUtcOffsetString(""), null);
});

test("signMapKitToken generates valid ES256 JWT verifiable with public key", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const token = signMapKitToken({
        teamId: "H6PKD5RFCR",
        keyId: "DSDQQ78D7V",
        privateKeyPem: pem,
        origin: "https://9-5.app",
        nowSec: 1700000000,
        ttlSec: 1800,
    });
    const parts = token.split(".");
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    assert.deepEqual(header, { alg: "ES256", typ: "JWT", kid: "DSDQQ78D7V" });
    assert.deepEqual(payload, { iss: "H6PKD5RFCR", iat: 1700000000, exp: 1700001800, origin: "https://9-5.app" });

    const sig = Buffer.from(parts[2], "base64url");
    assert.equal(sig.length, 64); // IEEE P1363 r||s for P-256
    const ok = crypto.verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), {
        key: publicKey,
        dsaEncoding: "ieee-p1363",
    }, sig);
    assert.equal(ok, true);
});
