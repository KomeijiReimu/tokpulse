import type { Plugin } from "@opencode/plugin/tui";
import type { KeymapCommand, KeymapLayer } from "@opencode/plugin/tui/context";
import type { TuiPluginApi } from "@opencode-ai/plugin/tui";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { createRoot, createSignal, getOwner, onCleanup, runWithOwner } from "solid-js";
import { createV2EventAdapter, isContentOnlyEvent, isV2ControlEvent, isV2ForkRoot } from "./v2-server.js";
import { parentProofPort, type ParentProofPort, type ParentProofOutcome, type ParentProofWake } from "./tui-read-model.js";
import { sessionSourcePort, type SessionSourcePort, type SessionSourceMetadata } from "./tui-source.js";

export type V2TuiContext = Plugin.Context;
type LegacyLayer = Parameters<TuiPluginApi["keymap"]["registerLayer"]>[0];
type LegacyBinding = NonNullable<LegacyLayer["bindings"]>[number];

/** Unknown ownership may await metadata, never retain tool input/body objects. */
function queuedControl(raw: Record<string, any>): unknown {
  const input = raw.data;
  const data: Record<string, any> = {};
  for (const key of ["sessionID", "assistantMessageID", "agent", "title", "parentID", "parentSessionID", "started", "cost", "finish", "id"]) {
    const value = input[key];
    if (value === null || typeof value === "string" || typeof value === "number") data[key] = value;
  }
  for (const key of ["status", "state"]) if (input[key] !== undefined) {
    data[key] = typeof input[key] === "string" ? input[key] : { type: input[key]?.type };
  }
  if (input.model) data.model = { providerID: input.model.providerID, id: input.model.id, modelID: input.model.modelID };
  if (input.metadata) data.metadata = { magic_context: input.metadata.magic_context, role: input.metadata.role };
  if (input.tokens && typeof input.tokens === "object") {
    const source = input.tokens;
    const tokens: Record<string, any> = {};
    for (const key of ["input", "output", "reasoning"]) if (typeof source[key] === "number") tokens[key] = source[key];
    if (source.cache) {
      tokens.cache = {};
      for (const key of ["read", "write"]) if (typeof source.cache[key] === "number") tokens.cache[key] = source.cache[key];
    }
    data.tokens = tokens;
  }
  return { type: raw.type, id: raw.id, created: raw.created,
    ...(raw.durable ? { durable: { seq: raw.durable.seq } } : {}), data };
}

function keyString(key: LegacyBinding["key"]): string {
  if (typeof key === "string") return key;
  // OpenTUI's KeyStrokeInput calls the terminal Alt/Option modifier `meta`.
  // Accept the same aliases users already write in native key strings.
  const input = key as typeof key & { alt?: boolean; option?: boolean };
  const modifiers = { ctrl: input.ctrl, shift: input.shift,
    meta: input.meta || input.alt || input.option, super: input.super, hyper: input.hyper };
  return [...Object.entries(modifiers).filter(([, enabled]) => enabled).map(([flag]) => flag), key.name].join("+");
}

/** Only the V1 surface consumed by our existing read-only components. No SDK
 * message mutation, synthetic message cache, or server lifecycle API is used. */
export function createV2TuiBridge(context: V2TuiContext, defaults: readonly LegacyBinding[] = []) {
  let disposed = false;
  let dialogOwned = false;
  let dialogGeneration = 0;
  const controller = new AbortController();
  const disposers = new Set<() => void | Promise<void>>();
  const handlers = new Map<string, Set<(event: unknown) => void>>();
  const adapter = createV2EventAdapter();
  const proven = new Map<string, string>();
  const pending = new Map<string, unknown[]>();
  const lookupQueue = new Set<string>();
  const attempted = new Set<string>();
  const lookupActive = new Map<string, symbol>();
  type ParentJob = { id: string; version: number; receive?: (outcome: ParentProofOutcome, version: number) => void;
    epoch: number; attempts: number; due: number; done: boolean };
  const parentRequests = new Map<string, ParentJob>();
  const proofAvailable = new Set<(event: ParentProofWake) => void>();
  const sourceChanged = new Set<(id: string) => void>();
  let proofQueueVisits = 0;
  const pendingSize = (count = true) => { let size = pending.size; for (const id of parentRequests.keys()) { if (count) proofQueueVisits++; if (!pending.has(id)) size++; } return size; };
  const location = () => context.location ?? context.data.location.default();
  let sourceBound = false;
  let sourceDirectory: string | undefined;
  let sourceSessionID: string | undefined;
  const activeDirectory = () => sourceBound ? sourceDirectory : location().directory;
  // Only native parent metadata can grant a descendant its own live directory.
  // Historical ledger parent links and other sessions sharing that directory
  // are deliberately not an ownership certificate.
  const sessionDirectory = (id: string): string | undefined => {
    const selected = activeDirectory();
    if (!sourceSessionID || id === sourceSessionID) return selected;
    const session = context.data.session.get(id);
    const directory = session?.location?.directory;
    if (session?.id !== id || typeof directory !== "string" || !isAbsolute(directory)) return selected;
    const visited = new Set<string>([id]);
    let parent = session.parentID;
    while (parent) {
      if (parent === sourceSessionID) return directory;
      if (visited.has(parent)) break;
      visited.add(parent);
      const ancestor = context.data.session.get(parent);
      if (ancestor?.id !== parent) break;
      parent = ancestor.parentID;
    }
    return selected;
  };
  let proofDirectory: string | undefined;
  let proofInitialized = false;
  let proofEpoch = 0;
  let allowCachedProof = true;
  let inFlight = 0;
  let lookupCount = 0;
  let connected = false;
  const bridgeID = randomUUID();
  let healthSerial = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDue = Infinity;
  // Source discovery has one physical RPC plus only the latest queued SID.
  // Route changes cannot cancel host RPCs or release their physical slot early.
  type SourceLookup = { id: string; promise: Promise<void>; resolve(): void; reject(error: unknown): void };
  let sourceLookupActive: SourceLookup | undefined;
  let sourceLookupPending: SourceLookup | undefined;
  const pumpSourceLookup = () => {
    if (disposed || sourceLookupActive || !sourceLookupPending) return;
    const job = sourceLookupPending; sourceLookupPending = undefined; sourceLookupActive = job;
    void Promise.resolve().then(() => {
      if (!disposed) return context.data.session.sync(job.id);
    }).then(() => job.resolve(), (error: unknown) => job.reject(error)).finally(() => {
      if (sourceLookupActive === job) sourceLookupActive = undefined;
      if (!disposed) pumpSourceLookup();
    });
  };
  const syncSource = (id: string): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (sourceLookupActive?.id === id) {
      sourceLookupPending?.resolve(); sourceLookupPending = undefined;
      return sourceLookupActive.promise;
    }
    if (sourceLookupPending?.id === id) return sourceLookupPending.promise;
    sourceLookupPending?.resolve();
    let resolve!: () => void, reject!: (error: unknown) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    sourceLookupPending = { id, promise, resolve, reject }; pumpSourceLookup(); return promise;
  };
  const wake = (event: ParentProofWake) => { if (!disposed) for (const receive of proofAvailable) receive(event); };
  const emit = (event: Record<string, any>) => {
    const id = event.properties?.sessionID;
    const sourced = { ...event, sourceDirectory: typeof id === "string" ? sessionDirectory(id) : activeDirectory(),
      sourceEpoch: `tui-bridge:${bridgeID}:${proofEpoch}` };
    for (const callback of handlers.get(event.type) ?? []) callback(sourced);
  };
  const finishParent = (job: ParentJob, outcome: ParentProofOutcome) => {
    if (job.done) return;
    job.done = true; const receive = job.receive; job.receive = undefined;
    if (parentRequests.get(job.id) === job) parentRequests.delete(job.id);
    if (!disposed) receive?.(outcome, job.version);
  };
  const resetProofEpoch = () => {
    proofEpoch++; allowCachedProof = false;
    if (retryTimer !== undefined) clearTimeout(retryTimer); retryTimer = undefined; retryDue = Infinity;
    for (const job of [...parentRequests.values()]) finishParent(job, { status: "stale" });
    adapter.invalidate(); proven.clear(); pending.clear(); lookupQueue.clear(); attempted.clear(); parentRequests.clear();
    // Uncancellable host RPCs still own their physical slots until finally.
    // Do not clear lookupActive/inFlight or let an old finally delete new work.
  };
  const ensureProofDirectory = () => {
    const directory = activeDirectory();
    if (!proofInitialized) { proofInitialized = true; proofDirectory = directory; return; }
    if (directory === proofDirectory) return;
    proofDirectory = directory; resetProofEpoch();
    emit({ type: "server.instance.disposed", properties: {} });
  };
  const deliver = (raw: unknown) => { if (!disposed) for (const event of adapter.events(raw)) emit(event); };
  const flush = (id: string) => {
    const events = pending.get(id); const freed = pending.delete(id); attempted.delete(id);
    for (const event of events ?? []) deliver(event);
    if (freed && !parentRequests.has(id)) wake({ kind: "capacity" });
  };
  const cachedProof = (id: string): boolean => {
    try {
      const session = context.data.session.get(id);
      return session?.id === id && session.location?.directory === sessionDirectory(id);
    } catch { return false; }
  };
  const pump = () => {
    if (disposed) return;
    ensureProofDirectory();
    if (!proofDirectory) return;
    while (!disposed && inFlight < 4 && lookupQueue.size) {
      let id: string | undefined;
      const now = performance.now();
      for (const candidate of lookupQueue) if (!lookupActive.has(candidate) && (parentRequests.get(candidate)?.due ?? 0) <= now) { id = candidate; break; }
      if (id === undefined) break; // Keep fresh same-SID work queued behind its old RPC.
      lookupQueue.delete(id);
      if (proven.get(id) === sessionDirectory(id) && !parentRequests.has(id)) continue;
      const sid = id; const token = Symbol(); const epoch = proofEpoch; const directory = proofDirectory;
      const parentRequest = parentRequests.get(sid);
      if (parentRequest) parentRequest.attempts++;
      lookupActive.set(sid, token); inFlight++;
      void Promise.resolve().then(() => {
        if (disposed || epoch !== proofEpoch || directory !== activeDirectory()) return;
        if (parentRequest && (parentRequest.done || parentRequests.get(sid) !== parentRequest)) return;
        lookupCount++; return context.data.session.sync(sid);
      }).then(() => {
        if (parentRequest && (parentRequest.done || parentRequests.get(sid) !== parentRequest)) return;
        if (!disposed && epoch === proofEpoch && directory === activeDirectory() && cachedProof(sid)) {
          proven.set(sid, sessionDirectory(sid)!); flush(sid);
          if (parentRequest && parentRequests.get(sid) === parentRequest) {
            const entity = context.data.session.get(sid);
            if (entity?.id === sid && entity.location?.directory === sessionDirectory(sid)) {
              finishParent(parentRequest, { status: "success", parent: entity.parentID || null, fork: isV2ForkRoot(entity) });
            }
          }
          wake({ kind: "healthy", serial: ++healthSerial });
        } else if (!disposed && epoch === proofEpoch) throw Error("session ownership not proved by fresh metadata");
      }).catch(() => {
        if (!disposed && epoch === proofEpoch && parentRequest && parentRequests.get(sid) === parentRequest && !parentRequest.done) {
          if (parentRequest.attempts < 3) {
            parentRequest.due = performance.now() + (parentRequest.attempts === 1 ? 250 : 1000); lookupQueue.add(sid);
          } else finishParent(parentRequest, { status: "error" });
        }
      }).finally(() => {
        inFlight--;
        if (lookupActive.get(sid) === token) lookupActive.delete(sid);
        if (epoch === proofEpoch && !pending.has(sid)) attempted.delete(sid);
        if (!disposed) { wake({ kind: "capacity" }); pump(); }
      });
    }
    let due = Infinity;
    for (const id of lookupQueue) { const job = parentRequests.get(id); if (job && job.due > performance.now()) due = Math.min(due, job.due); }
    if (due !== retryDue) {
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined; retryDue = due;
      if (Number.isFinite(due)) retryTimer = setTimeout(() => { retryTimer = undefined; retryDue = Infinity; pump(); }, Math.max(0, due - performance.now()));
    }
  };
  const warnedBindings = new Set<string>();
  const commandDefinitions = new Map<string, KeymapCommand>();
  let stopEvents: (() => void) | undefined;
  const own = (dispose: () => void | Promise<void>) => { disposers.add(dispose); return dispose; };
  const binds = (bindings: readonly LegacyBinding[], id: string): false | string => {
    const keys = bindings.filter((binding) => binding.cmd === id).flatMap((binding) => {
      const unsupported = [
        binding.event !== undefined && binding.event !== "press" ? `event:${String(binding.event)}` : undefined,
        binding.preventDefault !== undefined && binding.preventDefault !== true ? "preventDefault:false" : undefined,
        binding.fallthrough !== undefined && binding.fallthrough !== false ? "fallthrough:true" : undefined,
      ].filter(Boolean);
      if (unsupported.length) {
        const warning = `${id}: ${unsupported.join(", ")}`;
        if (!warnedBindings.has(warning)) {
          warnedBindings.add(warning);
          context.ui.toast.show({ title: "Token Pulse", variant: "warning",
            message: `Shortcut ${warning} is not supported by OpenCode V2. Use the command palette or slash command instead.` });
        }
        return [];
      }
      return [keyString(binding.key)];
    });
    return keys.length ? keys.join(",") : false;
  };

  // Read tokens lazily: theme changes keep their Solid dependency tracking.
  const current = {
    get primary() { return context.theme.hue.interactive[500]; },
    get secondary() { return context.theme.text.action.secondary.base; },
    get accent() { return context.theme.hue.accent[500]; },
    get text() { return context.theme.text.base; },
    get textMuted() { return context.theme.text.muted; },
    get info() { return context.theme.text.feedback.info.base; },
    get success() { return context.theme.text.feedback.success.base; },
    get warning() { return context.theme.text.feedback.warning.base; },
    get error() { return context.theme.text.feedback.error.base; },
    get background() { return context.theme.background.base; },
    get backgroundPanel() { return context.theme.background.raised.base; },
    get backgroundElement() { return context.theme.background.raised.high; },
    get borderSubtle() { return context.theme.border.base; },
  };

  const api = {
    [sessionSourcePort]: {
      sync: syncSource,
      verifyFork: async (id) => {
        // Only a historical descendant absent from its parent's native listing
        // needs a lookup. A cache miss/failed query is not a root certificate.
        const epoch = proofEpoch;
        try {
          const entity = context.data.session.get(id) ?? await context.client.session.get({ sessionID: id });
          return !disposed && epoch === proofEpoch && entity?.id === id && isV2ForkRoot(entity);
        } catch { return false; }
      },
      directories: async (id, forkRoot) => {
        const locations = new Set<string>();
        const current = context.data.session.get(id);
        const fork = forkRoot || (current?.id === id && isV2ForkRoot(current));
        if (current?.id === id) {
          const directory = current.location?.directory;
          if (typeof directory !== "string" || !isAbsolute(directory)) throw new TypeError("Invalid native session directory");
          locations.add(directory);
        }
        let next: Awaited<ReturnType<typeof context.client.message.list>>["cursor"]["next"];
        do {
          const page = await context.client.message.list({ sessionID: id, type: "location-switched", order: next ? undefined : "asc", limit: 100, cursor: next ?? undefined });
          if (!Array.isArray(page.data)) throw new TypeError("Invalid native move history page");
          for (const message of page.data) {
            // Only filtered native move controls cross this boundary. Retain
            // directory strings, never message bodies or native payloads.
            const row = message as unknown as { type?: unknown; id?: unknown; location?: { directory?: unknown };
              previous?: { location?: { directory?: unknown } } };
            if (!row || row.type !== "location-switched") throw new TypeError("Invalid native move history message");
            // OpenCode's fork projector rewrites copied IDs to msg_<event>_<seq>.
            // Native moves have no sequence suffix, even in the fork's millisecond.
            if (fork && typeof row.id === "string" && /^msg_[A-Za-z0-9]+_\d+$/.test(row.id)) continue;
            const directory = row.location?.directory;
            if (typeof directory !== "string" || !isAbsolute(directory)) throw new TypeError("Invalid native move directory");
            locations.add(directory);
            if (row.previous !== undefined) {
              const previous = row.previous.location?.directory;
              if (typeof previous !== "string" || !isAbsolute(previous)) throw new TypeError("Invalid previous native move directory");
              locations.add(previous);
            }
          }
          next = page.cursor.next;
        } while (next && !disposed);
        return [...locations];
      },
      children: async (id) => {
        const children: SessionSourceMetadata[] = [];
        let next: Awaited<ReturnType<typeof context.client.session.list>>["cursor"]["next"];
        do {
          const page = await context.client.session.list({ parentID: id, limit: 100, cursor: next ?? undefined });
          if (!Array.isArray(page.data)) throw new TypeError("Invalid native child session page");
          for (const child of page.data) {
            if (!child || typeof child.id !== "string" || !child.id || child.parentID !== id
              || typeof child.location?.directory !== "string" || !isAbsolute(child.location.directory)) {
              throw new TypeError("Invalid native child session metadata");
            }
            children.push({ id: child.id, parentID: id, directory: child.location.directory });
          }
          next = page.cursor.next;
        } while (next && !disposed);
        return children;
      },
      onChanged: (receive) => { sourceChanged.add(receive); return () => { sourceChanged.delete(receive); }; },
      bind: (directory: string | undefined, sessionID?: string) => {
        sourceBound = true; sourceDirectory = directory; sourceSessionID = sessionID;
        ensureProofDirectory();
      },
      owns: (id, directory) => sessionDirectory(id) === directory,
    } satisfies SessionSourcePort,
    [parentProofPort]: {
      epoch: () => proofEpoch,
      cachedForkRoot: (id) => {
        try {
          const entity = context.data.session.get(id);
          return entity?.id === id && isV2ForkRoot(entity);
        } catch { return false; }
      },
      request: (id, version, receive, options) => {
        if (disposed || (sourceBound && !sourceDirectory)) return false;
        const previous = parentRequests.get(id);
        if (previous?.version === version && previous.receive === receive) return true;
        if (!previous && !pending.has(id) && pendingSize() >= 256) return false;
        if (previous) finishParent(previous, { status: "stale" });
        parentRequests.set(id, { id, version, receive, epoch: proofEpoch, attempts: 0, due: options?.notBefore ?? 0, done: false }); lookupQueue.add(id); pump(); return true;
      },
      available: (receive) => { proofAvailable.add(receive); return () => { proofAvailable.delete(receive); }; },
    } satisfies ParentProofPort,
    renderer: context.renderer,
    theme: { current },
    state: {
      path: { get directory() { return location().directory; }, get worktree() { return location().directory; } },
      session: { get: (id: string) => context.data.session.get(id) },
    },
    mode: context.keymap.mode,
    route: {
      get current() {
        const route = context.ui.router.current();
        return route.type === "session" ? { name: "session", params: { sessionID: route.sessionID } }
          : route.type === "plugin" ? { name: route.name, params: route.data } : { name: "home" };
      },
      register: (pages: Parameters<TuiPluginApi["route"]["register"]>[0]) => {
        const stops = pages.map((page) => own(context.ui.router.register({ name: page.name,
          render: ({ data }) => page.render({ params: data }) })));
        return () => stops.forEach((stop) => { void stop(); });
      },
      navigate: (name: string, data?: Record<string, unknown>) => {
        if (name === "home") context.ui.router.navigate({ type: "home" });
        else if (name === "session" && typeof data?.sessionID === "string") context.ui.router.navigate({ type: "session", sessionID: data.sessionID });
        else context.ui.router.navigate({ type: "plugin", name, data });
      },
    },
    ui: {
      toast: (input: Parameters<TuiPluginApi["ui"]["toast"]>[0]) => context.ui.toast.show(input),
      dialog: {
        // V2 exposes no dialog stack getter. Its input mode is the public
        // ownership signal; never replace another modal/selection surface.
        get open() { return dialogOwned || context.keymap.mode.current() !== "base"; },
        replace: (render: Parameters<TuiPluginApi["ui"]["dialog"]["replace"]>[0], closed?: () => void) => {
          if (disposed) return;
          dialogOwned = true;
          const generation = ++dialogGeneration;
          try { context.ui.dialog.show(render, () => { if (generation === dialogGeneration) dialogOwned = false; closed?.(); }); }
          catch (error) { dialogOwned = false; throw error; }
        },
        setSize: (size: "medium" | "large" | "xlarge") => context.ui.dialog.set({ size }),
      },
    },
    keymap: {
      registerLayer: (layer: LegacyLayer) => {
        const parent = getOwner();
        const register = (disposeRoot: () => void) => {
          const [active, setActive] = createSignal(true);
          let stopped = false;
          const declared: KeymapCommand[] = [];
          const stop = () => {
            if (stopped) return;
            stopped = true; setActive(false); disposeRoot(); disposers.delete(stop);
            for (const command of declared) if (command.id && commandDefinitions.get(command.id) === command) commandDefinitions.delete(command.id);
          };
          own(stop);
          if (parent) runWithOwner(parent, () => onCleanup(stop));
          const commands: KeymapCommand[] = (layer.commands ?? []).map((command) => ({
            id: command.name,
            title: typeof command.title === "string" ? command.title : undefined,
            description: typeof command.desc === "string" ? command.desc : undefined,
            group: typeof command.category === "string" ? command.category : undefined,
            ...(command.namespace === "palette" ? { palette: true as const } : {}),
            ...(typeof command.slashName === "string" ? { slash: { name: command.slashName } } : {}),
            // V2 activates command.bind automatically, even with bindings: [].
            // Discovery-only definitions must not install global shortcuts.
            bind: layer.bindings === undefined ? false : binds(layer.bindings, command.name),
            run: () => { if (active() && !disposed) (command.run as unknown as () => void)(); },
          }));
          for (const command of commands) if (command.id) {
            declared.push(command); commandDefinitions.set(command.id, command);
          }
          const ids = [...new Set((layer.bindings ?? []).map((binding) => binding.cmd).filter((id): id is string => typeof id === "string"))];
          for (const id of ids) {
            if (commands.some((command) => command.id === id)) continue;
            const original = commandDefinitions.get(id);
            if (!original) continue;
            // A base-only named definition lets the real host apply its config
            // override or our default bind. bindings IDs alone read host config
            // only; they never activate another layer's default command.bind.
            // A reachable base definition shadows the global definition in
            // OpenTUI. Preserve discovery metadata as well as its callback.
            commands.push({ ...original,
              bind: binds(layer.bindings ?? defaults, id), run: (...args) => { if (active() && !disposed) return original.run(...args); } });
          }
          const definition: KeymapLayer = {
            mode: typeof layer.mode === "string" ? layer.mode : "global",
            priority: typeof layer.priority === "number" ? layer.priority : undefined,
            enabled: () => active() && !disposed,
            commands,
            bindings: ids.filter((id) => !commands.some((command) => command.id === id)),
          };
          try {
            context.keymap.layer(() => active() ? definition : { ...definition, enabled: false, commands: [], bindings: [] });
          } catch (error) { stop(); throw error; }
          return stop;
        };
        // Async plugin setup normally has no Solid owner. Do NOT invent an
        // owner with an empty context: 2.0.27 then skips its host.owner fallback
        // and Keymap.use() throws. The host already owns setup registrations.
        return parent ? createRoot(register, parent) : register(() => {});
      },
    },
    slots: {
      register: (plugin: Parameters<TuiPluginApi["slots"]["register"]>[0]) => {
        const render = plugin.slots?.sidebar_content;
        // 2.0.27 Sidebar mounts sidebar.content inside its scrollbox and
        // sidebar.footer outside it. Pulse belongs at the list's scrollable end.
        if (typeof render === "function") own(context.ui.slot({ append: "sidebar.content",
          render: (input) => render({ theme: api.theme as unknown as TuiPluginApi["theme"] },
            // Getter preserves reactive host session changes without remounts.
            { get session_id() { return input.sessionID; } }) }));
        return "oc-tps";
      },
    },
    event: {
      on: (type: string, handler: (event: unknown) => void) => {
        const set = handlers.get(type) ?? new Set();
        set.add(handler); handlers.set(type, set);
        if (!stopEvents) stopEvents = context.data.listen(({ details }) => {
          if (disposed) return;
          // Gate by type before *any* payload/location/cache/query work.
          const type: string = details.type;
          if (type === "session.moved") {
            const id = (details as unknown as { data?: { sessionID?: unknown } }).data?.sessionID;
            if (typeof id === "string") for (const receive of sourceChanged) receive(id);
            return;
          }
          if (isContentOnlyEvent(type)) return;
          const disruption = type === "server.instance.disposed" || /^(?:workspace\..*(?:status(?:\.changed)?|disposed|deleted)|server\.(?:disconnected|error))$/.test(type);
          if (!disruption && !isV2ControlEvent(type)) return;
          const raw = details as unknown as Record<string, any>;
          const data = raw.data;
          const outer = raw.location?.directory ?? raw.directory;
          const inner = data?.location?.directory ?? data?.directory;
          const directory = !disruption && typeof data?.sessionID === "string" ? sessionDirectory(data.sessionID) : activeDirectory();
          // Location ownership also applies to transport/workspace disruptions.
          // Only truly unlocated transport events are global; never relabel an
          // explicitly foreign workspace event as the selected source.
          if ((outer !== undefined && outer !== directory) || (inner !== undefined && inner !== directory)) return;
          ensureProofDirectory();
          if (disruption) {
            resetProofEpoch();
            emit({ type: "server.instance.disposed", properties: {} }); return;
          }
          if (!isV2ControlEvent(details.type)) return;
          if (details.type === "server.connected") {
            if (connected) resetProofEpoch();
            connected = true;
            emit({ type: "server.connected", properties: {} }); return;
          }
          if (!data || typeof data.sessionID !== "string") return;
          const id = data.sessionID;
          if (typeof directory !== "string" || !directory) return;
          if (outer === directory || inner === directory || proven.get(id) === directory || (allowCachedProof && cachedProof(id))) {
            proven.set(id, directory); flush(id); deliver(details); return;
          }
          let queue = pending.get(id);
          while (!queue && !parentRequests.has(id) && pendingSize() >= 256) {
            const oldest = pending.keys().next().value;
            if (oldest === undefined) { adapter.invalidate(id); return; }
            pending.delete(oldest); if (!parentRequests.has(oldest)) lookupQueue.delete(oldest); attempted.delete(oldest); adapter.invalidate(oldest);
          }
          queue ??= [];
          if (queue.length >= 64) { queue.length = 0; adapter.invalidate(id); }
          queue.push(queuedControl(raw)); pending.set(id, queue);
          if (!attempted.has(id)) { attempted.add(id); lookupQueue.add(id); pump(); }
        });
        return () => { set.delete(handler); if (!set.size) handlers.delete(type); };
      },
    },
    lifecycle: { signal: controller.signal, onDispose: (dispose: () => void | Promise<void>) => {
      own(dispose); return () => { disposers.delete(dispose); };
    } },
  };

  return {
    api: api as unknown as TuiPluginApi,
    retainedState: () => ({ ...adapter.retainedState(), provenSessions: proven.size, pendingSessions: pendingSize(false), parentPendingSessions: parentRequests.size, proofQueueVisits,
      pendingEvents: [...pending.values()].reduce((sum, events) => sum + events.length, 0), lookupCount, inFlight, retryTimers: Number(retryTimer !== undefined) }),
    async dispose() {
      if (disposed) return;
      disposed = true; controller.abort(); stopEvents?.(); handlers.clear(); adapter.clear();
      sourceLookupPending?.resolve(); sourceLookupPending = undefined;
      sourceLookupActive?.resolve();
      if (retryTimer !== undefined) clearTimeout(retryTimer); retryTimer = undefined; retryDue = Infinity;
      for (const job of parentRequests.values()) { job.done = true; job.receive = undefined; }
      proven.clear(); pending.clear(); lookupQueue.clear(); attempted.clear(); parentRequests.clear(); proofAvailable.clear(); sourceChanged.clear();
      // 2.0.27 scopes layers/routes/slots, but its dialog API is shared and has
      // no activation cleanup. Close only our still-active dialog; onClose
      // relinquishes ownership when another plugin or the host replaces it.
      const cleanups = [...disposers].reverse(); disposers.clear();
      if (dialogOwned) {
        dialogOwned = false;
        cleanups.unshift(() => context.ui.dialog.clear());
      }
      await Promise.allSettled(cleanups.map((cleanup) => Promise.resolve().then(cleanup)));
    },
  };
}
