import test from "node:test";
import assert from "node:assert/strict";
import { slotStartFor } from "../src/pollJob.js";

const FIVE_MIN = 300_000;

test("slotStartFor floors to the 5-minute slot in UTC", () => {
  assert.equal(slotStartFor(new Date("2026-10-08T07:07:31.123Z"), FIVE_MIN).toISOString(), "2026-10-08T07:05:00.000Z");
  assert.equal(slotStartFor(new Date("2026-10-08T07:09:59.999Z"), FIVE_MIN).toISOString(), "2026-10-08T07:05:00.000Z");
});

test("a slot boundary belongs to the slot it starts", () => {
  assert.equal(slotStartFor(new Date("2026-10-08T07:10:00.000Z"), FIVE_MIN).toISOString(), "2026-10-08T07:10:00.000Z");
});

test("two triggers seconds apart in the same slot get the same slot (so only one polls)", () => {
  const a = slotStartFor(new Date("2026-10-08T07:05:02Z"), FIVE_MIN);
  const b = slotStartFor(new Date("2026-10-08T07:06:40Z"), FIVE_MIN);
  assert.equal(a.getTime(), b.getTime());
});

test("the top-of-hour slot is the one that starts the hour (retention runs there)", () => {
  assert.equal(slotStartFor(new Date("2026-10-08T08:03:00Z"), FIVE_MIN).getTime() % 3_600_000, 0);
  assert.notEqual(slotStartFor(new Date("2026-10-08T08:07:00Z"), FIVE_MIN).getTime() % 3_600_000, 0);
});

test("IST wall-clock doesn't matter: slots are UTC instants", () => {
  // 12:37:31 IST == 07:07:31 UTC -> same 07:05Z slot
  assert.equal(slotStartFor(new Date("2026-10-08T12:37:31+05:30"), FIVE_MIN).toISOString(), "2026-10-08T07:05:00.000Z");
});
