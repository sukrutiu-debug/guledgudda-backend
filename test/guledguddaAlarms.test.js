import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assessRule, decideRule, effectiveDelaySeconds, frozenKey } from "../src/evaluator.js";
import { rulesFromSheet } from "../src/db/alarmSheetImport.js";
import { flattenReading, goodReadings } from "../src/flattenReading.js";
import { PARAMETERS, DERIVED, SITES, rtuStatusId } from "../src/plantMapping.js";
import { guledguddaResponse, guledguddaResponseAllOnline } from "../test-fixtures/guledguddaResponse.js";

// The real Guledgudda rules, parsed from guledgudda.xlsx exactly as
// `npm run alarms:import` does (keys from src/db/guledguddaAlarmKeys.js).
const SHEET = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "guledgudda.xlsx");
const parsed = rulesFromSheet(SHEET);
const rule = (id, extra = {}) => ({ ...parsed.rules.find((r) => r.id === id), enabled: true, ...extra });

const ctxFrom = (response, extra = {}) => ({
  // What the evaluator gets: good readings only (storePoll's readingsByParam).
  readings: new Map(goodReadings(flattenReading(response, { now: new Date("2026-11-27T08:13:50Z"), staleSeconds: 300 })).map((r) => [r.parameterId, r.value])),
  previous: new Map(),
  pollOk: true,
  frozen: new Map(),
  ...extra,
});
const T0 = new Date("2026-11-27T08:00:00Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);
const normal = { state: "normal", pendingSince: null };

test("the sheet imports cleanly: 50 rules, every mapped key is a real stored parameter", () => {
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.rules.length, 50);
  const stored = new Set([...PARAMETERS.map((p) => p.id), ...DERIVED.map((d) => d.id), ...Object.keys(SITES).map(rtuStatusId)]);
  for (const r of parsed.rules) {
    if (r.parameterId) assert.ok(stored.has(r.parameterId), `${r.id} -> ${r.parameterId}`);
    for (const p of r.trigger.interlock?.parameterIds ?? r.trigger.runningParameterIds ?? []) assert.ok(stored.has(p), `${r.id} interlock ${p}`);
  }
  const unmapped = parsed.rules.filter((r) => !r.parameterId).map((r) => r.id);
  assert.deepEqual(unmapped, ["AL-4", "AL-5", "AL-35", "AL-36", "AL-37", "AL-48", "AL-49", "AL-50"]);
});

test("sheet settings kept: delays, severities, auto reset, 'Constant Data for 24 Hours'", () => {
  assert.equal(rule("AL-1").delaySeconds, 3600);
  assert.equal(rule("AL-9").delaySeconds, 0);
  assert.equal(rule("AL-9").severity, "critical");
  assert.equal(rule("AL-12").delaySeconds, 300);
  assert.ok(parsed.rules.every((r) => r.autoReset));
  const frozen = rule("AL-47");
  assert.deepEqual(frozen.trigger, { kind: "frozen_value", parameterId: "glsr_zone_3.new_tank_level", durationSeconds: 86400 });
  // The 24-hour window IS the delay (not 24 h on top of 24 h), as in Alnavar.
  assert.equal(effectiveDelaySeconds(frozen), 0);
});

test("AL-1 Pump House RTU offline: the offline site's rtu_status 0 breaches; raised only after 1 hour", () => {
  const r = rule("AL-1");
  const a = assessRule(r, ctxFrom(guledguddaResponse()));
  assert.equal(a.breach, true);
  const pending = decideRule(r, normal, a, at(0));
  assert.equal(pending.state, "pending");
  assert.equal(decideRule(r, pending, a, at(59)).state, "pending");
  assert.equal(decideRule(r, pending, a, at(60)).action, "raise");
  // OHT / GLSR are online: their RTU rules don't breach.
  assert.equal(assessRule(rule("AL-2"), ctxFrom(guledguddaResponse())).breach, false);
  assert.equal(assessRule(rule("AL-3"), ctxFrom(guledguddaResponse())).breach, false);
});

test("an offline site's values are unknown, never compared (no false Low/High)", () => {
  const a = assessRule(rule("AL-12", { lowLimit: 1, lowLimitReset: 1.5 }), ctxFrom(guledguddaResponse()));
  assert.equal(a.kind, "unknown");
});

test("threshold with reset level (OHT level low AL-32): hysteresis", () => {
  const r = rule("AL-32", { lowLimit: 4, lowLimitReset: 4.5 });
  assert.equal(assessRule(r, ctxFrom(guledguddaResponse())).breach, true, "fixture OHT level 3.6 < 4");
  const ctx = (v) => ({ readings: new Map([["oht_zone_1_2.tank_level", v]]), previous: new Map(), pollOk: true, frozen: new Map() });
  assert.equal(assessRule(r, ctx(4.2)).cleared, false, "above the limit but below the reset");
  assert.equal(assessRule(r, ctx(4.5)).cleared, true);
});

test("pump interlock (AL-15 pump 1 pressure low): only while PW Pump 1 runs", () => {
  const r = rule("AL-15", { lowLimit: 1, lowLimitReset: 1.5 });
  const ctx = (status, pressure) => ({
    readings: new Map([["pump_house.pump1_status", status], ["pump_house.pump1_pressure", pressure]]),
    previous: new Map(), pollOk: true, frozen: new Map(),
  });
  assert.equal(assessRule(r, ctx(1, 0.5)).breach, true);
  assert.equal(assessRule(r, ctx(0, 0.5)).breach, false);
});

test("AL-9 PW Pump 1 trip: run -> off raises immediately", () => {
  const r = rule("AL-9");
  const a = assessRule(r, {
    readings: new Map([["pump_house.pump1_status", 0]]),
    previous: new Map([["pump_house.pump1_status", 1]]),
    pollOk: true, frozen: new Map(),
  });
  assert.equal(a.breach, true);
  assert.equal(decideRule(r, normal, a, at(0)).action, "raise");
});

test("AL-11 no outlet flow with a PW pump running", () => {
  const r = rule("AL-11");
  const ctx = (p1, flow) => ({
    readings: new Map([["pump_house.pump1_status", p1], ["pump_house.pump2_status", 0], ["pump_house.outlet_flow_rate", flow]]),
    previous: new Map(), pollOk: true, frozen: new Map(),
  });
  assert.equal(assessRule(r, ctx(1, 0)).breach, true);
  assert.equal(assessRule(r, ctx(0, 0)).breach, false);
  // A value the plant didn't send (fixture: no outlet flow) = unknown, never a guess.
  assert.equal(assessRule(r, ctxFrom(guledguddaResponseAllOnline())).kind, "unknown");
});

test("AL-47 Constant Data for 24 Hours: frozen window -> fault", () => {
  const r = rule("AL-47");
  const key = frozenKey("glsr_zone_3.new_tank_level", 86400);
  const frozenCtx = (frozen) => ({ ...ctxFrom(guledguddaResponse()), frozen: new Map([[key, { covered: true, frozen, value: frozen ? 0 : null }]]) });
  assert.equal(assessRule(r, frozenCtx(true)).breach, true);
  assert.equal(assessRule(r, frozenCtx(false)).cleared, true);
});

test("one active alarm per rule; acknowledged alarm doesn't re-raise; clears at reset", () => {
  const r = rule("AL-32", { lowLimit: 4, lowLimitReset: 4.5 });
  const breach = { kind: "known", breach: true, cleared: false, value: 3.6 };
  const active = { state: "active", pendingSince: at(0), activeAlarmId: 1 };
  assert.notEqual(decideRule(r, active, breach, at(10)).action, "raise");
  const cleared = decideRule(r, active, { kind: "known", breach: false, cleared: true, value: 4.6 }, at(20));
  assert.equal(cleared.action, "clear");
});

test("PMP and PMP RTU rules have no variable: never judged, so never raised", () => {
  for (const id of ["AL-4", "AL-35", "AL-50"]) {
    const r = rule(id, id === "AL-35" ? { lowLimit: 1, lowLimitReset: 1.5 } : {});
    const a = assessRule(r, ctxFrom(guledguddaResponse()));
    assert.notEqual(a.kind, "known", id);
    assert.equal(decideRule(r, normal, a, at(0)).action ?? "none", "none", id);
  }
});
