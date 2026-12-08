import { query } from "../db/connection.js";
import { verifyToken } from "./jwt.js";
import { ACCESS_LEVEL_LABEL, hasLevel } from "./userRules.js";

/** Protects a route: requires `Authorization: Bearer <token>`, verifies it,
 * then re-reads the account from the database so a disabled, deleted or
 * re-levelled user takes effect immediately rather than when the token
 * expires. Attaches `req.user = { id, username, name, role, accessLevel }`.
 * 401 (the frontend logs out) for a bad token or an account that's gone or
 * disabled. */
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({ error: "Missing or malformed Authorization header." });
  }
  let payload;
  try {
    payload = verifyToken(token);
  } catch {
    return res.status(401).json({ error: "Invalid or expired token." });
  }
  try {
    const { rows } = await query(
      "SELECT id, username, name, role, access_level, status FROM users WHERE id = $1",
      [Number(payload.sub)],
    );
    const user = rows[0];
    if (!user || user.status !== "Active") {
      return res.status(401).json({ error: "Your account is disabled or no longer exists." });
    }
    req.user = { id: user.id, username: user.username, name: user.name, role: user.role, accessLevel: user.access_level };
    next();
  } catch (err) {
    next(err);
  }
}

/** Use after requireAuth: 403 unless the user's access level is `level` or
 * higher. `action` completes the message, e.g. "to change alarm limits". */
export function requireLevel(level, action) {
  return (req, res, next) => {
    if (hasLevel(req.user?.accessLevel, level)) return next();
    const needed = level === "admin" ? "Admin access" : `${ACCESS_LEVEL_LABEL[level]} access or higher`;
    res.status(403).json({ error: `You need ${needed} ${action}.` });
  };
}
