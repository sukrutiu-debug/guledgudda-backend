import test from "node:test";
import assert from "node:assert/strict";
import { frozenDurationSeconds, parseConstantDataSeconds } from "../src/frozenDuration.js";
import { FROZEN_MIN_COVERAGE, judgeFrozenWindow } from "../src/db/readingsRepo.js";
import { ALARM_MASTER_LIST } from "../test-fixtures/alnavarAlarmList.js";

test("parses the condition text: hours / minutes, any case and spacing", () => {
  assert.equal(parseConstantDataSeconds("Constant Data for 24 Hours"), 86400);
  assert.equal(parseConstantDataSeconds("Constant Data for 6 Hours"), 21600);
  assert.equal(parseConstantDataSeconds("  constant   data for 24hrs"), 86400);
  assert.equal(parseConstantDataSeconds("CONSTANTDATA FOR 1 hour"), 3600);
  assert.equal(parseConstantDataSeconds("Constant Data for 1.5 h"), 5400);
  assert.equal(parseConstantDataSeconds("Constant Data for 90 mins"), 5400);
  assert.equal(parseConstantDataSeconds("Constant Data for 30 Minutes"), 1800);
});

test("anything else isn't a duration", () => {
  for (const t of [null, undefined, "", "Level below Low setpoint", "Constant Data", "Constant Data for 0 Hours", "Constant Data for 6 days"]) {
    assert.equal(parseConstantDataSeconds(t), null, String(t));
  }
});

test("the text wins over the stored number; the number is the fallback", () => {
  const logs = [];
  const logger = { warn: (m) => logs.push(m) };
  const rule = (triggerText, durationSeconds) => ({ id: "AL-X", triggerText, trigger: { kind: "frozen_value", durationSeconds } });
  assert.equal(frozenDurationSeconds(rule("Constant Data for 24 Hours", 86400), logger), 86400);
  assert.equal(logs.length, 0);
  assert.equal(frozenDurationSeconds(rule("Constant Data for 24 Hours", 21600), logger), 86400);
  assert.equal(logs.length, 1); // mismatch is logged
  frozenDurationSeconds(rule("Constant Data for 24 Hours", 21600), logger);
  assert.equal(logs.length, 1); // ...once
  assert.equal(frozenDurationSeconds(rule("Sensor stuck", 21600), logger), 21600);
  assert.equal(frozenDurationSeconds(rule("Sensor stuck", undefined), logger), null);
});

test("master list: all 28 stuck-sensor rules are 24 hours, nothing left at 6", () => {
  const frozen = ALARM_MASTER_LIST.filter((r) => r.trigger.kind === "frozen_value");
  assert.equal(frozen.length, 28);
  for (const r of frozen) {
    assert.equal(r.triggerText, "Constant Data for 24 Hours", r.id);
    assert.equal(r.trigger.durationSeconds, 86400, r.id);
    assert.equal(frozenDurationSeconds(r), 86400, r.id);
    assert.equal(r.delaySeconds, r.id === "AL-15" ? 300 : 86400, r.id);
  }
  assert.ok(!ALARM_MASTER_LIST.some((r) => /6\s*hours?/i.test(r.triggerText)));
});

/* ---- judgeFrozenWindow: 24 h window, one poll a minute (1,440 expected) ---- */

const DAY = 86400;
const MIN = 60_000;
const now = new Date("2026-10-18T12:00:00Z");
const start = now.getTime() - DAY * 1000;
const row = (over = {}) => ({
  n: "1440",
  minValue: 3.2,
  maxValue: 3.2,
  firstAt: new Date(start + MIN),
  lastAt: new Date(now.getTime() - MIN),
  ...over,
});
const judge = (r) => judgeFrozenWindow(r, DAY, now, MIN);

test("a full day of one identical value is frozen", () => {
  assert.deepEqual(judge(row()), { covered: true, frozen: true, value: 3.2 });
});

test("any change in the day: covered, not frozen", () => {
  assert.deepEqual(judge(row({ maxValue: 3.3 })), { covered: true, frozen: false, value: null });
});

test("gaps: too few readings in the window = unknown (not covered), never frozen", () => {
  const enough = String(Math.ceil(1440 * FROZEN_MIN_COVERAGE));
  assert.equal(judge(row({ n: enough })).covered, true);
  assert.equal(judge(row({ n: String(Number(enough) - 1) })).covered, false); // e.g. server down ~5 h mid-window
  assert.equal(judge(row({ n: "1" })).covered, false);
  assert.equal(judge(undefined).covered, false); // no readings at all
});

test("gaps: history must reach the start of the window and up to now", () => {
  // Just after a fresh start / long outage: readings only for the last 20 h.
  assert.equal(judge(row({ firstAt: new Date(start + 4 * 3600_000) })).covered, false);
  // Polling stopped 30 min ago.
  assert.equal(judge(row({ lastAt: new Date(now.getTime() - 30 * MIN) })).covered, false);
  // Within the 15-minute slack is fine.
  assert.equal(judge(row({ firstAt: new Date(start + 10 * MIN), lastAt: new Date(now.getTime() - 10 * MIN) })).covered, true);
});
