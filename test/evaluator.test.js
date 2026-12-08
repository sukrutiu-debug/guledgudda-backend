import test from "node:test";
import assert from "node:assert/strict";
import { assessRule, decideRule, effectiveDelaySeconds, frozenKey } from "../src/evaluator.js";

// Rule shapes as stored in alarm_rules (values from Rev_alarm.xlsx).
const AL13 = { id: "AL-13", enabled: true, autoReset: true, delaySeconds: 300, lowLimit: 3, lowLimitReset: 3.5, highLimit: null, highLimitReset: null,
  trigger: { kind: "threshold", parameterId: "jackwell.level", direction: "low" } };
const AL14 = { ...AL13, id: "AL-14", lowLimit: null, lowLimitReset: null, highLimit: 8, highLimitReset: 7,
  trigger: { kind: "threshold", parameterId: "jackwell.level", direction: "high" } };
const AL24 = { id: "AL-24", enabled: true, autoReset: true, delaySeconds: 300, lowLimit: 150, lowLimitReset: 220, highLimit: null, highLimitReset: null,
  trigger: { kind: "threshold", parameterId: "jackwell.flow_rate", direction: "low",
    interlock: { kind: "any_running", parameterIds: ["jackwell.pump1_status", "jackwell.pump2_status"] } } };
const AL60 = { id: "AL-60", enabled: true, autoReset: true, delaySeconds: 300, lowLimit: 20, lowLimitReset: 100,
  trigger: { kind: "threshold", parameterId: "zone_1.inlet_flow_rate", direction: "low", interlock: { kind: "unmapped_signal", description: "valve" } } };
const AL39 = { id: "AL-39", enabled: true, autoReset: true, delaySeconds: 300, lowLimit: 150,
  trigger: { kind: "deviation_below_reference", parameterId: "wtp.inlet_flow_rate", referenceParameterId: "jackwell.flow_rate", amount: 50 } };
const AL2 = { id: "AL-2", enabled: true, autoReset: true, delaySeconds: 3600, trigger: { kind: "status_off", parameterId: "jackwell.rtu_status" } };
const AL16 = { id: "AL-16", enabled: true, autoReset: true, delaySeconds: 0, trigger: { kind: "run_to_off", parameterId: "jackwell.pump1_status" } };
const AL26 = { id: "AL-26", enabled: true, autoReset: true, delaySeconds: 300,
  trigger: { kind: "no_flow_while_running", parameterId: "jackwell.flow_rate", runningParameterIds: ["jackwell.pump1_status", "jackwell.pump2_status"] } };
const AL15 = { id: "AL-15", enabled: true, autoReset: true, delaySeconds: 300, triggerText: "Constant Data for 24 Hours", trigger: { kind: "frozen_value", parameterId: "jackwell.level", durationSeconds: 86400 } };
const AL19 = { ...AL15, id: "AL-19", delaySeconds: 86400, trigger: { kind: "frozen_value", parameterId: "jackwell.pump1_pressure", durationSeconds: 86400 } };
const AL1 = { id: "AL-1", enabled: true, autoReset: true, delaySeconds: 300, trigger: { kind: "no_data" } };

const ctx = (readings, extra = {}) => ({ readings: new Map(Object.entries(readings)), previous: new Map(), pollOk: true, frozen: new Map(), ...extra });
const T0 = new Date("2026-10-08T07:00:00Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);
const normal = { state: "normal", pendingSince: null };

// ---------- assessRule: every trigger kind ----------

test("threshold low: breach below the Low Limit, clear only at the Low Limit Reset (hysteresis)", () => {
  assert.deepEqual(assessRule(AL13, ctx({ "jackwell.level": 2.9 })), { kind: "known", breach: true, cleared: false, value: 2.9 });
  assert.equal(assessRule(AL13, ctx({ "jackwell.level": 3.2 })).cleared, false, "back above 3 but below the 3.5 reset");
  assert.equal(assessRule(AL13, ctx({ "jackwell.level": 3.5 })).cleared, true);
});

test("threshold high mirrors low", () => {
  assert.equal(assessRule(AL14, ctx({ "jackwell.level": 8.1 })).breach, true);
  assert.equal(assessRule(AL14, ctx({ "jackwell.level": 7.5 })).cleared, false);
  assert.equal(assessRule(AL14, ctx({ "jackwell.level": 7 })).cleared, true);
});

test("missing reading = unknown", () => {
  assert.equal(assessRule(AL13, ctx({})).kind, "unknown");
});

test("pump interlock: only while a listed pump runs; pumps off = no breach + clears", () => {
  assert.equal(assessRule(AL24, ctx({ "jackwell.flow_rate": 100, "jackwell.pump1_status": 1, "jackwell.pump2_status": 0 })).breach, true);
  const off = assessRule(AL24, ctx({ "jackwell.flow_rate": 0, "jackwell.pump1_status": 0, "jackwell.pump2_status": 0 }));
  assert.equal(off.breach, false);
  assert.equal(off.cleared, true);
  assert.equal(assessRule(AL24, ctx({ "jackwell.flow_rate": 0 })).kind, "unknown", "pump statuses not reported");
});

test("signal not in the API (valve open) = not evaluable", () => {
  assert.equal(assessRule(AL60, ctx({ "zone_1.inlet_flow_rate": 5 })).kind, "na");
});

test("limit removed = not evaluable", () => {
  assert.equal(assessRule({ ...AL13, lowLimit: null }, ctx({ "jackwell.level": 1 })).kind, "na");
});

test("deviation: WTP inlet more than 50 below Jackwell flow (setpoint 150 not used)", () => {
  assert.equal(assessRule(AL39, ctx({ "wtp.inlet_flow_rate": 160, "jackwell.flow_rate": 220 })).breach, true);
  assert.equal(assessRule(AL39, ctx({ "wtp.inlet_flow_rate": 100, "jackwell.flow_rate": 120 })).breach, false);
});

test("status_off: RTU status 0 breaches, 1 clears", () => {
  assert.equal(assessRule(AL2, ctx({ "jackwell.rtu_status": 0 })).breach, true);
  assert.equal(assessRule(AL2, ctx({ "jackwell.rtu_status": 1 })).cleared, true);
});

test("run_to_off: only the change from 1 (run) to 0 (off); clears when running again", () => {
  const prev = (v) => ({ previous: new Map([["jackwell.pump1_status", v]]) });
  assert.equal(assessRule(AL16, ctx({ "jackwell.pump1_status": 0 }, prev(1))).breach, true, "run -> off");
  assert.equal(assessRule(AL16, ctx({ "jackwell.pump1_status": 0 }, prev(0))).breach, false, "already off");
  assert.equal(assessRule(AL16, ctx({ "jackwell.pump1_status": 1 }, prev(0))).cleared, true);
});

test("no flow while running", () => {
  assert.equal(assessRule(AL26, ctx({ "jackwell.flow_rate": 0, "jackwell.pump1_status": 1, "jackwell.pump2_status": 0 })).breach, true);
  assert.equal(assessRule(AL26, ctx({ "jackwell.flow_rate": 0, "jackwell.pump1_status": 0, "jackwell.pump2_status": 0 })).breach, false);
});

test("frozen_value: needs full-window coverage, else unknown", () => {
  const f = (covered, frozen) => ({ frozen: new Map([[frozenKey("jackwell.level", 86400), { covered, frozen }]]) });
  assert.equal(assessRule(AL15, ctx({ "jackwell.level": 4 }, f(true, true))).breach, true);
  assert.equal(assessRule(AL15, ctx({ "jackwell.level": 4 }, f(true, false))).cleared, true);
  assert.equal(assessRule(AL15, ctx({ "jackwell.level": 4 }, f(false, false))).kind, "unknown");
});

test("frozen_value: uses the window from the condition text (24 h), not a 6 h result", () => {
  const six = { frozen: new Map([[frozenKey("jackwell.level", 21600), { covered: true, frozen: true }]]) };
  assert.equal(assessRule(AL15, ctx({ "jackwell.level": 4 }, six)).kind, "unknown"); // no 24 h result yet
  const stale = { ...AL15, trigger: { ...AL15.trigger, durationSeconds: 21600 } }; // text wins over a stale number
  const day = { frozen: new Map([[frozenKey("jackwell.level", 86400), { covered: true, frozen: true }]]) };
  const quiet = { warn() {} };
  const origWarn = console.warn;
  console.warn = quiet.warn;
  try {
    assert.equal(assessRule(stale, ctx({ "jackwell.level": 4 }, day)).breach, true);
  } finally {
    console.warn = origWarn;
  }
  const noDuration = { ...AL15, triggerText: "Stuck", trigger: { kind: "frozen_value", parameterId: "jackwell.level" } };
  assert.equal(assessRule(noDuration, ctx({ "jackwell.level": 4 }, day)).kind, "na");
});

test("no_data: judged from the poll outcome itself", () => {
  assert.equal(assessRule(AL1, ctx({}, { pollOk: false })).breach, true);
  assert.equal(assessRule(AL1, ctx({ "jackwell.level": 1 })).cleared, true);
});

test("a failed poll makes every value-based rule unknown", () => {
  for (const r of [AL13, AL24, AL39, AL2, AL16, AL26, AL15]) assert.equal(assessRule(r, ctx({}, { pollOk: false })).kind, "unknown", r.id);
});

// ---------- decideRule: delays, hysteresis, auto reset ----------

const known = (breach, cleared, value = 1) => ({ kind: "known", breach, cleared, value });

test("breach starts the delay; raised only once it has held for the rule's delay", () => {
  const p = decideRule(AL13, normal, known(true, false), at(0));
  assert.equal(p.state, "pending");
  assert.equal(p.action, "none");
  const early = decideRule(AL13, { state: "pending", pendingSince: at(0) }, known(true, false), at(4));
  assert.equal(early.action, "none", "4 of 5 minutes");
  const raised = decideRule(AL13, { state: "pending", pendingSince: at(0) }, known(true, false), at(5));
  assert.equal(raised.action, "raise");
  assert.equal(raised.conditionSince.getTime(), at(0).getTime());
});

test("condition ends before the delay = no alarm", () => {
  const r = decideRule(AL13, { state: "pending", pendingSince: at(0) }, known(false, true), at(4));
  assert.deepEqual([r.state, r.action], ["normal", "none"]);
});

test("each rule uses its own delay: 1 hour for RTU offline, immediate for pump trip", () => {
  assert.equal(decideRule(AL2, { state: "pending", pendingSince: at(0) }, known(true, false), at(55)).action, "none");
  assert.equal(decideRule(AL2, { state: "pending", pendingSince: at(0) }, known(true, false), at(60)).action, "raise");
  assert.equal(decideRule(AL16, normal, known(true, false), at(0)).action, "raise", "delay 0 = raised on the first poll");
});

test("frozen rules don't add the delay on top of the 24-hour window", () => {
  assert.equal(effectiveDelaySeconds(AL19), 0); // "24 hours" window + "24 hours" delay = one 24 hours
  assert.equal(effectiveDelaySeconds(AL15), 0); // 5 min delay inside the 24 h window
  assert.equal(effectiveDelaySeconds(AL13), 300);
});

test("active alarm stays until the reset level, then clears (Auto Reset = yes)", () => {
  const active = { state: "active", pendingSince: at(0) };
  assert.equal(decideRule(AL13, active, known(false, false), at(10)).action, "none", "above limit, below reset");
  const c = decideRule(AL13, active, known(false, true), at(15));
  assert.deepEqual([c.state, c.action, c.clearReason], ["normal", "clear", "reset"]);
});

test("Auto Reset = no: stays active even when the condition clears", () => {
  const r = decideRule({ ...AL13, autoReset: false }, { state: "active", pendingSince: at(0) }, known(false, true), at(20));
  assert.deepEqual([r.state, r.action], ["active", "none"]);
});

test("unknown holds state: pending keeps its start, active stays active", () => {
  const pend = decideRule(AL13, { state: "pending", pendingSince: at(0) }, { kind: "unknown" }, at(10));
  assert.deepEqual([pend.state, pend.pendingSince.getTime(), pend.action], ["pending", at(0).getTime(), "none"]);
  assert.equal(decideRule(AL13, { state: "active", pendingSince: at(0) }, { kind: "unknown" }, at(10)).state, "active");
});

test("disabling a rule clears its active alarm", () => {
  const r = decideRule({ ...AL13, enabled: false }, { state: "active", pendingSince: at(0) }, known(true, false), at(10));
  assert.deepEqual([r.state, r.action, r.clearReason], ["normal", "clear", "rule_disabled"]);
});

test("an active alarm never raises again (one alarm per rule)", () => {
  assert.equal(decideRule(AL13, { state: "active", pendingSince: at(0) }, known(true, false), at(30)).action, "none");
});

test("acknowledged alarm: stays open without re-raising while the condition holds; a new occurrence raises again", () => {
  // Acknowledging only stamps the alarm row (acknowledged_at/by); the rule's
  // state stays "active", so every later poll with the level still low...
  let s = { state: "active", pendingSince: at(0) };
  for (const minute of [10, 20, 60, 600]) {
    const next = decideRule(AL13, s, assessRule(AL13, ctx({ "jackwell.level": 2.5 })), at(minute));
    assert.equal(next.action, "none", `no new alarm at minute ${minute}`);
    assert.equal(next.state, "active");
    s = next;
  }
  // ...and between the limit (3) and the reset level (3.5) it still holds.
  assert.equal(decideRule(AL13, s, assessRule(AL13, ctx({ "jackwell.level": 3.2 })), at(601)).action, "none");
  // Back past the reset level: cleared.
  const cleared = decideRule(AL13, s, assessRule(AL13, ctx({ "jackwell.level": 3.6 })), at(602));
  assert.equal(cleared.action, "clear");
  assert.equal(cleared.state, "normal");
  // Happens again later: pending, then a NEW alarm after the delay.
  const pending = decideRule(AL13, { state: "normal", pendingSince: null }, assessRule(AL13, ctx({ "jackwell.level": 2.5 })), at(700));
  assert.equal(pending.state, "pending");
  assert.equal(decideRule(AL13, pending, assessRule(AL13, ctx({ "jackwell.level": 2.5 })), at(706)).action, "raise");
});
