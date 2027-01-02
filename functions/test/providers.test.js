"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
    parseOsmOpeningHours,
    parseOsmOpeningHoursFull,
    stripHereAddressPrefix,
    parseHereOpeningHours,
    parseUtcOffsetString,
    signMapKitToken,
    isCloudflareIp,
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

test("parseHereOpeningHours handles overnight hours, multiple blocks, and empty input", () => {
    const days = parseHereOpeningHours([
        { structured: [{ start: "T180000", duration: "PT08H00M", recurrence: "FREQ:DAILY;BYDAY:FR,SA" }] },
    ]);
    assert.deepEqual(days[5], [{ start: 1080, end: 1560 }]);
    assert.equal(parseHereOpeningHours([]), null);
    assert.equal(parseHereOpeningHours([{ text: ["Call for hours"] }]), null);

    // Prefer general block over specialized category block and deduplicate identical ranges.
    const multi = parseHereOpeningHours([
        {
            categories: [{ id: "drive-through" }],
            structured: [{ start: "T060000", duration: "PT18H00M", recurrence: "FREQ:DAILY;BYDAY:MO" }],
        },
        {
            structured: [
                { start: "T090000", duration: "PT08H00M", recurrence: "FREQ:DAILY;BYDAY:MO" },
                { start: "T090000", duration: "PT08H00M", recurrence: "FREQ:DAILY;BYDAY:MO" },
            ],
        },
    ]);
    assert.deepEqual(multi[1], [{ start: 540, end: 1020 }]);

    // P1D, PT23H59M, PT23H59M59S, spaces in BYDAY, and skipping seasonal/monthly/ordinal rules
    const edgeHere = parseHereOpeningHours([
        {
            structured: [
                { start: "T000000", duration: "P1D", recurrence: "FREQ:DAILY;BYDAY:MO, TU" },
                { start: "T000000", duration: "PT23H59M", recurrence: "FREQ:DAILY;BYDAY:WE" },
                { start: "T090000", duration: "PT08H00M", recurrence: "FREQ:YEARLY;BYMONTH:7;BYDAY:TH" },
                { start: "T090000", duration: "PT08H00M", recurrence: "FREQ:MONTHLY;BYDAY:1FR" },
            ],
        },
    ]);
    assert.deepEqual(edgeHere[1], [{ start: 0, end: 1440 }]);
    assert.deepEqual(edgeHere[2], [{ start: 0, end: 1440 }]);
    assert.deepEqual(edgeHere[3], [{ start: 0, end: 1440 }]);
    assert.deepEqual(edgeHere[4], []); // seasonal July-only rule skipped
    assert.deepEqual(edgeHere[5], []); // monthly 1st-Friday rule skipped
});

test("nameMatches rejects nearby different businesses and matches accented or non-Latin names", () => {
    const { _test } = require("../index");
    assert.equal(_test.nameMatches("The Cabot", "The Cabot"), true);
    assert.equal(_test.nameMatches("Atomic Cafe Beverly", "Atomic Cafe"), true);
    assert.equal(_test.nameMatches("Atomic Café", "Atomic Cafe"), true);
    assert.equal(_test.nameMatches("Atomic Cafe\u0301", "Atomic Cafe"), true);
    assert.equal(_test.nameMatches("Taquería El Sol", "Taqueria El Sol"), true);
    assert.equal(_test.nameMatches("Bräuhaus Straße", "Brauhaus Strasse"), true);
    assert.equal(_test.nameMatches("東京カフェ", "東京カフェ"), true);
    assert.equal(_test.nameMatches("東京カフェ渋谷店", "東京カフェ"), true);
    assert.equal(_test.nameMatches("Starbucks Coffee", "Starbucks"), true);
    assert.equal(_test.nameMatches("CVS Pharmacy", "CVS"), true);
    assert.equal(_test.nameMatches("Target Store", "Target"), true);
    assert.equal(_test.nameMatches("Кафе Пушкин", "Кафе Пушкин"), true);
    assert.equal(_test.nameMatches("The Cabot Lodge", "The Cabot"), false);
    assert.equal(_test.nameMatches("Cabot Street Pub", "The Cabot"), false);
    assert.equal(_test.nameMatches("Joe's Pizza", "Joes Pizza"), true);
    assert.equal(_test.hereTitleMatchesQuery("Smith, Jones & Co", "", "Smith, Jones & Co, 123 Main St, Boston, MA"), true);
    assert.equal(_test.hereTitleMatchesQuery("The Cabot Lodge", "", "The Cabot, 286 Cabot St, Beverly, MA"), false);

    assert.deepEqual(_test.parseLatLng("42.5584", "-70.88"), { lat: 42.5584, lng: -70.88 });
    assert.ok(Number.isNaN(_test.parseLatLng("999", "-70.88").lat));
    assert.ok(Number.isNaN(_test.parseLatLng("", "").lat));
    assert.equal(_test.isValidFeedId("osm-node-12345"), true);
    assert.equal(_test.isValidFeedId("here:pds:place:840drt3n-abc12345"), true);
    assert.equal(_test.isValidFeedId("ChIJpYzGhB8U44kRyEwhZcWP73M"), true);
    assert.equal(_test.isValidFeedId("bad id/../../etc"), false);
    assert.deepEqual(_test.parseBundleIds("osm-node-1, bad id, here:pds:place:abc12345, osm-node-1"), ["osm-node-1", "here:pds:place:abc12345"]);
    assert.equal(_test.sourceForPlaceId("osm-node-123"), "osm");
    assert.equal(_test.sourceForPlaceId("here:pds:place:abc12345"), "here");
    assert.equal(_test.sourceForPlaceId("ChIJpYzGhB8U44kRyEwhZcWP73M"), "google");
});

test("parseOsmOpeningHours, PH rules, stripHereAddressPrefix, and parseUtcOffsetString", () => {
    const osm = parseOsmOpeningHours("Mo-Fr 09:00-17:00; Su off");
    assert.deepEqual(osm[1], [{ start: 540, end: 1020 }]);
    assert.deepEqual(osm[0], []);

    const phClosed = parseOsmOpeningHoursFull("Mo-Sa 09:00-17:00; Su,PH off");
    assert.deepEqual(phClosed.publicHoliday, []);
    assert.deepEqual(phClosed.days[0], []);

    const phHours = parseOsmOpeningHoursFull("Mo-Fr 08:00-18:00; PH 10:00-14:00");
    assert.deepEqual(phHours.publicHoliday, [{ start: 600, end: 840 }]);

    const ph247 = parseOsmOpeningHoursFull("24/7; PH off");
    assert.ok(ph247);
    assert.deepEqual(ph247.days[2], [{ start: 0, end: 1440 }]);
    assert.deepEqual(ph247.publicHoliday, []);

    assert.equal(isCloudflareIp("104.16.12.34"), true);
    assert.equal(isCloudflareIp("172.64.5.9"), true);
    assert.equal(isCloudflareIp("2606:4700::1"), true);
    assert.equal(isCloudflareIp("2a06:98c1::1"), true);
    assert.equal(isCloudflareIp("203.0.113.9"), false);
    assert.equal(isCloudflareIp("8.8.8.8"), false);

    assert.equal(stripHereAddressPrefix("Atomic Cafe", "Atomic Cafe, 265 Cabot St, Beverly, MA"), "265 Cabot St, Beverly, MA");
    assert.equal(stripHereAddressPrefix("Atomic Cafe", "265 Cabot St, Beverly, MA"), "265 Cabot St, Beverly, MA");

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

test("extractContactsFromHere extracts phone, website, and promotes IG/FB www entries", () => {
    const { _test } = require("../index");
    const contacts = _test.extractContactsFromHere([
        {
            phone: [{ value: "+19789220042" }],
            www: [
                { value: "https://www.atomicafe.com/" },
                { value: "https://www.instagram.com/atomiccafebeverly/" },
                { value: "https://www.facebook.com/atomicoffeeroasters/" },
            ],
        },
    ]);
    assert.deepEqual(contacts, {
        phone: "+1 (978) 922-0042",
        website: "https://www.atomicafe.com/",
        instagram: "https://www.instagram.com/atomiccafebeverly/",
        facebook: "https://www.facebook.com/atomicoffeeroasters/",
    });
});
