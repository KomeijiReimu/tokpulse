/** Shared, clock-free source classification. No SDK calls or message text retained. */

export const SCOPE_VERSION = 1;
export const MAGIC_CONTEXT_AGENTS = new Set(["dreamer", "dreamer-docs", "dreamer-reviewer", "dreamer-retrospective", "dreamer-primer-investigator", "dreamer-memory-mapper", "dreamer-classifier", "smart-note-compiler", "historian", "historian-recomp", "historian-editor"]);
export const SCOPE_REASONS = ["hidden-metadata", "session-agent", "session-title", "message-agent", "message-mode", "magic-model", "compaction-summary", "compaction-agent", "normal-agent", "parent-link"];
function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function evidence(sourceScope, reason, parentSessionID) {
  return {
    version: 1,
    sourceScope,
    reasons: reason ? [reason] : [],
    ...(parentSessionID ? {
      parentSessionID
    } : {})
  };
}
export function coerceScopeEvidence(value) {
  const raw = object(value);
  if (raw.version !== 1 || !["user", "magic-session", "magic-message", "pending"].includes(raw.sourceScope)) return undefined;
  const reasons = [];
  if (Array.isArray(raw.reasons)) for (let i = 0; i < Math.min(raw.reasons.length, 64); i++) {
    const reason = raw.reasons[i];
    if (SCOPE_REASONS.includes(reason) && !reasons.includes(reason)) reasons.push(reason);
  }
  const result = {
    version: 1,
    sourceScope: raw.sourceScope,
    reasons
  };
  if (raw.parentSessionID === null || typeof raw.parentSessionID === "string" && raw.parentSessionID) result.parentSessionID = raw.parentSessionID;
  return result;
}
export function classifySessionMetadata(value) {
  const raw = object(value);
  const metadata = object(raw.metadata);
  const parent = raw.parentID ?? raw.parentSessionID;
  const parentID = typeof parent === "string" && parent ? parent : undefined;
  if (metadata.magic_context === "hidden-run" && (metadata.role === undefined || ["historian", "dreamer", "dreamer-curate"].includes(metadata.role))) return evidence("magic-session", "hidden-metadata", parentID);
  if (MAGIC_CONTEXT_AGENTS.has(raw.agent)) return evidence("magic-session", "session-agent", parentID);
  if (typeof raw.title === "string" && (raw.title.startsWith("magic-context-") || raw.title === "Magic Context historian" || raw.title === "Magic Context dreamer")) return evidence("magic-session", "session-title", parentID);
  if (typeof raw.agent === "string" && raw.agent) return evidence("user", "normal-agent", parentID);
  return evidence("pending", parentID ? "parent-link" : undefined, parentID);
}
export function classifyMessageMetadata(value) {
  const raw = object(value);
  if (raw.role !== undefined && raw.role !== "assistant") return evidence("pending");
  // An assistant identity proves only this message/work item is maintenance.
  // Whole-session authority requires a separately verified session entity.
  if (MAGIC_CONTEXT_AGENTS.has(raw.agent)) return evidence("magic-message", "message-agent");
  if (MAGIC_CONTEXT_AGENTS.has(raw.mode)) return evidence("magic-message", "message-mode");
  if (raw.providerID === "magic-context" || raw.modelID === "magic-context" || object(raw.model).providerID === "magic-context" || object(raw.model).modelID === "magic-context") return evidence("magic-message", "magic-model");
  if (raw.summary === true && raw.mode === "compaction") return evidence("magic-message", "compaction-summary");
  if (raw.agent === "compaction") return evidence("magic-message", "compaction-agent");
  if (typeof raw.agent === "string" && raw.agent || typeof raw.mode === "string" && raw.mode) return evidence("user", "normal-agent");
  return evidence("pending");
}
export function mergeScopeEvidence(previous, next) {
  const sourceScope = previous?.sourceScope === "magic-session" || next.sourceScope === "magic-session" ? "magic-session" : previous?.sourceScope === "magic-message" || next.sourceScope === "magic-message" ? "magic-message" : next.sourceScope === "pending" && previous ? previous.sourceScope : next.sourceScope;
  const parentSessionID = next.parentSessionID === undefined ? previous?.parentSessionID : next.parentSessionID;
  return {
    version: 1,
    sourceScope,
    reasons: [...new Set([...(previous?.reasons ?? []), ...next.reasons])].slice(0, SCOPE_REASONS.length),
    ...(parentSessionID !== undefined ? {
      parentSessionID
    } : {})
  };
}
/** Cycle-safe O(depth). Only whole-session exclusion is inherited. */
export function isSessionScopeExcluded(sessionID, scopes = {}, parents) {
  const seen = new Set();
  let current = sessionID;
  while (current && !seen.has(current)) {
    seen.add(current);
    const proof = Object.prototype.hasOwnProperty.call(scopes, current) ? scopes[current] : undefined;
    if (proof?.sourceScope === "magic-session") return true;
    const explicit = parents instanceof Map ? parents.get(current) : parents?.[current];
    const hasExplicit = parents instanceof Map ? parents.has(current) : !!parents && Object.prototype.hasOwnProperty.call(parents, current);
    current = hasExplicit ? explicit : proof?.parentSessionID;
  }
  return false;
}
export function isMeasurementScopeEligible(record, scopes = {}, parents) {
  if (record.scope?.sourceScope === "magic-message" || record.scope?.sourceScope === "magic-session") return false;
  if (isSessionScopeExcluded(record.sessionID, scopes, parents)) return false;
  if (parents instanceof Map ? parents.has(record.sessionID) : parents && Object.hasOwn(parents, record.sessionID)) return true;
  if (Object.hasOwn(scopes, record.sessionID) && scopes[record.sessionID].parentSessionID !== undefined) return true;
  return !record.parentSessionID || !isSessionScopeExcluded(record.parentSessionID, scopes, parents);
}

/** Recover session identity from compact stored proofs; message proofs stay local. */
export function collectSessionScopeEvidence(records, scopes = {}) {
  let collected;
  for (const record of records) {
    if (record.scope?.sourceScope !== "magic-session") continue;
    const target = collected ?? Object.assign(Object.create(null), scopes);
    target[record.sessionID] = mergeScopeEvidence(target[record.sessionID], record.scope);
    collected = target;
  }
  return collected ?? scopes;
}

/** Positive identity persists indefinitely; only negative/unknown metadata is LRU bounded. */
export class ScopeRegistry {
  positive = Object.create(null);
  transient = new Map();
  parents = new Map();
  revision = 0;
  constructor(scopes = {}, transientLimit = 2048) {
    this.transientLimit = transientLimit;
    for (const [id, raw] of Object.entries(scopes)) {
      const proof = coerceScopeEvidence(raw);
      if (proof) this.observe(id, proof);
    }
  }
  observeSessionMetadata(sessionID, metadata) {
    const raw = object(metadata);
    const proof = classifySessionMetadata(raw);
    if (!proof.parentSessionID && this.parents.has(sessionID) && (raw.parentID === null || raw.parentSessionID === null)) {
      proof.parentSessionID = null;
    }
    return this.observe(sessionID, proof);
  }
  observeMessageMetadata(sessionID, metadata) {
    const proof = classifyMessageMetadata(metadata);
    // Assistant identity is local work proof. Only a verified session entity
    // (including an ancestor) may exclude the entire enclosing session.
    if (proof.sourceScope === "magic-message" || proof.sourceScope === "magic-session") {
      return {
        ...proof,
        sourceScope: "magic-message"
      };
    }
    return this.observe(sessionID, proof);
  }
  getScope(sessionID) {
    return this.isExcluded(sessionID) ? "magic-session" : this.direct(sessionID)?.sourceScope ?? "pending";
  }
  isExcluded(sessionID) {
    return isSessionScopeExcluded(sessionID, this.positive, this.parents);
  }
  getEvidence(sessionID) {
    const proof = this.direct(sessionID);
    return proof ? coerceScopeEvidence(proof) : undefined;
  }
  /** Compact positive identities plus parent edges needed to recover ancestry. */
  getPersistentEvidence(sessionID) {
    const proof = this.positive[sessionID];
    const parent = this.parents.get(sessionID);
    return parent !== undefined ? {
      ...(proof ? coerceScopeEvidence(proof) : evidence("pending", "parent-link")),
      parentSessionID: parent
    } : proof ? coerceScopeEvidence(proof) : undefined;
  }
  serialize() {
    const result = Object.create(null);
    for (const [id, proof] of Object.entries(this.positive)) result[id] = coerceScopeEvidence(proof);
    for (const [id, parent] of this.parents) {
      result[id] = {
        ...(result[id] ?? evidence("pending", "parent-link")),
        parentSessionID: parent
      };
    }
    return result;
  }
  direct(id) {
    return this.positive[id] ?? this.transient.get(id);
  }
  observe(id, proof) {
    if (!id) throw new TypeError("sessionID must be non-empty");
    const previous = this.direct(id);
    const merged = mergeScopeEvidence(previous, proof);
    if (proof.parentSessionID !== undefined) this.parents.set(id, proof.parentSessionID);
    if (merged.sourceScope === "magic-session") {
      this.positive[id] = merged;
      this.transient.delete(id);
    } else {
      this.transient.delete(id);
      this.transient.set(id, merged);
      while (this.transient.size > Math.max(0, this.transientLimit)) this.transient.delete(this.transient.keys().next().value);
    }
    if (JSON.stringify(previous) !== JSON.stringify(merged)) this.revision++;
    return coerceScopeEvidence(merged);
  }
}
export function createScopeRegistry(scopes = {}, transientLimit = 2048) {
  return new ScopeRegistry(scopes, transientLimit);
}
