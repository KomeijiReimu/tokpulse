import type { Plugin } from "@opencode/plugin";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, delimiter, isAbsolute } from "node:path";
import catalog from "../vendor/quota/catalog.js";
import type { Definition, EngineHost, RawAmount, RawRow } from "../vendor/quota/engine.js";
import type { QuotaAccount, QuotaRow, QuotaSource } from "./quota-types.js";

type Context = Pick<Plugin.Context, "integration" | "options">;
type Connection = Extract<Parameters<Context["integration"]["connection"]["resolve"]>[0], { type: "credential" }>;
type Login = { integrationId: string; engineId?: string; connection: Connection; active?: boolean };
type Target = {
  login?: Login;
  disabledGoogleMethod?: string;
  env?: string;
  envIdentity?: string;
  cli?: string;
  definition?: Definition;
  billing?: Record<string, string>;
};
const identitySalt = randomBytes(32);
const envIdentity = (value: string) => createHmac("sha256", identitySalt).update(value).digest("hex");
const oauth = new Set(["anthropic", "copilot", "xai", "google-gemini-cli", "google-agy", "opencode"]);
const endpoints: Record<string, string[]> = {
  anthropic: ["api.anthropic.com"],
  "anthropic-api": ["platform.claude.com"],
  copilot: ["api.github.com"],
  openai: ["chatgpt.com"],
  openrouter: ["openrouter.ai"],
  commandcode: ["api.commandcode.ai"],
  "google-gemini-cli": ["cloudcode-pa.googleapis.com"],
  "google-agy": ["daily-cloudcode-pa.googleapis.com"],
  zai: ["api.z.ai"],
  zhipu: ["bigmodel.cn"],
  "minimax-coding-plan": ["api.minimax.io"],
  "minimax-china-coding-plan": ["api.minimaxi.com"],
  "kimi-code-plan-global": ["api.kimi.ai"],
  "kimi-code-plan-cn": ["api.kimi.com"],
  deepseek: ["api.deepseek.com"],
  xai: ["cli-chat-proxy.grok.com", "grok.com"],
  xiaomi: ["platform.xiaomimimo.com"],
  "opencode-go": ["opencode.ai"],
  opencode: ["opencode.ai"],
  "ollama-cloud": ["ollama.com"],
};
const accountErrors: Record<string, string> = {
  login_expired: "Sign in again",
  rate_limited: "Rate limited",
  timeout: "Request timed out",
  network: "Connection failed",
  bad_response: "Unexpected quota response",
  no_plan: "No plan",
  no_data: "No quota data",
};
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

function amount(value: RawAmount): string {
  const unit = value.unit;
  return `${value.decimal} ${unit.kind === "currency" ? unit.code : unit.kind === "custom" ? unit.symbol : unit.unit}`.trim();
}
function displayRow(row: RawRow, clean: (s: string) => string): QuotaRow | undefined {
  const parts: string[] = [];
  const percent = row.percentRemaining;
  const percentRemaining = typeof percent === "number" && percent >= 0 && percent <= 100 ? percent : undefined;
  if (percentRemaining !== undefined) parts.push(`${Number(percentRemaining.toFixed(2))}% left`);
  if (row.used && row.limit) parts.push(`${amount(row.used)} / ${amount(row.limit)}`);
  else {
    if (row.used) parts.push(`${amount(row.used)} used`);
    if (row.limit) parts.push(`limit ${amount(row.limit)}`);
  }
  if (row.remaining) parts.push(`${amount(row.remaining)} left`);
  if (row.amount) parts.push(amount(row.amount));
  if (row.text) parts.push(row.text);
  if (typeof row.flag === "boolean") parts.push(row.flag ? "Yes" : "No");
  if (!parts.length) return;
  const time = Date.parse(row.resetsAt ?? "");
  return {
    label: clean(row.label),
    value: clean(parts.join(" · ")),
    ...(percentRemaining !== undefined ? { percentRemaining } : {}),
    summary: row.prominence === "primary",
    ...(Number.isFinite(time) ? { resetAt: time } : {}),
  };
}

function loginPlan(id: string, name: string): string | undefined {
  // formatCredentialDisplayNames puts the alias inside the brackets and the
  // provider's category after them. Never infer a plan from the alias itself.
  if (id !== "openai" && id !== "copilot" && id !== "xai") return;
  const plan = name.match(/^\[(OpenAI|Copilot|xAI)(?: .*)?\] \(([A-Za-z][A-Za-z0-9_+ -]{0,63})\)$/u);
  if (!plan || plan[1].toLowerCase() !== id) return;
  const value = plan[2].trim();
  // Missing subscription data also produces Copilot (personal) or xAI SuperGrok.
  if (id === "copilot" && value === "personal") return;
  if (id === "xai" && value !== "Heavy" && value !== "Lite") return;
  return value;
}

async function readAccount(
  id: string,
  label: string,
  target: Target,
  ctx: Context,
  signal: AbortSignal,
  processEnv: NodeJS.ProcessEnv,
): Promise<QuotaAccount[]> {
  const { login, definition } = target;
  const localEstimate = definition?.mode === "local-estimate" || id === "cursor";
  const env: Record<string, string | undefined> = Object.create(null);
  const secrets = new Set<string>();
  if (target.env) {
    const value = processEnv[target.env]?.trim();
    if (!value || envIdentity(value) !== target.envIdentity)
      return [{ label, rows: [], error: "Credential changed; refresh quota" }];
    env[target.env] = value;
    secrets.add(value);
    if (id === "anthropic-api" || id === "xiaomi")
      for (const pair of value.split(";")) secrets.add(pair.slice(pair.indexOf("=") + 1).trim());
    if (id === "anthropic-api") env.ANTHROPIC_CONSOLE_ORGANIZATION = processEnv.ANTHROPIC_CONSOLE_ORGANIZATION;
  }
  const clean = (text: string) => {
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[redacted]");
    return text
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ")
      .trim()
      .slice(0, 220);
  };
  let account = label;
  const cli = target.cli
    ? {
        file: target.cli,
        cwd: homedir(),
        env: {
          HOME: homedir(),
          USERPROFILE: homedir(),
          SystemRoot: processEnv.SystemRoot,
          PATH: [
            dirname(target.cli),
            dirname(process.execPath),
            ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"]),
          ].join(delimiter),
          NO_UPDATE_NOTIFIER: "1",
          DO_NOT_TRACK: "1",
          XDG_CONFIG_HOME: processEnv.XDG_CONFIG_HOME,
        },
      }
    : undefined;
  let resolved: ReturnType<Context["integration"]["connection"]["resolve"]> | undefined;
  const host: EngineHost = {
    env,
    signal,
    cli,
    copilot: target.billing ? { ...target.billing, token: env.TOKPULSE_QUOTA_COPILOT_TOKEN } : undefined,
    async readRows(ids, options) {
      if (
        !login ||
        !ids.includes(login.engineId ?? login.integrationId) ||
        (options.methods && !options.methods.includes(login.connection.method))
      )
        return [];
      signal.throwIfAborted();
      // OpenAI API-key accounts report a local status only. No need to resolve the key.
      const raw =
        id === "openai" && login.connection.method === "key"
          ? { type: "key" as const, metadata: {} }
          : await (resolved ??= ctx.integration.connection.resolve(login.connection));
      signal.throwIfAborted();
      if (!raw || raw.type !== login.connection.method) throw Error("Login unavailable");
      const value: Record<string, unknown> = { ...raw.metadata, ...raw, type: raw.type === "key" ? "api" : raw.type };
      for (const field of ["key", "access", "refresh", "accessToken", "refreshToken", "clientSecret"]) {
        const s = value[field];
        if (typeof s === "string" && s) {
          secrets.add(s);
          if (field === "refresh") secrets.add(s.split("|")[0]);
        }
      }
      account = clean(login.connection.label) || label;
      // The V2 `google` alias is shared. Only use the endpoint for the method OpenCode resolved.
      if (login.integrationId === "google" && (value.methodID === "antigravity") !== (id === "google-agy")) return [];
      return [
        {
          id: login.connection.id,
          label: account,
          integrationId: login.engineId ?? login.integrationId,
          active: login.active === true,
          value,
        },
      ];
    },
    async meter(sinceMs, untilMs, clock) {
      const { readQuotaMetering } = await import("./quota-metering.js");
      return readQuotaMetering(
        {
          sinceMs,
          untilMs,
          clock,
          providerIds: definition
            ? [definition.providerId]
            : ["cursor", "cursor-acp", "open-cursor", "@rama_nigg/open-cursor"],
          modelIds: definition?.modelIds,
        },
        signal,
      );
    },
    async fetch(url, init) {
      const dest = new URL(url);
      const ghe = target.billing?.enterpriseUrl
        ?.toLowerCase()
        .replace(/^https:\/\//, "")
        .replace(/\/$/, "");
      const approved = definition
        ? dest.href === definition.url
        : dest.protocol === "https:" &&
          (endpoints[id]?.includes(dest.host) ||
            (id === "copilot" && ghe?.endsWith(".ghe.com") && dest.host === `api.${ghe}`));
      if (!approved || dest.username || dest.password) throw Error("Unapproved quota endpoint");
      return fetch(dest, {
        ...init,
        redirect: "manual",
        signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
    },
  };
  try {
    signal.throwIfAborted();
    // OpenCode lists credential kind but not the method ID of a connection.
    // A shared Google registration can have both OAuth methods; resolve once,
    // then send only to the corresponding Google endpoint, never to both.
    if (id === "google" && login) {
      resolved = ctx.integration.connection.resolve(login.connection);
      const raw = await resolved;
      signal.throwIfAborted();
      if (raw?.type !== "oauth") throw Error("Google login unavailable");
      id = (raw.methodID ?? raw.metadata?.methodID) === "antigravity" ? "google-agy" : "google-gemini-cli";
      if (target.disabledGoogleMethod === id) return [];
    }
    const { createEngine } = await import("../vendor/quota/engine.js");
    const provider = createEngine(host).providers.find((p) => p.id === id)!;
    const config = {
      requestTimeoutMs: 5000,
      requestTimeoutMsConfigured: true,
      automaticDiscovery: true,
      currentProviderID: id === "anthropic" && cli ? "claude-code" : id,
      anthropicBinaryPath: cli?.file,
      quotaProviders: definition ? [definition] : [],
      cursorPlan: ctx.options?.quota?.cursorPlan,
      cursorBillingCycleStartDay: ctx.options?.quota?.cursorBillingCycleStartDay,
    };
    const result = await provider.fetch(
      { config, resolveRuntimeProviderIds: async () => new Set([id]) },
      definition ? { runtimeEligibleQuotaProviders: [definition] } : undefined,
    );
    signal.throwIfAborted();
    if (cli && !result.accounts.length && !result.empty)
      return [{ label, rows: [], error: "Check CLI installation and sign-in" }];
    return result.accounts.map((a) => {
      const rows = a.rows.flatMap((row) => displayRow(row, clean) ?? []);
      if (login?.connection.method === "oauth" && rows.length && !rows.some(row => row.label === "Plan")) {
        const plan = loginPlan(id, a.name);
        if (plan && clean(plan) === plan) rows.push({ label: "Plan", value: plan });
      }
      const facts = a.errors[0]?.facts;
      const error = a.errors.length
        ? (accountErrors[facts?.code ?? ""] ??
          (facts?.status
            ? `Quota request failed (HTTP ${facts.status})`
            : cli
              ? "Check CLI installation and sign-in"
              : target.billing
                ? "Check billing configuration and token permissions"
                : localEstimate
                  ? "Local usage data unavailable"
                  : "Quota unavailable"))
        : undefined;
      // The token-sharing OAuth adapter returns only a local status, not a reading.
      const panelOnly = id === "openai" && login?.connection.method === "oauth" && !error &&
        a.rows.length > 0 && a.rows.every(row => row.type === "status" && row.method === "local_estimation");
      return {
        label: clean(login ? login.connection.label || a.name : a.name) + (localEstimate ? " (local estimate)" : ""),
        ...(login?.active !== undefined ? { active: login.active } : {}),
        ...(panelOnly ? { panelOnly: true } : {}),
        rows,
        ...(error ? { error } : {}),
      };
    });
  } catch {
    signal.throwIfAborted();
    return [{ label: clean(account), rows: [], error: "Quota unavailable" }];
  }
}

export async function discoverQuotaSources(
  ctx: Pick<Plugin.Context, "integration" | "options">,
  processEnv: NodeJS.ProcessEnv = process.env,
): Promise<QuotaSource[]> {
  const options = ctx.options?.quota;
  if (options === false || options?.enabled === false) return [];
  const enabled = new Set(strings(options?.providers)),
    disabled = new Set(strings(options?.disabledProviders));
  const custom = new Set(strings(options?.custom));
  const { data } = await ctx.integration.list();
  const sources: QuotaSource[] = [];
  const active = new Map<string, Promise<string | undefined>>();
  // Only metadata (never a resolve) and only for matching connections. This also
  // puts an account switch in the refresh key when the set of IDs stays the same.
  async function logins(ids: string[], method: string, id: string): Promise<Login[]> {
    const selected: Login[] = [];
    for (const info of data) {
      if (!ids.includes(info.id)) continue;
      if (info.id === "google" && (id === "google-agy" || id === "google-gemini-cli")) continue;
      for (const connection of info.connections) {
        if (
          connection.type !== "credential" ||
          connection.method === "external" ||
          (method !== "both" && connection.method !== method)
        )
          continue;
        if (!active.has(info.id))
          active.set(
            info.id,
            ctx.integration.connection.active(info.id).then((c) => (c?.type === "credential" ? c.id : undefined)),
          );
        selected.push({ integrationId: info.id, connection, active: connection.id === (await active.get(info.id)) });
      }
    }
    return selected;
  }
  function add(id: string, label: string, targets: Target[], sourceId = id) {
    if (!targets.length) return;
    // A private process-keyed digest distinguishes env accounts without emitting a reusable token hash.
    // CLI identity isn't observable without probing: never reuse its prior account's reading.
    for (const t of targets) if (t.env) t.envIdentity = envIdentity(processEnv[t.env]!.trim());
    const metadata = targets.map(({ login, env, envIdentity, cli, definition, billing, disabledGoogleMethod }) => [
      login?.integrationId,
      login?.connection.id,
      login?.connection.method,
      login?.connection.label,
      login?.active,
      env,
      envIdentity,
      cli ? randomUUID() : null,
      definition,
      billing,
      disabledGoogleMethod,
    ]);
    const tasks = targets.map((target) => (signal: AbortSignal) => readAccount(id, label, target, ctx, signal, processEnv));
    sources.push({
      id: sourceId,
      label,
      ...(tasks.length > 1 && { tasks }),
      ...(targets.some((t) => t.disabledGoogleMethod) && { hideWhenEmpty: true }),
      key: createHash("sha256")
        .update(JSON.stringify([sourceId, metadata]))
        .digest("hex"),
      async load(signal) {
        const accounts: QuotaAccount[] = [];
        for (const task of tasks) {
          signal.throwIfAborted();
          accounts.push(...(await task(signal)));
        }
        return accounts;
      },
    });
  }
  for (const spec of catalog) {
    const { id, label } = spec;
    if (disabled.has(id) || id === "quota-providers") continue;
    if (
      id === "copilot" &&
      enabled.has(id) &&
      processEnv.TOKPULSE_QUOTA_COPILOT_TOKEN &&
      processEnv.TOKPULSE_QUOTA_COPILOT_BILLING
    ) {
      let input;
      try {
        input = JSON.parse(processEnv.TOKPULSE_QUOTA_COPILOT_BILLING);
      } catch {
        throw Error("Invalid TOKPULSE_QUOTA_COPILOT_BILLING JSON");
      }
      const billing: Record<string, string> = {};
      for (const field of ["tier", "billingModel", "username", "organization", "enterprise", "enterpriseUrl"])
        if (typeof input?.[field] === "string") billing[field] = input[field];
      add(id, label, [{ billing, env: "TOKPULSE_QUOTA_COPILOT_TOKEN" }]);
      continue;
    }
    if (id === "cursor") {
      if (enabled.has(id)) add(id, label, [{}]);
      continue;
    }
    if (id.startsWith("alibaba-")) {
      const cli = processEnv.TOKPULSE_QUOTA_BL_PATH;
      if (enabled.has(id) && cli && isAbsolute(cli)) add(id, label, [{ cli }]);
      continue;
    }
    if (id === "anthropic-api" || id === "xiaomi") {
      const env = id === "anthropic-api" ? "ANTHROPIC_CONSOLE_COOKIE" : "MIMO_USAGE_COOKIE";
      if (enabled.has(id) && processEnv[env]) add(id, label, [{ env }]);
      continue;
    }
    const env = (id === "openrouter" ? ["OPENROUTER_API_KEY"] : spec.env).find((n) => processEnv[n]);
    if (env) {
      add(id, label, [{ env }]);
      continue;
    }
    const ids = spec.ids;
    let matches = await logins(ids, id === "openai" ? "both" : oauth.has(id) ? "oauth" : "key", id);
    if (spec.authIds)
      for (const match of matches) if (!spec.authIds.includes(match.integrationId)) match.engineId = spec.authIds[0];
    if (id === "anthropic" || id === "opencode") for (const match of matches) match.engineId = id;
    if (id === "opencode-go") {
      if (matches.some((l) => l.integrationId === "opencode-go"))
        matches = matches.filter((l) => l.integrationId === "opencode-go");
      if (enabled.has(id)) matches.push(...(await logins(["opencode"], "oauth", id)));
    }
    const targets: Target[] = matches.map((login) => ({ login }));
    const cli = processEnv.TOKPULSE_QUOTA_CLAUDE_PATH;
    if (id === "anthropic" && enabled.has(id) && cli && isAbsolute(cli)) targets.push({ cli });
    add(id, label, targets);
  }
  const disabledGoogle = ["google-agy", "google-gemini-cli"].filter((id) => disabled.has(id));
  if (!disabled.has("google") && disabledGoogle.length < 2) {
    const shared = await logins(["google"], "oauth", "google");
    add(
      "google",
      "Google",
      shared.map((login) => ({ login, disabledGoogleMethod: disabledGoogle[0] })),
    );
  }
  if (custom.size && !disabled.has("quota-providers") && processEnv.TOKPULSE_QUOTA_CUSTOM) {
    const { createEngine } = await import("../vendor/quota/engine.js");
    let raw: unknown;
    try {
      raw = JSON.parse(processEnv.TOKPULSE_QUOTA_CUSTOM);
    } catch {
      throw Error("Invalid TOKPULSE_QUOTA_CUSTOM JSON");
    }
    const { value } = createEngine(null).validate(raw);
    if (!value) throw Error("Invalid TOKPULSE_QUOTA_CUSTOM definitions");
    for (const definition of value) {
      if (!custom.has(definition.id) || definition.enabled === false) continue;
      const env = definition.apiKeyEnv;
      const targets: Target[] =
        definition.mode === "local-estimate"
          ? [{ definition }]
          : env
            ? processEnv[env]
              ? [{ definition, env }]
              : []
            : (await logins([definition.providerId], "key", "quota-providers")).map((login) => ({ definition, login }));
      add("quota-providers", definition.label, targets, `custom.${definition.id}`);
    }
  }
  return sources;
}
