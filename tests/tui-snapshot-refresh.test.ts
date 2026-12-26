import type { TuiPluginApi } from "@opencode-ai/plugin/tui";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createActiveState, createRuntimeStore, reloadHistory, type RuntimeStore } from "../src/tui.js";

const api = { ui: { toast: () => {} } } as unknown as TuiPluginApi;
const tokens = { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
function row(messageID: string, completed = 10) {
  return { version: 1, sessionID: "s", messageID, tokens, cost: 0, quality: "exact" as const, time: { start: 1, completed }, samples: [] };
}
function ledger(count: number) {
  const sessions = count ? { s: { tokens, cost: 0, responseCount: count } } : {};
  return JSON.stringify({ version: 1, sessions, open: {}, settled: {} });
}
async function fixture(run: (store: RuntimeStore, history: string, totals: string) => Promise<void>) {
  const root = process.env.TMPDIR || join(homedir(), ".cache", "tokpulse-tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "history-refresh-"));
  const store = createRuntimeStore(5);
  try {
    const history = join(dir, "history.jsonl"), totals = join(dir, "totals.json");
    await writeFile(history, JSON.stringify(row("a")));
    await writeFile(totals, ledger(1));
    await run(store, history, totals);
  } finally { store.disposeSignals(); await rm(dir, { recursive: true, force: true }); }
}

test("unchanged reads reuse the projection; same-size edits and replacements refresh independently", () =>
  fixture(async (store, history, totals) => {
    const reload = () => reloadHistory(store, api, history, totals, 5);
    const timestamp = new Date(1_700_000_000_000);
    await utimes(history, timestamp, timestamp);
    await reload();
    const records = store.records, disk = store.diskRecords, first = store.totalsLedger, scopes = store.sourceScopes;
    const revision = store.revision();
    await reload();
    assert.equal(store.revision(), revision, "unchanged files must not trigger reactive renders");
    assert.equal(store.records, records);
    assert.equal(store.diskRecords, disk);
    assert.equal(store.sourceScopes, scopes);
    assert.equal(store.totalsLedger, first);
    await writeFile(history, JSON.stringify(row("b")));
    await utimes(history, timestamp, timestamp);
    await reload();
    assert.equal(store.records[0].messageID, "b");
    assert.equal(store.totalsLedger, first);
    const second = store.diskRecords[0];
    await writeFile(totals + ".next", ledger(2));
    await rename(totals + ".next", totals);
    await reload();
    assert.equal(store.totalsLedger.sessions.s.responseCount, 2);
    assert.equal(store.diskRecords[0], second);
  }));

test("safe opens and retries still report unsafe, missing and malformed files; valid empty files replace prior data", () =>
  fixture(async (store, history, totals) => {
    const reload = () => reloadHistory(store, api, history, totals, 5);
    await reload();
    await link(history, history + ".link");
    await writeFile(totals, "{");
    await reload();
    assert.match(store.sourceState.errors?.history ?? "", /Unsafe ledger/);
    assert.ok(store.sourceState.errors?.totals);
    assert.equal(store.records[0].messageID, "a");
    assert.equal(store.totalsLedger.sessions.s.responseCount, 1);
    await rm(history);
    await rm(totals);
    await reload();
    assert.deepEqual(new Set(store.sourceState.missing), new Set([history, totals]));
    assert.equal(store.records.length, 1);
    assert.equal(store.totalsLedger.sessions.s.responseCount, 1);
    await writeFile(history, "");
    await writeFile(totals, ledger(0));
    await reload();
    assert.deepEqual(store.sourceState.errors, {});
    assert.deepEqual(store.sourceState.missing, []);
    assert.equal(store.records.length, 0);
    assert.equal(store.totalsLedger.sessions.s, undefined);
  }));

test("ordered source membership, retained missing inputs and window size invalidate unions", () =>
  fixture(async (store, history, totals) => {
    const other = history + ".other", more = totals + ".other";
    await writeFile(other, JSON.stringify(row("b", 20)));
    await writeFile(more, ledger(2));
    const reload = (limit = 5) => reloadHistory(store, api, [history, other], [totals, more], limit);
    await reload();
    const union = store.totalsLedger;
    assert.equal(union.sessions.s.responseCount, 3);
    await reload(1);
    assert.deepEqual(store.records.map((r) => r.messageID), ["b"]);
    assert.equal(store.totalsLedger, union);
    await rm(other);
    await rm(more);
    await reloadHistory(store, api, [other, history], [more, totals], 5);
    assert.deepEqual(store.records.map((r) => r.messageID), ["a", "b"]);
    assert.notEqual(store.totalsLedger, union);
    assert.equal(store.totalsLedger.sessions.s.responseCount, 3);
    await reloadHistory(store, api, history, totals, 5);
    assert.deepEqual(store.records.map((r) => r.messageID), ["a"]);
    assert.equal(store.totalsLedger.sessions.s.responseCount, 1);
  }));

test("a warm completion retires same-source stale work but never crosses an epoch", () =>
  fixture(async (store, history, totals) => {
    await reloadHistory(store, api, history, totals, 5);
    const previous = store.records;
    store.active.set("a", createActiveState("a", "s", 2));
    store.active.set("new", createActiveState("new", "s", 20));
    const stale = reloadHistory(store, api, history, totals, 5);
    store.historyGeneration++;
    await stale;
    assert.equal(store.active.has("a"), false);
    assert.equal(store.active.has("new"), true);
    assert.equal(store.records, previous);
    store.active.set("a", createActiveState("a", "s", 30));
    const oldSource = reloadHistory(store, api, history, totals, 5);
    store.sourceEpoch++;
    await oldSource;
    assert.equal(store.active.has("a"), true);
    assert.equal(store.records, previous);
  }));

test("unchanged snapshots reconcile parent, scope and optimistic changes", () =>
  fixture(async (store, history, totals) => {
    const reload = () => reloadHistory(store, api, history, totals, 5);
    await reload();
    store.sessionParents.set("s", "parent");
    await reload();
    assert.equal(store.records[0].parentSessionID, "parent");
    store.optimistic.set("a", row("a"));
    store.optimisticQuality.set("a", "provisional");
    await reload();
    assert.equal(store.optimistic.has("a"), false);
    await reload();
    store.sourceScopes.observeSessionMetadata("parent", { agent: "historian" });
    await reload();
    assert.equal(store.records.length, 0);
    assert.equal(store.lastCompletedBySession.has("s"), false);
  }));

test("same-size replacements of LAST and local message exclusions invalidate the projection", () =>
  fixture(async (store, history, totals) => {
    const reload = () => reloadHistory(store, api, history, totals, 5);
    await reload();
    const last = store.lastCompletedBySession.get("s")!;
    store.lastCompletedBySession.set("s", { ...last, record: row("older", 5) });
    await reload();
    assert.equal(store.lastCompletedBySession.get("s")?.record.messageID, "a");
    const proof = store.sourceScopes.observeMessageMetadata("s", { agent: "historian" });
    store.messageScopes.set("other", proof);
    await reload();
    assert.equal(store.records.length, 1);
    store.messageScopes.delete("other");
    store.messageScopes.set("a", proof);
    await reload();
    assert.equal(store.records.length, 0);
    assert.equal(store.lastCompletedBySession.has("s"), false);
  }));

test("superseded partial reads do not hide a pending union from the next drain", () =>
  fixture(async (store, history, totals) => {
    await reloadHistory(store, api, history, totals, 5);
    await writeFile(history, JSON.stringify(row("b")));
    const bump = store.bump;
    store.bump = () => { store.historyGeneration++; store.bump = bump; bump(); };
    await reloadHistory(store, api, history, totals, 5);
    assert.equal(store.records[0].messageID, "a");
    await reloadHistory(store, api, history, totals, 5);
    assert.equal(store.records[0].messageID, "b");
  }));
