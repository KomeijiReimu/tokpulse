/** @jsxImportSource @opentui/solid */

import { openLedgerReader } from "./persistence-files.js";
import { watch, statSync, type FSWatcher } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createEffect, createMemo, createRoot, createSignal, onCleanup, onMount, untrack } from "solid-js";
import type { MouseEvent, ScrollBoxRenderable, SelectRenderable } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import type { BindingConfig, BindingValue } from "@opencode-ai/plugin/tui";
import { Plugin } from "@opencode/plugin/tui";
import { createV2TuiBridge } from "./tui-v2.js";
import { isV2ForkRoot } from "./v2-server.js";
import { createQuotaClient } from "./quota-client.js";
import type { QuotaProvider, QuotaRow } from "./quota-types.js";
import { tuiReadModel, disconnectTuiReadModel, parentProofPort, RevisionMap, TuiActivitySelection, activitySemanticIdentity, type ParentProofPort, type DisplayTerm } from "./tui-read-model.js";
import { mergeTotalsSources } from "./source-ledgers.js";
import { sessionSourcePort, sessionSourceDirectory, sessionSourcePaths, type SourceApi, type TuiSourceState, type TuiSourcePaths } from "./tui-source.js";
import type {
  TuiPlugin,
  TuiPluginApi,
  TuiSlotPlugin,
} from "@opencode-ai/plugin/tui";
import {
  DEFAULT_BYTES_PER_TOKEN,
  HISTORY_VERSION,
  HistoryRecord,
  HistoryRecordQuality,
  SessionAggregate,
  SpeedSample,
  TokenCounts,
  type ResponseTiming,
  addTokenCounts,
  aggregateSession,
  aggregateSessionTree,
  dedupeHistoryRecords,
  calibrateResponseSamples,
  bytesToTokens,
  emptyTokenCounts,
  formatDuration,
  formatNumber,
  normalizeTokenCounts,
  timeToFirstToken,
} from "./core.js";
import {
  createActivityProjector,
  activityProjectionDiagnostics,
  normalizeActivityEvent,
  resolveRootSessionID,
} from "./activity.js";
import type { ActivityEvent, ActivityReplay, ActivityProjector, ActivityTimes } from "./activity.js";
import { type ActivityArchive, activityRef, activityValue, parentFacts, type ActivityRef } from "./activity-archive.js";
import { type CompletionUpdate, type ContentMetadataCache, type ContentProgress, type MeasuredHistoryRecord, type SpeedContribution, cachePartSnapshot, cachedContentProgress, coerceCompletionUpdate, coerceSpeedContribution, coerceSpeedTotals, contentSpeedObservations, createContentMetadataCache, earliestFirstOutput, isNewerCompletionUpdate, measureRecordSpeed, mergeRecordSpeed, sameSpeedContribution, updateSpeedTotals } from './statistics.js';
import { applyFirstResponseSignal, createContentProgress, mergeContentProgress, noteStepIdentity, selectSpeedMeasurement, taintContentProgress, thinkingFirstResponseSignal } from "./statistics.js";
import { type ObservationQuality, type ReceiveClockContext } from "./statistics.js";
import { completeContentMetadata, retireContentMetadata, disposeContentMetadata } from "./statistics.js";
import { createScopeRegistry, coerceScopeEvidence, collectSessionScopeEvidence, isMeasurementScopeEligible, mergeScopeEvidence, type CompactScopeEvidence, type ScopeRegistry } from "./scope.js";
import {
  DEFAULT_MAX_RECORDS,
  parseHistoryJsonl,
  filterHistoryRecords,
} from "./storage.js";
import { readActivityDelta, type ActivityReadCursor } from "./runs-storage.js";
import { normalizeAgentName, normalizeAgentNames } from "./agent-names.js";
import { readOnlyHistoryPath } from "./storage-paths.js";
import { rollupSessionTotals } from "./totals-aggregate.js";
import type { TotalsRollup } from "./totals-aggregate.js";
import { TOTALS_VERSION, getExcludedMessageIDs, projectTotalsGenerationBasis, projectTotalsMeasurementScope } from "./totals-storage.js";
import type {
  OpenContribution,
  SessionDirectTotals,
  TotalsLedger,
} from "./totals-storage.js";

const HISTORY_ROUTE = "oc-tps-history";
const HISTORY_MODE = "oc-tps.history";
const COMMAND_NAME = "oc-tps.history";
export const DETAILS_COMMAND_NAME = "oc-tps.details";
const QUOTA_COMMAND_NAME = "oc-tps.quota";
type QuotaClient = ReturnType<typeof createQuotaClient>;

type ObjectRecord = Record<string, unknown>;
function ownValue<Value>(dictionary: Readonly<Record<string, Value>> | undefined, key: string): Value | undefined {
  return dictionary && Object.prototype.hasOwnProperty.call(dictionary, key) ? dictionary[key] : undefined;
}
export type StreamName = "legacy" | "v2";
type SampleKind = "output" | "reasoning";
export type RecordQuality = HistoryRecordQuality;
const recordQualityByObject = new WeakMap<object, RecordQuality>();
// Observation facts are compact control metadata only. Shared activity owns all
// interval mathematics; canonical reload replaces matching optimistic facts.
type TuiActivity = {
  selection: TuiActivitySelection;
  projector: ActivityProjector; canonical: readonly ActivityRef[]; overlay: Map<string, ActivityEvent>;
  instanceID: string; sequence: number; known: Set<string>;
  candidates: Set<string>;
  runtimeEpochs: Map<string, string>;
  partialSessions: Set<string>;
  executions: Map<string, { instanceID: string; boundarySequence?: number; boundaryTime: number; frozen?: boolean }>;
  currentExecutions: Map<string, string>; scopes: Record<string, CompactScopeEvidence>; scopeKey: string;
  parents?: ReadonlyMap<string, string | null>;
  registry?: ScopeRegistry; registryRevision?: number; ledgerScopes?: TotalsLedger["sessionScopes"];
};
const tuiActivities = new WeakMap<RuntimeStore, TuiActivity>();
function tuiActivity(store: RuntimeStore): TuiActivity {
  let value = tuiActivities.get(store);
  if (!value) {
    const selection = new TuiActivitySelection(store);
    value = { selection, get projector() { return selection.projector; }, canonical: store.activityRefs, overlay: selection.overlay, instanceID: randomUUID(), sequence: 0,
      known: selection.known, candidates: new Set(), runtimeEpochs: new Map(), partialSessions: new Set(), executions: new Map(), currentExecutions: new Map(), scopes: Object.create(null), scopeKey: "" };
    tuiActivities.set(store, value);
    if (store.activityRefs.length) replaceActivityProjection(store, value);
  }
  if (value.canonical !== store.activityRefs) replaceActivityProjection(store, value);
  value.selection.patch();
  return value;
}
function replaceActivityProjection(store: RuntimeStore, value: TuiActivity): void {
  value.canonical = store.activityRefs;
  tuiReadModel(store).canonicalParents(parentFacts(store.activityRefs), true);
  value.selection.reset(store.activityRefs);
}
export function recordTuiActivityFact(store: RuntimeStore, input: ObjectRecord, event: CompatibleEvent = {}): boolean {
  if (store.disposed) return false;
  const value = tuiActivity(store);
  const executionID = readString(input.executionID ?? event.executionID);
  const sequence = readNumber(input.sourceSequence ?? event.sourceSequence ?? event.revision);
  const timestamp = readNumber(input.timestamp) ?? Date.now();
  let execution = executionID ? value.executions.get(executionID) : undefined;
  if (execution?.frozen) return false;
  const resume = input.kind === "lifecycle" && (input.state === "busy" || input.state === "retry")
    && timestamp >= observationRuntime(store).observedSince;
  // A post-gap positive control can resume the same execution in a fresh
  // observation. A late terminal from its old prefix cannot close that tail.
  if (execution && execution.instanceID !== value.instanceID && !resume) return false;
  if (!execution || execution.instanceID !== value.instanceID) execution = {
    instanceID: value.instanceID, boundarySequence: sequence, boundaryTime: timestamp,
  };
  else if (sequence !== undefined && execution.boundarySequence !== undefined
    ? sequence < execution.boundarySequence : timestamp < execution.boundaryTime) return false;
  const instanceID = execution.instanceID;
  // Adapter partial executions have no observed lifecycle start and cannot
  // manufacture busy time. Keep their proof in the adapter/canonical ledger,
  // not an ever-repaired live stream with no activity to project.
  if (input.kind !== "lifecycle" && executionID?.startsWith("partial:")) return false;
  if (input.kind === "lifecycle" && input.state === "busy" && executionID && !executionID.startsWith("partial:")
    && typeof input.sessionID === "string" && value.partialSessions.has(input.sessionID)) {
    const ends = new Map<string, number>();
    for (const fact of value.overlay.values()) if (fact.sessionID === input.sessionID && fact.instanceID === value.instanceID && fact.executionID?.startsWith("partial:")) {
      ends.set(fact.executionID, Math.max(ends.get(fact.executionID) ?? fact.timestamp, fact.timestamp));
    }
    for (const [id, fact] of value.overlay) if (fact.sessionID === input.sessionID && fact.instanceID === value.instanceID && fact.executionID && ends.has(fact.executionID)) {
      value.overlay.set(id, { ...fact, instanceEndedAt: ends.get(fact.executionID) });
      const partial = value.executions.get(fact.executionID); if (partial) partial.frozen = true;
    }
    value.partialSessions.delete(input.sessionID);
    // Refine a placeholder observation; never invent an idle or a span from
    // its last known prefix to the newly identified execution.
    for (const id of ends.keys()) value.selection.freeze(value.instanceID, undefined, id);
  }
  const sourceEventID = readString(input.sourceEventID) ?? readString(event.sourceEventID) ?? readString(event.id);
  const providedEventID = readString(input.eventID);
  const semantic = sourceEventID || providedEventID ? activitySemanticIdentity({ ...input, eventID: providedEventID, executionID,
    sourceEventID, timestamp: readNumber(input.timestamp ?? event.timestamp) }) : undefined;
  if (semantic && value.selection.hasLiveSemantic(semantic)) return false;
  const seq = value.sequence + 1;
  const fact = normalizeActivityEvent({ ...input, version: 2, instanceID, seq,
    observedAt: Date.now(), eventID: providedEventID ?? `tui:${instanceID}:${seq}`,
    sourceEventID: input.sourceEventID ?? event.sourceEventID ?? event.id,
    sourceSequence: input.sourceSequence ?? event.sourceSequence ?? event.revision });
  if (!fact) return false;
  if (executionID) value.executions.set(executionID, execution);
  if (fact.kind === "parent") tuiReadModel(store).observeParent(fact.sessionID, { parent: fact.parentSessionID || null, origin: "live", identity: fact.sourceEventID ?? fact.eventID,
    sourceEpoch: readString((event as ObjectRecord).sourceEpoch), sourceSequence: sequence });
  value.selection.patch();
  if (!value.selection.addLive(fact, semantic)) return false;
  value.sequence = seq;
  if (fact.kind === "lifecycle") {
    if (executionID?.startsWith("partial:") && (fact.state === "busy" || fact.state === "retry")) value.partialSessions.add(fact.sessionID);
    if (fact.state === "busy" || fact.state === "retry") value.candidates.add(fact.sessionID);
    else if (!value.projector.totals(fact.sessionID, { liveNow: Date.now(), trustedCurrentInstanceID: value.instanceID }).active) value.candidates.delete(fact.sessionID);
  }
  return true;
}
function disconnectTuiActivity(store: RuntimeStore): void {
  const value = tuiActivity(store);
  value.selection.freeze(value.instanceID);
  value.instanceID = randomUUID(); value.sequence = 0;
  value.currentExecutions.clear();
  value.candidates.clear();
  tuiReadModel(store).bindProof();
}
export function tuiActivityTimes(store: RuntimeStore, sessionID: string, now = Date.now()): ActivityTimes {
  const value = tuiActivity(store);
  return value.projector.totals(sessionID, { liveNow: now, trustedCurrentInstanceID: value.instanceID });
}
/** Structural, store-scoped test observation; no log or user-facing surface. */
export function tuiActivityDiagnostics(store: RuntimeStore) {
  const value = tuiActivity(store);
  return { ...value.selection.diagnostics(),
    archiveBytes: [...snapshotsFor(store).runs.values()].reduce((n, snapshot) => n + snapshot.archive.bytes, 0),
    archivePageDecodes: [...snapshotsFor(store).runs.values()].reduce((n, snapshot) => n + snapshot.archive.pageDecodes, 0),
    activeCandidates: value.candidates.size,
    compactContributions: [...store.sessionRuntime.values()].reduce((sum, runtime) => sum + (retiredContributions.get(runtime)?.size ?? 0), 0),
    activeResponses: store.active.size, optimisticResponses: store.optimistic.size,
    runtimeResponses: [...store.sessionRuntime.values()].reduce((sum, runtime) => sum + runtime.contributions.size + runtime.completedContributions.size, 0),
    progress: observationRuntime(store).metadata.progress.size };
}
const observationRuntimes = new WeakMap<RuntimeStore, { instanceID: string; metadata: ContentMetadataCache; liveAssistantMessages: Set<string>;
  observedSince: number; connected: boolean; taintedMessages: Set<string>; pendingTaints: Map<string, Set<string>> }>();
function observationRuntime(store: RuntimeStore) {
  let runtime = observationRuntimes.get(store);
  if (!runtime) {
    runtime = { instanceID: randomUUID(), metadata: createContentMetadataCache(), liveAssistantMessages: new Set<string>(),
      observedSince: Date.now(), connected: false, taintedMessages: new Set<string>(), pendingTaints: new Map() };
    observationRuntimes.set(store, runtime);
  }
  return runtime;
}
function knownCompletedMessage(store: RuntimeStore, messageID: string): boolean {
  return store.completedMessageIDs.has(messageID) || observationRuntime(store).metadata.completed.has(messageID)
    || ownValue(store.totalsLedger.settled, messageID) !== undefined || ownValue(store.totalsLedger.open, messageID)?.quality === "exact";
}
function knownNonAssistant(store: RuntimeStore, messageID: string): boolean {
  const role = observationRuntime(store).metadata.roles.get(messageID);
  return role !== undefined && role !== "assistant";
}

function scopeEligible(store: RuntimeStore, sessionID: string, messageID?: string): boolean {
  const model = tuiReadModel(store);
  return !(messageID && model.excluded(messageID)) && model.eligible(sessionID);
}
function scopedRecords(store: RuntimeStore, records: readonly HistoryRecord[]): HistoryRecord[] {
  return tuiReadModel(store).filter(records);
}
function observeAssistantScope(store: RuntimeStore, sessionID: string, messageID: string, info: ObjectRecord): CompactScopeEvidence {
  const previousRevision = store.sourceScopes.revision;
  const proof = store.sourceScopes.observeMessageMetadata(sessionID, info);
  if (proof.sourceScope === "magic-message" || proof.sourceScope === "magic-session") {
    store.messageScopes.set(messageID, mergeScopeEvidence(store.messageScopes.get(messageID), proof));
    tuiReadModel(store).noteProof(messageID);
  }
  if (previousRevision !== store.sourceScopes.revision && store.sourceScopes.isExcluded(sessionID)) refreshScopeProjection(store);
  else if (!scopeEligible(store, sessionID, messageID)) {
    // A local MC work identity is not a whole-session reclassification. Do not
    // replay the canonical activity log or scan all past responses for it.
    finalizeResponse(store, messageID, sessionID, store.active.get(messageID)?.responseEpoch, { authoritative: true });
    removeOptimisticRecord(store, messageID);
    const runtime = store.sessionRuntime.get(sessionID);
    runtime?.contributions.delete(messageID); runtime?.completedContributions.delete(messageID);
    completeContentMetadata(observationRuntime(store).metadata, messageID);
    store.records = store.records.filter((record) => record.messageID !== messageID);
    if (store.lastCompletedBySession.get(sessionID)?.record.messageID === messageID) store.lastCompletedBySession.delete(sessionID);
    store.bump();
  }
  return proof;
}

function refreshScopeProjection(store: RuntimeStore): void {
  store.records = scopedRecords(store, store.records);
  tuiReadModel(store).syncScopes();
  for (const state of [...store.active.values()]) if (!scopeEligible(store, state.sessionID, state.messageID)) {
    finalizeResponse(store, state.messageID, state.sessionID, state.responseEpoch, { authoritative: true });
  }
  for (const [id, last] of store.lastCompletedBySession) if (!scopeEligible(store, id, last.record.messageID)) store.lastCompletedBySession.delete(id);
  for (const run of store.taskRuns.values()) for (const id of run.activeSessions) if (!scopeEligible(store, id)) run.activeSessions.delete(id);
  retireCanonicalResponses(store);
  store.bump();
}
export function recordTuiPartMetadata(store: RuntimeStore, properties: ObjectRecord, event: CompatibleEvent = {}, receivedAt = Date.now()): void {
  const observations = observationRuntime(store);
  const part = asRecord(properties.part);
  const messageID = readString(part?.messageID);
  const sessionID = readString(part?.sessionID) ?? (messageID ? store.active.get(messageID)?.sessionID : undefined);
  if (sessionID && !scopeEligible(store, sessionID, messageID)) return;
  const active = messageID ? store.active.get(messageID) : undefined;
  if (active && part?.sessionID !== undefined && part.sessionID !== active.sessionID) return;
  cachePartSnapshot(observations.metadata, properties);
  if (part?.type === "step-start" && messageID) {
    noteStepIdentity(cachedContentProgress(observations.metadata, messageID), stepIdentity(properties, part));
  }
  if (!part || !messageID || knownCompletedMessage(store, messageID)) return;
  const state = store.active.get(messageID);
  if (!state) return;
  const signal = thinkingFirstResponseSignal(part, {
    messageID, sessionID: state.sessionID, role: observations.metadata.roles.get(messageID) ?? "unknown",
    start: state.startedAt, now: receivedAt,
    live: event.type === "message.part.updated" && observations.liveAssistantMessages.has(messageID) && !isReplayEvent(event, properties),
  });
  if (!signal) return;
  const previous = state.firstResponseAt;
  applyActiveTiming(state, applyFirstResponseSignal(activeTiming(state), signal));
  if (state.firstResponseAt !== previous) store.bump();
}

function stepIdentity(properties: ObjectRecord, part?: ObjectRecord): string | undefined {
  return readString(properties.stepID ?? properties.stepId ?? part?.stepID ?? part?.stepId
    ?? getPath(properties, "step.id") ?? part?.id ?? getPath(properties, "part.id") ?? properties.id);
}

function taintTuiState(store: RuntimeStore, state: ActiveState, reason: string): void {
  state.progress ??= cachedContentProgress(observationRuntime(store).metadata, state.messageID);
  taintContentProgress(state.progress, reason);
  observationRuntime(store).taintedMessages.add(state.messageID);
}

function bindTuiPendingTaints(store: RuntimeStore, state: ActiveState): void {
  const observations = observationRuntime(store);
  for (const reason of observations.pendingTaints.get(state.sessionID) ?? []) taintTuiState(store, state, reason);
  observations.pendingTaints.delete(state.sessionID);
}

/** Known disruptions are evidence; a quiet window alone is not a disconnect. */
export function recordTuiObservationLifecycle(store: RuntimeStore, type: string, properties: ObjectRecord, event: CompatibleEvent, receivedAt = Date.now()): void {
  const observations = observationRuntime(store);
  const transport = type === "server.connected" ? observations.connected
    : type === "server.instance.disposed" || (type.startsWith("workspace.") && /status|disposed|deleted/.test(type));
  if (type === "server.connected") observations.connected = true;
  if (transport) {
    disconnectTuiActivity(store);
    observations.observedSince = Math.max(observations.observedSince, receivedAt);
  }
  if (transport) for (const state of store.active.values()) {
    taintTuiState(store, state, "transport-disruption");
    observations.liveAssistantMessages.delete(state.messageID);
  }
  const info = eventInfo(properties, event);
  const status = statusName(properties.status ?? event.status ?? info?.status ?? info?.state)?.toLowerCase();
  const failure = status === "retry" || type === "session.next.retried" || type === "session.next.step.failed"
    || type === "session.error" || eventInfo(properties, event)?.error !== undefined;
  if (!failure) return;
  const sessionID = readSessionID(properties, event)
    ?? (type.startsWith("session.") && info?.role === undefined ? readString(info?.id) : undefined);
  // Session metadata's info.id is NOT a message ID. Only assistant info owns it.
  const messageID = readStringFrom([properties, event, info], ["messageID", "messageId", "message.id", "assistantMessageID", "assistantMessageId"])
    ?? (info?.role === "assistant" ? readString(info.id) : undefined);
  const reason = status === "retry" || type === "session.next.retried" ? "retry" : "failed";
  const states = [...store.active.values()].filter((state) => messageID ? state.messageID === messageID : state.sessionID === sessionID);
  if (messageID) observations.taintedMessages.add(messageID);
  for (const state of states) taintTuiState(store, state, reason);
  if (!messageID && !states.length && sessionID) {
    const pending = observations.pendingTaints.get(sessionID) ?? new Set<string>();
    pending.add(reason); observations.pendingTaints.set(sessionID, pending);
  }
}

function isReplayEvent(event: CompatibleEvent, properties: ObjectRecord): boolean {
  return event.replay === true || properties.replay === true
    || [event.source, properties.source].some((source) => source === "snapshot" || source === "history" || source === "reconnect");
}

function activeTiming(state: ActiveState): ResponseTiming {
  return { start: state.startedAt, firstToken: state.firstTokenAt, firstContent: state.firstContentAt,
    firstResponse: state.firstResponseAt, firstResponseSource: state.firstResponseSource,
    firstResponseTimeSource: state.firstResponseTimeSource, firstResponseEstimated: state.firstResponseEstimated };
}

function applyActiveTiming(state: ActiveState, time: ResponseTiming): void {
  state.firstTokenAt = time.firstToken;
  state.firstContentAt = time.firstContent;
  state.firstResponseAt = time.firstResponse;
  state.firstResponseSource = time.firstResponseSource;
  state.firstResponseTimeSource = time.firstResponseTimeSource;
  state.firstResponseEstimated = time.firstResponseEstimated;
}

// Same canonical payload fingerprint as the server, for cross-process replay
// confirmation. Timing/usage magnitudes are facts, not update versions.
function serializeCompletionFact(value: unknown, seen = new Set<unknown>()): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value !== "object") return JSON.stringify(String(value));
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  const result = Array.isArray(value)
    ? `[${value.map((entry) => serializeCompletionFact(entry, seen)).join(",")}]`
    : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${serializeCompletionFact((value as ObjectRecord)[key], seen)}`).join(",")}}`;
  seen.delete(value);
  return result;
}
type CompatibleEventType =
  | "message.part.delta"
  | "message.part.updated"
  | "session.next.tool.input.delta"
  | "session.next.text.delta"
  | "session.next.reasoning.delta"
  | "message.updated"
  | "session.next.step.started"
  | "session.next.step.ended"
  | "session.idle"
  | "session.status"
  | "session.next.retried"
  | "session.next.step.failed"
  | "session.error"
  | "session.abort"
  | "session.aborted"
  | "session.cancel"
  | "session.cancelled"
  | "session.stop"
  | "session.stopped"
  | "session.completed"
  | "session.created"
  | "session.updated"
  | "server.connected"
  | "server.instance.disposed"
  | "workspace.status"
  | "workspace.status.changed"
  | "workspace.disposed"
  | "workspace.deleted";

interface CompatibleEvent {
  type?: unknown;
  timestamp?: unknown;
  properties?: unknown;
  data?: unknown;
  event?: unknown;
  info?: unknown;
  [key: string]: unknown;
}

interface CompatibleEventOn {
  (type: CompatibleEventType, handler: (event: unknown) => void): () => void;
}

interface CandidateStream {
  hasData: boolean;
  samples: SpeedSample[];
}

export interface ActiveState {
  messageID: string;
  sessionID: string;
  startedAt: number;
  firstTokenAt?: number;
  firstContentAt?: number;
  firstResponseAt?: number;
  firstResponseSource?: "thinking" | "content";
  firstResponseTimeSource?: "part-start" | "arrival";
  firstResponseEstimated?: boolean;
  progress?: ContentProgress;
  observedFromStart?: boolean;
  model?: string;
  agent?: string;
  cost?: number;
  fallbackTokens: Partial<TokenCounts>;
  legacy: CandidateStream;
  v2: CandidateStream;
  selectedSource?: StreamName;
  responseEpoch?: number;
  ownerMessageID?: string;
}

export type SessionRunStatus = "idle" | "busy" | "retry";

interface RuntimeContribution {
  record: HistoryRecord;
  tokens: TokenCounts;
  cost: number;
  quality: RecordQuality;
  runEpoch: number;
}

export interface SessionRunSummary {
  runEpoch: number;
  tokens: TokenCounts;
  cost: number;
  responseCount: number;
  startedAt?: number;
  firstTokenAt?: number;
  completedAt?: number;
}

export interface SessionRuntime {
  status: SessionRunStatus;
  runEpoch: number;
  activeMessageID?: string;
  runStartedAt?: number;
  runFirstTokenAt?: number;
  runTotals: TokenCounts;
  runCost: number;
  runResponseCount: number;
  seenMessageIDs: Set<string>;
  lastRunSummary?: SessionRunSummary;
  contributions: Map<string, RuntimeContribution>;
  completedContributions: Map<string, RuntimeContribution>;
  runSummaries: Map<number, SessionRunSummary>;
}
type RetiredContribution = Pick<HistoryRecord, "sessionID" | "time" | "model" | "agent" | "tokens" | "cost"> & {
  runEpoch: number; update?: CompletionUpdate;
};
const retiredContributions = new WeakMap<SessionRuntime, Map<string, RetiredContribution>>();
function compactContribution(record: HistoryRecord, runEpoch: number): RetiredContribution {
  return { runEpoch, sessionID: record.sessionID, time: { ...record.time },
    model: record.model, agent: record.agent, tokens: record.tokens, cost: record.cost,
    update: (record as MeasuredHistoryRecord).update };
}

export type TaskSessionState = "busy" | "retry" | "idle" | "completed";

interface PendingTaskSession {
  state: TaskSessionState;
  timestamp: number;
}

interface TaskLifecycleEvent {
  state: TaskSessionState;
  timestamp: number;
  order?: number;
}
let legacyLifecycleOrder = 0;

interface RecordedLifecycleEvent {
  historyChanged: boolean;
  currentEpoch: boolean;
  currentChanged: boolean;
}

function lifecycleStateAt(
  events: readonly TaskLifecycleEvent[],
  timestamp: number,
): TaskSessionState | undefined {
  return events.filter((event) => event.timestamp <= timestamp).at(-1)?.state;
}

function mergeLifecycleEvents(
  left: readonly TaskLifecycleEvent[],
  right: readonly TaskLifecycleEvent[],
): TaskLifecycleEvent[] {
  const byTimestamp = new Map<number, TaskLifecycleEvent>();
  for (const event of [...left, ...right]) {
    const existing = byTimestamp.get(event.timestamp);
    if (!existing || (event.order ?? 0) >= (existing.order ?? 0)) {
      byTimestamp.set(event.timestamp, { ...event });
    }
  }
  return [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function sameLifecycleEvents(
  left: readonly TaskLifecycleEvent[],
  right: readonly TaskLifecycleEvent[],
): boolean {
  return left.length === right.length
    && left.every((event, index) => (
      event.timestamp === right[index]?.timestamp
      && event.state === right[index]?.state
    ));
}

function recordLifecycleFact(
  eventsBySession: Map<string, TaskLifecycleEvent[]>,
  sessionID: string,
  state: TaskSessionState,
  timestamp: number,
): boolean {
  const previous = eventsBySession.get(sessionID) ?? [];
  if (previous.find((event) => event.timestamp === timestamp)?.state === state) return false;
  const next = mergeLifecycleEvents(previous, [{ state, timestamp, order: ++legacyLifecycleOrder }]);
  if (sameLifecycleEvents(previous, next)) return false;
  eventsBySession.set(sessionID, next);
  return true;
}

function cloneLifecycleEventMap(
  eventsBySession: ReadonlyMap<string, readonly TaskLifecycleEvent[]>,
): Map<string, TaskLifecycleEvent[]> {
  return new Map(
    [...eventsBySession.entries()].map(([sessionID, events]) => [
      sessionID,
      events.map((event) => ({ ...event })),
    ]),
  );
}

function mergeLifecycleEventMaps(
  left: ReadonlyMap<string, readonly TaskLifecycleEvent[]>,
  right: ReadonlyMap<string, readonly TaskLifecycleEvent[]>,
): Map<string, TaskLifecycleEvent[]> {
  const merged = cloneLifecycleEventMap(left);
  for (const [sessionID, events] of right) {
    merged.set(sessionID, mergeLifecycleEvents(merged.get(sessionID) ?? [], events));
  }
  return merged;
}

function completeLifecycleHistoryForRun(run: TaskWallRun): Map<string, TaskLifecycleEvent[]> {
  return mergeLifecycleEventMaps(
    mergeLifecycleEventMaps(
      mergeLifecycleEventMaps(run.lifecycleHistory, run.lifecycleEvents),
      run.pendingLifecycleEvents,
    ),
    run.lastRunLifecycleEvents,
  );
}

function lifecycleHistorySignature(run: TaskWallRun): string {
  return JSON.stringify(
    [...completeLifecycleHistoryForRun(run).entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([sessionID, events]) => [
        sessionID,
        events.map((event) => [event.timestamp, event.state]),
      ]),
  );
}

function closeLifecycleHistoryAt(
  eventsBySession: ReadonlyMap<string, readonly TaskLifecycleEvent[]>,
  completedAt: number | undefined,
): Map<string, TaskLifecycleEvent[]> {
  const closed = cloneLifecycleEventMap(eventsBySession);
  if (completedAt === undefined || !Number.isFinite(completedAt)) return closed;
  for (const [sessionID, events] of closed) {
    const latest = events
      .filter((event) => event.timestamp <= completedAt)
      .at(-1);
    if (latest && activeTaskSessionState(latest.state) && latest.timestamp < completedAt) {
      recordLifecycleFact(closed, sessionID, "completed", completedAt);
    }
  }
  return closed;
}

export interface TaskActivityInterval {
  start: number;
  end: number;
}

function cloneIntervals(intervals: readonly TaskActivityInterval[]): TaskActivityInterval[] {
  return intervals.map((interval) => ({ ...interval }));
}

export interface TaskWallTimeSummary {
  runEpoch: number;
  startedAt: number;
  completedAt: number;
  wallTime: number;
}

export interface TaskWallRun {
  rootSessionID: string;
  phase: "idle" | "active";
  runEpoch: number;
  rootBusy: boolean;
  rootObserved: boolean;
  hasExplicitRootStart: boolean;
  runStartedAt?: number;
  participantSessions: Set<string>;
  activeSessions: Set<string>;
  sessionStates: Map<string, TaskSessionState>;
  lastActivityAt: Map<string, number>;
  pendingSessions: Map<string, PendingTaskSession>;
  pendingLifecycleEvents: Map<string, TaskLifecycleEvent[]>;
  lifecycleEvents: Map<string, TaskLifecycleEvent[]>;
  /** Complete lifecycle facts retained across completed epochs for late events. */
  lifecycleHistory: Map<string, TaskLifecycleEvent[]>;
  carriedIntervals: TaskActivityInterval[];
  activeIntervals: TaskActivityInterval[];
  activeElapsed: number;
  lastRunWallTime?: TaskWallTimeSummary;
  lastRunIntervals: TaskActivityInterval[];
  lastRunLifecycleEvents: Map<string, TaskLifecycleEvent[]>;
  lastRunCarriedIntervals: TaskActivityInterval[];
}

export interface LastCompletedSnapshot {
  record: HistoryRecord;
  rate: number;
  generated: number;
  ttft?: number;
  elapsed: number;
  runEpoch: number;
  estimated: boolean;
  available?: boolean;
  basis?: "generation" | "response";
  observationQuality?: ObservationQuality;
}

export interface TuiOptions {
  historyPath?: string;
  runsPath?: string;
  totalsPath?: string;
  maxRecords: number;
  bytesPerToken: number;
  enabled: boolean;
  keybinds?: BindingConfig;
}

export interface RuntimeStore {
  quota?: QuotaClient;
  sourceEpoch: number;
  sourceState: TuiSourceState;
  maxRecords: number;
  diskRecords: HistoryRecord[];
  records: HistoryRecord[];
  optimistic: Map<string, HistoryRecord>;
  optimisticQuality: Map<string, RecordQuality>;
  optimisticOrder: Map<string, number>;
  nextOptimisticOrder: number;
  active: Map<string, ActiveState>;
  completedMessageIDs: Set<string>;
  sessionRuntime: Map<string, SessionRuntime>;
  taskRuns: Map<string, TaskWallRun>;
  sessionParents: Map<string, string | null>;
  sourceScopes: ScopeRegistry;
  messageScopes: Map<string, CompactScopeEvidence>;
  totalsLedger: TotalsLedger;
  lastCompletedBySession: Map<string, LastCompletedSnapshot>;
  focusSessionID?: string;
  pulseExpanded: boolean;
  historyGeneration: number;
  activityRefs: ActivityRef[];
  activityEvents: ActivityEvent[];
  activityGeneration: number;
  revision: () => number;
  clockRevision: () => number;
  tick: () => void;
  bump: () => void;
  disposed: boolean;
  disposeSignals: () => void;
}

interface AggregateView {
  aggregate?: SessionAggregate;
  records: HistoryRecord[];
  totals?: TotalsRollup;
}

interface ChildRow {
  depth: number;
  sessionID: string;
  agents: string[];
  responseCount: number;
  generated: number;
  total: number;
  model: string;
}

function isRecord(value: unknown): value is ObjectRecord {
  return typeof value === "object" && value !== null;
}

function asRecord(value: unknown): ObjectRecord | undefined {
  return isRecord(value) ? value : undefined;
}

function getPath(source: ObjectRecord, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) => {
    return isRecord(value) ? value[key] : undefined;
  }, source);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readStringFrom(
  sources: readonly (ObjectRecord | undefined)[],
  keys: readonly string[],
): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = readString(getPath(source, key));
      if (value) return value;
    }
  }
  return undefined;
}

function readNumberFrom(
  sources: readonly (ObjectRecord | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = readNumber(getPath(source, key));
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function normalizeEvent(input: unknown): CompatibleEvent | undefined {
  const outer = asRecord(input);
  if (!outer) return undefined;
  if (typeof outer.type === "string") return outer;
  const nested = asRecord(outer.event) ?? asRecord(outer.payload);
  if (nested && typeof nested.type === "string") return nested;
  return outer;
}

function eventProperties(event: CompatibleEvent): ObjectRecord {
  return asRecord(event.properties) ?? asRecord(event.data) ?? {};
}

function eventType(event: CompatibleEvent): string {
  return readString(event.type) ?? "";
}

function eventTimestamp(event: CompatibleEvent, properties: ObjectRecord): number {
  return readNumberFrom([event, properties], ["timestamp", "time"]) ?? Date.now();
}

function eventInfo(
  properties: ObjectRecord,
  event: CompatibleEvent,
): ObjectRecord | undefined {
  return asRecord(properties.info)
    ?? asRecord(properties.message)
    ?? asRecord(event.info)
    ?? (typeof properties.role === "string" ? properties : undefined);
}

function readMessageID(...sources: ObjectRecord[]): string | undefined {
  return readStringFrom(sources, [
    "messageID",
    "messageId",
    "assistantMessageID",
    "assistantMessageId",
    "message.id",
    "id",
    "part.messageID",
  ]);
}

function readSessionID(
  properties: ObjectRecord,
  event: CompatibleEvent,
): string | undefined {
  const direct = readStringFrom([properties, event], [
    "sessionID",
    "sessionId",
    "session.id",
  ]);
  if (direct) return direct;
  return readStringFrom([
    asRecord(properties.info),
    asRecord(properties.session),
    asRecord(event.info),
    asRecord(event.session),
  ], ["id", "sessionID", "sessionId", "session.id"]);
}

function modelName(value: ObjectRecord | undefined): string | undefined {
  if (!value) return undefined;
  const direct = readString(value.model);
  if (direct) return direct;
  const model = asRecord(value.model);
  return readStringFrom([model], ["modelID", "modelId", "id", "name"])
    ?? readStringFrom([value], ["modelID", "modelId"]);
}

function tokenFields(value: unknown): Partial<TokenCounts> {
  const input = asRecord(value);
  const source = asRecord(input?.tokens)
    ?? asRecord(input?.usage)
    ?? asRecord(input?.tokenUsage)
    ?? input;
  if (!source) return {};
  const normalized = normalizeTokenCounts(source);
  const fields: Partial<TokenCounts> = {};
  const inputDetails = asRecord(source.inputTokenDetails);
  const outputDetails = asRecord(source.outputTokenDetails);
  const rawInput = readNumber(source.inputTokens)
    ?? readNumber(source.promptTokens);
  const uncachedInput = readNumber(source.noCacheTokens)
    ?? readNumber(inputDetails?.noCacheTokens)
    ?? readNumber(inputDetails?.noCacheInputTokens);
  const rawOutput = readNumber(source.outputTokens)
    ?? readNumber(source.completionTokens);
  const textOutput = readNumber(outputDetails?.textTokens)
    ?? readNumber(outputDetails?.text)
    ?? readNumber(outputDetails?.outputTokens);
  const hasInput = readNumber(source.input) !== undefined
    || rawInput !== undefined
    || uncachedInput !== undefined
    || readNumber(source.cacheReadTokens) !== undefined
    || readNumber(source.cacheWriteTokens) !== undefined
    || readNumber(source.cache_read) !== undefined
    || readNumber(source.cache_write) !== undefined
    || readNumber(inputDetails?.cacheReadTokens) !== undefined
    || readNumber(inputDetails?.cacheWriteTokens) !== undefined
    || readNumber(inputDetails?.cacheRead) !== undefined
    || readNumber(inputDetails?.cacheWrite) !== undefined;
  const hasOutput = readNumber(source.output) !== undefined
    || rawOutput !== undefined
    || textOutput !== undefined
    || readNumber(source.reasoning) !== undefined
    || readNumber(outputDetails?.reasoningTokens) !== undefined
    || readNumber(outputDetails?.reasoning) !== undefined;
  const hasReasoning = readNumber(source.reasoning) !== undefined
    || readNumber(source.reasoningTokens) !== undefined
    || readNumber(outputDetails?.reasoningTokens) !== undefined
    || readNumber(outputDetails?.reasoning) !== undefined;
  if (hasInput) {
    fields.input = uncachedInput !== undefined
      ? Math.max(0, uncachedInput)
      : normalized.input;
  }
  if (hasOutput) {
    fields.output = textOutput !== undefined
      ? Math.max(0, textOutput)
      : rawOutput !== undefined && normalized.reasoning > 0
        ? Math.max(0, rawOutput - normalized.reasoning)
        : normalized.output;
  }
  if (hasReasoning) fields.reasoning = normalized.reasoning;
  const cache = asRecord(source.cache);
  if (
    readNumber(source.cacheRead) !== undefined
    || readNumber(source.cacheReadTokens) !== undefined
    || readNumber(source.cachedInputTokens) !== undefined
    || readNumber(source.cache_read) !== undefined
    || readNumber(inputDetails?.cacheReadTokens) !== undefined
    || readNumber(inputDetails?.cacheRead) !== undefined
    || readNumber(cache?.read) !== undefined
  ) {
    fields.cacheRead = normalized.cacheRead;
  }
  if (
    readNumber(source.cacheWrite) !== undefined
    || readNumber(source.cacheWriteTokens) !== undefined
    || readNumber(source.cache_write) !== undefined
    || readNumber(inputDetails?.cacheWriteTokens) !== undefined
    || readNumber(inputDetails?.cacheWrite) !== undefined
    || readNumber(cache?.write) !== undefined
  ) {
    fields.cacheWrite = normalized.cacheWrite;
  }
  return fields;
}

function mergeTokenFields(
  left: Partial<TokenCounts>,
  right: Partial<TokenCounts>,
): Partial<TokenCounts> {
  const merged = { ...left };
  for (const key of ["input", "output", "reasoning"] as const) {
    if (right[key] !== undefined) merged[key] = right[key];
  }
  for (const key of ["cacheRead", "cacheWrite"] as const) {
    if (right[key] !== undefined) {
      merged[key] = Math.max(merged[key] ?? 0, right[key]);
    }
  }
  return merged;
}

function pendingKey(sessionID: string): string {
  return `__pending__:${sessionID}`;
}

export function createSessionRuntime(): SessionRuntime {
  return {
    status: "idle",
    runEpoch: 0,
    runTotals: emptyTokenCounts(),
    runCost: 0,
    runResponseCount: 0,
    seenMessageIDs: new Set<string>(),
    contributions: new Map<string, RuntimeContribution>(),
    completedContributions: new Map<string, RuntimeContribution>(),
    runSummaries: new Map<number, SessionRunSummary>(),
  };
}

export function createTaskWallRun(rootSessionID: string): TaskWallRun {
  return {
    rootSessionID,
    phase: "idle",
    runEpoch: 0,
    rootBusy: false,
    rootObserved: false,
    hasExplicitRootStart: false,
    participantSessions: new Set<string>(),
    activeSessions: new Set<string>(),
    sessionStates: new Map<string, TaskSessionState>(),
    lastActivityAt: new Map<string, number>(),
    pendingSessions: new Map<string, PendingTaskSession>(),
    pendingLifecycleEvents: new Map<string, TaskLifecycleEvent[]>(),
    lifecycleEvents: new Map<string, TaskLifecycleEvent[]>(),
    lifecycleHistory: new Map<string, TaskLifecycleEvent[]>(),
    carriedIntervals: [],
    activeIntervals: [],
    activeElapsed: 0,
    lastRunIntervals: [],
    lastRunLifecycleEvents: new Map<string, TaskLifecycleEvent[]>(),
    lastRunCarriedIntervals: [],
  };
}

function clearTaskRunParticipants(run: TaskWallRun): void {
  run.participantSessions.clear();
  run.activeSessions.clear();
  run.sessionStates.clear();
  run.lastActivityAt.clear();
}

function clearTaskRunCycle(run: TaskWallRun): void {
  run.lifecycleEvents.clear();
  run.pendingLifecycleEvents.clear();
  run.activeIntervals = [];
  run.activeElapsed = 0;
}

function mergeIntervals(
  left: readonly TaskActivityInterval[],
  right: readonly TaskActivityInterval[] = [],
): TaskActivityInterval[] {
  return [...left, ...right]
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .reduce<TaskActivityInterval[]>((merged, interval) => {
      const previous = merged.at(-1);
      if (previous && interval.start <= previous.end) {
        previous.end = Math.max(previous.end, interval.end);
      } else {
        merged.push({ ...interval });
      }
      return merged;
    }, []);
}

function intervalElapsed(intervals: readonly TaskActivityInterval[]): number {
  return intervals.reduce((total, interval) => total + interval.end - interval.start, 0);
}

function recordLifecycleEvent(
  run: TaskWallRun,
  sessionID: string,
  state: TaskSessionState,
  timestamp: number,
): RecordedLifecycleEvent {
  const currentEpoch = run.phase === "active"
    && lifecycleFactBelongsToCurrentEpoch(run, timestamp);
  const target = run.phase === "active"
    ? (currentEpoch ? run.lifecycleEvents : undefined)
    : run.pendingLifecycleEvents;
  const historyChanged = recordLifecycleFact(run.lifecycleHistory, sessionID, state, timestamp);
  const currentChanged = target !== undefined && currentEpoch
    ? recordLifecycleFact(target, sessionID, state, timestamp)
    : false;
  return { historyChanged, currentEpoch, currentChanged };
}

function lifecycleFactBelongsToCurrentEpoch(run: TaskWallRun, timestamp: number): boolean {
  if (run.phase !== "active") return false;
  // Once a task has completed, that completion timestamp is the exclusive
  // lower boundary for the next active epoch. Facts before it are historical
  // corrections and must not mutate current participant state.
  const previousCompletion = run.lastRunWallTime?.completedAt;
  return previousCompletion === undefined || timestamp >= previousCompletion;
}

function rebuildActiveIntervals(run: TaskWallRun, through?: number): void {
  const completeHistory = completeLifecycleHistoryForRun(run);
  const hasLifecycleFacts = [...completeHistory.values()].some((events) => events.length > 0);
  if (!hasLifecycleFacts) {
    run.activeIntervals = cloneIntervals(run.carriedIntervals);
    run.activeElapsed = intervalElapsed(run.activeIntervals);
    return;
  }
  run.lifecycleHistory = completeHistory;
  // Lifecycle facts are authoritative. Carry is only a compatibility snapshot
  // of closed history and must not be unioned with a corrected full replay.
  run.carriedIntervals = cloneIntervals(lifecycleIntervals(completeHistory));
  const intervals = lifecycleIntervals(completeHistory, through);
  run.activeIntervals = intervals;
  run.activeElapsed = intervalElapsed(intervals);
}

function lifecycleIntervals(
  lifecycleEvents: ReadonlyMap<string, readonly TaskLifecycleEvent[]>,
  through?: number,
): TaskActivityInterval[] {
  const boundedLifecycleEvents = through === undefined || !Number.isFinite(through)
    ? lifecycleEvents
    : new Map(
      [...lifecycleEvents.entries()].map(([sessionID, events]) => [
        sessionID,
        events.filter((event) => event.timestamp <= through),
      ]),
    );
  const points = [...boundedLifecycleEvents.values()]
    .flatMap((events) => events.map((event) => event.timestamp))
    .sort((left, right) => left - right);
  if (through !== undefined && Number.isFinite(through)) points.push(through);
  points.sort((left, right) => left - right);
  const uniquePoints = [...new Set(points)];
  const computedIntervals: TaskActivityInterval[] = [];
  for (let index = 0; index < uniquePoints.length; index += 1) {
    const start = uniquePoints[index];
    const end = uniquePoints[index + 1];
    if (end === undefined || end <= start) continue;
    const active = [...boundedLifecycleEvents.values()].some((events) => (
      activeTaskSessionState(lifecycleStateAt(events, start))
    ));
    if (!active) continue;
    const previous = computedIntervals.at(-1);
    if (previous?.end === start) previous.end = end;
    else computedIntervals.push({ start, end });
  }
  return computedIntervals;
}

function earliestActiveTimestamp(run: TaskWallRun): number | undefined {
  const timestamps = [...run.lifecycleEvents.values()]
    .flatMap((events) => events)
    .filter((event) => activeTaskSessionState(event.state))
    .map((event) => event.timestamp);
  return timestamps.length > 0 ? Math.min(...timestamps) : undefined;
}

function activeTaskSessionState(state: TaskSessionState | undefined): boolean {
  return state === "busy" || state === "retry";
}

function startTaskWallRun(
  run: TaskWallRun,
  timestamp: number,
  explicitRootStart: boolean,
): void {
  const pendingLifecycle = new Map<string, TaskLifecycleEvent[]>();
  for (const [sessionID, events] of run.pendingLifecycleEvents) {
    pendingLifecycle.set(sessionID, events.map((event) => ({ ...event })));
  }
  run.phase = "active";
  run.runEpoch += 1;
  run.runStartedAt = timestamp;
  run.rootBusy = explicitRootStart;
  run.rootObserved = explicitRootStart;
  run.hasExplicitRootStart = explicitRootStart;
  clearTaskRunParticipants(run);
  clearTaskRunCycle(run);
  run.runStartedAt = timestamp;
  run.activeIntervals = [];
  run.activeElapsed = 0;
  run.lifecycleEvents = pendingLifecycle;
  run.pendingLifecycleEvents.clear();
  run.pendingSessions.forEach((pending, sessionID) => {
    if (!run.lifecycleEvents.has(sessionID)) {
      run.lifecycleEvents.set(sessionID, [{ ...pending }]);
    }
  });
  for (const [sessionID, events] of pendingLifecycle) {
    const latest = events.at(-1);
    if (!latest) continue;
    run.participantSessions.add(sessionID);
    run.sessionStates.set(sessionID, latest.state);
    run.lastActivityAt.set(sessionID, Math.max(...events.map((event) => event.timestamp)));
    if (activeTaskSessionState(latest.state)) run.activeSessions.add(sessionID);
  }
  run.pendingSessions.clear();
  if (explicitRootStart) {
    run.participantSessions.add(run.rootSessionID);
    run.activeSessions.add(run.rootSessionID);
    run.sessionStates.set(run.rootSessionID, "busy");
    run.lastActivityAt.set(run.rootSessionID, timestamp);
    recordLifecycleEvent(run, run.rootSessionID, "busy", timestamp);
  }
  const carriedStart = run.carriedIntervals.length > 0
    ? Math.min(...run.carriedIntervals.map((interval) => interval.start))
    : undefined;
  const currentStart = earliestActiveTimestamp(run);
  run.runStartedAt = Math.min(
    carriedStart ?? timestamp,
    currentStart ?? timestamp,
  );
  rebuildActiveIntervals(run);
}

function recordTaskSessionActivity(
  run: TaskWallRun,
  sessionID: string,
  state: TaskSessionState,
  timestamp: number,
): boolean {
  const recorded = recordLifecycleEvent(run, sessionID, state, timestamp);
  if (!recorded.currentEpoch) {
    if (recorded.historyChanged) rebuildActiveIntervals(run);
    return false;
  }
  run.participantSessions.add(sessionID);
  if (!recorded.currentChanged) return recorded.historyChanged;
  const events = run.lifecycleEvents.get(sessionID) ?? [];
  const latest = events.at(-1);
  if (!latest) return false;
  run.sessionStates.set(sessionID, latest.state);
  const previous = run.lastActivityAt.get(sessionID);
  run.lastActivityAt.set(
    sessionID,
    previous === undefined ? latest.timestamp : Math.max(previous, latest.timestamp),
  );
  const currentState = run.sessionStates.get(sessionID);
  if (activeTaskSessionState(currentState)) run.activeSessions.add(sessionID);
  else run.activeSessions.delete(sessionID);
  if (sessionID === run.rootSessionID) {
    run.rootObserved = true;
    run.rootBusy = activeTaskSessionState(currentState);
  }
  rebuildActiveIntervals(run);
  return true;
}

function finishTaskWallRun(
  run: TaskWallRun,
  timestamp: number,
): TaskWallTimeSummary | undefined {
  if (run.phase !== "active" || run.activeSessions.size > 0) return undefined;
  const activityEnd = Math.max(timestamp, ...run.lastActivityAt.values());
  const completeHistory = completeLifecycleHistoryForRun(run);
  run.lifecycleHistory = completeHistory;
  const completedIntervals = lifecycleIntervals(completeHistory, activityEnd);
  const completedActiveElapsed = intervalElapsed(completedIntervals);
  const cumulativeStart = completedIntervals.length > 0
    ? Math.min(...completedIntervals.map((interval) => interval.start))
    : run.runStartedAt ?? timestamp;
  const summary: TaskWallTimeSummary = {
    runEpoch: run.runEpoch,
    startedAt: cumulativeStart,
    completedAt: activityEnd,
    wallTime: Math.max(0, completedActiveElapsed),
  };
  run.lastRunIntervals = completedIntervals;
  run.lastRunLifecycleEvents = cloneLifecycleEventMap(completeHistory);
  run.lastRunCarriedIntervals = cloneIntervals(completedIntervals);
  run.lastRunWallTime = summary;
  run.phase = "idle";
  run.rootBusy = false;
  run.rootObserved = false;
  run.hasExplicitRootStart = false;
  run.runStartedAt = undefined;
  clearTaskRunParticipants(run);
  run.lifecycleEvents.clear();
  run.pendingLifecycleEvents.clear();
  run.carriedIntervals = cloneIntervals(completedIntervals);
  run.activeIntervals = [];
  run.activeElapsed = 0;
  return summary;
}

function patchCompletedTaskWallRun(
  run: TaskWallRun,
  sessionID: string,
  state: TaskSessionState,
  timestamp: number,
): boolean {
  if (!run.lastRunWallTime || timestamp >= run.lastRunWallTime.completedAt) return false;
  if (!recordLifecycleFact(run.lifecycleHistory, sessionID, state, timestamp)) return false;
  const completeHistory = completeLifecycleHistoryForRun(run);
  run.lifecycleHistory = completeHistory;
  const correctedIntervals = lifecycleIntervals(
    completeHistory,
    run.lastRunWallTime.completedAt,
  );
  run.lastRunIntervals = mergeIntervals(correctedIntervals);
  run.lastRunWallTime = {
    ...run.lastRunWallTime,
    startedAt: Math.min(
      run.lastRunWallTime.startedAt,
      ...run.lastRunIntervals.map((interval) => interval.start),
    ),
    wallTime: intervalElapsed(run.lastRunIntervals),
  };
  // A late event corrects the finished epoch. Keep the cumulative carry and
  // all persisted-in-memory summaries on the same corrected interval union
  // so a subsequent epoch cannot resurrect stale time.
  run.carriedIntervals = cloneIntervals(run.lastRunIntervals);
  run.lastRunCarriedIntervals = cloneIntervals(run.lastRunIntervals);
  run.lastRunLifecycleEvents = cloneLifecycleEventMap(completeHistory);
  return true;
}

export function transitionTaskWallRun(
  run: TaskWallRun,
  sessionID: string,
  state: TaskSessionState,
  timestamp: number,
): TaskWallTimeSummary | undefined {
  const isRoot = sessionID === run.rootSessionID;
  const startsRootRun = isRoot && activeTaskSessionState(state);
  if (run.phase === "idle") {
    if (run.lastRunWallTime && timestamp < run.lastRunWallTime.completedAt) {
      patchCompletedTaskWallRun(run, sessionID, state, timestamp);
      return undefined;
    }
    if (activeTaskSessionState(state)) {
      startTaskWallRun(run, timestamp, startsRootRun);
    } else {
      recordLifecycleEvent(run, sessionID, state, timestamp);
      run.pendingSessions.set(sessionID, { state, timestamp });
      return undefined;
    }
  } else if (startsRootRun && !run.hasExplicitRootStart) {
    run.runStartedAt = Math.min(run.runStartedAt ?? timestamp, timestamp);
    run.hasExplicitRootStart = true;
  }
  const accepted = recordTaskSessionActivity(run, sessionID, state, timestamp);
  if (accepted && activeTaskSessionState(state)) run.runStartedAt = Math.min(run.runStartedAt ?? timestamp, timestamp);
  return finishTaskWallRun(run, timestamp);
}

export function noteTaskRunRecord(
  run: TaskWallRun,
  sessionID: string,
  startedAt: number | undefined,
  completedAt: number | undefined,
): TaskWallTimeSummary | undefined {
  // A message completion only finalizes message/token accounting. The task
  // run remains active until the participant emits its lifecycle idle or
  // terminal state.
  void run;
  void sessionID;
  void startedAt;
  void completedAt;
  return undefined;
}

function startSessionRun(
  runtime: SessionRuntime,
  timestamp: number,
  status: Exclude<SessionRunStatus, "idle"> = "busy",
): void {
  for (const [messageID, contribution] of runtime.contributions) {
    runtime.completedContributions.set(messageID, contribution);
  }
  runtime.runEpoch += 1;
  runtime.status = status;
  runtime.activeMessageID = undefined;
  runtime.runStartedAt = timestamp;
  runtime.runFirstTokenAt = undefined;
  runtime.runTotals = emptyTokenCounts();
  runtime.runCost = 0;
  runtime.runResponseCount = 0;
  runtime.seenMessageIDs.clear();
  runtime.contributions.clear();
}

export function transitionSessionRuntime(
  runtime: SessionRuntime,
  status: SessionRunStatus,
  timestamp: number,
): boolean {
  if (status === "idle") {
    if (runtime.status === "idle" && runtime.activeMessageID === undefined) return false;
    runtime.status = "idle";
    return true;
  }
  if (runtime.status === "idle") {
    startSessionRun(runtime, timestamp, status);
  } else {
    runtime.status = status;
  }
  runtime.runStartedAt = runtime.runStartedAt === undefined
    ? timestamp
    : Math.min(runtime.runStartedAt, timestamp);
  return true;
}

export function freezeSessionRun(
  runtime: SessionRuntime,
  timestamp: number,
): SessionRunSummary | undefined {
  if (runtime.status === "idle") return undefined;
  const summary: SessionRunSummary = {
    runEpoch: runtime.runEpoch,
    tokens: { ...runtime.runTotals },
    cost: runtime.runCost,
    responseCount: runtime.runResponseCount,
    ...(runtime.runStartedAt !== undefined ? { startedAt: runtime.runStartedAt } : {}),
    ...(runtime.runFirstTokenAt !== undefined ? { firstTokenAt: runtime.runFirstTokenAt } : {}),
    completedAt: timestamp,
  };
  runtime.lastRunSummary = summary;
  runtime.runSummaries.set(runtime.runEpoch, summary);
  for (const [messageID, contribution] of runtime.contributions) {
    if (contribution.runEpoch === runtime.runEpoch) {
      runtime.completedContributions.set(messageID, contribution);
    }
  }
  runtime.status = "idle";
  runtime.activeMessageID = undefined;
  return summary;
}

function ensureSessionRun(
  store: RuntimeStore,
  sessionID: string,
  timestamp: number,
): SessionRuntime {
  const runtime = getSessionRuntime(store, sessionID);
  if (runtime.status === "idle") startSessionRun(runtime, timestamp);
  runtime.status = "busy";
  runtime.runStartedAt = runtime.runStartedAt === undefined
    ? timestamp
    : Math.min(runtime.runStartedAt, timestamp);
  return runtime;
}

function getSessionRuntime(store: RuntimeStore, sessionID: string): SessionRuntime {
  const existing = store.sessionRuntime.get(sessionID);
  if (existing) return existing;
  const runtime = createSessionRuntime();
  store.sessionRuntime.set(sessionID, runtime);
  return runtime;
}

export function createActiveState(
  messageID: string,
  sessionID: string,
  timestamp: number,
): ActiveState {
  return {
    messageID,
    sessionID,
    startedAt: timestamp,
    fallbackTokens: {},
    legacy: { hasData: false, samples: [] },
    v2: { hasData: false, samples: [] },
  };
}

export function lockStreamSource(
  selected: StreamName | undefined,
  incoming: StreamName,
): StreamName {
  return selected ?? incoming;
}

function getOrCreateActiveState(
  active: Map<string, ActiveState>,
  messageID: string | undefined,
  sessionID: string,
  timestamp: number,
): ActiveState {
  const direct = messageID ? active.get(messageID) : undefined;
  const pendingID = pendingKey(sessionID);
  const pending = active.get(pendingID);
  const ownedPending = pending?.ownerMessageID === messageID ? pending : undefined;
  const state = direct ?? ownedPending ?? createActiveState(messageID ?? pendingID, sessionID, timestamp);
  if (direct && ownedPending && direct !== ownedPending && direct.responseEpoch === ownedPending.responseEpoch) {
    direct.progress = mergeContentProgress(direct.progress, ownedPending.progress);
    direct.fallbackTokens = mergeTokenFields(direct.fallbackTokens, ownedPending.fallbackTokens);
    for (const source of ["legacy", "v2"] as const) {
      direct[source].hasData ||= ownedPending[source].hasData;
      direct[source].samples.push(...ownedPending[source].samples);
    }
  }
  if (messageID) state.messageID = messageID;
  if (messageID && ownedPending) active.delete(pendingID);
  return state;
}

export function takeActiveState(
  active: Map<string, ActiveState>,
  messageID: string,
  sessionID: string,
): ActiveState | undefined {
  const direct = active.get(messageID);
  const pendingID = pendingKey(sessionID);
  const pending = active.get(pendingID);
  const state = direct ?? (pending?.ownerMessageID === messageID ? pending : undefined);
  if (!state || state.sessionID !== sessionID) return undefined;
  active.delete(messageID);
  if (pending?.ownerMessageID === messageID && (state.responseEpoch === undefined || pending.responseEpoch === state.responseEpoch)) active.delete(pendingID);
  state.messageID = messageID;
  return state;
}

function ownedMessageID(store: RuntimeStore, sessionID: string): string | undefined {
  const id = store.sessionRuntime.get(sessionID)?.activeMessageID;
  return id && observationRuntime(store).liveAssistantMessages.has(id) && !knownCompletedMessage(store, id) ? id : undefined;
}

/** Completion is a lifecycle fact, independent of whether its usage correction wins. */
export function finalizeResponse(store: RuntimeStore, messageID: string, sessionID: string, epoch: number | undefined,
  completionFact: { completedAt?: number; authoritative: boolean }): ActiveState | undefined {
  if (!completionFact.authoritative) return undefined;
  const runtime = store.sessionRuntime.get(sessionID);
  const direct = store.active.get(messageID);
  if (direct && (direct.sessionID !== sessionID || (epoch !== undefined && direct.responseEpoch !== epoch))) return undefined;
  const pendingID = pendingKey(sessionID);
  const pending = store.active.get(pendingID);
  const ownedPending = pending?.sessionID === sessionID && pending.ownerMessageID === messageID
    && (epoch === undefined || pending.responseEpoch === epoch) ? pending : undefined;
  const state = direct ?? ownedPending;
  if (direct && ownedPending && direct !== ownedPending && direct.responseEpoch === ownedPending.responseEpoch) {
    getOrCreateActiveState(store.active, messageID, sessionID, direct.startedAt);
  }
  if (state) state.messageID = messageID;
  const sameCurrent = runtime?.activeMessageID === messageID && (epoch === undefined || runtime.runEpoch === epoch);
  if (state) store.active.delete(messageID);
  if (pending?.sessionID === sessionID && (pending.ownerMessageID === messageID || (sameCurrent && pending.ownerMessageID === undefined))
    && (epoch === undefined || pending.responseEpoch === undefined || pending.responseEpoch === epoch)) store.active.delete(pendingID);
  if (sameCurrent) runtime!.activeMessageID = undefined;
  store.completedMessageIDs.add(messageID);
  const observations = observationRuntime(store);
  observations.metadata.completed.add(messageID);
  observations.liveAssistantMessages.delete(messageID);
  if (state || sameCurrent || (pending && !store.active.has(pendingID))) store.bump();
  return state;
}

export function selectedSamples(state: ActiveState | undefined): SpeedSample[] {
  if (!state) return [];
  if (state.selectedSource === "v2") return [...state.v2.samples];
  if (state.selectedSource === "legacy") return [...state.legacy.samples];
  return state.v2.hasData ? [...state.v2.samples] : [...state.legacy.samples];
}

// Keep live estimates source-locked; only final calibration gives v2 its priority.
export function finalSamples(state: ActiveState | undefined): SpeedSample[] {
  if (!state) return [];
  return state.v2.hasData ? [...state.v2.samples] : selectedSamples(state);
}

function estimateActiveTokens(
  state: ActiveState | undefined,
  bytesPerToken: number,
): TokenCounts {
  const result = emptyTokenCounts();
  const samples = selectedSamples(state);
  for (const sample of samples) {
    const tokens = Math.max(0, sample.estimatedTokens ?? sample.tokens);
    if (sample.kind === "reasoning") result.reasoning += tokens;
    else result.output += tokens;
  }
  if (state && samples.length === 0) {
    const source = state.selectedSource === "v2" ? state.v2 : state.legacy;
    for (const sample of source.samples) {
      result.output += bytesToTokens(sample.bytes ?? 0, bytesPerToken);
    }
  }
  return result;
}

function exactOrFallback(
  exact: number | undefined,
  fallback: number | undefined,
  estimate: number,
): number {
  return exact ?? fallback ?? Math.max(0, Math.round(estimate));
}

function isCompleted(
  info: ObjectRecord,
  properties: ObjectRecord,
  event: CompatibleEvent,
): boolean {
  const values = [info.completed, properties.completed, event.completed];
  if (values.some((value) => value === true || value === "completed")) return true;
  const status = info.status ?? properties.status ?? event.status;
  if (status === "completed" || (isRecord(status) && status.type === "completed")) return true;
  const time = asRecord(info.time);
  return readNumber(time?.end) !== undefined || readNumber(time?.completed) !== undefined;
}

function terminalStatus(value: unknown): boolean {
  if (value === "idle" || value === "completed" || value === "error") return true;
  if (value === "failed" || value === "aborted" || value === "cancelled" || value === "stopped") return true;
  if (!isRecord(value)) return false;
  return terminalStatus(value.type) || terminalStatus(value.status);
}

function statusName(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  return readString(value.type) ?? readString(value.status);
}

function infoTimeValue(
  info: ObjectRecord | undefined,
  keys: readonly string[],
): number | undefined {
  return readNumberFrom([asRecord(info?.time), info], keys);
}

function makeHistoryRecord(input: {
  messageID: string;
  sessionID: string;
  parentSessionID?: string;
  model?: string;
  agent?: string;
  cost: number;
  tokens: TokenCounts;
  samples: SpeedSample[];
  state?: ActiveState;
  info?: ObjectRecord;
  completedAt: number;
  quality?: RecordQuality;
}): HistoryRecord {
  const start = infoTimeValue(input.info, ["start", "created"])
    ?? input.state?.startedAt
    ?? input.completedAt;
  const completed = infoTimeValue(input.info, ["end", "completed"])
    ?? input.completedAt;
  const firstToken = earliestFirstOutput(start, completed, infoTimeValue(input.info, ["firstToken", "firstTokenAt"]), input.state?.firstTokenAt);
  let timing: ResponseTiming = { start, completed, duration: Math.max(0, completed - start),
    ...(firstToken !== undefined ? { firstToken, firstContent: firstToken } : {}) };
  if (input.state?.firstResponseAt !== undefined) {
    timing = applyFirstResponseSignal(timing, { timestamp: input.state.firstResponseAt,
      source: input.state.firstResponseSource ?? "content", timeSource: input.state.firstResponseTimeSource ?? "arrival",
      estimated: input.state.firstResponseEstimated ?? true });
  }
  const ttft = timeToFirstToken({ time: timing });
  const duration = Math.max(0, completed - start);
  const agent = normalizeAgentName(input.agent);
  const record: HistoryRecord = {
    version: HISTORY_VERSION,
    messageID: input.messageID,
    sessionID: input.sessionID,
    ...(input.parentSessionID ? { parentSessionID: input.parentSessionID } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(agent ? { agent } : {}),
    tokens: input.tokens,
    cost: Math.max(0, Number.isFinite(input.cost) ? input.cost : 0),
    time: {
      ...timing,
      ...(ttft !== undefined ? { ttft } : {}),
      duration,
    },
    samples: input.samples,
    quality: input.quality ?? "exact",
  };
  recordQualityByObject.set(record, input.quality ?? "exact");
  record.speed = measureRecordSpeed(record, contentSpeedObservations(record, input.state?.progress, input.state?.firstTokenAt,
    input.quality === "exact", infoTimeValue(input.info, ["start", "created"]) !== undefined && infoTimeValue(input.info, ["end", "completed"]) !== undefined,
    tokenFields(input.info?.tokens).reasoning !== undefined));
  return record;
}

export function makeTokens(
  info: ObjectRecord | undefined,
  state: ActiveState | undefined,
  bytesPerToken: number,
): TokenCounts {
  const exact = tokenFields(info);
  const fallback = state?.fallbackTokens ?? {};
  const estimate = estimateActiveTokens(state, bytesPerToken);
  const cacheRead = exact.cacheRead ?? fallback.cacheRead ?? 0;
  const cacheWrite = exact.cacheWrite ?? fallback.cacheWrite ?? 0;
  return {
    input: exactOrFallback(exact.input, fallback.input, estimate.input),
    output: exactOrFallback(exact.output, fallback.output, estimate.output),
    reasoning: exactOrFallback(exact.reasoning, fallback.reasoning, estimate.reasoning),
    cacheRead,
    cacheWrite,
  };
}

function replaceTokenContribution(
  total: TokenCounts,
  previous: TokenCounts,
  next: TokenCounts,
): TokenCounts {
  return {
    input: Math.max(0, total.input - previous.input + next.input),
    output: Math.max(0, total.output - previous.output + next.output),
    reasoning: Math.max(0, total.reasoning - previous.reasoning + next.reasoning),
    cacheRead: Math.max(0, total.cacheRead - previous.cacheRead + next.cacheRead),
    cacheWrite: Math.max(0, total.cacheWrite - previous.cacheWrite + next.cacheWrite),
  };
}

function recordCompleteness(record: HistoryRecord): number {
  let score = 0;
  if (record.parentSessionID) score += 2;
  if (record.model) score += 2;
  if (record.time.firstToken !== undefined) score += 1;
  if (record.time.completed !== undefined) score += 3;
  if (record.time.ttft !== undefined) score += 1;
  if (record.time.duration !== undefined) score += 1;
  if (record.samples.length > 0) score += 2 + Math.min(record.samples.length, 8);
  if (record.tokens.input > 0) score += 1;
  if (record.tokens.output > 0) score += 1;
  if (record.tokens.reasoning > 0) score += 1;
  if (record.tokens.cacheRead > 0) score += 1;
  if (record.tokens.cacheWrite > 0) score += 1;
  if (record.cost > 0) score += 1;
  return score;
}

function recordFreshness(record: HistoryRecord): number {
  return Math.max(
    record.time.start,
    record.time.firstToken ?? Number.NEGATIVE_INFINITY,
    record.time.completed ?? Number.NEGATIVE_INFINITY,
  );
}

function preferredHistoryRecord(
  candidate: HistoryRecord,
  existing: HistoryRecord,
  candidateQuality: RecordQuality,
  existingQuality: RecordQuality,
): HistoryRecord {
  const authoritative = preferredUpdateLayer(
    { record: candidate, quality: candidateQuality, source: "incoming", order: 1 },
    { record: existing, quality: existingQuality, source: "optimistic", order: 0 },
  );
  if (authoritative) return authoritative.record;
  if (candidateQuality !== existingQuality) {
    return candidateQuality === "exact" ? candidate : existing;
  }
  const candidateFreshness = recordFreshness(candidate);
  const existingFreshness = recordFreshness(existing);
  if (candidateFreshness !== existingFreshness) {
    return candidateFreshness > existingFreshness ? candidate : existing;
  }
  const candidateCompleteness = recordCompleteness(candidate);
  const existingCompleteness = recordCompleteness(existing);
  if (candidateCompleteness !== existingCompleteness) {
    return candidateCompleteness > existingCompleteness ? candidate : existing;
  }
  return candidate;
}

export function applyRecordToSessionRuntime(
  runtime: SessionRuntime,
  record: HistoryRecord,
  quality: RecordQuality = "exact",
): boolean {
  const compact = retiredContributions.get(runtime)?.get(record.messageID);
  if (compact && !runtime.contributions.has(record.messageID) && !runtime.completedContributions.has(record.messageID)) {
    if (quality !== "exact") return false;
    if (compact.runEpoch === runtime.runEpoch) {
      runtime.runTotals = replaceTokenContribution(runtime.runTotals, compact.tokens, record.tokens);
      runtime.runCost = Math.max(0, runtime.runCost - compact.cost + record.cost);
    }
    const summary = runtime.runSummaries.get(compact.runEpoch);
    if (summary) {
      const corrected = { ...summary, tokens: replaceTokenContribution(summary.tokens, compact.tokens, record.tokens),
        cost: Math.max(0, summary.cost - compact.cost + record.cost) };
      runtime.runSummaries.set(compact.runEpoch, corrected);
      if (runtime.lastRunSummary?.runEpoch === compact.runEpoch) runtime.lastRunSummary = corrected;
    }
    retiredContributions.get(runtime)!.set(record.messageID, compactContribution(record, compact.runEpoch));
    return true;
  }
  const historical = runtime.completedContributions.get(record.messageID);
  if (!runtime.contributions.has(record.messageID) && historical) {
    const previous = historical.record;
    if (quality === "provisional") return false;
    const preferred = preferredHistoryRecord(record, previous, quality, historical.quality);
    if (preferred !== record) return false;
    runtime.completedContributions.set(record.messageID, {
      ...historical,
      record,
      tokens: record.tokens,
      cost: record.cost,
      quality,
    });
    const summary = runtime.runSummaries.get(historical.runEpoch);
    if (summary) {
      const tokens = replaceTokenContribution(summary.tokens, previous.tokens, record.tokens);
      runtime.runSummaries.set(historical.runEpoch, {
        ...summary,
        tokens,
        cost: Math.max(0, summary.cost - previous.cost + record.cost),
      });
      if (runtime.lastRunSummary?.runEpoch === historical.runEpoch) runtime.lastRunSummary = runtime.runSummaries.get(historical.runEpoch);
    }
    return false;
  }
  const previous = runtime.contributions.get(record.messageID);
  if (previous && previous.quality === "exact" && quality === "provisional") return false;
  if (previous) {
    const preferred = preferredHistoryRecord(record, previous.record, quality, previous.quality);
    if (preferred !== record) return false;
  }
  if (previous) {
    runtime.runTotals = replaceTokenContribution(runtime.runTotals, previous.tokens, record.tokens);
    runtime.runCost = Math.max(0, runtime.runCost - previous.cost + record.cost);
    const previousSummary = runtime.runSummaries.get(previous.runEpoch);
    if (previousSummary) {
      const correctedSummary: SessionRunSummary = {
        ...previousSummary,
        tokens: replaceTokenContribution(previousSummary.tokens, previous.tokens, record.tokens),
        cost: Math.max(0, previousSummary.cost - previous.cost + record.cost),
      };
      runtime.runSummaries.set(previous.runEpoch, correctedSummary);
      if (runtime.lastRunSummary?.runEpoch === previous.runEpoch) {
        runtime.lastRunSummary = correctedSummary;
      }
    }
  } else {
    runtime.runTotals = addTokenCounts(runtime.runTotals, record.tokens);
    runtime.runCost += record.cost;
    runtime.runResponseCount += 1;
    runtime.seenMessageIDs.add(record.messageID);
  }
  runtime.contributions.set(record.messageID, {
    record,
    tokens: record.tokens,
    cost: record.cost,
    quality,
    runEpoch: runtime.runEpoch,
  });
  runtime.runStartedAt = runtime.runStartedAt === undefined
    ? record.time.start
    : Math.min(runtime.runStartedAt, record.time.start);
  if (record.time.firstToken !== undefined) {
    runtime.runFirstTokenAt = runtime.runFirstTokenAt === undefined
      ? record.time.firstToken
      : Math.min(runtime.runFirstTokenAt, record.time.firstToken);
  }
  if (runtime.status === "idle" && runtime.lastRunSummary?.runEpoch === runtime.runEpoch) {
    runtime.lastRunSummary = {
      ...runtime.lastRunSummary,
      tokens: { ...runtime.runTotals },
      cost: runtime.runCost,
      responseCount: runtime.runResponseCount,
      ...(runtime.runStartedAt !== undefined ? { startedAt: runtime.runStartedAt } : {}),
      ...(runtime.runFirstTokenAt !== undefined ? { firstTokenAt: runtime.runFirstTokenAt } : {}),
    };
  }
  return previous === undefined;
}

export function makeLastCompletedSnapshot(
  record: HistoryRecord,
  runEpoch = 0,
  _estimated = false,
): LastCompletedSnapshot {
  const selected = selectSpeedMeasurement(record);
  const elapsed = selected.measurement?.durationMs ?? 0;
  const generated = record.tokens.output + record.tokens.reasoning;
  return {
    record,
    rate: selected.rate ?? 0,
    generated,
    ...(timeToFirstToken(record) !== undefined
      ? { ttft: timeToFirstToken(record) }
      : {}),
    elapsed,
    runEpoch,
    estimated: selected.estimated,
    available: selected.available,
    basis: selected.basis,
    observationQuality: selected.measurement?.observationQuality,
  };
}

function commitRecord(
  store: RuntimeStore,
  record: HistoryRecord,
  markCompleted: boolean,
): void {
  const quality: RecordQuality = record.quality ?? (markCompleted ? "exact" : "provisional");
  if (!markCompleted && store.completedMessageIDs.has(record.messageID)) return;
  if (
    markCompleted
    && store.completedMessageIDs.has(record.messageID)
    && store.records.some((entry) => entry.messageID === record.messageID && historyRecordsEquivalent(entry, record))
  ) return;
  const selected = selectCommitRecord(store, record, quality);
  const effectiveRecord = selected.record;
  const effectiveQuality = selected.quality ?? "exact";
  const existingRuntime = getSessionRuntime(store, record.sessionID);
  const existingContribution = existingRuntime.contributions.get(record.messageID)
    ?? existingRuntime.completedContributions.get(record.messageID);
  const compact = retiredContributions.get(existingRuntime)?.get(record.messageID);
  const runtime = existingContribution || compact
    ? existingRuntime
    : ensureSessionRun(store, record.sessionID, record.time.start);
  const historicalEpoch = existingRuntime.completedContributions.get(record.messageID)?.runEpoch ?? compact?.runEpoch;
  if (runtime.contributions.get(record.messageID)?.quality === "exact" && effectiveQuality === "provisional") return;
  const applied = applyRecordToSessionRuntime(runtime, effectiveRecord, effectiveQuality);
  if (
    !applied
    && runtime.contributions.get(record.messageID)?.record !== effectiveRecord
    && runtime.completedContributions.get(record.messageID)?.record !== effectiveRecord
  ) return;
  runtime.status = markCompleted || effectiveQuality === "exact" ? runtime.status : "busy";
  if (runtime.activeMessageID === record.messageID) runtime.activeMessageID = undefined;
  if (markCompleted || effectiveQuality === "exact") store.completedMessageIDs.add(record.messageID);
  if (selected.source === "incoming") addOptimisticRecord(store, effectiveRecord, effectiveQuality);
  const contributionEpoch = runtime.completedContributions.get(record.messageID)?.runEpoch
    ?? runtime.contributions.get(record.messageID)?.runEpoch
    ?? historicalEpoch
    ?? runtime.runEpoch;
  const snapshot = makeLastCompletedSnapshot(
    effectiveRecord,
    contributionEpoch,
    effectiveQuality === "provisional",
  );
  const previousSnapshot = store.lastCompletedBySession.get(effectiveRecord.sessionID);
  if (
    previousSnapshot === undefined
    || previousSnapshot.record.messageID === effectiveRecord.messageID
    || contributionEpoch > previousSnapshot.runEpoch
    || (
      contributionEpoch === previousSnapshot.runEpoch
      && recordCompletedAt(effectiveRecord) >= recordCompletedAt(previousSnapshot.record)
    )
  ) {
    store.lastCompletedBySession.set(effectiveRecord.sessionID, snapshot);
  }
  store.bump();
}

function parentSessionID(
  api: TuiPluginApi,
  sessionID: string,
  info?: ObjectRecord,
  store?: RuntimeStore,
): string | undefined {
  if (store?.sessionParents.has(sessionID)) return store.sessionParents.get(sessionID) ?? undefined;
  const explicit = readStringFrom([info], ["parentSessionID", "parentSessionId"]);
  if (explicit) return explicit;
  let stateParent: string | undefined;
  try {
    const session = api.state.session.get(sessionID);
    if (session?.parentID) stateParent = session.parentID;
  } catch {
    // State can still be syncing while a response completes.
  }
  return stateParent
    ?? store?.sessionParents.get(sessionID) ?? undefined;
}

function knownRootSessionID(store: RuntimeStore, sessionID: string): string {
  return tuiReadModel(store).root(sessionID);
}

function rewriteRecordParent(
  record: HistoryRecord,
  parentSessionID: string | null | undefined,
): HistoryRecord {
  if (parentSessionID === undefined || record.parentSessionID === (parentSessionID ?? undefined)) return record;
  const next: HistoryRecord = { ...record, parentSessionID: parentSessionID ?? undefined };
  const quality = recordQualityByObject.get(record);
  if (quality !== undefined) recordQualityByObject.set(next, quality);
  return next;
}

function repairKnownParents(store: RuntimeStore): boolean {
  let changed = false;
  const repair = (record: HistoryRecord): HistoryRecord => {
    const next = rewriteRecordParent(record, store.sessionParents.get(record.sessionID));
    if (next !== record) changed = true;
    return next;
  };
  const repairedRecords = store.records.map(repair);
  store.diskRecords = store.diskRecords.map(repair);
  for (const [messageID, record] of store.optimistic) {
    const next = repair(record);
    if (next === record) continue;
    store.optimistic.set(messageID, next);
    recordQualityByObject.set(next, store.optimisticQuality.get(messageID) ?? recordQuality(record));
  }
  if (changed) {
    if (store.diskRecords.length > 0 || store.optimistic.size > 0) {
      store.records = mergeHistoryLayers(
        baseHistoryRecords(store),
        store.optimistic,
        store.maxRecords,
        store.optimisticQuality,
        store.optimisticOrder,
      );
    } else {
      store.records = repairedRecords;
    }
    for (const [sessionID, snapshot] of store.lastCompletedBySession) {
      const repaired = repair(snapshot.record);
      if (repaired !== snapshot.record) {
        store.lastCompletedBySession.set(
          sessionID,
          { ...snapshot, record: repaired },
        );
      }
    }
    for (const runtime of store.sessionRuntime.values()) {
      for (const contribution of runtime.contributions.values()) {
        contribution.record = repair(contribution.record);
      }
    }
    store.bump();
  }
  return changed;
}

function mergeTaskWallRun(
  target: TaskWallRun,
  source: TaskWallRun,
  rootSessionID: string,
): void {
  const targetWasActive = target.phase === "active";
  const sourceWasActive = source.phase === "active";
  const targetHistory = completeLifecycleHistoryForRun(target);
  const sourceHistory = sourceWasActive
    ? completeLifecycleHistoryForRun(source)
    : closeLifecycleHistoryAt(
      completeLifecycleHistoryForRun(source),
      source.lastRunWallTime?.completedAt,
    );
  const sourceIntervals = sourceWasActive
    ? source.activeIntervals
    : mergeIntervals(source.lastRunIntervals, source.carriedIntervals);
  const carriedSourceIntervals = mergeIntervals(source.lastRunIntervals, source.carriedIntervals);
  const sourceLifecycleEvents = sourceWasActive
    ? source.lifecycleEvents
    : new Map<string, TaskLifecycleEvent[]>();
  const activeCandidates = new Set([
    ...target.activeSessions,
    ...source.activeSessions,
  ]);
  target.rootSessionID = rootSessionID;
  target.lifecycleHistory = mergeLifecycleEventMaps(targetHistory, sourceHistory);
  const historicalIntervals = lifecycleIntervals(target.lifecycleHistory);
  target.carriedIntervals = cloneIntervals(historicalIntervals);
  target.lastRunIntervals = cloneIntervals(historicalIntervals);
  target.lastRunCarriedIntervals = cloneIntervals(historicalIntervals);
  target.lastRunLifecycleEvents = cloneLifecycleEventMap(target.lifecycleHistory);
  target.phase = target.phase === "active" || source.phase === "active"
    ? "active"
    : "idle";
  target.runEpoch = Math.max(target.runEpoch, source.runEpoch);
  target.rootBusy = target.rootBusy || source.rootBusy;
  target.rootObserved = target.rootObserved || source.rootObserved;
  target.hasExplicitRootStart = target.hasExplicitRootStart || source.hasExplicitRootStart;
  const lifecycleCandidates = new Map<string, TaskLifecycleEvent[]>();
  for (const [sessionID, events] of target.lifecycleEvents) {
    lifecycleCandidates.set(sessionID, mergeLifecycleEvents(events, []));
  }
  for (const [sessionID, events] of sourceLifecycleEvents) {
    lifecycleCandidates.set(
      sessionID,
      mergeLifecycleEvents(lifecycleCandidates.get(sessionID) ?? [], events),
    );
  }
  target.lifecycleEvents = lifecycleCandidates;
  const pendingLifecycle = new Map<string, TaskLifecycleEvent[]>();
  for (const [sessionID, events] of target.pendingLifecycleEvents) {
    pendingLifecycle.set(sessionID, events.map((event) => ({ ...event })));
  }
  for (const [sessionID, events] of source.pendingLifecycleEvents) {
    pendingLifecycle.set(
      sessionID,
      mergeLifecycleEvents(pendingLifecycle.get(sessionID) ?? [], events),
    );
  }
  target.pendingLifecycleEvents = pendingLifecycle;
  if (targetWasActive) {
    target.activeIntervals = mergeIntervals(target.activeIntervals, sourceIntervals);
    target.activeElapsed = intervalElapsed(target.activeIntervals);
  }
  const mergedParticipants = new Set([
    ...target.participantSessions,
    ...source.participantSessions,
  ]);
  target.participantSessions = mergedParticipants;
  if (source.runStartedAt !== undefined) {
    target.runStartedAt = target.runStartedAt === undefined
      ? source.runStartedAt
      : Math.min(target.runStartedAt, source.runStartedAt);
  }
  if (carriedSourceIntervals.length > 0) {
    const sourceStart = Math.min(...carriedSourceIntervals.map((interval) => interval.start));
    target.runStartedAt = target.runStartedAt === undefined
      ? sourceStart
      : Math.min(target.runStartedAt, sourceStart);
  }
  const sourceEarliestActive = earliestActiveTimestamp(source);
  if (sourceEarliestActive !== undefined) {
    target.runStartedAt = target.runStartedAt === undefined
      ? sourceEarliestActive
      : Math.min(target.runStartedAt, sourceEarliestActive);
  }

  for (const sessionID of source.participantSessions) target.participantSessions.add(sessionID);
  for (const [sessionID, state] of source.sessionStates) {
    const current = target.sessionStates.get(sessionID);
    const currentAt = target.lastActivityAt.get(sessionID) ?? Number.NEGATIVE_INFINITY;
    const sourceAt = source.lastActivityAt.get(sessionID) ?? Number.NEGATIVE_INFINITY;
    if (
      current === undefined
      || sourceAt > currentAt
      || (sourceAt === currentAt && activeTaskSessionState(state) && !activeTaskSessionState(current))
    ) {
      target.sessionStates.set(sessionID, state);
    }
  }
  for (const [sessionID, timestamp] of source.lastActivityAt) {
    const current = target.lastActivityAt.get(sessionID);
    if (current === undefined || timestamp > current) {
      target.lastActivityAt.set(sessionID, timestamp);
    }
  }
  for (const [sessionID, pending] of source.pendingSessions) {
    const current = target.pendingSessions.get(sessionID);
    if (
      current === undefined
      || pending.timestamp > current.timestamp
      || (
        pending.timestamp === current.timestamp
        && activeTaskSessionState(pending.state)
        && !activeTaskSessionState(current.state)
      )
    ) {
      target.pendingSessions.set(sessionID, pending);
    }
  }

  for (const sessionID of activeCandidates) {
    target.participantSessions.add(sessionID);
    if (!target.sessionStates.has(sessionID)) {
      target.sessionStates.set(sessionID, "busy");
    }
  }
  for (const [sessionID, events] of target.lifecycleEvents) {
    const latest = events.at(-1);
    if (!latest) continue;
    target.participantSessions.add(sessionID);
    target.sessionStates.set(sessionID, latest.state);
    target.lastActivityAt.set(
      sessionID,
      Math.max(target.lastActivityAt.get(sessionID) ?? Number.NEGATIVE_INFINITY, latest.timestamp),
    );
  }
  target.activeSessions.clear();
  for (const [sessionID, state] of target.sessionStates) {
    if (activeTaskSessionState(state)) target.activeSessions.add(sessionID);
  }
  const rootState = target.sessionStates.get(rootSessionID);
  target.rootObserved = rootState !== undefined;
  target.rootBusy = activeTaskSessionState(rootState);
  target.hasExplicitRootStart = activeTaskSessionState(rootState);
  target.runStartedAt = earliestActiveTimestamp(target) ?? target.runStartedAt;
  rebuildActiveIntervals(target);

  const sourceSummary = source.lastRunWallTime;
  const targetSummary = target.lastRunWallTime;
  if (
    targetSummary === undefined
    || (
      sourceSummary !== undefined
      && (
        sourceSummary.runEpoch > targetSummary.runEpoch
        || (
          sourceSummary.runEpoch === targetSummary.runEpoch
          && sourceSummary.completedAt > targetSummary.completedAt
        )
      )
    )
  ) {
    target.lastRunWallTime = sourceSummary;
  }
  if (target.lastRunWallTime) {
    const completedAt = Math.max(
      target.lastRunWallTime.completedAt,
      source.lastRunWallTime?.completedAt ?? target.lastRunWallTime.completedAt,
    );
    const completedIntervals = lifecycleIntervals(target.lifecycleHistory, completedAt);
    target.lastRunIntervals = cloneIntervals(completedIntervals);
    target.lastRunCarriedIntervals = cloneIntervals(completedIntervals);
    target.lastRunWallTime = {
      ...target.lastRunWallTime,
      completedAt,
      startedAt: Math.min(
        target.lastRunWallTime.startedAt,
        ...completedIntervals.map((interval) => interval.start),
      ),
      wallTime: intervalElapsed(completedIntervals),
    };
  }
  if (target.phase === "active") rebuildActiveIntervals(target);
  else {
    target.lastRunLifecycleEvents = cloneLifecycleEventMap(target.lifecycleHistory);
    target.lastRunCarriedIntervals = cloneIntervals(target.carriedIntervals);
    target.lastRunIntervals = cloneIntervals(target.carriedIntervals);
    if (target.lastRunWallTime) {
      target.lastRunWallTime = {
        ...target.lastRunWallTime,
        wallTime: intervalElapsed(target.lastRunIntervals),
        completedAt: Math.max(
          target.lastRunWallTime.completedAt,
          source.lastRunWallTime?.completedAt ?? target.lastRunWallTime.completedAt,
        ),
        startedAt: Math.min(
          target.lastRunWallTime.startedAt,
          ...target.lastRunIntervals.map((interval) => interval.start),
        ),
      };
    }
  }
}

function migrateTaskWallRuns(store: RuntimeStore, rootSessionID: string): boolean {
  let target = store.taskRuns.get(rootSessionID);
  let changed = false;
  const entries = [...store.taskRuns.entries()];
  for (const [key, source] of entries) {
    if (key === rootSessionID) continue;
    if (
      knownRootSessionID(store, key) !== rootSessionID
      && knownRootSessionID(store, source.rootSessionID) !== rootSessionID
    ) {
      continue;
    }
    if (!target) {
      source.rootSessionID = rootSessionID;
      store.taskRuns.delete(key);
      store.taskRuns.set(rootSessionID, source);
      target = source;
    } else {
      mergeTaskWallRun(target, source, rootSessionID);
      store.taskRuns.delete(key);
    }
    changed = true;
  }
  return changed;
}

function rememberSessionParent(
  store: RuntimeStore,
  sessionID: string,
  parentID: string | null,
): boolean {
  if (!sessionID || sessionID === parentID) return false;
  const changed = tuiReadModel(store).observeParent(sessionID, { parent: parentID, origin: "cache" });
  if (!changed) return false;
  const repaired = repairKnownParents(store);
  const rootSessionID = knownRootSessionID(store, sessionID);
  const migrated = migrateTaskWallRuns(store, rootSessionID);
  return changed || repaired || migrated;
}

function sessionParentFromEvent(
  type: string,
  properties: ObjectRecord,
  event: CompatibleEvent,
): string | null | undefined {
  const normalizedType = type.toLowerCase();
  const sources = [
    properties,
    event,
    asRecord(properties.info),
    asRecord(properties.message),
    asRecord(properties.session),
    asRecord(properties.event),
    asRecord(event.info),
    asRecord(event.session),
    asRecord(event.event),
  ];
  for (const source of sources) if (source && (Object.hasOwn(source, "parentSessionID") || Object.hasOwn(source, "parentSessionId"))) {
    const value = source.parentSessionID !== undefined ? source.parentSessionID : source.parentSessionId;
    if (value === null || value === "") return null;
  }
  const explicit = readStringFrom(sources, ["parentSessionID", "parentSessionId"]);
  if (explicit) return explicit;
  if (!normalizedType.startsWith("session.")) return undefined;
  const sessionEntitySources = [
    asRecord(properties.session),
    asRecord(event.session),
    asRecord(properties.event)?.session,
    asRecord(event.event)?.session,
    asRecord(properties.info)?.session,
    asRecord(event.info)?.session,
  ].filter((value): value is ObjectRecord => isRecord(value));
  const isSessionEntityEvent = normalizedType === "session.created" || normalizedType === "session.updated";
  if (isSessionEntityEvent) {
    for (const source of [
      properties,
      event,
      asRecord(properties.info),
      asRecord(event.info),
      asRecord(properties.event),
      asRecord(event.event),
    ]) {
      if (source) sessionEntitySources.push(source);
    }
  }
  for (const source of sessionEntitySources) if (Object.hasOwn(source, "parentID") && (source.parentID === null || source.parentID === "")) return null;
  return readStringFrom(sessionEntitySources, ["parentID", "parent.id"]);
}

export function cacheSessionParentFromEvent(store: RuntimeStore, input: unknown): boolean {
  const event = normalizeEvent(input);
  if (!event) return false;
  const type = eventType(event);
  if (type !== "session.created" && type !== "session.updated") return false;
  const properties = eventProperties(event);
  const sessionID = readSessionID(properties, event);
  if (!sessionID) return false;
  const before = store.sourceScopes.revision;
  const model = tuiReadModel(store);
  const info = eventInfo(properties, event) ?? asRecord(properties.session) ?? properties;
  store.sourceScopes.observeSessionMetadata(sessionID, info);
  const parentID = sessionParentFromEvent(type, properties, event);
  const mapped = info.id === sessionID && !parentID && isV2ForkRoot(info) ? model.observeFork(sessionID)
    : parentID !== undefined ? model.observeParent(sessionID, { parent: parentID, origin: "live",
    identity: readString(event.sourceEventID ?? event.id), sourceEpoch: readString((event as ObjectRecord).sourceEpoch ?? (event as ObjectRecord).instanceID),
    sourceSequence: readNumber(event.sourceSequence), entityRevision: readNumber((event as ObjectRecord).entityRevision) }) : false;
  model.syncScopes(sessionID);
  if (mapped) { repairKnownParents(store); migrateTaskWallRuns(store, model.root(sessionID)); }
  if (store.sourceScopes.revision !== before) {
    refreshScopeProjection(store);
  }
  return mapped || store.sourceScopes.revision !== before;
}

function rootSessionIDFor(
  store: RuntimeStore,
  api: TuiPluginApi,
  sessionID: string,
  info?: ObjectRecord,
): string {
  const previous = store.sourceScopes.revision;
  const model = tuiReadModel(store);
  model.bindProof((api as TuiPluginApi & { [parentProofPort]?: ParentProofPort })[parentProofPort]);
  try {
    // A V2 TUI may attach after parent creation events. Cached ancestor
    // metadata is still authoritative Magic Context evidence; no network read.
    const visited = new Set<string>();
    let id: string | undefined = sessionID;
    while (id && !visited.has(id)) {
      if (id !== sessionID && model.ancestryChecked.has(id)) break;
      visited.add(id);
      const cached = api.state.session.get(id);
      if (cached) { store.sourceScopes.observeSessionMetadata(id, cached); model.syncScopes(id); }
      if (cached?.id === id && isV2ForkRoot(cached)) model.observeFork(id);
      else if (cached && Object.hasOwn(cached, "parentID")) model.observeParent(id, { parent: cached.parentID || null, origin: "cache" });
      const parent: string | null | undefined = model.parents.get(id);
      model.ancestryChecked.add(id);
      id = parent ?? undefined;
    }
  } catch { /* SDK state may not be ready; unknown is not exclusion evidence. */ }
  const parent = readStringFrom([info], ["parentSessionID", "parentSessionId"]);
  if (parent) rememberSessionParent(store, sessionID, parent);
  if (previous !== store.sourceScopes.revision && !scopeEligible(store, sessionID)) refreshScopeProjection(store);
  const rootSessionID = knownRootSessionID(store, sessionID);
  return rootSessionID;
}

function getTaskWallRun(store: RuntimeStore, rootSessionID: string): TaskWallRun {
  const existing = store.taskRuns.get(rootSessionID);
  if (existing) return existing;
  const run = createTaskWallRun(rootSessionID);
  store.taskRuns.set(rootSessionID, run);
  return run;
}

function taskWallRunsForActivityRoot(
  store: RuntimeStore,
  rootSessionID: string,
): TaskWallRun[] {
  const runs: TaskWallRun[] = [];
  for (const [key, run] of store.taskRuns) {
    const sessionIDs = new Set([
      key,
      run.rootSessionID,
      ...run.participantSessions,
      ...run.activeSessions,
      ...run.sessionStates.keys(),
      ...run.pendingSessions.keys(),
    ]);
    if ([...sessionIDs].some((sessionID) => activityRootSessionID(store, sessionID) === rootSessionID)) {
      runs.push(run);
    }
  }
  return runs;
}

function findTaskWallRun(
  store: RuntimeStore,
  rootSessionID: string,
  sessionID: string,
): TaskWallRun | undefined {
  const direct = store.taskRuns.get(rootSessionID);
  if (direct) return direct;
  return taskWallRunsForActivityRoot(store, rootSessionID)
    .find((run) => run.rootSessionID === sessionID || run.participantSessions.has(sessionID));
}

const taskDisplaySnapshots = new WeakMap<TaskWallRun, {
  store: RuntimeStore; scopeRevision: number; ledger: TotalsLedger; parents: ReadonlyMap<string, string | null>; phase: TaskWallRun["phase"];
  sources: Map<string, TaskLifecycleEvent[]>[]; entries: [string, TaskLifecycleEvent[]][][];
  history: Map<string, TaskLifecycleEvent[]>; intervals: TaskActivityInterval[]; boundary?: number; open: boolean;
}>();
function taskDisplayIntervals(store: RuntimeStore, run: TaskWallRun, now: number): TaskActivityInterval[] {
  const sources = [run.lifecycleHistory, run.lifecycleEvents, run.pendingLifecycleEvents, run.lastRunLifecycleEvents];
  let cached = taskDisplaySnapshots.get(run);
  const unchanged = cached?.store === store && cached.scopeRevision === store.sourceScopes.revision
    && cached.ledger === store.totalsLedger && cached.parents === store.sessionParents && cached.phase === run.phase
    && sources.every((source, index) => source === cached!.sources[index] && source.size === cached!.entries[index].length
      && cached!.entries[index].every(([id, events]) => source.get(id) === events));
  if (!unchanged) {
    // Lifecycle arrays are replaced, not mutated, by recordLifecycleFact. Replay
    // their closed facts once; a timer tick only extends the current open tail.
    const history = new Map([...completeLifecycleHistoryForRun(run)].filter(([id]) => scopeEligible(store, id)));
    const latest = [...history.values()].flatMap((events) => events.at(-1) ? [events.at(-1)!.timestamp] : []);
    const boundary = latest.length ? Math.max(...latest) : undefined;
    cached = { store, scopeRevision: store.sourceScopes.revision, ledger: store.totalsLedger, parents: store.sessionParents, phase: run.phase,
      sources, entries: sources.map((source) => [...source]), history, intervals: lifecycleIntervals(history), boundary,
      open: run.phase === "active" && [...history.values()].some((events) => activeTaskSessionState(events.at(-1)?.state)) };
    taskDisplaySnapshots.set(run, cached);
  }
  if (!cached!.history.size) return run.phase === "active" ? cloneIntervals(run.carriedIntervals) : [...run.lastRunIntervals, ...run.carriedIntervals];
  const boundary = cached!.boundary;
  if (run.phase === "active" && boundary !== undefined && now < boundary) return lifecycleIntervals(cached!.history, now);
  return cached!.open && boundary !== undefined && now > boundary
    ? [...cached!.intervals, { start: boundary, end: now }] : cached!.intervals;
}

export function taskWallTimeForSession(
  store: RuntimeStore,
  sessionID: string | undefined,
  now = Date.now(),
): number | undefined {
  if (!sessionID || !scopeEligible(store, sessionID)) return undefined;
  if (tuiActivities.has(store) || (store.activityRefs.length && store.taskRuns.size === 0)) {
    const value = tuiActivity(store);
    const root = activityRootSessionID(store, sessionID);
    if (!value.selection.knownRoot(root) && !store.taskRuns.has(root)) return undefined;
    return tuiActivityTimes(store, sessionID, now).includingMilliseconds;
  }
  const rootSessionID = activityRootSessionID(store, sessionID);
  migrateTaskWallRuns(store, rootSessionID);
  const runs = taskWallRunsForActivityRoot(store, rootSessionID);
  const liveIntervals: TaskActivityInterval[] = [];
  let hasCompletedLiveActivity = false;
  for (const run of runs) {
    liveIntervals.push(...taskDisplayIntervals(store, run, now));
    hasCompletedLiveActivity ||= run.lifecycleEvents.size > 0 || run.lastRunWallTime !== undefined
      || run.lastRunLifecycleEvents.size > 0 || run.lastRunIntervals.length > 0 || run.carriedIntervals.length > 0;
  }
  // Standalone legacy TaskWallRun utility fixtures have no observation facts.
  // Production lifecycle/canonical consumers always use the shared projector.
  const intervals = mergeIntervals(liveIntervals);
  if (intervals.length > 0) return intervalElapsed(intervals);

  if (hasCompletedLiveActivity) return 0;
  return undefined;
}

export function hasLiveTaskWallActivity(
  store: RuntimeStore,
): boolean {
  if (store.disposed) return false;
  if (tuiActivities.has(store)) {
    const value = tuiActivity(store);
    for (const id of value.candidates) {
      if (tuiActivityTimes(store, id).active) return true;
      value.candidates.delete(id);
    }
    return false;
  }
  for (const state of store.active.values()) if (observationRuntime(store).liveAssistantMessages.has(state.messageID)
    && !knownCompletedMessage(store, state.messageID) && scopeEligible(store, state.sessionID, state.messageID)) return true;
  for (const run of store.taskRuns.values()) {
    if (run.phase === "active" && [...run.activeSessions].some((id) => scopeEligible(store, id))) return true;
  }
  return false;
}

export function mergeTaskActivityIntervals(
  replay: ActivityReplay | undefined,
  sessionID: string,
  liveIntervals: readonly TaskActivityInterval[] = [],
  sessionParents?: ReadonlyMap<string, string>,
): TaskActivityInterval[] {
  if (!replay) return mergeIntervals([], liveIntervals);
  const rootSessionID = activityRootSessionIDFromReplay(replay, sessionID, sessionParents);
  const persisted = persistedActivityIntervalsForRoot(replay, rootSessionID, sessionParents);
  return mergeIntervals(persisted, liveIntervals);
}

function activityParentMap(
  replay: ActivityReplay,
  sessionParents?: ReadonlyMap<string, string>,
): Map<string, string> {
  const parents = new Map<string, string>();
  for (const [sessionID, parentSessionID] of replay.parentBySessionID) {
    if (parentSessionID) parents.set(sessionID, parentSessionID);
  }
  if (sessionParents) {
    for (const [sessionID, parentSessionID] of sessionParents) {
      if (parentSessionID) parents.set(sessionID, parentSessionID);
    }
  }
  return parents;
}

function activityRootSessionIDFromReplay(
  replay: ActivityReplay,
  sessionID: string,
  sessionParents?: ReadonlyMap<string, string>,
): string {
  return resolveRootSessionID(sessionID, activityParentMap(replay, sessionParents));
}

function activityRootSessionID(store: RuntimeStore, sessionID: string): string {
  return tuiReadModel(store).root(sessionID);
}

function activityParticipantIDs(replay: ActivityReplay): Set<string> {
  const sessionIDs = new Set<string>();
  for (const participant of replay.participants) sessionIDs.add(participant.sessionID);
  for (const [sessionID, parentSessionID] of replay.parentBySessionID) {
    sessionIDs.add(sessionID);
    if (parentSessionID) sessionIDs.add(parentSessionID);
  }
  return sessionIDs;
}

function persistedActivityIntervalsForRoot(
  replay: ActivityReplay,
  rootSessionID: string,
  sessionParents?: ReadonlyMap<string, string>,
): TaskActivityInterval[] {
  const intervals: TaskActivityInterval[] = [];
  for (const sessionID of activityParticipantIDs(replay)) {
    if (activityRootSessionIDFromReplay(replay, sessionID, sessionParents) !== rootSessionID) continue;
    const timeline = replay.timelines.get(sessionID);
    if (timeline) intervals.push(...timeline.activeIntervals);
  }
  return mergeIntervals(intervals, []);
}

function persistedCompletedActivityForRoot(
  replay: ActivityReplay,
  rootSessionID: string,
  sessionParents?: ReadonlyMap<string, string>,
): boolean {
  for (const sessionID of activityParticipantIDs(replay)) {
    if (activityRootSessionIDFromReplay(replay, sessionID, sessionParents) !== rootSessionID) continue;
    const timeline = replay.timelines.get(sessionID);
    if (timeline && timeline.events.length > 0 && !timeline.open) return true;
  }
  return false;
}

export function noteTaskRecord(
  store: RuntimeStore,
  api: TuiPluginApi,
  record: HistoryRecord,
): void {
  const info = record.parentSessionID ? { parentSessionID: record.parentSessionID } : undefined;
  const rootSessionID = rootSessionIDFor(store, api, record.sessionID, info);
  const run = findTaskWallRun(store, rootSessionID, record.sessionID);
  if (!run || run.phase !== "active") return;
  const summary = noteTaskRunRecord(
    run,
    record.sessionID,
    record.time.start,
    record.time.completed,
  );
  if (summary) store.bump();
}

export function recordDelta(
  _store: RuntimeStore,
  _properties: ObjectRecord,
  _event: CompatibleEvent,
  _stream: StreamName,
  _explicitKind: SampleKind | undefined,
  _bytesPerToken: number,
  _receivedAt = Date.now(),
  _receivedMono = performance.now(),
  _clock?: ReceiveClockContext,
): void {
  // Content streaming is intentionally not projected. Completion, history, and
  // activity events remain the only paths that refresh usage or task time.
}

export function recordStepStarted(
  store: RuntimeStore,
  properties: ObjectRecord,
  event: CompatibleEvent,
): void {
  if (isReplayEvent(event, properties)) return;
  const sessionID = readSessionID(properties, event);
  if (!sessionID) return;
  const messageID = readMessageID(properties) ?? ownedMessageID(store, sessionID);
  if (!scopeEligible(store, sessionID, messageID)) return;
  if (messageID && (knownCompletedMessage(store, messageID) || knownNonAssistant(store, messageID))) return;
  const timestamp = eventTimestamp(event, properties);
  const runtime = messageID && observationRuntime(store).liveAssistantMessages.has(messageID)
    ? ensureSessionRun(store, sessionID, timestamp) : getSessionRuntime(store, sessionID);
  const state = getOrCreateActiveState(store.active, messageID, sessionID, timestamp);
  state.startedAt = Math.min(state.startedAt, timestamp);
  state.model = state.model ?? modelName(properties);
  state.progress ??= cachedContentProgress(observationRuntime(store).metadata, messageID ?? pendingKey(sessionID));
  noteStepIdentity(state.progress, stepIdentity(properties));
  bindTuiPendingTaints(store, state);
  if (messageID) runtime.activeMessageID = messageID;
  state.responseEpoch ??= runtime.runEpoch;
  state.ownerMessageID ??= messageID;
  store.active.set(state.messageID, state);
  store.bump();
}

export function recordStepFallback(
  store: RuntimeStore,
  properties: ObjectRecord,
  event: CompatibleEvent,
): void {
  if (isReplayEvent(event, properties)) return;
  const sessionID = readSessionID(properties, event);
  if (!sessionID) return;
  const messageID = readMessageID(properties) ?? ownedMessageID(store, sessionID);
  if (!scopeEligible(store, sessionID, messageID)) return;
  if (messageID && (knownCompletedMessage(store, messageID) || knownNonAssistant(store, messageID))) return;
  const timestamp = eventTimestamp(event, properties);
  const runtime = messageID && observationRuntime(store).liveAssistantMessages.has(messageID)
    ? ensureSessionRun(store, sessionID, timestamp) : getSessionRuntime(store, sessionID);
  const state = getOrCreateActiveState(store.active, messageID, sessionID, timestamp);
  const info = eventInfo(properties, event);
  state.fallbackTokens = tokenFields(info?.tokens ?? properties.tokens ?? properties);
  state.progress ??= cachedContentProgress(observationRuntime(store).metadata, messageID ?? pendingKey(sessionID));
  noteStepIdentity(state.progress, stepIdentity(properties));
  bindTuiPendingTaints(store, state);
  state.model = state.model ?? modelName(properties);
  state.cost = readNumber(info?.cost ?? properties.cost) ?? state.cost;
  if (messageID) runtime.activeMessageID = messageID;
  state.responseEpoch ??= runtime.runEpoch;
  state.ownerMessageID ??= messageID;
  store.active.set(state.messageID, state);
  store.bump();
}

interface HistoryLayerCandidate {
  record: HistoryRecord;
  quality?: RecordQuality;
  source: "disk" | "optimistic" | "incoming";
  order: number;
}

function preferredUpdateLayer(candidate: HistoryLayerCandidate, existing: HistoryLayerCandidate): HistoryLayerCandidate | undefined {
  const next = coerceCompletionUpdate((candidate.record as MeasuredHistoryRecord).update);
  const previous = coerceCompletionUpdate((existing.record as MeasuredHistoryRecord).update);
  if (!next && !previous) return undefined;
  const nextQuality = candidate.quality ?? "exact";
  const previousQuality = existing.quality ?? "exact";
  if (next && previous) {
    // The same provider fact written by the server confirms the overlay. Its
    // canonical samples/timing may differ from local arrival observations.
    if (next.fingerprint === previous.fingerprint && next.revision === previous.revision) {
      if (candidate.source === "disk") return candidate;
      if (existing.source === "disk") return existing;
      return existing;
    }
    if (!isNewerCompletionUpdate(next, previous)) return existing;
    return nextQuality === "exact" || previousQuality !== "exact" ? candidate : existing;
  }
  if (nextQuality !== previousQuality) return nextQuality === "exact" ? candidate : existing;
  return next ? candidate : existing;
}

function baseHistoryRecords(store: RuntimeStore): HistoryRecord[] {
  if (store.diskRecords.length > 0 || store.records.length === 0) return scopedRecords(store, store.diskRecords);
  return scopedRecords(store, store.records.filter((record) => !store.optimistic.has(record.messageID)));
}

function preferredHistoryLayer(
  candidate: HistoryLayerCandidate,
  existing: HistoryLayerCandidate,
): HistoryLayerCandidate {
  const selected = selectPreferredHistoryLayer(candidate, existing);
  const other = selected === candidate ? existing : candidate;
  // Legacy snapshots can confirm usage without supplying agent metadata. Keep
  // observed identity only for this same message and session, never a parent.
  if (selected.record.messageID !== other.record.messageID || selected.record.sessionID !== other.record.sessionID
    || normalizeAgentName(selected.record.agent)) return selected;
  const agent = normalizeAgentName(other.record.agent);
  return agent ? { ...selected, record: { ...selected.record, agent } } : selected;
}

function selectPreferredHistoryLayer(
  candidate: HistoryLayerCandidate,
  existing: HistoryLayerCandidate,
): HistoryLayerCandidate {
  // Independent snapshots follow the same quality-first rule as merged totals.
  // Live corrections still have to pass the replay fence below.
  if (candidate.source === "disk" && existing.source === "disk" && candidate.quality !== existing.quality) {
    return candidate.quality === "exact" ? candidate : existing;
  }
  const authoritative = preferredUpdateLayer(candidate, existing);
  if (authoritative) return authoritative;
  const candidateQuality = candidate.quality ?? "exact";
  const existingQuality = existing.quality ?? "exact";
  const candidateCompleteness = recordCompleteness(candidate.record);
  const existingCompleteness = recordCompleteness(existing.record);
  if (
    candidateQuality !== existingQuality
  ) {
    if (
      candidate.source !== "disk"
      && candidateQuality === "exact"
      && existing.source === "disk"
      && existingQuality === "provisional"
    ) return candidate;
    if (
      existing.source !== "disk"
      && existingQuality === "exact"
      && candidate.source === "disk"
      && candidateQuality === "provisional"
    ) return existing;
    if (
      candidate.source === "disk"
      && candidateQuality === "exact"
      && candidateCompleteness > existingCompleteness
    ) return candidate;
    if (
      existing.source === "disk"
      && existingQuality === "exact"
      && existingCompleteness > candidateCompleteness
    ) return existing;
    if (candidateQuality === "exact" && existingQuality === "provisional") {
      return candidate;
    }
    if (candidateQuality === "provisional" && existingQuality === "exact") {
      return existing;
    }
    return candidateQuality === "exact" ? candidate : existing;
  }
  if (
    candidate.source !== "disk"
    && existing.source === "disk"
    && candidateCompleteness !== existingCompleteness
  ) {
    return candidateCompleteness > existingCompleteness ? candidate : existing;
  }
  if (
    existing.source !== "disk"
    && candidate.source === "disk"
    && candidateCompleteness !== existingCompleteness
  ) {
    return candidateCompleteness > existingCompleteness ? candidate : existing;
  }
  const candidateVolume = totalTokens(candidate.record.tokens);
  const existingVolume = totalTokens(existing.record.tokens);
  if (candidateVolume !== existingVolume) {
    return candidateVolume > existingVolume ? candidate : existing;
  }
  const candidateFreshness = recordFreshness(candidate.record);
  const existingFreshness = recordFreshness(existing.record);
  if (candidateFreshness !== existingFreshness) {
    return candidateFreshness > existingFreshness ? candidate : existing;
  }
  if (candidateCompleteness !== existingCompleteness) {
    return candidateCompleteness > existingCompleteness ? candidate : existing;
  }
  if (candidate.order !== existing.order) return candidate.order > existing.order ? candidate : existing;
  return candidate.source === "optimistic" ? candidate : existing;
}

function addOptimisticRecord(
  store: RuntimeStore,
  record: HistoryRecord,
  quality: RecordQuality,
): boolean {
  recordQualityByObject.set(record, quality);
  const existing = store.optimistic.has(record.messageID);
  store.optimistic.set(record.messageID, record);
  store.optimisticQuality.set(record.messageID, quality);
  store.optimisticOrder.set(record.messageID, store.nextOptimisticOrder);
  store.nextOptimisticOrder += 1;
  // The displayed history window is bounded; cumulative unconfirmed evidence
  // is not a reason to scan every previous response on each completion. A late
  // correction of a trimmed ID retains its original position, not a new row.
  if (existing) store.records = store.records.map((entry) => entry.messageID === record.messageID ? record : entry);
  else store.records = mergeHistoryLayers(store.records, new Map([[record.messageID, record]]), store.maxRecords,
    store.optimisticQuality, store.optimisticOrder);
  store.bump();
  return true;
}

function selectCommitRecord(
  store: RuntimeStore,
  record: HistoryRecord,
  quality: RecordQuality,
): HistoryLayerCandidate {
  const candidates: HistoryLayerCandidate[] = [{
    record,
    quality,
    source: "incoming",
    order: store.nextOptimisticOrder,
  }];
  const previous = store.optimistic.get(record.messageID);
  const previousQuality = store.optimisticQuality.get(record.messageID)
    ?? (previous ? recordQualityByObject.get(previous) : undefined)
    ?? "exact";
  if (previous) {
    candidates.push({
      record: previous,
      quality: previousQuality,
      source: "optimistic",
      order: store.optimisticOrder.get(record.messageID) ?? Number.NEGATIVE_INFINITY,
    });
  }
  const diskRecord = baseHistoryRecords(store).find((entry) => entry.messageID === record.messageID);
  if (diskRecord) candidates.push({ record: diskRecord, quality: diskRecordQuality(diskRecord), source: "disk", order: 0 });
  return candidates.slice(1).reduce(
    (best, candidate) => preferredHistoryLayer(candidate, best),
    candidates[0],
  );
}

export function handleMessageUpdated(
  store: RuntimeStore,
  api: TuiPluginApi,
  properties: ObjectRecord,
  event: CompatibleEvent,
  bytesPerToken: number,
  receivedAt = Date.now(),
): boolean {
  const info = eventInfo(properties, event);
  if (!info) return false;
  const messageID = readMessageID(properties, info);
  const sessionID = readStringFrom([info, properties, event], [
    "sessionID",
    "sessionId",
    "session.id",
  ]);
  if (!messageID || !sessionID) return false;
  rootSessionIDFor(store, api, sessionID);
  observeAssistantScope(store, sessionID, messageID, info);
  if (!scopeEligible(store, sessionID, messageID)) {
    finalizeResponse(store, messageID, sessionID, store.active.get(messageID)?.responseEpoch, { authoritative: true });
    return false;
  }
  const observations = observationRuntime(store);
  recordTuiObservationLifecycle(store, "message.updated", properties, event, receivedAt);
  if (typeof info.role === "string") observations.metadata.roles.set(messageID, info.role);
  if (info.role !== "assistant") {
    observations.liveAssistantMessages.delete(messageID);
    if (typeof info.role === "string") store.active.delete(messageID);
    return false;
  }
  const timestamp = eventTimestamp(event, properties);

  if (!isCompleted(info, properties, event)) {
    if (knownCompletedMessage(store, messageID) || isReplayEvent(event, properties)) return false;
    const created = infoTimeValue(info, ["start", "created"]);
    const existing = store.active.get(messageID) ?? store.active.get(pendingKey(sessionID));
    // Do not infer a current response merely from an unfinished recovered record.
    if (created === undefined || created < observations.observedSince || created > receivedAt) return false;
    for (const candidate of store.active.values()) {
      if (candidate.sessionID !== sessionID || candidate.messageID === messageID || !observations.liveAssistantMessages.has(candidate.messageID)) continue;
      if (candidate.startedAt > created) return false;
      observations.liveAssistantMessages.delete(candidate.messageID);
    }
    observations.liveAssistantMessages.add(messageID);
    const runtime = ensureSessionRun(store, sessionID, timestamp);
    const state = getOrCreateActiveState(store.active, messageID, sessionID, timestamp);
    state.responseEpoch = runtime.runEpoch;
    state.ownerMessageID = messageID;
    state.startedAt = Math.min(
      state.startedAt,
      created,
    );
    if (state.observedFromStart === undefined) {
      const cached = cachedContentProgress(observations.metadata, messageID);
      const usage = tokenFields(info.tokens);
      const alreadyGenerating = (usage.output ?? 0) > 0 || (usage.reasoning ?? 0) > 0
        || infoTimeValue(info, ["firstToken", "firstContent", "firstResponse"]) !== undefined
        || ["in_progress", "in-progress", "recovering", "recovered"].includes(readString(info.status) ?? "");
      state.observedFromStart = !alreadyGenerating && !(existing?.legacy.hasData || existing?.v2.hasData)
        && ![...cached.parts.values()].some((part) => part.snapshotBytes > 0 || part.deltaBytes > 0);
      state.progress = mergeContentProgress(createContentProgress({ fromCurrentStart: state.observedFromStart }), state.progress ?? cached);
      observations.metadata.progress.set(messageID, state.progress!);
    }
    bindTuiPendingTaints(store, state);
    if (observations.taintedMessages.has(messageID)) taintTuiState(store, state, "previous-response-disruption");
    state.model = state.model ?? modelName(info);
    state.agent = normalizeAgentName(info.agent) ?? state.agent;
    state.cost = state.cost ?? readNumber(info.cost);
    state.fallbackTokens = mergeTokenFields(state.fallbackTokens, tokenFields(info.tokens));
    runtime.activeMessageID = messageID;
    store.active.set(messageID, state);
    store.bump();
    return false;
  }

  if (isReplayEvent(event, properties)) return false;
  const finalized = finalizeResponse(store, messageID, sessionID, store.active.get(messageID)?.responseEpoch,
    { completedAt: infoTimeValue(info, ["completed", "end"]), authoritative: true });
  const previous = previousTuiRecord(store, messageID);
  const openSnapshot = ownValue(store.totalsLedger.open, messageID);
  const snapshot = openSnapshot ?? ownValue(store.totalsLedger.settled, messageID);
  if (snapshot === true) {
    store.completedMessageIDs.add(messageID); observations.metadata.completed.add(messageID);
    store.active.delete(messageID);
    return false;
  }
  let prior: HistoryRecord | OpenContribution | undefined = previous ?? snapshot;
  const snapshotUpdate = coerceCompletionUpdate(snapshot?.update);
  const previousUpdate = coerceCompletionUpdate((previous as MeasuredHistoryRecord | undefined)?.update);
  if (snapshot && snapshotUpdate && (!previousUpdate || isNewerCompletionUpdate(snapshotUpdate, previousUpdate))) prior = snapshot;
  const priorUpdate = coerceCompletionUpdate((prior as MeasuredHistoryRecord | undefined)?.update);
  const fingerprint = createHash("sha256").update(serializeCompletionFact(properties.v2Completion ?? info)).digest("hex");
  const revision = readNumber(event.revision ?? properties.revision);
  const update: CompletionUpdate = { source: "live", instanceID: observations.instanceID, sequence: observations.metadata.nextSequence++, receivedAt,
    ...(revision !== undefined ? { revision } : {}), fingerprint,
    seenFingerprints: [...new Set([...(priorUpdate?.seenFingerprints ?? []), ...(priorUpdate ? [priorUpdate.fingerprint] : []), fingerprint])] };
  if (!isNewerCompletionUpdate(update, priorUpdate)) {
    store.completedMessageIDs.add(messageID); observations.metadata.completed.add(messageID);
    store.active.delete(messageID);
    return false;
  }
  const pendingState = finalized;
  const candidateTokens = makeTokens(info, pendingState, bytesPerToken);
  const exactFields = tokenFields(info.tokens);
  if (prior && (prior.quality ?? "exact") === "exact" && prior.tokens.reasoning > 0 && exactFields.reasoning === undefined) return false;
  const quality: RecordQuality = exactFields.output !== undefined && exactFields.input !== undefined
    && (exactFields.reasoning !== undefined || candidateTokens.reasoning === 0) ? "exact" : "provisional";
  if (prior && (prior.quality ?? "exact") === "exact" && quality === "provisional") return false;
  const state = finalized;
  const tokens = { ...(prior?.tokens ?? makeTokens(info, state, bytesPerToken)), ...exactFields };
  const record = makeHistoryRecord({
    messageID,
    sessionID,
    parentSessionID: parentSessionID(api, sessionID, info, store),
    model: modelName(info) ?? state?.model,
    agent: normalizeAgentName(info.agent) ?? state?.agent ?? (previous?.sessionID === sessionID ? previous.agent : undefined),
    cost: readNumber(info.cost) ?? prior?.cost ?? state?.cost ?? 0,
    tokens,
    samples: calibrateResponseSamples(state ? finalSamples(state) : previous?.samples ?? [], {
      output: tokens.output,
      reasoning: tokens.reasoning,
    }),
    state,
    info,
    completedAt: timestamp,
    quality,
  });
  if (previous) {
    const firstToken = earliestFirstOutput(record.time.start, record.time.completed ?? timestamp, previous.time.firstToken, record.time.firstToken);
    if (firstToken !== undefined) {
      record.time.firstToken = firstToken;
      record.time.firstContent = firstToken;
    }
    if (previous.time.firstResponse !== undefined) record.time = applyFirstResponseSignal(record.time, {
      timestamp: previous.time.firstResponse, source: previous.time.firstResponseSource ?? "content",
      timeSource: previous.time.firstResponseTimeSource ?? "arrival", estimated: previous.time.firstResponseEstimated ?? true,
    });
    record.time.ttft = timeToFirstToken({ time: { ...record.time, ttft: undefined } });
  }
  record.speed = mergeRecordSpeed(record, prior, observations.taintedMessages.has(messageID)
    || (state && finalSamples(state).length > 0 && !record.speed?.generation) ? "invalidated" : "unobserved");
  (record as MeasuredHistoryRecord).update = update;
  commitRecord(store, record, true);
  completeContentMetadata(observations.metadata, messageID);
  observations.liveAssistantMessages.delete(messageID);
  noteTaskRecord(store, api, record);
  return true;
}

function previousTuiRecord(store: RuntimeStore, messageID: string): HistoryRecord | undefined {
  let selected: HistoryLayerCandidate | undefined;
  const consider = (record: HistoryRecord | undefined, source: HistoryLayerCandidate["source"]) => {
    if (!record) return;
    const candidate = { record, quality: record.quality ?? recordQuality(record), source,
      order: source === "disk" ? 0 : store.optimisticOrder.get(messageID) ?? 0 };
    selected = selected ? preferredHistoryLayer(candidate, selected) : candidate;
  };
  consider(store.records.find((record) => record.messageID === messageID), "disk");
  consider(store.diskRecords.find((record) => record.messageID === messageID), "disk");
  consider(store.optimistic.get(messageID), "optimistic");
  if (!selected) {
    for (const runtime of store.sessionRuntime.values()) {
      consider((runtime.contributions.get(messageID) ?? runtime.completedContributions.get(messageID))?.record, "optimistic");
      const compact = retiredContributions.get(runtime)?.get(messageID);
      if (compact) consider({ ...compact, version: 1, messageID, quality: "exact", samples: [] }, "optimistic");
    }
  }
  return selected?.record;
}

function flushIdleStates(
  store: RuntimeStore,
  api: TuiPluginApi,
  sessionID: string,
  bytesPerToken: number,
  completedAt = Date.now(),
): boolean {
  let flushed = false;
  const entries = [...store.active.entries()].filter(([, state]) => state.sessionID === sessionID);
  for (const [key, state] of entries) {
    store.active.delete(key);
    if (!state.legacy.hasData && !state.v2.hasData && Object.keys(state.fallbackTokens).length === 0) continue;
    if (state.messageID.startsWith("__pending__:")) continue;
    const tokens = makeTokens(undefined, state, bytesPerToken);
    const record = makeHistoryRecord({
      messageID: state.messageID,
      sessionID,
      parentSessionID: parentSessionID(api, sessionID, undefined, store),
      model: state.model,
      agent: state.agent,
      cost: state.cost ?? 0,
      tokens,
      samples: calibrateResponseSamples(finalSamples(state), {
        output: tokens.output,
        reasoning: tokens.reasoning,
      }),
      state,
      completedAt,
      quality: "provisional",
    });
    commitRecord(store, record, false);
    flushed = true;
  }
  if (entries.length > 0) store.bump();
  return flushed;
}

function sessionRunStatus(
  type: string,
  properties: ObjectRecord,
  event: CompatibleEvent,
): SessionRunStatus | undefined {
  const normalizedType = type.toLowerCase();
  if (normalizedType === "session.next.retried") return "retry";
  if (normalizedType === "session.next.step.failed") return "idle";
  if (
    normalizedType === "session.idle"
    || normalizedType === "session.error"
    || normalizedType === "session.abort"
    || normalizedType === "session.aborted"
    || normalizedType === "session.cancel"
    || normalizedType === "session.cancelled"
    || normalizedType === "session.stop"
    || normalizedType === "session.stopped"
    || normalizedType === "session.completed"
  ) return "idle";
  if (normalizedType !== "session.status" && !normalizedType.endsWith(".status")) return undefined;
  const value = properties.status
    ?? properties.state
    ?? event.status
    ?? getPath(properties, "info.status")
    ?? getPath(properties, "info.state")
    ?? getPath(event, "info.status")
    ?? getPath(event, "info.state");
  const name = statusName(value)?.toLowerCase();
  if (name === "busy" || name === "retry") return name;
  if (terminalStatus(value)) return "idle";
  return undefined;
}

function isSessionLifecycleEventType(type: string): boolean {
  const normalizedType = type.toLowerCase();
  return normalizedType === "session.idle"
    || normalizedType === "session.status"
    || normalizedType === "session.next.retried"
    || normalizedType === "session.next.step.failed"
    || normalizedType === "session.error"
    || normalizedType === "session.abort"
    || normalizedType === "session.aborted"
    || normalizedType === "session.cancel"
    || normalizedType === "session.cancelled"
    || normalizedType === "session.stop"
    || normalizedType === "session.stopped"
    || normalizedType === "session.completed";
}

function finishSessionRun(
  store: RuntimeStore,
  api: TuiPluginApi,
  sessionID: string,
  bytesPerToken: number,
  completedAt: number,
): boolean {
  const runtime = getSessionRuntime(store, sessionID);
  if (!sessionLifecycleFactBelongsToCurrentEpoch(runtime, completedAt)) return false;
  const hadActive = [...store.active.values()].some((state) => state.sessionID === sessionID);
  const wasRunning = runtime.status !== "idle" || hadActive;
  const flushed = flushIdleStates(store, api, sessionID, bytesPerToken, completedAt);
  const frozen = wasRunning ? freezeSessionRun(runtime, completedAt) : undefined;
  runtime.status = "idle";
  runtime.activeMessageID = undefined;
  if (hadActive || flushed || frozen !== undefined || wasRunning) {
    store.bump();
    return true;
  }
  return false;
}

function sessionLifecycleFactBelongsToCurrentEpoch(
  runtime: SessionRuntime,
  timestamp: number,
): boolean {
  const previousCompletion = runtime.lastRunSummary?.completedAt;
  return previousCompletion === undefined || timestamp >= previousCompletion;
}

export function handleSessionLifecycle(
  store: RuntimeStore,
  api: TuiPluginApi,
  type: string,
  properties: ObjectRecord,
  event: CompatibleEvent,
  bytesPerToken: number,
): boolean {
  const sessionID = readSessionID(properties, event);
  if (!sessionID || !scopeEligible(store, sessionID) || isReplayEvent(event, properties)) return false;
  recordTuiObservationLifecycle(store, type, properties, event);
  const status = sessionRunStatus(type, properties, event);
  if (!sessionID || status === undefined) return false;
  const timestamp = eventTimestamp(event, properties);
  if (status !== "idle" && timestamp < observationRuntime(store).observedSince) return false;
  const eventParent = sessionParentFromEvent(type, properties, event);
  if (eventParent) rememberSessionParent(store, sessionID, eventParent);
  const rootSessionID = rootSessionIDFor(store, api, sessionID);
  if (!scopeEligible(store, sessionID)) return false;
  const activity = tuiActivity(store);
  const executionID = readString(event.executionID ?? properties.executionID);
  const runtime = getSessionRuntime(store, sessionID);
  const refinesPartial = status !== "idle" && executionID && !executionID.startsWith("partial:")
    && activity.currentExecutions.get(sessionID)?.startsWith("partial:");
  const fresh = timestamp >= (runtime.runStartedAt ?? -Infinity) || Boolean(refinesPartial);
  if (!recordTuiActivityFact(store, { kind: "lifecycle", sessionID, timestamp, state: status,
    ...(executionID ? { executionID } : {}), parentSessionID: store.sessionParents.get(sessionID) }, event)) return false;
  if (status !== "idle" && fresh && executionID) activity.currentExecutions.set(sessionID, executionID);
  if (refinesPartial) runtime.runStartedAt = Math.min(runtime.runStartedAt ?? timestamp, timestamp);
  const current = fresh && (!executionID || !activity.currentExecutions.has(sessionID)
    || activity.currentExecutions.get(sessionID) === executionID);
  const run = getTaskWallRun(store, rootSessionID);
  if (current) run.lastActivityAt.set(sessionID, timestamp);
  if (status === "idle" && current) {
    const changed = finishSessionRun(store, api, sessionID, bytesPerToken, timestamp);
    run.activeSessions.delete(sessionID);
    if (!tuiActivityTimes(store, rootSessionID, timestamp).active) {
      run.phase = "idle";
      run.lastRunWallTime = { runEpoch: run.runEpoch, startedAt: run.runStartedAt ?? timestamp,
        completedAt: timestamp, wallTime: tuiActivityTimes(store, rootSessionID, timestamp).includingMilliseconds };
    }
    store.bump(); return changed;
  }
  if (status !== "idle" && current && sessionLifecycleFactBelongsToCurrentEpoch(runtime, timestamp)) {
    const previousObservation = activity.runtimeEpochs.get(sessionID);
    if (previousObservation && previousObservation !== activity.instanceID) startSessionRun(runtime, timestamp, status);
    activity.runtimeEpochs.set(sessionID, activity.instanceID);
    transitionSessionRuntime(runtime, status, timestamp);
    if (run.phase === "idle") { run.runEpoch++; run.runStartedAt = timestamp; }
    run.phase = "active"; run.activeSessions.add(sessionID);
  }
  store.bump(); return status === "idle";
}

export function mergeHistoryLayers(
  diskRecords: readonly HistoryRecord[],
  optimistic: ReadonlyMap<string, HistoryRecord>,
  maxRecords: number,
  optimisticQuality?: ReadonlyMap<string, RecordQuality>,
  optimisticOrder?: ReadonlyMap<string, number>,
): HistoryRecord[] {
  const byMessage = new Map<string, HistoryLayerCandidate>();
  for (const record of diskRecords) {
    const candidate: HistoryLayerCandidate = {
      record,
      quality: diskRecordQuality(record),
      source: "disk",
      order: 0,
    };
    const existing = byMessage.get(record.messageID);
    byMessage.set(
      record.messageID,
      existing ? preferredHistoryLayer(candidate, existing) : candidate,
    );
  }
  for (const [messageID, record] of optimistic) {
    const candidate: HistoryLayerCandidate = {
      record,
      quality: optimisticQuality?.get(messageID) ?? recordQualityByObject.get(record) ?? "exact",
      source: "optimistic",
      order: optimisticOrder?.get(messageID) ?? 0,
    };
    const existing = byMessage.get(messageID);
    byMessage.set(
      messageID,
      existing ? preferredHistoryLayer(candidate, existing) : candidate,
    );
  }
  return [...byMessage.values()].map((candidate) => candidate.record).slice(-maxRecords);
}

export function classifyTokenFields(value: unknown): Partial<TokenCounts> {
  return tokenFields(value);
}

function tokenCountsEqual(left: TokenCounts, right: TokenCounts): boolean {
  return left.input === right.input
    && left.output === right.output
    && left.reasoning === right.reasoning
    && left.cacheRead === right.cacheRead
    && left.cacheWrite === right.cacheWrite;
}

export function historyRecordsEquivalent(
  left: HistoryRecord,
  right: HistoryRecord,
): boolean {
  return left.messageID === right.messageID
    && left.sessionID === right.sessionID
    && left.parentSessionID === right.parentSessionID
    && left.model === right.model
    && normalizeAgentName(left.agent) === normalizeAgentName(right.agent)
    && left.cost === right.cost
    && tokenCountsEqual(left.tokens, right.tokens)
    && left.time.start === right.time.start
    && left.time.firstToken === right.time.firstToken
    && left.time.firstContent === right.time.firstContent
    && left.time.firstResponse === right.time.firstResponse
    && left.time.firstResponseSource === right.time.firstResponseSource
    && left.time.firstResponseTimeSource === right.time.firstResponseTimeSource
    && left.time.firstResponseEstimated === right.time.firstResponseEstimated
    && left.time.completed === right.time.completed
    && left.time.ttft === right.time.ttft
    && left.time.duration === right.time.duration
    && (left.quality ?? "exact") === (right.quality ?? "exact")
    && sameSpeedContribution(left.speed, right.speed)
    && JSON.stringify(coerceCompletionUpdate((left as MeasuredHistoryRecord).update)) === JSON.stringify(coerceCompletionUpdate((right as MeasuredHistoryRecord).update));
}

function recordCompletedAt(record: HistoryRecord): number {
  return record.time.completed ?? record.time.start;
}

function recordQuality(record: HistoryRecord): RecordQuality {
  return recordQualityByObject.get(record) ?? "exact";
}

function diskRecordQuality(record: HistoryRecord): RecordQuality {
  if (record.quality === "provisional" || record.quality === "exact") return record.quality;
  // HistoryRecord predates the in-memory quality marker. A persisted record
  // with timing/sample calibration is treated as complete; older snapshots
  // without that evidence remain provisional.
  return record.time.firstToken !== undefined
    || record.time.ttft !== undefined
    || record.samples.length > 0
    ? "exact"
    : "provisional";
}

function removeOptimisticRecord(store: RuntimeStore, messageID: string): void {
  store.optimistic.delete(messageID);
  store.optimisticQuality.delete(messageID);
  store.optimisticOrder.delete(messageID);
}

/** A canonical reversible contribution retires a full response even after its
 * history row has been trimmed. Compact ID/revision/scope evidence stays in totals. */
export function retireCanonicalResponses(store: RuntimeStore): void {
  const confirmed = (id: string, record?: HistoryRecord) => {
    if (record && !scopeEligible(store, record.sessionID, id)) return true;
    const snapshot = ownValue(store.totalsLedger.open, id) ?? ownValue(store.totalsLedger.settled, id);
    if (!snapshot || (snapshot !== true && snapshot.quality !== "exact")) return false;
    if (snapshot === true || snapshot.excluded || !record) return true;
    const next = coerceCompletionUpdate(snapshot.update);
    const previous = coerceCompletionUpdate((record as MeasuredHistoryRecord).update);
    return next && previous ? next.fingerprint === previous.fingerprint || isNewerCompletionUpdate(next, previous)
      : tokenCountsEqual(snapshot.tokens, record.tokens) && snapshot.cost === record.cost;
  };
  for (const [id, record] of store.optimistic) if (confirmed(id, record)) removeOptimisticRecord(store, id);
  for (const [id, state] of store.active) if (confirmed(id)) {
    finalizeResponse(store, id, state.sessionID, state.responseEpoch, { authoritative: true });
  }
  for (const runtime of store.sessionRuntime.values()) {
    for (const source of [runtime.contributions, runtime.completedContributions]) {
      for (const [id, contribution] of source) if (confirmed(id, contribution.record)) {
        let compact = retiredContributions.get(runtime);
        if (!compact) { compact = new Map(); retiredContributions.set(runtime, compact); }
        compact.set(id, compactContribution(contribution.record, contribution.runEpoch));
        source.delete(id); completeContentMetadata(observationRuntime(store).metadata, id);
      }
    }
  }
  retireContentMetadata(observationRuntime(store).metadata, new Set(store.active.keys()));
  for (const [id, last] of store.lastCompletedBySession) if (confirmed(last.record.messageID, last.record) && last.record.samples.length) {
    store.lastCompletedBySession.set(id, { ...last, record: { ...last.record, samples: [] } });
  }
}

export function hydrateHistoryState(
  store: RuntimeStore,
  diskRecords: readonly HistoryRecord[],
): void {
  for (const record of diskRecords) {
    if (record.time.completed !== undefined && record.quality !== "provisional") finalizeResponse(store, record.messageID, record.sessionID,
      store.active.get(record.messageID)?.responseEpoch, { completedAt: record.time.completed, authoritative: true });
    if (!scopeEligible(store, record.sessionID, record.messageID) || scopedRecords(store, [record]).length === 0) continue;
    const overlay = store.optimistic.get(record.messageID);
    let selected = record;
    if (overlay) {
      const overlayQuality = store.optimisticQuality.get(record.messageID)
        ?? recordQualityByObject.get(overlay)
        ?? "provisional";
      const preferred = preferredHistoryLayer(
        { record, quality: diskRecordQuality(record), source: "disk", order: 0 },
        {
          record: overlay,
          quality: overlayQuality,
          source: "optimistic",
          order: store.optimisticOrder.get(record.messageID) ?? 0,
        },
      );
      selected = preferred.record;
      if (preferred.source === "optimistic") {
        const overlay = preferred.record;
        store.optimistic.set(record.messageID, overlay);
        if (overlayQuality === "exact") store.completedMessageIDs.add(record.messageID);
        const existing = store.lastCompletedBySession.get(overlay.sessionID);
        if (
          overlayQuality === "exact"
          && (existing === undefined || recordCompletedAt(overlay) >= recordCompletedAt(existing.record))
        ) {
          const runtime = store.sessionRuntime.get(overlay.sessionID);
          store.lastCompletedBySession.set(
            overlay.sessionID,
            makeLastCompletedSnapshot(overlay, runtime?.runEpoch ?? 0),
          );
        }
        store.completedMessageIDs.add(overlay.messageID);
        const overlayRuntime = store.sessionRuntime.get(overlay.sessionID);
        if (overlayRuntime?.contributions.has(overlay.messageID)) {
          applyRecordToSessionRuntime(overlayRuntime, overlay, "exact");
        }
        continue;
      }
      if (preferred.record !== record) {
        // Disk has confirmed canonical usage but still lacks observed identity.
        // Retain that metadata on the confirmed snapshot until disk catches up.
        store.optimistic.set(record.messageID, selected);
        store.optimisticQuality.set(record.messageID, diskRecordQuality(record));
      } else removeOptimisticRecord(store, record.messageID);
    }
    store.completedMessageIDs.add(record.messageID);
    const runtime = store.sessionRuntime.get(record.sessionID);
    if (runtime?.contributions.has(record.messageID)) {
      applyRecordToSessionRuntime(runtime, selected, "exact");
    }
    const existing = store.lastCompletedBySession.get(record.sessionID);
    if (
      existing === undefined
      || recordCompletedAt(record) >= recordCompletedAt(existing.record)
    ) {
      store.lastCompletedBySession.set(
        record.sessionID,
        makeLastCompletedSnapshot(selected, runtime?.runEpoch ?? 0),
      );
    }
  }
  retireCanonicalResponses(store);
}

type SourceReadOutcome = "loaded" | "missing" | { error: string };
type LedgerSnapshot<T> = { key: string; value: T };
type SourceSnapshots = {
  history: Map<string, LedgerSnapshot<HistoryRecord[]>>;
  totals: Map<string, LedgerSnapshot<TotalsLedger>>;
  historyUnion?: LedgerSnapshot<HistoryRecord[]>;
  totalsUnion?: LedgerSnapshot<TotalsLedger>;
  projection?: {
    history?: HistoryRecord[]; ledger: TotalsLedger; records: HistoryRecord[]; disk: HistoryRecord[];
    registry: ScopeRegistry; revision: number; parents: number; last: LastCompletedSnapshot[]; maxRecords: number;
  };
  runs: Map<string, { cursor?: ActivityReadCursor; archive: ActivityArchive }>;
  runPaths: string[];
  outcomes: Map<string, { ledger: keyof TuiSourcePaths; path: string; result: SourceReadOutcome }>;
};
const sourceSnapshots = new WeakMap<RuntimeStore, SourceSnapshots>();
function snapshotsFor(store: RuntimeStore): SourceSnapshots {
  let value = sourceSnapshots.get(store);
  if (!value) {
    value = { history: new Map(), totals: new Map(), runs: new Map(), runPaths: [], outcomes: new Map() };
    sourceSnapshots.set(store, value);
  }
  return value;
}
function physicalPaths(paths: string | readonly string[]): string[] {
  return [...new Set((typeof paths === "string" ? [paths] : paths).map((path) => resolve(path)))];
}

async function readLedgerSnapshot<T>(path: string, previous: LedgerSnapshot<T> | undefined,
  parse: (content: string) => T): Promise<LedgerSnapshot<T>> {
  // Every attempt, including a retry, must validate the actual reader first.
  const file = await openLedgerReader(path);
  try {
    const { dev, ino, mtimeNs, ctimeNs, size } = await file.stat({ bigint: true });
    const key = `${dev}:${ino}:${mtimeNs}:${ctimeNs}:${size}`;
    if (previous?.key === key) return previous;
    return { key, value: parse(await file.readFile("utf8")) };
  } finally { await file.close(); }
}

// Compare the ordered inputs, not a dirty flag: a superseded drain may have
// updated individual snapshots without ever applying their union.
function unionKey<T>(paths: string[], files: Map<string, LedgerSnapshot<T>>, limit?: number): string {
  return JSON.stringify([limit, paths.map((path) => [path, files.get(path)?.key])]);
}

export async function reloadHistory(
  store: RuntimeStore,
  api: TuiPluginApi,
  path: string | readonly string[],
  totalsPath: string | readonly string[],
  maxRecords: number,
  generation = store.historyGeneration,
): Promise<void> {
  if (store.disposed) return;
  const sourceEpoch = store.sourceEpoch;
  const snapshots = snapshotsFor(store);
  const histories = physicalPaths(path), totals = physicalPaths(totalsPath);
  let diskRecords: HistoryRecord[] | undefined;
  let historyLoaded = false;
  for (const file of histories) {
    try {
      const previous = snapshots.history.get(file);
      const snapshot = await readLedgerSnapshot(file, previous, parseHistoryJsonl);
      if (store.disposed || sourceEpoch !== store.sourceEpoch) return;
      // A repeated read may still retire live work, even if this generation
      // is superseded. An idle snapshot has already admitted its completions.
      if (snapshot !== previous || store.active.size || store.sessionRuntime.size || observationRuntime(store).liveAssistantMessages.size) {
        for (const record of snapshot.value) {
          if (record.time.completed === undefined || record.quality === "provisional") continue;
          finalizeResponse(store, record.messageID, record.sessionID, store.active.get(record.messageID)?.responseEpoch,
            { completedAt: record.time.completed, authoritative: true });
        }
      }
      if (generation !== store.historyGeneration) return;
      snapshots.history.set(file, snapshot); historyLoaded = true;
      sourceReadResult(store, "history", "loaded", file, snapshot === previous);
    } catch (error) {
      if (store.disposed || sourceEpoch !== store.sourceEpoch) return;
      if (generation === store.historyGeneration) {
        sourceReadError(store, "history", error, file);
        if (!isNodeError(error) || error.code !== "ENOENT") warnWithToast(api, "history read failed", error);
      }
    }
  }
  if (store.disposed || sourceEpoch !== store.sourceEpoch) return;
  if (generation !== store.historyGeneration) return;
  if (historyLoaded) {
    const key = unionKey(histories, snapshots.history, maxRecords);
    if (snapshots.historyUnion?.key !== key) {
      const multipleSources = histories.length > 1;
      let value = mergeHistoryLayers(histories.flatMap((file) => snapshots.history.get(file)?.value ?? []), new Map(),
        multipleSources ? Number.MAX_SAFE_INTEGER : maxRecords);
      // Cross-file windows use time order; live optimistic admission order stays intact.
      if (multipleSources) value = value
        .sort((left, right) => (left.time.completed ?? left.time.start) - (right.time.completed ?? right.time.start)
          || left.messageID.localeCompare(right.messageID))
        .slice(-maxRecords);
      snapshots.historyUnion = { key, value };
    }
    diskRecords = snapshots.historyUnion.value;
  }

  let totalsLedger: TotalsLedger | undefined;
  let totalsLoaded = false;
  for (const file of totals) {
    try {
      const previous = snapshots.totals.get(file);
      const snapshot = await readLedgerSnapshot(file, previous, (content) => coerceTotalsSnapshot(JSON.parse(content)));
      if (store.disposed || sourceEpoch !== store.sourceEpoch || generation !== store.historyGeneration) return;
      snapshots.totals.set(file, snapshot); totalsLoaded = true;
      sourceReadResult(store, "totals", "loaded", file, snapshot === previous);
    } catch (error) {
      if (store.disposed || sourceEpoch !== store.sourceEpoch || generation !== store.historyGeneration) return;
      sourceReadError(store, "totals", error, file);
      if (!isNodeError(error) || error.code !== "ENOENT") warnWithToast(api, "totals read failed", error);
    }
  }
  if (store.disposed || sourceEpoch !== store.sourceEpoch || generation !== store.historyGeneration) return;
  if (totalsLoaded) {
    try {
      const key = unionKey(totals, snapshots.totals);
      if (snapshots.totalsUnion?.key !== key) {
        const value = mergeTotalsSources(totals.flatMap((file) => {
          const ledger = snapshots.totals.get(file); return ledger ? [ledger.value] : [];
        }));
        snapshots.totalsUnion = { key, value };
      }
      totalsLedger = snapshots.totalsUnion.value;
      if (snapshots.outcomes.delete("totals:union")) {
        const last = totals[totals.length - 1];
        sourceReadResult(store, "totals", snapshots.outcomes.get(`totals:${last}`)!.result, last);
      }
    } catch (error) {
      sourceReadError(store, "totals", error, "union");
      warnWithToast(api, "totals sources cannot be combined", error);
    }
  }

  if (totalsLedger) {
    store.totalsLedger = totalsLedger;
  }
  // Each successful ledger remains independently useful. A failed history read
  // cannot block fresh totals, and a missing/failed totals read cannot erase the
  // same source's cumulative snapshot or its history detail window.
  if (diskRecords === undefined && !totalsLedger) return;
  const model = tuiReadModel(store), prior = snapshots.projection;
  model.bindProof((api as TuiPluginApi & { [parentProofPort]?: ParentProofPort })[parentProofPort]);
  // Live runtimes and overlays also need LAST/contribution reconciliation;
  // they do not all publish revisions. Only skip a stable disk-only view.
  const diskOnly = !store.optimistic.size && !store.active.size && !store.sessionRuntime.size && !store.taskRuns.size
    && !store.messageScopes.size;
  if (diskOnly && prior && prior.maxRecords === maxRecords && prior.history === diskRecords && prior.ledger === store.totalsLedger
    && prior.records === store.records && prior.disk === store.diskRecords && prior.registry === store.sourceScopes
    && prior.revision === store.sourceScopes.revision && prior.parents === model.parentVersion && store.sessionParents === model.parents
    && prior.last.length === store.lastCompletedBySession.size
    && prior.last.every((last) => store.lastCompletedBySession.get(last.record.sessionID) === last)) {
    retireCanonicalResponses(store);
    return;
  }
  snapshots.projection = undefined;
  store.diskRecords = (diskRecords ?? store.diskRecords).map((record) => withCanonicalLedgerSpeed(store.totalsLedger, record));
  model.syncScopes();
  model.historyParents(store.diskRecords);
  store.sourceScopes = createScopeRegistry(collectSessionScopeEvidence(store.diskRecords, model.scopes));
  for (const [id, record] of store.optimistic) {
    store.optimistic.set(id, withCanonicalLedgerSpeed(store.totalsLedger, record));
  }
  for (const [sessionID, last] of store.lastCompletedBySession) {
    // A newly discovered ledger can exclude the former LAST. Evict it before
    // hydration so the most recent eligible response can take its place now.
    if (!scopeEligible(store, sessionID, last.record.messageID)) {
      store.lastCompletedBySession.delete(sessionID);
      continue;
    }
    const record = withCanonicalLedgerSpeed(store.totalsLedger, last.record);
    if (record !== last.record) store.lastCompletedBySession.set(sessionID, makeLastCompletedSnapshot(record, last.runEpoch));
  }
  repairKnownParents(store);
  hydrateHistoryState(store, store.diskRecords);
  store.records = scopedRecords(store, mergeHistoryLayers(
    store.diskRecords,
    store.optimistic,
    maxRecords,
    store.optimisticQuality,
    store.optimisticOrder,
  ));
  refreshScopeProjection(store);
  if (diskOnly) snapshots.projection = {
    history: diskRecords, ledger: store.totalsLedger, records: store.records, disk: store.diskRecords,
    registry: store.sourceScopes, revision: store.sourceScopes.revision, parents: model.parentVersion,
    last: [...store.lastCompletedBySession.values()], maxRecords,
  };
}

export async function reloadActivity(
  store: RuntimeStore,
  api: TuiPluginApi,
  path: string | readonly string[],
  generation = store.activityGeneration,
): Promise<boolean> {
  if (store.disposed) return false;
  const sourceEpoch = store.sourceEpoch;
  const value = tuiActivity(store), selection = value.selection;
  const token = ++selection.readToken;
  selection.retryNeeded = false;
  const model = tuiReadModel(store);
  model.bindProof((api as TuiPluginApi & { [parentProofPort]?: ParentProofPort })[parentProofPort]);
  const snapshots = snapshotsFor(store), paths = physicalPaths(path);
  try {
    // A move can pull in several large ledgers. Keep only one parser and
    // its temporary dedupe table live at once; publish the batch together.
    const reads: { file: string; delta?: Awaited<ReturnType<typeof readActivityDelta>>; error?: unknown }[] = [];
    for (const file of paths) {
      try { reads.push({ file, delta: await readActivityDelta(file, snapshots.runs.get(file)?.cursor, true) }); }
      catch (error) { reads.push({ file, error }); }
      if (store.disposed || sourceEpoch !== store.sourceEpoch || generation !== store.activityGeneration || token !== selection.readToken) {
        selection.counters.staleReads++; return false;
      }
    }
    let reset = JSON.stringify(paths) !== JSON.stringify(snapshots.runPaths);
    const added: ActivityEvent[] = [];
    let succeeded = false;
    for (const read of reads) {
      if (!read.delta) {
        const error = read.error;
        if (error instanceof Error && /(?:Activity ledger (?:changed|truncated)|Ledger identity changed)/.test(error.message)) {
          selection.retryNeeded = true; selection.counters.readRetries++;
        } else { sourceReadError(store, "runs", error, read.file); warnWithToast(api, "activity read failed", error); }
        continue;
      }
      const delta = read.delta;
      if (!delta.cursor) { sourceReadResult(store, "runs", "missing", read.file); continue; }
      succeeded = true;
      sourceReadResult(store, "runs", "loaded", read.file, delta.mode === "unchanged");
      if (delta.mode === "unchanged") continue;
      if (delta.mode === "reset") {
        reset = true;
        snapshots.runs.set(read.file, { cursor: delta.cursor, archive: delta.archive! });
      } else {
        const snapshot = snapshots.runs.get(read.file)!;
        snapshot.archive.append(delta.events);
        if (!reset) for (const fact of delta.events) added.push(fact);
        snapshot.cursor = delta.cursor;
      }
    }
    if (!succeeded) return false;
    if (!reset && !added.length) return !selection.retryNeeded;
    // The selector already deduplicates normalized facts by their entire payload.
    // Reuse its result instead of serializing and indexing the whole ledger twice.
    const events: ActivityRef[] = [];
    // Keep the physical boundary for ancestry: append order is meaningful
    // within a ledger, but the order of a session's directories is not.
    for (const [index, read] of reads.entries()) {
      const facts = reset ? snapshots.runs.get(read.file)?.archive.refs ?? [] : read.delta?.events ?? [];
      model.canonicalParents(parentFacts(facts), reset && index === 0, read.file);
      if (reset && reads.length > 1) for (const fact of facts) events.push(fact);
    }
    let accepted: readonly ActivityRef[];
    if (reset) {
      const input = reads.length === 1 ? snapshots.runs.get(reads[0].file)!.archive.refs : events;
      value.canonical = store.activityRefs = selection.reset(input);
      accepted = store.activityRefs;
      selection.counters.canonicalArrayCopies += accepted.length;
    } else {
      selection.patch();
      const appended = selection.addCanonical(added);
      for (const fact of appended) store.activityRefs.push(activityRef(fact));
      accepted = appended;
    }
    selection.patch();
    store.activityGeneration = generation;
    // Legacy facts have no SDK identity. Only a complete chain observed during
    // this observation can confirm a legacy overlay; V2 uses execution/source IDs.
    for (const sessionID of value.candidates) {
      if (!scopeEligible(store, sessionID) || value.currentExecutions.has(sessionID)) continue;
      const rootID = activityRootSessionID(store, sessionID);
      const run = findTaskWallRun(store, rootID, sessionID);
      if (!run || run.phase !== "active" || run.runStartedAt === undefined) continue;
      const lastActive = run.lastActivityAt.get(sessionID) ?? run.runStartedAt;
      for (const summary of selection.legacy.get(sessionID)?.values() ?? []) {
        const terminal = summary.latest;
        if (!terminal || terminal.kind !== "lifecycle" || summary.stable || terminal.state === "busy" || terminal.state === "retry"
          || terminal.timestamp < lastActive || terminal.observedAt < observationRuntime(store).observedSince) continue;
        if (!summary.earliestActive || summary.earliestActive.timestamp < observationRuntime(store).observedSince || summary.earliestActive.timestamp > lastActive) continue;
        const currentID = ownedMessageID(store, sessionID);
        const current = currentID ? store.active.get(currentID) : undefined;
        if (current?.sessionID === sessionID && observationRuntime(store).liveAssistantMessages.has(current.messageID)
          && current.startedAt > terminal.timestamp) continue;
        selection.retireLegacy(sessionID, terminal.timestamp);
        finishSessionRun(store, api, sessionID, DEFAULT_BYTES_PER_TOKEN, terminal.timestamp);
        run.lastActivityAt.set(sessionID, terminal.timestamp); run.activeSessions.delete(sessionID); value.candidates.delete(sessionID);
        if (!tuiActivityTimes(store, rootID, terminal.timestamp).active) {
          run.phase = "idle"; run.lastRunWallTime = { runEpoch: run.runEpoch, startedAt: run.runStartedAt ?? terminal.timestamp,
            completedAt: terminal.timestamp, wallTime: tuiActivityTimes(store, rootID, terminal.timestamp).includingMilliseconds };
        }
        break;
      }
    }
    // Commit the stateless cursor only after all current-generation application.
    snapshots.runPaths = paths;
    selection.cursor = paths.length === 1 ? snapshots.runs.get(paths[0])?.cursor : undefined;
    if (accepted.length || reset) store.bump();
    return !selection.retryNeeded;
  } catch (error) {
    if (store.disposed || sourceEpoch !== store.sourceEpoch || generation !== store.activityGeneration || token !== selection.readToken) { selection.counters.staleReads++; return false; }
    selection.retryNeeded = error instanceof Error && /(?:Activity ledger (?:changed|truncated)|Ledger identity changed)/.test(error.message);
    if (selection.retryNeeded) {
      // Replacement/truncation is retried by the existing reload drain with
      // the previous cursor intact; it is not a user-actionable I/O failure.
      selection.counters.readRetries++;
      return false;
    }
    sourceReadError(store, "runs", error);
    warnWithToast(api, "activity read failed", error);
    return false;
  }
}

export function resolveOptions(value: unknown): TuiOptions {
  const options = asRecord(value);
  const maxRecordsValue = readNumber(options?.maxRecords);
  const bytesPerTokenValue = readNumber(options?.bytesPerToken);
  return {
    historyPath: readString(options?.historyPath),
    runsPath: readString(options?.runsPath),
    totalsPath: readString(options?.totalsPath),
    maxRecords: maxRecordsValue !== undefined && maxRecordsValue > 0
      ? Math.max(1, Math.floor(maxRecordsValue))
      : DEFAULT_MAX_RECORDS,
    bytesPerToken: bytesPerTokenValue !== undefined && bytesPerTokenValue > 0
      ? bytesPerTokenValue
      : DEFAULT_BYTES_PER_TOKEN,
    enabled: options?.enabled !== false,
    keybinds: resolvePluginKeybinds(options?.keybinds),
  };
}

// Keep native key strings (commas and <leader> included) intact for the host.
function isKeybindValue(value: unknown): value is BindingValue {
  if (value === false || typeof value === "string") return true;
  if (Array.isArray(value)) return value.every((item) => !Array.isArray(item) && item !== false && isKeybindValue(item));
  const item = asRecord(value);
  if (!item) return false;
  if (typeof item.name === "string") {
    return ["ctrl", "shift", "meta", "alt", "option", "super", "hyper"].every((flag) => item[flag] === undefined || typeof item[flag] === "boolean");
  }
  return typeof item.key === "string" || (isRecord(item.key) && typeof item.key.name === "string" && isKeybindValue(item.key));
}

function resolvePluginKeybinds(value: unknown): BindingConfig | undefined {
  const input = asRecord(value);
  if (!input) return undefined;
  const result: Record<string, BindingValue> = {};
  for (const name of [COMMAND_NAME, DETAILS_COMMAND_NAME]) {
    if (isKeybindValue(input[name])) result[name] = input[name];
  }
  return result;
}

export function tokenPulseBindings(options: TuiOptions) {
  const config: BindingConfig = {
    [COMMAND_NAME]: "ctrl+shift+t",
    [DETAILS_COMMAND_NAME]: "ctrl+shift+y",
    ...options.keybinds,
  };
  // These two commands only need native keys/Binding objects, not V1's runtime
  // keymap package (which the V2 host no longer resolves).
  return [COMMAND_NAME, DETAILS_COMMAND_NAME].flatMap((cmd) => {
    const value = config[cmd];
    if (value === false || value === "none") return [];
    const items = Array.isArray(value) ? value : [value];
    return items.filter((item) => item !== "none" && item !== undefined).map((item) => {
      const binding = asRecord(item);
      return (binding && "key" in binding ? { ...binding, cmd } : { key: item, cmd }) as NonNullable<Parameters<TuiPluginApi["keymap"]["registerLayer"]>[0]["bindings"]>[number];
    });
  });
}

export function resolveHistoryPath(api: TuiPluginApi, configuredPath: string | undefined): string {
  const base = api.state.path.worktree
    && api.state.path.worktree !== "/"
    ? api.state.path.worktree
    : api.state.path.directory;
  return readOnlyHistoryPath(base, configuredPath);
}

export function createRuntimeStore(maxRecords: number, observedSince = Date.now()): RuntimeStore {
  return createRoot((disposeSignals): RuntimeStore => {
    const [revision, setRevision] = createSignal(0);
    const [clockRevision, setClockRevision] = createSignal(0);
    let view: WeakRef<ActivityEvent[]> | undefined;
    let viewed: WeakRef<ActivityRef[]> | undefined;
    const store: RuntimeStore = {
      sourceEpoch: 0,
      sourceState: { status: "waiting-metadata", epoch: 0, live: false },
      maxRecords,
      diskRecords: [],
      records: [],
      optimistic: new RevisionMap<string, HistoryRecord>(),
      optimisticQuality: new Map<string, RecordQuality>(),
      optimisticOrder: new Map<string, number>(),
      nextOptimisticOrder: 1,
      active: new Map<string, ActiveState>(),
      completedMessageIDs: new Set<string>(),
      sessionRuntime: new Map<string, SessionRuntime>(),
      taskRuns: new Map<string, TaskWallRun>(),
      sessionParents: new Map<string, string | null>(),
      sourceScopes: createScopeRegistry(),
      messageScopes: new Map(),
      totalsLedger: emptyTotalsLedger(),
      lastCompletedBySession: new Map<string, LastCompletedSnapshot>(),
      activityRefs: [],
      // The raw event view is for explicit inspection/restoration, not normal
      // rendering. Don't pin expanded history after a caller releases it.
      get activityEvents() {
        const prior = view?.deref();
        if (viewed?.deref() === this.activityRefs && prior?.length === this.activityRefs.length) return prior;
        viewed = new WeakRef(this.activityRefs);
        const events = this.activityRefs.map(activityValue);
        view = new WeakRef(events);
        return events;
      },
      set activityEvents(events: ActivityEvent[]) {
        this.activityRefs = events;
        viewed = new WeakRef(events);
        view = new WeakRef(events);
      },
      activityGeneration: 0,
      pulseExpanded: false,
      historyGeneration: 0,
      revision,
      clockRevision,
      tick: () => setClockRevision((value) => value + 1),
      bump: () => setRevision((value) => value + 1),
      disposed: false,
      disposeSignals,
    };
    observationRuntime(store).observedSince = observedSince;
    return store;
  });
}

function once(dispose: () => void): () => void {
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    dispose();
  };
}

function shortTail(value: string | undefined, maxLength = 12): string {
  if (!value) return "-";
  if (value.length <= maxLength) return value;
  return `...${value.slice(-(maxLength - 3))}`;
}

function truncateMiddle(value: string | undefined, maxLength: number): string {
  if (!value) return "-";
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return value.slice(0, maxLength);
  const left = Math.ceil((maxLength - 3) / 2);
  const right = maxLength - 3 - left;
  return `${value.slice(0, left)}...${value.slice(-right)}`;
}

function generatedTokens(tokens: TokenCounts): number {
  return tokens.output + tokens.reasoning;
}

export function totalTokens(tokens: TokenCounts): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.reasoning;
}

function recordsWithKnownParents(
  records: readonly HistoryRecord[],
  store?: RuntimeStore,
): HistoryRecord[] {
  if (!store || store.sessionParents.size === 0) return [...records];
  return records.map((record) => rewriteRecordParent(record, store.sessionParents.get(record.sessionID)));
}

export function cacheHitRate(tokens: TokenCounts): number | undefined {
  const denominator = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  if (!Number.isFinite(denominator) || denominator <= 0) return undefined;
  const rate = tokens.cacheRead / denominator;
  return Number.isFinite(rate) ? rate : undefined;
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  if (absolute < 1000) return `${sign}${Math.round(absolute)}`;
  const units = ["k", "M", "B"];
  let scaled = absolute;
  let unitIndex = -1;
  while (scaled >= 1000 && unitIndex < units.length - 1) {
    scaled /= 1000;
    unitIndex += 1;
  }
  const decimals = unitIndex === 0 ? (scaled >= 100 ? 0 : 1) : 1;
  const divisors = [1_000, 1_000_000, 1_000_000_000];
  const rendered = formatScaledUnit(absolute, divisors[unitIndex] ?? 1_000, decimals, unitIndex === 0);
  return `${sign}${rendered}${units[unitIndex]}`;
}

function formatFullNumber(value: number): string {
  return (Number.isFinite(value) ? value : 0).toLocaleString("en-US", { maximumFractionDigits: 20 });
}

function formatScaledUnit(
  absolute: number,
  divisor: number,
  decimals: number,
  trimTrailingZero: boolean,
): string {
  let rendered: string;
  if (decimals <= 0) {
    rendered = String(Math.round(absolute / divisor));
  } else {
    const factor = 10 ** decimals;
    const rounded = Math.round(absolute / (divisor / factor));
    const whole = Math.trunc(rounded / factor);
    const fraction = Math.abs(rounded % factor);
    rendered = `${whole}.${String(fraction).padStart(decimals, "0")}`;
  }
  if (trimTrailingZero) rendered = rendered.replace(/\.0$/, "");
  return rendered;
}

export function formatCacheHitRate(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return "--";
  return `${Math.round(Math.max(0, Math.min(1, rate)) * 100)}%`;
}

export function formatPulseMetrics(tokens: TokenCounts, width = Number.POSITIVE_INFINITY, taskTimeMs?: number): string {
  const timeLabel = taskTimeMs !== undefined && Number.isFinite(taskTimeMs) && taskTimeMs >= 0
    ? formatDuration(taskTimeMs).replace(/\s+/g, "") : "--";
  const fields = [
    `${formatFullNumber(totalTokens(tokens))} total`,
    `cache ${formatCacheHitRate(cacheHitRate(tokens))}`, `time ${timeLabel}`,
  ];
  return wrapMetricFields(fields, width);
}

function wrapMetricFields(fields: readonly string[], width: number): string {
  const lines: string[] = [];
  for (const field of fields) {
    const previous = lines[lines.length - 1];
    if (previous !== undefined && previous.length + 3 + field.length <= width) {
      lines[lines.length - 1] = `${previous} · ${field}`;
    } else lines.push(field);
  }
  return lines.join("\n");
}

export function formatPulseSummary(tokens: TokenCounts): string {
  return `+ Token Pulse  ${formatPulseMetrics(tokens)}`;
}

function formatCost(value: number): string {
  return `$${formatNumber(value, 4)}`;
}

function formatTime(timestamp: number | undefined): string {
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return "--:--:--";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toISOString().slice(11, 19);
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value.slice(0, width) : value.padEnd(width, " ");
}

export function formatHistoryRow(record: HistoryRecord, width = Number.POSITIVE_INFINITY): string {
  const identity = [
    padRight(formatTime(record.time.completed ?? record.time.start), 8),
    padRight(shortTail(record.sessionID, 11), 11),
    padRight(truncateMiddle(record.model, 14), 14),
  ].join(" ");
  const counts = `${formatFullNumber(record.tokens.output)}/${formatFullNumber(record.tokens.reasoning)}`;
  const cost = formatCost(record.cost);
  const line = `${identity} ${counts.padStart(9)} ${cost.padStart(9)}`;
  if (Buffer.byteLength(line) <= width) return line;
  // Native word wrapping can break at a thousands separator. Move whole values instead.
  return `${identity.trimEnd()}\n${counts}${counts.length + cost.length + 1 <= width ? " " : "\n"}${cost}`;
}

function summaryLines(
  label: string,
  tokens: TokenCounts,
  cost: number,
  responseCount: number,
): string[] {
  return [
    label,
    `  Total tokens (input + generated + cache) ${formatFullNumber(totalTokens(tokens))}`,
    `  Uncached input ${formatFullNumber(tokens.input)}  Cache read (reused) ${formatFullNumber(tokens.cacheRead)}`,
    `  Cache hit rate ${formatCacheHitRate(cacheHitRate(tokens))}`,
    `  Cache write ${formatFullNumber(tokens.cacheWrite)}  Visible output ${formatFullNumber(tokens.output)}`,
    `  Reasoning ${formatFullNumber(tokens.reasoning)}  Generated (output + reasoning) ${formatFullNumber(generatedTokens(tokens))}`,
    `  Model calls ${formatFullNumber(responseCount)}  Estimated cost ${formatCost(cost)}`,
  ];
}

function emptySummaryLines(): string[] {
  const empty = emptyTokenCounts();
  return [
    ...summaryLines("Session only", empty, 0, 0),
    ...summaryLines("Including subagents", empty, 0, 0),
    "No completed responses yet",
  ];
}

// Presentation only: a missing ledger is not an empty, successfully read ledger.
function sourcePartAvailable(store: RuntimeStore, part: "history" | "totals" | "runs"): boolean {
  const source = store.sourceState;
  // Same-source refresh failures retain successful reads, including valid zero
  // snapshots. An omitted part in an explicit loaded map is still unknown.
  return source.loaded ? source.loaded[part] === true : source.status === "ready";
}

export function sourceStatusLabel(store: RuntimeStore): string | undefined {
  const source = store.sourceState;
  if (source.status === "ready") return undefined;
  if (source.status === "partial") return `Historical session metadata unavailable (${source.unavailableSessions?.length ?? 0}) · showing known ledger data`;
  if (source.status === "waiting-metadata") return "Waiting for session metadata";
  if (source.status === "loading") return Object.values(source.loaded ?? {}).some(Boolean)
    ? "Refreshing Token Pulse data" : "Loading Token Pulse data";
  const labels = { history: "history", totals: "totals", runs: "task time", metadata: "session metadata" };
  const failed = (Object.keys(labels) as (keyof typeof labels)[]).filter((part) =>
    source.errors?.[part] || (part !== "metadata" && source.paths && source.missing?.includes(source.paths[part])));
  if (failed.some((part) => part !== "metadata" && source.loaded?.[part])) {
    return `Unable to refresh: ${failed.map((part) => labels[part]).join(", ")} · showing last known data`;
  }
  return `${source.status === "error" ? "Unable to read" : "Missing ledger"}: ${failed.map((part) => labels[part]).join(", ") || "Token Pulse data"}`;
}

function usageIsKnown(store: RuntimeStore, totals: SessionDirectTotals | undefined, sessionID?: string): boolean {
  return sourcePartAvailable(store, "totals") || totalsHaveUsage(totals)
    || (!!sessionID && ownValue(store.totalsLedger.sessions, sessionID) !== undefined);
}

interface PulseMetric {
  label: string;
  value: string;
}

interface PulseSectionData {
  label: string;
  tokens: TokenCounts;
  cost: number;
  responseCount: number;
}

function pulseMetricRows(
  tokens: TokenCounts,
  cost: number,
  responseCount: number,
  known = true,
): PulseMetric[] {
  const metrics = [
    { label: "Total tokens (input + generated + cache)", value: formatFullNumber(totalTokens(tokens)) },
    { label: "Uncached input", value: formatFullNumber(tokens.input) },
    { label: "Cache read (reused)", value: formatFullNumber(tokens.cacheRead) },
    { label: "Cache hit rate", value: formatCacheHitRate(cacheHitRate(tokens)) },
    { label: "Cache write", value: formatFullNumber(tokens.cacheWrite) },
    { label: "Visible output", value: formatFullNumber(tokens.output) },
    { label: "Reasoning", value: formatFullNumber(tokens.reasoning) },
    { label: "Generated", value: formatFullNumber(generatedTokens(tokens)) },
    { label: "Model calls", value: formatFullNumber(responseCount) },
    { label: "Estimated cost", value: formatCost(cost) },
  ];
  return known ? metrics : metrics.map((metric) => ({ ...metric, value: "--" }));
}

function PulseMetricGrid(props: {
  theme: TuiPluginApi["theme"];
  rows: readonly (readonly PulseMetric[])[];
}): JSX.Element {
  return (
    <box flexDirection="column" width="100%">
      {props.rows.map((row) => (
        <box flexDirection="row" width="100%" columnGap={1}>
          {row.map((metric) => (
            <box flexDirection="column" flexBasis={0} flexGrow={1} minWidth={0}>
              <text fg={props.theme.current.textMuted} wrapMode="word">
                {metric.label}
              </text>
              <text fg={props.theme.current.text} wrapMode="word">
                {metric.value}
              </text>
            </box>
          ))}
        </box>
      ))}
    </box>
  );
}

function PulseSection(props: {
  theme: TuiPluginApi["theme"];
  section: PulseSectionData;
  known?: boolean;
}): JSX.Element {
  const metrics = createMemo(() => pulseMetricRows(props.section.tokens, props.section.cost, props.section.responseCount, props.known ?? true));
  return (
    <box flexDirection="column" width="100%" paddingTop={1}>
      <text fg={props.theme.current.accent} wrapMode="word" flexShrink={0}>
        {props.section.label}
      </text>
      <PulseMetricGrid
        theme={props.theme}
        rows={[
          [metrics()[0]],
          [metrics()[1], metrics()[2]],
          [metrics()[3], metrics()[4]],
          [metrics()[5], metrics()[6]],
          [metrics()[7], metrics()[8]],
          [metrics()[9]],
        ]}
      />
    </box>
  );
}

function ChildAgentRows(props: {
  theme: TuiPluginApi["theme"];
  rows: readonly ChildRow[];
}): JSX.Element {
  return (
    <box flexDirection="column" width="100%" paddingTop={1}>
      <text fg={props.theme.current.accent} truncate wrapMode="none">CHILD AGENTS</text>
      {props.rows.map((row) => (
        <box
          flexDirection="column"
          width="100%"
          paddingTop={1}
          paddingLeft={1}
          border={["left"]}
          borderColor={props.theme.current.borderSubtle}
        >
          {row.agents.length > 0 && (
            <text fg={props.theme.current.text} wrapMode="word" flexShrink={0}>
              <b>{`${"  ".repeat(row.depth)}${row.agents.join(" / ")}`}</b>
            </text>
          )}
          <text fg={props.theme.current.info} wrapMode="word" flexShrink={0}>
            {`${"  ".repeat(row.depth)}${row.sessionID}  ${formatFullNumber(row.responseCount)} responses  ${formatFullNumber(row.generated)} generated  ${formatFullNumber(row.total)} total`}
          </text>
          <text fg={props.theme.current.textMuted} wrapMode="word" flexShrink={0}>
            {`model ${row.model}`}
          </text>
        </box>
      ))}
    </box>
  );
}

function aggregateForSession(
  records: readonly HistoryRecord[],
  sessionID: string | undefined,
  store?: RuntimeStore,
): SessionAggregate | undefined {
  if (!sessionID) return undefined;
  const repairedRecords = recordsWithKnownParents(records, store);
  const direct = aggregateSession(repairedRecords, sessionID);
  if (direct) return direct;

  const roots = aggregateSessionTree(repairedRecords);
  const children: SessionAggregate[] = [];
  const visit = (node: SessionAggregate) => {
    if (node.parentSessionID === sessionID) children.push(node);
    node.children.forEach(visit);
  };
  roots.forEach(visit);
  if (children.length === 0) return undefined;
  let tokens = emptyTokenCounts();
  let cost = 0;
  let responseCount = 0;
  for (const child of children) {
    tokens = addTokenCounts(tokens, child.tokens);
    cost += child.cost;
    responseCount += child.responseCount;
  }
  return {
    sessionID,
    directTokens: emptyTokenCounts(),
    directCost: 0,
    directResponseCount: 0,
    tokens,
    cost,
    responseCount,
    children,
  };
}

function recordsForSession(
  records: readonly HistoryRecord[],
  sessionID: string | undefined,
  store?: RuntimeStore,
): HistoryRecord[] {
  if (!sessionID) return [...records];
  const aggregate = aggregateForSession(records, sessionID, store);
  const repairedRecords = recordsWithKnownParents(records, store);
  if (!aggregate) return repairedRecords.filter((record) => record.sessionID === sessionID);
  const ids = new Set<string>();
  const visit = (node: SessionAggregate) => {
    ids.add(node.sessionID);
    node.children.forEach(visit);
  };
  visit(aggregate);
  return repairedRecords.filter((record) => ids.has(record.sessionID));
}

function recentRecords(
  records: readonly HistoryRecord[],
  sessionID: string | undefined,
  store?: RuntimeStore,
): HistoryRecord[] {
  return recordsForSession(records, sessionID, store)
    .slice()
    .sort((left, right) => (
      (right.time.completed ?? right.time.start) - (left.time.completed ?? left.time.start)
    ))
    .slice(0, 24);
}

const TOTALS_TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;

interface TotalsProjectionLedger {
  generationBasisVersion?: number;
  sessions: Record<string, SessionDirectTotals>;
  open: Record<string, OpenContribution>;
  settled?: Record<string, OpenContribution | true>;
  sessionScopes?: Record<string, CompactScopeEvidence>;
  messageScopes?: Record<string, CompactScopeEvidence>;
  sessionAgents?: Record<string, string[]>;
}

export function projectSessionTotals(
  ledger: TotalsProjectionLedger,
  records: readonly HistoryRecord[],
  parentBySessionID: ReadonlyMap<string, string | null>,
  sessionID: string,
): TotalsRollup {
  const projected = projectTotals(ledger, records, parentBySessionID);
  return rollupSessionTotals(projected.sessions, projected.parents, sessionID, ledger.sessionScopes);
}

function totalsForSession(store: RuntimeStore, sessionID: string | undefined): TotalsRollup | undefined {
  if (!sessionID) return undefined;
  return visibleTotalsIndex(store).get(sessionID);
}

const visibleHistory = new WeakMap<RuntimeStore, { disk: readonly HistoryRecord[]; window: readonly HistoryRecord[]; order: number; size: number; records: HistoryRecord[] }>();
function visibleRecords(store: RuntimeStore): HistoryRecord[] {
  const cached = visibleHistory.get(store);
  if (cached?.disk === store.diskRecords && cached.window === store.records && cached.order === store.nextOptimisticOrder && cached.size === store.optimistic.size) return cached.records;
  // Details rows remain bounded. Full unconfirmed totals are reconciled per MID
  // by RevisionMap, not re-enumerated/sorted on every visible query.
  const records = mergeHistoryLayers(baseHistoryRecords(store), new Map(), store.maxRecords);
  visibleHistory.set(store, { disk: store.diskRecords, window: store.records, order: store.nextOptimisticOrder, size: store.optimistic.size, records });
  return records;
}
function visibleTotalsIndex(store: RuntimeStore, input?: readonly HistoryRecord[]) {
  const model = tuiReadModel(store);
  const records = input && input !== store.records ? input : visibleRecords(store);
  model.historyParents(records);
  return model.totals(records, store.optimistic, windowContributionTerms);
}

export function TokenPulseDetails(props: { api: TuiPluginApi; store: RuntimeStore; sessionID: string }): JSX.Element {
  if (!scopeEligible(props.store, props.sessionID)) return <text fg={props.api.theme.current.textMuted}>Maintenance session excluded</text>;
  const [dimensions, setDimensions] = createSignal({ width: props.api.renderer.width, height: props.api.renderer.height });
  const onResize = (width: number, height: number) => setDimensions({ width, height });
  if (typeof props.api.renderer.on === "function") {
    props.api.renderer.on("resize", onResize);
    onCleanup(() => props.api.renderer.off("resize", onResize));
  }
  // Host Dialog starts at height / 4 and adds one top-padding row. Reserve
  // another bottom row rather than budgeting against the whole terminal.
  const contentHeight = () => Math.max(1, dimensions().height - Math.ceil(dimensions().height / 4) - 2);
  const compact = () => dimensions().height < 24;
  const [selectedID, setSelectedID] = createSignal(props.sessionID);
  let selector: SelectRenderable | undefined;
  let body: ScrollBoxRenderable | undefined;
  const tree = createMemo(() => {
    props.store.revision();
    const parents = new Map(props.store.sessionParents);
    const candidates = new Set([props.sessionID, ...Object.keys(props.store.totalsLedger.sessions), ...parents.keys(),
      ...baseHistoryRecords(props.store).map((record) => record.sessionID), ...Array.from(props.store.active.values(), (state) => state.sessionID)]);
    // Cached metadata only: do not fetch children or wait on the server.
    for (const id of candidates) {
      try {
        const entity = props.api.state.session.get(id);
        if (entity?.id === id && isV2ForkRoot(entity)) { tuiReadModel(props.store).observeFork(id); continue; }
        const parent = entity?.parentID;
        if (isParentLink(id, parent)) { parents.set(id, parent); candidates.add(parent); }
      } catch { /* State may still be syncing; keep the known parent map. */ }
    }
    return buildSessionDetailsTree(props.store, props.sessionID, parents);
  });
  const details = createMemo(() => selectSessionDetails(tree(), selectedID(), props.store.lastCompletedBySession));
  const sourceLabel = createMemo(() => { props.store.revision(); return sourceStatusLabel(props.store); });
  const directKnown = createMemo(() => { props.store.revision(); return usageIsKnown(props.store, details().direct, details().sessionID); });
  const includingKnown = createMemo(() => { props.store.revision(); return usageIsKnown(props.store, tree().including, props.sessionID); });
  const sessionTitle = (id: string): string | undefined => {
    try { return props.api.state.session.get(id)?.title; } catch { return undefined; }
  };
  const options = createMemo(() => tree().nodes.map((node) => ({
    name: `${"  ".repeat(Math.min(node.depth, 4))}${sessionTitle(node.sessionID) || shortTail(node.sessionID, 24)}${node.sessionID === props.sessionID ? " (current)" : ""}`,
    description: "", value: node.sessionID,
  })), undefined, { equals: (before, after) => before.length === after.length && before.every((option, index) => option.name === after[index].name && option.value === after[index].value) });
  const choose = (id: unknown): void => {
    if (typeof id !== "string" || !tree().nodes.some((node) => node.sessionID === id)) return;
    if (id === selectedID()) return;
    setSelectedID(id);
    body?.scrollTo(0);
  };
  const theme = props.api.theme.current;
  return (
    <box flexDirection="column" paddingX={dimensions().width < 50 ? 1 : 2} paddingY={compact() ? 0 : 1} width="100%" height={contentHeight()} flexShrink={0} overflow="hidden">
      <text fg={theme.primary} flexShrink={0}>Token Pulse details</text>
      <text fg={theme.textMuted} flexShrink={0} wrapMode="word">{`Scope ${props.sessionID} + descendants`}</text>
      {tree().nodes.length > 1 && <box flexDirection="column" flexShrink={0}>
        <text fg={theme.accent}>{`SESSION TREE · ${tree().nodes.length} sessions`}</text>
        <select height={Math.min(tree().nodes.length, compact() ? 2 : 3)} flexShrink={0}
          options={options()} selectedIndex={Math.max(0, tree().nodes.findIndex((node) => node.sessionID === details().sessionID))}
          showDescription={false} showScrollIndicator wrapSelection={false} itemSpacing={0}
          textColor={theme.text} backgroundColor={theme.backgroundPanel} focusedBackgroundColor={theme.backgroundPanel}
          selectedBackgroundColor={theme.backgroundElement} selectedTextColor={theme.accent}
          onChange={(_index, option) => choose(option?.value)} onSelect={(_index, option) => { choose(option?.value); body?.focus(); }}
          onKeyDown={(key) => { if (key.name === "tab") { key.preventDefault(); key.stopPropagation(); body?.focus(); } }}
          ref={(node) => { selector = node; onMount(() => node.focus()); }} />
        <box flexDirection="row" height={1} flexShrink={0}>
          <text fg={theme.accent} onMouseDown={() => { selector?.focus(); selector?.moveUp(); }}>[prev]</text>
          <text fg={theme.textMuted}> </text>
          <text fg={theme.accent} onMouseDown={() => { selector?.focus(); selector?.moveDown(); }}>[next]</text>
          <text fg={theme.textMuted}> · ↑/↓ · Enter/Tab</text>
        </box>
      </box>}
      <scrollbox flexGrow={1} flexShrink={1} minHeight={0} paddingTop={compact() ? 0 : 1} focusable scrollY scrollX={false} viewportOptions={{ minHeight: 0, overflow: "hidden" }} contentOptions={{ flexDirection: "column", flexShrink: 0 }} onKeyDown={(key) => { if (key.name === "tab" && selector) { key.preventDefault(); key.stopPropagation(); selector.focus(); } }} ref={(scroll) => { body = scroll; onMount(() => { if (tree().nodes.length === 1) scroll.focus(); }); }}>
        {sourceLabel() && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>{sourceLabel()}</text>}
        {tree().nodes.length ? <box flexDirection="column" flexShrink={0} width="100%">
        <text fg={theme.accent}>SELECTED SESSION · direct only</text>
        <text fg={theme.textMuted} wrapMode="word">{`${sessionTitle(details().sessionID) ? `${sessionTitle(details().sessionID)} · ` : ""}${details().sessionID}`}</text>
        {directKnown() && details().direct.responseCount === 0 && <text fg={theme.textMuted} wrapMode="word">No recorded usage for this session</text>}
        <text fg={theme.accent}>SESSION USAGE</text>
        <PulseMetricGrid theme={props.api.theme} rows={pulseMetricRows(details().direct.tokens, details().direct.cost, details().direct.responseCount, directKnown()).map((metric) => [metric])} />
        {details().last?.record.model && <text fg={theme.textMuted} wrapMode="word">{`Last model: ${details().last!.record.model}`}</text>}
        {tree().nodes.length > 1 ? <>
          <text fg={theme.accent} paddingTop={1}>INCLUDING SUBAGENTS · entire scope</text>
          <text fg={theme.textMuted} wrapMode="word">Includes every descendant once.</text>
          <PulseMetricGrid theme={props.api.theme} rows={pulseMetricRows(tree().including.tokens, tree().including.cost, tree().including.responseCount, includingKnown()).map((metric) => [metric])} />
        </> : <text fg={theme.textMuted} paddingTop={1} wrapMode="word">No known subagents in this scope</text>}
        </box> : <text fg={theme.textMuted} flexShrink={0}>Maintenance session excluded</text>}
      </scrollbox>
      <text fg={theme.textMuted} paddingTop={compact() ? 0 : 1} flexShrink={0}>esc / ctrl+c to close</text>
    </box>
  );
}

export interface SessionDetailsNode {
  sessionID: string;
  depth: number;
  direct: SessionDirectTotals;
}

export interface SessionDetailsTree {
  rootID: string;
  nodes: SessionDetailsNode[];
  including: SessionDirectTotals;
}

/** Read-only UI selection: keep ledger-only descendants, and visit cycles once. */
export function buildSessionDetailsTree(store: RuntimeStore, rootID: string, parents: ReadonlyMap<string, string | null> = store.sessionParents): SessionDetailsTree {
  const model = tuiReadModel(store);
  if (parents !== store.sessionParents) for (const [id, parent] of parents) model.observeParent(id, { parent, origin: "cache" });
  const index = visibleTotalsIndex(store);
  const nodes: SessionDetailsNode[] = [];
  const visited = new Set<string>();
  const pending = [{ sessionID: rootID, depth: 0 }];
  while (pending.length) {
    const node = pending.pop()!;
    if (!model.eligible(node.sessionID)) continue;
    if (visited.has(node.sessionID)) continue;
    visited.add(node.sessionID);
    const rollup = index.get(node.sessionID);
    nodes.push({ ...node, direct: rollup.direct });
    for (const child of rollup.children.slice().reverse()) pending.push({ sessionID: child.sessionID, depth: node.depth + 1 });
  }
  const including = index.get(rootID).including;
  return { rootID, nodes, including };
}

export function selectSessionDetails(tree: SessionDetailsTree, sessionID: string, lastBySession: ReadonlyMap<string, LastCompletedSnapshot>) {
  const node = tree.nodes.find((item) => item.sessionID === sessionID) ?? tree.nodes[0];
  const last = node ? lastBySession.get(node.sessionID) : undefined;
  return { ...(node ?? { sessionID: tree.rootID, depth: 0, direct: zeroDirectTotals() }), last };
}

export function createDetailsController(api: TuiPluginApi, store: RuntimeStore) {
  let owned = false;
  let openedSessionID: string | undefined;
  return {
    get owned() { return owned; },
    get sessionID() { return openedSessionID; },
    open(): string | undefined {
      if (store.disposed || api.ui.dialog.open) return undefined;
      const sessionID = currentSessionID(api);
      if (!sessionID) {
        api.ui.toast({ variant: "info", message: "Open a session to view Token Pulse details", duration: 3000 });
        return undefined;
      }
      if (!scopeEligible(store, sessionID)) return undefined;
      api.ui.dialog.replace(() => <TokenPulseDetails api={api} store={store} sessionID={sessionID} />, () => {
        owned = false;
        openedSessionID = undefined;
      });
      owned = true;
      openedSessionID = sessionID;
      api.ui.dialog.setSize("large");
      return sessionID;
    },
  };
}

function CompactQuota(props: { provider: QuotaProvider; theme: TuiPluginApi["theme"]; width: number }): JSX.Element {
  const provider = props.provider;
  const account = provider.accounts.find((item) => item.active) ?? provider.accounts.find((item) => item.rows.length) ?? provider.accounts[0];
  const rows = account?.rows ?? [];
  // A plan name belongs in the heading, but a timed Plan (e.g. Copilot) needs its own reset line.
  const isPlanName = (row: QuotaRow) => row.label === "Plan" && row.resetAt === undefined && row.percentRemaining === undefined;
  const plan = rows.find((row) => isPlanName(row) && row.value.trim());
  const readings = rows.filter((row) => !isPlanName(row));
  const summaries = readings.filter((row) => row.summary || row.label === "Plan" || (provider.id === "openai" && (row.label === "5h" || row.label === "Weekly")));
  const selected = summaries.length ? summaries : readings.slice(0, 1);
  const heading = [`Quota: ${provider.label}`];
  if (provider.accounts.length > 1 && account) heading.push(account.label);
  if (plan) heading.push(`Plan: ${plan.value}`);
  const notes: string[] = [];
  if (provider.stale || account?.stale) notes.push("Last known");
  if (provider.error || account?.error) notes.push("Check failed");
  else if (provider.accounts.some((item) => item !== account && item.stale)) notes.push("Other account stale");
  else if (provider.accounts.some((item) => item.error)) notes.push("Account unavailable");
  else if (provider.loading) notes.push("Checking");
  else if (!readings.length && !plan) notes.push("Not reported");
  const theme = props.theme.current;
  if (!selected.some((row) => row.percentRemaining !== undefined || row.resetAt !== undefined)) return <text fg={theme.secondary} wrapMode="word" flexShrink={0}>
    {wrapMetricFields([...heading, ...selected.map((row) => `${row.label}: ${row.value}`), ...notes], props.width)}
  </text>;
  return <>
    <text fg={theme.secondary} wrapMode="word" flexShrink={0}><b>{wrapMetricFields(heading, props.width)}</b></text>
    <QuotaReadings theme={props.theme} rows={selected} />
    {notes.length > 0 && <text fg={provider.error || account?.error ? theme.info : theme.textMuted} wrapMode="word" flexShrink={0}>{wrapMetricFields(notes, props.width)}</text>}
  </>;
}

const quotaTime = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset",
}).format;

/** Measure the actual account column, including when it sits inside a scrolling dialog. */
function QuotaReadings(props: { theme: TuiPluginApi["theme"]; rows: QuotaRow[] }): JSX.Element {
  const theme = props.theme.current;
  // Start in the compact, stacked layout until the first native layout pass.
  const [width, setWidth] = createSignal(16);
  const readings = props.rows.map((row) => {
    // The first display field is the provider's original reading. Only the numeric field drives the bar.
    const [reading, ...details] = row.percentRemaining !== undefined ? row.value.split(" · ") : [row.value];
    return { row, reading, details };
  });
  const metered = readings.filter(({ row }) => row.percentRemaining !== undefined);
  // A byte budget is exact for ASCII percentage readings and conservative for wide labels;
  // OpenTUI wraps the actual text when the shared label column doesn't fit.
  const labels = Math.max(0, ...metered.map(({ row }) => Buffer.byteLength(row.label) + 1));
  const values = Math.max(0, ...metered.map(({ reading }) => Buffer.byteLength(reading)));
  const inline = () => width() >= labels + values + 2 + 6;
  const room = () => width() - (inline() ? labels + 1 : 0) - values - 1;
  const cells = () => Math.max(1, Math.min(12, room() >= 3 ? room() : width()));
  return <box width="100%" flexDirection="column" flexShrink={0} onSizeChange={function () { setWidth(this.width); }}>
    {readings.map(({ row, reading, details }) => {
      const percent = row.percentRemaining;
      const reset = row.resetAt !== undefined && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>{`Resets ${quotaTime(row.resetAt)}`}</text>;
      if (percent === undefined) return <>
        <text fg={theme.text} wrapMode="word" flexShrink={0}>{row.label}: <b>{row.value}</b></text>
        {reset}
      </>;
      const color = () => percent <= 10 ? theme.error : percent <= 30 ? theme.warning : theme.success;
      const filled = () => percent === 0 ? 0 : percent === 100 ? cells() : Math.min(cells() - 1, Math.max(1, Math.round(cells() * percent / 100)));
      return <>
        <box width="100%" flexDirection={inline() ? "row" : "column"} flexShrink={0}>
          <text width={inline() ? labels + 1 : "100%"} fg={theme.text} wrapMode="word" flexShrink={0}>{row.label}:</text>
          <text fg={theme.text} wrapMode="word" flexShrink={0}>
            <span style={{ fg: color() }}>{"━".repeat(filled())}</span>
            <span style={{ fg: theme.textMuted }}>{"┄".repeat(cells() - filled())}</span>
            {room() >= 3 ? " " : "\n"}<span style={{ fg: color() }}><b>{reading}</b></span>
          </text>
        </box>
        {details.length > 0 && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>{wrapMetricFields(details, width())}</text>}
        {reset}
      </>;
    })}
  </box>;
}

/** Both expanded views read the same account/window data; values already carry the provider's units. */
function QuotaProviderRows(props: { theme: TuiPluginApi["theme"]; provider: QuotaProvider }): JSX.Element {
  const theme = props.theme.current;
  const p = props.provider;
  return <box flexDirection="column" width="100%" flexShrink={0}>
    <text fg={theme.primary} wrapMode="word" flexShrink={0}><b>{p.label}</b></text>
    {(p.stale || p.loading || p.checkedAt !== undefined) && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>
      {[p.stale && "Last known", p.loading && "Checking", p.checkedAt !== undefined && `Checked ${quotaTime(p.checkedAt)}`].filter(Boolean).join(" · ")}
    </text>}
    {p.error && <text fg={theme.info} wrapMode="word" flexShrink={0}>{`Check failed: ${p.error}`}</text>}
    {!p.accounts.length && !p.error && !p.loading && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>No quota reported</text>}
    {p.accounts.map((account) => <box flexDirection="column" flexShrink={0} width="100%" paddingLeft={1}>
      <text fg={theme.secondary} wrapMode="word" flexShrink={0}><b>{account.active ? `${account.label} (active)` : account.label}</b></text>
      {(account.stale || (account.checkedAt !== undefined && account.checkedAt !== p.checkedAt)) && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>
        {[account.stale && "Last known", account.checkedAt !== undefined && `Checked ${quotaTime(account.checkedAt)}`].filter(Boolean).join(" · ")}
      </text>}
      {account.error && <text fg={theme.info} wrapMode="word" flexShrink={0}>{`Check failed: ${account.error}`}</text>}
      {!account.rows.length && !account.error && !p.loading && !p.error && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>No quota reported</text>}
      <QuotaReadings theme={props.theme} rows={account.rows} />
    </box>)}
  </box>;
}

export function TokenPulseQuota(props: { api: TuiPluginApi; client: QuotaClient }): JSX.Element {
  const { api, client } = props;
  onMount(() => { onCleanup(client.watch()); });
  const [height, setHeight] = createSignal(api.renderer.height);
  const resize = (_width: number, next: number) => setHeight(next);
  if (typeof api.renderer.on === "function") {
    api.renderer.on("resize", resize);
    onCleanup(() => api.renderer.off("resize", resize));
  }
  const providers = () => client.snapshot().providers;
  const theme = api.theme.current;
  return <box flexDirection="column" width="100%" paddingX={1} height={Math.max(1, height() - Math.ceil(height() / 4) - 2)} overflow="hidden">
    <text fg={theme.primary} flexShrink={0} wrapMode="word"><b>Token Pulse Quota</b></text>
    {client.error() && <text fg={theme.info} wrapMode="word" flexShrink={0}>{`Quota check failed: ${client.error()}`}</text>}
    <scrollbox flexGrow={1} flexShrink={1} minHeight={0} focusable scrollY scrollX={false}
      viewportOptions={{ minHeight: 0, overflow: "hidden" }} contentOptions={{ flexDirection: "column", flexShrink: 0, gap: 1 }}
      ref={(scroll) => { onMount(() => scroll.focus()); }}
      onKeyDown={(key) => {
        if (key.name !== "r" || key.ctrl || key.meta || key.shift || key.super || key.hyper) return;
        key.preventDefault(); key.stopPropagation(); client.refresh();
      }}>
      {!providers().length && !client.error() && <text fg={theme.textMuted} wrapMode="word" flexShrink={0}>No quota sources to show.</text>}
      {providers().map((provider) => <QuotaProviderRows theme={api.theme} provider={provider} />)}
    </scrollbox>
    <box flexDirection="row" flexWrap="wrap" flexShrink={0}>
      <text fg={theme.accent} onMouseDown={(event) => { if (event.button === 0) client.refresh(); }}>[r] Refresh</text>
      <text fg={theme.textMuted}>  esc close</text>
    </box>
  </box>;
}

export function registerTokenPulseCommands(api: TuiPluginApi, store: RuntimeStore, options: TuiOptions, openHistory: () => void) {
  const details = createDetailsController(api, store);
  // Palette and slash lookup happens in modal/autocomplete modes. Keep
  // definitions reachable there, without enabling shortcuts in those modes.
  const commands = api.keymap.registerLayer({
    commands: [
      { name: COMMAND_NAME, title: "Open token history", desc: "Open recent usage history for the current session", category: "Plugin", namespace: "palette", slashName: "tps", run: openHistory },
      { name: DETAILS_COMMAND_NAME, title: "Token Pulse details", desc: "Session usage, cache and task time", category: "Plugin", namespace: "palette", slashName: "tps-details", run: () => { details.open(); } },
      ...(store.quota ? [{ name: QUOTA_COMMAND_NAME, title: "Token Pulse Quota", desc: "View account limits and reset times", category: "Plugin", namespace: "palette", slashName: "tps-quota", run: () => {
        if (store.disposed || api.ui.dialog.open) return;
        api.ui.dialog.replace(() => <TokenPulseQuota api={api} client={store.quota!} />);
        api.ui.dialog.setSize("large");
      } }] : []),
    ],
  });
  api.lifecycle.onDispose(commands);
  const bindings = api.keymap.registerLayer({
    mode: "base",
    bindings: tokenPulseBindings(options),
  });
  api.lifecycle.onDispose(bindings);
  return details;
}

interface ProjectedTotals {
  sessions: Record<string, SessionDirectTotals>;
  parents: Map<string, string | null>;
}

function projectTotals(
  ledger: TotalsProjectionLedger,
  records: readonly HistoryRecord[],
  parentBySessionID: ReadonlyMap<string, string | null>,
): ProjectedTotals {
  const scope = collectSessionScopeEvidence(records, ledger.sessionScopes);
  const canonical: TotalsLedger = { ...ledger, version: TOTALS_VERSION, generationBasisVersion: ledger.generationBasisVersion === 3 ? 3 : undefined, settled: ledger.settled ?? {} };
  const parents = new Map(parentBySessionID); // Shared caches require immutable parent snapshots.
  const unique = filterHistoryRecords(mergeHistoryLayers(records, new Map(), Number.MAX_SAFE_INTEGER), scope, parents, getExcludedMessageIDs(canonical));
  const basis = projectTotalsGenerationBasis({ ...ledger, version: TOTALS_VERSION,
    generationBasisVersion: ledger.generationBasisVersion === 3 ? 3 : undefined, settled: ledger.settled ?? {}, sessionScopes: scope });
  return {
    sessions: projectTotalsMeasurementScope({ ...basis, sessions: applyWindowAdjustments(basis, unique) }, parents).sessions,
    parents: projectionParents(parentBySessionID, unique),
  };
}

function applyWindowAdjustments(
  ledger: TotalsProjectionLedger,
  records: readonly HistoryRecord[],
): Record<string, SessionDirectTotals> {
  const sessions: Record<string, SessionDirectTotals> = Object.create(null);
  for (const [sessionID, session] of Object.entries(ledger.sessions ?? {})) {
    if (sessionID.length === 0 || !session) continue;
    sessions[sessionID] = cloneDirectTotals(session);
  }
  const settled = ledger.settled ?? {};
  const open = ledger.open ?? {};
  for (const record of records) {
    const settledValue = ownValue(settled, record.messageID);
    if (settledValue === true) continue;
    const next = contributionNumbers(withCanonicalLedgerSpeed(ledger, record));
    if (!next) continue;
    const previous = settledValue ?? ownValue(open, record.messageID);
    if (previous?.excluded) continue;
    if (previous) {
      if (previous.quality === "exact" && record.quality === "provisional") continue;
      const priorUpdate = coerceCompletionUpdate(previous.update);
      const nextUpdate = coerceCompletionUpdate((record as MeasuredHistoryRecord).update);
      if (previous.speedBackfill && !nextUpdate) continue;
      if (priorUpdate) {
        if (!nextUpdate) continue;
        // Disk ledger confirms this provider fact; use its canonical speed.
        if (nextUpdate.fingerprint === priorUpdate.fingerprint && nextUpdate.revision === priorUpdate.revision) continue;
        if (!isNewerCompletionUpdate(nextUpdate, priorUpdate)) continue;
      }
      const prior = openNumbers(previous);
      if (!prior || sameContributionNumbers(prior, next)) continue;
      if (prior.sessionID !== next.sessionID) {
        subtractDirect(ensureDirect(sessions, prior.sessionID), prior.tokens, prior.cost, prior.speed);
        addDirect(ensureDirect(sessions, next.sessionID), next.tokens, next.cost, next.speed);
      } else {
        applyDirectDelta(
          ensureDirect(sessions, next.sessionID),
          prior.tokens,
          prior.cost,
          next.tokens,
          next.cost,
          prior.speed,
          next.speed,
        );
      }
      continue;
    }
    addDirect(ensureDirect(sessions, next.sessionID), next.tokens, next.cost, next.speed);
  }
  return sessions;
}

/** Same revision policy as applyWindowAdjustments, expressed as compact signed
 * source contributions so visible queries need not rescan every retained MID. */
function windowContributionTerms(ledger: TotalsLedger, record: HistoryRecord): DisplayTerm[] {
  const settled = ownValue(ledger.settled, record.messageID);
  if (settled === true) return [];
  const next = contributionNumbers(withCanonicalLedgerSpeed(ledger, record));
  if (!next) return [];
  const previous = settled ?? ownValue(ledger.open, record.messageID);
  if (previous?.excluded) return [];
  if (!previous) return [{ contribution: next, sign: 1 }];
  if (previous.quality === "exact" && record.quality === "provisional") return [];
  const priorUpdate = coerceCompletionUpdate(previous.update);
  const nextUpdate = coerceCompletionUpdate((record as MeasuredHistoryRecord).update);
  if (previous.speedBackfill && !nextUpdate) return [];
  if (priorUpdate) {
    if (!nextUpdate) return [];
    if (nextUpdate.fingerprint === priorUpdate.fingerprint && nextUpdate.revision === priorUpdate.revision) return [];
    if (!isNewerCompletionUpdate(nextUpdate, priorUpdate)) return [];
  }
  const prior = openNumbers(previous);
  return !prior || sameContributionNumbers(prior, next) ? [] : [{ contribution: prior, sign: -1 }, { contribution: next, sign: 1 }];
}

// Server owns speed-only backfill/invalidation. Matching usage is not evidence
// that a stale history or optimistic record can replace its canonical timing.
function withCanonicalLedgerSpeed(ledger: TotalsProjectionLedger, record: HistoryRecord): HistoryRecord {
  const previous = ownValue(ledger.settled, record.messageID) ?? ownValue(ledger.open, record.messageID);
  if (!previous || previous === true || (previous.quality !== "exact" && !previous.speedBackfill && !previous.update)
    || previous.sessionID !== record.sessionID || previous.cost !== record.cost
    || !tokenCountsEqual(previous.tokens, record.tokens)) return record;
  const priorUpdate = coerceCompletionUpdate(previous.update);
  const nextUpdate = coerceCompletionUpdate((record as MeasuredHistoryRecord).update);
  if (previous.speedBackfill && !priorUpdate && nextUpdate) return record;
  if (priorUpdate && nextUpdate && isNewerCompletionUpdate(nextUpdate, priorUpdate)) return record;
  if (sameSpeedContribution(record.speed, previous.speed)) return record;
  return { ...record, speed: coerceSpeedContribution(previous.speed) };
}

interface ContributionNumbers {
  sessionID: string;
  tokens: TokenCounts;
  cost: number;
  speed?: SpeedContribution;
}

function contributionNumbers(record: HistoryRecord): ContributionNumbers | undefined {
  if (typeof record.sessionID !== "string" || record.sessionID.length === 0) return undefined;
  return {
    sessionID: record.sessionID,
    tokens: normalizeTokenCounts(record.tokens),
    cost: nonNegativeMetric(record.cost),
    speed: coerceSpeedContribution(record.speed),
  };
}

function openNumbers(contribution: OpenContribution): ContributionNumbers | undefined {
  if (typeof contribution?.sessionID !== "string" || contribution.sessionID.length === 0) return undefined;
  return {
    sessionID: contribution.sessionID,
    tokens: normalizeTokenCounts(contribution.tokens),
    cost: nonNegativeMetric(contribution.cost),
    speed: coerceSpeedContribution(contribution.speed),
  };
}

function sameContributionNumbers(left: ContributionNumbers, right: ContributionNumbers): boolean {
  return left.sessionID === right.sessionID
    && left.cost === right.cost
    && sameSpeedContribution(left.speed, right.speed)
    && TOTALS_TOKEN_FIELDS.every((field) => left.tokens[field] === right.tokens[field]);
}

function projectionParents(
  parentBySessionID: ReadonlyMap<string, string | null>,
  records: readonly HistoryRecord[],
): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  for (const [sessionID, parent] of parentBySessionID) {
    if (parent === null) { parents.set(sessionID, null); continue; }
    if (!isParentLink(sessionID, parent)) continue;
    parents.set(sessionID, parent);
  }
  for (const record of records) {
    if (parents.has(record.sessionID)) continue;
    const parent = record.parentSessionID;
    if (!isParentLink(record.sessionID, parent)) continue;
    parents.set(record.sessionID, parent);
  }
  return parents;
}

function isParentLink(sessionID: string, parent: string | null | undefined): parent is string {
  return typeof sessionID === "string"
    && sessionID.length > 0
    && typeof parent === "string"
    && parent.length > 0
    && parent !== sessionID;
}

function cloneDirectTotals(session: SessionDirectTotals): SessionDirectTotals {
  return {
    tokens: normalizeTokenCounts(session.tokens),
    cost: nonNegativeMetric(session.cost),
    responseCount: nonNegativeMetric(session.responseCount),
    ...(session.speed ? { speed: coerceSpeedTotals(session.speed) } : {}),
  };
}

function zeroDirectTotals(): SessionDirectTotals {
  return {
    tokens: emptyTokenCounts(),
    cost: 0,
    responseCount: 0,
  };
}

function ensureDirect(
  sessions: Record<string, SessionDirectTotals>,
  sessionID: string,
): SessionDirectTotals {
  const existing = ownValue(sessions, sessionID);
  if (existing) return existing;
  const created = zeroDirectTotals();
  Object.defineProperty(sessions, sessionID, { value: created, writable: true, enumerable: true, configurable: true });
  return created;
}

function addDirect(session: SessionDirectTotals, tokens: TokenCounts, cost: number, speed?: SpeedContribution): void {
  session.tokens = clampTokenCounts(addTokenCounts(session.tokens, tokens));
  session.cost = clampNonNegative(session.cost + cost);
  session.responseCount = clampNonNegative(session.responseCount + 1);
  const updated = updateSpeedTotals(session.speed, speed, 1);
  if (updated) session.speed = updated;
}

function subtractDirect(session: SessionDirectTotals, tokens: TokenCounts, cost: number, speed?: SpeedContribution): void {
  session.tokens = subtractTokenCounts(session.tokens, tokens);
  session.cost = clampNonNegative(session.cost - cost);
  session.responseCount = clampNonNegative(session.responseCount - 1);
  const updated = updateSpeedTotals(session.speed, speed, -1);
  if (updated) session.speed = updated;
}

function applyDirectDelta(
  session: SessionDirectTotals,
  previousTokens: TokenCounts,
  previousCost: number,
  nextTokens: TokenCounts,
  nextCost: number,
  previousSpeed?: SpeedContribution,
  nextSpeed?: SpeedContribution,
): void {
  const tokens = emptyTokenCounts();
  for (const field of TOTALS_TOKEN_FIELDS) {
    tokens[field] = clampNonNegative(session.tokens[field] + nextTokens[field] - previousTokens[field]);
  }
  session.tokens = tokens;
  session.cost = clampNonNegative(session.cost + nextCost - previousCost);
  const updated = updateSpeedTotals(updateSpeedTotals(session.speed, previousSpeed, -1), nextSpeed, 1);
  if (updated) session.speed = updated;
}

function subtractTokenCounts(left: TokenCounts, right: TokenCounts): TokenCounts {
  return {
    input: clampNonNegative(left.input - right.input),
    output: clampNonNegative(left.output - right.output),
    reasoning: clampNonNegative(left.reasoning - right.reasoning),
    cacheRead: clampNonNegative(left.cacheRead - right.cacheRead),
    cacheWrite: clampNonNegative(left.cacheWrite - right.cacheWrite),
  };
}

function clampTokenCounts(tokens: TokenCounts): TokenCounts {
  return {
    input: clampNonNegative(tokens.input),
    output: clampNonNegative(tokens.output),
    reasoning: clampNonNegative(tokens.reasoning),
    cacheRead: clampNonNegative(tokens.cacheRead),
    cacheWrite: clampNonNegative(tokens.cacheWrite),
  };
}

function clampNonNegative(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function nonNegativeMetric(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function totalsHaveUsage(totals: SessionDirectTotals | undefined): boolean {
  if (!totals) return false;
  return totals.responseCount > 0 || totals.cost > 0 || totalTokens(totals.tokens) > 0;
}

function emptyTotalsLedger(): TotalsLedger {
  return {
    version: TOTALS_VERSION,
    generationBasisVersion: 3,
    sessions: {},
    open: {},
    settled: {},
  };
}

function coerceTotalsSnapshot(value: unknown): TotalsLedger {
  if (!isRecord(value) || value.version !== TOTALS_VERSION) {
    throw new TypeError("Invalid totals ledger");
  }
  if (!isRecord(value.sessions) || !isRecord(value.open)) {
    throw new TypeError("Invalid totals ledger");
  }
  const sessions: Record<string, SessionDirectTotals> = Object.create(null);
  for (const [sessionID, sessionValue] of Object.entries(value.sessions)) {
    if (sessionID.length === 0) throw new TypeError("Invalid totals ledger");
    sessions[sessionID] = coerceDirectTotals(sessionValue);
  }
  const open: Record<string, OpenContribution> = Object.create(null);
  for (const [messageID, contribution] of Object.entries(value.open)) {
    if (messageID.length === 0) throw new TypeError("Invalid totals ledger");
    open[messageID] = coerceOpenContribution(contribution);
  }
  const sessionScopes: Record<string, CompactScopeEvidence> = Object.create(null);
  if (isRecord(value.sessionScopes)) for (const [id, raw] of Object.entries(value.sessionScopes)) {
    const proof = coerceScopeEvidence(raw);
    if (proof) sessionScopes[id] = proof;
  }
  const messageScopes: Record<string, CompactScopeEvidence> = Object.create(null);
  if (isRecord(value.messageScopes)) for (const [id, raw] of Object.entries(value.messageScopes)) {
    const proof = coerceScopeEvidence(raw);
    if (proof && ownValue(asRecord(value.settled), id) === true) messageScopes[id] = proof;
  }
  const sessionAgents: Record<string, string[]> = Object.create(null);
  if (isRecord(value.sessionAgents) && !Array.isArray(value.sessionAgents)) for (const [id, raw] of Object.entries(value.sessionAgents)) {
    const agents = normalizeAgentNames(raw);
    if (id && agents.length > 0) sessionAgents[id] = agents;
  }
  return {
    version: TOTALS_VERSION,
    ...(value.generationBasisVersion === 3 ? { generationBasisVersion: 3 } : {}),
    sessions,
    open,
    settled: coerceSettled(value.settled),
    sessionScopes,
    messageScopes,
    sessionAgents,
  };
}

function coerceSettled(value: unknown): Record<string, OpenContribution | true> {
  if (value === undefined) return Object.create(null);
  if (!isRecord(value)) throw new TypeError("Invalid totals ledger");
  const settled: Record<string, OpenContribution | true> = Object.create(null);
  for (const [messageID, marker] of Object.entries(value)) {
    if (messageID.length === 0) throw new TypeError("Invalid totals ledger");
    if (marker === true) {
      settled[messageID] = true;
      continue;
    }
    settled[messageID] = coerceOpenContribution(marker);
  }
  return settled;
}

function coerceDirectTotals(value: unknown): SessionDirectTotals {
  if (!isRecord(value)) throw new TypeError("Invalid totals ledger");
  const speed = value.speed === undefined ? undefined : coerceSpeedTotals(value.speed);
  if (value.speed !== undefined && !speed) throw new TypeError("Invalid totals ledger");
  return {
    tokens: coerceTotalsTokens(value.tokens),
    cost: requireNonNegative(value.cost),
    responseCount: requireNonNegative(value.responseCount),
    ...(speed ? { speed } : {}),
  };
}

function coerceOpenContribution(value: unknown): OpenContribution {
  if (!isRecord(value)) throw new TypeError("Invalid totals ledger");
  const speed = value.speed === undefined ? undefined : coerceSpeedContribution(value.speed);
  const update = value.update === undefined ? undefined : coerceCompletionUpdate(value.update);
  const excluded = value.excluded === undefined ? undefined : coerceScopeEvidence(value.excluded);
  if ((value.speed !== undefined && !speed) || (value.update !== undefined && !update)) throw new TypeError("Invalid totals ledger");
  const sessionID = value.sessionID;
  if (typeof sessionID !== "string" || sessionID.length === 0) {
    throw new TypeError("Invalid totals ledger");
  }
  const quality = value.quality;
  if (quality !== "provisional" && quality !== "exact") {
    throw new TypeError("Invalid totals ledger");
  }
  return {
    sessionID,
    quality,
    tokens: coerceTotalsTokens(value.tokens),
    cost: requireNonNegative(value.cost),
    ...(speed ? { speed } : {}),
    ...(update ? { update } : {}),
    ...(excluded ? { excluded } : {}),
    ...(isRecord(value.speedBackfill) && value.speedBackfill.version === 1 && value.speedBackfill.source === "server"
      ? { speedBackfill: { version: 1 as const, source: "server" as const } } : {}),
  };
}

function coerceTotalsTokens(value: unknown): TokenCounts {
  if (!isRecord(value)) throw new TypeError("Invalid totals ledger");
  return {
    input: requireNonNegative(value.input),
    output: requireNonNegative(value.output),
    reasoning: requireNonNegative(value.reasoning),
    cacheRead: requireNonNegative(value.cacheRead),
    cacheWrite: requireNonNegative(value.cacheWrite),
  };
}

function requireNonNegative(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError("Invalid totals ledger");
  }
  return value;
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error || isRecord(value);
}

export function childRows(
  records: readonly HistoryRecord[],
  sessionID: string | undefined,
  store?: RuntimeStore,
): ChildRow[] {
  if (!sessionID || !store) return [];
  const model = tuiReadModel(store); model.counters.rowDerivations++;
  const index = visibleTotalsIndex(store, records);
  records = scopedRecords(store, records);
  const bySession = new Map<string, HistoryRecord[]>();
  for (const record of records) { model.counters.rowRecordVisits++; const list = bySession.get(record.sessionID) ?? []; list.push(record); bySession.set(record.sessionID, list); }
  const root = index.get(sessionID);
  const rows: ChildRow[] = [];
  const visited = new Set<string>([sessionID]);
  const pending = root.children.slice().reverse().map((child) => ({ id: child.sessionID, depth: 0 }));
  while (pending.length) {
    const { id: childID, depth } = pending.pop()!;
    if (visited.has(childID) || !model.eligible(childID)) continue;
    visited.add(childID);
    const rollup = index.get(childID);
    const directRecords = bySession.get(childID) ?? [];
    const show = directRecords.length > 0 || totalsHaveUsage(rollup.including);
    if (show) {
      const modelRecord = directRecords
        .slice()
        .sort((left, right) => (
          (right.time.completed ?? right.time.start) - (left.time.completed ?? left.time.start)
        ))[0];
      rows.push({
        depth,
        sessionID: childID,
        agents: normalizeAgentNames([
          ...normalizeAgentNames(ownValue(store.totalsLedger.sessionAgents, childID)),
          ...directRecords.map((record) => record.agent),
        ]),
        responseCount: rollup.direct.responseCount,
        generated: generatedTokens(rollup.direct.tokens),
        total: totalTokens(rollup.direct.tokens),
        model: modelRecord?.model ?? "-",
      });
    }
    for (const child of rollup.children.slice().reverse()) pending.push({ id: child.sessionID, depth: show ? depth + 1 : depth });
  }
  return rows;
}

function currentSessionID(api: TuiPluginApi): string | undefined {
  const route = api.route.current;
  if (route.name !== "session") return undefined;
  return readString(route.params?.sessionID);
}

function routeSessionID(params: Record<string, unknown> | undefined): string | undefined {
  return readString(params?.sessionID);
}

function leaveHistory(api: TuiPluginApi): void {
  const route = api.route.current;
  const sessionID = route.name === HISTORY_ROUTE ? routeSessionID(route.params) : undefined;
  if (sessionID) api.route.navigate("session", { sessionID });
  else api.route.navigate("home");
}

function warnWithToast(api: TuiPluginApi, message: string, error?: unknown): void {
  const detail = error instanceof Error ? `: ${error.message}` : "";
  console.warn(`[oc-tps] ${message}${detail}`);
  try {
    api.ui.toast({
      variant: "warning",
      message: `oc-tps: ${message}${detail}`,
      duration: 4000,
    });
  } catch {
    // TUI may be disposing while an async history read finishes.
  }
}

function Header(props: { theme: TuiPluginApi["theme"]; sessionID?: string }): JSX.Element {
  return (
    <box
      height={2}
      flexShrink={0}
      paddingX={1}
      flexDirection="column"
      backgroundColor={props.theme.current.backgroundPanel}
    >
      <text fg={props.theme.current.primary}>Token history</text>
      <text fg={props.theme.current.textMuted} truncate wrapMode="none">
        session {shortTail(props.sessionID, 18)}
      </text>
    </box>
  );
}

function SummaryBlock(props: {
  theme: TuiPluginApi["theme"];
  store: RuntimeStore;
  sessionID?: string;
  onHeight: (height: number) => void;
}): JSX.Element {
  const lines = createMemo(() => {
    props.store.revision();
    const rollup = totalsForSession(props.store, props.sessionID);
    const aggregate = aggregateForSession(props.store.records, props.sessionID, props.store);
    const status = sourceStatusLabel(props.store);
    const prefix = status ? [status] : [];
    if (!usageIsKnown(props.store, rollup?.including, props.sessionID)) return [...prefix, "Totals unavailable"];
    if (!rollup || (!totalsHaveUsage(rollup.including) && !aggregate)) return [...prefix, ...emptySummaryLines()];
    return [
      ...prefix,
      ...(usageIsKnown(props.store, rollup.direct, props.sessionID) ? summaryLines(
        "Session only",
        rollup.direct.tokens,
        rollup.direct.cost,
        rollup.direct.responseCount,
      ) : ["Session only: totals unavailable"]),
      ...summaryLines(
        "Including subagents",
        rollup.including.tokens,
        rollup.including.cost,
        rollup.including.responseCount,
      ),
    ];
  });
  return (
    <box paddingX={1} flexShrink={0} flexDirection="column" backgroundColor={props.theme.current.background}
      onSizeChange={function () { props.onHeight(this.height); }}>
      <text flexShrink={0} fg={props.theme.current.secondary}>totals</text>
      {lines().map((line) => (
        <text flexShrink={0} fg={props.theme.current.text} wrapMode="word">{line}</text>
      ))}
    </box>
  );
}

function HistoryView(props: {
  api: TuiPluginApi;
  store: RuntimeStore;
  sessionID?: string;
  options: TuiOptions;
}): JSX.Element {
  const rows = createMemo(() => {
    props.store.revision();
    return recentRecords(props.store.records, props.sessionID, props.store);
  });
  const emptyLabel = createMemo(() => {
    props.store.revision();
    return sourcePartAvailable(props.store, "history") ? "No completed responses yet"
      : sourceStatusLabel(props.store) ?? "History unavailable";
  });
  const [pageHeight, setPageHeight] = createSignal(props.api.renderer.height);
  const [summaryHeight, setSummaryHeight] = createSignal(0);
  const [rowWidth, setRowWidth] = createSignal(0);
  // Keep the totals pinned only if the two-line title, column labels and at
  // least three lines of records fit after the totals have wrapped.
  const scrollSummary = createMemo(() => pageHeight() < summaryHeight() + 2 + 1 + 3);
  const overview = () => <>
    <SummaryBlock theme={props.api.theme} store={props.store} sessionID={props.sessionID} onHeight={setSummaryHeight} />
    <box height={1} flexShrink={0} paddingX={1} backgroundColor={props.api.theme.current.backgroundElement}>
      <text fg={props.api.theme.current.textMuted} truncate wrapMode="none">
        TIME     SESSION      MODEL            OUT/REAS     COST
      </text>
    </box>
  </>;
  return (
    <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} backgroundColor={props.api.theme.current.background}
      onSizeChange={function () { setPageHeight(this.height); }}>
      <Header theme={props.api.theme} sessionID={props.sessionID} />
      {!scrollSummary() && overview()}
      <scrollbox
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        flexDirection="column"
        focusable scrollY scrollX={false}
        viewportOptions={{ minHeight: 0, overflow: "hidden" }}
        contentOptions={{ flexDirection: "column", flexShrink: 0 }}
        ref={(scroll) => { onMount(() => scroll.focus()); }}
        stickyScroll
        stickyStart="top"
        backgroundColor={props.api.theme.current.background}
      >
        {scrollSummary() && overview()}
        <box width="100%" paddingX={1} flexDirection="column" flexShrink={0}
          onSizeChange={function () { setRowWidth(Math.max(1, this.width - 2)); }}>
          {rows().length === 0 ? (
            <text flexShrink={0} fg={props.api.theme.current.textMuted} wrapMode="word">{emptyLabel()}</text>
          ) : rows().map((record) => (
            <text flexShrink={0} fg={props.api.theme.current.text} wrapMode="word">
              {formatHistoryRow(record, rowWidth())}
            </text>
          ))}
        </box>
      </scrollbox>
    </box>
  );
}


export function rememberVisibleSession(store: RuntimeStore, sessionID: string | undefined): void {
  if (!sessionID || store.focusSessionID === sessionID) return;
  store.focusSessionID = sessionID;
  store.bump();
}

export function displayedSessionID(_store: RuntimeStore, slotSessionID: string): string {
  return slotSessionID;
}

export function togglePulse(store: RuntimeStore): boolean {
  store.pulseExpanded = !store.pulseExpanded;
  store.bump();
  return store.pulseExpanded;
}

function BottomContent(props: {
  api: TuiPluginApi;
  store: RuntimeStore;
  sessionID: string;
}): JSX.Element {
  // Start with whole fields on separate rows until Yoga measures this sidebar.
  // Renderer width is the terminal, not the host sidebar's usable content width.
  const [metricWidth, setMetricWidth] = createSignal(0);
  const sessionID = createMemo(() => {
    props.store.revision();
    return displayedSessionID(props.store, props.sessionID);
  });
  const visible = createMemo(() => { props.store.revision(); return scopeEligible(props.store, sessionID()); });
  const quota = props.store.quota;
  if (quota) createEffect(() => { if (visible()) onCleanup(untrack(() => quota.watch())); });
  const providers = createMemo(() => (quota?.snapshot().providers ?? []).flatMap((provider) => {
    const accounts = provider.accounts.filter((account) => !account.panelOnly);
    if (accounts.length === provider.accounts.length) return [provider]; // Includes a first check with no known accounts yet.
    return accounts.length || provider.error ? [{ ...provider, accounts }] : [];
  }));
  // Transport failures clear the snapshot before reporting the error. Remember
  // only whether this sidebar had a source, never a previous account or value.
  const hadQuota = createMemo((seen: boolean) => seen || providers().some((p) => p.accounts.length > 0 || !!p.error), false);
  const quotaError = () => hadQuota() ? quota?.error() : undefined;
  const view = createMemo((): AggregateView => {
    props.store.revision();
    return {
      aggregate: aggregateForSession(props.store.records, sessionID(), props.store),
      records: props.store.records,
      totals: totalsForSession(props.store, sessionID()),
    };
  });
  const taskWallTime = createMemo(() => {
    props.store.revision();
    props.store.clockRevision();
    if (!sourcePartAvailable(props.store, "runs")) return undefined;
    return taskWallTimeForSession(props.store, sessionID());
  });
  const sourceLabel = createMemo(() => { props.store.revision(); return sourceStatusLabel(props.store); });
  const usageKnown = createMemo(() => { props.store.revision(); return usageIsKnown(props.store, view().totals?.including, sessionID()); });
  const rows = createMemo(() => { props.store.revision(); return props.store.pulseExpanded ? childRows(view().records, sessionID(), props.store) : []; });
  const sections = createMemo((): PulseSectionData[] => {
    const totals = view().totals;
    return [
      {
        label: "SESSION ONLY",
        tokens: totals?.direct.tokens ?? emptyTokenCounts(),
        cost: totals?.direct.cost ?? 0,
        responseCount: totals?.direct.responseCount ?? 0,
      },
      {
        label: "INCLUDING SUBAGENTS",
        tokens: totals?.including.tokens ?? emptyTokenCounts(),
        cost: totals?.including.cost ?? 0,
        responseCount: totals?.including.responseCount ?? 0,
      },
    ];
  });
  const taskWallTimeLabel = createMemo(() => {
    const wallTime = taskWallTime();
    return wallTime === undefined ? "--" : formatDuration(wallTime);
  });
  const metricLabel = createMemo(() => {
    if (!usageKnown()) return wrapMetricFields(["-- total", "cache --", `time ${taskWallTimeLabel().replace(/\s+/g, "")}`], metricWidth());
    const tokens = view().totals?.including.tokens ?? emptyTokenCounts();
    return formatPulseMetrics(tokens, metricWidth(), taskWallTime());
  });
  const expanded = createMemo(() => {
    props.store.revision();
    return props.store.pulseExpanded;
  });
  const onPulseMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    togglePulse(props.store);
  };
  return (
    <box
      flexDirection="column"
      width="100%"
      paddingTop={1}
      paddingX={1}
      overflow="hidden"
      flexShrink={0}
    >
      {visible() && <>
      <box
        focusable
        width="100%"
        height={1}
        paddingX={1}
        backgroundColor={props.api.theme.current.backgroundElement}
        onMouseDown={onPulseMouseDown}
      >
        <text fg={props.api.theme.current.primary} truncate wrapMode="none">
          {expanded() ? "- Token Pulse" : "+ Token Pulse"}
        </text>
      </box>
      <box flexDirection="column" width="100%" paddingX={1} flexShrink={0}
        onSizeChange={function () { setMetricWidth(Math.max(1, this.width - 2)); }}>
        <text fg={props.api.theme.current.textMuted} width="100%" wrapMode="word" flexShrink={0}>
          {metricLabel()}
        </text>
        {!expanded() && providers().map((provider) => <CompactQuota theme={props.api.theme} provider={provider} width={metricWidth()} />)}
        {!expanded() && quotaError() && <text fg={props.api.theme.current.info} wrapMode="word" flexShrink={0}>Quota check failed</text>}
      </box>
      {sourceLabel() && <text fg={props.api.theme.current.textMuted} paddingX={1} width="100%" wrapMode="word" flexShrink={0}>{sourceLabel()}</text>}
      {expanded() && (!sessionID() ? (
        <text fg={props.api.theme.current.textMuted} paddingTop={1} truncate wrapMode="none">
          No active session
        </text>
      ) : (
        <>
          <text fg={props.api.theme.current.secondary} paddingTop={1} wrapMode="word" flexShrink={0}>
            session {sessionID()}
          </text>
          {sections().map((section, index) => (<>
            <PulseSection theme={props.api.theme} section={section} known={usageIsKnown(props.store, section, sessionID())} />
          </>))}
          {usageKnown() && !view().aggregate && !totalsHaveUsage(view().totals?.including) && (
            <text fg={props.api.theme.current.textMuted} paddingTop={1} truncate wrapMode="none">
              No completed responses yet
            </text>
          )}
          <box flexDirection="column" width="100%" paddingTop={1}>
            <text fg={props.api.theme.current.accent} truncate wrapMode="none">SESSION RUN</text>
            <PulseMetricGrid
              theme={props.api.theme}
              rows={[[{ label: "Task wall time", value: taskWallTimeLabel() }]]}
            />
          </box>
          {rows().length > 0 && <ChildAgentRows theme={props.api.theme} rows={rows()} />}
        </>
      ))}
      {expanded() && (providers().length > 0 || quotaError()) && <box flexDirection="column" width="100%" paddingTop={1} flexShrink={0}>
        <text fg={props.api.theme.current.accent} wrapMode="word" flexShrink={0}>QUOTA</text>
        {quotaError() && <text fg={props.api.theme.current.info} wrapMode="word" flexShrink={0}>{`Quota check failed: ${quotaError()}`}</text>}
        {providers().map((provider) => <QuotaProviderRows theme={props.api.theme} provider={provider} />)}
      </box>}
      </>}
    </box>
  );
}

export function createTuiSlotPlugin(
  api: TuiPluginApi,
  store: RuntimeStore,
  options: TuiOptions,
  selectSession?: (id: string | undefined) => unknown,
): TuiSlotPlugin {
  return {
    order: 1_000_000,
    slots: {
      sidebar_content: (_context, props) => {
        if (selectSession) {
          createEffect(() => { void selectSession(props.session_id); });
          onCleanup(() => { void selectSession(undefined); });
        }
        return <BottomContent api={api} store={store} sessionID={props.session_id} />;
      },
    },
  };
}

function registerLegacyCommand(api: TuiPluginApi, openHistory: () => void, openDetails: () => void, options: TuiOptions): void {
  if (!api.command) return;
  try {
    const dispose = once(api.command.register(() => [
      {
        title: "Open token history",
        value: COMMAND_NAME,
        description: "Open recent usage history for the current session",
        category: "Plugin",
        keybind: legacyBinding(options, COMMAND_NAME, "ctrl+shift+t"),
        slash: { name: "tps" },
        onSelect: openHistory,
      },
      {
        title: "Token Pulse details",
        value: DETAILS_COMMAND_NAME,
        description: "Session usage, cache and task time",
        category: "Plugin",
        keybind: legacyBinding(options, DETAILS_COMMAND_NAME, "ctrl+shift+y"),
        slash: { name: "tps-details" },
        onSelect: openDetails,
      },
    ]));
    api.lifecycle.onDispose(dispose);
  } catch (error) {
    warnWithToast(api, "legacy command registration failed", error);
  }
}

function legacyBinding(options: TuiOptions, name: string, fallback: string): string | undefined {
  if (!options.keybinds || !Object.hasOwn(options.keybinds, name)) return fallback;
  const value = options.keybinds[name];
  return typeof value === "string" && value !== "none" ? value : undefined;
}

/** Watch only ledger names. Directory watches survive atomic file replacement;
 * a missing directory is reached through its nearest existing ancestor, without
 * recursive watches, scans, polling, or any inference of task completion. */
function watchLedgerPaths(paths: readonly { path: string; changed: () => void }[]): () => void {
  let disposed = false;
  const disposers: (() => void)[] = [];
  const groups = new Map<string, Map<string, () => void>>();
  for (const item of paths) {
    const path = resolve(item.path);
    const directory = dirname(path);
    const files = groups.get(directory) ?? new Map<string, () => void>();
    files.set(basename(path), item.changed);
    groups.set(directory, files);
  }
  for (const [target, files] of groups) {
    let watcher: FSWatcher | undefined;
    let current: { directory: string; dev: number; ino: number } | undefined;
    let disabled = false;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    const fingerprint = (name: string): string | undefined => {
      try {
        const stat = statSync(join(target, name));
        return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      } catch (error) { if (isNodeError(error) && error.code === "ENOENT") return undefined; throw error; }
    };
    const fingerprints = new Map<string, string | undefined>();
    const probeRenames = () => {
      if (probeTimer !== undefined) clearTimeout(probeTimer);
      // Bun can coalesce an atomic rename to the staging filename only. One
      // event-driven metadata flush checks ONLY our two known ledger paths;
      // unchanged history/temp/unrelated files never cause a ledger replay.
      probeTimer = setTimeout(() => {
        probeTimer = undefined;
        if (disposed || disabled) return;
        try {
          for (const [name, changed] of files) {
            const next = fingerprint(name);
            if (next === fingerprints.get(name)) continue;
            fingerprints.set(name, next);
            changed();
          }
        } catch (error) { disable(error); }
      }, 30);
    };
    const locate = () => {
      let directory = target;
      while (true) {
        try {
          const stat = statSync(directory);
          if (!stat.isDirectory()) throw new Error("Ledger parent is not a directory");
          return { directory, dev: stat.dev, ino: stat.ino };
        } catch (error) {
          if (!isNodeError(error) || error.code !== "ENOENT" || dirname(directory) === directory) throw error;
          directory = dirname(directory);
        }
      }
    };
    const same = (next: ReturnType<typeof locate>) => current?.directory === next.directory && current.dev === next.dev && current.ino === next.ino;
    const disable = (error: unknown) => {
      if (disposed || disabled) return;
      disabled = true;
      if (probeTimer !== undefined) clearTimeout(probeTimer);
      watcher?.close();
      watcher = undefined;
      // Finite fallback: existing host-event reloads remain available. Do not
      // restart an unsupported watcher in a timer/CPU loop or invent idle facts.
      console.warn(`[oc-tps] ledger watcher unavailable for ${target}; updates rely on host events`, error);
    };
    const arm = (refresh: boolean): void => {
      if (disposed || disabled) return;
      try {
        // Re-check after attaching: creation between stat and watch must not
        // leave us stranded at an ancestor after its last mkdir/rename event.
        for (let remaining = target.split(sep).length + 1; remaining > 0; remaining--) {
          const next = locate();
          if (same(next)) break;
          const previous = watcher;
          watcher = watch(next.directory, { persistent: false, encoding: "buffer" }, (kind, filename) => {
            if (disposed || disabled) return;
            try {
              if (kind === "rename" && !same(locate())) { arm(true); return; }
              const name = filename === null ? undefined : Buffer.isBuffer(filename) ? filename.toString() : String(filename);
              if (current?.directory !== target) {
                const child = relative(current!.directory, target).split(sep)[0];
                if (name === undefined || name === child) arm(true);
                return;
              }
              if (name === undefined) probeRenames();
              else if (files.has(name)) { fingerprints.set(name, fingerprint(name)); files.get(name)!(); }
              if (kind === "rename") probeRenames();
            } catch (error) { disable(error); }
          });
          watcher.on("error", disable);
          current = next;
          previous?.close();
          if (current.directory === target) for (const name of files.keys()) fingerprints.set(name, fingerprint(name));
          if (refresh && current.directory === target) for (const changed of files.values()) changed();
          refresh = true;
        }
      } catch (error) { disable(error); }
    };
    arm(false);
    disposers.push(() => { if (probeTimer !== undefined) clearTimeout(probeTimer); watcher?.close(); watcher = undefined; });
  }
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers) dispose();
  };
}

function sourceReadError(store: RuntimeStore, ledger: keyof TuiSourcePaths, error: unknown, path?: string): void {
  sourceReadResult(store, ledger, isNodeError(error) && error.code === "ENOENT" ? "missing"
    : { error: error instanceof Error ? error.message : String(error) }, path);
}

/** Only an actual safe-FD read can establish availability. Keep prior knowledge
 * on the same source, but let every new result clear that ledger's older error. */
function sourceReadResult(store: RuntimeStore, ledger: keyof TuiSourcePaths, result: SourceReadOutcome, physicalPath?: string, unchanged = false): void {
  const state = store.sourceState, path = physicalPath ?? state.paths?.[ledger] ?? ledger;
  const outcomes = snapshotsFor(store).outcomes;
  const key = `${ledger}:${path}`;
  if (unchanged && outcomes.get(key)?.result === result) return;
  outcomes.set(key, { ledger, path, result });
  const errors: NonNullable<TuiSourceState["errors"]> = { ...state.errors };
  delete errors[ledger];
  const missing: string[] = [];
  for (const outcome of outcomes.values()) {
    if (outcome.result === "missing") missing.push(outcome.path);
    else if (typeof outcome.result === "object") errors[outcome.ledger] = outcome.result.error;
  }
  const loaded = { ...state.loaded, [ledger]: result === "loaded" || !!state.loaded?.[ledger] };
  store.sourceState = { ...state, loaded, missing, errors,
    status: Object.keys(errors).length ? "error" : missing.length ? "missing"
      : loaded.history && loaded.totals && loaded.runs ? state.unavailableSessions?.length ? "partial" : "ready" : "loading" };
  store.bump();
}

/** Keep the signal/store identity mounted views own; discard every source-derived
 * cache together. sourceEpoch fences readers independently of same-source edits. */
function clearRuntimeSource(store: RuntimeStore): void {
  store.sourceEpoch++;
  sourceSnapshots.delete(store);
  disconnectTuiReadModel(store);
  const activity = tuiActivities.get(store);
  activity?.selection.dispose();
  tuiActivities.delete(store);
  const observation = observationRuntimes.get(store);
  if (observation) disposeContentMetadata(observation.metadata);
  observationRuntimes.delete(store);
  visibleHistory.delete(store);
  store.active.clear();
  if (store.optimistic instanceof RevisionMap) store.optimistic.discard(); else store.optimistic.clear();
  store.optimisticQuality.clear(); store.optimisticOrder.clear(); store.nextOptimisticOrder = 1;
  store.diskRecords = []; store.records = [];
  store.completedMessageIDs.clear(); store.sessionRuntime.clear(); store.taskRuns.clear();
  store.sessionParents = new Map(); store.messageScopes.clear(); store.sourceScopes = createScopeRegistry();
  store.totalsLedger = emptyTotalsLedger(); store.activityEvents = [];
  store.lastCompletedBySession.clear(); store.focusSessionID = undefined;
}

export interface TuiRuntimeHandle {
  store: RuntimeStore;
  selectSession(id: string | undefined): Promise<void>;
  settled(): Promise<void>;
}

export const initializeTui = async (api: TuiPluginApi, rawOptions: unknown, quota?: QuotaClient, waitForSource = true): Promise<TuiRuntimeHandle | undefined> => {
  const options = resolveOptions(rawOptions);
  if (!options.enabled) return;

  const store = createRuntimeStore(options.maxRecords);
  store.quota = quota;
  const [sidebarSessionID, setSidebarSessionID] = createSignal<string>();
  const launchDirectory = api.state.path.worktree && api.state.path.worktree !== "/"
    ? api.state.path.worktree : api.state.path.directory;
  let historyPath: string[] | undefined;
  let runsPath: string[] | undefined;
  let totalsPath: string[] | undefined;
  const directories = new Set<string>();
  const discovered = new Set<string>();
  let discovery: Promise<void> | undefined;
  let discoveryDirty = false;
  let sourceKey: string | undefined;
  let selectedSessionID: string | undefined;
  let selectionSerial = 0;
  let metadataJob: { id: string; promise: Promise<void> } | undefined;
  let sourceSettled = Promise.resolve();
  let stopLedgerWatchers = () => {};
  let stopSourceEffect = () => {};
  let disposed = false;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let activityReloadTimer: ReturnType<typeof setTimeout> | undefined;
  let reloadGeneration = 0;
  let activityReloadGeneration = 0;
  let historyAppliedGeneration = 0;
  let activityAppliedGeneration = -1;
  let historyDrain: Promise<void> | undefined;
  let activityDrain: Promise<void> | undefined;

  const drainHistory = (): Promise<void> => {
    if (historyDrain) return historyDrain;
    historyDrain = (async () => {
      while (!disposed && historyPath && totalsPath) {
        const generation = reloadGeneration;
        if (reloadTimer !== undefined) clearTimeout(reloadTimer);
        reloadTimer = undefined;
        await reloadHistory(store, api, historyPath, totalsPath, options.maxRecords, generation);
        if (generation !== reloadGeneration) continue;
        historyAppliedGeneration = generation;
        discoverNewFamily();
        return;
      }
    })().finally(() => { historyDrain = undefined; });
    return historyDrain;
  };
  const drainActivity = (): Promise<void> => {
    if (activityDrain) return activityDrain;
    activityDrain = (async () => {
      while (!disposed && runsPath) {
        const generation = activityReloadGeneration;
        if (activityReloadTimer !== undefined) clearTimeout(activityReloadTimer);
        activityReloadTimer = undefined;
        const applied = await reloadActivity(store, api, runsPath);
        if (generation !== activityReloadGeneration) continue;
        if (!applied && tuiActivity(store).selection.retryNeeded && !disposed) {
          // Retry an actually rejected FD snapshot, not a quiet-window guess.
          // A single drain owns I/O and disposal/generation are checked again.
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
          continue;
        }
        activityAppliedGeneration = generation;
        discoverNewFamily();
        return;
      }
    })().finally(() => { activityDrain = undefined; });
    return activityDrain;
  };

  const scheduleReload = (): void => {
    if (disposed || !historyPath) return;
    reloadGeneration += 1;
    const generation = reloadGeneration;
    store.historyGeneration = generation;
    if (reloadTimer !== undefined) clearTimeout(reloadTimer);
    const run = async (attempt: number, expectedGeneration: number): Promise<void> => {
      if (disposed || expectedGeneration !== reloadGeneration) return;
      const sourceEpoch = store.sourceEpoch;
      reloadTimer = undefined;
      await drainHistory();
      if (disposed || sourceEpoch !== store.sourceEpoch) return;
      await probeSource(sourceEpoch);
      if (
        !disposed
        && attempt < 3
        && store.optimistic.size > 0
        && reloadTimer === undefined
      ) {
        const latestGeneration = reloadGeneration;
        reloadTimer = setTimeout(() => {
          void run(attempt + 1, latestGeneration);
        }, 100);
      }
    };
    reloadTimer = setTimeout(() => {
      void run(0, generation);
    }, 30);
  };

  const scheduleActivityReload = (): void => {
    if (disposed || !runsPath) return;
    // An append requests a follow-up, not invalidation of the captured EOF.
    // Only rebinding the source advances store.activityGeneration. Otherwise
    // a busy writer can force a full cold read on every notification.
    activityReloadGeneration += 1;
    if (activityReloadTimer !== undefined || activityDrain) return;
    const sourceEpoch = store.sourceEpoch;
    activityReloadTimer = setTimeout(() => {
      activityReloadTimer = undefined;
      if (!disposed && sourceEpoch === store.sourceEpoch) void drainActivity().then(() => probeSource(sourceEpoch));
    }, 30);
  };

  const excludedSource = (id: string): boolean => !tuiReadModel(store).eligible(id);
  const probeSource = async (epoch: number, metadataChanged = false): Promise<void> => {
    const paths = store.sourceState.paths;
    if (!paths || disposed || epoch !== store.sourceEpoch) return;
    // Publish current read outcomes, not a pre/post-stat guess or an older
    // captured error map that could overwrite a successful concurrent read.
    const { missing, errors } = store.sourceState;
    const unavailableSessions = store.sourceState.unavailableSessions
      ?.filter((id) => !excludedSource(id));
    const loading = historyAppliedGeneration < reloadGeneration || activityAppliedGeneration < activityReloadGeneration;
    const status = Object.keys(errors ?? {}).length ? "error" : loading ? "loading" : missing?.length ? "missing"
      : unavailableSessions?.length ? "partial" : "ready";
    if (!metadataChanged && status === store.sourceState.status && unavailableSessions?.length === store.sourceState.unavailableSessions?.length) return;
    store.sourceState = { ...store.sourceState, unavailableSessions, status };
    store.bump();
  };

  const settleSource = async (epoch: number): Promise<void> => {
    do {
      await Promise.all([
        historyAppliedGeneration < reloadGeneration ? drainHistory() : Promise.resolve(),
        activityAppliedGeneration < activityReloadGeneration ? drainActivity() : Promise.resolve(),
      ]);
    } while (!disposed && epoch === store.sourceEpoch
      && (historyAppliedGeneration < reloadGeneration || activityAppliedGeneration < activityReloadGeneration));
    await probeSource(epoch);
  };

  const familyIDs = (): Set<string> => {
    const ids = new Set<string>();
    if (!selectedSessionID) return ids;
    const model = tuiReadModel(store);
    model.adoptParents();
    model.visitAffected([selectedSessionID], (id) => {
      if (id !== selectedSessionID && excludedSource(id)) return false;
      ids.add(id);
    });
    return ids;
  };
  const watchSources = (): void => {
    const paths = [...directories].map((directory) => sessionSourcePaths(directory, options));
    historyPath = physicalPaths(paths.map((path) => path.history));
    runsPath = physicalPaths(paths.map((path) => path.runs));
    totalsPath = physicalPaths(paths.map((path) => path.totals));
    store.historyGeneration = ++reloadGeneration;
    store.activityGeneration = ++activityReloadGeneration;
    const epoch = store.sourceEpoch;
    stopLedgerWatchers();
    const watchers = new Map<string, { path: string; history: boolean; runs: boolean }>();
    for (const [files, kind] of [[historyPath, "history"], [totalsPath, "history"], [runsPath, "runs"]] as const) {
      for (const path of files) {
        const entry = watchers.get(path) ?? { path, history: false, runs: false };
        entry[kind] = true; watchers.set(path, entry);
      }
    }
    stopLedgerWatchers = watchLedgerPaths([...watchers.values()].map((entry) => ({ path: entry.path, changed: () => {
      if (epoch !== store.sourceEpoch) return;
      if (entry.history) scheduleReload();
      if (entry.runs) scheduleActivityReload();
    } })));
  };
  const discoverSources = (): Promise<void> => {
    discoveryDirty = true;
    if (discovery) return discovery;
    const port = (api as SourceApi)[sessionSourcePort];
    if (!port || !selectedSessionID || !store.sourceState.paths) return Promise.resolve();
    discovery = (async () => {
      const listedChildren = new Set<string>();
      while (!disposed && discoveryDirty) {
        discoveryDirty = false;
        if (!selectedSessionID || !store.sourceState.paths) return;
        const epoch = store.sourceEpoch, serial = selectionSerial;
        let queried = false;
        const model = tuiReadModel(store);
        const selected: string = selectedSessionID;
        const outsideFamily = (id: string) => id !== selected && (excludedSource(id) || model.root(id) !== model.root(selected));
        for (const id of familyIDs()) {
          if (discovered.has(id) || outsideFamily(id)) continue;
          discovered.add(id);
          try {
            // The 0.4.2 parent edge can be the only record of a fork. Verify
            // it before following its directory or any of its descendants.
            if (id !== selected && !listedChildren.has(id)) {
              const fork = await port.verifyFork(id);
              if (disposed || epoch !== store.sourceEpoch || serial !== selectionSerial) {
                if (epoch === store.sourceEpoch) discovered.delete(id);
                discoveryDirty = !disposed; break;
              }
              if (fork && model.observeFork(id)) { repairKnownParents(store); store.bump(); }
              if (outsideFamily(id)) { discovered.delete(id); continue; }
            }
            const locations = await port.directories(id, model.isForkRoot(id));
            if (disposed || epoch !== store.sourceEpoch || serial !== selectionSerial) {
              if (epoch === store.sourceEpoch) discovered.delete(id);
              discoveryDirty = !disposed; break;
            }
            queried = true;
            let added = false;
            const children = await port.children(id);
            if (disposed || epoch !== store.sourceEpoch || serial !== selectionSerial) {
              if (epoch === store.sourceEpoch) discovered.delete(id);
              discoveryDirty = !disposed; break;
            }
            if (outsideFamily(id)) { discovered.delete(id); continue; }
            if (store.sourceState.unavailableSessions?.includes(id)) {
              store.sourceState = { ...store.sourceState,
                unavailableSessions: store.sourceState.unavailableSessions.filter((missing) => missing !== id) };
            }
            for (const directory of locations) if (!directories.has(directory)) { directories.add(directory); added = true; }
            for (const child of children) {
              listedChildren.add(child.id);
              tuiReadModel(store).observeParent(child.id, { parent: child.parentID, origin: "cache" });
              if (!directories.has(child.directory)) { directories.add(child.directory); added = true; }
              if (!discovered.has(child.id)) discoveryDirty = true;
            }
            if (added) { watchSources(); await settleSource(epoch); }
          } catch (error) {
            if (disposed || epoch !== store.sourceEpoch || serial !== selectionSerial) {
              if (epoch === store.sourceEpoch) discovered.delete(id);
              discoveryDirty = !disposed; break;
            }
            const native = asRecord(error);
            // The SDK's declared error identifies the missing session. Neither
            // a generic HTTP 404 nor another resource's absence is this outcome.
            if (id !== selectedSessionID && native?._tag === "SessionNotFoundError" && native.sessionID === id) {
              store.sourceState = { ...store.sourceState,
                unavailableSessions: [...new Set([...(store.sourceState.unavailableSessions ?? []), id])] };
              queried = true;
              continue; // Retain the known ledger snapshot and do not retry this SID each round.
            }
            discovered.delete(id);
            store.sourceState = { ...store.sourceState, status: "error", errors: { ...store.sourceState.errors,
              metadata: error instanceof Error ? error.message : String(error) } }; store.bump();
            return;
          }
        }
        if (disposed || epoch !== store.sourceEpoch || serial !== selectionSerial) continue;
        if (queried) {
          const errors = { ...store.sourceState.errors }; delete errors.metadata;
          store.sourceState = { ...store.sourceState, errors }; await probeSource(epoch, true);
        }
      }
    })().finally(() => { discovery = undefined; });
    return discovery;
  };
  const discoverNewFamily = (): void => {
    if (!(api as SourceApi)[sessionSourcePort]) return;
    for (const id of familyIDs()) if (!discovered.has(id)) {
      if (discovery) discoveryDirty = true;
      else void discoverSources();
      break;
    }
  };

  const bindSource = (sessionID: string | undefined, directory: string | undefined): Promise<void> => {
    if (disposed) return Promise.resolve();
    const fork = sessionID && directory && (api as TuiPluginApi & { [parentProofPort]?: ParentProofPort })[parentProofPort]?.cachedForkRoot?.(sessionID);
    if (sessionID && fork && tuiReadModel(store).observeFork(sessionID)) { repairKnownParents(store); store.bump(); }
    const paths = directory ? sessionSourcePaths(directory, options) : undefined;
    const key = paths ? JSON.stringify([directory, paths.history, paths.runs, paths.totals]) : "waiting-metadata";
    if (key === sourceKey) {
      if (store.sourceState.sessionID !== sessionID) {
        (api as SourceApi)[sessionSourcePort]?.bind(directory, sessionID);
        if (sessionID && store.sourceState.unavailableSessions?.includes(sessionID)) discovered.delete(sessionID);
        const previous = store.sourceState.sessionID;
        const sameFamily = !!previous && !!sessionID
          && tuiReadModel(store).root(previous) === tuiReadModel(store).root(sessionID);
        store.sourceState = { ...store.sourceState, sessionID }; store.focusSessionID = sessionID; store.bump();
        if (!sameFamily && paths) {
          directories.clear(); directories.add(directory!); discovered.clear();
          const snapshots = snapshotsFor(store);
          const current = { history: resolve(paths.history), totals: resolve(paths.totals), runs: resolve(paths.runs) };
          for (const ledger of ["history", "totals", "runs"] as const) {
            for (const file of snapshots[ledger].keys()) if (file !== current[ledger]) snapshots[ledger].delete(file);
          }
          for (const [key, outcome] of snapshots.outcomes) {
            if (outcome.path !== current[outcome.ledger]) snapshots.outcomes.delete(key);
          }
          const errors: NonNullable<TuiSourceState["errors"]> = {}, missing: string[] = [];
          for (const outcome of snapshots.outcomes.values()) {
            if (outcome.result === "missing") missing.push(outcome.path);
            else if (typeof outcome.result === "object") errors[outcome.ledger] = outcome.result.error;
          }
          store.sourceState = { ...store.sourceState, errors, missing, unavailableSessions: undefined, loaded: {
            history: snapshots.history.has(current.history), totals: snapshots.totals.has(current.totals), runs: snapshots.runs.has(current.runs),
          } };
          if (historyPath?.length !== 1 || totalsPath?.length !== 1 || runsPath?.length !== 1) {
            if (reloadTimer !== undefined) clearTimeout(reloadTimer); reloadTimer = undefined;
            if (activityReloadTimer !== undefined) clearTimeout(activityReloadTimer); activityReloadTimer = undefined;
            watchSources();
            sourceSettled = settleSource(store.sourceEpoch);
          }
        }
        sourceSettled = sourceSettled.then(() => discoverSources());
      } else if (!discovery && [...familyIDs()].some((id) => !discovered.has(id))) {
        sourceSettled = sourceSettled.then(() => discoverSources());
      }
      return sourceSettled;
    }
    sourceKey = key;
    selectionSerial++; metadataJob = undefined;
    stopLedgerWatchers(); stopLedgerWatchers = () => {};
    if (reloadTimer !== undefined) clearTimeout(reloadTimer); reloadTimer = undefined;
    if (activityReloadTimer !== undefined) clearTimeout(activityReloadTimer); activityReloadTimer = undefined;
    const retain = !!paths && !!store.sourceState.paths && (store.sourceState.sessionID === sessionID
      || (!!sessionID && !!store.sourceState.sessionID
        && tuiReadModel(store).root(sessionID) === tuiReadModel(store).root(store.sourceState.sessionID)));
    if (!retain) { clearRuntimeSource(store); directories.clear(); discovered.clear(); }
    if (!retain && fork && sessionID) tuiReadModel(store).observeFork(sessionID);
    store.historyGeneration = ++reloadGeneration;
    store.activityGeneration = ++activityReloadGeneration;
    historyPath = undefined; runsPath = undefined; totalsPath = undefined;
    const port = (api as SourceApi)[sessionSourcePort];
    store.sourceState = { ...(retain ? store.sourceState : {}), status: paths ? "loading" : "waiting-metadata", epoch: store.sourceEpoch,
      sessionID, directory, paths, loaded: retain ? store.sourceState.loaded : { history: false, totals: false, runs: false },
      live: !!directory && (!!port || directory === launchDirectory) };
    port?.bind(directory, sessionID);
    store.focusSessionID = sessionID; store.bump();
    if (!paths) {
      historyAppliedGeneration = reloadGeneration; activityAppliedGeneration = activityReloadGeneration;
      sourceSettled = Promise.resolve(); return sourceSettled;
    }
    const epoch = store.sourceEpoch;
    directories.add(directory!);
    if (retain && sessionID) discovered.delete(sessionID);
    watchSources();
    sourceSettled = settleSource(epoch).then(() => discoverSources());
    return sourceSettled;
  };

  const selectSession = (sessionID: string | undefined, fetchMetadata = true): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (sessionID !== selectedSessionID) { selectedSessionID = sessionID; selectionSerial++; metadataJob = undefined; }
    let directory: string | undefined;
    let metadataError: unknown;
    try {
      directory = sessionID ? sessionSourceDirectory(api, sessionID)
        : launchDirectory;
    } catch (error) { metadataError = error; }
    const bound = untrack(() => bindSource(sessionID, directory));
    const serial = selectionSerial;
    const port = (api as SourceApi)[sessionSourcePort];
    if (!directory && sessionID && port && fetchMetadata) {
      if (metadataJob?.id === sessionID) return metadataJob.promise;
      const promise = Promise.resolve().then(() => port.sync(sessionID)).then(() => {
        if (!disposed && serial === selectionSerial) return selectSession(sessionID, false);
      }).catch((error: unknown) => {
        if (disposed || serial !== selectionSerial) return;
        store.sourceState = { ...store.sourceState, status: "error", errors: { metadata: error instanceof Error ? error.message : String(error) } };
        store.bump();
      }).finally(() => { if (metadataJob?.promise === promise) metadataJob = undefined; });
      metadataJob = { id: sessionID, promise };
      return promise;
    }
    if (metadataError) {
      store.sourceState = { ...store.sourceState, status: "error", errors: { metadata: String(metadataError) } }; store.bump();
    }
    return bound;
  };

  const sourcePort = (api as SourceApi)[sessionSourcePort];
  const stopSourceChanges = sourcePort?.onChanged((id) => {
    if (!familyIDs().has(id)) return;
    discovered.delete(id);
    if (discovery) discoveryDirty = true;
    // Source discovery is read-only. The selected source stays bound here;
    // descendants prove live ownership separately from their native metadata.
    sourceSettled = selectSession(selectedSessionID);
  });

  const openHistory = (): void => {
    const sessionID = currentSessionID(api);
    api.route.navigate(HISTORY_ROUTE, sessionID ? { sessionID } : undefined);
  };

  try {
    api.route.register([
      {
        name: HISTORY_ROUTE,
        render: ({ params }) => {
          const popMode = api.mode.push(HISTORY_MODE);
          onCleanup(popMode);
          return (
            <HistoryView
              api={api}
              store={store}
              sessionID={routeSessionID(params)}
              options={options}
            />
          );
        },
      },
    ]);

    registerTokenPulseCommands(api, store, options, openHistory);
    api.keymap.registerLayer({
      mode: HISTORY_MODE,
      priority: 100,
      commands: [
        {
          name: "oc-tps.history.back",
          title: "Return from token history",
          desc: "Return to the current session or home",
          category: "Plugin",
          run: () => leaveHistory(api),
        },
      ],
      bindings: [
        {
          key: "escape",
          cmd: "oc-tps.history.back",
          desc: "Return to current session",
        },
      ],
    });
  } catch (error) {
    warnWithToast(api, "keymap registration failed; using legacy command API", error);
    const details = createDetailsController(api, store);
    registerLegacyCommand(api, openHistory, () => { details.open(); }, options);
  }

  api.slots.register(createTuiSlotPlugin(api, store, options, (id) => { setSidebarSessionID(id); }));

  // The generated SDK union can lag runtime legacy/v2 event names; keep this cast local.
  const eventOn = api.event.on as unknown as CompatibleEventOn;
  const subscribe = (
    type: CompatibleEventType,
    handler: (event: unknown) => void,
  ): void => {
    try {
      const dispose = once(eventOn.call(api.event, type, handler));
      api.lifecycle.onDispose(dispose);
    } catch (error) {
      console.warn(`[oc-tps] event subscription unavailable for ${type}`, error);
    }
  };

  const handleEvent = (input: unknown, _metadata?: { directory?: string; workspace?: unknown }): void => {
    if (disposed) return;
    const event = normalizeEvent(input);
    if (!event) return;
    const type = eventType(event);
    // Content streaming does no Pulse work: no clocks, session lookup, task
    // migration, part snapshot, hash, sample, or totals revision.
    if (type === "message.part.delta" || type === "message.part.updated"
      || type === "session.next.text.delta" || type === "session.next.reasoning.delta"
      || type === "session.next.tool.input.delta") return;
    if (!store.sourceState.paths || !store.sourceState.live) return;
    const eventDirectory = readString(event.sourceDirectory) ?? _metadata?.directory;
    if (eventDirectory && eventDirectory !== store.sourceState.directory) {
      const id = readSessionID(eventProperties(event), event);
      if (!id || !(api as SourceApi)[sessionSourcePort]?.owns(id, eventDirectory)) return;
    }
    const receivedAt = Date.now();
    try {
      const properties = eventProperties(event);
      if (type === "pulse.activity") {
        const fact = asRecord(properties.fact);
        if (fact) { recordTuiActivityFact(store, fact, event); store.bump(); }
        return;
      }
      if (type === "server.connected" || type === "server.instance.disposed" || type.startsWith("workspace.")) {
        recordTuiObservationLifecycle(store, type, properties, event, receivedAt);
        return;
      }
      const eventSessionID = readSessionID(properties, event);
      if (!(api as SourceApi)[sessionSourcePort] && eventSessionID && !eventDirectory) {
        const directory = sessionSourceDirectory(api, eventSessionID);
        if (directory && directory !== store.sourceState.directory) return;
      }
      if (type === "session.created" || type === "session.updated") {
        const mapped = cacheSessionParentFromEvent(store, event);
        const sessionID = readSessionID(properties, event);
        if (sessionID) rootSessionIDFor(store, api, sessionID);
        if (mapped) store.bump();
        discoverNewFamily();
        scheduleActivityReload();
        return;
      }
      if (eventSessionID) rootSessionIDFor(store, api, eventSessionID);
      if (type === "session.next.step.started") {
        recordStepStarted(store, properties, event);
        return;
      }
      if (type === "session.next.step.ended") {
        recordStepFallback(store, properties, event);
        return;
      }
      if (type === "message.updated") {
        if (handleMessageUpdated(store, api, properties, event, options.bytesPerToken, receivedAt)) {
          scheduleReload();
        }
        scheduleActivityReload();
        return;
      }
      if (isSessionLifecycleEventType(type)) {
        const changed = handleSessionLifecycle(store, api, type, properties, event, options.bytesPerToken);
        if (changed) scheduleReload();
        scheduleActivityReload();
      }
    } catch (error) {
      console.warn("[oc-tps] event parsing failed", error);
    }
  };

  subscribe("message.part.delta", handleEvent);
  subscribe("message.part.updated", handleEvent);
  subscribe("session.next.tool.input.delta", handleEvent);
  subscribe("session.next.text.delta", handleEvent);
  subscribe("session.next.reasoning.delta", handleEvent);
  subscribe("message.updated", handleEvent);
  subscribe("pulse.activity" as CompatibleEventType, handleEvent);
  subscribe("session.next.step.started", handleEvent);
  subscribe("session.next.step.ended", handleEvent);
  subscribe("session.idle", handleEvent);
  subscribe("session.status", handleEvent);
  subscribe("session.next.retried", handleEvent);
  subscribe("session.next.step.failed", handleEvent);
  subscribe("session.error", handleEvent);
  subscribe("session.abort", handleEvent);
  subscribe("session.aborted", handleEvent);
  subscribe("session.cancel", handleEvent);
  subscribe("session.cancelled", handleEvent);
  subscribe("session.stop", handleEvent);
  subscribe("session.stopped", handleEvent);
  subscribe("session.completed", handleEvent);
  subscribe("session.created", handleEvent);
  subscribe("session.updated", handleEvent);
  subscribe("server.connected", handleEvent);
  subscribe("server.instance.disposed", handleEvent);
  subscribe("workspace.status", handleEvent);
  subscribe("workspace.status.changed", handleEvent);
  subscribe("workspace.disposed", handleEvent);
  subscribe("workspace.deleted", handleEvent);

  const interval = setInterval(() => {
    if (!disposed && hasLiveTaskWallActivity(store)) store.tick();
  }, 500);

  api.lifecycle.onDispose(() => {
    disposed = true;
    store.disposed = true;
    store.activityGeneration++; store.historyGeneration++;
    stopSourceEffect(); selectionSerial++; metadataJob = undefined;
    stopSourceChanges?.();
    stopLedgerWatchers();
    if (reloadTimer !== undefined) clearTimeout(reloadTimer);
    if (activityReloadTimer !== undefined) clearTimeout(activityReloadTimer);
    clearInterval(interval);
    clearRuntimeSource(store);
    store.disposeSignals();
  });

  createRoot((dispose) => {
    stopSourceEffect = dispose;
    createEffect(() => {
      const sidebar = sidebarSessionID();
      const route = sidebar ? undefined : api.route.current;
      void selectSession(sidebar ?? routeSessionID(route && "params" in route ? route.params : undefined));
    });
  });
  const initialSidebar = sidebarSessionID();
  const initialRoute = initialSidebar ? undefined : api.route.current;
  const initialSelection = selectSession(initialSidebar ?? routeSessionID(initialRoute && "params" in initialRoute ? initialRoute.params : undefined));
  // V2 registers the UI, live overlay and cleanup before waiting on disk or
  // descendant RPCs. The existing loading state stays visible until settled.
  if (waitForSource && store.sourceState.paths) await initialSelection;
  else void initialSelection.catch((error) => {
    if (!disposed) warnWithToast(api, "Could not load session statistics", error);
  });
  return { store, selectSession, settled: () => metadataJob?.promise ?? discovery ?? sourceSettled };
};

const plugin = {
  ...Plugin.define({
    id: "oc-tps",
    async setup(context) {
      const options = resolveOptions(context.options);
      if (!options.enabled) return;
      const bridge = createV2TuiBridge(context, tokenPulseBindings(options));
      try {
        const quota = createQuotaClient(context);
        bridge.api.lifecycle.onDispose(quota.dispose);
        await initializeTui(bridge.api, context.options, quota, false);
      }
      catch (error) { await bridge.dispose(); throw error; }
      return () => bridge.dispose();
    },
  }),
  tui: ((api, options) => initializeTui(api, options)) as TuiPlugin,
};

export default plugin;
