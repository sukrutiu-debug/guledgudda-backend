/** A synthetic plant API response in the Guledgudda shape (see
 * src/plantMapping.js) — invented values, no real device identifiers. Two
 * sites online and fresh, the Pump House offline for two days. */
export function guledguddaResponse(overrides = {}) {
  const p = (key, value) => ({ name: key, key, value });
  return {
    status: 200,
    generatedAt: "2026-11-27 13:43:49",
    timezone: "Asia/Kolkata",
    siteCount: 3,
    sites: [
      {
        site: "GLSR",
        siteCode: "GLSR",
        status: "online",
        lastUpdate: "2026-11-27 13:43:42",
        lastUpdateUtc: "2026-11-27T08:13:42.000Z",
        secondsAgo: 7,
        parameters: [
          p("TANK_LEVEL_SENSOR_OLD", 3.1),
          p("TANK_LEVEL_SENSOR_NEW", 2.4),
          p("FLOWMETER_1_FLOWRATE_OLD", 28.6),
          p("FLOWMETER_1_TOTALIZER_OLD", 9205.12),
          p("FLOWMETER_1_TODAYS_OLD", 120.5),
          p("FLOWMETER_2_FLOWRATE_NEW", 24.7),
          p("FLOWMETER_2_TOTALIZER_NEW", 61773.54),
          p("FLOWMETER_2_TODAYS_NEW", 98.2),
        ],
      },
      {
        site: "OHT1",
        siteCode: "OHT1",
        status: "online",
        lastUpdate: "2026-11-27 13:43:41",
        lastUpdateUtc: "2026-11-27T08:13:41.000Z",
        secondsAgo: 8,
        parameters: [
          p("TANK_LEVEL_SENSOR", 3.6),
          p("FLOWMETER_1_FLOWRATE", 77.7),
          p("FLOWMETER_1_TOTALIZER", 63174.6),
          p("FLOWMETER_1_TODAYS", null),
        ],
      },
      {
        site: "Pump House",
        siteCode: "PH",
        status: "offline",
        lastUpdate: "2026-11-25 09:27:01",
        lastUpdateUtc: "2026-11-25T03:57:01.000Z",
        secondsAgo: 188208,
        parameters: [p("SUMP_LEVEL_SENSOR", 3.0), p("PUMP_1_ON", 1), p("PUMP_1_ON_TIME_TODAY_HOURS", 5), p("PUMP_1_ON_TIME_TODAY_MINUTS", 30)],
      },
      {
        // Another project's site on the same endpoint: never Guledgudda data.
        site: "demooht",
        siteCode: "demooht",
        status: "online",
        lastUpdate: "2026-11-27 13:43:45",
        lastUpdateUtc: "2026-11-27T08:13:45.000Z",
        secondsAgo: 4,
        parameters: [p("LEVEL_METERS", 2.52), p("DAILY_DEMAND", 30050)],
      },
    ],
    ...overrides,
  };
}

/** The same response with the Pump House online and fresh. */
export function guledguddaResponseAllOnline() {
  const r = guledguddaResponse();
  const ph = r.sites.find((s) => s.siteCode === "PH");
  Object.assign(ph, { status: "online", lastUpdateUtc: "2026-11-27T08:13:40.000Z", secondsAgo: 9 });
  return r;
}
