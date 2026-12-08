import { PARAMETERS, DERIVED, SITES } from "./plantMapping.js";
import { QUALITY } from "./flattenReading.js";

/**
 * GET /readings/snapshot — the frontend's one read of current plant values.
 *
 *   { checkedAt, lastPolledAt,
 *     sites:  { pump_house: { label, online, quality, apiStatus, lastUpdateUtc,
 *                             ageSeconds, staleLimitSeconds, checkedAt, lastGoodAt }, ... },
 *     values: { "pump_house.sump_level": { value, unit, quality, recordedAt, lastGoodAt }, ... } }
 *
 * A value is a NUMBER only when it is current and good: stored by a recent
 * poll (at most `freshForMs` ago) with quality "good", for a site whose
 * latest state is good. Everything else is `value: null` with its quality —
 * "stale" / "offline" (the site's modem is down or its data is old), or
 * "no_data" (not sent, or the poller has stopped). For stale / offline the
 * frozen number the plant API still sends is passed SEPARATELY as
 * `lastKnownValue` (+ `lastKnownAt`), for a greyed "last known" display only.
 *
 * `lastUpdateUtc` is the site's own last update as the plant API reports it —
 * for an offline site, the time of its last real (good) update. `lastGoodAt`
 * is when this backend last stored a good reading. Times are UTC ISO strings
 * (the frontend shows IST).
 *
 * @param {{ parameterId: string, value: number|null, unit: string|null, quality?: string,
 *           recordedAt: Date, lastGoodAt?: Date|null }[]} latest  latest_readings rows
 * @param {Record<string, object> | null} siteStatus  getSiteStatus() (site_status rows)
 */
export function buildSnapshot(latest, siteStatus, { now = new Date(), freshForMs }) {
  const byId = new Map(latest.map((r) => [r.parameterId, r]));
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  const isRecent = (at) => Boolean(at) && now.getTime() - new Date(at).getTime() <= freshForMs;

  const sites = {};
  for (const [siteId, meta] of Object.entries(SITES)) {
    const st = siteStatus?.[siteId];
    // A site the poller hasn't judged recently (stopped poller, failed polls) has no data.
    const quality = st && isRecent(st.checkedAt) ? st.quality : QUALITY.NO_DATA;
    sites[siteId] = {
      label: meta.label,
      online: quality === QUALITY.GOOD,
      quality,
      apiStatus: st?.apiStatus ?? null,
      lastUpdateUtc: iso(st?.lastUpdateUtc),
      ageSeconds: st?.ageSeconds ?? null,
      staleLimitSeconds: st?.staleLimitSeconds ?? null,
      checkedAt: iso(st?.checkedAt),
      lastGoodAt: iso(st?.lastGoodAt),
    };
  }

  const values = {};
  const siteOf = new Map([...PARAMETERS.map((p) => [p.id, p.site]), ...DERIVED.map((d) => [d.id, d.id.split(".")[0]])]);
  for (const [id, siteId] of siteOf) {
    const r = byId.get(id);
    const site = sites[siteId];
    const recent = r !== undefined && isRecent(r.recordedAt);
    const good = site.online && recent && (r.quality ?? QUALITY.GOOD) === QUALITY.GOOD && r.value !== null;
    values[id] = good
      ? { value: r.value, unit: r.unit, quality: QUALITY.GOOD, recordedAt: iso(r.recordedAt), lastGoodAt: iso(r.recordedAt) }
      : {
          value: null,
          unit: r?.unit ?? null,
          // The site's own state explains the gap first (offline / stale);
          // otherwise the reading's (e.g. a sensor the site didn't send).
          quality: site.quality !== QUALITY.GOOD ? site.quality : recent ? (r.quality ?? QUALITY.NO_DATA) : QUALITY.NO_DATA,
          recordedAt: iso(r?.recordedAt),
          lastGoodAt: iso(r?.lastGoodAt),
          // DISPLAY ONLY: the number the plant API still sends for an offline /
          // stale site (its last known value, as of the site's own last
          // update). Shown greyed as "last known"; `value` stays null, so
          // alarms, card statuses, trends and reports never use it.
          lastKnownValue:
            recent && (r.quality === QUALITY.OFFLINE || r.quality === QUALITY.STALE) && r.value !== null
              ? r.value
              : null,
          lastKnownAt: site.lastUpdateUtc,
        };
  }

  const lastPolledAt = latest.reduce((max, r) => (!max || r.recordedAt > max ? r.recordedAt : max), null);
  return {
    checkedAt: now.toISOString(),
    lastPolledAt: iso(lastPolledAt),
    sites,
    values,
  };
}
