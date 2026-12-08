/**
 * Guledgudda plant API -> stored parameter mapping. THE ONLY FILE that knows
 * the plant API's site codes and parameter keys: if the API changes, edit
 * this file (nothing else in the backend or frontend names an API key).
 *
 * The plant API (PLANT_API_URL) answers with sites, each with its own
 * parameters:
 *   { status, generatedAt (IST), timezone: "Asia/Kolkata", siteCount,
 *     sites: [{ site, siteCode, status: "online"|"offline", lastUpdate (IST),
 *               lastUpdateUtc (UTC ISO), secondsAgo, parameters: [{ name, key, value }] }] }
 * The API sends no units; the unit of each parameter is set here.
 *
 * Every stored parameter gets a stable id "<site>.<field>" — the id used by
 * readings, history, reports, trends and alarm rules. `pdf` is the line
 * number in the KUWSDB.pdf mapping document.
 */

/** Our site id -> the plant API's siteCode (falls back to `site`). */
export const SITES = {
  pump_house: { siteCode: "PH", label: "Pure Water Pump House" },
  oht_zone_1_2: { siteCode: "OHT1", label: "OHT (Zone 1-2)" },
  glsr_zone_3: { siteCode: "GLSR", label: "GLSR's (Zone 3)" },
};

/** Stored parameter id -> { site, API key, unit }. */
export const PARAMETERS = [
  // GLSR's (Zone 3) — Old and New GLSR, outlet flow meters
  { id: "glsr_zone_3.old_tank_level", site: "glsr_zone_3", key: "TANK_LEVEL_SENSOR_OLD", unit: "m", pdf: 18 },
  { id: "glsr_zone_3.new_tank_level", site: "glsr_zone_3", key: "TANK_LEVEL_SENSOR_NEW", unit: "m", pdf: 21 },
  { id: "glsr_zone_3.old_outlet_flow_rate", site: "glsr_zone_3", key: "FLOWMETER_1_FLOWRATE_OLD", unit: "m³/h", pdf: 24 },
  { id: "glsr_zone_3.old_outlet_totalizer", site: "glsr_zone_3", key: "FLOWMETER_1_TOTALIZER_OLD", unit: "m³", pdf: 27 },
  { id: "glsr_zone_3.old_outlet_days_total", site: "glsr_zone_3", key: "FLOWMETER_1_TODAYS_OLD", unit: "m³", pdf: 30 },
  { id: "glsr_zone_3.new_outlet_flow_rate", site: "glsr_zone_3", key: "FLOWMETER_2_FLOWRATE_NEW", unit: "m³/h", pdf: 33 },
  { id: "glsr_zone_3.new_outlet_totalizer", site: "glsr_zone_3", key: "FLOWMETER_2_TOTALIZER_NEW", unit: "m³", pdf: 36 },
  { id: "glsr_zone_3.new_outlet_days_total", site: "glsr_zone_3", key: "FLOWMETER_2_TODAYS_NEW", unit: "m³", pdf: 39 },

  // OHT (Zone 1-2) — inlet flow meter
  { id: "oht_zone_1_2.tank_level", site: "oht_zone_1_2", key: "TANK_LEVEL_SENSOR", unit: "m", pdf: 52 },
  { id: "oht_zone_1_2.inlet_flow_rate", site: "oht_zone_1_2", key: "FLOWMETER_1_FLOWRATE", unit: "m³/h", pdf: 55 },
  { id: "oht_zone_1_2.inlet_totalizer", site: "oht_zone_1_2", key: "FLOWMETER_1_TOTALIZER", unit: "m³", pdf: 58 },
  { id: "oht_zone_1_2.inlet_days_total", site: "oht_zone_1_2", key: "FLOWMETER_1_TODAYS", unit: "m³", pdf: 60 },

  // Pure Water Pump House — PW GLSR (sump), PW pumps, outlet meter, WTP-outlet quality
  { id: "pump_house.pump1_pressure", site: "pump_house", key: "PRESSURE_TRANSMITTER_1", unit: "bar", pdf: 84 },
  { id: "pump_house.pump2_pressure", site: "pump_house", key: "PRESSURE_TRANSMITTER_2", unit: "bar", pdf: 87 },
  { id: "pump_house.sump_level", site: "pump_house", key: "SUMP_LEVEL_SENSOR", unit: "m", pdf: 90 },
  { id: "pump_house.turbidity", site: "pump_house", key: "QUALITY_TU", unit: "NTU", pdf: 93 },
  { id: "pump_house.ph", site: "pump_house", key: "QUALITY_PH", unit: "pH", pdf: 96 },
  { id: "pump_house.residual_chlorine", site: "pump_house", key: "QUALITY_CHLORINE", unit: "mg/L", pdf: 99 },
  { id: "pump_house.outlet_flow_rate", site: "pump_house", key: "FLOWMETER_FLOWRATE", unit: "m³/h", pdf: 102 },
  { id: "pump_house.outlet_totalizer", site: "pump_house", key: "FLOWMETER_TOTALIZER", unit: "m³", pdf: 105 },
  { id: "pump_house.outlet_days_total", site: "pump_house", key: "FLOWMETER_TODAYS", unit: "m³", pdf: 108 },
  { id: "pump_house.pump1_starts", site: "pump_house", key: "NUMBER_OF_PUMP_1_START", unit: null, pdf: 111 },
  { id: "pump_house.pump1_hours_today_h", site: "pump_house", key: "PUMP_1_ON_TIME_TODAY_HOURS", unit: "h", pdf: 114 },
  { id: "pump_house.pump1_hours_today_min", site: "pump_house", key: "PUMP_1_ON_TIME_TODAY_MINUTS", unit: "min", pdf: 117 },
  { id: "pump_house.pump1_hours_total", site: "pump_house", key: "PUMP_1_ON_TIME_TOTAL", unit: "h", pdf: 120 },
  { id: "pump_house.pump2_starts", site: "pump_house", key: "NUMBER_OF_PUMP_2_START", unit: null, pdf: 123 },
  // The API names these "total hour/minuts", but the PDF (page 9) maps them
  // to Pump 2 "Running Hours Today" (the counterpart of 114/117).
  { id: "pump_house.pump2_hours_today_h", site: "pump_house", key: "PUMP_2_ON_TIME_TOTAL_HOUR", unit: "h", pdf: 126 },
  { id: "pump_house.pump2_hours_today_min", site: "pump_house", key: "PUMP_2_ON_TIME_TOTAL_MINUTS", unit: "min", pdf: 129 },
  { id: "pump_house.pump2_hours_total", site: "pump_house", key: "PUMP_2_ON_TIME_TOTAL", unit: "h", pdf: 132 },
  { id: "pump_house.pump1_status", site: "pump_house", key: "PUMP_1_ON", unit: null, pdf: 135 },
  { id: "pump_house.pump2_status", site: "pump_house", key: "PUMP_2_ON", unit: null, pdf: 138 },
];

/** Values calculated from mapped parameters of the same site (stored like
 * any other parameter, so reports and trends can use them). Only computed
 * when every input arrived. */
export const DERIVED = [
  {
    id: "pump_house.pump1_hours_today",
    unit: "h",
    inputs: ["pump_house.pump1_hours_today_h", "pump_house.pump1_hours_today_min"],
    compute: (h, min) => h + min / 60,
  },
  {
    id: "pump_house.pump2_hours_today",
    unit: "h",
    inputs: ["pump_house.pump2_hours_today_h", "pump_house.pump2_hours_today_min"],
    compute: (h, min) => h + min / 60,
  },
];

/** Per-site RTU status parameter ("<site>.rtu_status": 1 = online and its
 * data fresh, 0 = offline, stale or missing from the response). The
 * database's reading_rtu_param() maps every "<site>.x" to it. */
export const rtuStatusId = (site) => `${site}.rtu_status`;
