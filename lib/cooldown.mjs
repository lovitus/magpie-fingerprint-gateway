import { request } from 'node:http';
import { gatewayConfig, gatewayGet } from './gateway.mjs';
import { HttpError } from './providers.mjs';

// The management API refuses browser headers. Restrict method, destination and
// paths here. Never forward a response body, credential or login to the UI.
function admin(port, key, action = 'providers', body) {
  if (!['providers', 'login/off', 'keys/off'].includes(action)) throw new Error('Invalid action');
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, agent: false,
      path: `/v1/magpie/admin/${action}`, method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(8000) }, res => {
      res.on('error', reject);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume(); reject(new Error('Management request refused')); return;
      }
      if (body) { res.resume(); resolve(); return; }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) res.destroy(new Error('Response too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString()).providers); }
        catch { reject(new Error('Invalid management response')); }
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

export function qualifies(run, threshold) {
  const v = run.verdict;
  return run.status === 'done' && !run.error && !run.protocolIssue && run.target?.route === 'gateway' &&
    Boolean(run.target.keyId) && v?.verdict === 'mismatch' && !v.partial && Number.isFinite(v.probability) &&
    v.probability > threshold / 100 && v.probability <= 1 && run.rounds.length > 0 &&
    run.rounds.length === run.config.rounds && run.rounds.every(r => r.samples.length === 3 && !r.verdict?.partial && r.verdict?.verdict !== 'failed' &&
      r.samples.every(s => s?.state === 'done' || s?.state === 'capped'));
}

function select(providers, row) {
  const matches = providers.filter(p => p.id === row.provider);
  if (matches.length !== 1 || matches[0].off || matches[0].offUntil) return;
  const { account, keyList } = matches[0];
  const login = row.kind === 'account';
  if (login ? !account?.agent || !row.user : row.kind !== 'key' || !row.id || account) return;
  const list = login ? account.logins : keyList;
  const field = login ? 'user' : 'id';
  const relevant = list.filter(a => a[field] === row[field]);
  if (relevant.length !== 1) return;
  const active = a => (a.on === true || (login && a.active === true)) && !a.paused && !a.offUntil && !a.lapsed;
  return { target: relevant[0], safe: active(relevant[0]) && list.some(a => a[field] && a[field] !== row[field] && active(a)),
    path: login ? 'login/off' : 'keys/off',
    body: login ? { agent: account.agent, user: row.user } : { id: row.provider, ref: row.id } };
}

export function createCooldown(store, refresh = () => {}) {
  let auth, last = '', queue = Promise.resolve();
  const paused = new Map();
  async function apply(run, pin, session) {
    if (!session || session !== auth || !pin || !qualifies(run, session.threshold)) return;
    if (paused.get(pin) > Date.now()) return;
    const note = text => { last = `${new Date().toISOString()} · ${run.id} · ${text}`; };
    let issued = false;
    try {
      const { data } = await gatewayGet(store, '/v1/magpie/accounts?models=full');
      const [row, duplicate] = data.filter(a => a.provider === run.target.providerId && a.pin === pin);
      if (row?.on !== true || duplicate || pin !== `${row.provider}/${row.id}` || !row.models?.some(m => m.id === `${row.provider}/${run.target.model}`)) {
        note('跳过，账号已变更或不可用'); return;
      }
      const read = async () => select(await admin(session.port, session.key), row);
      const plan = await read();
      if (!plan?.safe) { note('跳过，账号已暂停、无法核对或没有其他启用的账号'); return; }
      if (session !== auth) return;
      const until = Date.now() + session.minutes * 60000;
      paused.set(pin, until);
      issued = true;
      await admin(session.port, session.key, plan.path, { ...plan.body, hours: session.minutes / 60 });
      const result = await read();
      const confirmed = Math.abs(Date.parse(result?.target.offUntil) - until) < 30000;
      note(confirmed ? `已冷却 ${session.minutes} 分钟` : '已提交，未确认到期时间，请在 Magpie 核实');
    } catch { note(issued ? '操作结果未知，请在 Magpie 核实，不自动重发' : '未执行，请检查本机管理权限及账号可见性'); }
    finally { if (issued && session === auth) refresh(); }
  }
  return {
    ready: () => Boolean(auth), lastAction: () => last,
    close() { auth = undefined; paused.clear(); },
    async prepare(config, adminKey) {
      const { port, key, cooldown } = config;
      const old = gatewayConfig(store);
      const secret = adminKey || (old.port === port && old.key === key ? auth?.key : undefined);
      let next;
      if (cooldown.enabled && secret) {
        if (typeof secret !== 'string' || !/^[!-~]{8,256}$/.test(secret) || secret === key) throw new HttpError(400, 'Use a separate local admin key');
        try { if (!Array.isArray(await admin(port, secret))) throw new Error(); }
        catch { throw new HttpError(422, 'Cannot verify local Magpie admin permission'); }
        next = { ...cooldown, port, key: secret };
      }
      return () => { auth = next; };
    },
    evaluate(run, pin) {
      const session = auth;
      queue = queue.then(() => apply(run, pin, session)).catch(() => { last = '冷却检查失败'; });
      return queue;
    },
  };
}
