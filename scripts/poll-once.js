/** `npm run poll:once` — run the poll job exactly once (fetch PLANT_API_URL,
 * store api_responses + readings_raw + latest_readings in one transaction,
 * evaluate alarm rules), print the result, and exit. Works with
 * SCHEDULER_MODE=off, so the API can be checked before polling is enabled.
 * Uses the same one-slot-per-minute guard as the scheduler: a second run in
 * the same minute is skipped. */
import { pool } from "../src/db/connection.js";
import { runPollJob } from "../src/pollJob.js";

try {
  const result = await runPollJob();
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok || result.skipped ? 0 : 1;
} finally {
  await pool.end();
}
