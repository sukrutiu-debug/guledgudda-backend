/** `npm run users -- <command>` — manage login accounts from the server shell
 * (the same can be done in Settings > User Management by an Admin).
 *
 *   list                                   show all accounts
 *   set <username> [--access L] [--role R] [--name N] [--email E]
 *                                          create the account, or reset its
 *                                          password (and update any given fields)
 *   delete <username>                      remove an account
 *   remove-demo                            delete the old seeded demo accounts
 *                                          that still use their public password
 *
 * --access: view | edit | acknowledge | admin (new accounts default to view).
 * --role:   display-only designation (Administrator, Engineer, ...).
 *
 * `set` generates a strong random password and prints it once. To choose the
 * password yourself, put it in NEW_PASSWORD for that one command:
 *   NEW_PASSWORD='...' npm run users -- set ramesh.patil --access acknowledge
 *
 * Refuses any change that would leave no active Admin. Every change is
 * written to the audit trail as user "cli".
 */
import "dotenv/config";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { pool, query } from "../src/db/connection.js";
import { ACCESS_LEVELS, DESIGNATIONS, USERNAME_PATTERN, passwordProblem } from "../src/auth/userRules.js";
import { audit } from "../src/audit.js";

const CLI = { id: null, username: "cli" };

/** The accounts the backend used to seed, with their publicly known
 * passwords — kept only so remove-demo can tell whether each one is still
 * using it. */
const DEMO_ACCOUNTS = [
  ["admin", "Admin@123"],
  ["ramesh.patil", "Ramesh@123"],
  ["suresh.gund", "Suresh@123"],
  ["mahesh.k", "Mahesh@123"],
  ["viewer", "Viewer@123"],
];

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) flags[args[i].slice(2)] = args[++i];
    else positional.push(args[i]);
  }
  return { flags, positional };
}

async function activeAdminsExcept(usernames) {
  const { rows } = await query(
    `SELECT COUNT(*) AS count FROM users
     WHERE access_level = 'admin' AND status = 'Active' AND NOT (lower(username) = ANY($1))`,
    [usernames.map((u) => u.toLowerCase())],
  );
  return Number(rows[0].count);
}

async function list() {
  const { rows } = await query(
    "SELECT username, name, role, access_level, status, last_login_at FROM users ORDER BY id",
  );
  console.table(rows);
}

async function set(rawUsername, flags) {
  const username = rawUsername?.trim().toLowerCase();
  if (!username) throw new Error("Usage: set <username> [--access L] [--role R] [--name N] [--email E]");
  if (flags.access && !ACCESS_LEVELS.includes(flags.access)) {
    throw new Error(`--access must be one of: ${ACCESS_LEVELS.join(", ")}`);
  }
  if (flags.role && !DESIGNATIONS.includes(flags.role)) {
    throw new Error(`--role must be one of: ${DESIGNATIONS.join(", ")}`);
  }

  const chosen = process.env.NEW_PASSWORD;
  if (chosen) {
    const problem = passwordProblem(chosen);
    if (problem) throw new Error(`NEW_PASSWORD ${problem}.`);
  }
  const password = chosen || crypto.randomBytes(18).toString("base64url");
  const hash = bcrypt.hashSync(password, 10);

  const { rows } = await query("SELECT access_level FROM users WHERE lower(username) = $1", [username]);
  if (rows[0]) {
    if (rows[0].access_level === "admin" && flags.access && flags.access !== "admin"
        && (await activeAdminsExcept([username])) === 0) {
      throw new Error(`"${username}" is the last active Admin; make another user Admin first.`);
    }
    await query(
      `UPDATE users SET password_hash = $2, status = 'Active', updated_at = now(),
         access_level = COALESCE($3, access_level), role = COALESCE($4, role),
         name = COALESCE($5, name), email = COALESCE($6, email)
       WHERE lower(username) = $1`,
      [username, hash, flags.access ?? null, flags.role ?? null, flags.name ?? null, flags.email ?? null],
    );
    const { password: _, ...fields } = flags;
    await audit({ actor: CLI, action: "USER_UPDATED", module: "User Management", target: username, details: { ...fields, passwordReset: true } });
    console.log(`Updated "${username}".`);
  } else {
    if (!USERNAME_PATTERN.test(username)) {
      throw new Error("username must be 3-32 characters: lowercase letters, digits, dot, dash or underscore");
    }
    const access = flags.access ?? "view";
    await query(
      `INSERT INTO users (username, name, email, password_hash, role, access_level, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'Active', now())`,
      [username, flags.name ?? username, flags.email ?? null, hash, flags.role ?? null, access],
    );
    await audit({ actor: CLI, action: "USER_CREATED", module: "User Management", target: username, details: { accessLevel: access } });
    console.log(`Created "${username}" (access: ${access}).`);
  }
  if (!chosen) console.log(`Password (shown once — store it safely): ${password}`);
}

async function remove(rawUsername) {
  const username = rawUsername?.trim().toLowerCase();
  if (!username) throw new Error("Usage: delete <username>");
  if ((await activeAdminsExcept([username])) === 0) {
    throw new Error(`Deleting "${username}" would leave no active Admin; make another user Admin first.`);
  }
  const { rowCount } = await query("DELETE FROM users WHERE lower(username) = $1", [username]);
  if (rowCount) await audit({ actor: CLI, action: "USER_DELETED", module: "User Management", target: username });
  console.log(rowCount ? `Deleted "${username}".` : `No account named "${username}".`);
}

async function removeDemo() {
  const stillDemo = [];
  for (const [username, demoPassword] of DEMO_ACCOUNTS) {
    const { rows } = await query("SELECT password_hash FROM users WHERE username = $1", [username]);
    if (rows[0] && bcrypt.compareSync(demoPassword, rows[0].password_hash)) stillDemo.push(username);
  }
  if (stillDemo.length === 0) {
    console.log("No demo accounts with their public password remain.");
    return;
  }
  if ((await activeAdminsExcept(stillDemo)) === 0) {
    throw new Error(
      `Removing ${stillDemo.join(", ")} would leave no active Admin. Create your own first:\n` +
        "  npm run users -- set <your.username> --access admin --name \"Your Name\"",
    );
  }
  await query("DELETE FROM users WHERE username = ANY($1)", [stillDemo]);
  for (const username of stillDemo) {
    await audit({ actor: CLI, action: "USER_DELETED", module: "User Management", target: username, details: { reason: "demo account" } });
  }
  console.log(`Deleted demo accounts: ${stillDemo.join(", ")}`);
}

const [command, ...rest] = process.argv.slice(2);
const { flags, positional } = parseFlags(rest);
try {
  if (command === "list") await list();
  else if (command === "set") await set(positional[0], flags);
  else if (command === "delete") await remove(positional[0]);
  else if (command === "remove-demo") await removeDemo();
  else {
    console.log("Commands: list | set <username> [--access L] [--role R] [--name N] [--email E] | delete <username> | remove-demo");
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
