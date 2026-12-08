import bcrypt from "bcryptjs";
import { query } from "./connection.js";
import { passwordProblem } from "../auth/userRules.js";

/** First start against an empty users table: create exactly one Admin from
 * ADMIN_USERNAME / ADMIN_PASSWORD. No demo accounts are created any more —
 * the old hardcoded ones had publicly known passwords. Further users are
 * added in Settings > User Management, or with `npm run users -- set ...`
 * (scripts/users.js). */
export async function seedUsersIfEmpty() {
  const { rows } = await query("SELECT COUNT(*) AS count FROM users");
  const count = Number(rows[0].count);
  if (count > 0) return { seeded: false, count };

  const username = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    const message =
      "the users table is empty and ADMIN_PASSWORD is not set, so no one can log in. " +
      "Set ADMIN_PASSWORD (and optionally ADMIN_USERNAME) in .env and restart, " +
      "or run `npm run users -- set <username> --access admin`.";
    if (process.env.NODE_ENV === "production") throw new Error(message);
    console.warn(`[seed] WARNING: ${message}`);
    return { seeded: false, count: 0 };
  }
  const problem = passwordProblem(password);
  if (problem) throw new Error(`ADMIN_PASSWORD ${problem}.`);

  await query(
    `INSERT INTO users (username, name, email, password_hash, role, access_level, status, created_at)
     VALUES ($1, 'Administrator', NULL, $2, 'Administrator', 'admin', 'Active', now())`,
    [username, bcrypt.hashSync(password, 10)],
  );
  return { seeded: true, count: 1, username };
}
