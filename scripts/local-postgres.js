/**
 * Local-development PostgreSQL with nothing to install: runs the official
 * PostgreSQL 17 binaries shipped in the `embedded-postgres` dev dependency.
 * Data lives in ./.pgdata (git-ignored) and survives restarts.
 *
 *   npm run db:local        # leave this running in its own terminal
 *
 * Only for your laptop — the VPS uses its system PostgreSQL via the same
 * DATABASE_URL variable, and the backend never touches this script.
 *
 * Guledgudda: this is its OWN server (./.pgdata, port 5434), separate from the
 * Alnavar (5432) and Navalgund (5433) local servers. Settings are read from .env:
 * - LOCAL_PG_PORT (default 5434), LOCAL_PG_PASSWORD (the local superuser
 *   "postgres"; default "postgres");
 * - DATABASE_URL: if it names a user other than "postgres" (e.g.
 *   postgres://guledgudda:<password>@localhost:5434/guledgudda), that login
 *   role is created (or its password updated) and its database created
 *   owned by it — so the backend never connects as the superuser.
 */
import "dotenv/config";
import EmbeddedPostgres from "embedded-postgres";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(root, ".pgdata");
const port = Number(process.env.LOCAL_PG_PORT ?? 5434);
const password = process.env.LOCAL_PG_PASSWORD ?? "postgres";

let appUser = null;
let appPassword = null;
let database = process.env.LOCAL_PG_DATABASE ?? "guledgudda";
if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  database = decodeURIComponent(url.pathname.slice(1)) || database;
  const user = decodeURIComponent(url.username);
  if (user && user !== "postgres") {
    appUser = user;
    appPassword = decodeURIComponent(url.password);
  }
}

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "postgres",
  password,
  port,
  persistent: true,
  // Same as the managed services: the server itself runs in UTC.
  postgresFlags: ["-c", "timezone=UTC", "-c", "log_timezone=UTC"],
  onLog: () => {},
});

const firstRun = !fs.existsSync(path.join(dataDir, "PG_VERSION"));
if (firstRun) {
  console.log(`[db:local] creating a new PostgreSQL data directory in ${dataDir} ...`);
  await pg.initialise();
}
await pg.start();

const admin = pg.getPgClient();
await admin.connect();
try {
  const ident = (s) => `"${s.replace(/"/g, '""')}"`;
  if (appUser) {
    const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [appUser])).rowCount > 0;
    // Password as a literal (CREATE/ALTER ROLE can't take parameters).
    const literal = `'${appPassword.replace(/'/g, "''")}'`;
    await admin.query(`${exists ? "ALTER" : "CREATE"} ROLE ${ident(appUser)} LOGIN PASSWORD ${literal}`);
    console.log(`[db:local] ${exists ? "updated" : "created"} login role "${appUser}"`);
  }
  const dbExists = (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rowCount > 0;
  if (!dbExists) {
    await admin.query(`CREATE DATABASE ${ident(database)}${appUser ? ` OWNER ${ident(appUser)}` : ""}`);
    console.log(`[db:local] created database "${database}"${appUser ? ` owned by "${appUser}"` : ""}`);
  }
} finally {
  await admin.end();
}

console.log(`[db:local] PostgreSQL 17 running on port ${port} (database "${database}").`);
console.log("[db:local] Press Ctrl+C to stop.");

const stop = async () => {
  console.log("\n[db:local] stopping PostgreSQL ...");
  await pg.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
