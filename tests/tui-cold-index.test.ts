import assert from "node:assert/strict";
import test from "node:test";
import { ActivityArchive, activityValue, parentFacts } from "../src/activity-archive.js";
import { normalizeActivityEvent, type ActivityEvent, type ActivityEventInput } from "../src/activity.js";
import { TuiActivitySelection, tuiReadModel } from "../src/tui-read-model.js";
import { createRuntimeStore } from "../src/tui.js";

const fact = (input: ActivityEventInput) => normalizeActivityEvent(input)!;
function run(sessionID: string, executionID: string, maintenance = false): ActivityEvent[] {
  const key = { sessionID, executionID, instanceID: "disk" };
  const id = (name: string) => ({ ...key, eventID: `${sessionID}:${executionID}:${name}`, sourceEventID: name });
  return [
    fact({ ...id("busy"), kind: "lifecycle", state: "busy", timestamp: 10 }),
    ...(["start", "end"] as const).map((phase, i) => fact({ ...id(phase), kind: "work", phase, source: "step", workID: "m",
      timestamp: 30 + i * 60, measurementScope: { version: 1, sourceScope: maintenance ? "magic-message" : "user", reasons: [] } })),
    fact({ ...id("idle"), kind: "lifecycle", state: "idle", timestamp: 110 }),
  ];
}
const live = (event: ActivityEvent) => fact({ ...event, instanceID: "local", eventID: `local:${event.eventID}` });
const history = () => Array.from({ length: 128 }, (_, i) => run(`s${i}`, "e")).flat();

test("sparse ancestry reads only its own page and preserves interleaved delivery order", () => {
  const archive = new ActivityArchive(), links: ActivityEvent[] = [], events: ActivityEvent[] = [];
  for (let i = 0; i < 256; i++) {
    const sessionID = `会话-${i}`;
    const link = fact({ sessionID, kind: "parent", timestamp: i, parentSessionID: i % 2 ? "root" : null });
    links.push(link);
    events.push(...run(sessionID, "e"), link);
  }
  for (const event of events) archive.push(event);
  assert.deepEqual([...parentFacts(archive.refs)], links);
  assert.equal(archive.pageDecodes, 1);
  assert.deepEqual(archive.refs.map(activityValue), events);
  assert.equal(archive.pageDecodes, 5);
});

test("a live receipt promotes just its own archived stream without replaying duplicates", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const archive = new ActivityArchive(), events = history();
    for (const event of events) archive.push(event);
    selection.reset(archive.refs);
    const before = selection.diagnostics();
    selection.projector.ingest([events[2]]);
    const mixed = selection.diagnostics();
    assert.equal(mixed.ingested, before.ingested);
    assert.equal(mixed.identityVisits - before.identityVisits, 5);
    const stronger = run("s0", "e", true)[2];
    selection.projector.ingest([stronger]);
    selection.addCanonical([stronger]);
    assert.equal(selection.diagnostics().ingested, before.ingested + 1);
    assert.equal(selection.projector.totals("s0").directMilliseconds, 40);
    assert.equal(selection.projector.totals("s1").directMilliseconds, 100);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("a replayed block decodes pages, not individual duplicate facts", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const block = Array.from({ length: 256 }, (_, i) => run(`s${i}`, "e")).flat();
    const archive = new ActivityArchive();
    for (const event of block) archive.push(event);
    for (const event of block) archive.push({ ...event });
    assert.equal(selection.reset(archive.refs).length, block.length);
    assert.equal(selection.diagnostics().canonicalDuplicates, block.length);
    assert.ok(archive.pageDecodes <= 12, `inflated ${archive.pageDecodes} pages for two four-page blocks`);
    assert.equal(selection.projector.totals("s255").directMilliseconds, 100);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("sealed pages preserve colliding IDs, source order, cutoffs, and corrections across page boundaries", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    // Aa and BB share a numeric bucket. Equality must still include the full ID.
    const target = run("工作", "e"), first = { ...target[0], eventID: "Aa" }, second = { ...first, eventID: "BB" };
    const events = [first, target[1], ...history(), second, ...target.slice(2), first];
    const archive = new ActivityArchive();
    for (const event of events) archive.push(event);
    assert.ok(archive.bytes > 0);
    const accepted = selection.reset(archive.refs);
    assert.deepEqual(accepted.map(activityValue), events.slice(0, -1));
    assert.equal(selection.projector.totals("工作").directMilliseconds, 100);
    assert.equal(selection.projector.totals("工作", { cutoff: 60, trustedCurrentInstanceID: "disk" }).directMilliseconds, 50);
    const stronger = run("工作", "e", true)[2];
    assert.deepEqual(selection.addCanonical([second, stronger, { ...first }]), [stronger]);
    assert.equal(selection.projector.totals("工作").directMilliseconds, 40);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("cold history promotes only the execution touched by late live work and preserves its proof across reset", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const other = history(), target = run("target", "e"), strong = run("target", "e", true);
    new ActivityArchive().append([...target, ...other]);
    selection.reset([...other, target[0]]);
    selection.addCanonical(target.slice(1));
    const cold = selection.diagnostics();
    assert.equal(cold.deferredExecutions, 129);
    assert.equal(cold.indexedExecutions, 0);
    assert.equal(cold.indexedWorks, 0);
    assert.equal(cold.retainedStreams, 0);
    assert.equal(cold.confirmationVisits, 0);
    assert.equal(selection.knownRoot("s127"), true);
    assert.equal(selection.projector.totals("target").directMilliseconds, 100);

    assert.equal(selection.addLive(live(strong[2])), true);
    const hot = selection.diagnostics();
    assert.equal(hot.deferredExecutions, 128);
    assert.equal(hot.indexedExecutions, 1);
    assert.equal(hot.indexedWorks, 1);
    assert.equal(hot.hydratedCanonicalFacts, 4);
    assert.equal(hot.confirmationVisits, 5);
    assert.equal(hot.pendingWorkProofs, 1);
    assert.equal(selection.projector.totals("target").directMilliseconds, 40);
    assert.deepEqual(selection.addCanonical([strong[2], { ...strong[2] }, target[2]]), [strong[2]]);
    assert.equal(selection.diagnostics().overlayFacts, 0);
    assert.equal(selection.diagnostics().pendingWorkProofs, 0);
    assert.equal(selection.diagnostics().retiredReceipts, 0, "retain work evidence even when confirmed");
    assert.equal(selection.diagnostics().hydratedCanonicalFacts, 4);

    selection.reset([]);
    const accepted = selection.reset([...other, ...target]);
    assert.equal(accepted.at(-2), target[2], "projected proof must not overwrite the raw canonical fact");
    assert.equal(selection.projector.totals("target").directMilliseconds, 40);
    assert.equal(selection.diagnostics().indexedExecutions, 1);
    assert.equal(selection.diagnostics().deferredExecutions, 128);
    assert.equal(selection.diagnostics().pendingWorkProofs, 1);
    assert.equal(selection.diagnostics().hydratedCanonicalFacts, 4);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("a retired pure receipt still hides matching history after reset, but not a corrected boundary", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const complete = [...run("root", "e", true), fact({ sessionID: "root", executionID: "e", instanceID: "disk",
      kind: "execution-scope", classification: "pure-maintenance", coverage: "complete", timestamp: 110, eventID: "scope", sourceEventID: "scope" })];
    for (const event of complete) selection.addLive(live(event));
    selection.addCanonical(complete);
    assert.equal(selection.diagnostics().overlayFacts, 0);
    const weak = run("root", "e");
    selection.reset([...history(), ...weak]);
    assert.equal(selection.diagnostics().indexedExecutions, 1);
    assert.equal(selection.projector.totals("root").directMilliseconds, 0);
    selection.addCanonical([fact({ ...weak[3], timestamp: 140 })]);
    assert.equal(selection.projector.totals("root").directMilliseconds, 40);
    assert.equal(selection.diagnostics().deferredExecutions, 128);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("same-ID corrections are distinct facts; replaying an older parent cannot undo a correction", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store), model = tuiReadModel(store);
  try {
    const parent = (parentSessionID: string) => fact({ sessionID: "child", instanceID: "disk", eventID: "shared", kind: "parent", parentSessionID, timestamp: 1 });
    const a = parent("A"), b = parent("B");
    model.canonicalParents([a, b], true);
    model.canonicalParents([parent("A")], false);
    assert.equal(store.sessionParents.get("child"), "B");
    assert.deepEqual(selection.reset([a, b, parent("A"), parent("B")]), [a, b]);
    assert.equal(selection.knownRoot("B"), true);
    assert.equal(selection.diagnostics().canonicalDuplicates, 2);
    assert.equal(selection.diagnostics().canonicalFacts, 2);
    model.canonicalParents([a], true);
    selection.patch();
    assert.equal(selection.knownRoot("A"), true);
    assert.equal(selection.knownRoot("B"), false);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("canonical-first shared streams survive live retirement and freeze, including legacy epochs", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const events = run("root", "e");
    const legacy = (["busy", "idle"] as const).map((state, i) => fact({ kind: "lifecycle", state, timestamp: 10 + i * 100,
      eventID: `old:${state}`, sessionID: "old", instanceID: "disk" }));
    selection.reset([...events, ...legacy]);
    const summary = selection.legacy.get("old")!.get("disk")!;
    assert.equal(summary.earliestActive, legacy[0]);
    assert.equal(summary.latest, legacy[1]);
    assert.equal(summary.stable, false);
    selection.addLive(events[0]);
    assert.equal(selection.diagnostics().overlayFacts, 0);
    assert.equal(selection.diagnostics().retiredReceipts, 0, "a shared stream is not a replaceable live epoch");
    selection.addLive(legacy[0]);
    selection.retireLegacy("old", 110);
    selection.freeze("disk", 15);
    assert.equal(selection.diagnostics().coldStreamRepairs, 0);
    assert.equal(selection.projector.totals("root").directMilliseconds, 100);
    assert.equal(selection.projector.totals("old").directMilliseconds, 100);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("freezing a live-first shared stream keeps its canonical work and terminal", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const events = run("root", "e", true);
    selection.addLive(events[0]);
    selection.addCanonical(events.slice(1));
    selection.freeze("disk", 150);
    assert.equal(selection.diagnostics().coldRepairFacts, 4);
    assert.equal(selection.projector.totals("root").directMilliseconds, 40);
    assert.equal(selection.overlay.size, 1);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("matched epochs release their indexes; a later correction only reopens its own archived receipt", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const events = history();
    new ActivityArchive().append(events);
    for (const event of events) selection.addLive(live(event));
    selection.addCanonical(events);
    const retired = selection.diagnostics();
    assert.equal(retired.retiredReceipts, 128);
    assert.equal(retired.deferredExecutions, 128);
    assert.equal(retired.indexedExecutions, 0);
    assert.equal(retired.indexedWorks, 0);
    assert.equal(retired.retainedStreams, 0);
    assert.equal(retired.overlayFacts, 0);
    assert.equal(selection.addLive(live(events[0])), false);
    assert.deepEqual(selection.addCanonical([{ ...events[0] }]), []);

    const corrected = fact({ ...events[0], timestamp: 12 });
    assert.deepEqual(selection.addCanonical([corrected]), [corrected]);
    assert.equal(selection.diagnostics().hydratedCanonicalFacts, 0);
    const late = live(fact({ ...events[3], scope: { version: 1, sourceScope: "user", reasons: [] } }));
    assert.equal(selection.addLive(late), true);
    const reopened = selection.diagnostics();
    assert.equal(reopened.hydratedCanonicalFacts, 5);
    assert.equal(reopened.retiredReceipts, 127);
    assert.equal(reopened.indexedExecutions, 1);
    assert.equal(reopened.indexedWorks, 1);
    assert.equal(reopened.overlayFacts, 1, "the corrected disk start no longer agrees with the original live start");
    assert.equal(selection.addLive(live(corrected)), true);
    assert.equal(selection.diagnostics().overlayFacts, 0);
    assert.equal(selection.diagnostics().retiredReceipts, 128);
    assert.equal(selection.diagnostics().indexedWorks, 0);
    assert.equal(selection.addLive(late), false);

    const resume = fact({ ...events[0], eventID: "again", sourceEventID: "again", timestamp: 200 });
    assert.equal(selection.addLive(live(resume)), true);
    const clock = { liveNow: 250, trustedCurrentInstanceID: "local" };
    assert.equal(selection.projector.totals("s0", clock).active, true, "the projector's retired local stream is restored");
    selection.freeze("local", 220);
    assert.equal(selection.projector.totals("s0", clock).active, false);
    assert.equal(selection.diagnostics().coldRepairFacts, 1);
    assert.equal(selection.diagnostics().hydratedCanonicalFacts, 10);
    selection.reset([]);
    assert.equal(selection.diagnostics().retiredReceipts, 0);
    assert.equal(selection.diagnostics().deferredExecutions, 0);
  } finally { selection.dispose(); store.disposeSignals(); }
});

test("late maintenance after mutual retirement refines just the matched execution", () => {
  const store = createRuntimeStore(1, 0), selection = new TuiActivitySelection(store);
  try {
    const target = run("root", "e"), stronger = run("root", "e", true);
    const events = [...target, ...history()];
    new ActivityArchive().append(events);
    selection.reset(events);
    for (const event of target) selection.addLive(live(event));
    assert.equal(selection.diagnostics().retiredReceipts, 1);
    assert.equal(selection.diagnostics().indexedWorks, 0);
    assert.equal(selection.addLive(live(stronger[2])), true);
    assert.equal(selection.projector.totals("root").directMilliseconds, 40);
    assert.equal(selection.diagnostics().pendingWorkProofs, 1);
    assert.equal(selection.diagnostics().hydratedCanonicalFacts, 8);
    selection.addCanonical([stronger[2]]);
    assert.equal(selection.diagnostics().pendingWorkProofs, 0);
    assert.equal(selection.diagnostics().overlayFacts, 0);
    assert.equal(selection.diagnostics().retiredReceipts, 0);
    assert.equal(selection.diagnostics().deferredExecutions, 128);
    selection.reset(target);
    assert.equal(selection.projector.totals("root").directMilliseconds, 40);
  } finally { selection.dispose(); store.disposeSignals(); }
});
