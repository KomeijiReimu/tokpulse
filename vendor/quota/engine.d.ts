export type RawAmount = {
  decimal: string;
  unit: { kind: "currency"; code: string } | { kind: "count"; unit: string } | { kind: "custom"; symbol: string };
};
export interface RawRow {
  label: string;
  type: string;
  method: string;
  prominence: string;
  percentRemaining?: number;
  amount?: RawAmount;
  used?: RawAmount;
  limit?: RawAmount;
  remaining?: RawAmount;
  flag?: boolean;
  text?: string;
  resetsAt?: string;
}
export interface Definition {
  id: string;
  providerId: string;
  label: string;
  mode: "remote-api" | "local-estimate";
  url?: string;
  apiKeyEnv?: string;
  modelIds?: string[];
  enabled?: boolean;
  minIntervalMs?: number;
}
export interface EngineHost {
  env: Record<string, string | undefined>;
  signal: AbortSignal;
  copilot?: Record<string, unknown>;
  cli?: { file: string; cwd: string; env: Record<string, string | undefined> };
  readRows(
    ids: string[],
    options: { methods?: string[]; firstOnly?: boolean },
  ): Promise<
    Array<{
      id: string;
      integrationId: string;
      label: string;
      active: boolean;
      value: Record<string, unknown>;
    }>
  >;
  meter(sinceMs: number, untilMs: number, clock: "completed" | "created"): Promise<unknown[]>;
  fetch(url: string, init: RequestInit): Promise<Response>;
}
export function createEngine(host: EngineHost | null): {
  providers: Array<{
    id: string;
    fetch(
      ctx: { config: Record<string, unknown>; resolveRuntimeProviderIds(): Promise<Set<string>> },
      cache?: { runtimeEligibleQuotaProviders: Definition[] },
    ): Promise<{
      accounts: Array<{ name: string; rows: RawRow[]; errors: { facts?: { code?: string; status?: number } }[] }>;
      attempted: boolean;
      empty?: boolean;
    }>;
  }>;
  validate(raw: unknown): { value?: Definition[]; issues: unknown[] };
};
