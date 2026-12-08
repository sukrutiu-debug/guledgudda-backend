import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  READINGS_HEADER,
  inspectGzip,
  istMonthStart,
  outputHasChecksum,
  readIndex,
  runArchiveCycle,
  runCommand,
  verifyCommandProblem,
} from "../src/archive.js";

/*
 * Safety rules of the monthly archive pass (src/archive.js). The database is
 * an in-memory fake (row counts per month); archive files, backup commands
 * and the "remote" are real (a temp folder and small node scripts), so the
 * checksum and process handling are exercised for real.
 *
 * "now" is 17 Oct 2026: October is current, September is the previous month
 * (kept), August is old enough to be removed.
 */

const NOW = new Date("2026-10-17T06:00:00Z");
const NODE = `"${process.execPath}"`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "aqua-archive-test-"));
const scripts = path.join(root, "scripts");
fs.mkdirSync(scripts);
const script = (name, body) => {
  const file = path.join(scripts, name);
  fs.writeFileSync(file, body);
  return `${NODE} "${file}"`;
};
// copy <file> <destDir>
const COPY = script(
  "copy.mjs",
  `import fs from "node:fs"; import path from "node:path";
   const [src, dest] = process.argv.slice(2);
   fs.mkdirSync(dest, { recursive: true });
   fs.copyFileSync(src, path.join(dest, path.basename(src)));`,
);
// hash <file> [md5|sha256] — like "rclone md5sum": prints "<hash>  <name>"
const HASH = script(
  "hash.mjs",
  `import fs from "node:fs"; import crypto from "node:crypto"; import path from "node:path";
   const [file, algo = "md5"] = process.argv.slice(2);
   if (!fs.existsSync(file)) { console.error("not found: " + file); process.exit(3); }
   console.log(crypto.createHash(algo).update(fs.readFileSync(file)).digest("hex") + "  " + path.basename(file));`,
);
const FAIL = script("fail.mjs", `console.error("remote unavailable"); process.exit(7);`);
const HANG = script("hang.mjs", `setTimeout(() => {}, 60_000);`);

let caseNo = 0;
/** A fresh archive dir + remote dir + fake database for one test. */
function setup(rows) {
  caseNo += 1;
  const dir = path.join(root, `case${caseNo}`);
  const archiveDir = path.join(dir, "archive");
  const remote = path.join(dir, "remote");
  const db = structuredClone(rows);
  const removals = [];
  const logs = { log: [], warn: [], error: [] };
  const logger = {
    log: (m) => logs.log.push(m),
    warn: (m) => logs.warn.push(m),
    error: (m) => logs.error.push(m),
  };
  const ops = {
    lock: async () => async () => {},
    monthsWithData: async (before) =>
      Object.keys(db)
        .filter((m) => istMonthStart(m) < before)
        .filter((m) => db[m].readings + db[m].responses > 0)
        .sort(),
    /** Writes real gzip files holding the fake database's rows. */
    archiveMonth: async (month, _logger, dirArg) => {
      const year = month.slice(0, 4);
      await fsp.mkdir(path.join(dirArg, year), { recursive: true });
      const entry = { month, from: "", to: "", createdAt: new Date().toISOString() };
      const files = {
        readings: { name: `readings-${month}.csv.gz`, header: READINGS_HEADER, rows: db[month].readings },
        apiResponses: { name: `api-responses-${month}.jsonl.gz`, header: null, rows: db[month].responses },
      };
      for (const [key, f] of Object.entries(files)) {
        const lines = Array.from({ length: f.rows }, (_, i) => `${month},${key},${i}`);
        if (f.header) lines.unshift(f.header);
        const file = path.join(dirArg, year, f.name);
        await fsp.writeFile(file, zlib.gzipSync(`${lines.join("\n")}\n`));
        const check = await inspectGzip(file, Boolean(f.header));
        assert.equal(check.lines, f.rows);
        entry[key] = { file: `${year}/${f.name}`, rows: f.rows, bytes: check.bytes, sha256: check.sha256, md5: check.md5 };
      }
      entry.verified = true;
      return entry;
    },
    countMonthRows: async (month) => ({ ...db[month] }),
    removeMonthFromDatabase: async (month) => {
      const removed = { ...db[month] };
      db[month] = { readings: 0, responses: 0 };
      removals.push(month);
      return removed;
    },
  };
  const backup = {
    backupCommand: `${COPY} "{file}" "${path.join(remote, "{year}")}"`,
    verifyCommand: `${HASH} "${path.join(remote, "{year}", "{name}")}"`,
    timeoutMs: 20_000,
  };
  const run = (settings = {}, now = NOW) =>
    runArchiveCycle({ now, logger, ops, settings: { archiveDir, backupCommand: null, verifyCommand: null, timeoutMs: 20_000, ...settings } });
  return { archiveDir, remote, db, removals, logs, ops, backup, run, index: () => readIndex(archiveDir) };
}

const TWO_MONTHS = { "2026-08": { readings: 50, responses: 4 }, "2026-09": { readings: 40, responses: 3 } };

test.after(() => fsp.rm(root, { recursive: true, force: true }));

/* ------------------------------------------------------- command runner -- */

test("runCommand: exit status 0 is ok, anything else is a failure with its output", async () => {
  assert.equal((await runCommand(`${NODE} -e "process.exit(0)"`, 10_000)).ok, true);
  const r = await runCommand(FAIL, 10_000);
  assert.equal(r.ok, false);
  assert.equal(r.code, 7);
  assert.match(r.message, /exit status 7: remote unavailable/);
});

test("runCommand: a command that runs past the time limit is stopped and fails", async () => {
  const started = Date.now();
  const r = await runCommand(HANG, 1_500);
  assert.equal(r.ok, false);
  assert.match(r.message, /timed out/);
  assert.ok(Date.now() - started < 10_000);
});

test("checksum matching ignores case and spacing; other hashes don't match", () => {
  const sums = { md5: "0cc175b9c0f1b6a831c399e269772661", sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb" };
  assert.equal(outputHasChecksum("0CC175B9C0F1B6A831C399E269772661  readings-2026-08.csv.gz", sums), true);
  assert.equal(outputHasChecksum("SHA256 hash of x:\nca 97 81 12 ca 1b bd ca fa c2 31 b3 9a 23 dc 4d a7 86 ef f8 14 7c 4e 72 b9 80 77 85 af ee 48 bb\n", sums), true);
  assert.equal(outputHasChecksum("d41d8cd98f00b204e9800998ecf8427e  readings-2026-08.csv.gz", sums), false);
  assert.equal(outputHasChecksum("", sums), false);
});

test("a verify command must read the remote copy, not the local {file}", () => {
  assert.match(verifyCommandProblem(null), /not set/);
  assert.match(verifyCommandProblem('sha256sum "{file}"'), /LOCAL file/);
  assert.equal(verifyCommandProblem("rclone md5sum --download gdrive:a/{year}/{name}"), null);
});

/* ------------------------------------------------- local archive failure -- */

test("local archive failure: rows stay in the database, other months carry on, the next pass retries", async () => {
  const t = setup(TWO_MONTHS);
  const realArchive = t.ops.archiveMonth;
  t.ops.archiveMonth = async (month, ...rest) => {
    if (month === "2026-08") throw new Error("disk full");
    return realArchive(month, ...rest);
  };
  const r1 = await t.run();
  assert.deepEqual(r1.archived, ["2026-09"]);
  assert.deepEqual(r1.removed, []);
  assert.deepEqual(r1.failed.map((f) => [f.month, f.step]), [["2026-08", "archive"]]);
  assert.equal(t.db["2026-08"].readings, 50, "August is still in the database");
  assert.equal((await t.index()).months["2026-08"], undefined);
  assert.ok(t.logs.error.some((m) => /2026-08: writing the archive failed: disk full/.test(m)));

  t.ops.archiveMonth = realArchive;
  const r2 = await t.run();
  assert.deepEqual(r2.archived, ["2026-08"]);
  assert.deepEqual(r2.removed, ["2026-08"]);
  assert.deepEqual(t.removals, ["2026-08"], "September (previous month) is never removed");
});

/* ------------------------------------------- checksum / verification ---- */

test("remote checksum mismatch: backup is 'failed', nothing removed; fixed check -> removed", async () => {
  const t = setup(TWO_MONTHS);
  const decoy = path.join(t.remote, "decoy.bin");
  await fsp.mkdir(t.remote, { recursive: true });
  await fsp.writeFile(decoy, "not the archive");
  const wrong = { ...t.backup, verifyCommand: `${HASH} "${decoy}"` };

  const r1 = await t.run(wrong);
  assert.deepEqual(r1.removed, []);
  const aug = (await t.index()).months["2026-08"];
  assert.equal(aug.backup.status, "failed");
  assert.match(aug.backup.message, /doesn't match/);
  assert.equal(t.db["2026-08"].readings, 50);
  assert.ok(t.logs.error.some((m) => /2026-08: backup verification failed/.test(m)));

  const r2 = await t.run(t.backup);
  assert.deepEqual(r2.backups.sort(), ["2026-08", "2026-09"]);
  assert.deepEqual(r2.removed, ["2026-08"]);
  assert.equal((await t.index()).months["2026-08"].backup.status, "ok");
});

test("SHA-256 output is accepted as proof too", async () => {
  const t = setup(TWO_MONTHS);
  const r = await t.run({ ...t.backup, verifyCommand: `${HASH} "${path.join(t.remote, "{year}", "{name}")}" sha256` });
  assert.deepEqual(r.removed, ["2026-08"]);
});

test("local file changed after archiving (same size): not removed", async () => {
  const t = setup(TWO_MONTHS);
  await t.run(t.backup, new Date("2026-09-15T06:00:00Z")); // August archived + backed up, not yet removable
  const file = path.join(t.archiveDir, "2026", "readings-2026-08.csv.gz");
  const bytes = await fsp.readFile(file);
  bytes[bytes.length - 5] ^= 0xff; // flip one byte, size unchanged
  await fsp.writeFile(file, bytes);

  const r = await t.run(t.backup);
  assert.deepEqual(r.removed, []);
  assert.equal(t.db["2026-08"].readings, 50);
  assert.ok(t.logs.error.some((m) => /2026-08: archive files missing or changed .*checksum mismatch.* NOT removing/.test(m)));
});

test("remote copy gone by deletion time: re-check fails, nothing removed; next pass copies again, then removes", async () => {
  const t = setup(TWO_MONTHS);
  await t.run(t.backup, new Date("2026-09-15T06:00:00Z"));
  assert.equal((await t.index()).months["2026-08"].backup.status, "ok");
  await fsp.rm(path.join(t.remote, "2026", "readings-2026-08.csv.gz"));

  const r1 = await t.run(t.backup);
  assert.deepEqual(r1.removed, []);
  assert.equal((await t.index()).months["2026-08"].backup.status, "failed");
  assert.ok(t.logs.error.some((m) => /2026-08: backup re-check failed/.test(m)));

  const r2 = await t.run(t.backup);
  assert.deepEqual(r2.backups, ["2026-08"]);
  assert.deepEqual(r2.removed, ["2026-08"]);
  assert.ok(fs.existsSync(path.join(t.remote, "2026", "readings-2026-08.csv.gz")));
});

/* --------------------------------------------- remote backup failure ----- */

test("backup command fails (non-zero exit): rows kept, retried next pass", async () => {
  const t = setup(TWO_MONTHS);
  const r1 = await t.run({ ...t.backup, backupCommand: `${FAIL} "{file}"` });
  assert.deepEqual(r1.removed, []);
  const aug = (await t.index()).months["2026-08"];
  assert.equal(aug.backup.status, "failed");
  assert.match(aug.backup.message, /exit status 7/);
  assert.equal(t.db["2026-08"].readings, 50);
  assert.ok(r1.failed.some((f) => f.month === "2026-08" && f.step === "backup"));

  const r2 = await t.run(t.backup);
  assert.deepEqual(r2.removed, ["2026-08"]);
});

test("backup command times out: rows kept", async () => {
  const t = setup({ "2026-08": TWO_MONTHS["2026-08"] });
  const r = await t.run({ ...t.backup, backupCommand: `${HANG} "{file}"`, timeoutMs: 1_500 });
  assert.deepEqual(r.removed, []);
  assert.match((await t.index()).months["2026-08"].backup.message, /timed out/);
  assert.equal(t.db["2026-08"].readings, 50);
});

test("copy succeeds but no verify command: backup 'unverified', nothing removed", async () => {
  const t = setup(TWO_MONTHS);
  const r = await t.run({ ...t.backup, verifyCommand: null });
  assert.deepEqual(r.removed, []);
  assert.equal((await t.index()).months["2026-08"].backup.status, "unverified");
  assert.equal(t.db["2026-08"].readings, 50);
  assert.ok(t.logs.error.some((m) => /backup isn't verified yet \(status: unverified/.test(m)));
});

test("verify command reading the local {file}: refused, nothing removed", async () => {
  const t = setup(TWO_MONTHS);
  const r = await t.run({ ...t.backup, verifyCommand: `${HASH} "{file}"` });
  assert.deepEqual(r.removed, []);
  assert.match((await t.index()).months["2026-08"].backup.message, /LOCAL file/);
});

/* ------------------------------------------- success, then deletion ----- */

test("verified backup -> removed once; re-running duplicates nothing", async () => {
  const t = setup(TWO_MONTHS);
  const r1 = await t.run(t.backup);
  assert.deepEqual(r1.archived, ["2026-08", "2026-09"]);
  assert.deepEqual(r1.removed, ["2026-08"]);
  assert.deepEqual(r1.failed, []);
  const index = await t.index();
  assert.equal(index.months["2026-08"].backup.status, "ok");
  assert.deepEqual(index.months["2026-08"].removedFromDatabase.readings, 50);
  assert.equal(index.months["2026-08"].removing, undefined);
  for (const name of ["readings-2026-08.csv.gz", "api-responses-2026-08.jsonl.gz"]) {
    const local = await fsp.readFile(path.join(t.archiveDir, "2026", name));
    const remote = await fsp.readFile(path.join(t.remote, "2026", name));
    assert.ok(local.equals(remote), `${name} copied byte for byte`);
  }

  const r2 = await t.run(t.backup);
  assert.deepEqual(r2, { archived: [], removed: [], backups: [], failed: [] });
  assert.deepEqual(t.removals, ["2026-08"]);
  assert.equal(t.db["2026-09"].readings, 40, "previous month stays");
});

test("changing the backup destination backs every month up again", async () => {
  const t = setup(TWO_MONTHS);
  await t.run(t.backup);
  const other = path.join(t.remote, "..", "remote2");
  const moved = {
    backupCommand: `${COPY} "{file}" "${path.join(other, "{year}")}"`,
    verifyCommand: `${HASH} "${path.join(other, "{year}", "{name}")}"`,
  };
  const r = await t.run({ ...t.backup, ...moved });
  assert.deepEqual(r.backups.sort(), ["2026-08", "2026-09"]);
  assert.ok(fs.existsSync(path.join(other, "2026", "readings-2026-08.csv.gz")));
});

/* ---------------------------------------------------- local-only mode ---- */

test("local-only mode (no backup command): removed after local checks, with a clear warning", async () => {
  const t = setup(TWO_MONTHS);
  const r = await t.run();
  assert.deepEqual(r.removed, ["2026-08"]);
  assert.equal((await t.index()).months["2026-08"].backup.status, "not_configured");
  assert.ok(t.logs.warn.some((m) => /WARNING: ARCHIVE_BACKUP_COMMAND is not set, so 2026-08's archive files exist only on this server/.test(m)));
  assert.ok(t.logs.warn.some((m) => /VPS or its disk/.test(m)));
});

/* ------------------------------------------ re-runs and interruptions ---- */

test("rows added after archiving: not removed, archived again, then removed", async () => {
  const t = setup(TWO_MONTHS);
  await t.run({}, new Date("2026-09-15T06:00:00Z"));
  t.db["2026-08"].readings += 5; // e.g. a late backfill

  const r1 = await t.run();
  assert.deepEqual(r1.removed, []);
  assert.equal((await t.index()).months["2026-08"].verified, false);
  assert.ok(t.logs.error.some((m) => /rows were added after it was archived/.test(m)));

  const r2 = await t.run();
  assert.deepEqual(r2.archived, ["2026-08"]);
  assert.deepEqual(r2.removed, ["2026-08"]);
  assert.equal((await t.index()).months["2026-08"].readings.rows, 55);
});

test("fewer rows in the database than in the archive: not removed, flagged for a manual check", async () => {
  const t = setup(TWO_MONTHS);
  await t.run({}, new Date("2026-09-15T06:00:00Z"));
  t.db["2026-08"].readings -= 1;
  const r = await t.run();
  assert.deepEqual(r.removed, []);
  assert.equal((await t.index()).months["2026-08"].verified, true, "files are not rewritten from the smaller data");
  assert.ok(t.logs.error.some((m) => /row counts don't match .* check it by hand/.test(m)));
});

test("a removal interrupted half-way resumes on the next pass (and is never re-archived)", async () => {
  const t = setup(TWO_MONTHS);
  const realRemove = t.ops.removeMonthFromDatabase;
  t.ops.removeMonthFromDatabase = async (month) => {
    t.db[month].readings = 20; // some days deleted, then the process died
    throw new Error("connection lost");
  };
  const r1 = await t.run();
  assert.deepEqual(r1.removed, []);
  assert.ok((await t.index()).months["2026-08"].removing, "the index remembers a removal was under way");

  t.ops.removeMonthFromDatabase = realRemove;
  const r2 = await t.run();
  assert.deepEqual(r2.archived, []);
  assert.deepEqual(r2.removed, ["2026-08"]);
  const aug = (await t.index()).months["2026-08"];
  assert.equal(aug.removing, undefined);
  assert.equal(aug.readings.rows, 50, "the archive still holds the full month");
});
