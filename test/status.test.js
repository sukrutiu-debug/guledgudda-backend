import test from "node:test";
import assert from "node:assert/strict";
import { allValuesZero, communicationStatus, dataLoggerStatus, latestSiteUpdate } from "../src/routes/status.js";
import { guledguddaResponse } from "../test-fixtures/guledguddaResponse.js";

/** Every parameter value of every site set to `v` (nulls stay null). */
const allSetTo = (r, v) => ({
  ...r,
  sites: r.sites.map((s) => ({ ...s, parameters: s.parameters.map((p) => ({ ...p, value: p.value === null ? null : v })) })),
});

test("Normal for a successful response with real values (a few zeros don't matter)", () => {
  const r = guledguddaResponse();
  r.sites[0].parameters[1].value = 0;
  assert.equal(communicationStatus({ ok: true, snapshot: r }).status, "normal");
});

test("Fault when there is no completed request yet", () => {
  assert.equal(communicationStatus(null).status, "fault");
});

test("Fault when the latest request failed (network error, timeout, non-200, error response)", () => {
  for (const error of ["ECONNREFUSED", "Plant data logger did not respond within 8000 ms.", "Plant data logger returned an error (HTTP 500)."]) {
    const r = communicationStatus({ ok: false, error, snapshot: null });
    assert.equal(r.status, "fault");
    assert.match(r.reason, /failed/);
  }
});

test("Fault when every parameter value is 0", () => {
  const r = communicationStatus({ ok: true, snapshot: allSetTo(guledguddaResponse(), 0) });
  assert.equal(r.status, "fault");
  assert.match(r.reason, /every parameter value is 0/);
});

test("missing / null / non-numeric values are ignored, not treated as zero", () => {
  const r = guledguddaResponse();
  r.sites[0].parameters[0].value = "n/a";
  assert.equal(allValuesZero(r), false);
  // All zero apart from a null (OHT FLOWMETER_1_TODAYS) -> still all-zero.
  assert.equal(allValuesZero(allSetTo(guledguddaResponse(), 0)), true);
});

test("another project's site on the endpoint can't hide an all-zero Guledgudda answer", () => {
  const r = allSetTo(guledguddaResponse(), 0);
  const demo = r.sites.find((s) => s.siteCode === "demooht");
  demo.parameters = demo.parameters.map((p) => ({ ...p, value: 42 }));
  assert.equal(allValuesZero(r), true);
  assert.equal(communicationStatus({ ok: true, snapshot: r }).status, "fault");
});

test("a response with no numeric values at all counts as all-zero", () => {
  assert.equal(allValuesZero({ status: 200, sites: [] }), true);
  assert.equal(allValuesZero(null), true);
});

test("an offline / stale site does NOT make Communication Fault", () => {
  // The fixture's Pump House is offline for two days; the other sites answer.
  assert.equal(communicationStatus({ ok: true, snapshot: guledguddaResponse() }).status, "normal");
});

test("Data Logger time = our fetch time minus the plant's smallest secondsAgo (clock skew can't matter)", () => {
  // This server's clock runs 3 minutes ahead of the plant's: the response says
  // the newest data is 7 s old, fetched (on our clock) at 08:16:49.
  const fetchedAt = new Date("2026-11-27T08:16:49Z");
  const t = latestSiteUpdate(guledguddaResponse(), fetchedAt);
  assert.equal(t.toISOString(), "2026-11-27T08:16:42.000Z");
  // A minute later on our clock the data is 1 minute old — Normal, not Fault.
  assert.equal(dataLoggerStatus(t, new Date("2026-11-27T08:17:49Z"), 3).status, "normal");
  // Without secondsAgo: falls back to lastUpdateUtc.
  const r = guledguddaResponse();
  r.sites.forEach((s) => delete s.secondsAgo);
  assert.equal(latestSiteUpdate(r, fetchedAt).toISOString(), "2026-11-27T08:13:42.000Z");
});

test("Data Logger fallback uses the newest site lastUpdateUtc (UTC)", () => {
  assert.equal(latestSiteUpdate(guledguddaResponse()).toISOString(), "2026-11-27T08:13:42.000Z");
  assert.equal(latestSiteUpdate({ sites: [] }), null);
  const now = new Date("2026-11-27T08:20:00Z");
  assert.equal(dataLoggerStatus(new Date("2026-11-27T08:10:00Z"), now, 3).status, "fault");
  assert.equal(dataLoggerStatus(new Date("2026-11-27T08:18:30Z"), now, 3).status, "normal");
});
