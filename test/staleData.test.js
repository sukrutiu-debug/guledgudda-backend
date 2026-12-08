import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assessRule, decideRule } from "../src/evaluator.js";
import { rulesFromSheet } from "../src/db/alarmSheetImport.js";
import { flattenReading, goodReadings, siteStatuses } from "../src/flattenReading.js";
import { guledguddaResponseAllOnline } from "../test-fixtures/guledguddaResponse.js";

/*
 * Simulation: the Pump House (PH) modem goes offline while the plant API keeps
 * sending its LAST values (what happened on 25 Nov 2026). Replays polls
 * through the real flattener and the real Guledgudda rules (guledgudda.xlsx),
 * the way pollJob does it: the evaluator gets only GOOD readings, and
 * "previous" is the previous poll's GOOD values (getLatestValues()).
 */

const SHEET = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "guledgudda.xlsx");
const RULES = rulesFromSheet(SHEET).rules.map((r) => ({ ...r, enabled: true }));
const rule = (id) => RULES.find((r) => r.id === id);
const T0 = new Date("2026-11-27T08:13:50Z");
const at = (min) => new Date(T0.getTime() + min * 60_000);

/** One poll of `response` at `now`: what storePoll stores and what the evaluator sees. */
function poll(response, now, previousSites = {}) {
  const sites = siteStatuses(response, { now, staleSeconds: 300, previous: previousSites });
  const stored = flattenReading(response, { sites });
  const good = goodReadings(stored);
  return { sites, stored, readings: new Map(good.map((r) => [r.parameterId, r.value])) };
}

/** A PH response: pump 1 running, outlet flowing. */
function phResponse({ status = "online", secondsAgo = 5, lastUpdateUtc = "2026-11-27T08:13:45.000Z", pump1 = 1, flow = 383.9 } = {}) {
  const r = guledguddaResponseAllOnline();
  const ph = r.sites.find((s) => s.siteCode === "PH");
  Object.assign(ph, { status, secondsAgo, lastUpdateUtc });
  ph.parameters = [
    { name: "SUMP", key: "SUMP_LEVEL_SENSOR", value: 3.078 },
    { name: "P1", key: "PUMP_1_ON", value: pump1 },
    { name: "P2", key: "PUMP_2_ON", value: 0 },
    { name: "FLOW", key: "FLOWMETER_FLOWRATE", value: flow },
    { name: "CL", key: "QUALITY_CHLORINE", value: 0.196 },
  ];
  return r;
}

/** Runs every rule of `ids` one step; returns { id: next state }. */
function step(ids, states, ctx, now) {
  const out = {};
  for (const id of ids) {
    const a = assessRule(rule(id), { frozen: new Map(), pollOk: true, ...ctx });
    out[id] = { ...decideRule(rule(id), states[id] ?? { state: "normal", pendingSince: null }, a, now), assessment: a.kind };
  }
  return out;
}

const PH_RULES = ["AL-9", "AL-10", "AL-11", "AL-14", "AL-23"];

test("PH modem offline: frozen values are stored flagged, never reach the evaluator, no alarm is raised or cleared", () => {
  // Poll 1 — PH online, pump 1 running, flow 383.9: all good.
  const p1 = poll(phResponse(), at(0));
  assert.equal(p1.sites.pump_house.quality, "good");
  assert.equal(p1.readings.get("pump_house.pump1_status"), 1);
  let states = step(["AL-1", ...PH_RULES], {}, { readings: p1.readings, previous: new Map() }, at(0));
  for (const id of ["AL-1", ...PH_RULES]) assert.equal(states[id].state, "normal", id);

  // Poll 2 — the modem drops: API says offline but repeats the same values.
  const p2 = poll(phResponse({ status: "offline", secondsAgo: 65 }), at(1));
  assert.equal(p2.sites.pump_house.quality, "offline");
  const ph = p2.stored.filter((r) => r.parameterId.startsWith("pump_house.") && r.parameterId !== "pump_house.rtu_status" && r.value !== null);
  assert.ok(ph.length >= 5 && ph.every((r) => r.quality === "offline"), "values kept for audit, flagged offline");
  assert.deepEqual([...p2.readings.keys()].filter((k) => k.startsWith("pump_house.")), ["pump_house.rtu_status"]);
  assert.equal(p2.readings.get("pump_house.rtu_status"), 0);
  states = step(["AL-1", ...PH_RULES], states, { readings: p2.readings, previous: p1.readings }, at(1));
  for (const id of PH_RULES) {
    assert.equal(states[id].assessment, "unknown", `${id} can't judge stale data`);
    assert.equal(states[id].action, "none", `${id} neither raised nor cleared`);
  }
  // The RTU-offline rule is the one that DOES react (after its 1-hour delay).
  assert.equal(states["AL-1"].state, "pending");

  // An hour of offline polls: only AL-1 raises.
  const p3 = poll(phResponse({ status: "offline", secondsAgo: 3665 }), at(61));
  states = step(["AL-1", ...PH_RULES], states, { readings: p3.readings, previous: new Map() }, at(61));
  assert.equal(states["AL-1"].action, "raise");
  for (const id of PH_RULES) assert.equal(states[id].action, "none", id);
});

test("PH says online but its data stopped updating -> stale, same protection", () => {
  // secondsAgo over the limit
  const old = poll(phResponse({ secondsAgo: 400 }), at(0));
  assert.equal(old.sites.pump_house.quality, "stale");
  assert.equal(old.readings.has("pump_house.outlet_flow_rate"), false);
  // secondsAgo looks fresh, but lastUpdateUtc hasn't moved for 6 minutes
  const first = poll(phResponse(), at(0));
  const prev = { pump_house: { lastUpdateUtc: first.sites.pump_house.lastUpdateUtc, lastUpdateChangedAt: first.sites.pump_house.lastUpdateChangedAt } };
  const later = poll(phResponse(), at(6), prev);
  assert.equal(later.sites.pump_house.quality, "stale");
  assert.equal(later.readings.get("pump_house.rtu_status"), 0);
  assert.equal(later.readings.has("pump_house.pump1_status"), false);
});

test("an alarm active before the outage is not cleared by stale values", () => {
  // AL-11 (no outlet flow with a pump running) is active; the modem drops
  // and the frozen values would look "cleared" (flow 383.9) — they're ignored.
  const active = { state: "active", pendingSince: at(-30) };
  const p = poll(phResponse({ status: "offline", secondsAgo: 120 }), at(0));
  const a = assessRule(rule("AL-11"), { readings: p.readings, previous: new Map(), pollOk: true, frozen: new Map() });
  assert.equal(a.kind, "unknown");
  assert.equal(decideRule(rule("AL-11"), active, a, at(0)).action, "none");
});

test("PH returns with pump 1 stopped: no false 'Run to Off' trip across the outage", () => {
  // Last good poll had pump 1 = 1; then offline polls; the latest_readings
  // row is offline, so getLatestValues() has no pump 1 value.
  const offline = poll(phResponse({ status: "offline", secondsAgo: 600 }), at(0));
  const back = poll(phResponse({ pump1: 0, lastUpdateUtc: "2026-11-27T09:13:45.000Z" }), at(60));
  assert.equal(back.sites.pump_house.quality, "good");
  const a = assessRule(rule("AL-9"), { readings: back.readings, previous: offline.readings, pollOk: true, frozen: new Map() });
  assert.equal(a.kind, "known");
  assert.equal(a.breach, false, "the stop happened during the outage — not judged as a trip");
});
