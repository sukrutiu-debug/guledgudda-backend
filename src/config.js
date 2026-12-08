import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The backend's folder (for default paths like data/archive). */
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid number for ${name}: "${raw}"`);
  }
  return n;
}

const isProd = process.env.NODE_ENV === "production";

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  throw new Error(
    "JWT_SECRET is required. Copy .env.example to .env and set a real secret before starting the server.",
  );
}
if (isProd && jwtSecret === "change-this-to-a-long-random-string") {
  throw new Error("JWT_SECRET is still the placeholder value from .env.example — set a real secret for production.");
}

/** Explicit allow-list only. A wildcard would let any website's JS call this
 * API from a signed-in user's browser, so it's refused outright; production
 * must name its real frontend origin(s) rather than fall back to localhost. */
function corsOrigins() {
  const raw = process.env.CORS_ORIGIN;
  if (isProd && !raw) {
    throw new Error("CORS_ORIGIN is required in production — set it to the frontend's origin(s), comma-separated.");
  }
  const origins = (raw ?? "http://localhost:8280")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const origin of origins) {
    if (origin.includes("*")) {
      throw new Error(`CORS_ORIGIN must list exact origins, not a wildcard ("${origin}").`);
    }
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGIN entry is not a valid origin: "${origin}".`);
    }
    if (parsed.origin !== origin) {
      throw new Error(`CORS_ORIGIN entries must be bare origins like https://app.example.com (got "${origin}").`);
    }
  }
  return origins;
}

/** PostgreSQL connection string — the only database setting, the same
 * variable in every environment (local, Neon, Azure). Add `?sslmode=require`
 * for managed databases. */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL is required (a PostgreSQL connection string). For local development run `npm run db:local` and copy the URL it prints into .env.",
  );
}

/** How the poll job gets triggered (ALARM_TRIGGER_PLAN.md section 2):
 * - "interval": the backend's own timer, aligned to slot boundaries (local,
 *   Azure App Service with Always On, Container Apps with min replicas 1);
 * - "http": only by POST /internal/poll with CRON_SECRET (Render free tier +
 *   cron-job.org, or an Azure Functions timer) — no timer in the process;
 * - "off": never (e.g. a read-only second instance).
 * The HTTP trigger works in every mode when CRON_SECRET is set; the slot
 * guard stops a timer and a trigger from polling the same slot twice. */
const SCHEDULER_MODES = ["interval", "http", "off"];
const schedulerMode = (process.env.SCHEDULER_MODE ?? "interval").trim().toLowerCase();
if (!SCHEDULER_MODES.includes(schedulerMode)) {
  throw new Error(`SCHEDULER_MODE must be one of ${SCHEDULER_MODES.join(", ")} (got "${schedulerMode}").`);
}

/** Shared secret for POST /internal/poll. Unset = the endpoint is disabled. */
const cronSecret = process.env.CRON_SECRET || null;
if (cronSecret && cronSecret.length < 16) {
  throw new Error("CRON_SECRET must be at least 16 characters (use a long random string).");
}
if (schedulerMode === "http" && !cronSecret) {
  throw new Error("SCHEDULER_MODE=http needs CRON_SECRET — otherwise nothing can trigger a poll.");
}

/** Slots must tile the hour exactly, so each poll belongs to exactly one slot
 * and the hourly retention runs in the slot that starts each hour. */
const pollIntervalMs = int("POLL_INTERVAL_MS", 60_000);
if (pollIntervalMs < 60_000 || pollIntervalMs > 3_600_000 || 3_600_000 % pollIntervalMs !== 0) {
  throw new Error(
    `POLL_INTERVAL_MS must divide one hour evenly and be between 1 and 60 minutes (e.g. 60000, 300000, 600000); got ${pollIntervalMs}.`,
  );
}

/** Guledgudda plant telemetry endpoint, from the environment only (never
 * hardcoded). Deliberately no default: unset/empty means the poll job makes
 * no network call at all (see plantApi.js). */
const plantApiUrl = process.env.PLANT_API_URL?.trim() || null;

export const config = {
  port: int("PORT", 4200),
  databaseUrl,
  corsOrigins: corsOrigins(),
  plantApiUrl,
  pollIntervalMs,
  schedulerMode,
  cronSecret,
  plantApiTimeoutMs: int("PLANT_API_TIMEOUT_MS", 8_000),
  /** Wait before the single retry of a failed plant API call. */
  pollRetryDelayMs: int("POLL_RETRY_DELAY_MS", 5_000),
  /** Monthly archive (src/archive.js): every-minute readings and raw API
   * responses stay in the database for the current + previous month (India
   * time); each finished month is also written to compressed files here,
   * and months older than that are removed from the database once their
   * files are verified. (Replaces RAW_RETENTION_DAYS /
   * API_RESPONSE_RETENTION_DAYS.) */
  archiveDir: path.resolve(process.env.ARCHIVE_DIR || path.join(backendRoot, "data", "archive")),
  /** Optional shell command run for each new archive file, to copy it off
   * the server. Placeholders: {file} (absolute path), {name}, {month}
   * ("2026-09"), {year}. E.g. `rclone copy "{file}" gdrive:guledgudda/{year}/`. */
  archiveBackupCommand: process.env.ARCHIVE_BACKUP_COMMAND?.trim() || null,
  /** Proves a backup: run for each file after the copy (and again right
   * before the month is removed from the database); its output must contain
   * the remote file's MD5 or SHA-256. Same placeholders except {file} (that
   * is the local file). E.g. `rclone md5sum --download gdrive:guledgudda/{year}/{name}`.
   * With a backup command set, nothing is removed until this succeeds. */
  archiveBackupVerifyCommand: process.env.ARCHIVE_BACKUP_VERIFY_COMMAND?.trim() || null,
  /** Time limit for each backup / verify command run; slower = failed. */
  archiveBackupTimeoutMs: int("ARCHIVE_BACKUP_TIMEOUT_MS", 15 * 60_000),
  /** Max open connections per backend instance. Keep small on free tiers. */
  databasePoolMax: int("DATABASE_POOL_MAX", 5),
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "12h",
  /** Fixed issuer/audience claims: a token is only accepted by a backend that
   * expects the same pair, on top of the per-app JWT_SECRET — so Guledgudda,
   * Alnavar and Navalgund can never accept each other's tokens. */
  jwtIssuer: "guledgudda-backend",
  jwtAudience: "guledgudda-frontend",
  /** Footer "Data Logger" indicator (GET /status/communication, `dataLogger`):
   * Online while the plant's own data timestamp is at most this many whole
   * minutes old. 3 = data arrives every minute, so two missed polls are
   * tolerated. (The top bar Communication box doesn't use it.) */
  communicationTimeoutMinutes: int("COMMUNICATION_TIMEOUT_MINUTES", 3),
  /** A site's readings are quality "good" only while the API lists it as
   * online and its own last update is at most this many seconds old (the
   * API's `secondsAgo`, and its lastUpdateUtc has moved within this time);
   * otherwise they are stored flagged stale / offline, its
   * "<site>.rtu_status" is 0, and the pages show Offline. */
  siteStaleSeconds: int("SITE_STALE_SECONDS", 300),
  /** Per-site override of SITE_STALE_SECONDS, keyed by the plant API's
   * siteCode: SITE_STALE_SECONDS_PH, SITE_STALE_SECONDS_OHT1,
   * SITE_STALE_SECONDS_GLSR. Unset = SITE_STALE_SECONDS. */
  siteStaleSecondsByCode: Object.fromEntries(
    ["PH", "OHT1", "GLSR"]
      .map((code) => [code, int(`SITE_STALE_SECONDS_${code}`, null)])
      .filter(([, v]) => v !== null),
  ),
};

/** The stale limit (seconds) for one plant API siteCode. */
export function staleLimitFor(siteCode) {
  return config.siteStaleSecondsByCode[siteCode] ?? config.siteStaleSeconds;
}
