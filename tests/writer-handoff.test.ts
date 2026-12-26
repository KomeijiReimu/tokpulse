import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { replayActivity } from "../src/activity.js";
import { acquireWriterLease, prepareLedgerPaths } from "../src/persistence.js";
import { ActivityLedger } from "../src/runs-storage.js";
import plugin from "../src/server.js";
import type { V2ServerContext } from "../src/v2-server.js";

const tokens = { input: 12, output: 7, reasoning: 3, cache: { read: 9, write: 2 } };
const model = { providerID: "fixture", id: "fixture-model" };

function harness(directory: string) {
  const historyPath = join(directory, "data", "history.jsonl");
  const base = Date.now() - 1000;
  const live = new Set<() => Promise<void>>();
  function step(assistantMessageID: string, offset: number) {
    const event = (type: string, n: number, data = {}) => ({
      type: `session.${type}`, id: `${assistantMessageID}_${n}`, created: base + offset + n * 10,
      location: { directory }, durable: { aggregateID: "s", seq: offset + n + 1, version: 1 }, data: { sessionID: "s", ...data },
    });
    return [event("execution.started", 0), event("step.started", 1, { assistantMessageID, agent: "build", model, started: base + offset + 10 }),
      event("step.ended", 2, { assistantMessageID, tokens, cost: 1, finish: "stop" }), event("execution.succeeded", 3)];
  }

  async function open(failQuota?: "register" | "dispose", maxRecords?: number) {
    const items: { event: unknown; done: () => void }[] = [];
    let wake: (() => void) | undefined;
    let readQuota!: (input: object, call: { signal: AbortSignal }) => Promise<unknown>;
    const dispose = await plugin.setup({
      location: { directory, project: { id: "project", directory, canonical: directory } },
      options: { historyPath, quota: false, maxRecords }, integration: {},
      rpc: { async register(_: unknown, handlers: { read: typeof readQuota }) {
        if (failQuota === "register") throw new Error("fixture registration failed");
        readQuota = handlers.read;
        return { async dispose() { if (failQuota === "dispose") throw new Error("fixture quota disposal failed"); } };
      } },
      session: { async get({ sessionID }: { sessionID: string }) {
        return { id: sessionID, location: { directory }, agent: "build", time: {}, tokens, cost: 0 };
      } },
      event: { async *subscribe({ signal }: { signal: AbortSignal }) {
        signal.addEventListener("abort", () => wake?.(), { once: true });
        while (!signal.aborted) {
          if (!items.length) await new Promise<void>(resolve => { wake = resolve; });
          if (signal.aborted) return;
          const item = items.shift()!;
          if (item.event === "eof") { setImmediate(item.done); return; }
          yield item.event;
          item.done();
        }
      } },
    } as unknown as V2ServerContext);
    assert.equal(typeof dispose, "function");
    live.add(dispose);
    return {
      quota: () => readQuota({}, { signal: new AbortController().signal }),
      async send(events: ({ type: string } | "eof")[]) {
        for (const event of events) await new Promise<void>(done => { items.push({ event, done }); wake?.(); });
      },
      async close() { live.delete(dispose); await dispose(); },
    };
  }

  async function recorded(...ids: string[]) {
    const deadline = performance.now() + 3000;
    for (;;) {
      try {
        const history = (await readFile(historyPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        history.sort((a, b) => a.time.start - b.time.start);
        assert.deepEqual(history.map(r => [r.messageID, r.time.start - base, r.time.completed - base]),
          ids.map((id, i) => [id, i * 100 + 10, i * 100 + 20]));
        const { sessions: { s } } = JSON.parse(await readFile(join(directory, "data", "totals.json"), "utf8"));
        assert.equal(s.responseCount, ids.length);
        assert.equal(s.tokens.output, tokens.output * ids.length);
        const facts = await new ActivityLedger(join(directory, "data", "runs.jsonl")).read({ dedupe: false });
        // Replay alone can hide duplicate writes from overlapping subscriptions.
        assert.deepEqual(facts.filter(f => f.kind === "lifecycle" || f.kind === "work").map(f => f.sourceEventID).sort(),
          ids.flatMap((id, i) => step(id, i * 100).map(e => e.id)).sort());
        const replay = replayActivity(facts);
        assert.deepEqual(replay.timelines.get("s")?.intervals.map(i => [i.start - base, i.end - base]),
          ids.map((_, i) => [i * 100, i * 100 + 30]));
        return;
      } catch (error) {
        if (performance.now() >= deadline) throw error;
        await delay(20);
      }
    }
  }
  return { directory, historyPath, open, recorded, live, a: step("A", 0), b: step("B", 100), c: step("C", 200) };
}

async function fixture(run: (ctx: ReturnType<typeof harness>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "writer-handoff-"));
  const ctx = harness(directory);
  try { await run(ctx); }
  finally {
    for (const dispose of ctx.live) await dispose();
    await rm(directory, { recursive: true, force: true });
  }
}

test("V2 replacement serves quota and accepts work before the previous writer exits", () =>
  fixture(async ({ open, recorded, a, b, c }) => {
    const old = await open();
    await old.send(a.slice(0, 2));
    const next = await open();
    assert.deepEqual(await next.quota(), { providers: [] });
    await Promise.all([old.send(a.slice(2)), next.send(a.slice(2))]);
    await next.send(b);
    await old.close();
    await recorded("A", "B");
    await next.send(c);
    await recorded("A", "B", "C");
  }));

test("a replacement's first connection preserves the previous subscription's in-flight step", () =>
  fixture(async ({ open, recorded, a }) => {
    const old = await open();
    await old.send([{ type: "server.connected" }, ...a.slice(0, 2)]);
    const next = await open();
    await next.send([{ type: "server.connected" }]);
    await old.close();
    await next.send(a.slice(2));
    await recorded("A");
  }));

test("the last connected observer leaving during replacement backoff freezes the observed prefix", () =>
  fixture(async ({ directory, open, a }) => {
    const old = await open();
    const connected = { type: "server.connected" };
    const retry = { ...a[1], type: "session.retry.scheduled", data: { sessionID: "s", attempt: 1 } };
    await old.send([connected, a[0], retry]);
    const next = await open();
    // EOF is acknowledged after the iterator returns. The new iterator cannot
    // see its first connected event until the old observer has detached.
    await next.send([connected, "eof"]);
    await old.close();
    await next.send([connected, a[3]]);
    const replay = await new ActivityLedger(join(directory, "data", "runs.jsonl")).replay();
    assert.equal(replay.rootActiveMilliseconds.s, retry.created - a[0].created);
  }));

test("disposing the V2 replacement first leaves both the writer and its later successor usable", () =>
  fixture(async ({ open, recorded, a, b }) => {
    const old = await open();
    await old.send(a.slice(0, 2));
    const next = await open();
    await next.close();
    await old.send(a.slice(2));
    await recorded("A");
    await old.close();
    await delay(500); // Give an uncancelled retry a chance to take the now-free directory.
    const fresh = await open();
    await fresh.send(b);
    await recorded("A", "B");
  }));

test("a waiting recorder cannot turn a replayed maintenance tail into a new busy interval", () =>
  fixture(async ({ directory, open, a, b }) => {
    const owner = await open();
    // Different retention settings require a new recorder for the same files.
    const next = await open(undefined, 25);
    const maintenance = a.map((event, i) => i === 1 ? { ...event, data: { ...event.data, agent: "historian" } } : event);
    await owner.send(maintenance);
    await next.send(maintenance.slice(1));
    await next.send(b);
    await owner.close();
    await next.close();
    const facts = await new ActivityLedger(join(directory, "data", "runs.jsonl")).read({ dedupe: false });
    assert.equal(replayActivity(facts).rootActiveMilliseconds.s, 30, "only the real task B contributes time");
    assert.deepEqual(facts.filter(f => f.kind === "lifecycle" && f.state === "busy").map(f => f.sourceEventID), [a[0].id, b[0].id]);
    assert.equal(JSON.parse(await readFile(join(directory, "data", "totals.json"), "utf8")).sessions.s.responseCount, 1);
  }));

test("handoff preserves a newer correction and does not treat a shutdown cutoff as completion", () =>
  fixture(async ({ directory, open, a, b }) => {
    const owner = await open();
    const next = await open(undefined, 25);
    await owner.send([...a, ...b.slice(0, 2)]);
    await next.send([...a, ...b]);
    // Even when the original completion was already committed, a new revision is authoritative.
    const correction = { ...a[2], id: "fix", created: a[3].created + 1, durable: { ...a[2].durable, seq: 10 },
      data: { ...a[2].data, tokens: { ...tokens, output: 11 } } };
    await next.send([correction]);
    await owner.close();
    await next.close();
    const facts = await new ActivityLedger(join(directory, "data", "runs.jsonl")).read({ dedupe: false });
    assert.equal(replayActivity(facts).rootActiveMilliseconds.s, 60);
    assert.equal(facts.filter(f => f.kind === "lifecycle" && f.sourceEventID === a[0].id).length, 1);
    const { sessions: { s } } = JSON.parse(await readFile(join(directory, "data", "totals.json"), "utf8"));
    assert.equal(s.responseCount, 2);
    assert.equal(s.tokens.output, 11 + tokens.output);
  }));

test("a replayed start without its old terminal cannot capture a fresh moved step", () =>
  fixture(async ({ directory, open, a, b }) => {
    const owner = await open();
    const next = await open(undefined, 25);
    await owner.send(a);
    await next.send([a[1], ...b.slice(1)]);
    await owner.close();
    await next.close();
    const replay = await new ActivityLedger(join(directory, "data", "runs.jsonl")).replay();
    assert.equal(replay.rootActiveMilliseconds.s, 50, "A (30ms) and B from its observed step (20ms)");
  }));

test("V2 buffers behind a different Bun process and replays without a wake-up event", () =>
  fixture(async ({ directory, historyPath, open, recorded, a, b }) => {
    const paths = await prepareLedgerPaths(directory, { historyPath });
    const moduleURL = new URL("../src/persistence.ts", import.meta.url).href;
    const owner = spawn(process.execPath, ["-e", `
      import { acquireWriterLease } from ${JSON.stringify(moduleURL)};
      const lease = await acquireWriterLease(${JSON.stringify(paths)});
      console.log("owned");
      await Bun.stdin.text();
      await lease.release();
    `], { cwd: directory, env: { HOME: directory, TMPDIR: directory, TMP: directory, TEMP: directory } });
    const exited = once(owner, "exit");
    let host;
    try {
      const [ready] = await Promise.race([once(owner.stdout, "data"), exited]);
      assert.equal(String(ready).trim(), "owned");
      host = await open();
      assert.deepEqual(await host.quota(), { providers: [] });
      await host.send(a);
      assert.equal(owner.exitCode, null);
      for (const path of Object.values(paths)) await assert.rejects(access(path), { code: "ENOENT" });
    } finally {
      owner.stdin.end();
      assert.equal((await exited)[0], 0);
    }
    await recorded("A");
    await host.send(b);
    await recorded("A", "B");
  }));

for (const cancel of [false, true]) test(cancel
  ? "disposing while storage is unavailable cancels pending writes and lease retries"
  : "V2 replays buffered work after a directory blocking the history file is removed", () =>
  fixture(async ({ directory, historyPath, open, recorded, a }) => {
    await mkdir(historyPath, { recursive: true });
    const host = await open();
    await host.send(a);
    if (cancel) await host.close();
    await rmdir(historyPath);
    if (!cancel) return recorded("A");
    await delay(500);
    await assert.rejects(access(historyPath), { code: "ENOENT" });
    const lease = await acquireWriterLease(await prepareLedgerPaths(directory, { historyPath }));
    await lease.release();
  }));

test("closing immediately after storage recovers drains buffered work before the next retry", () =>
  fixture(async ({ historyPath, open, recorded, a }) => {
    await mkdir(historyPath, { recursive: true });
    const host = await open();
    await host.send(a);
    await rmdir(historyPath);
    await host.close();
    await recorded("A");
  }));

test("V2 quota disposal failure does not reject close or return before the writer releases its lease", () =>
  fixture(async ({ directory, historyPath, open, recorded, a }) => {
    const paths = await prepareLedgerPaths(directory, { historyPath });
    const host = await open("dispose");
    await host.send(a);
    await host.close();
    const lease = await acquireWriterLease(paths);
    await lease.release();
    await recorded("A");
  }));

test("V2 quota registration failure does not prevent recording", () =>
  fixture(async ({ open, recorded, a }) => {
    const host = await open("register");
    await host.send(a);
    await recorded("A");
  }));
