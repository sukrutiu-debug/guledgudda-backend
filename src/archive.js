import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import { pool, query } from "./db/connection.js";
import { config } from "./config.js";
import { rollupRange } from "./rollup.js";

/*
 * Monthly archive (plan.md in the frontend repo).
 *
 * - Every-minute readings (readings_raw) and raw API responses
 *   (api_responses) stay in the database for the CURRENT month and the
 *   PREVIOUS month, India time.
 * - Once a month has ended, it is written to two compressed files:
 *     <ARCHIVE_DIR>/<year>/readings-YYYY-MM.csv.gz
 *     <ARCHIVE_DIR>/<year>/api-responses-YYYY-MM.jsonl.gz
 *   Each is written under a temporary name, re-read and checked (line count
 *   = database row count, SHA-256 recorded), then renamed into place and
 *   listed in <ARCHIVE_DIR>/index.json.
 * - ARCHIVE_BACKUP_COMMAND, if set, copies each file off the server, and
 *   ARCHIVE_BACKUP_VERIFY_COMMAND proves the copy: it must print the remote
 *   file's checksum (MD5 or SHA-256), which has to match the local file.
 * - A month older than the previous month is removed from the database only
 *   when ALL of these hold (see removeIfSafe):
 *     1. its files were written and verified against the database;
 *     2. the local files still hash to the recorded SHA-256;
 *     3. the database still holds exactly the rows that were archived;
 *     4. with a backup command set: the backup is verified, and the remote
 *        copy is re-verified right before deleting. Without one the month is
 *        removed after checks 1-3, and a warning says the data now exists
 *        only on this server.
 *   Its hours are re-rolled into readings_hourly (kept forever) first.
 *
 * runArchiveCycle() does all of that and is safe to call any time: the poll
 * job calls it once an hour (in the background), and it only does work when
 * a month has ended or a backup needs retrying. Every step is repeatable: a
 * failure leaves the database rows in place and the next pass retries.
 */

const IST_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const LOCK_KEY = 72_810_004;
export const INDEX_FILE = "index.json";

/* ------------------------------------------------------- month helpers --- */

/** "2026-09" for the India-time month containing `date`. */
export function istMonthOf(date) {
  const local = new Date(date.getTime() + IST_OFFSET_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Start of an India-time month ("2026-09"), as a UTC instant. */
export function istMonthStart(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1) - IST_OFFSET_MS);
}

/** The month after `month`. */
export function nextMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

export function previousMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** [start, end) of an India-time month as UTC instants. */
export function istMonthRange(month) {
  return { from: istMonthStart(month), to: istMonthStart(nextMonth(month)) };
}

/** "2026-09-01 05:31:02" — India wall-clock time, for the CSV's IST column. */
export function istText(date) {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

/* ------------------------------------------------------------- CSV ------- */

export const READINGS_HEADER = "recorded_at_utc,recorded_at_ist,parameter_id,value,unit,comm_fail";

const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One reading as a CSV line (no newline). */
export function readingToCsv(r) {
  return [r.recorded_at.toISOString(), istText(r.recorded_at), r.parameter_id, r.value, r.unit, r.comm_fail ? 1 : 0]
    .map(csvCell)
    .join(",");
}

/** Parses a readings CSV line back. Fields never contain commas in
 * practice (ids, numbers, units), but quoted cells are handled anyway. */
export function parseReadingCsv(line) {
  const cells = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { cells.push(cur); cur = ""; }
    else cur += ch;
  }
  cells.push(cur);
  const [utc, , parameterId, value, unit, commFail] = cells;
  // An empty value is a no-data reading (migration 008): null, never 0.
  return {
    recordedAt: Date.parse(utc),
    parameterId,
    value: value === "" ? null : Number(value),
    unit: unit || null,
    commFail: commFail === "1" || value === "",
  };
}

/* ------------------------------------------------------------- index ----- */

export async function readIndex(dir = config.archiveDir) {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(dir, INDEX_FILE), "utf8"));
    return parsed && typeof parsed === "object" && parsed.months ? parsed : { months: {} };
  } catch (err) {
    if (err.code === "ENOENT") return { months: {} };
    throw new Error(`Archive index ${path.join(dir, INDEX_FILE)} is unreadable: ${err.message}`);
  }
}

async function writeIndex(index, dir = config.archiveDir) {
  const file = path.join(dir, INDEX_FILE);
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(index, null, 2)}\n`);
  await fsp.rename(tmp, file);
}

/** The archived months, as listed in the index (for reports and the API). */
export async function archivedMonths(dir = config.archiveDir) {
  return (await readIndex(dir)).months;
}

/* --------------------------------------------------------- writing ------- */

/** Writes rows (fetched one India day at a time, so a month is never held in
 * memory) into a gzip file; returns the number of lines written. */
async function writeGzip(file, header, month, fetchDay, toLine) {
  const gzip = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(file);
  const done = new Promise((resolve, reject) => {
    out.on("finish", resolve);
    out.on("error", reject);
    gzip.on("error", reject);
  });
  gzip.pipe(out);
  const write = (s) => (gzip.write(s) ? Promise.resolve() : new Promise((r) => gzip.once("drain", r)));
  if (header) await write(`${header}\n`);
  let lines = 0;
  const { from, to } = istMonthRange(month);
  for (let day = from; day < to; day = new Date(day.getTime() + DAY_MS)) {
    const rows = await fetchDay(day, new Date(Math.min(day.getTime() + DAY_MS, to.getTime())));
    for (const row of rows) {
      await write(`${toLine(row)}\n`);
      lines++;
    }
  }
  gzip.end();
  await done;
  return lines;
}

/** Re-reads a gzip file: data lines (excluding a header), SHA-256 and MD5
 * (MD5 because that's the checksum most remotes, e.g. Google Drive, keep). */
export async function inspectGzip(file, hasHeader) {
  const sha256 = crypto.createHash("sha256");
  const md5 = crypto.createHash("md5");
  const raw = fs.createReadStream(file);
  raw.on("data", (chunk) => {
    sha256.update(chunk);
    md5.update(chunk);
  });
  const rl = readline.createInterface({ input: raw.pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let lines = 0;
  for await (const line of rl) if (line !== "") lines++;
  const { size } = await fsp.stat(file);
  return { lines: hasHeader ? lines - 1 : lines, sha256: sha256.digest("hex"), md5: md5.digest("hex"), bytes: size };
}

/** SHA-256, MD5 and size of a file's bytes. */
export async function hashFile(file) {
  const sha256 = crypto.createHash("sha256");
  const md5 = crypto.createHash("md5");
  for await (const chunk of fs.createReadStream(file)) {
    sha256.update(chunk);
    md5.update(chunk);
  }
  const { size } = await fsp.stat(file);
  return { sha256: sha256.digest("hex"), md5: md5.digest("hex"), bytes: size };
}

/** Creates and verifies one month's two files. Throws (removing its .tmp
 * file) if anything doesn't check out; an existing good file is only
 * replaced by a new one that checked out. */
async function archiveMonth(month, logger, archiveDir = config.archiveDir) {
  const { from, to } = istMonthRange(month);
  const year = month.slice(0, 4);
  const dir = path.join(archiveDir, year);
  await fsp.mkdir(dir, { recursive: true });

  // Hourly summary must be complete before raw rows can ever be removed.
  await rollupRange(from, to);

  const counts = await countMonthRows(month);

  const files = {
    readings: {
      name: `readings-${month}.csv.gz`,
      header: READINGS_HEADER,
      expected: counts.readings,
      fetchDay: async (a, b) =>
        (
          await query(
            // comm_fail: same rule as the readings_valid view (migrations
            // 006 and 008: not-good quality also counts).
            `SELECT r.recorded_at, r.parameter_id, r.value, r.unit,
                    (r.quality <> 'good' OR r.value IS NULL OR (r.value = 0 AND s.value = 0)) IS TRUE AS comm_fail
             FROM readings_raw r
             LEFT JOIN readings_raw s
               ON s.parameter_id = reading_rtu_param(r.parameter_id) AND s.recorded_at = r.recorded_at
             WHERE r.recorded_at >= $1 AND r.recorded_at < $2
             ORDER BY r.recorded_at, r.parameter_id`,
            [a, b],
          )
        ).rows,
      toLine: readingToCsv,
    },
    apiResponses: {
      name: `api-responses-${month}.jsonl.gz`,
      header: null,
      expected: counts.responses,
      fetchDay: async (a, b) =>
        (await query("SELECT * FROM api_responses WHERE fetched_at >= $1 AND fetched_at < $2 ORDER BY fetched_at", [a, b])).rows,
      toLine: (row) => JSON.stringify(row),
    },
  };

  const entry = {
    month,
    from: from.toISOString(),
    to: to.toISOString(),
    createdAt: new Date().toISOString(),
  };
  for (const [key, f] of Object.entries(files)) {
    const final = path.join(dir, f.name);
    const tmp = `${final}.tmp`;
    let check;
    try {
      const written = await writeGzip(tmp, f.header, month, f.fetchDay, f.toLine);
      check = await inspectGzip(tmp, Boolean(f.header));
      if (written !== f.expected || check.lines !== f.expected) {
        throw new Error(
          `${f.name}: database has ${f.expected} rows but ${written} were written and ${check.lines} read back — not archived.`,
        );
      }
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    await fsp.rename(tmp, final);
    entry[key] = {
      file: path.posix.join(year, f.name),
      rows: f.expected,
      bytes: check.bytes,
      sha256: check.sha256,
      md5: check.md5,
    };
    logger.log(`[archive] ${month}: wrote ${f.name} (${f.expected} rows, ${(check.bytes / 1e6).toFixed(1)} MB)`);
  }
  entry.verified = true;
  return entry;
}

/* ---------------------------------------------------------- backup ------- */

const FILE_KEYS = ["readings", "apiResponses"];
const OUTPUT_LIMIT = 64 * 1024;

/** The settings a pass works with: from config (tests pass their own). */
function archiveSettings(overrides = {}) {
  return {
    archiveDir: config.archiveDir,
    backupCommand: config.archiveBackupCommand,
    verifyCommand: config.archiveBackupVerifyCommand,
    timeoutMs: config.archiveBackupTimeoutMs,
    ...overrides,
  };
}

/** Fills a command's {file} {name} {month} {year} placeholders. */
export function fillCommand(template, file, month) {
  return template
    .replaceAll("{file}", file)
    .replaceAll("{name}", path.basename(file))
    .replaceAll("{month}", month)
    .replaceAll("{year}", month.slice(0, 4));
}

/** Stops a command and everything it started (the shell and e.g. rclone). */
function killTree(child) {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => {});
    } else {
      process.kill(-child.pid, "SIGKILL"); // its own process group (detached)
    }
  } catch {
    // already gone
  }
}

/** Runs a shell command with a time limit. Never rejects: resolves with
 * { ok, code, output, message }. ok only for exit status 0 within time. */
export function runCommand(command, timeoutMs) {
  return new Promise((resolve) => {
    let output = "";
    let timer = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(command, { shell: true, windowsHide: true, detached: process.platform !== "win32" });
    const collect = (d) => (output = (output + d).slice(-OUTPUT_LIMIT));
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, code: null, output, message: `timed out after ${Math.round(timeoutMs / 1000)} s and was stopped` });
    }, timeoutMs);
    child.on("error", (err) => finish({ ok: false, code: null, output, message: err.message }));
    child.on("close", (code) =>
      finish(
        code === 0
          ? { ok: true, code, output }
          : { ok: false, code, output, message: `exit status ${code}: ${output.trim().slice(-500) || "no output"}` },
      ),
    );
  });
}

/** Does a verify command's output contain the file's MD5 or SHA-256? (Case
 * and spacing don't matter — e.g. older certutil prints spaced hex.) */
export function outputHasChecksum(output, { sha256, md5 }) {
  const text = String(output).toLowerCase();
  const compact = text.replace(/\s+/g, "");
  return [sha256, md5].filter(Boolean).some((h) => text.includes(h) || compact.includes(h));
}

/** Why a verify command can't prove a remote copy, or null if it can. */
export function verifyCommandProblem(template) {
  if (!template) return "ARCHIVE_BACKUP_VERIFY_COMMAND is not set, so the remote copy can't be checked";
  if (template.includes("{file}")) {
    return "ARCHIVE_BACKUP_VERIFY_COMMAND uses {file}, which is the LOCAL file; it must read the remote copy (use {name}, {year}, {month})";
  }
  return null;
}

/** Identifies the backup destination, so changing the commands makes every
 * month back up (and verify) again. Hashed: commands may hold credentials. */
function backupTarget(settings) {
  return crypto.createHash("sha256").update(`${settings.backupCommand}\n${settings.verifyCommand ?? ""}`).digest("hex").slice(0, 16);
}

/** Is this month's backup verified, to the destination configured now? */
function backupCurrent(entry, settings) {
  return entry.backup?.status === "ok" && entry.backup.target === backupTarget(settings);
}

/** Re-hashes a month's local files: ok only if both still match the index.
 * Fills in a missing MD5 (entries written before MD5 was recorded). */
async function checkLocalFiles(entry, settings) {
  for (const key of FILE_KEYS) {
    const f = entry[key];
    let h;
    try {
      h = await hashFile(path.join(settings.archiveDir, f.file));
    } catch (err) {
      return { ok: false, message: `${f.file} can't be read (${err.code ?? err.message})` };
    }
    if (h.sha256 !== f.sha256 || h.bytes !== f.bytes) {
      return { ok: false, message: `${f.file} has changed since it was archived (checksum mismatch)` };
    }
    f.md5 ??= h.md5;
  }
  return { ok: true };
}

/** Runs the verify command for both files; ok only if each output shows the
 * file's checksum. */
async function verifyRemote(entry, settings) {
  const problem = verifyCommandProblem(settings.verifyCommand);
  if (problem) return { ok: false, unverified: true, message: problem };
  for (const key of FILE_KEYS) {
    const f = entry[key];
    const command = fillCommand(settings.verifyCommand, path.join(settings.archiveDir, f.file), entry.month);
    const r = await runCommand(command, settings.timeoutMs);
    if (!r.ok) return { ok: false, message: `checking the remote copy of ${f.file} failed: ${r.message}` };
    if (!outputHasChecksum(r.output, f)) {
      return {
        ok: false,
        message: `the remote copy of ${f.file} doesn't match (expected MD5 ${f.md5} or SHA-256 ${f.sha256}; the check printed: ${r.output.trim().slice(-300) || "nothing"})`,
      };
    }
  }
  return { ok: true };
}

/**
 * Copies a month's files off the server and proves the copies. Returns the
 * new backup status: ok (copied AND verified) | failed (copy or check
 * failed, timed out, or checksums differ — retried next pass) | unverified
 * (copied, but no usable verify command) | not_configured.
 */
async function backupMonth(entry, settings, logger) {
  const at = new Date().toISOString();
  if (!settings.backupCommand) return { status: "not_configured", at };
  const target = backupTarget(settings);
  const local = await checkLocalFiles(entry, settings);
  if (!local.ok) {
    logger.error(`[archive] ${entry.month}: backup not attempted: ${local.message}`);
    return { status: "failed", at, target, message: local.message };
  }
  for (const key of FILE_KEYS) {
    const f = entry[key];
    const r = await runCommand(fillCommand(settings.backupCommand, path.join(settings.archiveDir, f.file), entry.month), settings.timeoutMs);
    if (!r.ok) {
      const message = `copying ${f.file} failed: ${r.message}`;
      logger.error(`[archive] ${entry.month}: backup ${message} — database rows kept; retrying next pass`);
      return { status: "failed", at, target, message };
    }
  }
  const v = await verifyRemote(entry, settings);
  if (!v.ok) {
    logger.error(
      `[archive] ${entry.month}: backup ${v.unverified ? "copied but can't be verified" : "verification failed"}: ${v.message} — database rows kept; retrying next pass`,
    );
    return { status: v.unverified ? "unverified" : "failed", at, target, message: v.message };
  }
  logger.log(`[archive] ${entry.month}: backup copied and verified (remote checksums match)`);
  return { status: "ok", at, target };
}

/* ---------------------------------------------------------- cleanup ------ */

/** Rows a month has in the database now. */
async function countMonthRows(month) {
  const { from, to } = istMonthRange(month);
  return (
    await query(
      `SELECT (SELECT COUNT(*) FROM readings_raw WHERE recorded_at >= $1 AND recorded_at < $2)::int AS readings,
              (SELECT COUNT(*) FROM api_responses WHERE fetched_at >= $1 AND fetched_at < $2)::int AS responses`,
      [from, to],
    )
  ).rows[0];
}

/** Removes an archived month's raw rows from the database, one day at a
 * time (short transactions; readings_hourly keeps the summary). */
async function removeMonthFromDatabase(month, logger) {
  const { from, to } = istMonthRange(month);
  let readings = 0;
  let responses = 0;
  for (let day = from; day < to; day = new Date(day.getTime() + DAY_MS)) {
    const end = new Date(Math.min(day.getTime() + DAY_MS, to.getTime()));
    readings += (await query("DELETE FROM readings_raw WHERE recorded_at >= $1 AND recorded_at < $2", [day, end])).rowCount;
    responses += (await query("DELETE FROM api_responses WHERE fetched_at >= $1 AND fetched_at < $2", [day, end])).rowCount;
  }
  logger.log(`[archive] ${month}: removed ${readings} readings and ${responses} API responses from the database (kept in files)`);
  return { readings, responses };
}

function warn(logger, message) {
  (logger.warn ?? logger.log).call(logger, message);
}

function localOnlyWarning(month, settings) {
  return (
    `[archive] WARNING: ARCHIVE_BACKUP_COMMAND is not set, so ${month}'s archive files exist only on this server ` +
    `(${settings.archiveDir}). Losing the VPS or its disk would lose that month's minute-level data ` +
    `(the hourly summary stays in the database).`
  );
}

/**
 * Removes one archived month from the database if — and only if — every
 * check passes; otherwise logs why and leaves the rows (a later pass tries
 * again). Returns true when removed.
 */
async function removeIfSafe(entry, settings, ops, logger, save) {
  const { month } = entry;
  const keep = (why) => {
    logger.error(`[archive] ${month}: ${why} — NOT removing it from the database`);
    return false;
  };

  // Local files exactly as written and verified.
  const local = await checkLocalFiles(entry, settings);
  if (!local.ok) return keep(`archive files missing or changed (${local.message})`);

  // Off-server copy verified — and still there right now.
  if (settings.backupCommand) {
    if (!backupCurrent(entry, settings)) {
      return keep(`backup isn't verified yet (status: ${entry.backup?.status ?? "none"}${entry.backup?.message ? `, ${entry.backup.message}` : ""}); retrying next pass`);
    }
    const v = await verifyRemote(entry, settings);
    if (!v.ok) {
      entry.backup = { status: "failed", at: new Date().toISOString(), target: backupTarget(settings), message: v.message };
      await save();
      return keep(`backup re-check failed (${v.message}); it will be copied again next pass`);
    }
  }

  // The database holds exactly what was archived. (Skipped when resuming
  // an interrupted removal: some days are already gone by design.)
  if (!entry.removing) {
    const counts = await ops.countMonthRows(month);
    const archived = { readings: entry.readings.rows, responses: entry.apiResponses.rows };
    if (counts.readings !== archived.readings || counts.responses !== archived.responses) {
      const what = `database has ${counts.readings} readings / ${counts.responses} responses, archive has ${archived.readings} / ${archived.responses}`;
      if (counts.readings >= archived.readings && counts.responses >= archived.responses && !entry.removedFromDatabase) {
        // Rows were added after archiving: write the month again (the
        // database still has everything) before anything is removed.
        entry.verified = false;
        await save();
        return keep(`rows were added after it was archived (${what}); it will be archived again next pass`);
      }
      return keep(`row counts don't match (${what}); check it by hand`);
    }
  }

  if (!settings.backupCommand) warn(logger, localOnlyWarning(month, settings));
  entry.removing ??= { startedAt: new Date().toISOString() };
  await save();
  const removed = await ops.removeMonthFromDatabase(month, logger);
  entry.removedFromDatabase = { at: new Date().toISOString(), ...removed };
  delete entry.removing;
  await save();
  return true;
}

/* ----------------------------------------------------------- cycle ------- */

const defaultOps = {
  /** Takes the cross-instance lock; returns a release function, or null if
   * another pass holds it. */
  async lock() {
    const client = await pool.connect();
    try {
      const { ok } = (await client.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY])).rows[0];
      if (!ok) {
        client.release();
        return null;
      }
    } catch (err) {
      client.release();
      throw err;
    }
    return async () => {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
      client.release();
    };
  },
  /** Months (India time) with data before `before`. */
  async monthsWithData(before) {
    const { rows } = await query(
      `SELECT DISTINCT to_char(recorded_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month
       FROM readings_raw WHERE recorded_at < $1
       UNION
       SELECT DISTINCT to_char(fetched_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')
       FROM api_responses WHERE fetched_at < $1
       ORDER BY 1`,
      [before],
    );
    return rows.map((r) => r.month);
  },
  archiveMonth,
  countMonthRows,
  removeMonthFromDatabase,
};

let localOnlyNoticeShown = false;

/**
 * One archive pass:
 * 1. every finished month (before the current India-time month) that has
 *    data and no verified files yet -> write + verify its files, then back
 *    them up (copy + verify) if a backup command is set;
 * 2. retry backups that aren't verified (failed, timed out, mismatched, or
 *    the destination changed);
 * 3. every archived month older than the previous month that is still in
 *    the database -> removeIfSafe().
 * A failure in one month is logged and recorded, never stops other months,
 * and leaves that month's rows in the database. Only one pass runs at a time
 * across all instances (advisory lock). `settings` / `ops` are for tests.
 * Returns { archived, removed, backups, failed: [{ month, step, message }] }.
 */
export async function runArchiveCycle({ now = new Date(), logger = console, settings: overrides, ops: opOverrides } = {}) {
  const settings = archiveSettings(overrides);
  const ops = { ...defaultOps, ...opOverrides };
  const release = await ops.lock();
  if (!release) return { skipped: true };
  try {
    await fsp.mkdir(settings.archiveDir, { recursive: true });
    const currentMonth = istMonthOf(now);
    const keepFrom = istMonthStart(previousMonth(currentMonth)); // previous month stays in the DB
    const index = await readIndex(settings.archiveDir);
    const save = () => writeIndex(index, settings.archiveDir);
    const months = await ops.monthsWithData(istMonthStart(currentMonth));
    const done = { archived: [], removed: [], backups: [], failed: [] };
    const failed = (month, step, message) => done.failed.push({ month, step, message });

    if (!settings.backupCommand && !localOnlyNoticeShown && (months.length || Object.keys(index.months).length)) {
      localOnlyNoticeShown = true;
      warn(
        logger,
        `[archive] WARNING: ARCHIVE_BACKUP_COMMAND is not set — archived months are kept only in ${settings.archiveDir} on this server, with no off-server copy.`,
      );
    }

    // 1. Archive finished months.
    for (const month of months) {
      const existing = index.months[month];
      if (existing?.verified) continue;
      if (existing?.removedFromDatabase || existing?.removing) {
        // Its files hold rows the database no longer has: rewriting them
        // from the database would lose those rows.
        const message = "already (partly) removed from the database, so it can't be archived again from it; check index.json by hand";
        logger.error(`[archive] ${month}: ${message}`);
        failed(month, "archive", message);
        continue;
      }
      let entry;
      try {
        entry = await ops.archiveMonth(month, logger, settings.archiveDir);
      } catch (err) {
        logger.error(`[archive] ${month}: writing the archive failed: ${err.message} — database rows kept; retrying next pass`);
        failed(month, "archive", err.message);
        continue;
      }
      try {
        entry.backup = await backupMonth(entry, settings, logger);
      } catch (err) {
        logger.error(`[archive] ${month}: backup failed: ${err.message} — retrying next pass`);
        entry.backup = { status: "failed", at: new Date().toISOString(), message: err.message };
      }
      if (settings.backupCommand && entry.backup.status !== "ok") failed(month, "backup", entry.backup.message);
      index.months[month] = entry;
      await save();
      done.archived.push(month);
      if (!settings.backupCommand) warn(logger, localOnlyWarning(month, settings));
    }

    // 2. Retry backups that aren't verified to the current destination.
    if (settings.backupCommand) {
      for (const entry of Object.values(index.months)) {
        if (!entry.verified || done.archived.includes(entry.month) || backupCurrent(entry, settings)) continue;
        try {
          entry.backup = await backupMonth(entry, settings, logger);
        } catch (err) {
          logger.error(`[archive] ${entry.month}: backup failed: ${err.message} — retrying next pass`);
          entry.backup = { status: "failed", at: new Date().toISOString(), message: err.message };
        }
        if (entry.backup.status !== "ok") failed(entry.month, "backup", entry.backup.message);
        await save();
        done.backups.push(entry.month);
      }
    }

    // 3. Remove months older than the previous one, when it's safe.
    for (const month of months) {
      const entry = index.months[month];
      if (!entry?.verified || istMonthRange(month).to > keepFrom) continue;
      try {
        if (await removeIfSafe(entry, settings, ops, logger, save)) done.removed.push(month);
        else failed(month, "removal", "kept in the database (see the log line above)");
      } catch (err) {
        logger.error(`[archive] ${month}: removing it from the database failed: ${err.message} — retrying next pass`);
        failed(month, "removal", err.message);
        await save().catch(() => {});
      }
    }
    return done;
  } finally {
    await release();
  }
}

/* ---------------------------------------------------------- reading ------ */

/**
 * Streams archived readings for some parameters in [from, to), calling
 * `onSample({ recordedAt (ms), parameterId, value, commFail })` for each.
 * Reads only the months that overlap and are listed (verified) in the
 * index; the caller decides whether a missing month is an error.
 */
export async function readArchivedReadings({ parameters, from, to, months }, onSample) {
  const wanted = new Set(parameters);
  const index = months ?? (await archivedMonths());
  for (let month = istMonthOf(from); istMonthStart(month) < to; month = nextMonth(month)) {
    const entry = index[month];
    if (!entry?.verified) continue;
    const file = path.join(config.archiveDir, entry.readings.file);
    const rl = readline.createInterface({
      input: fs.createReadStream(file).pipe(zlib.createGunzip()),
      crlfDelay: Infinity,
    });
    let first = true;
    for await (const line of rl) {
      if (first) { first = false; continue; } // header
      if (line === "") continue;
      // Cheap filter before parsing: the parameter id is the 3rd field.
      const id = line.split(",", 3)[2];
      if (!wanted.has(id)) continue;
      const s = parseReadingCsv(line);
      if (s.recordedAt >= from.getTime() && s.recordedAt < to.getTime()) onSample(s);
    }
  }
}
