/** Access levels, lowest first. Each level includes everything the ones
 * before it can do (USER_ACCESS_PLAN.md §2). */
export const ACCESS_LEVELS = ["view", "edit", "acknowledge", "admin"];

export const ACCESS_LEVEL_LABEL = { view: "View", edit: "Edit", acknowledge: "Acknowledge", admin: "Admin" };

/** True if `level` is `required` or higher. Unknown levels are never enough. */
export function hasLevel(level, required) {
  const have = ACCESS_LEVELS.indexOf(level);
  return have !== -1 && have >= ACCESS_LEVELS.indexOf(required);
}

/** Display-only designations (the frontend's UserRole). Grant nothing. */
export const DESIGNATIONS = ["Administrator", "Engineer", "Operator", "Maintenance", "Viewer"];

export const STATUSES = ["Active", "Inactive"];

export const MIN_PASSWORD_LENGTH = 12;
/** bcrypt only uses the first 72 bytes; the cap stops oversized payloads. */
export const MAX_PASSWORD_LENGTH = 128;

/** Returns why a password is unacceptable, or null if it's fine. */
export function passwordProblem(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) return `must be at most ${MAX_PASSWORD_LENGTH} characters`;
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return "must contain both letters and digits";
  }
  return null;
}

export const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Exactly 10 digits, nothing else (Indian mobile number without +91). */
export const MOBILE_PATTERN = /^[0-9]{10}$/;

/**
 * Validates a user create (`creating = true`) or update body. Returns
 * `{ values, problems }`: `values` holds only the fields that were sent,
 * normalized (trimmed, username lowercased, empty optional strings -> null);
 * `problems` lists every error. Unknown fields are errors.
 */
export function validateUserInput(body, { creating }) {
  const allowed = creating
    ? ["username", "name", "email", "mobile", "role", "accessLevel", "password"]
    : ["name", "email", "mobile", "role", "accessLevel", "status", "password"];
  const problems = [];
  const values = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { values, problems: ["Body must be a JSON object."] };
  }
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) problems.push(`"${key}" can't be set here`);
  }

  const optionalText = (key, check, message) => {
    if (!(key in body)) return;
    const raw = body[key];
    if (raw === null || raw === "") return void (values[key] = null);
    if (typeof raw !== "string" || !check(raw.trim())) return void problems.push(message);
    values[key] = raw.trim();
  };

  if (creating) {
    const u = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    if (!USERNAME_PATTERN.test(u)) {
      problems.push("username must be 3-32 characters: lowercase letters, digits, dot, dash or underscore");
    } else values.username = u;
  }
  if (creating || "name" in body) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (n.length < 1 || n.length > 100) problems.push("name is required (at most 100 characters)");
    else values.name = n;
  }
  optionalText("email", (e) => e.length <= 254 && EMAIL_PATTERN.test(e), "email is not a valid address");
  // Mobile is required: needed on create, and can't be cleared afterwards.
  if (creating || "mobile" in body) {
    const m = typeof body.mobile === "string" ? body.mobile.trim() : "";
    if (!MOBILE_PATTERN.test(m)) problems.push("mobile is required and must be exactly 10 digits");
    else values.mobile = m;
  }
  // New accounts can't be given the Administrator designation or Admin
  // access directly: create them at a lower level, then an Admin promotes
  // them by editing the user (so every Admin is a deliberate, audited change).
  const roles = creating ? DESIGNATIONS.filter((r) => r !== "Administrator") : DESIGNATIONS;
  optionalText("role", (r) => roles.includes(r), `role must be one of: ${roles.join(", ")}`);
  if (creating || "accessLevel" in body) {
    const levels = creating ? ACCESS_LEVELS.filter((l) => l !== "admin") : ACCESS_LEVELS;
    if (!levels.includes(body.accessLevel)) {
      problems.push(`accessLevel must be one of: ${levels.join(", ")}`);
    } else values.accessLevel = body.accessLevel;
  }
  if ("status" in body) {
    if (!STATUSES.includes(body.status)) problems.push(`status must be one of: ${STATUSES.join(", ")}`);
    else values.status = body.status;
  }
  if (creating || "password" in body) {
    const problem = passwordProblem(body.password);
    if (problem) problems.push(`password ${problem}`);
    else values.password = body.password;
  }
  return { values, problems };
}
