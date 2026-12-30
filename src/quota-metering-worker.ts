import { createRequire } from "node:module";
import type { QuotaMeterMessage, QuotaMeterQuery } from "./quota-metering.js";

// Standalone helper. The host passes only the database path, selectors, and time window.
const require = createRequire(import.meta.url);
const [, , database, input] = process.argv;
const query = JSON.parse(input) as QuotaMeterQuery;
const db = process.versions.bun
  ? new (require("bun:sqlite").Database)(database, { readonly: true, create: false })
  : new (require("node:sqlite").DatabaseSync)(database, { readOnly: true });

try {
  const providers = query.providerIds.map(() => "?").join(",");
  const model = "json_extract(m.data, '$.model.id')";
  const completed = "json_extract(m.data, '$.time.completed')";
  const time = query.clock === "completed" ? completed : "m.time_created";
  const modelFilter = query.modelIds ? ` AND ${model} IN (${query.modelIds.map(() => "?").join(",")})` : "";
  // A completion can land in the window even if its message was created before it.
  // Fork copies retain the source timestamp. On a millisecond tie, V2 gives
  // copies msg_<fork event>_<seq> IDs; a real first step has no seq suffix.
  // Only numeric metering fields cross this process boundary. No prompts, session parts or credentials.
  const rows = db.prepare(`SELECT m.id, m.time_created AS created, ${completed} AS completed,
    json_extract(m.data, '$.model.providerID') AS providerID, ${model} AS modelID,
    json_extract(m.data, '$.tokens.input') AS input, json_extract(m.data, '$.tokens.output') AS output,
    json_extract(m.data, '$.tokens.reasoning') AS reasoning, json_extract(m.data, '$.tokens.cache.read') AS cacheRead,
    json_extract(m.data, '$.tokens.cache.write') AS cacheWrite
    FROM session_message m JOIN session_v2 s ON s.id = m.session_id
    WHERE m.type = 'assistant' AND ${time} BETWEEN ? AND ?
      AND (s.fork_session_id IS NULL OR m.time_created > s.time_created
        OR (m.time_created = s.time_created AND m.id NOT GLOB ('msg_*_' || m.seq)))
      AND json_extract(m.data, '$.model.providerID') IN (${providers})${modelFilter}
    LIMIT 20001`).all(query.sinceMs, query.untilMs, ...query.providerIds, ...(query.modelIds ?? []));
  if (rows.length > 20000) throw new Error("Local quota window is too large");
  const result: QuotaMeterMessage[] = rows.map((r: Record<string, any>) => ({
    id: r.id, role: "assistant", providerID: r.providerID, modelID: r.modelID ?? "",
    time: { created: r.created, ...(typeof r.completed === "number" ? { completed: r.completed } : {}) },
    ...(typeof r.input === "number" && typeof r.output === "number" ? { tokens: {
      input: r.input, output: r.output, reasoning: r.reasoning ?? 0, cache: { read: r.cacheRead ?? 0, write: r.cacheWrite ?? 0 },
    } } : {}),
  }));
  process.stdout.write(JSON.stringify(result));
} finally {
  db.close();
}
