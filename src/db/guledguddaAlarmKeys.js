/**
 * Which stored parameter each Guledgudda alarm rule (guledgudda.xlsx, sheet
 * "Master Alarm List") watches — used by scripts/import-alarm-rules.js and
 * the first-start seed. Parameter ids are the backend's own (see
 * src/plantMapping.js, which maps them to the plant API's site codes and
 * keys per KUWSDB.pdf). Changing a key = edit here and re-run
 * `npm run alarms:import`; limits / Enabled edited in Settings are kept.
 *
 * Rules with NO key here have no plant API variable and are not evaluated:
 *   AL-4, AL-5          PMP RTUs (no PMP site in the plant API)
 *   AL-35, AL-36, AL-37 PMP (Zone 1-2) pressure
 *   AL-48, AL-49, AL-50 PMP (Zone 3) pressure
 */

const PH = "pump_house";
const OHT = "oht_zone_1_2";
const GLSR = "glsr_zone_3";

/** Rule id -> parameter id. */
export const PARAMETER_KEYS = {
  // RTU offline ("RTU Status Low for 1 hour"): the site's online + fresh flag.
  "AL-1": `${PH}.rtu_status`,
  "AL-2": `${OHT}.rtu_status`,
  "AL-3": `${GLSR}.rtu_status`,

  // Pure Water Pump House — outlet flow meter
  "AL-6": `${PH}.outlet_flow_rate`,
  "AL-7": `${PH}.outlet_flow_rate`,
  "AL-8": `${PH}.outlet_flow_rate`,
  // PW pump trips (run -> off)
  "AL-9": `${PH}.pump1_status`,
  "AL-10": `${PH}.pump2_status`,
  // No outlet flow with a PW pump running
  "AL-11": `${PH}.outlet_flow_rate`,
  // PW sump (PW GLSR) level
  "AL-12": `${PH}.sump_level`,
  "AL-13": `${PH}.sump_level`,
  "AL-14": `${PH}.sump_level`,
  // PW pump pressures
  "AL-15": `${PH}.pump1_pressure`,
  "AL-16": `${PH}.pump1_pressure`,
  "AL-17": `${PH}.pump1_pressure`,
  "AL-18": `${PH}.pump2_pressure`,
  "AL-19": `${PH}.pump2_pressure`,
  "AL-20": `${PH}.pump2_pressure`,
  // WTP-outlet quality (measured at the pump house)
  "AL-21": `${PH}.residual_chlorine`,
  "AL-22": `${PH}.residual_chlorine`,
  "AL-23": `${PH}.residual_chlorine`,
  "AL-24": `${PH}.turbidity`,
  "AL-25": `${PH}.turbidity`,
  "AL-26": `${PH}.ph`,
  "AL-27": `${PH}.ph`,
  "AL-28": `${PH}.ph`,

  // OHT (Zone 1-2) — inlet flow meter and level
  "AL-29": `${OHT}.inlet_flow_rate`,
  "AL-30": `${OHT}.inlet_flow_rate`,
  "AL-31": `${OHT}.inlet_flow_rate`,
  "AL-32": `${OHT}.tank_level`,
  "AL-33": `${OHT}.tank_level`,
  "AL-34": `${OHT}.tank_level`,

  // GLSR's (Zone 3) — Old / New GLSR outlet flow meters and levels
  "AL-38": `${GLSR}.old_outlet_flow_rate`,
  "AL-39": `${GLSR}.old_outlet_flow_rate`,
  "AL-40": `${GLSR}.old_tank_level`,
  "AL-41": `${GLSR}.old_tank_level`,
  "AL-42": `${GLSR}.old_tank_level`,
  "AL-43": `${GLSR}.new_outlet_flow_rate`,
  "AL-44": `${GLSR}.new_outlet_flow_rate`,
  "AL-45": `${GLSR}.new_tank_level`,
  "AL-46": `${GLSR}.new_tank_level`,
  "AL-47": `${GLSR}.new_tank_level`,
};

const PUMP_1 = `${PH}.pump1_status`;
const PUMP_2 = `${PH}.pump2_status`;

/**
 * Pump run-status parameters for rules that only apply while a pump runs
 * ("... while pump is running", "... while at least one PW pump is running",
 * "Either of PW pump running but outlet flow below minimum").
 */
export const PUMP_INTERLOCKS = {
  "AL-6": [PUMP_1, PUMP_2],
  "AL-11": [PUMP_1, PUMP_2],
  "AL-15": [PUMP_1],
  "AL-16": [PUMP_1],
  "AL-18": [PUMP_2],
  "AL-19": [PUMP_2],
};

/**
 * Rules switched ON by a fresh setup (`npm run db:reset`, or
 * `npm run alarms:import -- --enable-defaults`): every rule that can be
 * evaluated with the plant API as it is today and needs no limit —
 * RTU offline (AL-1..3), PW pump trips (AL-9/10), no outlet flow with a pump
 * running (AL-11) and every mapped "Constant Data for 24 Hours" sensor fault.
 * The threshold rules stay OFF until their limits (TBC in the sheet) are
 * entered in Settings > Alarm Configuration; AL-4/5, 35-37 and 48-50 have no
 * plant API key. Approved 2026-12-01 (the set that was enabled before the reset).
 */
export const ENABLED_BY_DEFAULT = [
  "AL-1", "AL-2", "AL-3",
  "AL-8", "AL-9", "AL-10", "AL-11", "AL-14", "AL-17", "AL-20",
  "AL-23", "AL-25", "AL-28", "AL-31", "AL-34", "AL-39", "AL-42", "AL-44", "AL-47",
];
