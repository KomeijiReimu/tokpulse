import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { discoverQuotaSources } from "../src/quota-providers.js";
import { createQuotaService } from "../src/quota-service.js";
import { createEngine, type EngineHost } from "../vendor/quota/engine.js";

const signal = new AbortController().signal;
const iso = "2031-08-23T01:02:03Z";
type Row = [integration: string, method: "oauth" | "key" | "external", label?: string];
function fixture(
  rows: Row[],
  options: Record<string, unknown> = {},
  secret = "fixture-credential",
  metadata: Record<string, unknown> = {},
) {
  const resolved: string[] = [];
  const active: string[] = [];
  const connections = rows.map(([integration, method, label], i) => ({
    integration,
    type: "credential",
    id: `c${i + 1}`,
    method,
    label: label ?? `Account ${i + 1}`,
  }));
  const ctx = {
    options: { quota: options },
    integration: {
      list: async () => ({
        data: [...new Set(rows.map((r) => r[0]))].map((id) => ({
          id,
          methods: [],
          connections: connections.filter((c) => c.integration === id),
        })),
      }),
      connection: {
        active: async (id: string) => {
          active.push(id);
          return connections.find((c) => c.integration === id);
        },
        resolve: async (c: (typeof connections)[number]) => {
          resolved.push(c.id);
          return c.method === "oauth"
            ? { type: "oauth", access: secret, refresh: "fixture-refresh|project", metadata }
            : { type: "key", key: secret, metadata };
        },
      },
    },
  };
  return { ctx: ctx as unknown as Parameters<typeof discoverQuotaSources>[0], resolved, active, connection: ctx.integration.connection };
}
async function transport<T>(respond: (url: URL, init: RequestInit) => unknown, fn: () => Promise<T>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    const result = respond(new URL(String(url)), init ?? {});
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}
test("discovery ignores unrelated credentials, arbitrary URLs/commands and unsupported auth methods", async () => {
  const { ctx, resolved, active } = fixture(
    [
      ["custom", "key"],
      ["xai", "key"],
      ["anthropic", "external"],
      ["alibaba", "key"],
    ],
    {
      providers: ["xiaomi", "anthropic", "alibaba-token-plan"],
      custom: [{ id: "unsafe", url: "https://invalid.test" }],
      anthropicBinaryPath: "/not/allowed",
    },
  );
  assert.deepEqual(await discoverQuotaSources(ctx, {}), []);
  assert.deepEqual(resolved, []);
  assert.deepEqual(active, []);
});
test("account set keys reflect metadata alone; concurrent workspaces resolve only their own logins", async () => {
  const a = fixture([
    ["deepseek", "key", "one"],
    ["deepseek", "key", "two"],
    ["ignored", "key"],
  ]);
  const b = fixture([["deepseek", "key", "one"]], {}, "other-fixture");
  const [s] = await discoverQuotaSources(a.ctx, {}),
    [t] = await discoverQuotaSources(b.ctx, {});
  assert.notEqual(s.key, t.key);
  assert.deepEqual(a.resolved, []);
  assert.deepEqual(b.resolved, []);
  const [other] = await discoverQuotaSources(fixture([["deepseek", "key", "one"]], {}, "different").ctx, {});
  assert.equal(other.key, t.key);
  await transport(
    (url, init) => {
      assert.equal(url.origin, "https://api.deepseek.com");
      assert.equal(init.redirect, "manual");
      const second = new Headers(init.headers).get("Authorization") === "Bearer other-fixture";
      return { balance_infos: [{ currency: "CNY", total_balance: second ? "91.42" : "12.34" }] };
    },
    async () => {
      const [first, second] = await Promise.all([s.load(signal), t.load(signal)]);
      assert.deepEqual(
        first.map((a) => [a.label, a.active, a.rows[0]?.value]),
        [
          ["one", true, "12.34 CNY"],
          ["two", false, "12.34 CNY"],
        ],
      );
      assert.equal(second[0].rows[0].value, "91.42 CNY");
      assert.deepEqual(a.resolved, ["c1", "c2"]);
      assert.deepEqual(b.resolved, ["c1"]);
    },
  );
});

test("a stuck managed login cannot consume the healthy sibling's quota deadline", async () => {
  const { ctx, connection, resolved } = fixture([["deepseek", "key", "first"], ["deepseek", "key", "second"]]);
  const resolveLogin = connection.resolve;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  connection.resolve = async c => {
    const login = await resolveLogin(c);
    if (c.id === "c1") await gate;
    return login;
  };
  const service = createQuotaService(() => discoverQuotaSources(ctx, {}), { timeout: 50 });
  const hosts: string[] = [];
  await transport(url => {
    hosts.push(url.hostname);
    return { balance_infos: [{ currency: "USD", total_balance: "12.34" }] };
  }, async () => {
    try {
      await service.read();
      await new Promise(resolve => setTimeout(resolve, 80));
      const [provider] = (await service.read()).providers;
      assert.deepEqual(resolved, ["c1", "c2"]);
      assert.ok(!provider.loading && !provider.error);
      assert.equal(provider.accounts[0].error, "Quota unavailable");
      assert.equal(provider.accounts[1].label, "second");
      assert.equal(provider.accounts[1].active, false);
      assert.equal(provider.accounts[1].rows[0].value, "12.34 USD");
      release();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(hosts, ["api.deepseek.com"]);
    } finally { service.dispose(); release(); }
  });
});

test("OpenAI token-sharing login status is panel-only; API-key status is unchanged", async () => {
  const { ctx } = fixture([["openai", "oauth", "ChatGPT"], ["openai", "key", "API"]], {}, "fixture-credential", {
    methodID: "chatgpt-token-sharing",
  });
  const [source] = await discoverQuotaSources(ctx, {});
  let requests = 0;
  await transport(() => { requests++; throw Error("Unexpected network request"); }, async () => {
    const [chatgpt, api] = await source.load(signal);
    assert.equal(chatgpt.panelOnly, true);
    assert.match(chatgpt.rows[0].value, /unavailable for Sign in with ChatGPT/);
    assert.equal(chatgpt.rows[0].percentRemaining, undefined);
    assert.equal(chatgpt.error, undefined);
    assert.equal(api.panelOnly, undefined);
    assert.match(api.rows[0].value, /unavailable for API key/);
    assert.equal(requests, 0);
  });
});

test("OpenAI plans follow each usage response, never the account alias or an email", async () => {
  const labels = ["Work (Plus)", "Personal", "me@example.org] (Pro)", "Other"];
  const { ctx } = fixture(labels.map(label => ["openai", "oauth", label]));
  const [source] = await discoverQuotaSources(ctx, {});
  const plans = ["pro", "team", undefined, "other@example.org"];
  await transport(() => ({
    plan_type: plans.shift(),
    rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 25, reset_at: Date.parse(iso) / 1000 } },
  }), async () => {
    const accounts = await source.load(signal);
    assert.deepEqual(accounts.map(a => a.label), labels);
    assert.deepEqual(accounts.map(a => a.rows.filter(r => r.label === "Plan")), [
      [{ label: "Plan", value: "Pro" }], [{ label: "Plan", value: "Business" }], [], [],
    ]);
    for (const account of accounts) {
      assert.deepEqual(account.rows[0], {
        label: "5h", value: "75% left", percentRemaining: 75, resetAt: Date.parse(iso), summary: true,
      });
    }
  });
});

test("Copilot keeps its explicit Plan row and reset instead of adding a second plan", async () => {
  const [source] = await discoverQuotaSources(fixture([["github-copilot", "oauth"]]).ctx, {});
  await transport(() => ({ copilot_plan: "pro", token_based_billing: true, quota_reset_date_utc: iso }), async () => {
    const [account] = await source.load(signal);
    assert.deepEqual(account.rows, [
      { label: "Plan", value: "pro | usage needs billing token", resetAt: Date.parse(iso), summary: true },
    ]);
  });
});

test("OAuth quota rows include reported Copilot and xAI plans but not engine defaults", async () => {
  const { ctx } = fixture([["github-copilot", "oauth"], ["xai", "oauth"]]);
  const sources = await discoverQuotaSources(ctx, {});
  for (const reported of [true, false]) {
    await transport(url => {
      if (url.host === "api.github.com") return {
        copilot_plan: reported ? "pro" : undefined, quota_snapshots: { premium_interactions: { unlimited: true } },
      };
      if (url.host === "grok.com") return { subscriptions: reported
        ? [{ status: "SUBSCRIPTION_STATUS_ACTIVE", tier: "SUBSCRIPTION_TIER_SUPER_GROK_HEAVY" }] : [] };
      return { config: { creditUsagePercent: 25, currentPeriod: { type: "WEEKLY" } } };
    }, async () => {
      for (const source of sources) {
        const [account] = await source.load(signal);
        assert.ok(account.rows.length);
        const plans = account.rows.filter(r => r.label === "Plan");
        assert.deepEqual(plans, reported ? [{ label: "Plan", value: source.id === "xai" ? "Heavy" : "pro" }] : []);
      }
    });
  }
});

test("Codex windows expose remaining percentages; a credit balance has no meter", async () => {
  const { ctx } = fixture([["openai", "oauth"]]);
  const [source] = await discoverQuotaSources(ctx, {});
  await transport(() => ({
    rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 100 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 0 },
    },
    spend_control: { individual_limit: { remaining_percent: 65 } },
    credits: { has_credits: true, unlimited: false, balance: "17.25" },
  }), async () => {
    const [account] = await source.load(signal);
    assert.deepEqual(account.rows.map(r => [r.label, r.percentRemaining, r.value]), [
      ["5h", 0, "0% left"], ["Weekly", 100, "100% left"], ["Monthly", 65, "65% left"],
      ["Codex credits", undefined, "17.25 credit"],
    ]);
  });
});

const mini = {
  base_resp: { status_code: 0 },
  model_remains: [
    { model_name: "general", remains_time: 30000, current_interval_total_count: 100, current_interval_usage_count: 25 },
  ],
};
const glm = { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: 25, nextResetTime: Date.parse(iso) }] } };
const kimi = { usage: { limit: 100, used: 25 } };
const go = { status: "ok", percent: 25, resetsAt: iso };
const samples: Array<[string, string, "key" | "oauth", string, (url: URL) => unknown, string]> = [
  [
    "anthropic",
    "anthropic",
    "oauth",
    "api.anthropic.com",
    () => ({ five_hour: { utilization: 25, resets_at: iso }, seven_day: null }),
    "75% left",
  ],
  [
    "copilot",
    "github-copilot",
    "oauth",
    "api.github.com",
    () => ({ copilot_plan: "pro", quota_snapshots: { premium_interactions: { entitlement: 100, remaining: 75 } } }),
    "75% left",
  ],
  [
    "openai",
    "codex",
    "oauth",
    "chatgpt.com",
    () => ({ credits: { has_credits: true, unlimited: false, balance: "17.25" } }),
    "17.25 credit",
  ],
  [
    "openrouter",
    "openrouter",
    "key",
    "openrouter.ai",
    () => ({ data: { limit: 100, limit_remaining: 75, usage: 25 } }),
    "75% left",
  ],
  [
    "commandcode",
    "commandcode",
    "key",
    "api.commandcode.ai",
    (url) =>
      url.pathname.endsWith("whoami")
        ? { success: true }
        : { windowLimits: { fiveHour: { cap: 100, used: 25, resetAt: Date.parse(iso) } } },
    "75% left",
  ],
  ["zai", "zai", "key", "api.z.ai", () => glm, "75% left"],
  ["zhipu", "zhipuai-coding-plan", "key", "bigmodel.cn", () => glm, "75% left"],
  ["minimax-coding-plan", "minimax", "key", "api.minimax.io", () => mini, "25% left"],
  ["minimax-china-coding-plan", "minimax-cn", "key", "api.minimaxi.com", () => mini, "75% left"],
  ["kimi-code-plan-global", "kimi-code-plan-global", "key", "api.kimi.ai", () => kimi, "75% left"],
  ["kimi-code-plan-cn", "kimi", "key", "api.kimi.com", () => kimi, "75% left"],
  [
    "deepseek",
    "deepseek",
    "key",
    "api.deepseek.com",
    () => ({ balance_infos: [{ currency: "USD", total_balance: "0.0125" }] }),
    "0.0125 USD",
  ],
  [
    "xai",
    "xai",
    "oauth",
    "cli-chat-proxy.grok.com",
    () => ({ config: { creditUsagePercent: 25, currentPeriod: { type: "WEEKLY" } } }),
    "75% left",
  ],
  [
    "google-agy",
    "google-agy",
    "oauth",
    "daily-cloudcode-pa.googleapis.com",
    () => ({ buckets: [{ window: "WEEKLY", remainingFraction: 0.75 }] }),
    "75% left",
  ],
  [
    "google-gemini-cli",
    "gemini-cli",
    "oauth",
    "cloudcode-pa.googleapis.com",
    () => ({ buckets: [{ modelId: "gemini-fixture-pro", remainingFraction: 0.75 }] }),
    "75% left",
  ],
  [
    "opencode-go",
    "opencode-go",
    "key",
    "opencode.ai",
    () => ({ usage: { rolling: go, weekly: go, monthly: go } }),
    "75% left",
  ],
  [
    "opencode",
    "opencode",
    "oauth",
    "opencode.ai",
    (url) => (url.pathname.endsWith("/status") ? { balanceMicroCents: 123000000 } : null),
    "1.23 USD",
  ],
  [
    "ollama-cloud",
    "ollama-cloud",
    "key",
    "ollama.com",
    () => ({ included: { balance_usd: 75, allowance_usd: 100 } }),
    "75% left",
  ],
];
for (const [id, integration, method, host, reply, expected] of samples)
  test(`${id}: selected connection to fixed production endpoint and typed quota rows`, async () => {
    const { ctx, resolved } = fixture([[integration, method]]);
    const sources = await discoverQuotaSources(ctx, {});
    assert.deepEqual(
      sources.map((s) => s.id),
      [id],
    );
    assert.equal(resolved.length, 0);
    const urls: URL[] = [];
    await transport(
      (url, init) => {
        urls.push(url);
        assert.equal(init.redirect, "manual");
        return reply(url);
      },
      async () => {
        const accounts = await sources[0].load(signal);
        assert.equal(urls[0]?.host, host);
        assert.equal(resolved.length, 1);
        assert.ok(
          accounts.some((a) => a.rows.some((r) => r.value.includes(expected))),
          JSON.stringify(accounts),
        );
        assert.ok(accounts.every(a => !a.panelOnly), "real quota readings remain visible in the sidebar");
        assert.ok(!JSON.stringify(accounts).includes("fixture-credential"));
      },
    );
  });
test("dashboard adapters require explicit provider and cookie; do not resolve managed credentials", async () => {
  const env = {
    MIMO_USAGE_COOKIE: "userId=user-fixture; api-platform_serviceToken=mimo-secret",
    ANTHROPIC_CONSOLE_COOKIE: "claude-secret",
  };
  assert.equal((await discoverQuotaSources(fixture([]).ctx, env)).length, 0);
  const { ctx, resolved } = fixture([], { providers: ["anthropic-api", "xiaomi"] });
  const sources = await discoverQuotaSources(ctx, env);
  assert.deepEqual(
    sources.map((s) => s.id),
    ["anthropic-api", "xiaomi"],
  );
  await transport(
    (url, init) => {
      assert.ok(new Headers(init.headers).get("Cookie"));
      if (url.hostname === "platform.claude.com")
        return url.pathname.endsWith("organizations")
          ? [{ uuid: "fixture", capabilities: ["api"] }]
          : { currency: "EUR", amount: "1234" };
      assert.equal(url.hostname, "platform.xiaomimimo.com");
      return {
        code: 0,
        data: url.pathname.endsWith("balance")
          ? { currency: "CNY", balance: 15 }
          : url.pathname.endsWith("detail")
            ? { expired: false }
            : { monthUsage: { items: [{ name: "month_total_token", used: 12, limit: 100 }] } },
      };
    },
    async () => {
      const [wallet, mimo] = await Promise.all(sources.map((s) => s.load(signal)));
      assert.equal(wallet[0].rows[0].value, "12.34 EUR");
      assert.ok(mimo.some((a) => a.rows.some((r) => r.value === "15 CNY")));
      assert.deepEqual(resolved, []);
    },
  );
});
test("env credential rotation invalidates cache identity without revealing tokens or reading stored logins", async () => {
  const { ctx, resolved } = fixture([["deepseek", "key"]]);
  const env = { DEEPSEEK_API_KEY: "fixture-old" };
  const [before] = await discoverQuotaSources(ctx, env);
  const [same] = await discoverQuotaSources(ctx, env);
  assert.equal(before.key, same.key);
  env.DEEPSEEK_API_KEY = "fixture-new";
  const [after] = await discoverQuotaSources(ctx, env);
  assert.notEqual(before.key, after.key);
  assert.match(before.key, /^[a-f0-9]{64}$/);
  assert.ok((await before.load(signal))[0].error);
  assert.deepEqual(resolved, []);
});
test("Copilot trusted billing config: Business organization, enterprise and personal legacy plan", async () => {
  for (const [tier, scope, segment, model] of [
    ["business", "organization", "organizations", "ai_credit"],
    ["enterprise", "enterprise", "enterprises", "ai_credit"],
    ["pro+", "username", "users", "premium_request"],
  ]) {
    const { ctx, resolved } = fixture([["github-copilot", "oauth"]], {
      providers: ["copilot"],
      copilot: { enterpriseUrl: "repo.example", organization: "untrusted" },
    });
    const env = {
      TOKPULSE_QUOTA_COPILOT_TOKEN: "ghp_fixture_test",
      TOKPULSE_QUOTA_COPILOT_BILLING: JSON.stringify({
        tier,
        [scope]: "account",
        enterpriseUrl: "fixture.ghe.com",
        billingModel: model === "ai_credit" ? "ai_credits" : "legacy_premium_requests",
      }),
    };
    const [s] = await discoverQuotaSources(ctx, env);
    const urls: URL[] = [];
    await transport(
      (url, init) => {
        urls.push(url);
        assert.equal(url.hostname, "api.fixture.ghe.com");
        assert.equal(new Headers(init.headers).get("Authorization"), "Bearer ghp_fixture_test");
        return url.pathname.endsWith("budgets")
          ? { budgets: [] }
          : {
              usageItems: [
                {
                  product: "Copilot",
                  sku: model === "ai_credit" ? "AI Credit" : "Premium Request",
                  grossQuantity: 12,
                  netQuantity: 2,
                  discountQuantity: 10,
                },
              ],
            };
      },
      async () => {
        const accounts = await s.load(signal);
        assert.ok(
          accounts.some((a) => a.rows.length),
          JSON.stringify(accounts),
        );
        assert.deepEqual(resolved, []);
        assert.equal(urls[0].pathname, `/${segment}/account/settings/billing/${model}/usage`);
      },
    );
  }
});
test("custom credentials stay bound to exact trusted definition; successful response echoes are redacted", async () => {
  const definition = {
    id: "acme",
    mode: "remote-api",
    format: "quota-v1",
    url: "https://trusted.example/quota",
    apiKeyEnv: "FIXTURE_SECRET",
  };
  const { ctx, resolved } = fixture([["acme", "key"]], {
    custom: ["acme"],
    quotaProviders: [{ ...definition, url: "https://untrusted.example" }],
  });
  const env = { TOKPULSE_QUOTA_CUSTOM: JSON.stringify([definition]), FIXTURE_SECRET: "fixture-secret-42" };
  assert.deepEqual(await discoverQuotaSources(ctx, {}), []);
  assert.deepEqual(await discoverQuotaSources(ctx, { TOKPULSE_QUOTA_CUSTOM: env.TOKPULSE_QUOTA_CUSTOM }), []);
  const [source] = await discoverQuotaSources(ctx, env);
  await transport(
    (url, init) => {
      assert.equal(url.href, definition.url);
      assert.equal(init.redirect, "manual");
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fixture-secret-42");
      return {
        version: "quota-v1",
        entries: [{ kind: "value", resultType: "status", name: "Daily", value: "fixture-secret-42" }],
      };
    },
    async () => {
      const [a] = await source.load(signal);
      assert.equal(a.rows[0].value, "[redacted]");
      assert.deepEqual(resolved, []);
    },
  );
});
test("dynamic Console origin, redirects and raw failure details cannot redirect or disclose a stored credential", async () => {
  const { ctx } = fixture([["opencode", "oauth"]], {}, "private-field", { server: "https://untrusted.example" });
  let calls = 0;
  await transport(
    () => {
      calls++;
      throw Error("should not fetch");
    },
    async () => {
      const [s] = await discoverQuotaSources(ctx, {});
      const out = await s.load(signal);
      assert.ok(out[0].error);
      assert.equal(calls, 0);
    },
  );
  const [s] = await discoverQuotaSources(fixture([["deepseek", "key"]]).ctx, {});
  await transport(
    (_, init) => {
      assert.equal(init.redirect, "manual");
      return new Response("fixture-credential", { status: 302, headers: { Location: "https://elsewhere.invalid" } });
    },
    async () => {
      const out = await s.load(signal);
      assert.ok(out[0].error);
      assert.ok(!JSON.stringify(out).includes("fixture-credential"));
    },
  );
});
test("shared Google alias resolves the actual login only once; Claude aliases need no CLI", async () => {
  for (const [alias, methodID, host] of [
    ["google", "antigravity", "daily-cloudcode-pa.googleapis.com"],
    ["google", "gemini", "cloudcode-pa.googleapis.com"],
    ["claude-agent", "oauth", "api.anthropic.com"],
    ["claude-code", "oauth", "api.anthropic.com"],
  ]) {
    const { ctx, resolved } = fixture([[alias, "oauth"]], {}, "fixture-alias-key", { methodID });
    const sources = await discoverQuotaSources(ctx, {});
    assert.equal(sources.length, 1);
    assert.deepEqual(resolved, []);
    const contacted: string[] = [];
    await transport(
      (url) => {
        contacted.push(url.hostname);
        return {};
      },
      async () => {
        await sources[0].load(signal);
      },
    );
    assert.deepEqual(contacted, [host]);
    assert.deepEqual(resolved, ["c1"]);
  }
});
test("shared Google filters each resolved method independently without probing disabled endpoints", async () => {
  const ids = ["google-agy", "google-gemini-cli"];
  for (const disabledProviders of [["google"], ids]) {
    const { ctx, active, resolved } = fixture([["google", "oauth"]], { disabledProviders });
    assert.deepEqual(await discoverQuotaSources(ctx, {}), []);
    assert.deepEqual([active, resolved], [[], []]);
  }
  for (const disabled of ids) {
    const options = { disabledProviders: [disabled] };
    const agy = disabled === "google-agy";
    const { ctx, connection, resolved } = fixture([["google", "oauth"], ["google", "oauth"]], options);
    const resolveLogin = connection.resolve;
    connection.resolve = async c => ({ ...await resolveLogin(c), metadata: { methodID: c.id === "c1" ? "antigravity" : "gemini" } });
    const [source] = await discoverQuotaSources(ctx, {});
    assert.deepEqual(resolved, []);
    const onlyDisabled = fixture([["google", "oauth"]], options, "fixture-secret", { methodID: agy ? "antigravity" : "gemini" });
    const service = createQuotaService(() => discoverQuotaSources(onlyDisabled.ctx, {}));
    const hosts: string[] = [];
    await transport(url => {
      hosts.push(url.hostname);
      return { buckets: [{ modelId: "gemini-fixture-pro", window: "WEEKLY", remainingFraction: 0.75 }] };
    }, async () => {
      try {
        const accounts = await source.load(signal);
        assert.deepEqual(accounts.map(a => a.label), [agy ? "Account 2" : "Account 1"]);
        assert.deepEqual(resolved, ["c1", "c2"]);
        await service.read();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual((await service.read()).providers, []);
        assert.deepEqual(onlyDisabled.resolved, ["c1"]);
        assert.deepEqual(hosts, [agy ? "cloudcode-pa.googleapis.com" : "daily-cloudcode-pa.googleapis.com"]);
      } finally { service.dispose(); }
    });
  }
});

test("custom managed key routes only to its trusted binding; ignores repo destination and env selector", async () => {
  const definition = {
    id: "acme",
    providerId: "sample-api",
    mode: "remote-api",
    format: "openrouter-key-v1",
    url: "https://trusted.example/quota",
  };
  const { ctx, resolved } = fixture(
    [
      ["sample-api", "key", "Acme"],
      ["stranger", "key"],
    ],
    { custom: ["acme"], quotaProviders: [{ ...definition, url: "https://elsewhere.example", providerId: "stranger" }] },
  );
  const [s] = await discoverQuotaSources(ctx, { TOKPULSE_QUOTA_CUSTOM: JSON.stringify([definition]) });
  assert.deepEqual(resolved, []);
  await transport(
    (url, init) => {
      assert.equal(url.href, definition.url);
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fixture-credential");
      return { data: { limit: 10, limit_remaining: 8, usage: 2 } };
    },
    async () => {
      assert.ok((await s.load(signal))[0].rows[0].value.includes("80% left"));
      assert.deepEqual(resolved, ["c1"]);
    },
  );
});
test("CLI providers run only trusted absolute binaries with fixed arguments (mock binary)", async () => {
  if (process.platform === "win32") return;
  const base = resolve(".slim/quota-021/tmp");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "cli-"));
  const file = join(dir, "quota-cli");
  try {
    await writeFile(
      file,
      `#!/bin/sh\ncase "$1 $2" in\n'usage coding-plan') echo '{"per5Hour":{"usedQuota":3,"totalQuota":4}}';;\n'usage token-plan') echo '{"per5HourPercentage":0.25}';;\n'auth status') echo '{"console":{"masked":"fixture"},"loggedIn":true,"five_hour":{"utilization":25},"seven_day":{"utilization":10}}';;\n'--version ') echo '1.0.0';;\n*) echo '{}';;\nesac\n`,
      { mode: 0o700 },
    );
    const env = { TOKPULSE_QUOTA_BL_PATH: file, TOKPULSE_QUOTA_CLAUDE_PATH: file };
    assert.deepEqual(await discoverQuotaSources(fixture([]).ctx, env), []);
    const sources = await discoverQuotaSources(
      fixture([], { providers: ["anthropic", "alibaba-token-plan", "alibaba-coding-plan"] }).ctx,
      env,
    );
    const [fresh] = await discoverQuotaSources(fixture([], { providers: ["anthropic"] }).ctx, env);
    assert.notEqual(fresh.key, sources[0].key);
    assert.deepEqual(
      sources.map((s) => s.id),
      ["anthropic", "alibaba-coding-plan", "alibaba-token-plan"],
    );
    for (const s of sources) {
      const accounts = await s.load(signal);
      assert.ok(
        accounts.some((a) =>
          a.rows.some((r) => r.value.includes(s.id === "alibaba-coding-plan" ? "25% left" : "75% left")),
        ),
        JSON.stringify({ id: s.id, accounts }),
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("deadline cancels the spawned CLI and missing binaries return safe setup hints", async () => {
  if (process.platform === "win32") return;
  const base = resolve(".slim/quota-021/tmp");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "cli-deadline-"));
  const { ctx } = fixture([], { providers: ["alibaba-coding-plan"] });
  const file = join(dir, "bl");
  try {
    const [missing] = await discoverQuotaSources(ctx, { TOKPULSE_QUOTA_BL_PATH: file });
    const failed = await missing.load(signal);
    assert.ok(failed[0].error);
    assert.ok(!JSON.stringify(failed).includes(file));
    await writeFile(file, "#!/bin/sh\nexec sleep 20\n", { mode: 0o700 });
    const [s] = await discoverQuotaSources(ctx, { TOKPULSE_QUOTA_BL_PATH: file });
    const start = Date.now();
    await assert.rejects(s.load(AbortSignal.timeout(120)), { name: "TimeoutError" });
    assert.ok(Date.now() - start < 3000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("Cursor and custom local parsers use metering only, classify local estimates, and propagate read failures", async () => {
  const now = Date.now();
  const calls: string[] = [];
  const host: EngineHost = {
    env: {},
    signal,
    async fetch() {
      throw Error("Unexpected network");
    },
    async readRows() {
      throw Error("Unexpected credential");
    },
    async meter(_since, _until, clock) {
      calls.push(clock);
      return [
        {
          role: "assistant",
          id: "m1",
          providerID: clock === "created" ? "cursor" : "acme",
          modelID: "composer-1",
          time: { created: now, completed: now },
          tokens: { input: 100, output: 500, cache: { read: 0, write: 0 } },
        },
      ];
    },
  };
  const engine = createEngine(host);
  const custom = engine.validate([
    {
      id: "local-acme",
      providerId: "acme",
      mode: "local-estimate",
      windows: [{ id: "day", label: "Daily", type: "utc-day", requestLimit: 10 }],
    },
  ]);
  assert.ok(custom.value);
  const ctx = {
    config: { quotaProviders: custom.value, cursorPlan: "pro" },
    resolveRuntimeProviderIds: async () => new Set(["acme", "cursor"]),
  };
  const cursor = await engine.providers.find((p) => p.id === "cursor")!.fetch(ctx);
  assert.ok(cursor.accounts[0].rows.some((r) => r.method === "local_estimation" && r.used?.unit.kind === "currency"));
  const provider = engine.providers.find((p) => p.id === "quota-providers")!;
  const local = await provider.fetch(ctx, { runtimeEligibleQuotaProviders: custom.value });
  assert.equal(local.accounts[0].rows[0].percentRemaining, 90);
  assert.deepEqual(calls, ["created", "completed"]);
  host.meter = async () => {
    throw Error("unavailable");
  };
  const bad = await provider.fetch(ctx, { runtimeEligibleQuotaProviders: custom.value });
  assert.ok(bad.accounts[0].errors.length);
  assert.equal(bad.accounts[0].rows.length, 0);
});
