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
      sources = await quotaDeadline(signal, timeout, async () => {
        // The host doesn't cancel discovery. Never reuse an old identity's result
        // or accumulate waiting callers behind a timed-out host operation.
        if (discovering) throw new Error("Quota discovery busy");
        discovering = true;
        try {
          return await discover();
        } finally {
          discovering = false;
        }
      });
      signal.throwIfAborted();
    } catch {
      cycle.expires = now() + QUOTA_TTL;
      throw new Error("Quota sources unavailable");
    }
    for (const {
      id,
      key,
      label
    } of sources) {
      const old = previous?.get(id);
      const cached = old?.key === key ? old.view : undefined;
      cycle.entries.set(id, {
        key,
        view: {
          id,
          label,
          accounts: cached?.accounts ?? [],
          loading: true,
          ...(cached?.checkedAt !== undefined && {
            checkedAt: cached.checkedAt,
            stale: true
          })
        }
      });
    }
    cycle.pending = sources.length;
    cycle.expires = now() + QUOTA_TTL;
    let next = 0;
    async function worker() {
      while (!signal.aborted && next < sources.length) {
        const source = sources[next++];
        const entry = cycle.entries.get(source.id);
        try {
          const accounts = await quotaDeadline(signal, timeout, async request => {
            // Even an adapter that ignores abort keeps its slot until its actual call ends.
            if (live >= concurrency) throw new Error("Quota provider busy");
            live++;
            try {
              return await source.load(request);
            } finally {
              live--;
            }
          });
          const checkedAt = now();
          const prior = entry.view.accounts;
          const normalized = accounts.map((account, i) => {
            if (!account.error) return {
              ...account,
              checkedAt
            };
            // An error account can carry a safe setup hint without any prior reading.
            // Match within this already identity-checked provider, never by index.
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
          const allFailed = normalized.length > 0 && normalized.every(account => !!account.error);
          entry.view = {
            id: source.id,
            label: source.label,
            accounts: normalized
          };
          if (!allFailed) entry.view.checkedAt = checkedAt;else for (const account of normalized) if (account.stale && account.checkedAt !== undefined) {
            entry.view.stale = true;
            entry.view.checkedAt = Math.max(entry.view.checkedAt ?? account.checkedAt, account.checkedAt);
          }
        } catch {
          const {
            loading,
            ...view
          } = entry.view;
          entry.view = {
            ...view,
            error: "Quota unavailable"
          };
        } finally {
          if (--cycle.pending === 0) cycle.expires = now() + QUOTA_TTL;
        }
      }
    }
    for (let i = 0; i < Math.min(concurrency, sources.length); i++) void worker();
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
      if (!current || !current.pending && (refresh && time - lastManual >= 5_000 || time >= current.expires)) {
        if (refresh) lastManual = time;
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
