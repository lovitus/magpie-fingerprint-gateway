import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { checkSdkUpdate, loadSdk, openBank, readMagpieClientShapes, sampleOnce } from "../lib/engine/index.mjs";
import { proxyChoice, sampleProxy, fetchSample } from "../lib/engine/sample-transport.mjs";
import { callModel } from "../lib/caps/protocol.mjs";

const { sdk } = await loadSdk();
const baseUrl = "http://127.0.0.1:3425/v1";
const target = { baseUrl, model: "fake/m1", apiKey: "dummy-gateway-key", extraHeaders: { "X-Magpie-Account": "selected" } };
const profile = {
  id: "custom", headers: { Authorization: "bogus", "X-MAGPIE-ACCOUNT": "other", Host: "other", "Proxy-Authorization": "bogus" },
  removeHeaders: ["x-magpie-account"], query: { beta: "secret-query" },
};
const opts = { conv: [{ role: "user", text: "test" }] };
const challenge = { prompt: "test", expected_count: 80 };
const sample = (fetch, overrides) => sampleOnce({ sdk, target, challenge, client: profile, config: { stream: false }, deps: { fetch }, ...overrides });
const caps = (fetch, overrides) => callModel({ sdk, target, api: "responses", stream: false, profile, deps: { fetch }, ...overrides }, opts);

test("SDK and client shape compatibility calls ignore data paths and network", async () => {
  const path = { toString() { throw new Error("unexpected config access"); } };
  let fetched = false;
  const loaded = await loadSdk({ dataDir: path });
  assert.equal(loaded.source, "vendor");
  assert.equal(loaded.sdk, sdk);
  const update = await checkSdkUpdate({ dataDir: path, fetch() { fetched = true; } });
  assert.equal(update.updated, false);
  assert.equal(update.current, loaded.version);
  assert.equal(fetched, false);
  assert.deepEqual(readMagpieClientShapes(path), {});
  assert.deepEqual(proxyChoice({ proxyMode: "custom", proxyUrl: "http://example.invalid" }), { mode: "off" });
  assert.equal(await sampleProxy(new URL(baseUrl), {}, () => assert.fail()), null);
});

test("only the exact gateway origin reaches either transport, even with injected fetch", async () => {
  let calls = 0;
  const fetch = () => { calls++; return Response.json({}); };
  for (const url of ["http://example.invalid:3425/", "http://localhost:3425/", "http://127.1:3425/", "http://127.0.0.1:9999/", "http://key@127.0.0.1:3425/", "https://127.0.0.1:3425/", "file:///test"]) {
    const fake = { ...sdk, buildRequest: () => ({ url, body: {} }) };
    assert.equal((await sample(fetch, { sdk: fake })).state, "rejected");
    await assert.rejects(caps(fetch, { sdk: fake }), /网关/);
    await assert.rejects(fetchSample(url, {}, undefined, baseUrl, fetch), /网关/);
  }
  const bad = { ...target, baseUrl: "http://example.invalid:3425/v1" };
  assert.equal((await sample(fetch, { target: bad })).state, "rejected");
  await assert.rejects(caps(fetch, { target: bad }), /网关/);
  assert.equal(calls, 0);
});

test("sample and capabilities attach only the expected auth after SDK and preset processing", async () => {
  for (const [api, header, path] of [
    ["responses", "authorization", "/v1/responses"], ["chat_completions", "authorization", "/v1/chat/completions"],
    ["messages", "x-api-key", "/v1/messages"], ["gemini", "x-goog-api-key", "/v1beta/models/fake/m1:generateContent"],
  ]) {
    const seen = [];
    const spy = { ...sdk, buildRequest(...args) { seen.push(args); return sdk.buildRequest(...args); } };
    const requests = [];
    const fetch = (url, init) => { requests.push({ url, init }); return Response.json({}); };
    const result = await sample(fetch, { sdk: spy, config: { api, stream: false } });
    await caps(fetch, { api, sdk: spy });
    assert.equal(seen.length, 2);
    assert.doesNotMatch(JSON.stringify(seen), /dummy-gateway-key|selected/);
    assert.equal(requests.length, 2);
    for (const { url, init } of requests) {
      assert.equal(new URL(url).pathname, path);
      assert.equal(init.redirect, "error");
      assert.equal(init.proxy, undefined);
      const headers = new Headers(init.headers);
      assert.equal(headers.get(header), (header === "authorization" ? "Bearer " : "") + target.apiKey);
      assert.equal(headers.get("x-magpie-account"), "selected");
      assert.doesNotMatch(JSON.stringify(init), /bogus|fplab-no-key|other/);
    }
    assert.doesNotMatch(JSON.stringify(result), /secret-query|dummy-gateway-key|selected/);
  }
});

test("no key leaks from unauthenticated requests, redirects, replies, or errors", async () => {
  const noKey = { ...target, apiKey: "", extraHeaders: {} };
  await caps((_url, init) => {
    assert.doesNotMatch(JSON.stringify(init.headers), /authorization|magpie-account|fplab-no-key/i);
    return Response.json({});
  }, { target: noKey });
  const redirect = () => Response.redirect("https://example.invalid");
  assert.match((await sample(redirect)).error, /重定向/);
  await assert.rejects(caps(redirect), /重定向/);
  const error = () => Response.json({ error: { message: target.apiKey } }, { status: 403 });
  assert.doesNotMatch(JSON.stringify(await sample(error)), /dummy-gateway-key/);
  await assert.rejects(caps(error), (err) => err.status === 403 && !`${err.message} ${err.body}`.includes(target.apiKey));
  const reply = () => Response.json({ status: "completed", model: target.apiKey, output: [{ type: "message", content: [{ type: "output_text", text: target.apiKey }] }] });
  assert.doesNotMatch(JSON.stringify(await sample(reply)), /dummy-gateway-key/);
  assert.doesNotMatch(JSON.stringify(await caps(reply)), /dummy-gateway-key/);
});

test("reference updates fetch only official static assets and pass local cache to SDK", { skip: !zlib.zstdCompressSync }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "bank-test-"));
  t.after(() => rm(dataDir, { force: true, recursive: true }));
  const site = "https://lm.ikale.io/data/";
  const binary = Buffer.from("simulated detector");
  const sha256 = createHash("sha256").update(binary).digest("hex");
  const bundle = { schema: "lmfpd-data-v1", detector_schema: "shared-detector-v2", built_at: "2026-01-01T00:00:00Z", models: [], files: { "shared_detector.bin": { sha256, parts: ["part1"] } } };
  const urls = [];
  const bank = openBank({ dataDir, githubUrls: ["https://example.invalid/"], sdk: {
    DEFAULT_DATA_URLS: [site, "https://example.invalid/"],
    loadDetector({ source, cache }) {
      assert.deepEqual(source, []);
      assert.ok(cache.startsWith(dataDir));
      return { analyze: () => ({ decision: "mock" }) };
    },
  }, fetch(url, init) {
    urls.push(url);
    assert.equal(init.redirect, "error");
    return url.endsWith("bundle.json") ? Response.json(bundle) : new Response(zlib.zstdCompressSync(binary));
  } });
  const result = await bank.check();
  assert.equal(result.changed, true, result.error);
  assert.deepEqual(urls, [`${site}bundle.json`, `${site}bundle.json`, `${site}chunks/part1`]);
});
