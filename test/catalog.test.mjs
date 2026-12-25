import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createManualProvider, fetchUpstreamModels, gatewayAddr, redactDeep, resolveApi, resolveTarget, syncProviders,
} from "../lib/providers.mjs";

const key = "mock-gateway-key-for-catalog-tests";
const pin = "p/北冥+1@example.invalid";
const number = `acct:${createHash("sha256").update(pin).digest("hex").slice(0, 16)}`;
const base = "http://127.0.0.1:32123/v1";
const model = { id: "p/m", native_endpoints: ["/v1/responses"], reasoning_levels: ["high"], service_tiers: ["fast"] };
const account = { provider: "p", pin, kind: "account", id: pin.slice(2), on: true, label: "private label", user: "secret@example.invalid", plan: "private plan", models: [model] };

function fixture(t) {
  const config = { port: 32123, key };
  const state = { providers: [], groups: [], hiddenProviders: [] };
  const store = { state, readSecrets: () => ({ gateway: config }), gatewayFetch: (...args) => fetch(...args) };
  const requests = [];
  const replies = { models: { data: [model] }, accounts: { data: [account] } };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(String(url));
    const body = String(url) === `${base}/models` ? replies.models : replies.accounts;
    return typeof body === "number" ? Response.json({ error: "gateway failure" }, { status: body }) : Response.json(body);
  });
  return { config, state, store, requests, replies, sync: () => syncProviders({ store, state }) };
}

test("gateway-only catalog merges full models, anonymizes keys and preserves group route names", async (t) => {
  const { store, state, requests, replies, sync } = fixture(t);
  state.providers.push({ source: "manual", id: "old" });
  replies.models.data.push({ id: "group/fast", owned_by: "p" });
  replies.accounts.data.push(
    { provider: "p", on: true, kind: "key", pin: "p/fingerprint", label: "sk-…1234", models: [{ id: "p/a/b", native_endpoints: ["/v1/messages"] }] },
    { ...account, pin: "p/off", id: "off", on: false, models: [{ id: "p/hidden" }] },
    { ...account, pin: "other/wrong" },
    { ...account, pin: "p/empty", id: "empty", models: undefined },
  );
  const result = await sync();
  assert.deepEqual(requests, [`${base}/models`, `${base}/magpie/accounts?models=full`]);
  assert.equal(result.added, 2);
  assert.equal(result.removed, 1);
  assert.doesNotMatch(JSON.stringify([result, state]), /@|private|sk-…|fingerprint|mock-gateway|北冥|hidden"/);
  const [provider, group] = state.providers;
  assert.equal(provider.kind, "gateway");
  assert.equal(provider.keys.length, 2);
  assert.equal(provider.keys[0].id, number);
  assert.deepEqual(provider.models.map((row) => row.id), ["m", "a/b"]);
  assert.deepEqual(provider.models[0].efforts, ["high"]);
  assert.equal(resolveApi(provider, "m"), "responses");
  assert.equal(resolveApi(provider, "a/b"), "messages");
  assert.equal(resolveTarget({ store, provider: group, model: "fast" }).model, "group/fast");
  const target = resolveTarget({ store, provider, model: "m", keyId: number });
  assert.equal(target.baseUrl, base);
  assert.equal(target.apiKey, key);
  assert.equal(target.keyId, number);
  assert.equal(target.accountPin, pin);
  assert.equal(target.extraHeaders["X-Magpie-Account"], encodeURIComponent(pin));
  assert.deepEqual(redactDeep([key, pin, encodeURIComponent(pin)], target.secrets), Array(3).fill("[redacted]"));
  assert.throws(() => resolveTarget({ store, provider, model: "a/b", keyId: number }));
  assert.equal((await sync()).changed, false);
});

test("account selection cannot survive restart, credential change, removal or denied listing", async (t) => {
  const { store, config, replies, sync } = fixture(t);
  const [provider] = (await sync()).providers;
  const selected = { store, provider, model: "m", keyId: number };
  assert.throws(() => resolveTarget({ ...selected, store: { ...store } }));
  config.key = "rotated-gateway-key-for-tests";
  assert.throws(() => resolveTarget(selected));
  replies.accounts = { data: [{ ...account, on: false }] };
  await sync();
  assert.throws(() => resolveTarget(selected));
  replies.accounts = 403;
  const [fresh] = (await sync()).providers;
  assert.deepEqual(fresh.keys, []);
  assert.throws(() => resolveTarget(selected));
  assert.equal(resolveTarget({ store, provider: fresh, model: "m" }).extraHeaders, undefined);
});

test("failed sync preserves the last catalog and invalidates pinned requests", async (t) => {
  const { store, state, replies, sync } = fixture(t);
  const [provider] = (await sync()).providers;
  const before = structuredClone(state);
  replies.accounts = 500;
  await assert.rejects(sync);
  assert.deepEqual(state, before);
  assert.throws(() => resolveTarget({ store, provider, model: "m", keyId: number }));
  replies.models = {};
  replies.accounts = { data: [] };
  await assert.rejects(sync);
  assert.deepEqual(state, before);
});

test("no manual, foreign or unconfigured endpoint is used", async (t) => {
  const { store, config, requests, sync } = fixture(t);
  const [provider] = (await sync()).providers;
  assert.throws(() => createManualProvider(store, {}));
  await assert.rejects(fetchUpstreamModels({ store, provider }));
  for (const patch of [{ source: "manual" }, { kind: "key" }, { endpoints: { responses: "https://example.invalid" } }]) {
    assert.throws(() => resolveTarget({ store, provider: { ...provider, ...patch }, model: "m" }));
  }
  assert.equal(gatewayAddr(null, store), "127.0.0.1:32123");
  config.key = "";
  assert.throws(() => resolveTarget({ store, provider, model: "m" }));
  await assert.rejects(sync);
  assert.equal(requests.length, 2);
});
