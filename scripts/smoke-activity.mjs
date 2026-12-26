// Run in its own Bun process after building dist. Measure the reader, not the
// test runner, package install, or the memory used to generate the fixture.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { heapStats } from "bun:jsc";
import { createRuntimeStore, recordTuiActivityFact, reloadActivity, tuiActivityDiagnostics, tuiActivityTimes } from "../dist/tui.js";

const generating = process.argv[2] === "--fixture";
const root = generating ? process.argv[3] : mkdtempSync(join(process.env.TMPDIR || homedir(), "tokpulse-activity-"));
const path = join(root, "runs.jsonl");
const sid = i => `session-${i % 128}`;
const count = 1024, factsPerRun = 34;
function append(i) {
  const common = { version: 2, sessionID: sid(i), instanceID: "collector", executionID: `run-${i}` };
  const facts = [];
  const add = (offset, fact) => {
    const id = `session-event-${i}-${offset}`;
    const event = { ...common, ...fact, timestamp: i * 1000 + offset,
      eventID: `activity:${id}`, sourceEventID: id, seq: i * factsPerRun + facts.length };
    if (!generating) assert.equal(recordTuiActivityFact(store, event), true);
    facts.push(JSON.stringify(event));
  };
  add(0, { kind: "lifecycle", state: "busy" });
  for (let j = 0; j < 16; j++) {
    const work = { kind: "work", source: "step", workID: `step-${i}-${j}`,
      measurementScope: { version: 1, sourceScope: j === 0 && i % 16 === 0 ? "magic-message" : "user", reasons: [] } };
    add(1 + j * 20, { ...work, phase: "start" });
    add(11 + j * 20, { ...work, phase: "end" });
  }
  add(500, { kind: "lifecycle", state: "completed" });
  appendFileSync(path, facts.join("\n") + "\n");
}

if (generating) {
  for (let i = 0; i < count; i++) append(i);
  process.exit(0);
}
const store = createRuntimeStore(1000);
const read = async () => {
  assert.equal(await reloadActivity(store, {}, path), true);
  assert.equal(store.sourceState.errors?.runs, undefined);
};
const mib = n => Math.round(n / 2 ** 20 * 10) / 10;
try {
  execFileSync(process.execPath, [import.meta.filename, "--fixture", root]);
  Bun.gc(true);
  const heap = heapStats().heapSize, rss = process.memoryUsage.rss();
  const started = performance.now();
  await read();
  const ms = Math.round(performance.now() - started);
  for (let i = 0; i < 128; i++) {
    assert.equal(tuiActivityTimes(store, sid(i)).directMilliseconds, 8 * (i % 16 === 0 ? 490 : 500));
  }
  const cold = tuiActivityDiagnostics(store);
  assert.equal(cold.canonicalFacts, count * factsPerRun);
  assert.equal(cold.indexedWorks, 0);
  assert.ok(cold.archiveBytes > 0 && cold.archiveBytes < statSync(path).size / 2);
  for (let i = 0; i < 128; i++) {
    append(count + i);
    const expected = 9 * (i % 16 === 0 ? 490 : 500);
    assert.equal(tuiActivityTimes(store, sid(i)).directMilliseconds, expected);
    await read();
    assert.equal(tuiActivityTimes(store, sid(i)).directMilliseconds, expected);
  }
  const tail = tuiActivityDiagnostics(store);
  assert.equal(tail.canonicalResets, 1);
  assert.equal(tail.canonicalFacts, (count + 128) * factsPerRun);
  assert.equal(tail.overlayFacts, 0);
  assert.equal(tail.retiredReceipts, 120, "only eight executions retain maintenance evidence");
  for (let i = 0; i < 2048; i++) tuiActivityTimes(store, sid(i));
  assert.equal(tuiActivityDiagnostics(store).coldFactVisits, tail.coldFactVisits);
  Bun.gc(true);
  const retainedHeap = mib(heapStats().heapSize - heap);
  const peakRSS = mib(process.resourceUsage().maxRSS * 1024 - rss);
  console.log({ facts: tail.canonicalFacts, ms, archiveMiB: mib(tail.archiveBytes), retainedHeapMiB: retainedHeap, peakExtraRSSMiB: peakRSS });
  // Wide headroom for allocator/runner variance; reject a return to retaining
  // full responses or building indexes for every historical tool and step.
  assert.ok(retainedHeap < 64, `retained heap grew by ${retainedHeap} MiB`);
  if (process.platform === "linux") assert.ok(peakRSS < 176, `peak RSS grew by ${peakRSS} MiB`);
} finally {
  store.disposeSignals();
  rmSync(root, { recursive: true, force: true });
}
