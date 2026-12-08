import jwt from "jsonwebtoken";
import { config } from "../config.js";

/** accessLevel is in the token for the frontend's convenience only — the
 * backend re-reads the user from the database on every request
 * (requireAuth), so changes an Admin makes apply immediately. */
export function signToken(user) {
  return jwt.sign(
    { sub: user.id, username: user.username, accessLevel: user.access_level },
    config.jwtSecret,
    { algorithm: "HS256", expiresIn: config.jwtExpiresIn, issuer: config.jwtIssuer, audience: config.jwtAudience },
  );
}

export function verifyToken(token) {
  return jwt.verify(token, config.jwtSecret, {
    algorithms: ["HS256"],
    issuer: config.jwtIssuer,
    audience: config.jwtAudience,
  });
}
