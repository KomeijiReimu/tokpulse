import { registerQuotaService } from "./quota-service.js";
import { isV2ControlEvent } from "./v2-server.js";
export function warn(message, error) {
  const detail = error instanceof Error ? error.message : undefined;
  console.warn(`[oc-tps] ${message}${detail ? `: ${detail}` : ""}`);
}

// Only used while storage is unavailable. Do not retain tool arguments, results,
// arbitrary session metadata or host objects in the retry queue.
function compact(event) {
  const {
    id,
    type,
    created,
    durable,
    location
  } = event;
  const data = event.data ?? {};
  const {
    sessionID,
    assistantMessageID,
    started,
    agent,
    title,
    parentID,
    parentSessionID,
    model,
    tokens,
    cost,
    finish,
    metadata
  } = data;
  return JSON.stringify({
    id,
    type,
    created,
    durable: {
      seq: durable?.seq
    },
    location: location && {
      directory: location.directory
    },
    data: {
      id: data.id,
      location: data.location && {
        directory: data.location.directory
      },
      sessionID,
      assistantMessageID,
      started,
      agent,
      title,
      parentID,
      parentSessionID,
      model: model && {
        providerID: model.providerID,
        id: model.id
      },
      tokens,
      cost,
      finish,
      metadata: {
        magic_context: metadata?.magic_context,
        role: metadata?.role
      },
      ...(type === "session.status" ? {
        status: data.status,
        state: data.state
      } : {})
    }
  });
}

// An OpenCode reload can leave a running step on the previous Location. The
// recorder belongs to the directory, not to either activation's abort signal.
const recordings = new Map();
function recording(location, options, open, client) {
  const clients = [client];
  const context = {
    location,
    options,
    get session() {
      return clients.at(-1).session;
    }
  };
  let writer;
  let retry;
  let backoff = 100;
  let closed = false;
  const waiting = [];
  let bytes = 0;
  const limit = 2 * 1024 * 1024;
  async function connect() {
    try {
      writer = await open(context);
    } catch (error) {
      if (closed) {
        if (waiting.length) warn(`Storage still unavailable at shutdown; ${waiting.length} unsaved events`, error);
        return;
      }
      // Brief ownership overlap is normal. Report a persistent outage once.
      if (backoff === 800) warn("Usage history unavailable; buffering recent activity and retrying", error);
      retry = setTimeout(() => {
        starting = connect();
      }, backoff);
      retry.unref();
      backoff = Math.min(10_000, backoff * 2);
      return;
    }
    // receive synchronously joins the recorder's delivery queue. Queue the
    // complete prefix before any newly arriving event can overtake it.
    for (const saved of waiting) void writer.receive(saved ? JSON.parse(saved) : undefined);
    waiting.length = bytes = 0;
  }
  let starting = connect();
  return {
    clients,
    ready: starting,
    async receive(event) {
      if (!writer) await starting;
      if (writer) return writer.receive(event);
      const saved = event ? compact(event) : "";
      const size = Buffer.byteLength(saved);
      if (waiting.length >= 1024 || bytes + size > limit) {
        // Discard the whole uncommitted prefix, not just a potential stop.
        warn("Usage history buffer full; earlier activity could not be saved");
        waiting.length = bytes = 0;
        if (size > limit) return;
      }
      waiting.push(saved);
      bytes += size;
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      await starting;
      // The previous owner may have released the lease during backoff.
      if (!writer && waiting.length) await connect();
      await writer?.close();
    }
  };
}
export async function attachRecorder(ctx, key, open) {
  const controller = new AbortController();
  const {
    signal
  } = controller;
  const client = {
    session: ctx.session
  };
  const existing = recordings.get(key);
  const shared = existing ?? recording(ctx.location, ctx.options, open, client);
  if (existing) shared.clients.push(client);else recordings.set(key, shared);
  const registration = registerQuotaService(ctx).catch(error => warn("Quota service unavailable", error));
  let quota;
  const gap = () => {
    client.connected = false;
    if (!shared.clients.some(other => other.connected)) return shared.receive();
  };
  const subscription = (async () => {
    let failures = 0;
    while (!signal.aborted) {
      let connected = false;
      try {
        for await (const event of ctx.event.subscribe({
          signal
        })) {
          if (signal.aborted) break;
          const type = event.type;
          if (type === "server.connected") {
            if (connected) await gap();
            connected = true;
          } else if (isV2ControlEvent(type)) {
            await shared.receive(event);
          } else if (type === "credential.updated" || type === "credential.switched" || type === "integration.updated") {
            quota?.invalidate();
          }
          client.connected = true;
        }
      } catch (error) {
        if (!signal.aborted) warn("V2 event subscription interrupted", error);
      }
      if (signal.aborted) break;
      quota?.invalidate();
      await gap();
      if (signal.aborted) break;
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(1000, 25 * 2 ** Math.min(failures++, 6)));
        signal.addEventListener("abort", finish, {
          once: true
        });
      });
    }
  })();
  // Preserve the normal setup contract: existing ledgers have been recovered
  // when setup returns. Never wait for another owner or for a retry timer.
  quota = await registration;
  await shared.ready;
  let disposed;
  const detach = async () => {
    controller.abort();
    await subscription;
    if (shared.clients.length > 1) {
      shared.clients.splice(shared.clients.indexOf(client), 1);
      // No stream covers the gap if the last live subscriber leaves while
      // all replacements are reconnecting. A first frame may still be pending.
      if (client.connected && shared.clients.every(other => other.connected === false)) await shared.receive();
      return;
    }
    recordings.delete(key);
    await shared.close();
  };
  return () => disposed ??= Promise.all([detach(), quota?.dispose().catch(error => warn("Quota cleanup failed", error))]).then(() => {});
}
