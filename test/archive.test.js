import test from "node:test";
import assert from "node:assert/strict";
import {
  istMonthOf,
  istMonthRange,
  istMonthStart,
  istText,
  nextMonth,
  parseReadingCsv,
  previousMonth,
  readingToCsv,
} from "../src/archive.js";

test("India-time months: a UTC instant late on the last day already belongs to the next month", () => {
  // 30 Sep 2026 19:00 UTC = 1 Oct 00:30 IST
  assert.equal(istMonthOf(new Date("2026-09-30T19:00:00Z")), "2026-10");
  assert.equal(istMonthOf(new Date("2026-09-30T18:29:59Z")), "2026-09");
});

test("month start is IST midnight as a UTC instant", () => {
  assert.equal(istMonthStart("2026-10").toISOString(), "2026-09-30T18:30:00.000Z");
  const { from, to } = istMonthRange("2026-02");
  assert.equal(from.toISOString(), "2026-01-31T18:30:00.000Z");
  assert.equal(to.toISOString(), "2026-02-28T18:30:00.000Z");
});

test("next / previous month wrap the year", () => {
  assert.equal(nextMonth("2026-12"), "2027-01");
  assert.equal(previousMonth("2027-01"), "2026-12");
  assert.equal(previousMonth("2026-10"), "2026-09");
});

test("CSV line round-trips, with UTC and IST columns", () => {
  const row = { recorded_at: new Date("2026-10-05T06:31:02.123Z"), parameter_id: "zone_1.tank_level", value: 3.59, unit: "M", comm_fail: false };
  const line = readingToCsv(row);
  assert.equal(line, "2026-10-05T06:31:02.123Z,2026-10-05 12:01:02,zone_1.tank_level,3.59,M,0");
  assert.deepEqual(parseReadingCsv(line), {
    recordedAt: row.recorded_at.getTime(),
    parameterId: "zone_1.tank_level",
    value: 3.59,
    unit: "M",
    commFail: false,
  });
});

test("CSV handles a missing unit and a comm-failure flag", () => {
  const line = readingToCsv({ recorded_at: new Date("2026-10-05T00:00:00Z"), parameter_id: "wtp.rtu_status", value: 0, unit: null, comm_fail: true });
  assert.equal(line.endsWith(",0,,1"), true);
  const parsed = parseReadingCsv(line);
  assert.equal(parsed.unit, null);
  assert.equal(parsed.commFail, true);
});

test("istText is India wall-clock time", () => {
  assert.equal(istText(new Date("2026-10-31T18:30:00Z")), "2026-11-01 00:00:00");
});
