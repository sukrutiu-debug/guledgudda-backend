/**
 * Brute-force protection for POST /auth/login, in memory (no extra
 * dependency — this backend is a single process). Counts FAILED attempts
 * per client IP and per username independently, so an attacker can't dodge
 * it by rotating usernames from one IP, or by rotating IPs against one
 * account. A successful login clears that IP's and username's counters.
 *
 * In-memory state resets on restart and isn't shared between instances; if
 * the backend is ever scaled out, move this to a shared store.
 *
 * Note: the frontend calls /auth/login from its own server (a TanStack Start
 * server function), so today every login arrives from the same IP — the
 * frontend server's. The per-username limit is therefore the real guard; the
 * per-IP limit is kept generous so it acts as an overall volume cap without
 * one person's typos locking out every user.
 */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_IP = 100;
const MAX_FAILURES_PER_USERNAME = 5;

/** key -> { count, resetAt } */
const failures = new Map();

function entry(key, now) {
  const e = failures.get(key);
  if (!e || e.resetAt <= now) return null;
  return e;
}

function retryAfterSeconds(keys, now) {
  let latest = now;
  for (const k of keys) {
    const e = entry(k, now);
    if (e && e.resetAt > latest) latest = e.resetAt;
  }
  return Math.ceil((latest - now) / 1000);
}

function keysFor(req) {
  const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
  return { ipKey: `ip:${req.ip}`, userKey: username ? `user:${username}` : null };
}

/** Express middleware — rejects with 429 once either limit is hit. */
export function loginRateLimit(req, res, next) {
  const now = Date.now();
  const { ipKey, userKey } = keysFor(req);
  const ipCount = entry(ipKey, now)?.count ?? 0;
  const userCount = userKey ? (entry(userKey, now)?.count ?? 0) : 0;
  if (ipCount >= MAX_FAILURES_PER_IP || userCount >= MAX_FAILURES_PER_USERNAME) {
    const retryAfter = retryAfterSeconds([ipKey, userKey].filter(Boolean), now);
    res.set("Retry-After", String(retryAfter));
    return res
      .status(429)
      .json({ error: `Too many failed login attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).` });
  }
  next();
}

export function recordLoginFailure(req) {
  const now = Date.now();
  const { ipKey, userKey } = keysFor(req);
  for (const key of [ipKey, userKey]) {
    if (!key) continue;
    const e = entry(key, now);
    if (e) e.count += 1;
    else failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
  }
}

export function recordLoginSuccess(req) {
  const { ipKey, userKey } = keysFor(req);
  failures.delete(ipKey);
  if (userKey) failures.delete(userKey);
}

// Drop expired entries so the map can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [key, e] of failures) if (e.resetAt <= now) failures.delete(key);
}, WINDOW_MS).unref();
