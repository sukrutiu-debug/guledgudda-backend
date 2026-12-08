import { Router } from "express";
import bcrypt from "bcryptjs";
import { query, withTransaction } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";
import { validateUserInput } from "../auth/userRules.js";
import { auditRequest } from "../audit.js";

/** User management — mounted behind requireAuth + requireLevel("admin").
 * password_hash is never selected into a response. */
export const usersRouter = Router();

const SELECT_USER = `
  SELECT id, username, name, email, mobile, role, access_level AS "accessLevel", status,
         created_at AS "createdAt", updated_at AS "updatedAt", last_login_at AS "lastLoginAt"
  FROM users
`;

/** Fields shown in the audit trail when they change (never the password). */
const AUDITED = ["name", "email", "mobile", "role", "accessLevel", "status"];
const COLUMN = { name: "name", email: "email", mobile: "mobile", role: "role", accessLevel: "access_level", status: "status" };

class Conflict extends Error {}

function parseId(raw) {
  return /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : null;
}

/** Arbitrary constant: serializes user creates/edits, so two concurrent
 * requests can't both pass the duplicate checks below. */
const USER_WRITE_LOCK_KEY = 72_810_002;

/**
 * Inside a transaction: throws Conflict if another account (not `excludeId`)
 * already has this username (case-insensitive), email (case-insensitive) or
 * mobile — the same person must not get two accounts.
 */
async function rejectDuplicates(client, values, excludeId = null) {
  await client.query("SELECT pg_advisory_xact_lock($1)", [USER_WRITE_LOCK_KEY]);
  const checks = [
    ["username", "lower(username) = lower($1)", values.username, (v) => `Username "${v}" is already taken.`],
    ["email", "lower(email) = lower($1)", values.email, (v) => `Email "${v}" is already used by another user.`],
    ["mobile", "mobile = $1", values.mobile, (v) => `Mobile number ${v} is already used by another user.`],
  ];
  for (const [, where, value, message] of checks) {
    if (value === undefined || value === null) continue;
    const { rows } = await client.query(`SELECT 1 FROM users WHERE ${where} AND id IS DISTINCT FROM $2`, [
      value,
      excludeId,
    ]);
    if (rows.length) throw new Conflict(message(value));
  }
}

/** Inside a transaction: locks the active Admins (so two concurrent requests
 * can't both remove "the other" Admin) and counts those other than `id`. */
async function otherActiveAdmins(client, id) {
  const { rows } = await client.query(
    "SELECT id FROM users WHERE access_level = 'admin' AND status = 'Active' FOR UPDATE",
  );
  return rows.filter((r) => r.id !== id).length;
}

usersRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { rows } = await query(`${SELECT_USER} ORDER BY id`);
    res.json(rows);
  }),
);

usersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const { values, problems } = validateUserInput(req.body, { creating: true });
    if (problems.length) return res.status(400).json({ error: problems.join("; "), problems });

    try {
      const created = await withTransaction(async (client) => {
        await rejectDuplicates(client, values);
        const { rows } = await client.query(
          `INSERT INTO users (username, name, email, mobile, role, access_level, password_hash, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'Active', now())
           RETURNING id`,
          [
            values.username,
            values.name,
            values.email ?? null,
            values.mobile ?? null,
            values.role ?? null,
            values.accessLevel,
            bcrypt.hashSync(values.password, 10),
          ],
        );
        const { password, ...shown } = values;
        await auditRequest(req, { action: "USER_CREATED", module: "User Management", target: values.username, details: shown }, client);
        return (await client.query(`${SELECT_USER} WHERE id = $1`, [rows[0].id])).rows[0];
      });
      res.status(201).json(created);
    } catch (err) {
      // Unique index on lower(username): a concurrent create of the same name.
      if (err instanceof Conflict || err.code === "23505") {
        return res.status(409).json({ error: err instanceof Conflict ? err.message : "That username is already taken." });
      }
      throw err;
    }
  }),
);

usersRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "User id must be a positive integer." });
    const { values, problems } = validateUserInput(req.body, { creating: false });
    if (problems.length) return res.status(400).json({ error: problems.join("; "), problems });
    if (Object.keys(values).length === 0) return res.status(400).json({ error: "Nothing to change." });

    try {
      const updated = await withTransaction(async (client) => {
        const { rows } = await client.query(`${SELECT_USER} WHERE id = $1 FOR UPDATE`, [id]);
        const current = rows[0];
        if (!current) return null;
        await rejectDuplicates(client, { email: values.email, mobile: values.mobile }, id);

        const losesAdmin =
          current.accessLevel === "admin" &&
          current.status === "Active" &&
          ((values.accessLevel && values.accessLevel !== "admin") || values.status === "Inactive");
        if (losesAdmin) {
          if (id === req.user.id) {
            throw new Conflict("You can't remove your own Admin access or disable your own account. Ask another Admin.");
          }
          if ((await otherActiveAdmins(client, id)) === 0) {
            throw new Conflict("This is the last active Admin. Make another user Admin first.");
          }
        }

        const changes = {};
        for (const key of AUDITED) {
          if (key in values && values[key] !== current[key]) changes[key] = { from: current[key], to: values[key] };
        }
        const sets = Object.keys(changes).map((key, i) => `${COLUMN[key]} = $${i + 2}`);
        const params = Object.keys(changes).map((key) => values[key]);
        if (values.password) {
          sets.push(`password_hash = $${params.length + 2}`);
          params.push(bcrypt.hashSync(values.password, 10));
        }
        if (sets.length === 0) return current;

        await client.query(`UPDATE users SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, [id, ...params]);
        await auditRequest(
          req,
          {
            action: "USER_UPDATED",
            module: "User Management",
            target: current.username,
            details: { changes, ...(values.password ? { passwordReset: true } : {}) },
          },
          client,
        );
        return (await client.query(`${SELECT_USER} WHERE id = $1`, [id])).rows[0];
      });
      if (!updated) return res.status(404).json({ error: "User not found." });
      res.json(updated);
    } catch (err) {
      if (err instanceof Conflict) return res.status(409).json({ error: err.message });
      throw err;
    }
  }),
);

usersRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "User id must be a positive integer." });
    if (id === req.user.id) {
      return res.status(409).json({ error: "You can't delete your own account. Ask another Admin." });
    }

    try {
      const deleted = await withTransaction(async (client) => {
        const { rows } = await client.query(`${SELECT_USER} WHERE id = $1 FOR UPDATE`, [id]);
        const current = rows[0];
        if (!current) return null;
        if (current.accessLevel === "admin" && current.status === "Active" && (await otherActiveAdmins(client, id)) === 0) {
          throw new Conflict("This is the last active Admin and can't be deleted.");
        }
        await client.query("DELETE FROM users WHERE id = $1", [id]);
        await auditRequest(
          req,
          {
            action: "USER_DELETED",
            module: "User Management",
            target: current.username,
            details: { name: current.name, accessLevel: current.accessLevel },
          },
          client,
        );
        return current;
      });
      if (!deleted) return res.status(404).json({ error: "User not found." });
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof Conflict) return res.status(409).json({ error: err.message });
      throw err;
    }
  }),
);
