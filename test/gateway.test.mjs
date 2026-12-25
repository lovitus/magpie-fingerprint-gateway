import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startService } from '../lib/server.mjs';
import { createCooldown, qualifies } from '../lib/cooldown.mjs';
import * as engine from '../lib/engine/index.mjs';

const key = 'detection-test-only', adminKey = 'temporary-management-test';
const cooldown = { enabled: true, threshold: 80, minutes: 60 };
const model = { id: 'fake/m', native_endpoints: ['/v1/chat/completions'] };
const run = { id: 'r1', status: 'done', config: { rounds: 1 }, target: { route: 'gateway', providerId: 'fake', model: 'm', keyId: 'acct:abc' },
  verdict: { verdict: 'mismatch', probability: .801 }, rounds: [{ samples: [{ state: 'done' }, { state: 'done' }, { state: 'done' }] }] };

async function fixture(t, kind = 'account') {
  const user = 'private@example.invalid';
  const row = { kind, provider: 'fake', user, id: 'selected', pin: 'fake/selected', models: [model], on: true };
  const chosen = { user, id: 'selected', on: true }, other = { user: 'other', id: 'other', on: true };
  const provider = { id: 'fake', off: false, ...(kind === 'account' ? { account: { agent: 'codex', logins: [chosen, other] } } : { keyList: [chosen, other] }) };
  const state = { posts: [], samples: [], chosen, other, row, down: false, bad: [] };
  const server = createServer(async (req, res) => {
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const admin = req.url.startsWith('/v1/magpie/admin/');
    if (req.headers.authorization !== `Bearer ${admin ? adminKey : key}`) return send({}, 401);
    if (state.down) return send({}, 503);
    if (admin && (req.headers.origin || req.headers['sec-fetch-mode'])) return send({}, 403);
    if (req.url === '/v1/magpie/limit') return send({ key: 'detector' });
    if (req.url === '/v1/models') return send({ data: [model] });
    if (req.url === '/v1/magpie/accounts?models=full') return send({ data: [row] });
    if (req.url === '/v1/magpie/admin/providers') return send({ providers: [provider] });
    if (req.method === 'POST') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (admin) {
        state.posts.push({ path: req.url, body });
        chosen.offUntil = new Date(Date.now() + body.hours * 3600000).toISOString();
        return send({});
      }
      if (req.url === '/v1/chat/completions') {
        state.samples.push([req.headers['x-magpie-account'], body.model]);
        return send({ choices: [{ message: { content: '1 2 3' }, finish_reason: 'stop' }] });
      }
    }
    state.bad.push(req.url); send({}, 404);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const config = { port: server.address().port, key, cooldown };
  const store = { readSecrets: () => ({ gateway: config }) };
  return { state, store, config };
}

test('strict threshold, complete fresh pinned verdict only', () => {
  assert.ok(qualifies(run, 80));
  for (const change of [{ probability: .8 }, { probability: null }, { probability: NaN }, { partial: true }, { verdict: 'family' }, { verdict: 'match' }]) {
    assert.equal(qualifies({ ...run, verdict: { ...run.verdict, ...change } }, 80), false);
  }
  for (const change of [{ target: { route: 'gateway' } }, { status: 'cancelled' }, { error: 'failed' }, { rounds: [] }]) assert.ok(!qualifies({ ...run, ...change }, 80));
});

for (const kind of ['account', 'key']) test(`pause only the selected ${kind}, never replace a pause or disable the last one`, async t => {
  const { state, store, config } = await fixture(t, kind);
  const c = createCooldown(store);
  const evaluate = () => c.evaluate(run, state.row.pin);
  await evaluate(); assert.equal(state.posts.length, 0);
  await assert.rejects(c.prepare(config, key));
  await assert.rejects(c.prepare(config, 'unregistered'));
  (await c.prepare(config, adminKey))();
  state.other.on = false; await evaluate();
  state.other.on = true; state.chosen.offUntil = 'future'; await evaluate();
  delete state.chosen.offUntil; state.row.on = false; await evaluate();
  assert.equal(state.posts.length, 0);
  state.row.on = true; await Promise.all([evaluate(), evaluate()]);
  assert.deepEqual(state.posts, [kind === 'account' ? { path: '/v1/magpie/admin/login/off', body: { agent: 'codex', user: state.row.user, hours: 1 } } :
    { path: '/v1/magpie/admin/keys/off', body: { id: 'fake', ref: 'selected', hours: 1 } }]);
  assert.match(c.lastAction(), /已冷却 60/); c.close(); assert.equal(c.ready(), false);
});

async function eventually(fn) {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await delay(30); }
  assert.fail('Timed out waiting for local service');
}

test('runner forwards a new scored mismatch to Magpie, never on history re-scoring', async t => {
  const { config, state } = await fixture(t);
  const service = await startService({ configDir: mkdtempSync(join(tmpdir(), 'fp-policy-')), port: 0, startDelayMs: 300000,
    engine: { ...engine, sampleWithRetry: async () => ({ state: 'done', text: '1 2 3' }),
      openBank: () => ({ info: () => ({ models: [], loaded: true }), analyze: () => ({ decision: 'scored' }) }),
      judge: () => ({ verdict: 'mismatch', probability: .81 }) } });
  t.after(() => service.close());
  const response = await fetch(service.url + 'api/gateway', { method: 'PUT', headers: { 'x-fplab-key': service.key, 'content-type': 'application/json' }, body: JSON.stringify({ ...config, adminKey }) });
  assert.equal(response.status, 200);
  const [p] = service.store.state.providers;
  const { runs } = await service.runner.createRuns({ targets: [{ providerId: p.id, keyId: p.keys[0].id, model: 'm' }], config: { rounds: 1, autoVerify: true } });
  await eventually(() => state.posts.length === 1);
  assert.equal(state.posts[0].body.hours, 1);
  assert.ok(!JSON.stringify(runs).includes(state.row.pin));
  await service.runner.verify(runs[0].id);
  assert.equal(state.posts.length, 1);
});

test('fresh install, gateway auth, actual pinned sampling, disconnect, reconnect and restart', async t => {
  const { config, state } = await fixture(t);
  const configDir = mkdtempSync(join(tmpdir(), 'fingerprint-test-'));
  const start = () => startService({ port: 0, configDir, startDelayMs: 300000 });
  let service = await start();
  t.after(() => service.close());
  async function call(path, body, method = body ? 'POST' : 'GET', expected = 200) {
    const response = await fetch(service.url + 'api/' + path, { method, headers: { 'x-fplab-key': service.key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.text();
    assert.equal(response.status, expected, data.slice(0, 160));
    assert.equal(response.headers.get('x-fplab-instance'), service.instance);
    for (const secret of [key, adminKey, state.row.pin, state.row.user]) assert.ok(!data.includes(secret));
    return JSON.parse(data);
  }
  assert.equal((await call('gateway')).configured, false);
  await call('runs', {}, 'POST', 503);
  await call('gateway', { ...config, key: 'not-a-valid-key' }, 'PUT', 422);
  const saved = await call('gateway', { ...config, adminKey }, 'PUT');
  assert.ok(saved.adminReady && saved.reachable);
  const secretFile = join(service.dataDir, 'secrets.json');
  assert.ok(!readFileSync(secretFile, 'utf8').includes(adminKey));
  assert.equal(statSync(secretFile).mode & 0o777, 0o600);
  const [provider] = (await call('bootstrap')).providers;
  const job = await call('runs', { targets: [{ providerId: provider.id, model: 'm', keyId: provider.keys[0].id }], config: { rounds: 1, stream: false, autoVerify: false } });
  await eventually(async () => (await call('runs/' + job.runs[0].id)).status === 'done');
  assert.deepEqual(state.samples, Array(3).fill([encodeURIComponent(state.row.pin), 'fake/m']));
  assert.deepEqual(state.bad, []);
  state.down = true;
  await call('providers/sync', {}, 'POST', 503);
  assert.equal((await call('bootstrap')).providers.length, 1);
  assert.equal((await call('gateway')).reachable, false);
  state.down = false;
  await eventually(async () => (await call('gateway')).reachable);
  assert.equal(state.samples.length, 3);
  const old = service.key;
  await service.close(); service = await start();
  assert.notEqual(service.key, old);
  const after = await call('gateway');
  assert.ok(after.configured && !after.adminReady && after.cooldown.enabled);
  assert.equal((await fetch(service.url + 'api/gateway', { headers: { 'x-fplab-key': old } })).status, 401);
});
