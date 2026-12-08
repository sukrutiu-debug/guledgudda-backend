import { withTransaction } from "./connection.js";
import { audit } from "../audit.js";

/**
 * Switches the given alarm rules ON (only those that exist, have a plant API
 * key and are currently off), in one transaction, one audit entry each.
 * Re-runnable: rules already on are left alone. They are recorded as changed
 * by `actor.username` (not "import"), so a later `npm run alarms:import`
 * keeps them on, like any Settings edit.
 *
 * @returns {Promise<{ enabled: string[], alreadyOn: string[], skipped: string[] }>}
 */
export async function enableRules(ids, { actor = { id: null, username: "cli" }, reason = "default rule set" } = {}) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      "SELECT id, enabled, parameter_id, parameter, location FROM alarm_rules WHERE id = ANY($1)",
      [ids],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out = { enabled: [], alreadyOn: [], skipped: [] };
    for (const id of ids) {
      const r = byId.get(id);
      if (!r || !r.parameter_id) {
        out.skipped.push(id);
        continue;
      }
      if (r.enabled) {
        out.alreadyOn.push(id);
        continue;
      }
      await client.query("UPDATE alarm_rules SET enabled = true, updated_at = now(), updated_by = $2 WHERE id = $1", [
        id,
        actor.username,
      ]);
      await audit(
        {
          actor,
          action: "ALARM_RULE_UPDATED",
          module: "Alarm Configuration",
          target: id,
          details: { parameter: r.parameter, location: r.location, changes: { enabled: { from: false, to: true } }, reason },
        },
        client,
      );
      out.enabled.push(id);
    }
    return out;
  });
}
