const text = {
  type: "string"
};
const number = {
  type: "number"
};
const flag = {
  type: "boolean"
};
const row = {
  type: "object",
  additionalProperties: false,
  required: ["label", "value"],
  properties: {
    label: text,
    value: text,
    percentRemaining: {
      type: "number",
      minimum: 0,
      maximum: 100
    },
    resetAt: number,
    summary: flag
  }
};
const account = {
  type: "object",
  additionalProperties: false,
  required: ["label", "rows"],
  properties: {
    label: text,
    active: flag,
    panelOnly: flag,
    error: text,
    checkedAt: number,
    stale: flag,
    rows: {
      type: "array",
      items: row
    }
  }
};
const provider = {
  type: "object",
  additionalProperties: false,
  required: ["id", "label", "accounts"],
  properties: {
    id: text,
    label: text,
    checkedAt: number,
    stale: flag,
    error: text,
    loading: flag,
    accounts: {
      type: "array",
      items: account
    }
  }
};
export const quotaRpc = {
  id: "tokpulse-quota",
  events: {},
  methods: {
    read: {
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          refresh: flag
        }
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["providers"],
        properties: {
          providers: {
            type: "array",
            items: provider
          }
        }
      }
    }
  }
};
export const QUOTA_TTL = 120_000;
export const quotaIdentityEvents = ["credential.updated", "credential.switched", "integration.updated"];

/** Bound the caller's wait even when a host API doesn't support cancellation. */
export async function quotaDeadline(parent, ms, run) {
  parent.throwIfAborted();
  const timeout = new AbortController();
  const signal = AbortSignal.any([parent, timeout.signal]);
  let abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {
      once: true
    });
  });
  const timer = setTimeout(() => timeout.abort(), ms);
  try {
    return await Promise.race([interrupted, run(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
