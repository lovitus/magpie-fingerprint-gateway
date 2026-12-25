import { HttpError } from './providers.mjs';
import { fetchSample } from './engine/sample-transport.mjs';

const defaults = { enabled: false, threshold: 80, minutes: 60 };
const allowed = new Set(['/v1/magpie/limit', '/v1/models', '/v1/magpie/accounts?models=full']);
export function gatewayConfig(store) {
  const saved = store?.readSecrets()?.gateway || {};
  return { port: saved.port ?? 3425, key: saved.key || '', cooldown: { ...defaults, ...saved.cooldown } };
}

export function prepareGateway(store, input) {
  const old = gatewayConfig(store);
  const port = input.port ?? old.port;
  const key = input.key || old.key;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Invalid gateway port');
  if (port !== old.port && !input.key) throw new HttpError(400, 'Re-enter the key when changing ports');
  if (typeof key !== 'string' || !/^[!-~]{8,256}$/.test(key)) throw new HttpError(400, 'Enter a dedicated Magpie gateway key (8–256 characters)');
  const { enabled, threshold, minutes } = input.cooldown ?? old.cooldown;
  if (typeof enabled !== 'boolean' || !Number.isFinite(threshold) || threshold < 0 || threshold > 100 ||
      !Number.isInteger(minutes) || minutes < 1 || minutes > 43200) throw new HttpError(400, 'Invalid cooldown settings');
  return { port, key, cooldown: { enabled, threshold, minutes } };
}

// Never use the host-wide MAGPIE_KEY. A loopback gateway may accept arbitrary
// agent tokens. Its limit endpoint distinguishes registered, named keys.
export async function gatewayGet(store, path) {
  const { key, port } = gatewayConfig(store);
  if (!key || !Number.isInteger(port) || !allowed.has(path)) throw new HttpError(422, 'Configure a gateway key first');
  let response;
  try {
    const base = `http://127.0.0.1:${port}`;
    response = await fetchSample(base + path, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      method: 'GET', signal: AbortSignal.timeout(6000),
    }, undefined, base, store.gatewayFetch);
  } catch { throw new HttpError(503, 'Magpie Gateway unavailable'); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(response.status === 403 ? 403 : response.status === 401 ? 422 : 503, `Magpie Gateway HTTP ${response.status}`);
  }
  try { return await response.json(); }
  catch { throw new HttpError(502, 'Invalid gateway response'); }
}

export async function verifyGateway(store) {
  const info = await gatewayGet(store, '/v1/magpie/limit');
  if (!info || typeof info.key !== 'string' || !info.key.trim()) throw new HttpError(422, 'Magpie did not recognize a named gateway key');
  return info;
}
