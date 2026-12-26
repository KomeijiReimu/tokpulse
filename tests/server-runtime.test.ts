import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm as removeFiles, writeFile } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginInput } from "@opencode-ai/plugin";
import { server as createServer } from "../src/server.js";
import { ActivityLedger } from "../src/runs-storage.js";
import { createRuntimeStore } from "../src/tui.js";
import { tuiReadModel } from "../src/tui-read-model.js";
import { createTotalsStorage, getExcludedMessageIDs, projectTotalsMeasurementScope } from "../src/totals-storage.js";
import { filterHistoryRecords } from "../src/storage.js";
import { replayActivity, type ActivityEventInput, type WorkActivityEventInput } from "../src/activity.js";
import * as fixtureFS from "node:fs/promises";
const { spyOn } = require("bun:test");

const fixtureBackends = new Map<string, any[]>();
async function server(...args: Parameters<typeof createServer>): ReturnType<typeof createServer> {
  const hooks = await createServer(...args);
  const directory = args[0].directory;
  const backends = fixtureBackends.get(directory) ?? [];
  backends.push(hooks); fixtureBackends.set(directory, backends);
  return hooks;
}
async function closeFixture(directory: string) {
  for (const hooks of fixtureBackends.get(directory) ?? []) await hooks.dispose?.();
  fixtureBackends.delete(directory);
}
// Dispose ownership before removing the fixture root, not individual files
// used by fault injection while the backend is intentionally still running.
async function rm(...args: Parameters<typeof removeFiles>): ReturnType<typeof removeFiles> {
  if (typeof args[0] === "string" && fixtureBackends.has(args[0])) await closeFixture(args[0]);
  return removeFiles(...args);
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("deferred server result did not arrive");
}

async function readRecords(historyPath: string): Promise<any[]> {
  const content = await readFile(historyPath, "utf8");
  return content.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function readTotals(historyPath: string): Promise<any> {
  return JSON.parse(await readFile(join(dirname(historyPath), "totals.json"), "utf8"));
}

test("backend drops content-only events before reading payloads or persisting", async () => {
  let queries = 0;
  await backendCase(async ({ path, send, stats }) => {
    const before = await readTotals(path);
    let reads = 0;
    for (const type of ["message.part.delta", "message.part.updated", "session.next.text.delta", "session.next.reasoning.delta", "session.next.tool.input.delta"]) {
      await send({ type, get properties() { reads++; throw new Error("content properties are forbidden"); },
        get data() { reads++; throw new Error("content data is forbidden"); } });
    }
    assert.equal(reads, 0);
    assert.equal(queries, 0);
    assert.deepEqual(await readTotals(path), before);
    assert.equal(stats().compactActivityIdentities, 0);
    assert.equal(stats().retainedProgress, 0);
  }, 1, { get: async () => { queries++; return undefined; } });
});

test("backend retires completed response and progress objects beyond the history window", async () => {
  await backendCase(async ({ send, stats, path, restart }) => {
    for (let index = 0; index < 40; index++) {
      await send({ type: "message.updated", timestamp: index * 10,
        properties: { info: { id: `memory_${index}`, sessionID: "s", role: "assistant", time: { created: index * 10 } } } });
      await send(completionFact(`memory_${index}`, 1, 0, index * 10, index * 10 + 5));
    }
    assert.equal((await readRecords(path)).length, 1);
    assert.equal(stats().activeResponses, 0);
    assert.equal(stats().retainedProgress, 0);
    assert.equal(stats().retainedRoles, 0);
    assert.equal(stats().durablePending, 0);
    assert.equal(stats().compactCompleted, 40);
    await restart();
    await send(completionFact("memory_0", 2, 0, 0, 5));
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 41, "compact canonical contributions retain late correction authority");
  }, 1);
});

test("a per-session observation gap preserves other sessions' live starts and pending ancestry", async () => {
  let resolveParent!: (value: unknown) => void;
  const parent = new Promise((resolve) => { resolveParent = resolve; });
  await backendCase(async ({ send, stats, path }) => {
    const start = (sessionID: string, id: string) => send({ type: "message.updated", timestamp: 100,
      properties: { info: { sessionID, id, role: "assistant", time: { created: 90 } } } });
    await start("local", "live");
    await start("moving", "leaving");
    assert.equal(stats().activeResponses, 2);
    await send({ type: "pulse.observation.gap", sessionID: "moving" });
    assert.equal(stats().activeResponses, 1);
    assert.equal(stats().retainedRoles, 1);
    assert.equal(stats().retainedProgress, 1);
    await start("moving", "stale");
    assert.equal(stats().activeResponses, 1, "the original observation is fenced for the moved session");
    await start("peer", "delayed");
    assert.equal(stats().activeResponses, 2, "a delayed local start remains eligible");
    resolveParent({ data: { id: "local", parentID: "root" } });
    await eventually(async () => (await readTotals(path)).sessionScopes?.local?.parentSessionID === "root");
    await send({ type: "pulse.observation.gap" });
    await start("peer", "before-reconnect");
    assert.equal(stats().activeResponses, 0, "a transport gap still fences all sessions");
  }, 10, { get: ({ path }: any) => path.id === "local" ? parent : undefined });
});

test("startup reconciles the merged orphan snapshot without rereading history", async () => {
  await backendCase(async ({ path, send, restart }) => {
    await send(completionFact("original", 3, 0, 0, 10));
    await closeFixture(dirname(path));
    const [record] = await readRecords(path);
    await writeFile(join(dirname(path), ".history.jsonl.2147483647.1.test.tmp"), JSON.stringify({ ...record, messageID: "recovered" }) + "\n");
    const opened = spyOn(fixtureFS, "open");
    try {
      await restart();
      assert.equal(opened.mock.calls.filter(([file]: [unknown]) => file === path).length, 1);
    } finally { opened.mockRestore(); }
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 6);
    await send(completionFact("live", 5, 0, 20, 30));
    assert.deepEqual((await readRecords(path)).map(({ messageID }) => messageID), ["original", "recovered", "live"]);
  });
});

test("a failed recovery reports unconfirmed usage and retries it on control traffic", async () => {
  await backendCase(async ({ send, restart, stats, path }) => {
    await send(completionFact("restore", 7, 0, 0, 10));
    await removeFiles(join(dirname(path), "totals.json"));
    const rename = fixtureFS.rename;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const failure = spyOn(fixtureFS, "rename").mockImplementation(async (from: any, to: any) => {
      if (String(to).endsWith("totals.json")) throw Object.assign(new Error("recovery ENOSPC"), { code: "ENOSPC" });
      return rename(from, to);
    });
    try {
      await restart();
      assert.equal(stats().durablePending, 1);
      assert.match(warning.mock.calls.flat().join(" "), /recovery ENOSPC/);
    } finally { failure.mockRestore(); warning.mockRestore(); }
    await send({ type: "session.idle", properties: { sessionID: "s" } });
    assert.equal(stats().durablePending, 0);
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 7);
  });
});

test("an explicit root correction survives completion, restart, and activity replay", async () => {
  await backendCase(async ({ path, send, restart }) => {
    const update = (info: object, timestamp: number) => send({ type: "session.updated", timestamp,
      properties: { info: { id: "s", ...info } } });
    await update({ parentID: "before" }, 1);
    await update({ title: "Renamed" }, 2);
    await send(completionFact("child", 1, 0, 3, 4));
    assert.equal((await readRecords(path))[0].parentSessionID, "before");
    await update({ parentID: null }, 5);
    await send(completionFact("root", 2, 0, 6, 7));
    assert.equal((await readRecords(path))[1].parentSessionID, undefined);
    await restart();
    await send(completionFact("reopened", 3, 0, 8, 9));
    assert.equal((await readRecords(path))[2].parentSessionID, undefined);
    assert.ok(!(await readTotals(path)).sessionScopes?.s?.parentSessionID);
    const runs = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    assert.equal(replayActivity(await runs.read()).parentBySessionID.get("s"), undefined);
    await update({ parentID: "after" }, 10);
    assert.equal((await readTotals(path)).sessionScopes.s.parentSessionID, "after");
    assert.equal(replayActivity(await runs.read()).parentBySessionID.get("s"), "after");
  });
});

test("ending one tool cannot delete another session, execution or step", async () => {
  await backendCase(async ({ send, stats }) => {
    const owners = [["a", "e1", "m1"], ["b", "e1", "m1"], ["a", "e2", "m1"], ["a", "e1", "m2"]];
    for (const [sessionID, executionID, stepID] of owners) await send({ type: "pulse.tool", properties: {
      sessionID, executionID, stepID, toolID: "shared", pending: true,
    } });
    assert.equal(stats().pendingTools, 4);
    await send({ type: "pulse.tool", properties: { sessionID: "a", executionID: "e1", stepID: "m1", toolID: "shared", pending: false } });
    assert.equal(stats().pendingTools, 3);
  });
});

test("late terminal cannot flush the new execution response or tool", async () => {
  await backendCase(async ({ send, stats }) => {
    await send({ type: "session.status", timestamp: 0, executionID: "old", properties: { sessionID: "s", status: "busy" } });
    await send({ type: "session.status", timestamp: 1000, executionID: "new", properties: { sessionID: "s", status: "busy" } });
    await send({ type: "message.updated", timestamp: 1001, executionID: "new", properties: { info: {
      id: "fresh", sessionID: "s", role: "assistant", time: { created: 1001 },
    } } });
    await send({ type: "pulse.tool", properties: { sessionID: "s", executionID: "new", stepID: "fresh", toolID: "same", pending: true } });
    await send({ type: "session.error", timestamp: 10, executionID: "old", properties: { sessionID: "s" } });
    assert.equal(stats().activeResponses, 1);
    assert.equal(stats().pendingTools, 1);
    await send({ type: "session.completed", timestamp: 1100, executionID: "new", properties: { sessionID: "s" } });
    assert.equal(stats().activeResponses, 0);
    assert.equal(stats().pendingTools, 0);
  });
});

test("failed metadata publication keeps old and newer agent/scope facts for healthy retry", async () => {
  const rename = fixtureFS.rename;
  let blocked = false;
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  const failure = spyOn(fixtureFS, "rename").mockImplementation(async (from: any, to: any) => {
    if (blocked && String(to).endsWith("totals.json")) throw Object.assign(new Error("metadata EIO"), { code: "EIO" });
    return rename(from, to);
  });
  try {
    await backendCase(async ({ send, stats, path }) => {
      blocked = true;
      await send({ type: "session.updated", properties: { info: { id: "s", agent: "fixer" } } });
      await send({ type: "session.updated", properties: { info: { id: "s", agent: "oracle", metadata: { magic_context: "hidden-run", role: "historian" } } } });
      assert.equal(stats().pendingSessionMetadata, 1);
      assert.equal((await readTotals(path)).sessionAgents, undefined, "failed publication cannot advance canonical confirmed metadata");
      blocked = false;
      await send({ type: "session.updated", properties: { info: { id: "healthy", agent: "build" } } });
      const ledger = await readTotals(path);
      assert.deepEqual(ledger.sessionAgents.s, ["fixer", "oracle"]);
      assert.equal(ledger.sessionScopes.s.sourceScope, "magic-session");
      assert.equal(stats().pendingSessionMetadata, 0);
    });
  } finally { failure.mockRestore(); warning.mockRestore(); }
});

async function receive(hooks: Awaited<ReturnType<typeof server>>, event: any): Promise<void> {
  const wall = event.receiveWall ?? event.timestamp ?? Date.now();
  const dateNow = Date.now;
  const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
  let pending: ReturnType<NonNullable<typeof hooks.event>>;
  try {
    Date.now = () => wall;
    Object.defineProperty(performance, "now", { configurable: true, value: () => event.receiveMono ?? wall });
    pending = hooks.event!({ event });
  } finally {
    Date.now = dateNow;
    if (descriptor) Object.defineProperty(performance, "now", descriptor);
    else delete (performance as any).now;
  }
  await pending!;
}

async function backendCase(run: (context: { path: string; send: (event: any) => Promise<void>; restart: () => Promise<(event: any) => Promise<void>>; stats: () => any }) => Promise<void>, maxRecords = 1000, sessionClient?: any, directoryPrefix = "oc-tps-backend-p1-"): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), directoryPrefix));
  const path = join(directory, "history.jsonl");
  const input = { directory, worktree: directory, ...(sessionClient ? { client: { session: sessionClient } } : {}) } as unknown as PluginInput;
  let currentHooks: any;
  const restart = async () => {
    await currentHooks?.dispose?.();
    const startupNow = Date.now;
    let hooks: Awaited<ReturnType<typeof server>>;
    try {
      Date.now = () => 0;
      hooks = await server(input, { historyPath: path, maxRecords });
      currentHooks = hooks;
    } finally { Date.now = startupNow; }
    return (event: any) => receive(hooks, event);
  };
  try { await restart(); await run({ path, send: (event) => receive(currentHooks, event), restart, stats: () => currentHooks.runtimeStats() }); }
  finally { await currentHooks?.dispose?.(); await rm(directory, { recursive: true, force: true }); }
}
function completionFact(id: string, output: number, reasoning: number, start: number, end: number) {
  const info: {
    id: string;
    sessionID: string;
    role: string;
    tokens: { input: number; output: number; reasoning: number };
    cost: number;
    time: { created: number; completed: number };
    agent?: string;
    mode?: string;
    title?: string;
  } = {
    id, sessionID: "s", role: "assistant", tokens: { input: 1, output, reasoning }, cost: output,
    time: { created: start, completed: end },
  };
  return { type: "message.updated", timestamp: end, properties: { info } };
}

function officialStatusResult(directory: string, data: any = {}) {
  return { data, response: new Response(null, { status: 200 }), request: new Request(`http://localhost/session/status?directory=${encodeURIComponent(directory)}`) };
}

function officialSessionResult(directory: string) {
  return { data: { id: "s", location: { directory } }, response: new Response(null, { status: 200 }) };
}

function encodedHeaderRewrittenRequest(directory: string, path = "/session/status") {
  const original = new Request(`http://localhost${path}`, { headers: { "x-opencode-directory": encodeURIComponent(directory) } });
  const url = new URL(original.url);
  url.searchParams.set("directory", original.headers.get("x-opencode-directory")!);
  const rewritten = new Request(url, original);
  rewritten.headers.delete("x-opencode-directory");
  assert.equal(new URL(rewritten.url).searchParams.get("directory"), encodeURIComponent(directory));
  return rewritten;
}

async function officialIdleCase(
  run: (context: { path: string; directory: string; send: (event: any) => Promise<void>; counts: { status: number; freshGet: number }; signals: AbortSignal[] }) => Promise<void>,
  fixture: { sdk?: "v1" | "v2"; directoryPrefix?: string; status?: (directory: string) => any; get?: (directory: string) => any } = {},
): Promise<void> {
  let directory = "";
  const counts = { status: 0, freshGet: 0 };
  const signals: AbortSignal[] = [];
  const status = (parameters: any, options: any) => {
    counts.status++;
    const suppliedDirectory = fixture.sdk === "v2" ? parameters?.directory : parameters.query?.directory;
    if (suppliedDirectory !== undefined) assert.equal(suppliedDirectory, directory);
    assert.ok(options.signal instanceof AbortSignal);
    signals.push(options.signal);
    return fixture.status ? fixture.status(directory) : officialStatusResult(directory);
  };
  const get = (parameters: any, options: any) => {
    const sessionID = fixture.sdk === "v2" ? parameters.sessionID : parameters.path.id;
    const suppliedDirectory = fixture.sdk === "v2" ? parameters.directory : parameters.query?.directory;
    if (suppliedDirectory === undefined) return { data: { id: sessionID, agent: "build" } }; // existing metadata lookup is not fresh absence proof
    assert.equal(sessionID, "s");
    counts.freshGet++;
    assert.equal(suppliedDirectory, directory);
    assert.ok(options.signal instanceof AbortSignal);
    signals.push(options.signal);
    return fixture.get ? fixture.get(directory) : officialSessionResult(directory);
  };
  const client = fixture.sdk === "v2"
    ? { status: (parameters: any, options: any) => status(parameters, options), get: (parameters: any, options: any) => get(parameters, options) }
    : { status: (options: any) => status(options, options), get: (options: any) => get(options, options) };
  await backendCase(async ({ path, send }) => {
    directory = dirname(path);
    await run({ path, directory, send, counts, signals });
  }, 1000, client, fixture.directoryPrefix);
}

test("official SDK v1 empty active status map confirms default idle once without host idle", async () => {
  await officialIdleCase(async ({ path, send, counts }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const final = completionFact("default-idle", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    const ledger = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    await eventually(async () => (await ledger.read()).some((event) => event.kind === "lifecycle" && event.state === "idle"));
    await send(final);
    assert.deepEqual((await ledger.read()).map((event: any) => event.state), ["busy", "idle"]);
    assert.deepEqual(counts, { status: 1, freshGet: 1 });
  });
});

test("official SDK v2 absent root confirms only that participant while busy child extends the union", async () => {
  await officialIdleCase(async ({ path, send, counts }) => {
    const base = Date.now();
    await send({ type: "session.status", timestamp: base - 100, properties: { sessionID: "s", status: "busy" } });
    await send({ type: "session.status", timestamp: base - 90, properties: { sessionID: "child", parentSessionID: "s", status: "busy" } });
    const final = completionFact("absent-root", 9, 0, base - 100, base - 80);
    final.properties.info = { ...final.properties.info, finish: "end_turn" } as any;
    await send(final);
    const ledger = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    await eventually(async () => (await ledger.read()).some((event) => event.kind === "lifecycle" && event.sessionID === "s" && event.state === "idle"));
    const facts = await ledger.read();
    const rootIdle = facts.find((event) => event.kind === "lifecycle" && event.sessionID === "s" && event.state === "idle")!;
    assert.equal(facts.some((event) => event.kind === "lifecycle" && event.sessionID === "child" && event.state === "idle"), false);
    assert.equal(replayActivity(facts, { cutoff: rootIdle.timestamp + 50, trustedCurrentInstanceID: rootIdle.instanceID }).rootActiveMilliseconds.s, rootIdle.timestamp + 50 - (base - 100));
    await send({ type: "session.idle", timestamp: rootIdle.timestamp + 100, properties: { sessionID: "child" } });
    const closed = await ledger.read();
    assert.equal(replayActivity(closed, { cutoff: rootIdle.timestamp + 1000, trustedCurrentInstanceID: rootIdle.instanceID }).rootActiveMilliseconds.s, rootIdle.timestamp + 100 - (base - 100));
    assert.equal(replayActivity(closed, { cutoff: rootIdle.timestamp + 10_000, trustedCurrentInstanceID: rootIdle.instanceID }).rootActiveMilliseconds.s, rootIdle.timestamp + 100 - (base - 100));
    assert.deepEqual(counts, { status: 1, freshGet: 1 });
  }, { sdk: "v2", status: (directory) => officialStatusResult(directory, { child: { type: "busy" } }) });
});

const absenceSuccessFixtures = [
  { name: "encoded SDK directory header", status: (directory: string) => ({ ...officialStatusResult(directory), request: new Request("http://localhost/session/status", { headers: { "x-opencode-directory": encodeURIComponent(directory) } }) }) },
  { name: "explicit query fallback without captured request", status: (directory: string) => { const result = officialStatusResult(directory); return { data: result.data, response: result.response }; } },
  { name: "explicit query takes precedence over different directory header", status: (directory: string) => ({ ...officialStatusResult(directory), request: new Request(`http://localhost/session/status?directory=${encodeURIComponent(directory)}`, { headers: { "x-opencode-directory": encodeURIComponent(`${directory}-other`) } }) }) },
  { name: "v1 encoded header rewritten to query on both status and get", directoryPrefix: "oc-tps SDK 路径%20 +#-", status: (directory: string) => ({ ...officialStatusResult(directory), request: encodedHeaderRewrittenRequest(directory) }), get: (directory: string) => ({ ...officialSessionResult(directory), request: encodedHeaderRewrittenRequest(directory, "/session/s") }) },
  { name: "v2 encoded header rewritten to query on both status and get", sdk: "v2" as const, directoryPrefix: "oc-tps SDK 路径%20 +#-", status: (directory: string) => ({ ...officialStatusResult(directory), request: encodedHeaderRewrittenRequest(directory) }), get: (directory: string) => ({ ...officialSessionResult(directory), request: encodedHeaderRewrittenRequest(directory, "/session/s") }) },
  { name: "plaintext query preserves literal percent escapes in directory", directoryPrefix: "oc-tps SDK 路径%20 +#-", status: (directory: string) => officialStatusResult(directory) },
  { name: "active retry record", status: (directory: string) => officialStatusResult(directory, { child: { type: "retry", attempt: 1, message: "retrying", next: 1000 } }) },
  { name: "compatible explicit idle sibling record", status: (directory: string) => officialStatusResult(directory, { peer: { type: "idle" } }) },
];
for (const fixture of absenceSuccessFixtures) {
  test(`default idle accepts proven same-dir ${fixture.name}`, async () => {
    await officialIdleCase(async ({ path, send, counts }) => {
      await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
      const final = completionFact("same-dir", 9, 0, 0, 100);
      final.properties.info = { ...final.properties.info, finish: "stop" } as any;
      await send(final);
      const ledger = new ActivityLedger(join(dirname(path), "runs.jsonl"));
      await eventually(async () => (await ledger.read()).some((event) => event.kind === "lifecycle" && event.state === "idle"));
      assert.deepEqual(counts, { status: 1, freshGet: 1 });
    }, fixture);
  });
}

const absenceUnknownFixtures: Array<{ name: string; freshGet: number; status?: (directory: string) => any; get?: (directory: string) => any }> = [
  { name: "status HTTP 500", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), response: new Response(null, { status: 500 }) }) },
  { name: "status HTTP missing", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), response: undefined }) },
  { name: "status error null", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), error: null }) },
  { name: "null map", freshGet: 0, status: (directory) => officialStatusResult(directory, null) },
  { name: "array map", freshGet: 0, status: (directory) => officialStatusResult(directory, []) },
  { name: "error-shaped data body", freshGet: 0, status: (directory) => officialStatusResult(directory, { error: { message: "oops" } }) },
  { name: "mixed valid and malformed status values", freshGet: 0, status: (directory) => officialStatusResult(directory, { child: { type: "busy" }, error: { message: "oops" } }) },
  { name: "present busy", freshGet: 0, status: (directory) => officialStatusResult(directory, { s: { type: "busy" } }) },
  { name: "present retry", freshGet: 0, status: (directory) => officialStatusResult(directory, { s: { type: "retry" } }) },
  { name: "conflicting busy idle", freshGet: 0, status: (directory) => officialStatusResult(directory, { s: { type: "busy", status: "idle" } }) },
  { name: "wrong query directory", freshGet: 0, status: (directory) => officialStatusResult(`${directory}-other`) },
  { name: "malformed percent encoding in query", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), request: new Request("http://localhost/session/status?directory=%25ZZ") }) },
  { name: "request without directory", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), request: new Request("http://localhost/session/status") }) },
  { name: "invalid encoded header", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), request: new Request("http://localhost/session/status", { headers: { "x-opencode-directory": "%ZZ" } }) }) },
  { name: "workspace query override", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), request: new Request(`${officialStatusResult(directory).request.url}&workspace=other`) }) },
  { name: "workspace header override", freshGet: 0, status: (directory) => ({ ...officialStatusResult(directory), request: new Request(officialStatusResult(directory).request, { headers: { "x-opencode-workspace": "other" } }) }) },
  { name: "deleted session HTTP 404", freshGet: 1, get: () => ({ data: undefined, response: new Response(null, { status: 404 }) }) },
  { name: "get HTTP 500", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), response: new Response(null, { status: 500 }) }) },
  { name: "get missing HTTP", freshGet: 1, get: (directory) => ({ data: officialSessionResult(directory).data }) },
  { name: "get rejected", freshGet: 1, get: () => Promise.reject(new Error("unavailable")) },
  { name: "get error with valid data", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), error: "unavailable" }) },
  { name: "wrong session ID", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), data: { id: "other", location: { directory } } }) },
  { name: "top-level directory only", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), data: { id: "s", directory } }) },
  { name: "wrong session location", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), data: { id: "s", location: { directory: `${directory}-other` } } }) },
  { name: "get workspace override", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), request: new Request(`http://localhost/session/s?directory=${encodeURIComponent(directory)}&workspace=other`) }) },
  { name: "get wrong request directory", freshGet: 1, get: (directory) => ({ ...officialSessionResult(directory), request: new Request(`http://localhost/session/s?directory=${encodeURIComponent(`${directory}-other`)}`) }) },
];
for (const fixture of absenceUnknownFixtures) {
  test(`default idle remains unknown for ${fixture.name}`, async () => {
    await officialIdleCase(async ({ path, send, counts, signals }) => {
      await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
      const final = completionFact("unknown-default-idle", 9, 0, 0, 100);
      final.properties.info = { ...final.properties.info, finish: "stop" } as any;
      await send(final);
      await eventually(async () => counts.status === 1 && signals[0].aborted);
      await send({ type: "unrelated" });
      assert.deepEqual((await new ActivityLedger(join(dirname(path), "runs.jsonl")).read()).map((event: any) => event.state), ["busy"]);
      assert.deepEqual(counts, { status: 1, freshGet: fixture.freshGet });
    }, fixture);
  });
}

for (const phase of ["status", "get"] as const) {
  for (const work of ["busy", "response"] as const) {
    test(`default-idle ${phase} result is stale after target new ${work}`, async () => {
      let resolve!: (value: any) => void;
      const pending = new Promise((done) => { resolve = done; });
      await officialIdleCase(async ({ path, directory, send, counts, signals }) => {
        await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
        const final = completionFact("stale-default", 9, 0, 0, 100);
        final.properties.info = { ...final.properties.info, finish: "stop" } as any;
        await send(final);
        await eventually(async () => counts.status === 1 && (phase === "status" || counts.freshGet === 1));
        await send(work === "busy"
          ? { type: "session.status", timestamp: 200, properties: { sessionID: "s", status: "busy" } }
          : { type: "message.updated", timestamp: 200, properties: { info: { id: "new-response", sessionID: "s", role: "assistant", time: { created: 200 } } } });
        resolve(phase === "status" ? officialStatusResult(directory) : officialSessionResult(directory));
        await eventually(async () => signals[0].aborted);
        await send({ type: "unrelated" });
        assert.equal((await new ActivityLedger(join(dirname(path), "runs.jsonl")).read()).some((event) => event.kind === "lifecycle" && event.state === "idle"), false);
        assert.deepEqual(counts, { status: 1, freshGet: phase === "status" ? 0 : 1 });
      }, phase === "status" ? { status: () => pending } : { get: () => pending });
    });
  }
}

test("late excluded target cannot acquire idle activity from default-idle proof", async () => {
  let resolve!: (value: any) => void;
  const pending = new Promise((done) => { resolve = done; });
  await officialIdleCase(async ({ path, directory, send, counts, signals }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const final = completionFact("excluded-default", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => counts.freshGet === 1);
    assert.equal(signals[0], signals[1], "both RPCs must share cancellation");
    await send({ type: "session.updated", properties: { info: { id: "s", agent: "historian" } } });
    resolve(officialSessionResult(directory));
    await eventually(async () => signals[0].aborted);
    await send({ type: "unrelated" });
    assert.equal((await new ActivityLedger(join(dirname(path), "runs.jsonl")).read()).some((event) => event.kind === "lifecycle" && event.state === "idle"), false);
    assert.equal(projectTotalsMeasurementScope(await readTotals(path)).sessions.s, undefined);
    assert.deepEqual(counts, { status: 1, freshGet: 1 });
  }, { get: () => pending });
});

test("status timeout prevents even a late successful empty map from starting a fresh get", async () => {
  let resolve!: (value: any) => void;
  const pending = new Promise((done) => { resolve = done; });
  await officialIdleCase(async ({ path, directory, send, counts, signals }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const final = completionFact("status-deadline", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => counts.status === 1 && signals[0].aborted);
    resolve(officialStatusResult(directory));
    await new Promise((done) => setTimeout(done, 10));
    await send(final);
    assert.deepEqual(counts, { status: 1, freshGet: 0 });
    assert.deepEqual((await new ActivityLedger(join(dirname(path), "runs.jsonl")).read()).map((event: any) => event.state), ["busy"]);
  }, { status: () => pending });
});

test("default idle uses status receipt boundary, not time spent awaiting fresh get proof", async () => {
  let resolveStatus!: (value: any) => void;
  let resolveGet!: (value: any) => void;
  const status = new Promise((done) => { resolveStatus = done; });
  const get = new Promise((done) => { resolveGet = done; });
  await officialIdleCase(async ({ path, directory, send, counts, signals }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const final = completionFact("status-boundary", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => counts.status === 1);
    const originalNow = Date.now;
    try {
      Date.now = () => 200;
      resolveStatus(officialStatusResult(directory));
      await eventually(async () => counts.freshGet === 1);
      Date.now = () => 500;
      resolveGet(officialSessionResult(directory));
      await eventually(async () => signals[0].aborted);
    } finally { Date.now = originalNow; }
    const facts = await new ActivityLedger(join(dirname(path), "runs.jsonl")).read();
    const idle = facts.find((event) => event.kind === "lifecycle" && event.state === "idle")!;
    assert.equal(idle.timestamp, 200);
    assert.equal(idle.observedAt, 200);
    assert.equal(replayActivity(facts).rootActiveMilliseconds.s, 200);
    assert.deepEqual(counts, { status: 1, freshGet: 1 });
  }, { status: () => status, get: () => get });
});

test("status and fresh get share one 200ms deadline; timeout never blocks delta ingress or retries", async () => {
  let resolveGet!: (value: any) => void;
  const pending = new Promise((done) => { resolveGet = done; });
  let started = 0;
  let abortedAt = 0;
  await officialIdleCase(async ({ path, directory, send, counts, signals }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const final = completionFact("deadline-default", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => counts.freshGet === 1);
    signals[0].addEventListener("abort", () => { abortedAt = performance.now(); }, { once: true });
    const deltaStart = performance.now();
    await send({ type: "message.part.delta", properties: { sessionID: "peer", messageID: "peer-message", field: "text", delta: "responsive" } });
    assert.ok(performance.now() - deltaStart < 100, "SDK proof wait must stay outside serial ingress");
    await eventually(async () => signals[0].aborted);
    assert.ok(abortedAt - started >= 175);
    assert.ok(abortedAt - started < 300, `shared deadline took ${abortedAt - started}ms`);
    resolveGet(officialSessionResult(directory));
    await new Promise((done) => setTimeout(done, 10));
    await send(final);
    await send({ type: "unrelated" });
    assert.equal((await new ActivityLedger(join(dirname(path), "runs.jsonl")).read()).some((event) => event.kind === "lifecycle" && event.sessionID === "s" && event.state === "idle"), false);
    assert.deepEqual(counts, { status: 1, freshGet: 1 });
  }, {
    status: (directory) => {
      started = performance.now();
      return new Promise((done) => setTimeout(() => done(officialStatusResult(directory)), 120));
    },
    get: () => pending,
  });
});
function snapshotFact(id: string, messageID: string, type: string, end?: number, text = "", start?: number) {
  return { type: "message.part.updated", timestamp: end ?? 10, properties: { part: {
    id, messageID, sessionID: "s", type, text,
    ...(start !== undefined || end !== undefined ? { time: { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) } } : {}),
  } } };
}
async function textGeneration(send: (event: any) => Promise<void>, messageID: string, beforeCompletion?: () => Promise<void>) {
  await send({ type: "message.updated", timestamp: 0, properties: { info: { id: messageID, sessionID: "s", role: "assistant", time: { created: 0 } } } });
  await send({ type: "session.next.step.started", timestamp: 0, properties: { sessionID: "s", messageID, stepID: `${messageID}-step` } });
  await send(snapshotFact(`${messageID}-p`, messageID, "text", undefined, "", 100));
  await send({ type: "message.part.delta", timestamp: 100, properties: { sessionID: "s", messageID, partID: `${messageID}-p`, field: "text", delta: "hello" } });
  await send({ type: "message.part.delta", timestamp: 1200, properties: { sessionID: "s", messageID, partID: `${messageID}-p`, field: "text", delta: "world" } });
  await send(snapshotFact(`${messageID}-p`, messageID, "text", 1300, "helloworld", 100));
  await beforeCompletion?.();
  await send(completionFact(messageID, 10, 0, 0, 1500));
}

test("verified historian session metadata excludes renamed sessions and inherited children", async () => {
  await backendCase(async ({ path, send, restart }) => {
    await send({ type: "session.updated", properties: { info: { id: "s", agent: "historian" } } });
    await send({ type: "session.updated", properties: { info: { id: "s", title: "Renamed user-looking session" } } });
    const hidden = completionFact("hidden", 20, 0, 0, 100);
    hidden.properties.info = { ...hidden.properties.info, mode: "historian" } as any;
    await send(hidden);
    await send({ type: "session.created", properties: { info: { id: "child", parentID: "s", agent: "editor" } } });
    await send({ ...completionFact("child-m", 9, 0, 0, 200), properties: { info: { ...completionFact("child-m", 9, 0, 0, 200).properties.info, sessionID: "child" } } });
    const ledger = await readTotals(path);
    assert.equal(ledger.sessionScopes.s.sourceScope, "magic-session");
    assert.equal(ledger.sessionScopes.child.parentSessionID, "s");
    assert.deepEqual(ledger.sessions, {});
    const afterRestart = await restart();
    await afterRestart(completionFact("later-hidden", 5, 0, 0, 300));
    assert.deepEqual((await readTotals(path)).sessions, {});
  });
});

test("late parent metadata retracts immutable public projections but preserves raw user history", async () => {
  await backendCase(async ({ path, send, restart }) => {
    await send(completionFact("real", 4, 0, 0, 100));
    const child = completionFact("child", 9, 0, 0, 120);
    child.properties.info.sessionID = "child";
    await send(child);
    const before = await readTotals(path);
    const beforeProjection = projectTotalsMeasurementScope(before);
    await send({ type: "session.updated", properties: { info: { id: "child", parentID: "hidden-parent", agent: "editor" } } });
    await send({ type: "session.updated", properties: { info: { id: "hidden-parent", metadata: { magic_context: "hidden-run", role: "historian" } } } });
    const after = await readTotals(path);
    assert.equal(beforeProjection.sessions.child.tokens.output, 9);
    assert.equal(after.sessions.child.tokens.output, 9);
    assert.equal(projectTotalsMeasurementScope(after).sessions.child, undefined);
    assert.equal(projectTotalsMeasurementScope(after).sessions.s.tokens.output, 4);
    assert.equal((await readRecords(path)).length, 2);
    assert.deepEqual(filterHistoryRecords(await readRecords(path), after.sessionScopes, undefined, getExcludedMessageIDs(after)).map((r) => r.messageID), ["real"]);
    await restart();
    const restored = await readTotals(path);
    assert.equal(projectTotalsMeasurementScope(restored).sessions.s.tokens.output, 4);
    assert.equal(projectTotalsMeasurementScope(restored).sessions.child, undefined);
  });
});

test("normal editor agents and Magic text titles remain users; compaction removes only its response", async () => {
  await backendCase(async ({ path, send, restart }) => {
    await send({ type: "session.updated", properties: { info: { id: "s", title: "My Magic Context notes", agent: "editor" } } });
    await send(completionFact("real", 4, 0, 0, 100));
    await send(completionFact("summary", 9, 0, 0, 120));
    const compaction = completionFact("summary", 9, 0, 0, 120);
    compaction.properties.info = { ...compaction.properties.info, mode: "compaction", summary: true } as any;
    await send(compaction);
    await send(compaction);
    const totals = await readTotals(path);
    assert.equal(totals.sessions.s.tokens.output, 4);
    assert.equal(totals.sessions.s.responseCount, 1);
    assert.equal(totals.sessionScopes?.s?.sourceScope, undefined);
    assert.equal((await readRecords(path)).length, 2);
    assert.deepEqual(filterHistoryRecords(await readRecords(path), totals.sessionScopes, undefined, getExcludedMessageIDs(totals)).map((r) => r.messageID), ["real"]);
    const restarted = await restart();
    await restarted(completionFact("summary", 30, 0, 0, 300));
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 4);
    await restarted(completionFact("normal", 3, 0, 0, 400));
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 7);
  });
});

test("SDK v2 raw metadata resolves deferred hidden identity without blocking completion persistence", async () => {
  let resolve!: (value: any) => void;
  let calls = 0;
  const response = new Promise((done) => { resolve = done; });
  await backendCase(async ({ path, send }) => {
    await send(completionFact("tentative", 9, 0, 0, 120));
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 9);
    resolve({ data: { id: "s", agent: "historian", title: "Renamed" } });
    await eventually(async () => (await readTotals(path)).sessionScopes?.s?.sourceScope === "magic-session");
    const ledger = await readTotals(path);
    assert.equal(ledger.sessions.s.tokens.output, 9);
    assert.equal(projectTotalsMeasurementScope(ledger).sessions.s, undefined);
    assert.equal(calls, 1);
  }, 1000, { get: (parameters: any, options: any) => {
    calls++;
    assert.equal(parameters.sessionID, "s");
    assert.ok(options.signal instanceof AbortSignal);
    return response;
  } });
});

test("stale metadata queries cannot overwrite newer observed ancestry or positive identity", async () => {
  let resolve!: (value: any) => void;
  const response = new Promise((done) => { resolve = done; });
  await backendCase(async ({ path, send }) => {
    await send(completionFact("m", 9, 0, 0, 120));
    await send({ type: "session.updated", properties: { info: { id: "s", parentID: "new-parent", agent: "historian" } } });
    resolve({ data: { id: "s", parentID: "old-parent", agent: "editor" } });
    await new Promise((done) => setTimeout(done, 10));
    await send({ type: "unrelated" });
    const scope = (await readTotals(path)).sessionScopes.s;
    assert.equal(scope.sourceScope, "magic-session");
    assert.equal(scope.parentSessionID, "new-parent");
  }, 1000, { get: () => response });
});

test("main idle excludes late-classified MC child busy, while real children keep their active time", async () => {
  await backendCase(async ({ path, send }) => {
    const status = (sid: string, state: string, timestamp: number, parentSessionID?: string) => send({ type: "session.status", timestamp, properties: { sessionID: sid, status: state, parentSessionID } });
    await status("s", "busy", 0);
    await status("hidden", "busy", 10, "s");
    await status("real-child", "busy", 50, "s");
    await status("s", "idle", 100);
    await send({ type: "session.updated", properties: { info: { id: "hidden", agent: "historian" } } });
    await status("real-child", "idle", 150);
    const facts = await new ActivityLedger(join(dirname(path), "runs.jsonl")).read();
    const scopes = (await readTotals(path)).sessionScopes;
    const replay = replayActivity(facts, { cutoff: 1000, trustedCurrentInstanceID: facts[0].instanceID, sessionScopes: scopes });
    assert.equal(replay.rootActiveMilliseconds.s, 150);
    assert.equal(replay.timelines.has("hidden"), false);
  });
});

test("confirmed SDK idle closes activity once, never treats response completion itself as task completion", async () => {
  let resolve!: (value: any) => void;
  let queries = 0;
  const response = new Promise((done) => { resolve = done; });
  await backendCase(async ({ path, send }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const fact = completionFact("m", 9, 0, 0, 100);
    fact.properties.info = { ...fact.properties.info, finish: "stop" } as any;
    await send(fact);
    const activity = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    assert.deepEqual((await activity.read()).map((e: any) => e.state), ["busy"]);
    resolve({ data: { s: { type: "idle" } } });
    await eventually(async () => (await activity.read()).some((e: any) => e.state === "idle"));
    await send(fact);
    const facts = await activity.read();
    assert.deepEqual(facts.map((e: any) => e.state), ["busy", "idle"]);
    assert.equal(facts[1].observedAt, facts[1].timestamp);
    assert.equal(queries, 1);
    // The real host may legitimately start another loop after completion.
    await send({ type: "session.status", timestamp: Date.now() + 1, properties: { sessionID: "s", status: "busy" } });
    await send({ type: "session.idle", timestamp: Date.now() + 2, properties: { sessionID: "s" } });
    assert.deepEqual((await activity.read()).map((e: any) => e.state), ["busy", "idle", "busy", "idle"]);
  }, 1000, { status: () => { queries++; return response; } });
});

for (const intervening of ["busy", "message"] as const) {
  test(`SDK idle result is discarded after intervening ${intervening} ingress`, async () => {
    let resolve!: (value: any) => void;
    let queries = 0;
    const response = new Promise((done) => { resolve = done; });
    await backendCase(async ({ path, send }) => {
      await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
      const fact = completionFact("m", 9, 0, 0, 100);
      fact.properties.info = { ...fact.properties.info, finish: "stop" } as any;
      await send(fact);
      await eventually(async () => queries === 1);
      if (intervening === "message") await send({ type: "message.updated", timestamp: 200, properties: { info: { id: "new", sessionID: "s", role: "assistant", time: { created: 200 } } } });
      else await send({ type: "session.status", timestamp: 200, properties: { sessionID: "s", status: "busy" } });
      resolve({ data: { s: { type: "idle" } } });
      await new Promise((done) => setTimeout(done, 15));
      await send({ type: "unrelated" });
      const facts = await new ActivityLedger(join(dirname(path), "runs.jsonl")).read();
      assert.equal(facts.some((e: any) => e.state === "idle"), false);
    }, 1000, { status: () => { queries++; return response; } });
  });
}

test("target pending tools prevent final-answer SDK reconciliation", async () => {
    let queries = 0;
    await backendCase(async ({ send }) => {
      await send({ type: "message.updated", timestamp: 0, properties: { info: { id: "m", sessionID: "s", role: "assistant", time: { created: 0 } } } });
      // Shared normalized low-frequency tool boundary (V2 adapter emits it).
      await send({ type: "pulse.tool", timestamp: 50, properties: { toolID: "tool", messageID: "m", sessionID: "s", pending: true } });
      const fact = completionFact("m", 9, 0, 0, 100);
      fact.properties.info = { ...fact.properties.info, finish: "stop" } as any;
      await send(fact);
      await new Promise((done) => setTimeout(done, 5));
      assert.equal(queries, 0);
    }, 1000, { status: () => { queries++; return { data: { s: { type: "idle" } } }; } });
});

test("SDK root participant idle survives child busy; root union freezes only after child idle", async () => {
  let resolve!: (value: any) => void;
  let queries = 0;
  const response = new Promise((done) => { resolve = done; });
  await backendCase(async ({ path, send }) => {
    const base = Date.now();
    await send({ type: "session.status", timestamp: base - 100, properties: { sessionID: "s", status: "busy" } });
    await send({ type: "session.status", timestamp: base - 90, properties: { sessionID: "child", parentSessionID: "s", status: "busy" } });
    const final = completionFact("root-final", 9, 0, base - 100, base - 80);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => queries === 1);
    // Child work that arrives while the root query is in flight is independent.
    await send({ type: "session.status", timestamp: base - 70, properties: { sessionID: "child", status: "busy" } });
    resolve({ data: { s: { type: "idle" }, child: { type: "busy" } } });
    const ledger = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    await eventually(async () => (await ledger.read()).some((e) => e.kind === "lifecycle" && e.sessionID === "s" && e.state === "idle"));
    const facts = await ledger.read();
    const rootIdle = facts.find((e) => e.kind === "lifecycle" && e.sessionID === "s" && e.state === "idle")!;
    assert.equal(facts.some((e) => e.kind === "lifecycle" && e.sessionID === "child" && e.state === "idle"), false);
    const active = replayActivity(facts, { cutoff: rootIdle.timestamp + 50, trustedCurrentInstanceID: rootIdle.instanceID });
    assert.equal(active.rootActiveMilliseconds.s, rootIdle.timestamp + 50 - (base - 100));
    await send({ type: "session.idle", timestamp: rootIdle.timestamp + 100, properties: { sessionID: "child" } });
    const closedFacts = await ledger.read();
    const closed = replayActivity(closedFacts, { cutoff: rootIdle.timestamp + 1000, trustedCurrentInstanceID: rootIdle.instanceID });
    assert.equal(closed.rootActiveMilliseconds.s, rootIdle.timestamp + 100 - (base - 100));
    assert.equal(replayActivity(closedFacts, { cutoff: rootIdle.timestamp + 10_000, trustedCurrentInstanceID: rootIdle.instanceID }).rootActiveMilliseconds.s, closed.rootActiveMilliseconds.s);
    assert.equal(queries, 1);
  }, 1000, { status: () => { queries++; return response; } });
});

test("unrelated SID work and SDK metadata scope revisions cannot consume the root idle opportunity", async () => {
  let resolveStatus!: (value: any) => void;
  let resolveMetadata!: (value: any) => void;
  let queries = 0;
  const statusResponse = new Promise((done) => { resolveStatus = done; });
  const metadataResponse = new Promise((done) => { resolveMetadata = done; });
  await backendCase(async ({ path, send }) => {
    await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
    const final = completionFact("m", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => queries === 1);
    await send({ type: "session.status", timestamp: 200, properties: { sessionID: "peer", status: "busy" } });
    resolveMetadata({ data: { id: "peer", agent: "historian", parentID: "unrelated-parent" } });
    await eventually(async () => (await readTotals(path)).sessionScopes?.peer?.sourceScope === "magic-session");
    await send({ type: "session.updated", properties: { info: { id: "s", agent: "editor", title: "Ordinary updated title" } } });
    resolveStatus({ data: { s: { type: "idle" } } });
    const activity = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    await eventually(async () => (await activity.read()).some((e) => e.kind === "lifecycle" && e.sessionID === "s" && e.state === "idle"));
    assert.equal(queries, 1);
  }, 1000, {
    get: (options: any) => options.path.id === "peer" ? metadataResponse : { data: { id: options.path.id, agent: "editor" } },
    status: () => { queries++; return statusResponse; },
  });
});

test("a genuinely new target final response gets its own single reconciliation opportunity", async () => {
  let resolveOld!: (value: any) => void;
  let queries = 0;
  const old = new Promise((done) => { resolveOld = done; });
  await backendCase(async ({ path, send }) => {
    const final = completionFact("old", 9, 0, 0, 100);
    final.properties.info = { ...final.properties.info, finish: "stop" } as any;
    await send(final);
    await eventually(async () => queries === 1);
    await send({ type: "message.updated", timestamp: 200, properties: { info: { id: "new", sessionID: "s", role: "assistant", time: { created: 200 } } } });
    const next = completionFact("new", 3, 0, 200, 300);
    next.properties.info = { ...next.properties.info, finish: "stop" } as any;
    await send(next);
    const activity = new ActivityLedger(join(dirname(path), "runs.jsonl"));
    await eventually(async () => (await activity.read()).some((e) => e.kind === "lifecycle" && e.state === "idle"));
    resolveOld({ data: { s: { type: "idle" } } });
    await new Promise((done) => setTimeout(done, 10));
    assert.equal(queries, 2);
    assert.equal((await activity.read()).filter((e) => e.kind === "lifecycle" && e.state === "idle").length, 1);
  }, 1000, { status: () => ++queries === 1 ? old : { data: { s: { type: "idle" } } } });
});

for (const sdk of ["v1", "v2"] as const) {
  for (const id of [undefined, "wrong-SID"] as const) {
    test(`${sdk} metadata with ${id ?? "missing ID"} is unknown, never scope or ancestry proof`, async () => {
      let calls = 0;
      const invalid = { data: { ...(id ? { id } : {}), agent: "historian", parentID: "hidden-parent", title: "Magic Context" } };
      const client = sdk === "v1" ? { get: (options: any) => {
        calls++; assert.equal(options.path.id, "s"); return invalid;
      } } : { get: (parameters: any, options: any) => {
        calls++; assert.equal(parameters.sessionID, "s"); assert.ok(options.signal instanceof AbortSignal); return invalid;
      } };
      await backendCase(async ({ path, send }) => {
        await send(completionFact("ordinary", 9, 0, 0, 100));
        await eventually(async () => calls === 1);
        await new Promise((done) => setTimeout(done, 10));
        await send({ type: "unrelated" });
        const ledger = await readTotals(path);
        assert.equal(ledger.sessionScopes?.s, undefined);
        assert.equal(ledger.sessionAgents, undefined);
        assert.equal(projectTotalsMeasurementScope(ledger).sessions.s.tokens.output, 9);
        assert.equal((await new ActivityLedger(join(dirname(path), "runs.jsonl")).read()).some((e) => e.kind === "parent"), false);
        assert.equal(calls, 1);
      }, 1000, client);
    });
  }
}

for (const failure of ["history", "totals"] as const) {
  test(`${failure} completion write failure retries exact usage once on idle`, async () => {
    await backendCase(async ({ path, send }) => {
      const blocked = failure === "history" ? path : join(dirname(path), "totals.json");
      await textGeneration(send, "write-failed", async () => {
        await rm(blocked, { force: true });
        await mkdir(blocked);
      });
      const written = failure === "totals" ? (await readRecords(path))[0] : undefined;
      await send({ type: "message.part.delta", timestamp: 1600, properties: { sessionID: "s", messageID: "write-failed", field: "text", delta: "late must not revive" } });
      await send({ type: "message.part.delta", timestamp: 1700, properties: { sessionID: "s", field: "text", delta: "late unowned" } });
      await rm(blocked, { recursive: true, force: true });
      if (failure === "history") await writeFile(path, "");
      await send({ type: "session.idle", timestamp: 5000, properties: { sessionID: "s" } });
      const [record] = await readRecords(path);
      assert.equal(record.quality, "exact");
      assert.equal(record.time.completed, 1500);
      assert.equal(record.cost, 10);
      assert.equal(record.tokens.output, 10);
      assert.equal(record.samples.length, 0);
      assert.equal(record.speed, undefined);
      if (written) assert.deepEqual(record, written);
      const before = await readTotals(path);
      assert.equal(before.sessions.s.responseCount, 1);
      assert.equal(before.sessions.s.cost, 10);
      assert.equal(before.sessions.s.tokens.output, 10);
      assert.equal(before.sessions.s.speed, undefined);
      await send({ type: "session.idle", timestamp: 6000, properties: { sessionID: "s" } });
      assert.deepEqual(await readTotals(path), before);
      assert.equal((await readRecords(path)).length, 1);
    });
  });
}

test("late positive session scope retracts recovered candidate from public projections", async () => {
  await backendCase(async ({ path, send }) => {
    await textGeneration(send, "hidden-failed", async () => { await rm(path, { force: true }); await mkdir(path); });
    await rm(path, { recursive: true, force: true });
    await writeFile(path, "");
    await send({ type: "session.updated", properties: { info: { id: "s", agent: "historian" } } });
    await send({ type: "session.idle", timestamp: 5000, properties: { sessionID: "s" } });
    const ledger = await readTotals(path);
    assert.deepEqual(filterHistoryRecords(await readRecords(path), ledger.sessionScopes), []);
    assert.equal(projectTotalsMeasurementScope(ledger).sessions.s, undefined);
  });
});

test("persistent history failure retains exact usage until healthy control retry", async () => {
  const messages: string[] = [];
  const oldWarn = console.warn;
  console.warn = (message) => { messages.push(String(message)); };
  try {
    await backendCase(async ({ path, send }) => {
      await textGeneration(send, "parked", async () => { await rm(path, { force: true }); await mkdir(path); });
      for (let i = 0; i < 7; i++) await send({ type: "session.idle", timestamp: 2000 + i, properties: { sessionID: "s" } });
      assert.ok(messages.some((message) => message.includes("degraded")), "failed retry is explicit, not silently committed");
      await rm(path, { recursive: true, force: true });
      await writeFile(path, "");
      assert.deepEqual(await readRecords(path), []); // no automatic polling/retry loop
      await send({ type: "session.idle", timestamp: 4000, properties: { sessionID: "another" } });
      await send(completionFact("parked", 10, 0, 0, 1500)); // explicit repair opportunity
      const [record] = await readRecords(path);
      assert.equal(record.quality, "exact");
      assert.equal(record.tokens.output, 10);
      assert.equal(record.speed, undefined);
      assert.equal((await readTotals(path)).sessions.s.responseCount, 1);
      assert.equal((await readTotals(path)).sessions.s.speed, undefined);
    });
  } finally { console.warn = oldWarn; }
});

test("unknown SDK status does not close user activity", async () => {
  for (const result of [{ data: {} }, { data: { s: { type: "busy" } } }, { error: "unavailable" }]) {
    await backendCase(async ({ path, send }) => {
      await send({ type: "session.status", timestamp: 0, properties: { sessionID: "s", status: "busy" } });
      const fact = completionFact("m", 9, 0, 0, 100);
      fact.properties.info = { ...fact.properties.info, finish: "stop" } as any;
      await send(fact);
      await new Promise((done) => setTimeout(done, 5));
      const facts = await new ActivityLedger(join(dirname(path), "runs.jsonl")).read();
      assert.deepEqual(facts.map((e: any) => e.state), ["busy"]);
    }, 1000, { status: () => result });
  }
});

test("rejected incomplete completion retires live ownership and late unowned deltas cannot resurrect it", async () => {
  await backendCase(async ({ path, send }) => {
    await send(completionFact("m", 4, 3, 0, 100));
    const before = await readTotals(path);
    await send({ type: "message.updated", timestamp: 200, properties: { info: { id: "m", sessionID: "s", role: "assistant", tokens: { input: 1, output: 40 }, time: { created: 0, completed: 200 } } } });
    await send({ type: "message.part.delta", timestamp: 220, properties: { sessionID: "s", messageID: "m", field: "text", delta: "late" } });
    await send({ type: "message.part.delta", timestamp: 230, properties: { sessionID: "s", field: "text", delta: "late-unowned" } });
    await send(completionFact("m", 4, 3, 0, 100));
    await send({ type: "session.idle", timestamp: 300, properties: { sessionID: "s" } });
    assert.deepEqual(await readTotals(path), before);
    assert.equal((await readRecords(path))[0].samples.length, 0);
    // A genuinely new assistant owns its own deltas, not an old SID fallback.
    await send({ type: "message.updated", timestamp: 400, properties: { info: { id: "new", sessionID: "s", role: "assistant", time: { created: 400 } } } });
    await send({ type: "message.part.delta", timestamp: 420, properties: { sessionID: "s", messageID: "new", field: "text", delta: "new" } });
    await send(completionFact("new", 2, 0, 400, 500));
    assert.equal((await readRecords(path)).find((r) => r.messageID === "new").samples.length, 0);
    assert.equal((await readRecords(path)).find((r) => r.messageID === "new").tokens.output, 2);
    assert.equal((await readRecords(path)).find((r) => r.messageID === "new").speed, undefined);
  });
});

test("a rejected completion against externally persisted exact usage retires a genuinely LIVE response", async () => {
  let queries = 0;
  await backendCase(async ({ path, send }) => {
    await send({ type: "message.updated", timestamp: 0, properties: { info: { id: "m", sessionID: "s", role: "assistant", time: { created: 0 } } } });
    await send({ type: "message.part.delta", timestamp: 50, properties: { sessionID: "s", messageID: "m", field: "text", delta: "live" } });
    // Another writer's authoritative snapshot arrives while this server still
    // owns LIVE m. Its incomplete completion must retire ownership, not usage.
    const authoritative = { version: 1, messageID: "m", sessionID: "s", quality: "exact" as const,
      tokens: { input: 1, output: 4, reasoning: 3, cacheRead: 0, cacheWrite: 0 }, cost: 0,
      time: { start: 0, completed: 100, duration: 100 }, samples: [] };
    await writeFile(path, JSON.stringify(authoritative) + "\n");
    await createTotalsStorage({ historyPath: path }).apply(authoritative);
    const before = await readTotals(path);
    await send({ type: "message.updated", timestamp: 200, properties: { info: { id: "m", sessionID: "s", role: "assistant", finish: "stop", tokens: { input: 1, output: 40 }, time: { created: 0, completed: 200 } } } });
    await eventually(async () => queries === 1); // no eligible LIVE state remains
    await send({ type: "message.part.delta", timestamp: 220, properties: { sessionID: "s", messageID: "m", field: "text", delta: "late" } });
    await send({ type: "message.part.delta", timestamp: 230, properties: { sessionID: "s", field: "text", delta: "late-unowned" } });
    await send({ type: "session.idle", timestamp: 300, properties: { sessionID: "s" } });
    assert.deepEqual(await readTotals(path), before);
    assert.deepEqual((await readRecords(path))[0], authoritative);
  }, 1000, { status: () => { queries++; return { data: { s: { type: "busy" } } }; } });
});

test("four thousand restored SIDs use lazy bounded admission without losing late or current-session metadata", async () => {
  await verifyRestoredHydration(4000, true);
});

test("metadata batch failure pauses lazy admission and healthy traffic resumes every restored session", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try { await verifyRestoredHydration(1000, false, "success", true); }
  finally { warning.mockRestore(); }
});

async function verifyRestoredHydration(count: number, classifyLast = false, mode: "unknown" | "success" = "unknown", fault = false): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-bootstrap-"));
  const historyPath = join(directory, "history.jsonl");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  let inFlight = 0;
  let peak = 0;
  const requested = new Map<string, number>();
  const order: string[] = [];
  const open = fixtureFS.open;
  const rename = fixtureFS.rename;
  const io = { historyReads: 0, totalsReads: 0, historyWrites: 0, totalsWrites: 0, totalsSerializations: 0 };
  const snapshot = () => ({ ...io });
  let failMetadata = false;
  const opened = spyOn(fixtureFS, "open").mockImplementation((path: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], mode?: Parameters<typeof open>[2]) => {
    if (String(path) === historyPath) io.historyReads++;
    if (String(path) === join(directory, "totals.json")) io.totalsReads++;
    return open(path, flags, mode);
  });
  const renamed = spyOn(fixtureFS, "rename").mockImplementation(async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
    if (failMetadata && String(to) === join(directory, "totals.json")) throw Object.assign(new Error("metadata publish EIO"), { code: "EIO" });
    await rename(from, to);
    if (String(to) === historyPath) io.historyWrites++;
    if (String(to) === join(directory, "totals.json")) io.totalsWrites++;
  });
  const stringify = JSON.stringify;
  const serialized = spyOn(JSON, "stringify").mockImplementation((value: any, replacer?: any, space?: any) => {
    if (value && Object.prototype.hasOwnProperty.call(value, "sessions") && Object.prototype.hasOwnProperty.call(value, "open")
      && Object.prototype.hasOwnProperty.call(value, "settled")) io.totalsSerializations++;
    return stringify(value, replacer, space);
  });
  const schedule = globalThis.setTimeout;
  // Pause only metadata deadlines. Completion must finish while all four RPCs
  // AND their 200ms timeout fallback remain blocked. This is a dependency
  // barrier, not a relaxed wall-clock performance threshold on loaded disks.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const deadlines = spyOn(globalThis, "setTimeout").mockImplementation((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay !== 200) return schedule(callback, delay, ...args);
    const handle = schedule(() => {}, 2_147_483_647);
    timers.add(handle); return handle;
  });
  let completion: Promise<void> | undefined;
  let backend: any;
  try {
    const old = Array.from({ length: count }, (_, index) => ({
      version: 1, messageID: `old-${index}`, sessionID: `old-session-${index}`,
      tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0, quality: "exact", time: { start: 0, completed: 100, duration: 100 }, samples: [],
    }));
    await writeFile(historyPath, old.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const hooks = await server({ directory, worktree: directory, client: { session: {
      get: async (request: { path: { id: string } }) => {
        calls++; inFlight++; peak = Math.max(peak, inFlight);
        const id = request.path.id;
        requested.set(id, (requested.get(id) ?? 0) + 1);
        order.push(id);
        await gate;
        inFlight--;
        if (classifyLast && id === `old-session-${count - 1}`) return {
          data: { id, metadata: { magic_context: "hidden-run", role: "historian" } },
        };
        if (mode === "success") return { data: { id, agent: "build" } };
        return { error: "metadata unavailable" }; // not negative user proof
      },
    } } } as unknown as PluginInput, { historyPath });
    backend = hooks;
    const metadata = () => backend.runtimeStats().metadata;
    await eventually(async () => calls === 4);
    assert.equal(peak, 4);
    assert.ok(metadata().bootstrapVisited <= 16, "bootstrap must not eagerly materialize the whole restored corpus");
    assert.ok(metadata().queued <= 4);
    completion = hooks.event!({ event: completionFact("new", 2, 0, 0, 200) as never });
    await completion;
    assert.equal(calls, 4, "completion cannot wait for metadata RPCs or their timeout fallback");
    assert.equal(inFlight, 4, "the metadata gate is still closed when completion is durable");
    assert.equal((await readTotals(historyPath)).sessions.s.tokens.output, 2);
    const beforeHydration = snapshot();
    failMetadata = fault;
    release();
    if (fault) {
      await eventually(async () => backend.runtimeStats().metadataProjection.failures > 0 && metadata().workers === 0 && metadata().queued === 0);
      assert.ok(metadata().bootstrapVisited < count, "unadmitted compact SID suffix must remain at the lazy cursor while publication is degraded");
      assert.ok(backend.runtimeStats().pendingSessionMetadata <= 256);
      failMetadata = false;
      await hooks.event!({ event: { type: "unrelated" } as never });
    }
    await eventually(async () => calls === count + 1 && inFlight === 0
      && metadata().settled === count + 1 && metadata().queued === 0 && metadata().workers === 0
      && backend.runtimeStats().pendingSessionMetadata === 0);
    for (let index = 0; index < count; index++) assert.equal(requested.get(`old-session-${index}`), 1,
      `restored SID ${index} must hydrate exactly once, including IDs beyond the cache/queue limit`);
    assert.equal(requested.get("s"), 1);
    assert.ok(order.indexOf("s") <= 8, "current completion query must overtake the restored corpus");
    assert.equal(metadata().bootstrapTotal, count);
    assert.equal(metadata().bootstrapVisited, count);
    assert.equal(metadata().bootstrapAdmitted, count);
    assert.equal(metadata().bootstrapSkipped, 0);
    assert.equal(metadata().admitted, count + 1);
    assert.equal(metadata().validResponses, mode === "unknown" ? (classifyLast ? 1 : 0) : count + 1);
    assert.equal(metadata().unknownResponses, mode === "unknown" ? count + 1 - (classifyLast ? 1 : 0) : 0,
      "unavailable SDK metadata remains explicitly unknown, never negative user proof");
    assert.equal(metadata().rejected, 0);
    assert.ok(metadata().peakQueued <= 5, "historical corpus size must not expand the eager query queue");
    const beforeHealthy = snapshot();
    await hooks.event!({ event: { type: "unrelated" } as never });
    assert.deepEqual(snapshot(), beforeHealthy, "confirmed empty retry state must perform zero ledger I/O");
    const scopes = (await readTotals(historyPath)).sessionScopes;
    if (classifyLast) {
      assert.deepEqual(Object.keys(scopes ?? {}), [`old-session-${count - 1}`]);
      assert.equal(scopes?.[`old-session-${count - 1}`].sourceScope, "magic-session",
        "the last restored SID must apply its actual classification, not only increment a visit counter");
    } else assert.equal(scopes, undefined);
    if (mode !== "unknown") {
      const batchLimit = Math.ceil(count / 128) + 2;
      const metadataIO = { loads: beforeHealthy.totalsReads - beforeHydration.totalsReads,
        serializations: beforeHealthy.totalsSerializations - beforeHydration.totalsSerializations,
        publishes: beforeHealthy.totalsWrites - beforeHydration.totalsWrites };
      assert.ok(metadataIO.publishes <= batchLimit, "metadata publishes must be bounded batches, not N SID writes");
      assert.ok(metadataIO.loads <= batchLimit + (fault ? 8 : 0), "successful metadata must not reload the whole totals ledger per SID");
      assert.ok(metadataIO.serializations <= batchLimit + (fault ? 8 : 0));
      assert.ok(backend.runtimeStats().metadataProjection.peakPending <= 128);
      assert.ok(backend.runtimeStats().metadataProjection.maxBatch <= 128);
      if (fault) assert.ok(backend.runtimeStats().metadataProjection.failures > 0);
      else assert.equal(backend.runtimeStats().metadataProjection.failures, 0);
    }
    assert.ok(peak <= 4);
  } finally {
    failMetadata = false;
    release?.();
    await completion?.catch(() => {});
    await backend?.dispose?.();
    await rm(directory, { recursive: true, force: true });
    for (const timer of timers) clearTimeout(timer);
    deadlines.mockRestore();
    opened.mockRestore(); renamed.mockRestore();
    serialized.mockRestore();
  }
}

test("authoritative corrections accept zero, smaller usage and shorter duration; known replay cannot revert", async () => {
  await backendCase(async ({ path, send, restart }) => {
    const original = completionFact("m", 10, 0, 0, 100);
    await send(original);
    await send(completionFact("m", 0, 0, 0, 200));
    assert.equal((await readRecords(path))[0].tokens.output, 0);
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 0);
    await send(completionFact("m", 8, 0, 0, 300));
    await send(completionFact("m", 2, 0, 250, 300));
    assert.equal((await readRecords(path))[0].time.duration, 50);
    await send(original);
    await (await restart())(original);
    const [record] = await readRecords(path);
    const totals = await readTotals(path);
    assert.equal(record.tokens.output, 2);
    assert.equal(record.speed, undefined);
    assert.equal(totals.sessions.s.tokens.output, 2);
    assert.equal(totals.sessions.s.speed, undefined);
    assert.equal(totals.sessions.s.responseCount, 1);
  });
});

for (const trimmed of [false, true]) {
  test(`${trimmed ? "settled" : "retained"} exact completion rejects partial live usage before and after restart, but accepts exact zero`, async () => {
    await backendCase(async ({ path, send, restart }) => {
      await textGeneration(send, "m");
      if (trimmed) await send(completionFact("new", 20, 0, 300, 400));
      const before = await readTotals(path);
      const historyBefore = await readRecords(path);
      const expectedCount = trimmed ? 2 : 1;
      assert.equal(before.sessions.s.tokens.output, trimmed ? 30 : 10);
      assert.equal(before.sessions.s.responseCount, expectedCount);
      assert.equal(before.sessions.s.speed, undefined);
      assert.equal((trimmed ? before.settled.m : before.open.m).quality, "exact");

      await send(assistantCompleted("m", { input: 1 }, 1600, 0, "s"));
      assert.deepEqual(await readRecords(path), historyBefore);
      assert.deepEqual(await readTotals(path), before);
      const restarted = await restart();
      await restarted(assistantCompleted("m", { input: 1 }, 1700, 0, "s"));
      const after = await readTotals(path);
      assert.deepEqual(await readRecords(path), historyBefore);
      assert.deepEqual(after, before);
      assert.deepEqual(after.sessions.s.tokens, before.sessions.s.tokens);
      assert.deepEqual(after.sessions.s.speed, before.sessions.s.speed);
      assert.equal(after.sessions.s.responseCount, expectedCount);

      // Explicit complete zero usage is an authoritative correction, not partial data.
      await restarted(completionFact("m", 0, 0, 0, 2000));
      const corrected = await readTotals(path);
      assert.equal(corrected.sessions.s.tokens.output, trimmed ? 20 : 0);
      assert.equal(corrected.sessions.s.tokens.reasoning, 0);
      assert.equal(corrected.sessions.s.responseCount, expectedCount);
      assert.equal(corrected.sessions.s.speed, undefined);
      const records = await readRecords(path);
      assert.equal(records.length, 1);
      assert.equal(records[0].messageID, "m");
      assert.equal(records[0].quality, "exact");
      assert.equal(records[0].tokens.output, 0);
    }, 1);
  });
}
test("explicit envelope revisions reject stale updates and permit a genuinely newer return to old facts", async () => {
  await backendCase(async ({ path, send }) => {
    await send({ ...completionFact("m", 10, 0, 0, 100), revision: 1 });
    await send({ ...completionFact("m", 0, 0, 0, 200), revision: 3 });
    await send({ ...completionFact("m", 5, 0, 0, 300), revision: 2 });
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 0);
    await send({ ...completionFact("m", 10, 0, 0, 100), revision: 4 });
    assert.equal((await readRecords(path))[0].tokens.output, 10);
    assert.equal((await readTotals(path)).sessions.s.tokens.output, 10);
    assert.equal((await readTotals(path)).sessions.s.responseCount, 1);
  });
});
test("server restart replay cannot backfill or double-add a legacy settled true marker", async () => {
  await backendCase(async ({ path, send, restart }) => {
    await textGeneration(send, "m");
    await send(completionFact("new", 0, 0, 300, 400));
    const ledger = await readTotals(path);
    ledger.settled.m = true;
    await writeFile(join(dirname(path), "totals.json"), JSON.stringify(ledger));
    const restarted = await restart();
    await restarted(completionFact("m", 100, 0, 0, 300));
    await restarted(completionFact("m", 100, 0, 0, 300));
    assert.deepEqual(await readTotals(path), ledger);
  }, 1);
});

function assistantCompleted(
  messageID: string,
  tokens: { input?: number; output?: number; reasoning?: number },
  timestamp: number,
  cost = 1,
  sessionID = "session",
) {
  return {
    type: "message.updated",
    timestamp,
    properties: {
      info: {
        id: messageID,
        sessionID,
        role: "assistant",
        cost,
        time: { created: Math.max(0, timestamp - 50), completed: timestamp },
        tokens,
      },
    },
  };
}

test("unknown multistep usage is not summed and missing final usage is provisional", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-steps-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    for (const output of [10, 20]) await hooks.event!({ event: { type: "session.next.step.ended", timestamp: output,
      properties: { sessionID: "s", assistantMessageID: "m", tokens: { input: 5, output, reasoning: 0 } } } as never });
    await hooks.event!({ event: { type: "message.updated", timestamp: 100, properties: { info: { id: "m", sessionID: "s", role: "assistant", time: { created: 0, completed: 100 } } } } as never });
    const [record] = await readRecords(historyPath);
    assert.equal(record.tokens.output, 20);
    assert.equal(record.quality, "provisional");
    assert.equal(record.speed, undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

async function readRunEvents(runsPath: string): Promise<any[]> {
  return new ActivityLedger(runsPath).read({ dedupe: false });
}

test("final usage supersedes fallback cache counts, preserves output zero, and deduplicates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, {
      historyPath,
    });
    assert.ok(hooks.event);

    const stepEnded = {
      type: "session.next.step.ended",
      timestamp: 100,
      properties: {
        sessionID: "session",
        assistantMessageID: "message",
        cost: 1,
        tokens: {
          input: 12,
          output: 8,
          reasoning: 3,
          cache: { read: 7, write: 11 },
        },
      },
    };
    const partialStepEnded = {
      type: "session.next.step.ended",
      timestamp: 110,
      properties: {
        sessionID: "session",
        assistantMessageID: "message",
        tokens: { cache: { read: 9 } },
      },
    };
    const completed = {
      type: "message.updated",
      timestamp: 200,
      properties: {
        info: {
          id: "message",
          sessionID: "session",
          role: "assistant",
          cost: 1,
          time: { created: 0, completed: 200 },
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
      },
    };

    await Promise.all([
      hooks.event({ event: stepEnded as never }),
      hooks.event({ event: partialStepEnded as never }),
      hooks.event({ event: completed as never }),
      hooks.event({ event: completed as never }),
    ]);

    const records = await readRecords(historyPath);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].tokens, {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.equal(records[0].quality, "exact");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("fallback then exact completion remains one exact record through duplicate events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    const fallback = {
      type: "session.next.step.ended",
      timestamp: 100,
      properties: {
        sessionID: "session",
        assistantMessageID: "fallback-first",
        tokens: { input: 50, output: 60, reasoning: 10, cache: { read: 70, write: 80 } },
      },
    };
    const exact = {
      type: "message.updated",
      timestamp: 200,
      properties: {
        info: {
          id: "fallback-first",
          sessionID: "session",
          role: "assistant",
          cost: 2,
          time: { created: 0, completed: 200 },
          tokens: { input: 5, output: 6, reasoning: 1, cache: { read: 7, write: 8 } },
        },
      },
    };
    await hooks.event({ event: fallback as never });
    await hooks.event({ event: exact as never });
    await hooks.event({ event: fallback as never });
    await hooks.event({ event: exact as never });
    await hooks.event({ event: { type: "session.idle", timestamp: 300, properties: { sessionID: "session" } } as never });
    const records = await readRecords(historyPath);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].tokens, {
      input: 5,
      output: 6,
      reasoning: 1,
      cacheRead: 7,
      cacheWrite: 8,
    });
    assert.equal(records[0].quality, "exact");
    assert.equal(records[0].cost, 2);
    const ledger = await readTotals(historyPath);
    assert.deepEqual(ledger.sessions.session.tokens, records[0].tokens);
    assert.equal(ledger.sessions.session.cost, 2);
    assert.equal(ledger.sessions.session.responseCount, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("session status lifecycle events persist and replay active duration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: { type: "session.status", timestamp: 100, properties: { sessionID: "session", status: "busy" } } as never });
    await hooks.event({ event: { type: "session.status", timestamp: 200, properties: { sessionID: "session", status: { type: "retry" } } } as never });
    await hooks.event({ event: { type: "session.status", timestamp: 300, properties: { sessionID: "session", status: "idle" } } as never });
    await hooks.event({ event: { type: "session.status", timestamp: 400, properties: { sessionID: "session", status: "busy" } } as never });
    await hooks.event({ event: { type: "session.status", timestamp: 500, properties: { sessionID: "session", status: "failed" } } as never });

    const events = await readRunEvents(runsPath);
    assert.deepEqual(events.map((event) => event.state), ["busy", "retry", "idle", "busy", "failed"]);
    assert.equal((await new ActivityLedger(runsPath).replay()).rootActiveMilliseconds.session, 300);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("parent facts are persisted and root replay unions child overlap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: {
      type: "session.status",
      timestamp: 0,
      properties: { sessionID: "root", status: "busy" },
    } as never });
    await hooks.event({ event: {
      type: "session.status",
      timestamp: 50,
      properties: { sessionID: "child", parentSessionID: "root", status: "busy" },
    } as never });
    await hooks.event({ event: {
      type: "session.status",
      timestamp: 150,
      properties: { sessionID: "child", status: "idle" },
    } as never });
    await hooks.event({ event: {
      type: "session.status",
      timestamp: 200,
      properties: { sessionID: "root", status: "idle" },
    } as never });

    const replay = await new ActivityLedger(runsPath).replay();
    const root = replay.roots.find((entry) => entry.rootSessionID === "root");
    assert.ok(root);
    assert.equal(root.activeMilliseconds, 200);
    assert.equal(replay.parentBySessionID.get("child"), "root");
    assert.equal((await readRunEvents(runsPath)).filter((event) => event.kind === "parent").length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("duplicate lifecycle delivery is stable while conflicting facts remain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    const busy = {
      type: "session.status",
      eventId: "source-event",
      timestamp: 100,
      properties: { sessionID: "session", status: "busy" },
    };
    await hooks.event({ event: busy as never });
    await hooks.event({ event: { ...busy } as never });
    await hooks.event({ event: {
      ...busy,
      timestamp: 200,
      properties: { sessionID: "session", status: "idle" },
    } as never });

    const events = await readRunEvents(runsPath);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.eventID, events[1]?.eventID);
    assert.equal(events[0]?.seq, 1);
    assert.equal(events[1]?.seq, 2);
    assert.deepEqual(events.map((event) => event.state), ["busy", "idle"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("same-control retries flush pending activity without re-enqueuing or consuming sequence numbers", async () => {
  let blocked = true;
  const append = ActivityLedger.prototype.append;
  const failure = spyOn(ActivityLedger.prototype, "append").mockImplementation(function (this: ActivityLedger, event: ActivityEventInput) {
    if (blocked) throw Object.assign(new Error("runs EIO"), { code: "EIO" });
    return append.call(this, event);
  });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await backendCase(async ({ path, send, stats }) => {
      const runs = join(dirname(path), "runs.jsonl");
      const busy = { type: "session.status", id: "start", timestamp: 10, executionID: "x",
        properties: { sessionID: "s", status: "busy", parentSessionID: "root" } };
      await send(busy);
      await send(busy);
      assert.deepEqual(await readRunEvents(runs), []);
      assert.equal(stats().compactActivityIdentities, 2, "accepted parent and busy are owned by the writer");
      blocked = false;
      await send(busy);
      assert.deepEqual((await readRunEvents(runs)).map((fact) => [fact.kind, fact.seq]), [["parent", 1], ["lifecycle", 2]]);
      await send(busy);

      const work = { type: "pulse.activity", id: "step", properties: { fact: crashedWork("start", 20, 1) } };
      blocked = true;
      await send(work);
      await send(work);
      assert.equal((await readRunEvents(runs)).length, 2);
      blocked = false;
      await send(work);
      assert.equal((await readRunEvents(runs)).length, 3);
      await send(work);
      await send({ ...busy, lastObservedAt: 30 });
      await send({ ...busy, lastObservedAt: 30 });
      assert.deepEqual((await readRunEvents(runs)).map((fact) => [fact.kind, fact.seq, fact.lastObservedAt]), [
        ["parent", 1, undefined], ["lifecycle", 2, undefined], ["work", 3, undefined],
        ["parent", 4, 30], ["lifecycle", 5, 30],
      ]);
      assert.equal(stats().compactActivityIdentities, 5);
    });
  } finally { failure.mockRestore(); warning.mockRestore(); }
});

test("a global gap releases accepted identities while a session gap preserves peer deduplication", async () => {
  await backendCase(async ({ path, send, stats }) => {
    const busy = (sessionID: string) => ({ type: "session.status", id: sessionID, timestamp: 10,
      properties: { sessionID, status: "busy" } });
    await send(busy("a"));
    await send(busy("b"));
    await send({ type: "pulse.observation.gap", sessionID: "a" });
    await send(busy("a"));
    await send(busy("b"));
    assert.equal(stats().compactActivityIdentities, 3);
    await send({ type: "pulse.observation.gap" });
    assert.equal(stats().compactActivityIdentities, 0);
    await send(busy("b"));
    assert.equal(stats().compactActivityIdentities, 1);
    const starts = (await readRunEvents(join(dirname(path), "runs.jsonl"))).filter((fact) => fact.state === "busy");
    assert.deepEqual(starts.map((fact) => [fact.sessionID, fact.seq]), [["a", 1], ["b", 2], ["a", 4], ["b", 1]]);
    assert.notEqual(starts[0].instanceID, starts[2].instanceID);
    assert.notEqual(starts[1].instanceID, starts[3].instanceID);
  });
});

test("initializing a new instance recovers old open activity at its last event", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    const first = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(first.event);
    await first.event({ event: {
      type: "session.status",
      timestamp: 1234,
      properties: { sessionID: "session", status: "busy" },
    } as never });
    await first.event({ event: {
      type: "session.status",
      timestamp: 1500,
      properties: { sessionID: "session", status: "retry" },
    } as never });

    await closeFixture(directory);
    await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    const afterRecovery = await readRunEvents(runsPath);
    assert.equal(afterRecovery.length, 3);
    assert.equal(afterRecovery[2]?.state, "stopped");
    assert.equal(afterRecovery[2]?.timestamp, 1500);
    assert.equal(afterRecovery[2]?.instanceEndedAt, 1500);
    assert.equal((await new ActivityLedger(runsPath).replay()).rootActiveMilliseconds.session, 266);

    await closeFixture(directory);
    await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.equal((await readRunEvents(runsPath)).length, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function recoverCrashedRuns(seed: ActivityEventInput[]) {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    // No graceful shutdown before recovery: the first server sees an interrupted ledger.
    await writeFile(runsPath, seed.map((fact) => JSON.stringify(fact)).join("\n") + "\n");
    const snapshots = [];
    for (let boot = 0; boot < 4; boot++) {
      await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
      await closeFixture(directory);
      snapshots.push(await readRunEvents(runsPath));
    }
    const [facts, ...restarts] = snapshots;
    assert.deepEqual(snapshots.map((events) => events.length), Array(4).fill(facts.length));
    for (const events of restarts) assert.deepEqual(events, facts);
    const replay = replayActivity(facts);
    assert.equal(replay.participants.some((participant) => participant.open), false);
    const stops = facts.slice(seed.length);
    for (const fact of stops) {
      assert.equal(fact.state, "stopped");
      assert.equal(fact.instanceEndedAt, fact.timestamp);
      assert.equal(fact.lastObservedAt, fact.timestamp);
      assert.match(fact.eventID, /^oc-tps:recovery:/);
      assert.doesNotMatch(fact.eventID, /oc-tps%3Arecovery/);
    }
    return { stops, replay };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("crash recovery closes a legacy run without an execution ID", async () => {
  const { stops, replay } = await recoverCrashedRuns([
    { version: 1, state: "busy", sessionID: "session", timestamp: 1234 },
    { version: 1, state: "retry", sessionID: "session", timestamp: 1500 },
  ]);
  assert.deepEqual(stops.map((event) => [event.executionID, event.timestamp]), [[undefined, 1500]]);
  assert.equal(replay.rootActiveMilliseconds.session, 266);
});

const crashedBusy = { version: 2, kind: "lifecycle", sessionID: "s", instanceID: "old", executionID: "x",
  state: "busy", timestamp: 10, eventID: "busy", seq: 1 } as const;
function crashedWork(phase: "start" | "end", timestamp: number, seq: number, overrides: Partial<WorkActivityEventInput> = {}): WorkActivityEventInput {
  return { version: 2, kind: "work", sessionID: "s", instanceID: "old", executionID: "x", phase, timestamp, seq,
    source: "step", workID: "w", measurementScope: { version: 1, sourceScope: "user", reasons: [] }, ...overrides };
}

test("crash recovery closes a V2 execution once at its last observed work", async () => {
  const { stops, replay } = await recoverCrashedRuns([
    crashedBusy,
    crashedWork("start", 20, 2),
    crashedWork("end", 110, 3),
  ]);
  assert.deepEqual(stops.map((event) => [event.executionID, event.timestamp, event.seq]), [["x", 110, 4]]);
  assert.equal(replay.rootActiveMilliseconds.s, 100);
});

test("crash recovery does not restore a retracted parent from the busy event", async () => {
  const { stops, replay } = await recoverCrashedRuns([
    { ...crashedBusy, parentSessionID: "A" },
    { kind: "parent", sessionID: "s", instanceID: "old", parentSessionID: null, timestamp: 50, seq: 2 },
    crashedWork("end", 110, 3),
  ]);
  assert.equal(replay.parentBySessionID.get("s"), undefined);
  assert.deepEqual(stops.map((event) => [event.timestamp, event.parentSessionID]), [[110, undefined]]);
  assert.equal(replay.rootActiveMilliseconds.s, 100);
});

test("crash recovery isolates executions and epochs despite an old unscoped recovery", async () => {
  const { stops, replay } = await recoverCrashedRuns([
    crashedBusy,
    { ...crashedBusy, executionID: "y", seq: 2 },
    { ...crashedBusy, executionID: "done", seq: 3, state: "completed", timestamp: 500 },
    { ...crashedBusy, executionID: undefined, seq: 4, state: "stopped", eventID: "oc-tps:recovery:old:s:busy:10",
      instanceEndedAt: 10, lastObservedAt: 10 },
    { ...crashedBusy, instanceID: "next", timestamp: 1000 },
    crashedWork("start", 1020, 2, { instanceID: "next" }),
    crashedWork("end", 2000, 5, { sessionID: "other" }),
  ]);
  assert.deepEqual(stops.map((event) => [event.instanceID, event.executionID, event.timestamp]).sort(),
    [["next", "x", 1020], ["old", "x", 10], ["old", "y", 10]]);
  assert.equal(new Set(stops.map((event) => event.eventID)).size, 3);
  assert.equal(replay.rootActiveMilliseconds.s, 20);
});

test("crash recovery honors explicit cutoffs and maintenance filtering", async () => {
  const { stops, replay } = await recoverCrashedRuns([
    { ...crashedBusy, instanceEndedAt: 90, lastObservedAt: 60 },
    crashedWork("end", 110, 2),
    { ...crashedBusy, executionID: "y", timestamp: 120, instanceEndedAt: 150, lastObservedAt: 180, seq: 3 },
    { ...crashedBusy, sessionID: "excluded", scope: { version: 1, sourceScope: "magic-session", reasons: [] } },
    { ...crashedBusy, sessionID: "mixed" },
    crashedWork("start", 20, 2, { sessionID: "mixed", measurementScope: { version: 1, sourceScope: "magic-message", reasons: [] } }),
    crashedWork("end", 110, 3, { sessionID: "mixed", measurementScope: { version: 1, sourceScope: "magic-message", reasons: [] } }),
  ]);
  assert.deepEqual(stops.map((event) => [event.sessionID, event.executionID, event.timestamp]).sort(),
    [["mixed", "x", 110], ["s", "x", 60], ["s", "y", 150]]);
  assert.equal(replay.rootActiveMilliseconds.s, 80);
  assert.equal(replay.rootActiveMilliseconds.mixed, 10);
});

test("crash recovery orders by first eligible fact but assigns seq after all raw facts", async () => {
  const scope: ActivityEventInput["scope"] = { version: 1, sourceScope: "magic-message", reasons: [] };
  const { stops } = await recoverCrashedRuns([
    crashedBusy,
    crashedWork("end", 90, 4),
    { ...crashedBusy, executionID: "y", timestamp: 30, seq: 3 },
    crashedWork("start", 5, 2, { executionID: "y" }),
    { ...crashedBusy, sessionID: "child", parentSessionID: "hidden", seq: 5 },
    { ...crashedBusy, sessionID: "hidden", timestamp: 50, seq: 6, scope: { version: 1, sourceScope: "magic-session", reasons: [] } },
    { ...crashedBusy, state: "completed", timestamp: 110, seq: 7, scope },
    crashedWork("end", 120, 99, { scope }),
  ]);
  assert.deepEqual(stops.map(({ executionID, timestamp, seq }) => [executionID, timestamp, seq]),
    [["y", 30, 100], ["x", 90, 101]]);
});

test("crash recovery preserves tied work ordering and scope proofs with unique or replayed IDs", async () => {
  for (const replayed of [false, true]) {
    const first = crashedWork("start", 5, 1, { eventID: "work-x", sourceSequence: 8 });
    const { stops } = await recoverCrashedRuns([
      { ...crashedBusy, seq: 3 },
      { ...crashedBusy, seq: 4, executionID: "y", eventID: "busy-y" },
      first,
      crashedWork("start", 5, 2, { executionID: "y", eventID: replayed ? "work-x" : "work-y", sourceSequence: 7 }),
      ...(replayed ? [first] : []),
      crashedWork("end", 20, 5, { eventID: "end-x" }),
      crashedWork("end", 30, 6, { executionID: "y", eventID: "end-y" }),
      { ...crashedBusy, sessionID: "hidden", eventID: "hidden-busy", seq: 7 },
      crashedWork("end", 40, 8, { sessionID: "hidden", eventID: "hidden-work", scope: { version: 1, sourceScope: "magic-session", reasons: [] } }),
      crashedWork("end", 50, 99, { eventID: "excluded", scope: { version: 1, sourceScope: "magic-message", reasons: [] } }),
    ]);
    assert.deepEqual(stops.map(({ executionID, timestamp, seq }) => [executionID, timestamp, seq]), [["y", 30, 100], ["x", 20, 101]]);
  }
});

test("crash recovery checks cutoffs and sequence before discarding apparently closed tails", async () => {
  const { stops } = await recoverCrashedRuns([
    { ...crashedBusy, lastObservedAt: 40 },
    { ...crashedBusy, state: "completed", timestamp: 50, seq: 2 },
    { ...crashedBusy, executionID: "y", state: "idle", timestamp: 100, seq: 3 },
    { ...crashedBusy, executionID: "y", timestamp: 60, seq: 4 },
    { ...crashedBusy, executionID: "done", timestamp: 70, seq: 5 },
    { ...crashedBusy, executionID: "done", state: "completed", timestamp: 80, seq: 6 },
    crashedWork("end", 150, 7, { executionID: "done" }),
    { ...crashedBusy, executionID: "z", timestamp: 110, seq: 8 },
    { ...crashedBusy, executionID: "z", state: "stopped", timestamp: 140, instanceEndedAt: 130, seq: 9 },
  ]);
  assert.deepEqual(stops.map(({ executionID, timestamp }) => [executionID, timestamp]), [["x", 40], ["y", 100], ["z", 130]]);
});

test("crash recovery keeps an earlier cutoff even when a named terminal is replayed last", async () => {
  const terminal = { ...crashedBusy, state: "completed", timestamp: 100, seq: 3 } as const;
  const { stops } = await recoverCrashedRuns([
    terminal, crashedBusy, { ...crashedBusy, state: "retry", timestamp: 20, seq: 2, instanceEndedAt: 40 }, terminal,
  ]);
  assert.deepEqual(stops.map(({ timestamp, seq }) => [timestamp, seq]), [[40, 4]]);
});

test("canonical v2 retry and step failure lifecycle events are recorded", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: {
      type: "session.next.step.ended",
      timestamp: 100,
      properties: { sessionID: "session", messageID: "message", stepID: "fallback", tokens: { output: 0 } },
    } as never });
    await hooks.event({ event: {
      type: "session.next.retried",
      timestamp: 200,
      properties: { sessionID: "session" },
    } as never });
    await hooks.event({ event: {
      type: "session.next.step.failed",
      timestamp: 300,
      properties: { sessionID: "session" },
    } as never });

    const events = await readRunEvents(runsPath);
    assert.deepEqual(events.map((event) => event.state), ["retry", "failed"]);
    assert.equal((await new ActivityLedger(runsPath).replay()).rootActiveMilliseconds.session, 100);
    assert.equal((await readRecords(historyPath))[0]?.quality, "provisional");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("never-resolving parent lookup times out without blocking later events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    let lookupCalls = 0;
    const never = new Promise<never>(() => undefined);
    const hooks = await server({
      directory,
      worktree: directory,
      client: { session: { get: () => {
        lookupCalls += 1;
        return never;
      } } },
    } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    const completed = hooks.event({ event: {
      type: "message.updated",
      timestamp: 200,
      properties: {
        info: {
          id: "message",
          sessionID: "child",
          role: "assistant",
          time: { created: 100, completed: 200 },
          tokens: { input: 1, output: 2, reasoning: 0 },
        },
      },
    } as never });
    const completedWithinBound = await Promise.race([
      completed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(completedWithinBound, true);

    const later = hooks.event({ event: {
      type: "session.status",
      timestamp: 300,
      properties: { sessionID: "later", status: "busy" },
    } as never });
    const laterWithinBound = await Promise.race([
      later.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(laterWithinBound, true);
    assert.equal((await readRecords(historyPath)).length, 1);
    assert.deepEqual((await readRunEvents(runsPath)).map((event) => event.state), ["busy"]);
    assert.equal(lookupCalls, 2); // child and unrelated later SID resolve independently
    assert.equal(warnings.some((args) => String(args[0]).includes("parent lookup")), false);

    await hooks.event({ event: {
      type: "message.updated",
      timestamp: 400,
      properties: {
        info: {
          id: "message-2",
          sessionID: "child",
          role: "assistant",
          time: { created: 300, completed: 400 },
          tokens: { input: 1, output: 2, reasoning: 0 },
        },
      },
    } as never });
    assert.equal(lookupCalls, 2); // same child remains deduplicated while outstanding
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = originalWarn;
    await rm(directory, { recursive: true, force: true });
  }
});

test("runsPath may be explicit and otherwise follows historyPath", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "nested", "history.jsonl");
  const explicitRunsPath = join(directory, "custom", "activity.jsonl");
  try {
    const explicit = await server({ directory, worktree: directory } as unknown as PluginInput, {
      historyPath,
      runsPath: explicitRunsPath,
    });
    assert.ok(explicit.event);
    await explicit.event({ event: { type: "session.idle", timestamp: 1, properties: { sessionID: "explicit" } } as never });
    assert.equal((await readRunEvents(explicitRunsPath)).length, 1);

    const defaultHistoryPath = join(directory, "default", "history.jsonl");
    const defaults = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath: defaultHistoryPath });
    assert.ok(defaults.event);
    await defaults.event({ event: { type: "session.idle", timestamp: 2, properties: { sessionID: "default" } } as never });
    assert.equal((await readRunEvents(join(directory, "default", "runs.jsonl"))).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("completed response parent lookup is supplemental and persisted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const runsPath = join(directory, "runs.jsonl");
  try {
    let lookupCalls = 0;
    const sessionClient = {
      get: async (request: unknown) => {
        lookupCalls += 1;
        const options = request as any;
        assert.ok(options.signal instanceof AbortSignal, JSON.stringify(options));
        if (options.path.id === "root") return { data: { id: "root", agent: "editor" } };
        assert.deepEqual(options.path, { id: "child" });
        return { data: { id: "child", parentID: "root" } };
      },
    };
    const hooks = await server({
      directory,
      worktree: directory,
      client: { session: sessionClient },
    } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: {
      type: "message.updated",
      timestamp: 200,
      properties: {
        info: {
          id: "message",
          sessionID: "child",
          parentID: "message-parent-only",
          role: "assistant",
          time: { created: 100, completed: 200 },
          tokens: { input: 1, output: 2, reasoning: 0 },
        },
      },
    } as never });

    await eventually(async () => (await readTotals(historyPath)).sessionScopes?.child?.parentSessionID === "root");
    const parentEvents = (await readRunEvents(runsPath)).filter((event) => event.kind === "parent");
    assert.equal(parentEvents.length, 1);
    assert.equal(parentEvents[0]?.parentSessionID, "root");
    assert.equal((await readRecords(historyPath))[0]?.parentSessionID, undefined); // old completion is immutable
    assert.equal(lookupCalls, 2); // parent metadata is resolved too

    await hooks.event({ event: {
      type: "message.updated",
      timestamp: 400,
      properties: {
        info: {
          id: "message-2",
          sessionID: "child",
          role: "assistant",
          time: { created: 300, completed: 400 },
          tokens: { input: 1, output: 2, reasoning: 0 },
        },
      },
    } as never });
    assert.equal(lookupCalls, 2);
    assert.equal((await readRecords(historyPath)).find((record) => record.messageID === "message-2")?.parentSessionID, "root");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a second completion accumulates and a repeated message.updated does not double count", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    const second = assistantCompleted("second", { input: 3, output: 1 }, 300, 2);
    await hooks.event({ event: assistantCompleted("first", { input: 4, output: 5 }, 200, 3) as never });
    await hooks.event({ event: second as never });

    const accumulated = await readTotals(historyPath);
    assert.equal(accumulated.sessions.session.responseCount, 2);
    assert.equal(accumulated.sessions.session.cost, 5);
    assert.deepEqual(accumulated.sessions.session.tokens, {
      input: 7,
      output: 6,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });

    await hooks.event({ event: second as never });
    const repeated = await readTotals(historyPath);
    assert.equal(repeated.sessions.session.responseCount, 2);
    assert.deepEqual(repeated.sessions.session.tokens, accumulated.sessions.session.tokens);
    assert.equal(repeated.sessions.session.cost, accumulated.sessions.session.cost);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("history window eviction keeps settled usage in the cumulative ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, {
      historyPath,
      maxRecords: 2,
    });
    assert.ok(hooks.event);
    await hooks.event({ event: assistantCompleted("m1", { input: 10 }, 100, 1) as never });
    await hooks.event({ event: assistantCompleted("m2", { input: 20 }, 200, 1) as never });
    await hooks.event({ event: assistantCompleted("m3", { input: 40 }, 300, 1) as never });

    const records = await readRecords(historyPath);
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((record) => record.messageID), ["m2", "m3"]);
    const totals = await readTotals(historyPath);
    assert.equal(totals.sessions.session.responseCount, 3);
    assert.equal(totals.sessions.session.tokens.input, 70);
    assert.equal(totals.sessions.session.cost, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("opening another server on the same directory does not change totals", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: assistantCompleted("message", { input: 4, output: 5 }, 200, 3) as never });
    const before = await readTotals(historyPath);

    await assert.rejects(server({ directory, worktree: directory } as unknown as PluginInput, { historyPath }), /ownership/);
    await closeFixture(directory);
    await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    const after = await readTotals(historyPath);
    assert.deepEqual(after.sessions, before.sessions);
    assert.deepEqual(after.open, before.open);
    assert.deepEqual(after.settled, before.settled);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an idle provisional replaced by a smaller exact is not added twice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: {
      type: "session.next.step.ended",
      timestamp: 100,
      properties: { sessionID: "session", messageID: "idle-fallback", stepID: "fallback", tokens: { output: 0 } },
    } as never });
    await hooks.event({ event: {
      type: "session.idle",
      timestamp: 200,
      properties: { sessionID: "session" },
    } as never });

    const provisionalHistory = await readRecords(historyPath);
    assert.equal(provisionalHistory[0]?.quality, "provisional");
    assert.equal(provisionalHistory[0]?.speed, undefined);
    const provisional = await readTotals(historyPath);
    assert.equal(provisional.sessions.session.responseCount, 1);
    assert.equal(provisional.sessions.session.tokens.output, 0);
    assert.equal(provisional.sessions.session.speed, undefined);

    await hooks.event({ event: {
      type: "message.updated",
      timestamp: 300,
      properties: {
        info: {
          id: "idle-fallback",
          sessionID: "session",
          role: "assistant",
          cost: 1,
          time: { created: 100, completed: 300 },
          tokens: { input: 2, output: 3, reasoning: 1, cache: { read: 0, write: 0 } },
        },
      },
    } as never });

    const totals = await readTotals(historyPath);
    assert.equal(totals.sessions.session.responseCount, 1);
    assert.equal(totals.sessions.session.cost, 1);
    assert.deepEqual(totals.sessions.session.tokens, {
      input: 2,
      output: 3,
      reasoning: 1,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const history = await readRecords(historyPath);
    assert.equal(history.length, 1);
    assert.equal(history[0]?.quality, "exact");
    assert.deepEqual(history[0]?.tokens, totals.sessions.session.tokens);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a corrupt totals file is quarantined and rebuilt from the history window", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await hooks.event({ event: assistantCompleted("message", { input: 4, output: 5 }, 200, 3) as never });
    await closeFixture(directory);
    await writeFile(join(directory, "totals.json"), "{not-json", "utf8");

    await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });

    const quarantined = (await readdir(directory)).filter((name) => name.includes(".corrupt-"));
    assert.equal(quarantined.length, 1);
    assert.match(quarantined[0] ?? "", /^totals\.json\.corrupt-\d+/);
    assert.equal(await readFile(join(directory, quarantined[0] ?? ""), "utf8"), "{not-json");
    const totals = await readTotals(historyPath);
    assert.equal(totals.sessions.session.tokens.input, 4);
    assert.equal(totals.sessions.session.tokens.output, 5);
    assert.equal(totals.sessions.session.responseCount, 1);
    assert.equal(totals.sessions.session.cost, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an idle totals write failure keeps the active state for a later retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "oc-tps-server-"));
  const historyPath = join(directory, "history.jsonl");
  const totalsPath = join(directory, "totals.json");
  try {
    const hooks = await server({ directory, worktree: directory } as unknown as PluginInput, { historyPath });
    assert.ok(hooks.event);
    await rm(totalsPath);
    await mkdir(totalsPath);

    await hooks.event({ event: {
      type: "session.next.step.ended",
      timestamp: 100,
      properties: { sessionID: "session", messageID: "idle-retry", stepID: "fallback", tokens: { output: 0 } },
    } as never });
    await hooks.event({ event: {
      type: "session.idle",
      timestamp: 200,
      properties: { sessionID: "session" },
    } as never });

    const provisional = await readRecords(historyPath);
    assert.equal(provisional.length, 1);
    assert.equal(provisional[0]?.quality, "provisional");

    await rm(totalsPath, { recursive: true, force: true });
    await hooks.event({ event: {
      type: "session.idle",
      timestamp: 300,
      properties: { sessionID: "session" },
    } as never });

    const totals = await readTotals(historyPath);
    assert.equal(totals.sessions.session.responseCount, 1);
    assert.equal(totals.sessions.session.tokens.output, 0);
    assert.equal(totals.sessions.session.speed, undefined);
    assert.equal((await readRecords(historyPath)).length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("clipped history keeps both fixer and oracle on the same session", async () => {
  await backendCase(async ({ path, send }) => {
    const fixer = completionFact("old", 4, 0, 0, 100);
    fixer.properties.info = { ...fixer.properties.info, agent: "fixer" };
    const oracle = completionFact("new", 6, 0, 200, 300);
    oracle.properties.info = { ...oracle.properties.info, agent: "oracle" };
    await send(fixer);
    await send(oracle);
    const history = await readRecords(path);
    assert.equal(history.length, 1);
    assert.equal(history[0].messageID, "new");
    assert.equal(history[0].agent, "oracle");
    const ledger = await readTotals(path);
    assert.deepEqual(ledger.sessionAgents.s, ["fixer", "oracle"]);
    assert.equal(ledger.sessions.s.tokens.output, 10);
    assert.equal(ledger.sessions.s.cost, 10);
    assert.equal(ledger.sessions.s.responseCount, 2);
    assert.equal(ledger.settled.old.tokens.output, 4);
  }, 1);
});

async function checkParentWitnesses(runsPath: string, expected: string | null) {
  const facts = await new ActivityLedger(runsPath).read({ dedupe: false });
  const store = createRuntimeStore(1, 0);
  try {
    tuiReadModel(store).canonicalParents(facts, true, runsPath);
    assert.equal(store.sessionParents.get("s"), expected);
    assert.equal(replayActivity(facts).parentBySessionID.get("s"), expected ?? undefined);
    return facts.map((fact) => fact.parentSessionID);
  } finally { store.disposeSignals(); }
}

test("startup parent refreshes skip only the canonical edge, not explicit changes or unbinds", async () => {
  let parentID: string | null | undefined;
  await backendCase(async ({ path, send, restart, stats }) => {
    await send(completionFact("seed", 1, 0, 1, 2));
    const runsPath = join(dirname(path), "runs.jsonl");
    const refresh = async (next: string | null) => {
      parentID = next;
      await restart();
      await eventually(async () => stats().metadata.validResponses > 0 && !stats().pendingMetadata);
      return checkParentWitnesses(runsPath, next);
    };
    assert.deepEqual(await refresh("A"), ["A"]);
    assert.deepEqual(await refresh("A"), ["A"]);
    await send({ type: "session.updated", eventID: "explicit", sourceSequence: 7,
      properties: { info: { id: "s", parentID: "A" } } });
    const explicit = (await readRunEvents(runsPath)).at(-1);
    assert.deepEqual([explicit.sourceEventID, explicit.sourceSequence, explicit.seq], ["explicit", 7, 1]);
    assert.deepEqual(await refresh("B"), ["A", "A", "B"]);
    // Late A changes the TUI's witness but not replay. Repair once.
    await send({ type: "session.updated", timestamp: 10, properties: { info: { id: "s", parentID: "A" } } });
    const repaired = ["A", "A", "B", "A", "B"];
    assert.deepEqual(await refresh("B"), repaired);
    assert.deepEqual(await refresh("B"), repaired);
    assert.deepEqual(await refresh(null), [...repaired, undefined]);
    // Even if totals already know the root, a late receipt can rebind the TUI.
    await closeFixture(dirname(path));
    await new ActivityLedger(runsPath).append({ kind: "parent", sessionID: "s", parentSessionID: "A", timestamp: 11 });
    const rooted = [...repaired, undefined, "A", undefined];
    assert.deepEqual(await refresh(null), rooted);
    assert.deepEqual(await refresh(null), rooted);
    assert.deepEqual(await refresh("A"), [...rooted, "A"]);
  }, 1000, { get: ({ path: { id } }: any) => ({ data: { id, parentID: id === "s" ? parentID : undefined } }) });
});

test("startup parent evidence ignores duplicate receipts and preserves durable order across collectors", async () => {
  await backendCase(async ({ path, send, restart, stats }) => {
    await send(completionFact("seed", 1, 0, 1, 2));
    await closeFixture(dirname(path));
    const runsPath = join(dirname(path), "runs.jsonl");
    const a = { kind: "parent", sessionID: "s", parentSessionID: "A", timestamp: 10, eventID: "shared", instanceID: "old" };
    const seed = [a, { ...a, parentSessionID: "B", timestamp: 50, sourceSequence: 20 },
      { ...a, parentSessionID: "B", timestamp: 60 },
      { ...a, parentSessionID: "C", timestamp: 15, sourceSequence: 19, instanceID: "next" }, a];
    await writeFile(runsPath, seed.map((fact) => JSON.stringify(fact)).join("\n") + "\n");
    await restart();
    await eventually(async () => stats().metadata.validResponses > 0 && !stats().pendingMetadata);
    assert.deepEqual(await checkParentWitnesses(runsPath, "B"), ["A", "B", "B", "C", "A"]);
  }, 1000, { get: ({ path: { id } }: any) => ({ data: { id, parentID: id === "s" ? "B" : undefined } }) });
});

test("startup repairs a failed parent append even if totals already reflect the lookup", async () => {
  let parentID: string | null = "A";
  let blocked = false;
  const append = ActivityLedger.prototype.append;
  const failure = spyOn(ActivityLedger.prototype, "append").mockImplementation(function (this: ActivityLedger, event: ActivityEventInput) {
    if (blocked && event.kind === "parent") throw new Error("runs EIO");
    return append.call(this, event);
  });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await backendCase(async ({ path, send, restart, stats }) => {
      const runsPath = join(dirname(path), "runs.jsonl");
      // The last lookup schedules a separate totals flush after its worker retires.
      const settled = () => eventually(async () => stats().metadata.validResponses > 0 && !stats().pendingMetadata && !stats().pendingSessionMetadata);
      await send(completionFact("seed", 1, 0, 1, 2));
      await settled();
      for (const next of ["B", null]) {
        const before = await readRunEvents(runsPath);
        parentID = next;
        blocked = true;
        await restart();
        await settled();
        assert.deepEqual(await readRunEvents(runsPath), before);
        assert.equal((await readTotals(path)).sessionScopes?.s?.parentSessionID ?? null, next);
        // Keep the failed writer blocked through shutdown, then let the
        // next writer see the mismatch between totals and the runs ledger.
        await closeFixture(dirname(path));
        blocked = false;
        await restart();
        await settled();
        const repaired = await readRunEvents(runsPath);
        assert.equal(repaired.length, before.length + 1);
        assert.equal(repaired.at(-1).parentSessionID ?? null, next);
      }
    }, 1000, { get: ({ path: { id } }: any) => ({ data: { id, parentID: id === "s" ? parentID : undefined } }) });
  } finally { failure.mockRestore(); warning.mockRestore(); }
});

test("startup session lookup backfills a stored name without recounting usage", async () => {
  let lookups = 0;
  await backendCase(async ({ path, restart }) => {
    await writeFile(join(dirname(path), "totals.json"), JSON.stringify({
      version: 1, generationBasisVersion: 3,
      sessions: { s: { tokens: { input: 1, output: 4, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 2, responseCount: 1 } },
      open: {}, settled: {}, sessionAgents: { s: ["fixer"] },
    }));
    const restarted = await restart();
    await eventually(async () => lookups === 1 && (await readTotals(path)).sessionAgents?.s?.includes("oracle"));
    await restarted({ type: "unrelated", timestamp: 1 });
    const ledger = await readTotals(path);
    assert.deepEqual(ledger.sessionAgents.s, ["fixer", "oracle"]);
    assert.equal(ledger.sessions.s.tokens.output, 4);
    assert.equal(ledger.sessions.s.cost, 2);
    assert.equal(ledger.sessions.s.responseCount, 1);
    assert.equal(lookups, 1);
  }, 1000, { get: (options: any) => {
    lookups++;
    const id = options?.path?.id ?? options?.sessionID;
    return { data: { id, agent: id === "s" ? " oracle " : "historian" } };
  } });
});

test("merged pending state keeps its agent when completion info omits the field", async () => {
  await backendCase(async ({ path, send }) => {
    await send({ type: "message.updated", timestamp: 0, properties: { info: { id: "m", sessionID: "s", role: "assistant", time: { created: 0 } } } });
    await send({ type: "session.next.step.ended", timestamp: 20, properties: {
      sessionID: "s", info: { agent: "fixer", tokens: { input: 1, output: 2, reasoning: 0 } }, tokens: { input: 1, output: 2, reasoning: 0 },
    } });
    await send({ type: "session.next.step.ended", timestamp: 30, properties: {
      sessionID: "s", messageID: "m", info: { tokens: { input: 1, output: 2, reasoning: 0 } }, tokens: { input: 1, output: 2, reasoning: 0 },
    } });
    await send(completionFact("m", 4, 0, 0, 100));
    const [record] = await readRecords(path);
    assert.equal(record.agent, "fixer");
    assert.equal(record.tokens.output, 4);
    assert.equal(record.samples.length, 0);
    const ledger = await readTotals(path);
    assert.deepEqual(ledger.sessionAgents.s, ["fixer"]);
    assert.equal(ledger.sessions.s.responseCount, 1);
    assert.equal(ledger.sessions.s.cost, 4);
  });
});

test("session.updated names only the matching session entity", async () => {
  await backendCase(async ({ path, send }) => {
    await send({ type: "session.updated", properties: { info: { id: "m", sessionID: "s", role: "assistant", agent: "fixer", title: "fixer", mode: "oracle" } } });
    await send({ type: "session.updated", timestamp: 1, properties: { id: "s", title: "fixer", mode: "oracle" } });
    assert.equal((await readTotals(path)).sessionAgents, undefined);
    await send({ type: "session.updated", timestamp: 2, properties: { info: { id: "s", agent: " custom-worker ", title: "fixer", mode: "oracle" } } });
    const ledger = await readTotals(path);
    assert.deepEqual(ledger.sessionAgents.s, ["custom-worker"]);
    assert.equal(ledger.sessions.s, undefined);
  });
});

test("delta and part updates add no agent lookup or totals write", async () => {
  let lookups = 0;
  await backendCase(async ({ path, send }) => {
    const fact = completionFact("m", 4, 0, 0, 100);
    fact.properties.info = { ...fact.properties.info, agent: "fixer" };
    await send(fact);
    await eventually(async () => lookups === 1);
    await send({ type: "unrelated", timestamp: 120 });
    const totalsPath = join(dirname(path), "totals.json");
    const historyBefore = await readFile(path, "utf8");
    const totalsBefore = await readFile(totalsPath, "utf8");
    const seen = lookups;
    await send({ type: "message.part.delta", timestamp: 150, properties: {
      sessionID: "s", messageID: "m", partID: "p", field: "text", delta: "x",
      agent: "delta-must-not-be-read", info: { id: "m", agent: "delta-must-not-be-read" },
    } });
    await send({ type: "message.part.updated", timestamp: 180, properties: {
      agent: "part-must-not-be-read",
      part: { id: "p", messageID: "m", sessionID: "s", type: "text", text: "x", agent: "part-must-not-be-read" },
    } });
    assert.equal(lookups, seen);
    assert.equal(await readFile(path, "utf8"), historyBefore);
    assert.equal(await readFile(totalsPath, "utf8"), totalsBefore);
    assert.equal((await readRecords(path))[0].agent, "fixer");
    assert.equal((await readRecords(path))[0].samples.length, 0);
    assert.equal((await readRecords(path))[0].speed, undefined);
  }, 1000, { get: () => { lookups++; return { data: { id: "s", agent: "fixer" } }; } });
});
