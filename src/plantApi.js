import { config } from "./config.js";

/** undici wraps the real reason (ECONNREFUSED, ENOTFOUND, ...) in err.cause,
 * sometimes as an AggregateError of several attempts. */
function networkErrorCode(err) {
  const cause = err?.cause;
  return cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message ?? err?.message ?? String(err);
}

/** Bodies that don't parse as JSON are kept (truncated) for diagnosis. */
const MAX_RAW_BODY_CHARS = 64 * 1024;

/**
 * Fetches one telemetry snapshot from the real plant API. Independent of the
 * frontend — runs server-to-server on the backend's own schedule (see
 * pollJob.js). See ALARM_TRIGGER_PLAN.md section 3.
 *
 * Never throws: every outcome — success, HTTP error, timeout, unreachable,
 * unparseable or incomplete body — comes back as a result object with what
 * an api_responses row needs. `snapshot` is set only when `ok`.
 *
 * @returns {Promise<{ ok: boolean, httpStatus: number|null, durationMs: number,
 *   error: string|null, rawText: string|null, rawJsonText: string|null, snapshot: object|null }>}
 */
export async function fetchPlantSnapshot() {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.plantApiTimeoutMs);
  const result = (fields) => ({
    ok: false,
    httpStatus: null,
    error: null,
    rawText: null,
    rawJsonText: null,
    snapshot: null,
    ...fields,
    durationMs: Date.now() - started,
  });

  if (!config.plantApiUrl) {
    return result({ error: "PLANT_API_URL is not set — no plant API call made." });
  }

  let response;
  let text;
  try {
    response = await fetch(config.plantApiUrl, { signal: controller.signal });
    text = await response.text();
  } catch (err) {
    const error =
      err?.name === "AbortError"
        ? `Timed out after ${config.plantApiTimeoutMs} ms waiting for the plant data logger.`
        : `Could not reach the plant data logger: ${networkErrorCode(err)}`;
    return result({ httpStatus: response?.status ?? null, error });
  } finally {
    clearTimeout(timeout);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return result({
      httpStatus: response.status,
      error: response.ok
        ? "Plant data logger returned a body that is not valid JSON."
        : `Plant data logger returned an error (HTTP ${response.status}).`,
      rawText: text.slice(0, MAX_RAW_BODY_CHARS),
    });
  }

  if (!response.ok) {
    return result({
      httpStatus: response.status,
      error: `Plant data logger returned an error (HTTP ${response.status}).`,
      rawJsonText: text,
    });
  }

  // Guledgudda shape (see plantMapping.js): { status: 200, sites: [...] }.
  if (!data || typeof data !== "object" || !Array.isArray(data.sites)) {
    return result({
      httpStatus: response.status,
      error: "Plant data logger response has no sites list.",
      rawJsonText: text,
    });
  }
  if (typeof data.status === "number" && data.status !== 200) {
    return result({
      httpStatus: response.status,
      error: `Plant data logger reported status ${data.status} in its response.`,
      rawJsonText: text,
    });
  }

  return result({ ok: true, httpStatus: response.status, rawJsonText: text, snapshot: data });
}
