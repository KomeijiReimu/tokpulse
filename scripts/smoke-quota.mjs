// Run from a clean consumer with the packed plugin installed; never contact a provider.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const consumer = createRequire(resolve("package.json"));
const entry = pathToFileURL(consumer.resolve("@komeijireimu/tokpulse/server"));
const ctx = { options: {}, integration: { list: async () => ({ data: [] }), connection: {
  active: async () => undefined, resolve: async () => { throw new Error("Unexpected credential lookup"); },
} } };
let requests = 0;
globalThis.fetch = async (request) => {
  assert.equal(String(request instanceof Request ? request.url : request), "https://api.deepseek.com/user/balance");
  requests++;
  return Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "13.24" }] });
};
const { discoverQuotaSources } = await import(new URL("quota-providers.js", entry));
assert.deepEqual(await discoverQuotaSources(ctx), []);
process.env.DEEPSEEK_API_KEY = "tokpulse-fixture-not-a-credential";
const sources = await discoverQuotaSources(ctx);
assert.deepEqual(sources.map(p => p.id), ["deepseek"]);
assert.equal(requests, 0, "discovery does not fetch balances");
const accounts = await sources[0].load(AbortSignal.timeout(5000));
assert.equal(requests, 1);
assert.ok(accounts.some(a => a.rows.some(r => r.value.includes("13.24"))), "packed adapter returns the fixture balance");
assert.ok(!JSON.stringify(accounts).includes(process.env.DEEPSEEK_API_KEY));
console.log("Packed quota engine: empty discovery, one selected provider, one synthetic balance request.");
