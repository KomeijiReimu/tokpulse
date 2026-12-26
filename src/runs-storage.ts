import { appendLedgerText, inspectLedgerFile, openLedgerFile, openLedgerReader, replaceLedgerText } from "./persistence-files.js";
import { constants, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { WriterLease } from "./persistence.js";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  ActivityEvent,
  ActivityEventInput,
  ActivityFactSet,
  ActivityReplay,
  ActivityReplayInput,
  LifecycleActivityEvent,
  LifecycleActivityEventInput,
  ParentActivityEvent,
  ParentActivityEventInput,
  dedupeActivityEvents,
  normalizeActivityEvent,
  replayActivity,
  filterNormalizedActivityEvents,
} from "./activity.js";
import type { ScopeParents, SessionScopes } from "./scope.js";
import { ActivityArchive } from "./activity-archive.js";

export const DEFAULT_RUNS_FILENAME = "runs.jsonl";

export interface RunsPathOptions {
  historyPath?: string;
  runsPath?: string;
  /** Alias for an explicit runsPath. */
  path?: string;
  lease?: WriterLease;
}

export interface ActivityReadOptions {
  dedupe?: boolean;
  /** Optional display projection. Default reads and compaction preserve raw facts. */
  sessionScopes?: SessionScopes;
  parentBySessionID?: ScopeParents;
}

const activityReadCursorBrand: unique symbol = Symbol("ActivityReadCursor");
/** Opaque immutable checkpoint. Save only after applying a current-generation result. */
export interface ActivityReadCursor { readonly [activityReadCursorBrand]: true; }
export interface ActivityReadDelta {
  mode: "reset" | "append" | "unchanged";
  events: readonly ActivityEvent[];
  /** TUI cold reads can return a staged archive instead of expanded events. */
  archive?: ActivityArchive;
  cursor: ActivityReadCursor | undefined;
}

const ACTIVITY_GUARD_BYTES = 4096;
const ACTIVITY_CHUNK_BYTES = 256 * 1024;
interface ActivityCheckpoint {
  readonly path: string;
  readonly stat: BigIntStats;
  readonly size: number;
  /** Re-read an unfinished last line, even if a legacy valid EOF was emitted. */
  readonly lineStart: number;
  readonly head: Buffer;
  readonly tail: Buffer;
}
class ActivityCursor implements ActivityReadCursor {
  readonly [activityReadCursorBrand] = true;
  readonly #checkpoint: ActivityCheckpoint;
  constructor(checkpoint: ActivityCheckpoint) { this.#checkpoint = checkpoint; Object.freeze(this); }
  static checkpoint(cursor: ActivityReadCursor | undefined): ActivityCheckpoint | undefined {
    return cursor instanceof ActivityCursor ? cursor.#checkpoint : undefined;
  }
}

/**
 * Pure safe-FD snapshot reader for the lease writer's append/atomic-replace
 * protocol. There is no singleton cursor and no retained historical event set.
 * Growth validates the old first/last 4KiB before trusting an append; equal-size
 * timestamp changes, truncation, replacement and changed guards reset. Bounded
 * checks cannot detect arbitrary middle-only overwrite combined with growth;
 * this is not an integrity monitor for writers violating that protocol.
 * Concurrent append is allowed: validate the captured prefix with bounded
 * guards, keep that EOF in the cursor, and leave later bytes for the next read.
 * Cross-batch stable-ID deduplication belongs to the consumer (notably legacy
 * valid EOF can be emitted again when its terminating newline later arrives).
 */
export async function readActivityDelta(path: string, cursor?: ActivityReadCursor, packReset = false): Promise<ActivityReadDelta> {
  let file: FileHandle;
  try { file = await openLedgerFile(path, constants.O_RDONLY); }
  catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return { mode: "reset", events: [], cursor: undefined };
    throw error;
  }
  try {
    const stat = await file.stat({ bigint: true });
    const size = activitySize(stat);
    const key = resolve(path);
    const previous = ActivityCursor.checkpoint(cursor);
    const sameFile = previous !== undefined && previous.path === key
      && previous.stat.dev === stat.dev && previous.stat.ino === stat.ino;
    let append = sameFile && size > previous.size;
    // An append can publish its timestamps just before its new size. Recheck
    // only this ambiguous case; a stable equal-size overwrite still resets.
    // Keep the captured EOF and let validation check the old prefix on growth.
    if (sameFile && size === previous.size && (sameActivitySnapshot(previous.stat, stat)
      || (await file.stat({ bigint: true })).size > stat.size)) {
      await assertActivitySnapshot(file, path, stat, previous);
      return { mode: "unchanged", events: [], cursor };
    }
    if (append && previous) {
      const head = await readActivityRange(file, 0, previous.head.length);
      const tail = await readActivityRange(file, previous.size - previous.tail.length, previous.tail.length);
      append = head.equals(previous.head) && tail.equals(previous.tail);
    }
    const archive = packReset && !append ? new ActivityArchive() : undefined;
    const { events, lineStart, head, tail } = await scanActivity(file, size, {}, append ? previous : undefined, archive);
    await assertActivitySnapshot(file, path, stat, { head, tail });
    return { mode: append ? "append" : "reset", events, archive,
      cursor: new ActivityCursor({ path: key, stat, size, lineStart, head, tail }) };
  } finally { await file.close(); }
}

function sameActivitySnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
function activitySize(stat: BigIntStats): number {
  const size = Number(stat.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Activity ledger size exceeds safe offsets");
  return size;
}
async function assertActivitySnapshot(
  file: FileHandle, path: string, snapshot: BigIntStats,
  guards: Pick<ActivityCheckpoint, "head" | "tail">,
): Promise<void> {
  const after = await file.stat({ bigint: true });
  const changed = () => new Error(`Activity ledger changed during read: ${path}`);
  if (after.dev !== snapshot.dev || after.ino !== snapshot.ino || after.size < snapshot.size
    || !after.isFile() || after.nlink !== 1n) throw changed();
  if (!sameActivitySnapshot(snapshot, after)) {
    // A lease writer may keep appending throughout this read. Validate the
    // captured prefix, not a moving EOF: the returned cursor still ends at
    // snapshot.size. Metadata can become visible just before append's size;
    // check guards and then observe size again, without waiting for quiescence.
    // Only a detected race pays these bounded guard reads.
    const head = await readActivityRange(file, 0, guards.head.length);
    const tail = await readActivityRange(file, Number(snapshot.size) - guards.tail.length, guards.tail.length);
    if (!head.equals(guards.head) || !tail.equals(guards.tail)) throw changed();
    const final = await file.stat({ bigint: true });
    if (final.size < after.size || final.dev !== after.dev || final.ino !== after.ino
      || !final.isFile() || final.nlink !== 1n
      || (final.size === snapshot.size && !sameActivitySnapshot(snapshot, final))) throw changed();
  }
  const named = await inspectLedgerFile(path);
  if (!named || BigInt(named.dev) !== after.dev || BigInt(named.ino) !== after.ino
    || BigInt(named.size) < snapshot.size) throw changed();
}
async function readActivityRange(file: FileHandle, position: number, length: number, buffer = Buffer.allocUnsafe(length)): Promise<Buffer> {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new Error("Activity ledger truncated during read");
    offset += bytesRead;
  }
  return length === buffer.length ? buffer : buffer.subarray(0, length);
}

interface ActivitySink { push(event: ActivityEvent): void }

async function scanActivity(file: FileHandle, size: number, options: ActivityReadOptions, previous?: ActivityCheckpoint, sink?: ActivitySink) {
  let lineStart = previous?.lineStart ?? 0;
  const parser = activityParser(options, lineStart === 0, sink);
  const chunk = Buffer.allocUnsafe(Math.min(ACTIVITY_CHUNK_BYTES, size - lineStart));
  const carry: Buffer[] = [];
  // Copy only the two windows of the captured prefix, never retaining a chunk in the cursor.
  const head = Buffer.allocUnsafe(Math.min(size, ACTIVITY_GUARD_BYTES));
  const tail = Buffer.allocUnsafe(head.length);
  const tailStart = size - tail.length;
  if (previous) {
    previous.head.copy(head);
    if (previous.size > tailStart) previous.tail.copy(tail, 0, previous.tail.length - (previous.size - tailStart));
  }
  for (let position = lineStart; position < size; ) {
    const data = await readActivityRange(file, position, Math.min(chunk.length, size - position), chunk);
    const added = Math.max(position, previous?.size ?? 0);
    if (added < head.length && added < position + data.length) data.copy(head, added, added - position);
    const overlap = Math.max(added, tailStart);
    if (overlap < position + data.length) data.copy(tail, overlap - tailStart, overlap - position);
    // Decode only complete lines so a multibyte code point may span any read boundary.
    const end = data.lastIndexOf(10) + 1;
    if (end) {
      const split = carry.length ? data.indexOf(10) + 1 : 0;
      if (split) {
        carry.push(data.subarray(0, split));
        parser.add(Buffer.concat(carry).toString("utf8"));
        carry.length = 0;
      }
      if (split < end) parser.add(data.toString("utf8", split, end));
      lineStart = position + end;
    }
    if (end < data.length) carry.push(Buffer.from(data.subarray(end)));
    position += data.length;
  }
  if (carry.length) parser.add(Buffer.concat(carry).toString("utf8"));
  return { events: parser.finish(), lineStart, head, tail };
}

export interface ActivityLedgerAPI {
  readonly path: string;
  append(event: ActivityEventInput): Promise<ActivityEvent>;
  appendLifecycle(event: LifecycleEventAppendInput): Promise<LifecycleActivityEvent>;
  appendParent(event: ParentEventAppendInput): Promise<ParentActivityEvent>;
  appendMany(events: readonly ActivityEventInput[]): Promise<ActivityEvent[]>;
  read(options?: ActivityReadOptions): Promise<ActivityEvent[]>;
  replay(options?: ActivityReplayInput): Promise<ActivityReplay>;
  rewrite(events: readonly ActivityEventInput[]): Promise<void>;
  compact(): Promise<ActivityEvent[]>;
}

export type LifecycleEventAppendInput = Omit<LifecycleActivityEventInput, "kind"> & {
  kind?: "lifecycle";
};

export type ParentEventAppendInput = Omit<ParentActivityEventInput, "kind"> & {
  kind?: "parent";
};

/** Derives the independent activity ledger beside a history.jsonl file. */
export function deriveRunsPath(historyPath: string): string {
  if (typeof historyPath !== "string" || historyPath.length === 0) {
    throw new TypeError("historyPath must be a non-empty string");
  }
  return join(dirname(historyPath), DEFAULT_RUNS_FILENAME);
}

export const runsPathForHistoryPath = deriveRunsPath;

/** Resolves configured paths without consulting or modifying the history file. */
export function resolveRunsPath(historyPath: string, runsPath?: string): string;
export function resolveRunsPath(input: RunsPathOptions): string;
export function resolveRunsPath(
  input: string | RunsPathOptions,
  configuredRunsPath?: string,
): string {
  if (typeof input === "string") {
    if (!configuredRunsPath) return deriveRunsPath(input);
    return isAbsolute(configuredRunsPath)
      ? configuredRunsPath
      : join(dirname(input), configuredRunsPath);
  }
  const historyPath = input.historyPath;
  const explicitPath = input.runsPath ?? input.path;
  if (explicitPath) {
    if (isAbsolute(explicitPath) || !historyPath) return explicitPath;
    return join(dirname(historyPath), explicitPath);
  }
  if (historyPath) return deriveRunsPath(historyPath);
  throw new TypeError("Provide historyPath or an explicit runsPath");
}

export const getRunsPath = resolveRunsPath;

/**
 * JSONL parser used by both the ledger and read-only callers. Invalid or
 * truncated lines are ignored while valid neighboring events remain usable.
 */
export function parseActivityJsonl(
  content: string,
  options: ActivityReadOptions = {},
): ActivityEvent[] {
  const parser = activityParser(options, true);
  parser.add(content);
  return parser.finish();
}

function activityParser(options: ActivityReadOptions, initial: boolean, sink?: ActivitySink) {
  const events: ActivityEvent[] = [];
  // The TUI deduplicates across all files before projection. Never construct
  // a second full in-memory index while staging its private snapshot.
  const seen = sink || options.dedupe === false ? undefined : new ActivityFactSet();
  // Share repeated stream IDs only within this read, never event IDs or mutable scope evidence.
  const ids = new Map<string, string>();
  function intern(id: string): string {
    if (id.length < 8) return id;
    const existing = ids.get(id);
    if (existing !== undefined) return existing;
    if (ids.size >= 4096) ids.clear();
    ids.set(id, id);
    return id;
  }
  function add(content: string) {
    let start = initial && content.charCodeAt(0) === 0xfeff ? 1 : 0;
    initial = false;
    while (start < content.length) {
      const end = content.indexOf("\n", start);
      const line = content.slice(start, end < 0 ? content.length : end);
      start = end < 0 ? content.length : end + 1;
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); }
      catch { continue; }
      const event = normalizeActivityEvent(raw);
      if (!event || (seen && !seen.add(event))) continue;
      event.sessionID = intern(event.sessionID);
      event.instanceID = intern(event.instanceID);
      if (event.parentSessionID) event.parentSessionID = intern(event.parentSessionID);
      if (event.executionID) event.executionID = intern(event.executionID);
      if (event.kind === "work" && event.stepID) event.stepID = intern(event.stepID);
      if (sink) sink.push(event);
      else events.push(event);
    }
  }
  function finish() {
    if (!options.sessionScopes && !options.parentBySessionID) return events;
    seen?.clear();
    const eligible = new Set(filterNormalizedActivityEvents(events, options.sessionScopes, options.parentBySessionID).map((event) => event.sessionID));
    return events.filter((event) => eligible.has(event.sessionID) && event.scope?.sourceScope !== "magic-message");
  }
  return { add, finish };
}

export function serializeActivityJsonl(events: readonly ActivityEventInput[]): string {
  const normalized = dedupeActivityEvents(events);
  if (normalized.length === 0) return "";
  return `${normalized.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

export async function readActivityFile(
  path: string,
  options: ActivityReadOptions = {},
): Promise<ActivityEvent[]> {
  return readActivitySnapshot(path, options);
}

async function readActivitySnapshot(path: string, options: ActivityReadOptions, sink?: ActivitySink): Promise<ActivityEvent[]> {
  let file: FileHandle;
  try {
    file = await openLedgerReader(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const size = activitySize(await file.stat({ bigint: true }));
    return (await scanActivity(file, size, options, undefined, sink)).events;
  } finally { await file.close(); }
}

/** Atomically rewrites a runs file; normal reads never call this function. */
export async function writeActivityFile(
  path: string,
  events: readonly ActivityEventInput[],
): Promise<void> {
  await replaceLedgerText(path, serializeActivityJsonl(events));
}

const pathQueues = new Map<string, Promise<void>>();

/**
 * A small append-only ledger. Queues are shared by instances in this process,
 * so two consumers targeting the same path cannot interleave their writes.
 */
export class ActivityLedger implements ActivityLedgerAPI {
  readonly path: string;
  private readonly lease?: WriterLease;

  constructor(pathOrOptions: string | RunsPathOptions, options: { lease?: WriterLease } = {}) {
    // A bare string is an explicit runs file. Use { historyPath } when the
    // default sibling runs.jsonl path is desired.
    this.path = typeof pathOrOptions === "string"
      ? pathOrOptions
      : resolveRunsPath(pathOrOptions);
    this.lease = typeof pathOrOptions === "string" ? options.lease : pathOrOptions.lease;
  }

  append(event: ActivityEventInput): Promise<ActivityEvent> {
    const normalized = requireActivityEvent(event);
    return enqueuePath(this.path, async () => {
      this.lease?.assertOwned(this.path);
      await appendEventsToFile(this.path, [normalized]);
      return normalized;
    });
  }

  appendLifecycle(event: LifecycleEventAppendInput): Promise<LifecycleActivityEvent> {
    const normalized = requireActivityEvent({ ...event, kind: "lifecycle" });
    if (normalized.kind !== "lifecycle") throw new TypeError("Invalid lifecycle activity event");
    return enqueuePath(this.path, async () => {
      this.lease?.assertOwned(this.path);
      await appendEventsToFile(this.path, [normalized]);
      return normalized;
    });
  }

  appendParent(event: ParentEventAppendInput): Promise<ParentActivityEvent> {
    const normalized = requireActivityEvent({ ...event, kind: "parent" });
    if (normalized.kind !== "parent") throw new TypeError("Invalid parent activity event");
    return enqueuePath(this.path, async () => {
      this.lease?.assertOwned(this.path);
      await appendEventsToFile(this.path, [normalized]);
      return normalized;
    });
  }

  appendMany(events: readonly ActivityEventInput[]): Promise<ActivityEvent[]> {
    const normalized = events.map(requireActivityEvent);
    return enqueuePath(this.path, async () => {
      this.lease?.assertOwned(this.path);
      await appendEventsToFile(this.path, normalized);
      return normalized;
    });
  }

  read(options: ActivityReadOptions = {}): Promise<ActivityEvent[]> {
    return enqueuePath(this.path, () => readActivityFile(this.path, options));
  }

  /** @internal Stage normalized receipts in file order; publish only when the scan succeeds. */
  scanRaw(visit: (event: ActivityEvent) => void): Promise<void> {
    return enqueuePath(this.path, async () => { await readActivitySnapshot(this.path, {}, { push: visit }); });
  }

  async replay(options: ActivityReplayInput = {}): Promise<ActivityReplay> {
    return replayActivity(await this.read(), options);
  }

  rewrite(events: readonly ActivityEventInput[]): Promise<void> {
    return enqueuePath(this.path, () => { this.lease?.assertOwned(this.path); return writeActivityFile(this.path, events); });
  }

  compact(): Promise<ActivityEvent[]> {
    return enqueuePath(this.path, async () => {
      this.lease?.assertOwned(this.path);
      const events = await readActivityFile(this.path);
      await writeActivityFile(this.path, events);
      return events;
    });
  }
}

export function createActivityLedger(pathOrOptions: string | RunsPathOptions, options: { lease?: WriterLease } = {}): ActivityLedger {
  return new ActivityLedger(pathOrOptions, options);
}

export const createRunsStorage = createActivityLedger;

async function appendEventsToFile(path: string, events: readonly ActivityEvent[]): Promise<void> {
  if (events.length === 0) return;
  // A delimiter before every append avoids an O(file-size) read just to
  // inspect the previous final byte. Empty lines are ignored by the parser.
  const content = `\n${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  await appendLedgerText(path, content);
}

function requireActivityEvent(value: unknown): ActivityEvent {
  const event = normalizeActivityEvent(value);
  if (!event) throw new TypeError("Invalid activity event");
  return event;
}

function enqueuePath<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const key = resolve(path);
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(() => undefined, () => undefined);
  pathQueues.set(key, tail);
  void tail.then(() => { if (pathQueues.get(key) === tail) pathQueues.delete(key); });
  return result;
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error || (typeof value === "object" && value !== null);
}
