import type { Plugin } from "@opencode/plugin/tui";
import { createSignal } from "solid-js";
import { QUOTA_TTL, quotaDeadline, quotaIdentityEvents, quotaRpc } from "./quota-rpc.js";
import type { QuotaSnapshot } from "./quota-types.js";

/** One instance per TUI setup, shared by all visible quota views. */
export function createQuotaClient(ctx: Plugin.Context, { pendingMs = 750, ttl = QUOTA_TTL } = {}) {
  const [snapshot, setSnapshot] = createSignal<QuotaSnapshot>({ providers: [] });
  const [error, setError] = createSignal<string>();
  let visible = 0;
  let disposed = false;
  let request: AbortController | undefined;
  let queuedRefresh = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listeners: (() => void)[] = [];

  async function read(refresh: boolean) {
    if (disposed || !visible) return;
    if (request) { queuedRefresh ||= refresh; return; }
    clearTimeout(timer);
    const active = request = new AbortController();
    let delay = ttl;
    try {
      const value = await quotaDeadline(active.signal, 16_000, signal => ctx.client.rpc(quotaRpc)
        .read({ refresh }, { signal, location: ctx.location })) as QuotaSnapshot;
      if (request !== active) return;
      setSnapshot(value);
      setError(undefined);
      if (value.providers.some(p => p.loading)) delay = pendingMs;
    } catch {
      if (request !== active) return;
      // On a transport/discovery failure we cannot establish the current identity.
      setSnapshot({ providers: [] });
      setError("Quota service unavailable");
    } finally {
      if (request === active) {
        request = undefined;
        const followUp = queuedRefresh && !refresh;
        queuedRefresh = false;
        if (followUp) void read(true);
        else if (visible && !disposed) timer = setTimeout(() => void read(false), delay);
      }
    }
  }

  function clear() {
    clearTimeout(timer);
    request?.abort(); request = undefined; queuedRefresh = false;
    setSnapshot({ providers: [] }); setError(undefined);
  }
  function stop() {
    for (const off of listeners) off();
    listeners = [];
    clear();
  }
  return {
    snapshot, error, refresh: () => { void read(true); },
    watch() {
      if (disposed) return () => {};
      if (++visible === 1) {
        // Typed subscriptions only: no session/content traffic and no RPC inside an event callback.
        if (ctx.data?.on) listeners = quotaIdentityEvents.map(type => ctx.data.on(type, () => {
          clear();
          timer = setTimeout(() => void read(true), 0);
        }));
        void read(false);
      }
      let released = false;
      return () => { if (!released && !disposed && --visible === 0) stop(); released = true; };
    },
    dispose() { disposed = true; visible = 0; stop(); },
  };
}
