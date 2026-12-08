import { Router } from "express";
import bcrypt from "bcryptjs";
import { query } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";
import { signToken } from "../auth/jwt.js";
import { requireAuth } from "../auth/middleware.js";
import { loginRateLimit, recordLoginFailure, recordLoginSuccess } from "../auth/loginRateLimit.js";
import { MAX_PASSWORD_LENGTH, passwordProblem } from "../auth/userRules.js";
import { audit, auditRequest, clientIp } from "../audit.js";

export const authRouter = Router();

const MAX_USERNAME_LENGTH = 64;

/** The user as the frontend sees it. `role` is the display designation. */
function publicUser(u) {
  return { id: u.id, username: u.username, name: u.name, role: u.role, accessLevel: u.access_level ?? u.accessLevel };
}

authRouter.post("/login", loginRateLimit, asyncHandler(async (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== "string" || typeof password !== "string" || !username.trim() || !password) {
    return res.status(400).json({ error: "Username and password are required." });
  }
  if (username.length > MAX_USERNAME_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return res.status(400).json({ error: "Username or password is too long." });
  }

  const { rows } = await query("SELECT * FROM users WHERE lower(username) = lower($1)", [username.trim()]);
  const user = rows[0];
  if (!user || user.status !== "Active" || !bcrypt.compareSync(password, user.password_hash)) {
    recordLoginFailure(req);
    await audit({
      actor: { id: user?.id ?? null, username: username.trim() },
      action: "LOGIN_FAILED",
      module: "Auth",
      details: { reason: !user ? "unknown username" : user.status !== "Active" ? "account disabled" : "wrong password" },
      ip: clientIp(req),
    });
    return res.status(401).json({ error: "Invalid username or password." });
  }

  recordLoginSuccess(req);
  await query("UPDATE users SET last_login_at = now() WHERE id = $1", [user.id]);
  await audit({ actor: user, action: "LOGIN", module: "Auth", ip: clientIp(req) });

  res.json({ token: signToken(user), user: publicUser(user) });
}));

/** The current user, fresh from the database — the frontend refreshes its
 * session with this so access changes made by an Admin show up. */
authRouter.get("/me", requireAuth, (req, res) => {
  res.json(publicUser(req.user));
});

/** Change your own password. Body: { currentPassword, newPassword }. A wrong
 * current password is 403, not 401 — 401 would log the user out. */
authRouter.put("/me/password", requireAuth, asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  if (typeof currentPassword !== "string" || !currentPassword || typeof newPassword !== "string") {
    return res.status(400).json({ error: "currentPassword and newPassword are required." });
  }
  const problem = passwordProblem(newPassword);
  if (problem) return res.status(400).json({ error: `New password ${problem}.` });
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: "New password must be different from the current one." });
  }
  const { rows } = await query("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
  if (currentPassword.length > MAX_PASSWORD_LENGTH || !bcrypt.compareSync(currentPassword, rows[0].password_hash)) {
    return res.status(403).json({ error: "Current password is incorrect." });
  }
  await query("UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", [
    req.user.id,
    bcrypt.hashSync(newPassword, 10),
  ]);
  await auditRequest(req, { action: "PASSWORD_CHANGED", module: "User Management", target: req.user.username });
  res.json({ ok: true });
}));
