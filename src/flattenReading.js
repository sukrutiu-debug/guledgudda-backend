import { staleLimitFor } from "./config.js";
import { DERIVED, PARAMETERS, SITES, rtuStatusId } from "./plantMapping.js";

/** Reading / site quality (see migration 008_reading_quality.sql). */
export const QUALITY = Object.freeze({ GOOD: "good", STALE: "stale", OFFLINE: "offline", NO_DATA: "no_data" });

/** The API's site entry for one of our sites (by siteCode, else site name).
 * Sites the mapping doesn't know (e.g. a demo site sharing the endpoint) are
 * never looked at. */
function findSite(snapshot, siteId) {
  const code = SITES[siteId].siteCode;
  const sites = Array.isArray(snapshot?.sites) ? snapshot.sites : [];
  return sites.find((s) => s?.siteCode === code) ?? sites.find((s) => s?.site === code) ?? null;
}

/** Seconds since the site's own last update: the API's `secondsAgo` (worked
 * out on the plant server, so our clock plays no part), else from
 * `lastUpdateUtc`. null when neither is usable. */
function siteAgeSeconds(entry, now) {
  if (typeof entry.secondsAgo === "number" && Number.isFinite(entry.secondsAgo)) return entry.secondsAgo;
  const at = parseUtc(entry.lastUpdateUtc);
  return at ? Math.round((now.getTime() - at.getTime()) / 1000) : null;
}

function parseUtc(text) {
  const at = typeof text === "string" || text instanceof Date ? new Date(text) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
}

/**
 * Each mapped site's state in one plant API response, with its quality:
 * - no_data: the site isn't in the response;
 * - offline: the API lists it as anything but "online" (e.g. the Pump House
 *   modem is down — the API then keeps sending its last values);
 * - stale:   online, but its data is older than its limit (`secondsAgo`), its
 *   age can't be told, or its lastUpdateUtc hasn't moved for longer than the
 *   limit (needs `previous`, the stored site_status of the last poll);
 * - good:    otherwise.
 * The limit is SITE_STALE_SECONDS[_<siteCode>] (config.staleLimitFor);
 * `staleSeconds` overrides it for every site (tests).
 *
 * @param {{ now?: Date, staleSeconds?: number,
 *   previous?: Record<string, { lastUpdateUtc: string|Date|null, lastUpdateChangedAt: string|Date|null }> }} [options]
 */
export function siteStatuses(snapshot, { now = new Date(), staleSeconds, previous = {} } = {}) {
  const out = {};
  for (const [siteId, meta] of Object.entries(SITES)) {
    const limit = staleSeconds ?? staleLimitFor(meta.siteCode);
    const entry = findSite(snapshot, siteId);
    if (!entry) {
      out[siteId] = {
        present: false, online: false, fresh: false, quality: QUALITY.NO_DATA, apiStatus: null,
        lastUpdateUtc: null, lastUpdateChangedAt: null, ageSeconds: null, staleLimitSeconds: limit,
      };
      continue;
    }
    const ageSeconds = siteAgeSeconds(entry, now);
    const online = typeof entry.status === "string" && entry.status.trim().toLowerCase() === "online";
    const lastUpdateUtc = parseUtc(entry.lastUpdateUtc)?.toISOString() ?? null;

    // When did this site's lastUpdateUtc last move (on our clock)?
    const prev = previous[siteId];
    const prevUtc = parseUtc(prev?.lastUpdateUtc)?.toISOString() ?? null;
    const prevChanged = parseUtc(prev?.lastUpdateChangedAt);
    const lastUpdateChangedAt = lastUpdateUtc && prevUtc === lastUpdateUtc && prevChanged ? prevChanged : now;
    const unchangedTooLong = lastUpdateUtc !== null && now.getTime() - lastUpdateChangedAt.getTime() > limit * 1000;

    let quality = QUALITY.GOOD;
    if (!online) quality = QUALITY.OFFLINE;
    else if (ageSeconds === null || ageSeconds > limit || unchangedTooLong) quality = QUALITY.STALE;

    out[siteId] = {
      present: true,
      online,
      fresh: quality === QUALITY.GOOD,
      quality,
      apiStatus: entry.status ?? null,
      lastUpdateUtc,
      lastUpdateChangedAt: lastUpdateChangedAt.toISOString(),
      ageSeconds,
      staleLimitSeconds: limit,
    };
  }
  return out;
}

/** Numeric value of `key` in a site entry, or undefined. */
function valueOf(entry, key) {
  const p = Array.isArray(entry?.parameters) ? entry.parameters.find((x) => x?.key === key) : undefined;
  return typeof p?.value === "number" && Number.isFinite(p.value) ? p.value : undefined;
}

/**
 * Flattens one plant API response into the readings stored for this poll —
 * one per mapped parameter, EVERY poll, each with a quality:
 *   [{ parameterId, value, unit, quality }]
 * - a value the site sent: its site's quality (good / stale / offline) — a
 *   stale or offline site's values are stored for audit, never used;
 * - a value missing (or not a number), or its whole site missing: value null,
 *   quality no_data;
 * - derived values (DERIVED) from their inputs, same rules;
 * - "<site>.rtu_status" per site (1 = good, 0 = otherwise), always quality
 *   good — it IS our judgement of the site, what the "RTU Offline" alarms watch.
 *
 * `options.sites` (a siteStatuses() result) avoids working the sites out twice.
 */
export function flattenReading(snapshot, options = {}) {
  const sites = options.sites ?? siteStatuses(snapshot, options);
  const out = [];
  const byId = new Map();
  for (const p of PARAMETERS) {
    const site = sites[p.site];
    const value = site.present ? valueOf(findSite(snapshot, p.site), p.key) : undefined;
    const reading =
      value === undefined
        ? { parameterId: p.id, value: null, unit: p.unit, quality: QUALITY.NO_DATA }
        : { parameterId: p.id, value, unit: p.unit, quality: site.quality };
    out.push(reading);
    byId.set(p.id, reading);
  }
  for (const d of DERIVED) {
    const inputs = d.inputs.map((id) => byId.get(id));
    const complete = inputs.every((r) => r && r.value !== null);
    out.push(
      complete
        ? {
            parameterId: d.id,
            value: Number(d.compute(...inputs.map((r) => r.value)).toFixed(4)),
            unit: d.unit,
            quality: inputs[0].quality,
          }
        : { parameterId: d.id, value: null, unit: d.unit, quality: QUALITY.NO_DATA },
    );
  }
  for (const [siteId, s] of Object.entries(sites)) {
    out.push({ parameterId: rtuStatusId(siteId), value: s.fresh ? 1 : 0, unit: null, quality: QUALITY.GOOD });
  }
  return out;
}

/** Only the readings that may be used (alarms, live values): quality good. */
export const goodReadings = (readings) => readings.filter((r) => r.quality === QUALITY.GOOD && r.value !== null);

/** Every numeric parameter value of the MAPPED (Guledgudda) sites in the raw
 * response, whatever their quality — for the Communication "all values are
 * 0" check. Other sites sharing the endpoint (e.g. "demooht") are ignored. */
export function allApiValues(snapshot) {
  return mappedSiteEntries(snapshot).flatMap((entry) =>
    (Array.isArray(entry.parameters) ? entry.parameters : [])
      .map((p) => p?.value)
      .filter((v) => typeof v === "number" && Number.isFinite(v)),
  );
}

/** The mapped sites' entries in a raw response (Communication / Data Logger
 * look at these only). */
export function mappedSiteEntries(snapshot) {
  return Object.keys(SITES)
    .map((siteId) => findSite(snapshot, siteId))
    .filter(Boolean);
}
