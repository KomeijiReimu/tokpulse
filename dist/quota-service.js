import { QUOTA_TTL, quotaDeadline, quotaRpc } from "./quota-rpc.js";
/** Location-local, demand-driven. A cycle publishes each provider independently. */
export function createQuotaService(discover, {
  now = Date.now,
  timeout = 12_000
} = {}) {
  let current;
  let disposed = false;
  let live = 0;
  let discovering = false;
  let lastManual = -Infinity;
  const concurrency = 3;
  async function start(cycle, previous) {
    const {
      signal
    } = cycle.stop;
    let sources;
    try {
      sources = await quotaDeadline(signal, timeout, async request => {
        // The host doesn't cancel discovery. Keep one waiter on the current
        // cycle, never a chain of callbacks on a potentially hung host call.
        if (discovering) {
          await new Promise(resolve => {
            cycle.wakeDiscovery = resolve;
          });
          request.throwIfAborted();
          cycle.wakeDiscovery = undefined;
        }
        discovering = true;
        try {
          return await discover();
        } finally {
          discovering = false;
          current?.wakeDiscovery?.();
        }
      });
      signal.throwIfAborted();
    } catch {
      // Unblock an aborted wait without caching local contention as a failure.
      if (cycle.wakeDiscovery) {
        cycle.wakeDiscovery();
        cycle.wakeDiscovery = undefined;
      } else cycle.expires = now() + QUOTA_TTL;
      throw new Error("Quota sources unavailable");
    }
    const tasks = sources.flatMap(source => {
      const {
        id,
        key,
        label
      } = source;
      const old = previous?.get(id);
      // The source key covers the ordered targets. A target may yield zero or
      // several accounts, so keep its results separate even after publication.
      const cached = old?.key === key ? old : undefined;
      const loads = source.tasks?.length ? source.tasks : [source.load.bind(source)];
      const groups = cached?.groups.map(group => group.map(account => ({
        ...account,
        stale: true
      }))) ?? [];
      const entry = {
        key,
        groups,
        remaining: loads.length,
        view: {
          id,
          label,
          accounts: cached?.view.accounts ?? [],
          loading: true,
          ...(cached?.view.checkedAt !== undefined && {
            checkedAt: cached.view.checkedAt,
            stale: true
          })
        }
      };
      cycle.entries.set(id, entry);
      return loads.map((load, index) => ({
        source,
        entry,
        load,
        index
      }));
    });
    cycle.pending = tasks.length;
    cycle.expires = now() + QUOTA_TTL;
    let next = 0;
    const workerCount = Math.min(concurrency, tasks.length);
    let workers = workerCount;
    async function worker() {
      while (!signal.aborted && next < tasks.length) {
        // A timed-out call may still occupy this slot. Leave queued work to
        // other workers unless every slot is held by an uncooperative call.
        if (live >= concurrency && workers > 1) {
          workers--;
          return;
        }
        const {
          source,
          entry,
          load,
          index
        } = tasks[next++];
        const prior = entry.groups[index] ?? [];
        try {
          const accounts = await quotaDeadline(signal, timeout, async request => {
            // Even an adapter that ignores abort keeps its slot until its actual call ends.
            if (live >= concurrency) throw new Error("Quota provider busy");
            live++;
            try {
              return await load(request);
            } finally {
              live--;
            }
          });
          const checkedAt = now();
          entry.groups[index] = accounts.map((account, i) => {
            if (!account.error) return {
              ...account,
              checkedAt
            };
            // An error account can carry a safe setup hint without any prior reading.
            // Match within this already identity-checked target, never by account index.
            if (account.rows.length || accounts.some((other, j) => i !== j && other.label === account.label)) return account;
            const matches = prior.filter(old => old.label === account.label);
            const old = matches.length === 1 ? matches[0] : undefined;
            return old?.rows.length && !old.panelOnly && old.checkedAt !== undefined ? {
              ...account,
              rows: old.rows,
              checkedAt: old.checkedAt,
              stale: true
            } : account;
          });
        } catch {
          if (!source.tasks?.length) {
            const {
              loading,
              ...view
            } = entry.view;
            entry.view = {
              ...view,
              error: "Quota unavailable"
            };
            continue;
          }
          // No resolved label is safe to use on timeout. Only reuse display
          // data already sanitized for this exact target, never login hints.
          const stale = prior.filter(a => a.rows.length && !a.panelOnly && a.checkedAt !== undefined);
          entry.groups[index] = stale.length ? stale.map(a => ({
            ...a,
            error: "Quota unavailable",
            stale: true
          })) : [{
            label: source.label,
            rows: [],
            error: "Quota unavailable"
          }];
        } finally {
          entry.remaining--;
          if (--cycle.pending === 0) cycle.expires = now() + QUOTA_TTL;
        }
        const accounts = entry.groups.flat();
        const loading = entry.remaining > 0;
        if (!loading && source.hideWhenEmpty && !accounts.length) {
          cycle.entries.delete(source.id);
          continue;
        }
        entry.view = {
          id: source.id,
          label: source.label,
          accounts,
          ...(loading && {
            loading
          })
        };
        if (!accounts.length && !loading) entry.view.checkedAt = now();
        const fresh = accounts.some(a => !a.error && !a.stale);
        for (const account of accounts) if (account.checkedAt !== undefined && (fresh ? !account.stale && !account.error : account.stale)) {
          if (!fresh) entry.view.stale = true;
          entry.view.checkedAt = Math.max(entry.view.checkedAt ?? account.checkedAt, account.checkedAt);
        }
      }
    }
    for (let i = 0; i < workerCount; i++) void worker();
  }
  function invalidate() {
    current?.stop.abort();
    current = undefined;
    lastManual = -Infinity;
  }
  return {
    invalidate,
    dispose() {
      disposed = true;
      invalidate();
    },
    async read(refresh = false) {
      if (disposed) throw new Error("Quota service stopped");
      const time = now();
      const manual = refresh && time - lastManual >= 5_000;
      // A simultaneous first read shares discovery. Once providers are running,
      // remember one refresh for the next poll instead of dropping it until TTL.
      if (manual && current?.pending && current.entries.size) current.refreshPending = true;
      if (!current || !current.pending && (current.refreshPending || manual || time >= current.expires)) {
        if (manual || current?.refreshPending) lastManual = time;
        const previous = current?.entries;
        const cycle = {
          stop: new AbortController(),
          ready: Promise.resolve(),
          entries: new Map(),
          pending: 1,
          expires: 0
        };
        current = cycle;
        cycle.ready = start(cycle, previous).catch(error => {
          cycle.pending = 0;
          throw error;
        });
      }
      const cycle = current;
      await cycle.ready;
      if (current !== cycle) throw new Error("Quota sources changed");
      return {
        providers: Array.from(cycle.entries.values(), entry => entry.view)
      };
    }
  };
}
export async function registerQuotaService(ctx) {
  if (!ctx.rpc) return; // Partial V2 hosts and ledger-only test contexts.
  const service = createQuotaService(async () => {
    if (!ctx.integration) throw new Error("Quota integration unavailable");
    const {
      discoverQuotaSources
    } = await import("./quota-providers.js");
    return discoverQuotaSources({
      options: ctx.options,
      integration: ctx.integration
    });
  });
  const registration = await ctx.rpc.register(quotaRpc, {
    read: async (input, {
      signal
    }) => {
      signal.throwIfAborted();
      return service.read(input.refresh);
    }
  });
  return {
    invalidate: service.invalidate,
    async dispose() {
      service.dispose();
      await registration.dispose();
    }
  };
}
