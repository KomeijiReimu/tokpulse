import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "@opencode/plugin/tui";
import { createQuotaClient } from "../src/quota-client.js";
import { quotaIdentityEvents } from "../src/quota-rpc.js";
import type { QuotaSnapshot } from "../src/quota-types.js";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("shared subscribers coalesce, poll partial results and stop on last release", async () => {
  const requests: { signal: AbortSignal; resolve: (s: QuotaSnapshot) => void; refresh: boolean }[] = [];
  const listeners = new Map<string, () => void>();
  const ctx = { client: { rpc: () => ({ read: (input: { refresh: boolean }, opts: { signal: AbortSignal }) =>
    new Promise<QuotaSnapshot>(resolve => requests.push({ ...input, signal: opts.signal, resolve })) }) },
    data: { on(type: string, fn: () => void) { listeners.set(type, fn); return () => listeners.delete(type); } },
  } as unknown as Plugin.Context;
  const client = createQuotaClient(ctx, { pendingMs: 4, ttl: 1000 });
  try {
    client.refresh(); assert.equal(requests.length, 0);
    const off = client.watch(), off2 = client.watch(); client.refresh(); client.refresh();
    assert.equal(requests.length, 1); assert.deepEqual([...listeners.keys()], [...quotaIdentityEvents]);
    requests[0].resolve({ providers: [{ id: "a", label: "A", accounts: [], loading: true }] });
    off(); off(); await sleep(15);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].refresh, true, "one manual refresh survives the initial RPC");
    client.refresh();
    requests[1].resolve({ providers: [{ id: "a", label: "A", accounts: [] }] });
    await sleep(15); assert.equal(requests.length, 2); assert.equal(client.snapshot().providers[0].label, "A");
    listeners.get("credential.switched")!(); assert.deepEqual(client.snapshot().providers, []);
    assert.equal(requests.length, 2, "no RPC inside credential event delivery");
    await sleep(12); assert.equal(requests.length, 3); assert.ok(requests[2].refresh);
    off2(); assert.equal(listeners.size, 0); assert.ok(requests[2].signal.aborted);
    requests[2].resolve({ providers: [{ id: "old", label: "Old", accounts: [], loading: true }] });
    await sleep(15); assert.deepEqual(client.snapshot().providers, []); assert.equal(requests.length, 3);
    client.watch(); assert.equal(requests.length, 4); client.dispose();
    assert.ok(requests[3].signal.aborted); client.watch(); client.refresh(); assert.equal(requests.length, 4);
  } finally { client.dispose(); }
});

test("RPC failure is safe and manual refresh resolves the current host client", async () => {
  let fail = true, calls = 0;
  const client = createQuotaClient({ get client() { calls++;
    return { rpc: () => ({ read: async () => { if (fail) throw new Error("secret"); return { providers: [] }; } }) };
  } } as unknown as Plugin.Context);
  try {
    client.watch(); await tick(); assert.equal(client.error(), "Quota service unavailable");
    fail = false; client.refresh(); await tick(); assert.equal(client.error(), undefined); assert.equal(calls, 2);
  } finally { client.dispose(); }
});
