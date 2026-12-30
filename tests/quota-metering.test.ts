import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readQuotaMetering } from "../src/quota-metering.js";

test("opted-in local estimates project only matching V2 usage, preserving completion windows and excluding fork copies", async () => {
  const base = join(homedir(), ".cache", "tokpulse-tests");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "quota-metering-"));
  const previous = process.env.OPENCODE_DB;
  try {
    process.env.OPENCODE_DB = join(dir, "opencode.db");
    const q = { providerIds: ["meter"], sinceMs: 10, untilMs: 20, clock: "completed" as const };
    const signal = new AbortController().signal;
    await assert.rejects(readQuotaMetering(q, signal), /unavailable/);
    const db = new (require("bun:sqlite").Database)(process.env.OPENCODE_DB);
    db.exec(`CREATE TABLE session_v2(id TEXT, fork_session_id TEXT, time_created INTEGER);
      CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, time_created INTEGER, data TEXT, seq INTEGER);
      INSERT INTO session_v2 VALUES('a', NULL, 0), ('b','a',10);`);
    const insert = db.prepare("INSERT INTO session_message VALUES(?,?,'assistant',?,?,?)");
    for (const [id, sid, provider, model, start, end, seq] of [
      ["before", "a", "meter", "one", 1, 15, 1], ["copy", "b", "meter", "one", 1, 15, 1],
      ["new", "b", "meter", "two", 18, 25, 5], ["other", "a", "unselected", "one", 15, 16, 3],
      ["msg_source", "a", "tied", "one", 10, 10, 2], ["msg_fork_2", "b", "tied", "one", 10, 10, 2],
      ["msg_fresh", "b", "tied", "one", 10, 11, 4],
    ]) insert.run(id, sid, start, JSON.stringify({ model: { providerID: provider, id: model },
      time: { completed: end }, content: "DO_NOT_PROJECT", tokens: { input: 5, output: 2, cache: { read: 4, write: 3 } } }), seq);
    db.close();
    const result = await readQuotaMetering(q, signal);
    assert.deepEqual(result.map(m => m.id), ["before"]);
    assert.deepEqual(result[0].tokens, { input: 5, output: 2, reasoning: 0, cache: { read: 4, write: 3 } });
    assert.doesNotMatch(JSON.stringify(result), /DO_NOT_PROJECT/);
    assert.deepEqual((await readQuotaMetering({ ...q, clock: "created", modelIds: ["two"] }, signal)).map(m => m.id), ["new"]);
    const tied = await readQuotaMetering({ ...q, providerIds: ["tied"] }, signal);
    assert.deepEqual(tied.map(m => m.id).sort(), ["msg_fresh", "msg_source"]);
    assert.deepEqual(await readQuotaMetering({ ...q, providerIds: ["absent"] }, signal), []);
    const abort = new AbortController(); abort.abort();
    await assert.rejects(readQuotaMetering(q, abort.signal), { name: "AbortError" });
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DB; else process.env.OPENCODE_DB = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
