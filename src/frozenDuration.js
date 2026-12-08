/**
 * How long a "Constant Data for N Hours" (frozen_value) rule watches for an
 * unchanging value. The Trigger / Condition text operators see in Settings is
 * the source of truth, so the stored text and the real behaviour can't drift
 * apart; trigger.durationSeconds is the fallback when the text can't be read.
 *
 * Parsing: "Constant Data for <number> <unit>", ignoring case and extra
 * spaces. <number> may have decimals ("1.5"); <unit> is hours (hour, hours,
 * hr, hrs, h) or minutes (minute, minutes, min, mins, m). Anything else
 * returns null.
 *   "Constant Data for 24 Hours"  -> 86400
 *   "constant data for 90 mins"   -> 5400
 */

const CONSTANT_DATA_RE = /constant\s*data\s*for\s*(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/i;

/** Seconds from a "Constant Data for N Hours" text, or null if there's none. */
export function parseConstantDataSeconds(text) {
  const match = typeof text === "string" ? CONSTANT_DATA_RE.exec(text) : null;
  if (!match) return null;
  const seconds = Math.round(Number(match[1]) * (match[2].toLowerCase().startsWith("h") ? 3600 : 60));
  return seconds > 0 ? seconds : null;
}

const warned = new Set();

/**
 * The window (seconds) a frozen_value rule uses: from its Trigger / Condition
 * text, else trigger.durationSeconds; null if neither gives one (the rule
 * can't be evaluated). When both exist and disagree the text wins, with one
 * warning per rule and mismatch.
 *
 * @param {{ id?: string, triggerText?: string, trigger?: { durationSeconds?: number } }} rule
 */
export function frozenDurationSeconds(rule, logger = console) {
  const fromText = parseConstantDataSeconds(rule.triggerText);
  const stored = rule.trigger?.durationSeconds;
  const fromField = Number.isFinite(stored) && stored > 0 ? stored : null;
  if (fromText !== null && fromField !== null && fromText !== fromField) {
    const key = `${rule.id}:${fromText}:${fromField}`;
    if (!warned.has(key)) {
      warned.add(key);
      logger.warn(
        `[evaluator] ${rule.id}: condition text says ${fromText}s but durationSeconds is ${fromField}s; using the text`,
      );
    }
  }
  return fromText ?? fromField;
}
