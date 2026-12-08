import test from "node:test";
import assert from "node:assert/strict";
import { QUALITY, allApiValues, flattenReading, goodReadings, siteStatuses } from "../src/flattenReading.js";
import { DERIVED, PARAMETERS, SITES } from "../src/plantMapping.js";
import { buildSnapshot } from "../src/snapshot.js";
import { guledguddaResponse, guledguddaResponseAllOnline } from "../test-fixtures/guledguddaResponse.js";

const now = new Date("2026-11-27T08:13:50Z");
const byId = (readings) => Object.fromEntries(readings.map((r) => [r.parameterId, r]));

test("mapping: ids are unique, one site + key each, sites known", () => {
  const ids = PARAMETERS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  const keys = PARAMETERS.map((p) => `${p.site}/${p.key}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const p of PARAMETERS) {
    assert.ok(SITES[p.site], p.id);
    assert.ok(p.id.startsWith(`${p.site}.`), p.id);
  }
});

test("site quality: good vs offline / stale / missing", () => {
  const s = siteStatuses(guledguddaResponse(), { now, staleSeconds: 300 });
  assert.equal(s.glsr_zone_3.quality, QUALITY.GOOD);
  assert.equal(s.oht_zone_1_2.quality, QUALITY.GOOD);
  assert.equal(s.pump_house.quality, QUALITY.OFFLINE, "API status offline");
  assert.equal(s.pump_house.fresh, false);
  assert.equal(s.pump_house.lastUpdateUtc, "2026-11-25T03:57:01.000Z");
  const missing = siteStatuses({ sites: [] }, { now, staleSeconds: 300 });
  assert.equal(missing.pump_house.quality, QUALITY.NO_DATA);
  // Online but older than the limit -> stale.
  const r = guledguddaResponse();
  r.sites[0].secondsAgo = 301;
  assert.equal(siteStatuses(r, { now, staleSeconds: 300 }).glsr_zone_3.quality, QUALITY.STALE);
  // Online with no age at all -> stale (can't be verified).
  const r2 = guledguddaResponse();
  delete r2.sites[0].secondsAgo;
  delete r2.sites[0].lastUpdateUtc;
  assert.equal(siteStatuses(r2, { now, staleSeconds: 300 }).glsr_zone_3.quality, QUALITY.STALE);
});

test("site quality: online but lastUpdateUtc hasn't moved for longer than the limit -> stale", () => {
  const r = guledguddaResponse(); // GLSR lastUpdateUtc 08:13:42, secondsAgo 7 (API claims fresh)
  const first = siteStatuses(r, { now, staleSeconds: 300 });
  assert.equal(first.glsr_zone_3.quality, QUALITY.GOOD);
  assert.equal(first.glsr_zone_3.lastUpdateChangedAt, now.toISOString());
  const previous = { glsr_zone_3: { lastUpdateUtc: first.glsr_zone_3.lastUpdateUtc, lastUpdateChangedAt: first.glsr_zone_3.lastUpdateChangedAt } };
  // 4 minutes later, same lastUpdateUtc: still within the limit.
  const t4 = new Date(now.getTime() + 4 * 60_000);
  assert.equal(siteStatuses(r, { now: t4, staleSeconds: 300, previous }).glsr_zone_3.quality, QUALITY.GOOD);
  // 6 minutes later, still the same lastUpdateUtc: stale, though secondsAgo says 7.
  const t6 = new Date(now.getTime() + 6 * 60_000);
  const later = siteStatuses(r, { now: t6, staleSeconds: 300, previous });
  assert.equal(later.glsr_zone_3.quality, QUALITY.STALE);
  assert.equal(later.glsr_zone_3.lastUpdateChangedAt, now.toISOString(), "keeps when it last moved");
  // It moves again -> good, and the clock restarts.
  r.sites[0].lastUpdateUtc = "2026-11-27T08:19:40.000Z";
  const moved = siteStatuses(r, { now: t6, staleSeconds: 300, previous });
  assert.equal(moved.glsr_zone_3.quality, QUALITY.GOOD);
  assert.equal(moved.glsr_zone_3.lastUpdateChangedAt, t6.toISOString());
});

test("flatten: one reading per parameter with its quality; offline site's values stored flagged, never good", () => {
  const readings = flattenReading(guledguddaResponse(), { now, staleSeconds: 300 });
  const r = byId(readings);
  assert.equal(readings.length, PARAMETERS.length + DERIVED.length + Object.keys(SITES).length);
  assert.deepEqual(r["glsr_zone_3.old_tank_level"], { parameterId: "glsr_zone_3.old_tank_level", value: 3.1, unit: "m", quality: "good" });
  assert.equal(r["glsr_zone_3.new_outlet_flow_rate"].unit, "m³/h");
  assert.equal(r["oht_zone_1_2.inlet_totalizer"].value, 63174.6);
  assert.deepEqual(r["oht_zone_1_2.inlet_days_total"], { parameterId: "oht_zone_1_2.inlet_days_total", value: null, unit: "m³", quality: "no_data" }, "null value -> no_data, never 0");
  assert.deepEqual(r["pump_house.sump_level"], { parameterId: "pump_house.sump_level", value: 3.0, unit: "m", quality: "offline" }, "offline site's frozen value kept, flagged");
  assert.equal(r["pump_house.pump1_hours_today"].quality, "offline", "derived from offline inputs is offline");
  assert.equal(r["pump_house.turbidity"].quality, "no_data", "not sent at all");
  assert.equal(r["glsr_zone_3.rtu_status"].value, 1);
  assert.equal(r["oht_zone_1_2.rtu_status"].value, 1);
  assert.equal(r["pump_house.rtu_status"].value, 0);
  assert.ok(Object.values(r).filter((x) => x.parameterId.endsWith("rtu_status")).every((x) => x.quality === "good"));
  // What the evaluator would see: no Pump House value at all except its RTU flag.
  const good = goodReadings(readings).map((x) => x.parameterId);
  assert.deepEqual(good.filter((id) => id.startsWith("pump_house.")), ["pump_house.rtu_status"]);
  // The demo site sharing the endpoint is never stored.
  assert.ok(readings.every((x) => !x.parameterId.startsWith("demooht")));
});

test("flatten: derived running hours today = hours + minutes / 60", () => {
  const r = byId(flattenReading(guledguddaResponseAllOnline(), { now, staleSeconds: 300 }));
  assert.equal(r["pump_house.pump1_hours_today"].value, 5.5);
  assert.equal(r["pump_house.pump1_hours_today"].quality, "good");
  assert.equal(r["pump_house.pump1_status"].value, 1);
  assert.equal(r["pump_house.pump2_hours_today"].quality, "no_data", "inputs missing -> no_data");
});

test("allApiValues: every numeric value of the GULEDGUDDA sites only (demo site ignored)", () => {
  const values = allApiValues(guledguddaResponse());
  assert.equal(values.length, 8 + 3 + 4); // OHT's null is left out; demooht's 2 are not counted
});

const t = (iso) => new Date(iso);
const site = (quality, extra = {}) => ({
  quality, apiStatus: quality === "offline" ? "offline" : "online", lastUpdateUtc: t("2026-11-27T08:13:40Z"),
  lastUpdateChangedAt: t("2026-11-27T08:13:00Z"), ageSeconds: 10, staleLimitSeconds: 300,
  checkedAt: t("2026-11-27T08:13:00Z"), lastGoodAt: t("2026-11-27T08:13:00Z"), ...extra,
});

test("snapshot: numbers only for current good readings; stale / offline values are null with their quality", () => {
  const latest = [
    { parameterId: "oht_zone_1_2.rtu_status", value: 1, unit: null, quality: "good", recordedAt: t("2026-11-27T08:13:00Z") },
    { parameterId: "oht_zone_1_2.tank_level", value: 3.6, unit: "m", quality: "good", recordedAt: t("2026-11-27T08:13:00Z"), lastGoodAt: t("2026-11-27T08:13:00Z") },
    { parameterId: "pump_house.rtu_status", value: 0, unit: null, quality: "good", recordedAt: t("2026-11-27T08:13:00Z") },
    // The API's frozen Pump House value, stored flagged offline.
    { parameterId: "pump_house.sump_level", value: 3.0, unit: "m", quality: "offline", recordedAt: t("2026-11-27T08:13:00Z"), lastGoodAt: null },
    { parameterId: "glsr_zone_3.rtu_status", value: 1, unit: null, quality: "good", recordedAt: t("2026-11-27T08:13:00Z") },
    { parameterId: "glsr_zone_3.old_tank_level", value: 3.1, unit: "m", quality: "good", recordedAt: t("2026-11-27T08:00:00Z"), lastGoodAt: t("2026-11-27T08:00:00Z") },
  ];
  const siteStatus = {
    oht_zone_1_2: site("good"),
    glsr_zone_3: site("good"),
    pump_house: site("offline", { lastUpdateUtc: t("2026-11-25T03:57:01Z"), lastGoodAt: null }),
  };
  const snap = buildSnapshot(latest, siteStatus, { now: t("2026-11-27T08:14:00Z"), freshForMs: 3 * 60_000 });
  assert.equal(snap.sites.oht_zone_1_2.online, true);
  assert.equal(snap.sites.pump_house.online, false);
  assert.equal(snap.sites.pump_house.quality, "offline");
  assert.equal(snap.sites.pump_house.lastUpdateUtc, "2026-11-25T03:57:01.000Z", "time of the last real update");
  assert.deepEqual(snap.values["oht_zone_1_2.tank_level"], {
    value: 3.6, unit: "m", quality: "good", recordedAt: "2026-11-27T08:13:00.000Z", lastGoodAt: "2026-11-27T08:13:00.000Z",
  });
  const sump = snap.values["pump_house.sump_level"];
  assert.equal(sump.value, null, "the frozen number is never passed on");
  assert.equal(sump.quality, "offline");
  assert.equal(sump.lastKnownValue, 3.0, "frozen number passed separately, display only");
  assert.equal(sump.lastKnownAt, "2026-11-25T03:57:01.000Z", "as of the site's last update");
  assert.equal(snap.values["oht_zone_1_2.tank_level"].lastKnownValue, undefined, "good values carry no last-known");
  assert.equal(snap.values["pump_house.pump1_status"].value, null);
  assert.equal(snap.values["pump_house.pump1_status"].quality, "offline");
  const old = snap.values["glsr_zone_3.old_tank_level"];
  assert.equal(old.value, null, "an old value of a good site is not current");
  assert.equal(old.quality, "no_data");
  assert.equal(old.lastKnownValue ?? null, null, "only offline / stale readings have a last-known value");
  assert.equal(snap.lastPolledAt, "2026-11-27T08:13:00.000Z");
});

test("snapshot: a stopped poller makes every site no_data", () => {
  const latest = [{ parameterId: "oht_zone_1_2.tank_level", value: 3.6, unit: "m", quality: "good", recordedAt: t("2026-11-27T08:13:00Z") }];
  const snap = buildSnapshot(latest, { oht_zone_1_2: site("good") }, { now: t("2026-11-27T09:00:00Z"), freshForMs: 3 * 60_000 });
  assert.equal(snap.sites.oht_zone_1_2.quality, "no_data");
  assert.equal(snap.sites.oht_zone_1_2.online, false);
  assert.equal(snap.values["oht_zone_1_2.tank_level"].value, null);
  assert.equal(snap.sites.pump_house.quality, "no_data", "never polled");
});
