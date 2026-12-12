import assert from "node:assert/strict";
import test from "node:test";
import { createQuotaService, registerQuotaService } from "../src/quota-service.js";
import { QUOTA_TTL } from "../src/quota-rpc.js";
import type { QuotaAccount, QuotaSource } from "../src/quota-types.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const accounts = (label: string) => [{ label, rows: [{ label: "Left", value: "10%" }] }];

test("lazy, coalesced reads publish fast providers while slower work is still bounded", async () => {
  let discoveries = 0, live = 0, peak = 0, time = 10;
  const gates = new Map<string, () => void>();
  const service = createQuotaService(async () => {
    discoveries++;
    return ["A", "B", "C", "D", "E"].map(id => ({ id, label: id, key: `private-${id}`,
      async load() {
        peak = Math.max(peak, ++live);
        await new Promise<void>(resolve => gates.set(id, resolve));
        live--; return accounts(id);
      },
    }));
  }, { now: () => time });
  try {
    assert.equal(discoveries, 0);
    const [a, b] = await Promise.all([service.read(), service.read(true)]);
    assert.deepEqual(a, b); assert.ok(a.providers.every(p => p.loading));
    assert.equal(discoveries, 1); assert.equal(gates.size, 3);
    gates.get("B")!(); await tick();
    const mixed = await service.read();
    assert.equal(mixed.providers[1].accounts[0].label, "B"); assert.equal(mixed.providers[0].loading, true);
    assert.equal(gates.size, 4); assert.equal(discoveries, 1);
    for (const id of ["A", "C", "D"]) gates.get(id)!();
    await tick(); gates.get("E")!(); await tick();
    time += QUOTA_TTL - 1;
    const cached = await service.read();
    assert.ok(cached.providers.every(p => p.checkedAt === 10 && !p.loading));
    assert.ok(!JSON.stringify(cached).includes("private-"));
    assert.equal(discoveries, 1); time++;
    assert.ok((await service.read()).providers.every(p => p.stale && p.loading));
    assert.equal(discoveries, 2); assert.equal(peak, 3);
  } finally { service.dispose(); for (const done of gates.values()) done(); }
});

test("retain stale data only for a positively matched identity; redact source errors", async () => {
  let key = "one", fail = false, time = 1;
  const service = createQuotaService(async () => [{ id: "provider", label: "Test", key,
    async load() { if (fail) throw new Error("secret-from-provider"); return accounts(key); },
  }], { now: () => time });
  try {
    await service.read(); await tick();
    fail = true; time++;
    await service.read(true); await tick();
    const [stale] = (await service.read()).providers;
    assert.equal(stale.checkedAt, 1); assert.equal(stale.accounts[0].label, "one"); assert.ok(stale.stale);
    assert.equal(stale.error, "Quota unavailable");
    key = "two"; time += 5000;
    await service.read(true); await tick();
    const [other] = (await service.read()).providers;
    assert.deepEqual(other.accounts, []); assert.equal(other.checkedAt, undefined);
  } finally { service.dispose(); }
});

test("account failures retain only unambiguous same-identity rows and their original check time", async () => {
  const bad = (label: string): QuotaAccount => ({ label, rows: [], error: "Sign in to check quota" });
  let time = 10, key = "one", result: QuotaAccount[] = [bad("only")];
  const service = createQuotaService(async () => [{ id: "one", label: "One", key, load: async () => result }], { now: () => time });
  const load = async () => { await service.read(true); await tick(); return (await service.read()).providers[0]; };
  try {
    const first = await load();
    assert.equal(first.checkedAt, undefined); assert.deepEqual(first.accounts, [bad("only")]);
    result = ["only", "old dup", "old dup", "new dup", "still good"].flatMap(accounts); time = 10_000;
    result.push({ label: "info", panelOnly: true, rows: [{ label: "Status", value: "Login hint" }] });
    assert.ok((await load()).accounts.every(a => a.checkedAt === time));
    result = [bad("only"), bad("old dup"), bad("new dup"), bad("new dup"), ...accounts("still good"), bad("info")]; time += 10_000;
    const mixed = await load();
    assert.equal(mixed.checkedAt, time);
    assert.deepEqual(mixed.accounts[0], { ...bad("only"), rows: accounts("only")[0].rows, checkedAt: 10_000, stale: true });
    assert.ok(mixed.accounts.slice(1, 4).every(a => !a.rows.length && a.checkedAt === undefined && !a.stale));
    assert.equal(mixed.accounts[4].checkedAt, time);
    assert.deepEqual(mixed.accounts[5], bad("info"), "a login hint is not a last-known quota reading");
    result = [bad("only")]; time += 10_000;
    const stale = await load(); assert.equal(stale.checkedAt, 10_000); assert.ok(stale.stale);
    assert.deepEqual(stale.accounts, [mixed.accounts[0]]);
    key = "two"; time += 10_000;
    const switched = await load(); assert.equal(switched.checkedAt, undefined); assert.deepEqual(switched.accounts, [bad("only")]);
  } finally { service.dispose(); }
});

test("manual refresh during a pending provider is served once on the next visible poll", async () => {
  let discoveries = 0, release!: () => void;
  const service = createQuotaService(async () => {
    const version = String(++discoveries);
    return [{ id: "p", key: version, label: "P", async load() {
      if (version === "1") await new Promise<void>(resolve => { release = resolve; });
      return accounts(version);
    } }];
  });
  try {
    await service.read();
    for (let click = 0; click < 10; click++) assert.ok((await service.read(true)).providers[0].loading);
    release(); await tick();
    assert.equal(discoveries, 1, "no background refresh without a visible consumer");
    await service.read(); await tick();
    assert.equal((await service.read()).providers[0].accounts[0].label, "2");
    await service.read(true);
    assert.equal(discoveries, 2);
  } finally { service.dispose(); }
});

test("rapid manual refreshes coalesce even after a fast provider has already completed", async () => {
  let count = 0, time = 10;
  const service = createQuotaService(async () => [{ id: "x", label: "X", key: "x", async load() { count++; return accounts("X"); } }], { now: () => time });
  try {
    await service.read(); await tick();
    for (let i = 0; i < 100; i++) { await service.read(true); await tick(); }
    assert.equal(count, 2, "first manual refresh runs; repeated clicks share its data");
    time += 5_000; await service.read(true); await tick(); assert.equal(count, 3);
  } finally { service.dispose(); }
});

test("account tasks share physical slots with providers, keep order and isolate stale readings across refreshes", async () => {
  let time = 10, cycle = 0, live = 0, peak = 0;
  const signals: AbortSignal[] = [];
  const gates = new Map<string, () => void>();
  const service = createQuotaService(async () => {
    const n = ++cycle;
    const task = (id: string) => async (signal: AbortSignal) => {
      peak = Math.max(peak, ++live);
      try {
        if (n > 1) {
          if (id === "A") signals.push(signal);
          await new Promise<void>(resolve => gates.set(`${n}${id}`, resolve));
        }
        return [{ label: "same", rows: [{ label: "Left", value: `${n}${id}` }] }];
      } finally { live--; }
    };
    return [
      { id: "multi", label: "Multi", key: n < 3 ? "one" : "two", tasks: [task("A"), task("B")],
        load: async () => { throw Error("aggregate should not run"); } },
      { id: "other", label: "Other", key: "other", load: task("C") },
      { id: "last", label: "Last", key: "last", load: task("D") },
    ];
  }, { timeout: 40, now: () => time });
  try {
    await service.read(); await tick();
    time = 100;
    await service.read(true);
    assert.deepEqual([...gates.keys()], ["2A", "2B", "2C"]);
    gates.get("2B")!(); await tick();
    const [partial] = (await service.read(true)).providers;
    assert.equal(cycle, 2);
    assert.ok(partial.loading);
    assert.deepEqual(partial.accounts.map(a => [a.rows[0].value, a.checkedAt]), [["1A", 10], ["2B", 100]]);
    gates.get("2C")!(); gates.get("2D")!();
    time = 200;
    await new Promise(resolve => setTimeout(resolve, 65));
    const [mixed] = (await service.read()).providers;
    assert.ok(signals[0].aborted && !mixed.loading && !mixed.stale);
    assert.equal(mixed.checkedAt, 100);
    assert.ok(mixed.accounts[0].error && mixed.accounts[0].stale);
    assert.deepEqual(mixed.accounts.map(a => [a.rows[0].value, a.checkedAt]), [["1A", 10], ["2B", 100]]);
    time += 5000;
    await service.read(true);
    assert.equal(live, 3);
    assert.ok(!gates.has("3C"));
    gates.get("3B")!(); await tick();
    gates.get("3C")!(); await tick();
    gates.get("3D")!(); await tick();
    await new Promise(resolve => setTimeout(resolve, 65));
    const [switched] = (await service.read()).providers;
    assert.ok(signals[1].aborted && !switched.loading);
    assert.deepEqual(switched.accounts[0].rows, []);
    assert.equal(switched.accounts[1].rows[0].value, "3B");
    assert.equal(peak, 3);
  } finally { service.dispose(); for (const done of gates.values()) done(); }
});

test("hung sources time out, keep physical slots, and never block reads or disposal", async () => {
  let started = 0;
  const signals: AbortSignal[] = [];
  const load: QuotaSource["load"] = signal => { started++; signals.push(signal); return new Promise(() => {}); };
  const service = createQuotaService(async () => Array.from({ length: 8 }, (_, n) => ({
    id: `${n}`, label: `${n}`, key: `${n}`, load,
  })), { timeout: 8 });
  await service.read(); await new Promise(resolve => setTimeout(resolve, 25));
  const complete = await service.read();
  assert.equal(started, 3); assert.ok(signals.every(s => s.aborted));
  assert.ok(complete.providers.every(p => !p.loading && p.error));
  service.dispose(); await assert.rejects(service.read(), /stopped/);
});

test("invalidation only aborts: no new discovery, stale late publication or background work", async () => {
  let count = 0, signal!: AbortSignal, finish!: () => void;
  const service = createQuotaService(async () => {
    const n = ++count;
    return [{ id: "x", label: "X", key: `${n}`, async load(s) {
      if (n === 1) { signal = s; await new Promise<void>(resolve => { finish = resolve; }); }
      return accounts(`${n}`);
    } }];
  });
  await service.read(); service.invalidate(); await tick();
  assert.ok(signal.aborted); assert.equal(count, 1);
  await service.read(); finish(); await tick();
  assert.equal((await service.read()).providers[0].accounts[0].label, "2");
  service.dispose();
});

test("registration and invalidation never inspect integration, session, event or storage; registration errors propagate", async () => {
  let removed = false;
  const ctx = new Proxy({ options: {}, rpc: { async register() { return { async dispose() { removed = true; } }; } } }, {
    get(target, key) {
      if (key !== "rpc" && key !== "options") throw new Error(`Unexpected ${String(key)} access`);
      return target[key];
    },
  });
  const quota = await registerQuotaService(ctx as unknown as Parameters<typeof registerQuotaService>[0]);
  quota!.invalidate(); await quota!.dispose(); assert.ok(removed);
  assert.equal(await registerQuotaService({ options: {} }), undefined);
  await assert.rejects(registerQuotaService({ options: {}, rpc: { register: async () => { throw new Error("registration failed"); } } as any }), /registration failed/);
});

test("registered RPC reads the disabled engine on demand without a ledger, event queue or integration probe", async () => {
  let reads = 0, handler!: (input: object, call: { signal: AbortSignal }) => Promise<unknown>;
  const quota = await registerQuotaService({
    get options() { reads++; return { quota: false }; },
    integration: new Proxy({} as any, { get() { throw new Error("Unexpected integration probe"); } }),
    rpc: { async register(_: unknown, handlers: { read: typeof handler }) { handler = handlers.read; return { async dispose() {} }; } } as any,
  });
  try {
    assert.equal(reads, 0); assert.equal(typeof handler, "function");
    assert.deepEqual(await handler({}, { signal: new AbortController().signal }), { providers: [] });
    assert.equal(reads, 1); quota!.invalidate(); assert.equal(reads, 1);
  } finally { await quota!.dispose(); }
});

for (const fail of [false, true]) test(`switches share one fresh discovery after the old one ${fail ? "fails" : "succeeds"}`, async () => {
  let identity = "old", release!: () => void;
  const discoveries: string[] = [], loads: string[] = [];
  const service = createQuotaService(async () => {
    const key = identity;
    discoveries.push(key);
    if (key === "old") {
      await new Promise<void>(resolve => { release = resolve; });
      if (fail) throw new Error("old discovery failed");
    }
    return [{ id: "x", label: key, key, async load() { loads.push(key); return accounts(key); } }];
  }, { now: () => 100 });
  try {
    for (const next of ["intermediate", "current"]) {
      const stale = assert.rejects(service.read(true), /Quota sources unavailable/);
      identity = next;
      service.invalidate();
      await stale;
    }
    const fresh = Promise.all([service.read(true), service.read(), service.read(true)]);
    assert.deepEqual(discoveries, ["old"]);
    release();
    for (const snapshot of await fresh) assert.equal(snapshot.providers[0].label, "current");
    await tick();
    assert.equal((await service.read()).providers[0].accounts[0].label, "current");
    assert.deepEqual(discoveries, ["old", "current"]);
    assert.deepEqual(loads, ["current"]);
  } finally { service.dispose(); release(); }
});

test("disposal cancels a waiting discovery even if the old host call later finishes", async () => {
  let attempts = 0, release!: () => void;
  const service = createQuotaService(async () => {
    if (++attempts === 1) await new Promise<void>(resolve => { release = resolve; });
    return [];
  });
  const old = assert.rejects(service.read(), /Quota sources unavailable/);
  service.invalidate();
  const waiting = assert.rejects(service.read(true), /Quota sources unavailable/);
  service.dispose();
  await Promise.all([old, waiting]);
  release(); await tick();
  assert.equal(attempts, 1);
});

test("a slot wait timeout is not cached as a failed discovery and never retries in the background", async () => {
  let attempts = 0, release!: () => void;
  const service = createQuotaService(async () => {
    if (++attempts === 1) await new Promise<void>(resolve => { release = resolve; });
    throw new Error("discovery failed");
  }, { now: () => 100, timeout: 8 });
  try {
    const old = assert.rejects(service.read(), /Quota sources unavailable/);
    service.invalidate();
    await old;
    await assert.rejects(service.read(true), /Quota sources unavailable/);
    release(); await tick();
    assert.equal(attempts, 1);
    await assert.rejects(service.read(), /Quota sources unavailable/);
    assert.equal(attempts, 2);
    await assert.rejects(service.read(), /Quota sources unavailable/);
    assert.equal(attempts, 2, "a real discovery failure remains cached");
  } finally { service.dispose(); release(); }
});

test("unresponsive discovery has a finite wait and cannot accumulate host calls", async () => {
  let started = 0;
  const service = createQuotaService(() => { started++; return new Promise(() => {}); }, { timeout: 8 });
  try {
    await assert.rejects(service.read(), /Quota sources unavailable/);
    service.invalidate(); await assert.rejects(service.read(), /Quota sources unavailable/);
    assert.equal(started, 1);
  } finally { service.dispose(); }
});
