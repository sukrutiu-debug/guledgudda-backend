import { Router } from "express";
import path from "node:path";
import fs from "node:fs";
import { config } from "../config.js";
import { archivedMonths } from "../archive.js";
import { asyncHandler } from "./asyncHandler.js";
import { auditRequest } from "../audit.js";

/** Monthly archive files — mounted behind requireAuth + Admin. */
export const archiveRouter = Router();

/** GET /archive — the archived months (from the archive index). */
archiveRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const months = await archivedMonths();
    res.json(
      Object.values(months)
        .sort((a, b) => b.month.localeCompare(a.month))
        .map((m) => ({
          month: m.month,
          from: m.from,
          to: m.to,
          createdAt: m.createdAt,
          readings: { rows: m.readings.rows, bytes: m.readings.bytes, sha256: m.readings.sha256 },
          apiResponses: { rows: m.apiResponses.rows, bytes: m.apiResponses.bytes, sha256: m.apiResponses.sha256 },
          backup: m.backup ?? null,
          removedFromDatabase: m.removedFromDatabase ?? null,
        })),
    );
  }),
);

const KINDS = { readings: "readings", "api-responses": "apiResponses" };

/** GET /archive/:month/:kind — download one file, kind = readings |
 * api-responses (e.g. /archive/2026-09/readings). */
archiveRouter.get(
  "/:month/:kind",
  asyncHandler(async (req, res) => {
    const { month, kind } = req.params;
    if (!/^\d{4}-\d{2}$/.test(month) || !Object.hasOwn(KINDS, kind)) {
      return res.status(400).json({ error: "Use /archive/YYYY-MM/readings or /archive/YYYY-MM/api-responses." });
    }
    const entry = (await archivedMonths())[month];
    if (!entry?.verified) return res.status(404).json({ error: `No archive for ${month}.` });
    const file = path.resolve(config.archiveDir, entry[KINDS[kind]].file);
    // The index only ever holds paths inside the archive folder; refuse anything else.
    if (!file.startsWith(path.resolve(config.archiveDir) + path.sep) || !fs.existsSync(file)) {
      return res.status(404).json({ error: `The ${kind} file for ${month} is missing on the server.` });
    }
    await auditRequest(req, { action: "ARCHIVE_DOWNLOADED", module: "Archive", target: `${month} ${kind}` });
    res.download(file, path.basename(file));
  }),
);
