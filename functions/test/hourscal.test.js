"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const HC = require("../hourscal");

// aria-label from the Beverly Bootstraps place page (narrow no-break spaces included).
const BEVERLY = "Sunday, Closed; Monday, 9:30\u202fAM to 6\u202fPM; Tuesday, 9:30\u202fAM to 6\u202fPM; " +
    "Wednesday, 9:30\u202fAM to 6\u202fPM; Thursday, 9:30\u202fAM to 6\u202fPM; Friday, 9:30\u202fAM to 6\u202fPM; " +
    "Saturday, 10\u202fAM to 5\u202fPM. Hide open hours for the week";
const NOW = new Date("2026-11-29T19:46:00Z"); // Sunday 2:46 PM in New York

test("parses the Maps aria-label", () => {
    const { days, found } = HC.parseWeek(BEVERLY);
    assert.equal(found, 7);
    assert.deepEqual(days[0], []);
    assert.deepEqual(days[1], [{ start: 570, end: 1080 }]);
    assert.deepEqual(days[6], [{ start: 600, end: 1020 }]);
});

test("parses table rows with en dashes, split shifts, overnight, 24h, multiline strings, and informal ranges", () => {
    const { days } = HC.parseWeek([
        ["Monday", "11\u202fAM\u20132\u202fPM, 5\u20139\u202fPM"],
        ["Tuesday", "6\u202fPM\u20132\u202fAM"],
        ["Wednesday", "Open 24 hours"],
        ["Thursday(Thanksgiving)", "9\u202fAM\u20132\u202fPM"],
        ["Friday", "09:00\u201317:30"],
        ["Saturday", "Hours might differ"],
        ["Sunday", "12\u202fPM\u201312\u202fAM"],
    ]);
    assert.deepEqual(days[1], [{ start: 660, end: 840 }, { start: 1020, end: 1260 }]);
    assert.deepEqual(days[2], [{ start: 1080, end: 1560 }]);
    assert.deepEqual(days[3], [{ start: 0, end: 1440 }]);
    assert.deepEqual(days[4], [{ start: 540, end: 840 }]);
    assert.deepEqual(days[5], [{ start: 540, end: 1050 }]);
    assert.equal(days[6], undefined);
    assert.deepEqual(days[0], [{ start: 720, end: 1440 }]);

    // Multiline editor format + abbreviated days + duplicate day merge
    const ml = HC.parseWeek("Mon, 9 AM to 12 PM\nMon: 1 PM to 5 PM\nTues 9–5\nThurs 12:00 PM–12:30\nSun Closed");
    assert.equal(ml.found, 4);
    assert.deepEqual(ml.days[1], [{ start: 540, end: 720 }, { start: 780, end: 1020 }]);
    assert.deepEqual(ml.days[2], [{ start: 540, end: 1020 }]);
    assert.deepEqual(ml.days[4], [{ start: 720, end: 750 }]);
    assert.deepEqual(ml.days[0], []);

    // Reject impossible times and strip inline lunch breaks
    assert.equal(HC.parseDayHours("24:30-25:00"), null);
    assert.equal(HC.parseDayHours("14 PM-16 PM"), null);
    assert.deepEqual(HC.parseDayHours("9 AM–5 PM (closed 12–1 PM)"), [{ start: 540, end: 1020 }]);
});

test("groups identical ranges into one weekly event", () => {
    const groups = HC.groupWeek(HC.parseWeek(BEVERLY).days);
    assert.deepEqual(groups, [
        { start: 570, end: 1080, days: [1, 2, 3, 4, 5] },
        { start: 600, end: 1020, days: [6] },
    ]);
});

test("builds an .ics with weekly RRULEs, VTIMEZONE, GEO/Apple Maps card, color, and place name", () => {
    const ics = HC.buildIcs({
        name: "Beverly Bootstraps Thrift Shop",
        address: "198 Rantoul St, Beverly, MA 01915",
        url: "https://www.google.com/maps/place/Beverly+Bootstraps",
        siteUrl: "https://9-5.app/?name=Beverly+Bootstraps&place=ChIJ123",
        feedUrl: "https://9-5.app/hours/ChIJ123.ics",
        lat: 42.5517,
        lng: -70.8832,
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "America/New_York",
        key: "0x89e3:0x1",
        now: NOW,
    });
    const unfolded = ics.replace(/\r\n /g, "");
    assert.match(ics, /^BEGIN:VCALENDAR\r\n/);
    assert.match(unfolded, /NAME:Beverly Bootstraps Thrift Shop — Hours\r\n/);
    assert.match(unfolded, /X-WR-CALNAME:Beverly Bootstraps Thrift Shop — Hours\r\n/);
    assert.match(unfolded, /COLOR:seagreen\r\n/);
    assert.match(unfolded, /X-APPLE-CALENDAR-COLOR:#2D6A4F\r\n/);
    assert.match(unfolded, /SOURCE;VALUE=URI:https:\/\/9-5\.app\/hours\/ChIJ123\.ics\r\n/);
    assert.match(unfolded, /BEGIN:VTIMEZONE\r\nTZID:America\/New_York\r\n/);
    assert.match(unfolded, /UID:cal-[0-9a-f]{8}@9-5\.app\r\n/);
    // VTIMEZONE DTSTART anchors strictly before the Dec 15 y-1 VEVENT anchor (RFC 5545 §3.6.5)
    assert.match(unfolded, /BEGIN:DAYLIGHT\r\nDTSTART:20240310T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\n/);
    assert.match(unfolded, /BEGIN:STANDARD\r\nDTSTART:20241103T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\n/);
    assert.match(unfolded, /SUMMARY:Beverly Bootstraps Thrift Shop \(Open\)\r\n/);
    assert.match(unfolded, /GEO:42\.551700;-70\.883200\r\n/);
    assert.match(unfolded, /X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS="198 Rantoul St, Beverly, MA 01915";X-APPLE-RADIUS=72;X-TITLE="Beverly Bootstraps Thrift Shop":geo:42\.551700,-70\.883200\r\n/);
    assert.match(unfolded, /https:\/\/maps\.apple\.com\/\?ll=42\.551700\\,-70\.883200/);
    // Stable Dec-15 (y-1) anchor covers Jan 1 active overnight shifts + DURATION immune to DST
    assert.match(ics, /DTSTART;TZID=America\/New_York:20251215T093000\r\n/);
    assert.match(ics, /DURATION:PT8H30M\r\n/);
    assert.match(ics, /SEQUENCE:1\r\n/);
    assert.match(ics, /RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR\r\n/);
    assert.match(ics, /DTSTART;TZID=America\/New_York:20251220T100000\r\n/);
    assert.match(ics, /DURATION:PT7H\r\n/);
    assert.match(ics, /RRULE:FREQ=WEEKLY;BYDAY=SA\r\n/);
    assert.match(ics, /X-MICROSOFT-CDO-BUSYSTATUS:FREE\r\n/);
    assert.match(unfolded, /LOCATION:198 Rantoul St\\, Beverly\\, MA 01915\r\n/);
    assert.doesNotMatch(unfolded, /as of 2026-/i);
    assert.doesNotMatch(unfolded, /check before going/i);
    assert.match(unfolded, /https:\/\/9-5\.app\/\?name=Beverly\+Bootstraps&place=ChIJ123/);
    assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
    assert.match(ics, /TRANSP:TRANSPARENT/);
    for (const line of ics.split("\r\n")) {
        assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
    }

    // 24h blocks use DURATION:P1D (prevents DST 1h overlap/gap) and Null Island (0,0) omits GEO
    const open24 = HC.buildIcs({
        name: "24h Diner",
        lat: 0,
        lng: 0,
        days: Array.from({ length: 7 }, () => [{ start: 0, end: 1440 }]),
        timeZone: "America/New_York",
        now: NOW,
    }).replace(/\r\n /g, "");
    assert.match(open24, /DURATION:P1D\r\n/);
    assert.doesNotMatch(open24, /\r\nGEO:/);

    // Compact style="allday" mode emits VALUE=DATE bars with hours in SUMMARY
    const allDayIcs = HC.buildIcs({
        name: "Atomic Cafe",
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "America/New_York",
        style: "allday",
        holidays: "major",
        now: NOW,
    }).replace(/\r\n /g, "");
    assert.match(allDayIcs, /UID:cal-[0-9a-f]{8}-ad@9-5\.app\r\n/);
    assert.match(allDayIcs, /DTSTART;VALUE=DATE:20251215\r\nDURATION:P1D\r\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR\r\n/);
    assert.match(allDayIcs, /EXDATE;VALUE=DATE:20261225\r\n/);
    assert.match(allDayIcs, /SUMMARY:Atomic Cafe · 9:30a–6p\r\n/);
    assert.doesNotMatch(allDayIcs, /BEGIN:VTIMEZONE/);
});

test("buildVtimezone handles ALL supported IANA zones including DST, non-DST, abolished-DST, lunar DST, and UTC+13/+14", () => {
    assert.deepEqual(HC.buildVtimezone("UTC", 2026), []);
    const kolkata = HC.buildVtimezone("Asia/Kolkata", 2026).join("\n");
    assert.match(kolkata, /TZOFFSETFROM:\+0530\nTZOFFSETTO:\+0530/);
    assert.match(kolkata, /TZNAME:GMT\+5:30/);
    const london = HC.buildVtimezone("Europe/London", 2026).join("\n");
    assert.match(london, /BYMONTH=3;BYDAY=-1SU/);
    assert.match(london, /BYMONTH=10;BYDAY=-1SU/);
    // Jan 1, 2027 check (Northern & Southern Hemisphere): VTIMEZONE DTSTARTs must strictly precede Dec 15, 2026.
    const ny2027 = HC.buildVtimezone("America/New_York", 2027).join("\n");
    assert.match(ny2027, /DTSTART:20250309T020000/);
    assert.match(ny2027, /DTSTART:20251102T020000/);
    const syd2027 = HC.buildVtimezone("Australia/Sydney", 2027).join("\n");
    assert.match(syd2027, /BEGIN:STANDARD\nDTSTART:20250406T030000/);
    assert.match(syd2027, /BEGIN:DAYLIGHT\nDTSTART:20251005T020000/);
    // Abolished-DST & lunar/shifting DST zones emit exact non-recurring transitions rather than broken RRULEs
    for (const tricky of ["America/Vancouver", "Africa/Casablanca", "Asia/Gaza", "Asia/Hebron", "Asia/Jerusalem"]) {
        const block = HC.buildVtimezone(tricky, 2026).join("\n");
        assert.match(block, /BEGIN:STANDARD/, `missing STANDARD for ${tricky}`);
        assert.doesNotMatch(block, /RRULE:/, `unexpected RRULE for ${tricky}`);
    }
    // Smoke-test EVERY IANA time zone supported by Node across 2026 & 2027
    if (typeof Intl.supportedValuesOf === "function") {
        for (const tz of Intl.supportedValuesOf("timeZone")) {
            const lines = HC.buildVtimezone(tz, 2026);
            assert.equal(lines[0], "BEGIN:VTIMEZONE", `bad start for ${tz}`);
            assert.equal(lines[lines.length - 1], "END:VTIMEZONE", `bad end for ${tz}`);
            assert.ok(lines.some((l) => l.startsWith("TZOFFSETTO:")), `missing offset for ${tz}`);
        }
    }
    assert.equal(HC.formatCompactWeek(HC.parseWeek(BEVERLY).days), "Mon–Fri 9:30 AM–6 PM · Sat 10 AM–5 PM · Sun Closed");
});

test("US holiday calculator (with observed dates) and ICS holiday EXDATE + Closed/Modified events", () => {
    const h2026 = HC.usHolidaysForYear(2026, "us");
    // 11 federal holidays + observed Friday July 3 (since July 4, 2026 is Saturday)
    assert.ok(h2026.length >= 11);
    assert.equal(HC.holidayOnDateKey("2026-07-03", "major")?.name, "Independence Day (Observed)");
    assert.equal(HC.holidayOnDateKey("2027-07-05", "major")?.name, "Independence Day (Observed)");
    assert.equal(HC.holidayOnDateKey("2026-12-25", "major")?.name, "Christmas Day");
    assert.equal(HC.holidayOnDateKey("2026-11-26", "major")?.name, "Thanksgiving Day");
    assert.equal(HC.holidayOnDateKey("2026-05-25", "major")?.name, "Memorial Day");
    assert.equal(HC.holidayOnDateKey("2026-01-19", "major"), null);
    assert.equal(HC.holidayOnDateKey("2026-01-19", "us")?.name, "Martin Luther King Jr. Day");

    // International holiday presets: Canada (with observed dates), UK (with substitute days), EU
    assert.equal(HC.holidayOnDateKey("2026-04-03", "ca")?.name, "Good Friday");
    assert.equal(HC.holidayOnDateKey("2026-05-18", "ca")?.name, "Victoria Day");
    assert.equal(HC.holidayOnDateKey("2026-07-01", "ca")?.name, "Canada Day");
    assert.equal(HC.holidayOnDateKey("2028-07-03", "ca")?.name, "Canada Day (Observed)");
    assert.equal(HC.holidayOnDateKey("2026-10-12", "ca")?.name, "Thanksgiving");
    assert.equal(HC.holidayOnDateKey("2026-04-06", "uk")?.name, "Easter Monday");
    assert.equal(HC.holidayOnDateKey("2026-05-04", "uk")?.name, "Early May Bank Holiday");
    assert.equal(HC.holidayOnDateKey("2026-12-28", "uk")?.name, "Boxing Day (Substitute)");
    // When Christmas Day falls on Sunday (2033), Boxing Day stays Mon Dec 26 and Christmas Substitute lands Tue Dec 27!
    assert.equal(HC.holidayOnDateKey("2033-12-26", "uk")?.name, "Boxing Day");
    assert.equal(HC.holidayOnDateKey("2033-12-27", "uk")?.name, "Christmas Day (Substitute)");
    assert.equal(HC.holidayOnDateKey("2026-05-01", "eu")?.name, "Labour Day");
    assert.equal(HC.holidayOnDateKey("2026-05-14", "eu")?.name, "Ascension Day");
    assert.equal(HC.holidayOnDateKey("2026-05-25", "eu")?.name, "Whit Monday");

    const icsMajor = HC.buildIcs({
        name: "Beverly Bootstraps Thrift Shop",
        address: "198 Rantoul St, Beverly, MA 01915",
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "America/New_York",
        key: "0x89e3:0x1",
        now: NOW,
        holidays: "major",
    });
    const unfolded = icsMajor.replace(/\r\n /g, "");
    // Christmas Day 2026 is Friday -> excluded from Mon-Fri shift & given an all-day Free Holiday notice.
    assert.match(unfolded, /EXDATE;TZID=America\/New_York:20261225T093000\r\n/);
    assert.match(unfolded, /EXDATE;TZID=America\/New_York:20270101T093000\r\n/);
    assert.match(unfolded, /DTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226\r\nSUMMARY:Beverly Bootstraps Thrift Shop — Holiday \(Christmas Day\)\r\n/);
    assert.match(unfolded, /X-MICROSOFT-CDO-ALLDAYEVENT:TRUE\r\n/);
    // Independence Day 2027 is Sunday (already closed) -> no redundant Holiday event.
    assert.doesNotMatch(unfolded, /DTSTART;VALUE=DATE:20270704/);
    for (const line of icsMajor.split("\r\n")) {
        assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
    }

    // OSM PH modified holiday hours infer regional holidays (Europe/London -> UK bank holidays, NOT US Thanksgiving!)
    const icsLondonPh = HC.buildIcs({
        name: "London Bookshop",
        address: "10 Charing Cross Rd, London",
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "Europe/London",
        key: "osm-node-99",
        now: NOW,
        publicHoliday: [{ start: 600, end: 840 }],
    }).replace(/\r\n /g, "");
    assert.match(icsLondonPh, /SUMMARY:London Bookshop — Holiday Hours \(Boxing Day \(Substitute\)\)\r\n/);
    assert.doesNotMatch(icsLondonPh, /Thanksgiving/);
    // Explicitly choosing holidays="uk" still preserves OSM PH modified hours
    const icsLondonExplicit = HC.buildIcs({
        name: "London Bookshop",
        address: "10 Charing Cross Rd, London",
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "Europe/London",
        key: "osm-node-99",
        now: NOW,
        holidays: "uk",
        publicHoliday: [{ start: 600, end: 840 }],
    }).replace(/\r\n /g, "");
    assert.match(icsLondonExplicit, /SUMMARY:London Bookshop — Holiday Hours \(Christmas Day\)\r\n/);

    // Subscribing ON Christmas still keeps stable Dec 15 y-1 DTSTART, excludes Dec 25, and emits Dec 25 notice.
    const onXmas = HC.buildIcs({
        name: "Beverly Bootstraps Thrift Shop",
        address: "198 Rantoul St, Beverly, MA 01915",
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "America/New_York",
        key: "0x89e3:0x1",
        now: new Date("2026-12-25T15:00:00Z"),
        holidays: "major",
    }).replace(/\r\n /g, "");
    assert.match(onXmas, /DTSTART;TZID=America\/New_York:20251215T093000\r\n/);
    assert.match(onXmas, /EXDATE;TZID=America\/New_York:20261225T093000\r\n/);
    assert.match(onXmas, /EXDATE;TZID=America\/New_York:20270101T093000\r\n/);
    assert.match(onXmas, /DTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226\r\nSUMMARY:Beverly Bootstraps Thrift Shop — Holiday \(Christmas Day\)\r\n/);

    // RFC 5545 §3.2.19: UTC uses trailing Z without TZID=UTC.
    const utcIcs = HC.buildIcs({
        name: "UTC Cafe",
        days: HC.parseWeek(BEVERLY).days,
        timeZone: "UTC",
        now: NOW,
        holidays: "major",
    }).replace(/\r\n /g, "");
    assert.doesNotMatch(utcIcs, /TZID=UTC/);
    assert.match(utcIcs, /DTSTART:20251215T093000Z\r\n/);
    assert.match(utcIcs, /EXDATE:20261225T093000Z\r\n/);
});

test("overnight ranges emit exact DURATION immune to DST and parse single-meridiem overnight strings", () => {
    const days = new Array(7).fill([]);
    days[5] = [{ start: 1080, end: 1560 }];
    const ics = HC.buildIcs({ name: "Bar", days, timeZone: "America/New_York", now: NOW });
    assert.match(ics, /DTSTART;TZID=America\/New_York:20251219T180000\r\n/);
    assert.match(ics, /DURATION:PT8H\r\n/);
    // Single-meridiem overnight strings & parenthetical annotations
    assert.deepEqual(HC.parseDayHours("6–2 AM"), [{ start: 1080, end: 1560 }]);
    assert.deepEqual(HC.parseDayHours("5 PM–12"), [{ start: 1020, end: 1440 }]);
    assert.deepEqual(HC.parseDayHours("6 PM–2"), [{ start: 1080, end: 1560 }]);
    assert.deepEqual(HC.parseDayHours("9 AM–5 PM (24 hours notice)"), [{ start: 540, end: 1020 }]);
    assert.deepEqual(HC.parseDayHours("9 AM–5 PM (Closed for lunch 12–1 PM)"), [{ start: 540, end: 1020 }]);
    // Additive comma vs overriding semicolon in OSM opening_hours
    const addOsm = HC.parseOsmOpeningHoursFull("Mo-Fr 09:00-12:00, We 13:00-17:00");
    assert.deepEqual(addOsm.days[3], [{ start: 540, end: 720 }, { start: 780, end: 1020 }]);
    assert.equal(HC.parseOsmOpeningHoursFull("Mo-Fr 09:00-17:00; PH 10:00+"), null);
    assert.equal(HC.parseOsmOpeningHoursFull("Mo-Fr 24:30-25:00"), null);
    assert.equal(HC.parseOsmOpeningHoursFull("open"), null);
    assert.equal(HC.parseOsmOpeningHoursFull("Mo-Fr open"), null);
    const trailingOpen = HC.parseOsmOpeningHoursFull("Mo-Fr: 09:00-17:00 open; Su PH off");
    assert.deepEqual(trailingOpen.days[1], [{ start: 540, end: 1020 }]);
    assert.deepEqual(trailingOpen.days[0], []);
    assert.deepEqual(trailingOpen.publicHoliday, []);
});

test("converts Places API periods", () => {
    const periods = [1, 2, 3, 4, 5].map((day) => ({
        open: { day, hour: 9, minute: 30 }, close: { day, hour: 18, minute: 0 },
    }));
    periods.push({ open: { day: 6, hour: 22, minute: 0 }, close: { day: 0, hour: 2, minute: 0 } });
    const days = HC.periodsToDays(periods);
    assert.deepEqual(days[0], []);
    assert.deepEqual(days[1], [{ start: 570, end: 1080 }]);
    assert.deepEqual(days[6], [{ start: 1320, end: 1560 }]);
    assert.deepEqual(HC.periodsToDays([{ open: { day: 0, hour: 0, minute: 0 } }])[3], [{ start: 0, end: 1440 }]);
});

test("time zone helpers, NFC clean, hasOpenHours, and RFC 5545 non-empty fallback VEVENT", () => {
    assert.ok(HC.isValidTimeZone("America/New_York"));
    assert.ok(!HC.isValidTimeZone("Not/AZone"));
    assert.equal(HC.offsetToTimeZone(-300), "Etc/GMT+5");
    assert.equal(HC.offsetToTimeZone(330), "Asia/Kolkata");
    assert.equal(HC.offsetToTimeZone(345), "Asia/Kathmandu");
    assert.equal(HC.offsetToTimeZone(-210), "America/St_Johns");
    assert.equal(HC.offsetToTimeZone(-570), "Pacific/Marquesas");
    assert.equal(HC.offsetToTimeZone(525), "Australia/Eucla");
    assert.equal(HC.offsetToTimeZone(-780), "UTC");
    // Malformed / NaN periods are safely skipped
    assert.deepEqual(HC.periodsToDays([{ open: { day: NaN, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } }])[1], []);
    // Multi-day Google Places periods split across days instead of leaving intermediate days closed
    const multiDay = HC.periodsToDays([{ open: { day: 5, hour: 8, minute: 0 }, close: { day: 0, hour: 22, minute: 0 } }]);
    assert.deepEqual(multiDay[5], [{ start: 480, end: 1440 }]);
    assert.deepEqual(multiDay[6], [{ start: 0, end: 1440 }]);
    assert.deepEqual(multiDay[0], [{ start: 0, end: 1320 }]);
    // Equal open/close 24/7 period populates all 7 days
    const eq247 = HC.periodsToDays([{ open: { day: 0, hour: 0, minute: 0 }, close: { day: 0, hour: 0, minute: 0 } }]);
    assert.deepEqual(eq247[3], [{ start: 0, end: 1440 }]);
    // Midnight-start overnight shift (0..1560) is NOT mislabeled Open 24 hours
    assert.equal(HC.formatDay([{ start: 0, end: 1560 }]), "12 AM–2 AM");
    assert.equal(HC.clean("Atomic Cafe\u0301"), "Atomic Café");
    assert.equal(HC.hasOpenHours(new Array(7).fill(undefined)), false);
    assert.equal(HC.hasOpenHours(Array.from({ length: 7 }, () => [])), false);
    assert.equal(HC.hasOpenHours(Array.from({ length: 7 }, () => []), [{ start: 600, end: 840 }]), true);
    assert.equal(HC.hasOpenHours(HC.parseWeek(BEVERLY).days), true);

    const closedIcs = HC.buildIcs({
        name: "Closed Venue",
        days: Array.from({ length: 7 }, () => []),
        timeZone: "America/New_York",
        now: NOW,
    });
    assert.equal((closedIcs.match(/BEGIN:VEVENT/g) || []).length, 1);
    assert.match(closedIcs.replace(/\r\n /g, ""), /SUMMARY:Closed Venue — Hours Not Listed\r\n/);
    assert.match(closedIcs, /TRANSP:TRANSPARENT/);
});

test("buildBundleIcs merges multiple places with deduplicated VTIMEZONEs and valid folding", () => {
    const daysA = HC.parseWeek("Monday, 9 AM to 5 PM; Tuesday, 9 AM to 5 PM").days;
    const daysB = HC.parseWeek("Wednesday, 8 AM to 4 PM").days;
    const bundleIcs = HC.buildBundleIcs({
        places: [
            { name: "East Shop", address: "1 Main St", lat: 42.55, lng: -70.88, days: daysA, timeZone: "America/New_York", key: "here:east" },
            { name: "East Cafe", address: "2 Main St", lat: 42.56, lng: -70.89, days: daysB, timeZone: "America/New_York", key: "here:east2" },
            { name: "West Bakery", address: "3 Coast Hwy", lat: 34.05, lng: -118.24, days: daysB, timeZone: "America/Los_Angeles", key: "here:west" },
        ],
        feedUrl: "https://9-5.app/hours/bundle.ics?ids=here:east,here:east2,here:west",
        now: NOW,
        refresh: "PT12H",
        holidays: "ca",
    });
    const unfolded = bundleIcs.replace(/\r\n /g, "");
    assert.match(unfolded, /X-WR-CALNAME:9–5 — Saved Places \(3\)\r\n/);
    assert.equal((unfolded.match(/BEGIN:VTIMEZONE/g) || []).length, 2); // NY deduplicated + LA
    assert.match(unfolded, /SUMMARY:East Shop \(Open\)\r\n/);
    assert.match(unfolded, /SUMMARY:East Cafe \(Open\)\r\n/);
    assert.match(unfolded, /SUMMARY:West Bakery \(Open\)\r\n/);
    assert.match(unfolded, /Canada statutory holidays/);
    for (const line of bundleIcs.split("\r\n")) {
        assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
    }
});

test("canonical ID, bundle, URL helpers and UTF-8 line folding", () => {
    assert.equal(HC.isValidFeedId("osm-node-123456"), true);
    assert.equal(HC.isValidFeedId("here:pds:place:840drtd5-abc"), true);
    assert.equal(HC.isValidFeedId("ChIJpYzGhB8U44kRyEwhZcWP73M"), true);
    assert.equal(HC.isValidFeedId("bad/id"), false);
    assert.equal(HC.sourceForPlaceId("osm-way-42"), "osm");
    assert.equal(HC.sourceForPlaceId("here:pds:place:840drtd5-abc"), "here");
    assert.equal(HC.sourceForPlaceId("ChIJpYzGhB8U44kRyEwhZcWP73M"), "google");
    assert.equal(HC.sourceForPlaceId("short"), "");
    assert.deepEqual(
        HC.parseBundleIds("osm-node-1, bad/id, osm-node-1, here:pds:place:840drtd5-abc", 8),
        ["osm-node-1", "here:pds:place:840drtd5-abc"],
    );
    assert.equal(HC.googleSearchUrl("Atomic Cafe", "Beverly, MA"), "https://www.google.com/maps/search/?api=1&query=Atomic%20Cafe%2C%20Beverly%2C%20MA");
    assert.equal(HC.sitePlaceUrl("Atomic Cafe", "here:pds:place:12345678"), "https://9-5.app/?name=Atomic+Cafe&place=here%3Apds%3Aplace%3A12345678");

    // Multi-byte UTF-8 and surrogate-pair emoji folding never exceeds 75 octets or splits characters
    const days = HC.parseWeek("Monday, 9 AM to 5 PM").days;
    const ics = HC.buildIcs({
        name: "Café ☕️ 日本語 — Long Name ".repeat(4),
        address: "123 Rue de l'Étoile, Montréal, QC — Suite 400",
        days,
        timeZone: "America/New_York",
        now: NOW,
    });
    for (const line of ics.split("\r\n")) {
        assert.ok(Buffer.byteLength(line, "utf8") <= 75, `line exceeded 75 bytes: ${line}`);
        assert.ok(!/[\uD800-\uDFFF]/.test(line.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), `split surrogate pair: ${line}`);
    }
});

test("phone, Instagram, Facebook, OSM tag, HTML social extraction, and ICS contact lines", () => {
    assert.equal(HC.sanitizeTelHref("+1 (978) 922-0042"), "tel:+19789220042");
    assert.equal(HC.sanitizeTelHref("  tel:978-922-0042;ext=12"), "tel:9789220042");
    assert.equal(HC.sanitizeTelHref("+44 (0) 20 7946 0958"), "tel:+442079460958");
    assert.equal(HC.sanitizeTelHref("+49 30 / 12345678"), "tel:+493012345678");
    assert.equal(HC.sanitizeTelHref("０３-１２３４-５６７８"), "tel:0312345678");
    assert.equal(HC.sanitizePhone("123+456+7890"), "");
    assert.equal(HC.formatPhoneDisplay("+19789220042"), "+1 (978) 922-0042");
    assert.equal(HC.formatPhoneDisplay("9789220042"), "(978) 922-0042");
    assert.equal(HC.formatPhoneDisplay("0142685300"), "0142685300"); // French 10-digit not mangled to US format
    assert.equal(HC.formatPhoneDisplay("+1 978-922-0042; +1 978-555-0199"), "+1 978-922-0042");
    assert.equal(HC.formatPhoneDisplay("+44 20 7946 0958"), "+44 20 7946 0958");

    assert.equal(HC.normalizeInstagramUrl("http://instagram.com/atomiccafebeverly?hl=en"), "https://www.instagram.com/atomiccafebeverly/");
    assert.equal(HC.normalizeInstagramUrl("//instagram.com/_coffee_shop_/."), "https://www.instagram.com/_coffee_shop_/");
    assert.equal(HC.normalizeInstagramUrl("@atomiccafebeverly", { allowBareHandle: true }), "https://www.instagram.com/atomiccafebeverly/");
    assert.equal(HC.normalizeInstagramUrl("https://www.instagram.com/p/C12345/"), "");
    assert.equal(HC.normalizeInstagramUrl("https://www.instagram.com/wix/"), "");
    assert.equal(HC.normalizeInstagramUrl("https://www.instagram.com/popmenu/"), "");
    assert.equal(HC.normalizeInstagramUrl("https://www.instagram.com/reel/abc/"), "");

    assert.equal(HC.normalizeFacebookUrl("https://m.facebook.com/thecabot/?ref=page"), "https://www.facebook.com/thecabot/");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/profile.php?id=100063512345678"), "https://www.facebook.com/profile.php?id=100063512345678");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/p/Atomic-Cafe-100063512345678/"), "https://www.facebook.com/p/Atomic-Cafe-100063512345678/");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/pages/The-Pickled-Onion-115280791823812/"), "https://www.facebook.com/pages/The-Pickled-Onion-115280791823812/");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/people/Cafe/pfbid02AbCdEfGhIjKlMn/"), "https://www.facebook.com/people/Cafe/pfbid02AbCdEfGhIjKlMn/");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/plugins/page.php?href=https%3A%2F%2Fwww.facebook.com%2Fthecabot%2F"), "https://www.facebook.com/thecabot/");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/pg/atomiccafebeverly/about/"), "https://www.facebook.com/atomiccafebeverly/");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/foo..bar/"), "");
    assert.equal(HC.normalizeFacebookUrl("http://www.facebook.com/2008/fbml"), "");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/sharer/sharer.php?u=https://example.com"), "");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/tr?id=12345"), "");
    assert.equal(HC.normalizeFacebookUrl("https://www.facebook.com/squarespace/"), "");

    const osm = HC.extractContactsFromOsmTags({
        "contact:phone": "+19789220042",
        "contact:website": "atomicafe.com",
        "contact:instagram": "@atomiccafebeverly",
        facebook: "https://fb.me/atomicoffeeroasters",
    });
    assert.deepEqual(osm, {
        phone: "+1 (978) 922-0042",
        website: "https://atomicafe.com/",
        instagram: "https://www.instagram.com/atomiccafebeverly/",
        facebook: "https://www.facebook.com/atomicoffeeroasters/",
    });

    // Real-world HTML with XML namespace trap, post embed trap, JSON-LD sameAs, and escaped script URLs
    const html = `
        <html xmlns:fb="http://www.facebook.com/2008/fbml">
        <head>
          <script type="application/ld+json">{"@type":"CafeOrCoffeeShop","telephone":"978-922-0042","sameAs":["https://instagram.com/atomiccafebeverly"]}</script>
        </head>
        <body>
          <a href="https://www.instagram.com/p/ABC123/">Post</a>
          <a href="https://www.facebook.com/sharer/sharer.php?u=x">Share</a>
          <a href="https://www.facebook.com/wix">Wix</a>
          <a href="tel:978-922-0042">Call</a>
          <script>window.__DATA__ = {"fb":"https:\\/\\/www.facebook.com\\/p\\/Atomic-Cafe-100063512345678\\/"};</script>
        </body></html>
    `;
    const extracted = HC.extractSocialFromHtml(html, "Atomic Cafe");
    assert.deepEqual(extracted, {
        instagram: "https://www.instagram.com/atomiccafebeverly/",
        facebook: "https://www.facebook.com/p/Atomic-Cafe-100063512345678/",
        phone: "978-922-0042",
    });

    const days = HC.parseWeek("Monday, 9 AM to 5 PM").days;
    const ics = HC.buildIcs({
        name: "Atomic Cafe",
        address: "265 Cabot St, Beverly, MA 01915",
        phone: "+1 (978) 922-0042",
        website: "https://www.atomicafe.com/",
        instagram: "https://www.instagram.com/atomiccafebeverly/",
        facebook: "https://www.facebook.com/atomicoffeeroasters/",
        days,
        timeZone: "America/New_York",
        now: NOW,
    });
    const unfolded = ics.replace(/\r\n /g, "");
    assert.match(unfolded, /Phone: \+1 \(978\) 922-0042/);
    assert.match(unfolded, /Instagram: https:\/\/www\.instagram\.com\/atomiccafebeverly\//);
    assert.match(unfolded, /Facebook: https:\/\/www\.facebook\.com\/atomicoffeeroasters\//);
    assert.match(unfolded, /Website: https:\/\/www\.atomicafe\.com\//);

    // htmlMatchesPlace verifies real sites (local, accented, non-Latin) and rejects HTML-tag spoofing
    assert.deepEqual(
        HC.htmlMatchesPlace("<title>The Pickled Onion</title><footer>355 Rantoul St, Beverly MA 01915</footer>", {
            name: "The Pickled Onion",
            address: "355 Rantoul St, Beverly, MA 01915",
            url: "https://pickledattheonion.com/",
        }),
        { ok: true, strong: true },
    );
    assert.deepEqual(
        HC.htmlMatchesPlace("<main><article><label>Hello world</label></article></main>", {
            name: "Art Lab",
            address: "100 Main St",
            url: "https://evil.example/",
        }),
        { ok: false, strong: false },
    );
    assert.deepEqual(
        HC.htmlMatchesPlace("<title>Taqueria El Sol</title><footer>Call (978) 232.3973</footer>", {
            name: "Taquería El Sol",
            phone: "+1 978-232-3973",
            url: "https://taqueriaelsol.com/",
        }),
        { ok: true, strong: true },
    );
    assert.deepEqual(
        HC.htmlMatchesPlace("<title>東京カフェ</title><footer>渋谷区 SW1A 1AA</footer>", {
            name: "東京カフェ",
            address: "SW1A 1AA",
            url: "https://tokyocafe.jp/",
        }),
        { ok: true, strong: true },
    );
    assert.deepEqual(
        HC.htmlMatchesPlace("<title>Unrelated Spam Site</title><body>Buy cheap watches</body>", {
            name: "The Pickled Onion",
            address: "355 Rantoul St, Beverly, MA 01915",
            url: "https://evil.example/",
        }),
        { ok: false, strong: false },
    );
});

test("extension, public, and cloudflare copies of hourscal.js match functions copy", () => {
    const a = fs.readFileSync(path.join(__dirname, "../hourscal.js"), "utf8");
    const b = fs.readFileSync(path.join(__dirname, "../../extension/src/hourscal.js"), "utf8");
    const c = fs.readFileSync(path.join(__dirname, "../../cloudflare/hourscal.js"), "utf8");
    const d = fs.readFileSync(path.join(__dirname, "../../public/hourscal.js"), "utf8");
    assert.equal(b, a, "run `npm run sync` from the repo root");
    assert.equal(c, a, "run `npm run sync` from the repo root");
    assert.equal(d, a, "run `npm run sync` from the repo root");
});
