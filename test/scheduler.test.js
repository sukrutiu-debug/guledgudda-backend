import test, { mock } from "node:test";
import assert from "node:assert/strict";

// These tests exercise interval mode, whatever .env says (Guledgudda's .env
// has SCHEDULER_MODE=off until its plant API is known). dotenv never
// overrides a variable that is already set, so pin it before config loads.
process.env.SCHEDULER_MODE = "interval";
const { startScheduler } = await import("../src/scheduler.js");

const quiet = { log() {}, warn() {}, error() {} };

test("a poll that never finishes doesn't stop the next minutes' polls", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date("2026-10-18T10:00:30Z") });
  try {
    let calls = 0;
    const warnings = [];
    const logger = { ...quiet, warn: (m) => warnings.push(m) };
    // First poll hangs forever; the rest finish at once.
    const run = () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve());
    startScheduler(logger, { run });
    await Promise.resolve();
    assert.equal(calls, 1);

    for (let minute = 1; minute <= 3; minute++) {
      mock.timers.tick(60_000);
      await Promise.resolve();
      await Promise.resolve();
    }
    assert.equal(calls, 4, "polled at start + 3 following minutes");
    assert.ok(warnings.some((w) => w.includes("previous poll still running")));
  } finally {
    mock.timers.reset();
  }
});

test("a poll that throws doesn't stop the schedule", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: new Date("2026-10-18T10:00:30Z") });
  try {
    let calls = 0;
    const run = () => {
      calls++;
      throw new Error("boom");
    };
    startScheduler(quiet, { run });
    await Promise.resolve();
    mock.timers.tick(60_000);
    await Promise.resolve();
    mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(calls, 3);
  } finally {
    mock.timers.reset();
  }
});
