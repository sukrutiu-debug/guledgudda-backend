import express from "express";
import cors from "cors";
import { config } from "./config.js";
import { waitForDatabase } from "./db/connection.js";
import { runMigrations } from "./db/migrate.js";
import { applyDataMigrations, seedAlarmRulesIfEmpty } from "./db/seedAlarmRules.js";
import { seedUsersIfEmpty } from "./db/seedUsers.js";
import { authRouter } from "./routes/auth.js";
import { alarmsRouter } from "./routes/alarms.js";
import { readingsRouter } from "./routes/readings.js";
import { alarmRulesRouter } from "./routes/alarmRules.js";
import { healthRouter } from "./routes/health.js";
import { internalRouter } from "./routes/internal.js";
import { usersRouter } from "./routes/users.js";
import { auditRouter } from "./routes/audit.js";
import { gisAssetsRouter } from "./routes/gisAssets.js";
import { reportsRouter } from "./routes/reports.js";
import { statusRouter } from "./routes/status.js";
import { requireAuth, requireLevel } from "./auth/middleware.js";
import { startScheduler } from "./scheduler.js";
import { startArchiveCycle } from "./pollJob.js";
import { archiveRouter } from "./routes/archive.js";

// Database first: schema, seed data and one-time data fixes must be in place
// before the API serves requests or the poll job writes. Failing here exits
// (non-zero) so the host restarts the service rather than running half-ready.
await waitForDatabase();
await runMigrations();
const rulesSeed = await seedAlarmRulesIfEmpty();
const usersSeed = await seedUsersIfEmpty();
console.log(
  rulesSeed.seeded
    ? `[seed] loaded ${rulesSeed.count} alarm rules from ${rulesSeed.file}`
    : rulesSeed.reason
      ? `[seed] no alarm rules seeded (${rulesSeed.reason}, see above)`
      : `[seed] alarm_rules already has ${rulesSeed.count} row(s), skipped`,
);
await applyDataMigrations();
console.log(
  usersSeed.seeded
    ? `[seed] created administrator "${usersSeed.username}" from ADMIN_USERNAME/ADMIN_PASSWORD`
    : usersSeed.count === 0
      ? "[seed] no users created (see warning above)"
      : `[seed] users already has ${usersSeed.count} row(s), skipped`,
);

const app = express();
app.use(cors({ origin: config.corsOrigins }));
// Saving alarm rules may send many rules at once; every other request body
// is a few short strings. (A body parsed by the first parser is skipped by the
// second.)
app.use("/alarm-rules", express.json({ limit: "64kb" }));
app.use(express.json({ limit: "10kb" }));

app.use("/health", healthRouter);
app.use("/auth", authRouter);
app.use("/alarms", requireAuth, alarmsRouter);
app.use("/readings", requireAuth, readingsRouter);
app.use("/alarm-rules", requireAuth, alarmRulesRouter);
app.use("/users", requireAuth, requireLevel("admin", "to manage users"), usersRouter);
app.use("/gis-assets", requireAuth, gisAssetsRouter);
app.use("/reports", requireAuth, reportsRouter);
app.use("/status", requireAuth, statusRouter);
app.use("/archive", requireAuth, requireLevel("admin", "to download archived data"), archiveRouter);
app.use("/audit", requireAuth, requireLevel("admin", "to view the audit trail"), auditRouter);
// Scheduler trigger — its own CRON_SECRET check, not the user login.
app.use("/internal", internalRouter);

app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // express.json() rejects malformed / oversized bodies with a 4xx status —
  // that's the client's error, not a server crash.
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Request body is not valid JSON." });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large." });
  }
  console.error("[http] unhandled error:", err);
  res.status(500).json({ error: "Internal server error." });
});

app.listen(config.port, () => {
  console.log(`[http] listening on http://localhost:${config.port}`);
});

startScheduler();
// Catch up on any month that ended while the server was off (background;
// does nothing if every finished month is already archived).
startArchiveCycle();
