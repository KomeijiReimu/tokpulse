import type { OpenCodeEvent } from "@opencode/client";
import assert from "node:assert/strict";
import test from "node:test";
import { createV2EventAdapter, isV2ForkRoot } from "../src/v2-server.js";

test("fork boundaries describe copied history, never a new request or a subagent", () => {
  const adapter = createV2EventAdapter();
  for (const [source, id, type, side] of [
    ["A", "B", "before", false], ["B", "C", "through", false], ["A", "side", "through", true],
  ] as const) {
    const data: Extract<OpenCodeEvent, { type: "session.forked" }>["data"] = {
      sessionID: id, parentID: source, boundary: { type, messageID: "msg_old" },
    };
    const events = adapter.events({ type: "session.forked", id: `evt_${id}`, data,
      created: 10, durable: { aggregateID: id, seq: 1, version: 2 }, metadata: { sideThread: side } });
    assert.deepEqual(events.map(event => event.type), ["session.updated"]);
    const { info, sessionID } = events[0].properties;
    assert.equal(sessionID, id);
    assert.equal(info.parentID, null);
    assert.equal(info.fork.sessionID, source);
    assert.ok(isV2ForkRoot(info));
  }
  const [child] = adapter.events({ type: "session.created", data: { sessionID: "worker", parentID: "B" } });
  assert.equal(child.properties.info.parentID, "B");
  assert.equal(adapter.retainedState().compactExecutions, 0);
});

test("only a distinct, explicit fork source proves an omitted parent is a root", () => {
  const session = { id: "B", fork: { sessionID: "A" } };
  assert.ok(isV2ForkRoot(session));
  for (const metadata of [undefined, { id: "B" }, { id: "B", fork: {} }, { id: "B", fork: { sessionID: "B" } },
    { ...session, parentID: "worker" }, { ...session, parentSessionID: "worker" }]) {
    assert.equal(isV2ForkRoot(metadata), false);
  }
});
