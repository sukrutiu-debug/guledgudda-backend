import { Router } from "express";
import { query, withTransaction } from "../db/connection.js";
import { asyncHandler } from "./asyncHandler.js";
import { requireLevel } from "../auth/middleware.js";
import { auditRequest } from "../audit.js";

/** GIS asset registry — mounted behind requireAuth. Reading is open to every
 * logged-in user (the GIS Location page); changes need Admin. */
export const gisAssetsRouter = Router();

export const GIS_TYPES = [
  "jackwell",
  "wtp",
  "oht",
  "pump-house",
  "booster-pump-house",
  "reservoir",
  "rcl-point",
  "pmp-point",
];
const ZONES = ["zone-1", "zone-2", "zone-3"];
/** Live-reading feed -> the location type it fits (migration 007; same rule
 * as the frontend's src/config/gis.ts GIS_FEEDS). */
export const GIS_FEED_TYPES = {
  "pump-house": "pump-house",
  "oht-zone-1-2": "oht",
  "glsr-old-zone-3": "reservoir",
  "glsr-new-zone-3": "reservoir",
  "pmp-oht-zone-1-2": "pmp-point",
  "pmp-glsr-zone-3": "pmp-point",
};
const MAX_LINKS = 50;

const SELECT_ASSET = `
  SELECT a.id, a.name, a.type, a.zone, a.feed, a.latitude AS lat, a.longitude AS lng, a.enabled,
         a.updated_at AS "updatedAt", a.updated_by AS "updatedBy",
         -- ::int so pg returns numbers (bigint arrays come back as strings).
         COALESCE(array_agg(l.to_id::int ORDER BY l.to_id) FILTER (WHERE l.to_id IS NOT NULL), '{}'::int[]) AS "connectsTo"
  FROM gis_assets a
  LEFT JOIN gis_asset_links l ON l.from_id = a.id
`;
const GROUP = "GROUP BY a.id";

function parseId(raw) {
  return /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : null;
}

/** Validates a create (all fields) or update (only fields sent) body.
 * Returns { values, problems }. Unknown fields are errors. */
function validate(body, { creating }) {
  const allowed = ["name", "type", "zone", "feed", "lat", "lng", "enabled", "connectsTo"];
  const problems = [];
  const values = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return { values, problems: ["Body must be a JSON object."] };
  for (const key of Object.keys(body)) if (!allowed.includes(key)) problems.push(`"${key}" can't be set here`);

  if (creating || "name" in body) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (n.length < 1 || n.length > 100) problems.push("name is required (at most 100 characters)");
    else values.name = n;
  }
  if ("type" in body) {
    if (body.type !== null && !GIS_TYPES.includes(body.type)) problems.push(`type must be one of: ${GIS_TYPES.join(", ")} (or null)`);
    else values.type = body.type;
  }
  if ("zone" in body) {
    if (body.zone !== null && !ZONES.includes(body.zone)) problems.push(`zone must be one of: ${ZONES.join(", ")} (or null)`);
    else values.zone = body.zone;
  }
  if ("feed" in body) {
    if (body.feed !== null && !Object.hasOwn(GIS_FEED_TYPES, body.feed)) {
      problems.push(`feed must be one of: ${Object.keys(GIS_FEED_TYPES).join(", ")} (or null)`);
    } else values.feed = body.feed;
  }
  for (const [key, min, max, label] of [["lat", -90, 90, "latitude"], ["lng", -180, 180, "longitude"]]) {
    if (!creating && !(key in body)) continue;
    const v = body[key];
    if (typeof v !== "number" || !Number.isFinite(v)) problems.push(`${label} is required and must be a number`);
    else if (v < min || v > max) problems.push(`${label} must be between ${min} and ${max}`);
    else values[key] = v;
  }
  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") problems.push("enabled must be true or false");
    else values.enabled = body.enabled;
  }
  if ("connectsTo" in body) {
    const ids = body.connectsTo;
    if (!Array.isArray(ids) || ids.length > MAX_LINKS || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
      problems.push(`connectsTo must be a list of up to ${MAX_LINKS} location ids`);
    } else values.connectsTo = [...new Set(ids)];
  }
  return { values, problems };
}

/** Inside a transaction: checks type/zone fit together and every link points
 * at another existing location, then replaces this location's links. */
async function checkAndLink(client, id, merged, connectsTo) {
  if (merged.zone && merged.type !== "oht") return "zone can only be set for OHT locations";
  if (merged.feed && GIS_FEED_TYPES[merged.feed] !== merged.type) {
    return `feed "${merged.feed}" needs a location of type "${GIS_FEED_TYPES[merged.feed]}"`;
  }
  if (connectsTo === undefined) return null;
  if (connectsTo.includes(id)) return "a location can't connect to itself";
  if (connectsTo.length) {
    const { rows } = await client.query("SELECT id FROM gis_assets WHERE id = ANY($1)", [connectsTo]);
    const found = new Set(rows.map((r) => r.id));
    const missing = connectsTo.filter((x) => !found.has(x));
    if (missing.length) return `connectsTo refers to unknown location id(s): ${missing.join(", ")}`;
  }
  await client.query("DELETE FROM gis_asset_links WHERE from_id = $1", [id]);
  for (const to of connectsTo) {
    await client.query("INSERT INTO gis_asset_links (from_id, to_id) VALUES ($1, $2)", [id, to]);
  }
  return null;
}

class BadRequest extends Error {}

gisAssetsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { rows } = await query(`${SELECT_ASSET} ${GROUP} ORDER BY a.id`);
    res.json(rows);
  }),
);

gisAssetsRouter.post(
  "/",
  requireLevel("admin", "to change GIS locations"),
  asyncHandler(async (req, res) => {
    const { values, problems } = validate(req.body, { creating: true });
    if (problems.length) return res.status(400).json({ error: problems.join("; "), problems });
    try {
      const created = await withTransaction(async (client) => {
        const merged = { type: null, zone: null, feed: null, enabled: true, ...values };
        if (merged.zone && merged.type !== "oht") throw new BadRequest("zone can only be set for OHT locations");
        if (merged.feed && GIS_FEED_TYPES[merged.feed] !== merged.type) {
          throw new BadRequest(`feed "${merged.feed}" needs a location of type "${GIS_FEED_TYPES[merged.feed]}"`);
        }
        const { rows } = await client.query(
          `INSERT INTO gis_assets (name, type, zone, feed, latitude, longitude, enabled, updated_at, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8) RETURNING id`,
          [merged.name, merged.type, merged.zone, merged.feed, merged.lat, merged.lng, merged.enabled, req.user.username],
        );
        const id = rows[0].id;
        const problem = await checkAndLink(client, id, merged, values.connectsTo ?? []);
        if (problem) throw new BadRequest(problem);
        await auditRequest(req, { action: "GIS_ASSET_CREATED", module: "GIS Settings", target: merged.name, details: merged }, client);
        return (await client.query(`${SELECT_ASSET} WHERE a.id = $1 ${GROUP}`, [id])).rows[0];
      });
      res.status(201).json(created);
    } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
      throw err;
    }
  }),
);

gisAssetsRouter.patch(
  "/:id",
  requireLevel("admin", "to change GIS locations"),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Location id must be a positive integer." });
    const { values, problems } = validate(req.body, { creating: false });
    if (problems.length) return res.status(400).json({ error: problems.join("; "), problems });
    if (Object.keys(values).length === 0) return res.status(400).json({ error: "Nothing to change." });

    try {
      const updated = await withTransaction(async (client) => {
        const { rows } = await client.query(`${SELECT_ASSET} WHERE a.id = $1 ${GROUP}`, [id]);
        const current = rows[0];
        if (!current) return null;
        // Changing an OHT to another type drops its zone automatically.
        const merged = { ...current, ...values };
        if ("type" in values && merged.type !== "oht" && !("zone" in values)) merged.zone = null;
        // ...and a type change drops a feed that no longer fits.
        if ("type" in values && !("feed" in values) && merged.feed && GIS_FEED_TYPES[merged.feed] !== merged.type) {
          merged.feed = null;
        }
        const problem = await checkAndLink(client, id, merged, values.connectsTo);
        if (problem) throw new BadRequest(problem);

        await client.query(
          `UPDATE gis_assets SET name = $2, type = $3, zone = $4, feed = $5, latitude = $6, longitude = $7, enabled = $8,
             updated_at = now(), updated_by = $9 WHERE id = $1`,
          [id, merged.name, merged.type, merged.zone, merged.feed, merged.lat, merged.lng, merged.enabled, req.user.username],
        );
        const changes = {};
        for (const key of ["name", "type", "zone", "feed", "lat", "lng", "enabled"]) {
          if (merged[key] !== current[key]) changes[key] = { from: current[key], to: merged[key] };
        }
        if (values.connectsTo !== undefined && JSON.stringify([...values.connectsTo].sort((a, b) => a - b)) !== JSON.stringify(current.connectsTo)) {
          changes.connectsTo = { from: current.connectsTo, to: values.connectsTo };
        }
        if (Object.keys(changes).length) {
          await auditRequest(req, { action: "GIS_ASSET_UPDATED", module: "GIS Settings", target: current.name, details: { changes } }, client);
        }
        return (await client.query(`${SELECT_ASSET} WHERE a.id = $1 ${GROUP}`, [id])).rows[0];
      });
      if (!updated) return res.status(404).json({ error: "Location not found." });
      res.json(updated);
    } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
      throw err;
    }
  }),
);

gisAssetsRouter.delete(
  "/:id",
  requireLevel("admin", "to change GIS locations"),
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Location id must be a positive integer." });
    const deleted = await withTransaction(async (client) => {
      const { rows } = await client.query("DELETE FROM gis_assets WHERE id = $1 RETURNING name, type, latitude, longitude", [id]);
      if (!rows[0]) return null;
      await auditRequest(req, { action: "GIS_ASSET_DELETED", module: "GIS Settings", target: rows[0].name, details: rows[0] }, client);
      return rows[0];
    });
    if (!deleted) return res.status(404).json({ error: "Location not found." });
    res.json({ ok: true });
  }),
);
