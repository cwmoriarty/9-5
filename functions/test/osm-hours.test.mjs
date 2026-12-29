import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseOsmOpeningHoursFull: parseOsmHours, formatOsmAddress } = require("../hourscal.js");

test("parses standard weekly OSM opening_hours", () => {
    const res = parseOsmHours("Mo-Fr 09:30-18:00; Sa 10:00-17:00; Su off");
    assert.ok(res);
    assert.deepEqual(res.days[0], []);
    assert.deepEqual(res.days[1], [{ start: 570, end: 1080 }]);
    assert.deepEqual(res.days[5], [{ start: 570, end: 1080 }]);
    assert.deepEqual(res.days[6], [{ start: 600, end: 1020 }]);
});

test("treats omitted days as closed and ignores PH clauses", () => {
    const res = parseOsmHours("Mo-Fr 09:00-17:00; PH off");
    assert.ok(res);
    assert.deepEqual(res.days[0], []);
    assert.deepEqual(res.days[6], []);
    assert.deepEqual(res.days[3], [{ start: 540, end: 1020 }]);
});

test("parses 24/7, split shifts, overnight, and wrap-around day ranges", () => {
    const always = parseOsmHours("24/7");
    assert.deepEqual(always.days[2], [{ start: 0, end: 1440 }]);

    const split = parseOsmHours("Tu-Fr 11:00-14:00,17:00-21:00; Sa-Mo 18:00-02:00");
    assert.ok(split);
    assert.deepEqual(split.days[2], [{ start: 660, end: 840 }, { start: 1020, end: 1260 }]);
    assert.deepEqual(split.days[6], [{ start: 1080, end: 1560 }]);
    assert.deepEqual(split.days[0], [{ start: 1080, end: 1560 }]);
    assert.deepEqual(split.days[1], [{ start: 1080, end: 1560 }]);

    const commaClauses = parseOsmHours("Mo-Th 08:00-14:00, Fr-Su 08:00-15:00, PH off");
    assert.ok(commaClauses);
    assert.deepEqual(commaClauses.days[1], [{ start: 480, end: 840 }]);
    assert.deepEqual(commaClauses.days[4], [{ start: 480, end: 840 }]);
    assert.deepEqual(commaClauses.days[5], [{ start: 480, end: 900 }]);
    assert.deepEqual(commaClauses.days[0], [{ start: 480, end: 900 }]);
    assert.deepEqual(commaClauses.publicHoliday, []);
});

test("returns null for unparseable or seasonal OSM rules so caller falls back", () => {
    assert.equal(parseOsmHours(""), null);
    assert.equal(parseOsmHours('"by appointment"'), null);
    assert.equal(parseOsmHours("Apr-Oct Mo-Su 09:00-17:00"), null);
    assert.equal(parseOsmHours("sunrise-sunset"), null);
    assert.equal(parseOsmHours("Mo-Fr 09:00+"), null);
});

test("formats OSM address tags", () => {
    assert.equal(
        formatOsmAddress({ "addr:housenumber": "198", "addr:street": "Rantoul St", "addr:city": "Beverly", "addr:state": "MA", "addr:postcode": "01915" }),
        "198 Rantoul St, Beverly, MA 01915",
    );
});
