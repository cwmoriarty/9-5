import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
    allDayLabel, blocksForWeekday, timeWindow, gutterLabels, layoutDay,
    placeNow, addDays, openStatus, guessTimeZone, SAMPLE_TEMPLATES,
} from "../../public/preview.mjs";

const require = createRequire(import.meta.url);
const HC = require("../hourscal.js");
const fs = require("node:fs");

const BEVERLY = HC.parseWeek("Sunday, Closed; Monday, 9:30 AM to 6 PM; Tuesday, 9:30 AM to 6 PM; " +
    "Wednesday, 9:30 AM to 6 PM; Thursday, 9:30 AM to 6 PM; Friday, 9:30 AM to 6 PM; Saturday, 10 AM to 5 PM").days;

test("default window matches sunblock's 8 AM–8 PM gutter", () => {
    const win = timeWindow(BEVERLY);
    assert.deepEqual(win, { startHour: 8, endHour: 20, step: 2 });
    assert.deepEqual(gutterLabels(win), ["8 AM", "10 AM", "12 PM", "2 PM", "4 PM", "6 PM", "8 PM"]);
});

test("window widens for early and late hours", () => {
    const days = new Array(7).fill([]);
    days[1] = [{ start: 6 * 60, end: 23 * 60 }];
    const win = timeWindow(days);
    assert.equal(win.startHour, 6);
    assert.equal(win.endHour, 24);
    assert.ok((win.endHour - win.startHour) / win.step <= 8);
    assert.equal(gutterLabels(win).at(-1), "12 AM");
});

test("overnight hours carry into the next day", () => {
    const days = new Array(7).fill([]);
    days[5] = [{ start: 18 * 60, end: 26 * 60 }];
    assert.deepEqual(blocksForWeekday(days, 6).map((b) => [b.start, b.end, b.carry]), [[0, 120, true]]);
    assert.deepEqual(blocksForWeekday(days, 5).map((b) => [b.start, b.end, b.carry]), [[1080, 1440, false]]);
    assert.equal(timeWindow(days).startHour, 0);
});

test("all-day labels", () => {
    assert.equal(allDayLabel(BEVERLY[0]), "Closed");
    assert.equal(allDayLabel(BEVERLY[1]), "9:30a–6p");
    assert.equal(allDayLabel(undefined), "Hours not listed");
    assert.equal(allDayLabel(undefined, { compact: true }), "—");
    assert.equal(allDayLabel([{ start: 0, end: 1440 }]), "Open 24 hours");
    assert.equal(allDayLabel([{ start: 0, end: 1440 }], { compact: true }), "24h");
});

test("sample events split the column with overlapping open hours", () => {
    const win = timeWindow(BEVERLY);
    const { open, personal } = layoutDay({ blocks: blocksForWeekday(BEVERLY, 1), samples: SAMPLE_TEMPLATES[0], win });
    assert.equal(open.length, 1);
    assert.ok(Math.abs(open[0].topPct - 12.5) < 0.01); // 9:30 in an 8–20 window
    assert.ok(Math.abs(open[0].heightPct - 70.83) < 0.01);
    assert.ok(open[0].collides);
    assert.ok(personal.every((p) => p.collides));
});

test("place-local time (IANA DST + offset) and open status", () => {
    const now = placeNow(-300, new Date("2026-11-30T15:00:00Z")); // Monday 10:00 AM EST
    assert.deepEqual(now, { date: { y: 2026, m: 10, d: 30 }, minutes: 600, weekday: 1 });
    // With utcOffsetMinutes = null, IANA timeZone accurately resolves 8:00 AM PDT (UTC-7) in July
    const laSummer = placeNow(null, new Date("2026-07-01T15:00:00Z"), "America/Los_Angeles");
    assert.deepEqual(laSummer, { date: { y: 2026, m: 6, d: 1 }, minutes: 480, weekday: 3 });
    assert.deepEqual(openStatus(BEVERLY, 1, 600), { open: true, closes: 1080, carry: false });
    assert.deepEqual(openStatus(BEVERLY, 0, 600), {
        open: false,
        known: true,
        nextOpen: { weekday: 1, start: 570, isToday: false, isTomorrow: true },
    });
    // Overnight carry-over status at Saturday 1 AM for Friday 6 PM–2 AM bar
    const bar = Array.from({ length: 7 }, () => []);
    bar[5] = [{ start: 18 * 60, end: 26 * 60 }];
    assert.deepEqual(openStatus(bar, 6, 60), { open: true, closes: 1560, carry: true });
    // layoutDay clamps bottomPct <= 100 for late-night slots (23:30–24:00)
    const lateWin = { startHour: 0, endHour: 24, step: 4 };
    const lateLayout = layoutDay({ blocks: [{ start: 23 * 60 + 30, end: 1440 }], samples: [], win: lateWin });
    assert.ok(lateLayout.open[0].bottomPct <= 100);
    assert.equal(addDays(now.date, 2).key, "2026-12-02");
    // Extra modified holiday hours widen the visible window
    const holWin = timeWindow(BEVERLY, [{ start: 6 * 60, end: 22 * 60 }]);
    assert.equal(holWin.startHour, 6);
    assert.equal(holWin.endHour, 22);
});

test("time zone guess for downloads", () => {
    assert.equal(guessTimeZone(-300, "America/New_York", -300), "America/New_York");
    assert.equal(guessTimeZone(-480, "America/New_York", -300), "Etc/GMT+8");
    assert.equal(guessTimeZone(330, "America/New_York", -300), "Asia/Kolkata");
    assert.equal(guessTimeZone(null, "America/New_York", -300), "America/New_York");
});

test("site copy of hourscal.js matches functions copy", () => {
    const a = fs.readFileSync(new URL("../hourscal.js", import.meta.url), "utf8");
    const b = fs.readFileSync(new URL("../../public/hourscal.js", import.meta.url), "utf8");
    assert.equal(b, a, "run `npm run sync` from the repo root");
});
