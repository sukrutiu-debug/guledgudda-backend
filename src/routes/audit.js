import { Router } from "express";
import { query } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";

/** Audit trail — mounted behind requireAuth + requireLevel("admin"). */
export const auditRouter = Router();

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

/**
 * GET /audit?from=&to=&user=&module=&action=&limit= — newest first.
 * from / to: ISO timestamps (inclusive). user: exact username. limit: 1-1000.
 */
auditRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { from, to, user, module, action, limit } = req.query;
    const where = [];
    const params = [];
    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replace("?", `$${params.length}`));
    };

    for (const [name, value, op] of [["from", from, ">="], ["to", to, "<="]]) {
      if (value === undefined) continue;
      if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
        return res.status(400).json({ error: `"${name}" must be an ISO date/time.` });
      }
      add(`at ${op} ?`, new Date(value));
    }
    for (const [column, value] of [["username", user], ["module", module], ["action", action]]) {
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > 100) {
        return res.status(400).json({ error: `Invalid "${column === "username" ? "user" : column}" filter.` });
      }
      add(`${column} = ?`, value);
    }
    let n = DEFAULT_LIMIT;
    if (limit !== undefined) {
      n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
        return res.status(400).json({ error: `"limit" must be 1-${MAX_LIMIT}.` });
      }
    }

    const { rows } = await query(
      `SELECT id, at AS "timestamp", username AS "user", action, module, target, details, ip_address AS "ipAddress"
       FROM audit_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY at DESC, id DESC LIMIT ${n}`,
      params,
    );
    res.json(rows);
  }),
);
