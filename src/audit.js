import net from "node:net";
import { query } from "./db/connection.js";

/** The browser's IP. Requests arrive from the frontend's own server (TanStack
 * Start server functions), so it forwards the browser's address in
 * X-Client-IP; fall back to the connecting address. Used for the audit trail
 * only — never for access decisions. */
export function clientIp(req) {
  const forwarded = req.get?.("x-client-ip")?.trim();
  const ip = forwarded && net.isIP(forwarded) ? forwarded : req.ip ?? req.socket?.remoteAddress ?? null;
  return ip?.replace(/^::ffff:/, "") ?? null;
}

/**
 * Appends one audit trail entry. `actor` is `{ id, username }` (id null for
 * failed logins / CLI). Pass `client` to write inside the caller's
 * transaction, so the change and its audit record commit or roll back
 * together. `details` must never contain a password.
 */
export async function audit({ actor, action, module, target = null, details = {}, ip = null }, client = null) {
  const run = client ? client.query.bind(client) : query;
  await run(
    `INSERT INTO audit_log (user_id, username, action, module, target, details, ip_address)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actor.id ?? null, actor.username, action, module, target, JSON.stringify(details), ip],
  );
}

/** audit() for a request: actor = the logged-in user, ip = the browser's. */
export function auditRequest(req, entry, client = null) {
  return audit({ ...entry, actor: { id: req.user.id, username: req.user.username }, ip: clientIp(req) }, client);
}
