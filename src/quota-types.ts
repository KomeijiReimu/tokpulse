/** Display data only. Credentials and provider responses stay on the server. */
export interface QuotaRow {
  label: string;
  value: string;
  /** Remaining capacity on a 0–100 scale; absent for amounts and status-only rows. */
  percentRemaining?: number;
  /** Epoch milliseconds. */
  resetAt?: number;
  summary?: boolean;
}

export interface QuotaAccount {
  label: string;
  active?: boolean;
  /** Keep an informational login status in the quota panel, not the sidebar. */
  panelOnly?: boolean;
  checkedAt?: number;
  stale?: boolean;
  rows: QuotaRow[];
  error?: string;
}

export interface QuotaProvider {
  id: string;
  label: string;
  accounts: QuotaAccount[];
  /** Epoch milliseconds of the last successful check. */
  checkedAt?: number;
  stale?: boolean;
  error?: string;
  loading?: boolean;
}

export interface QuotaSnapshot {
  providers: QuotaProvider[];
}

/** A discovered source. Building this descriptor must not fetch its quota. */
export interface QuotaSource {
  id: string;
  /** Opaque non-secret identity of the provider's selected connections, in task order. */
  key: string;
  label: string;
  /** Independent loads for the service's shared worker pool. load() remains the aggregate API. */
  tasks?: readonly QuotaSource["load"][];
  /** A shared login may turn out to use only disabled methods after resolution. */
  hideWhenEmpty?: boolean;
  load(signal: AbortSignal): Promise<QuotaAccount[]>;
}
