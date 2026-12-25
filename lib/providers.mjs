// 目录只读本机网关。账号 pin 不进 state、事件或历史，重启后需重新同步才可固定账号。
import { createHash } from "node:crypto";
import { gatewayConfig, gatewayGet } from "./gateway.mjs";
import { APIS } from "./presets.mjs";

export const DEFAULT_GATEWAY = "127.0.0.1:3425";
export const GROUP_PREFIX = "group/";
// auto 时的先后：Messages → Responses → Chat → Gemini。
export const API_ORDER = ["messages", "responses", "chat_completions", "gemini"];

const NATIVE = { "/v1/chat/completions": "chat_completions", "/v1/responses": "responses", "/v1/messages": "messages", "/v1beta/models": "gemini" };
const SENSITIVE_HEADER = /auth|key|token|secret|cookie|credential|passw|session/i;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => new HttpError(status, message);

// 'sk-…a1b2'：前 3 后 4；不足 12 个字符的只露最后 2 个。
export function maskKey(key) {
  const text = String(key ?? "");
  if (!text) return "";
  if (text.length < 12) return `…${text.slice(-2)}`;
  return `${text.slice(0, 3)}…${text.slice(-4)}`;
}

// 密钥的稳定编号：值的 SHA-256 前 10 位。重新同步后编号不变，也不用存密钥。
export function keyId(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : []);
// 请求头里可能夹着凭据（自定义鉴权头）：这类值只给界面看掩码。
export function maskHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string" || !name) continue;
    out[name] = SENSITIVE_HEADER.test(name) ? maskKey(value) : value;
  }
  return out;
}

const endpointApis = (provider) => APIS.filter((api) => provider.endpoints?.[api]);

function missingProtocol(provider, api) {
  return Object.assign(fail(400, `provider ${provider.name || provider.id} has no ${api} endpoint`), {
    protocolIssue: { stage: "configuration", api, available: endpointApis(provider) },
  });
}

export const ACCOUNT_PREFIX = "acct:";
export const ACCOUNT_HEADER = "X-Magpie-Account";

const snapshots = new WeakMap();
const digest = (value) => createHash("sha256").update(value).digest("hex");
const address = (port) => `127.0.0.1:${port}`;

export function gatewayAddr(_configDir, store) {
  const port = store && gatewayConfig(store)?.port;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? address(port) : DEFAULT_GATEWAY;
}
export const gatewayBase = (configDir, store) => `http://${gatewayAddr(configDir, store)}/v1`;

function configured(store) {
  const config = store && gatewayConfig(store);
  if (!Number.isInteger(config?.port) || config.port < 1 || config.port > 65535 || !config.key?.trim()) {
    throw fail(400, "configure the local magpie gateway first");
  }
  return config;
}

async function listing(store, path) {
  configured(store);
  const body = await gatewayGet(store, path);
  if (!Array.isArray(body?.data)) throw fail(502, "invalid magpie catalog response");
  return body.data;
}

// 只取模型元数据，忽略网关返回的账号、标签、凭据提示和地址等字段。
const publicText = (text) => typeof text === "string" && text.trim() && !/[@\x00-\x1f]/.test(text);
function modelRow(item, owner) {
  const row = typeof item === "string" ? { id: item } : item;
  if (!publicText(row?.id)) return null;
  const id = row.id.startsWith(`${owner}/`) ? row.id.slice(owner.length + 1) : row.id;
  if (!id) return null;
  const apis = strings(row.native_endpoints).filter((path) => Object.hasOwn(NATIVE, path)).map((path) => NATIVE[path]);
  return {
    id, apis: [...new Set(apis)], efforts: strings(row.reasoning_levels).filter(publicText), tiers: strings(row.service_tiers).filter(publicText),
    ...(publicText(row.display_name) ? { name: row.display_name } : {}),
  };
}

export async function fetchGatewayModels(store) {
  const models = new Map();
  const groupIds = new Set();
  for (const row of await listing(store, "/v1/models")) {
    if (!publicText(row?.id)) continue;
    // group/ 的 owned_by 可能是首个成员。按原始路由名检测，不能从中推断成员。
    const owner = row.id.includes("/") ? row.id.split("/", 1)[0] : row.owned_by;
    if (!publicText(owner) || owner.includes("/")) continue;
    const model = modelRow(row, owner);
    if (!model) continue;
    if (row.id.startsWith(GROUP_PREFIX)) groupIds.add(model.id);
    if (!models.has(owner)) models.set(owner, []);
    models.get(owner).push(model);
  }
  return { models, groupIds };
}

export async function fetchGatewayAccounts(store) {
  let rows;
  try {
    rows = await listing(store, "/v1/magpie/accounts?models=full");
  } catch (error) {
    if (error.status === 403) return new Map();
    throw error;
  }
  const accounts = new Map();
  for (const row of rows) {
    if (row?.on !== true) continue;
    const { provider, pin } = row;
    if (!publicText(provider) || provider.includes("/") || provider === "group") continue;
    if (typeof pin !== "string" || !pin.startsWith(`${provider}/`) || !pin.slice(provider.length + 1).trim()) continue;
    if (row.id != null && pin !== `${provider}/${row.id}`) continue;
    const id = ACCOUNT_PREFIX + digest(pin).slice(0, 16);
    const models = Array.isArray(row.models) ? row.models.map((item) => modelRow(item, provider)).filter(Boolean) : [];
    if (!models.length) continue;
    if (!accounts.has(provider)) accounts.set(provider, new Map());
    accounts.get(provider).set(id, { pin, models });
  }
  return accounts;
}

function buildProviders(models, accounts, base, now) {
  const providers = [];
  for (const id of new Set([...models.keys(), ...accounts.keys()])) {
    const byId = new Map((models.get(id) || []).map((model) => [model.id, model]));
    const keys = [];
    for (const [number, account] of accounts.get(id) || []) {
      for (const model of account.models || []) {
        const existing = byId.get(model.id);
        if (!existing || (!existing.apis.length && model.apis.length)) byId.set(model.id, model);
      }
      const name = number.slice(ACCOUNT_PREFIX.length);
      keys.push({ id: number, name, hint: name, account: true, off: false });
    }
    if (!byId.size) continue;
    const catalog = [...byId.values()];
    const endpoints = Object.fromEntries(Object.values(NATIVE).map((api) => [api, base]));
    const defaultApi = catalog.find((model) => model.apis.length)?.apis[0] || "chat_completions";
    providers.push({ id, name: id, source: "magpie", magpieId: id, kind: "gateway", endpoints, defaultApi, keys, models: catalog, off: false, syncedAt: now });
  }
  return providers;
}

const comparable = (provider) => JSON.stringify({ ...provider, syncedAt: undefined });

// 两次读取均成功才替换目录。失败保留旧列表供显示，禁止继续使用未核实的 pin。
export async function syncProviders({ store, state = store.state, now = Date.now() }) {
  const pending = {};
  snapshots.set(store, pending);
  const { port, key } = configured(store);
  const addr = address(port);
  const { models } = await fetchGatewayModels(store);
  const accounts = await fetchGatewayAccounts(store);
  const current = configured(store);
  if (snapshots.get(store) !== pending || current.port !== port || current.key !== key) throw fail(409, "gateway changed, sync again");
  const fresh = buildProviders(models, accounts, `http://${addr}/v1`, now);
  const before = new Map(state.providers.map((provider) => [provider.id, provider]));
  let added = 0;
  let updated = 0;
  for (const provider of fresh) {
    const old = before.get(provider.id);
    if (!old) added++;
    else if (comparable(old) !== comparable(provider)) updated++;
    before.delete(provider.id);
  }
  const removed = before.size;
  state.providers = fresh;
  state.hiddenProviders = [];
  state.groups = [];
  snapshots.set(store, { port, fingerprint: digest(key), accounts });
  return { providers: fresh, groups: [], hiddenProviders: [], added, updated, removed, changed: added + updated + removed > 0, gateway: addr, reachable: true };
}

// ---- 显示顺序 ----
// 发给界面的列表再按 providerOrder 排一遍：点名的在前，没点名的（后来新增的）跟在后面、保持上面的相对顺序；
// providerOrder 里已经不存在的 id 排序时直接忽略。
export function orderProviders(providers, providerOrder) {
  if (!Array.isArray(providerOrder)) return providers;
  const rank = new Map(providerOrder.map((id, index) => [id, index]));
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => (rank.get(a.provider.id) ?? Infinity) - (rank.get(b.provider.id) ?? Infinity) || a.index - b.index)
    .map((entry) => entry.provider);
}

// PUT /api/providers/order 的请求体 → 要存的值。null = 跟随 magpie；数组里不认识的 id 丢掉（顺带清掉已经不存在的）。
// 在 magpie 里停用（因而没列出）的供应商的 id 也留着：它重新启用时还在原来的位置。
export function cleanProviderOrder(body, providers, hiddenProviders = []) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("order" in body)) throw fail(400, "order is required: an array of provider ids, or null to follow magpie");
  const { order } = body;
  if (order === null) return null;
  if (!Array.isArray(order)) throw fail(400, "order must be an array of provider ids, or null");
  if (order.length > 1000) throw fail(400, "order has too many entries (max 1000)");
  const seen = new Set();
  for (const id of order) {
    if (typeof id !== "string" || !id) throw fail(400, "order must contain only non-empty strings");
    if (id.length > 200) throw fail(400, "an id in order is too long (max 200 characters)");
    if (seen.has(id)) throw fail(400, `order names ${id.slice(0, 60)} more than once`);
    seen.add(id);
  }
  const known = new Set([...providers, ...(hiddenProviders || [])].map((provider) => provider.id));
  return order.filter((id) => known.has(id));
}

// ---- 路由分组的检测：逐个成员 ----
// 检测一个分组 = 直接检测它的每个成员，一个成员一次检测，用成员指定的那把密钥。跑不了的成员不算错误，记下原因跳过。
export const PROVIDER_OFF_NOTE = "供应商已在 magpie 中停用";
export const SKIP_TEXT = {
  "off-in-group": "分组内已停用",
  "provider-off": PROVIDER_OFF_NOTE,
  "provider-unknown": "供应商不存在",
  "key-unknown": "指定的密钥已不存在",
  "no-model": "供应商没有这个模型",
  "model-delisted": "模型已下线（不在供应商的模型表里）",
  "group-unknown": "分组不存在",
};
export const describeSkipped = (skipped) => skipped
  .map((item) => `${item.ref ?? (item.providerId ? `${item.providerId}/${item.model ?? "*"}` : `group/${item.groupId}`)}（${SKIP_TEXT[item.reason] || item.reason}）`)
  .join("；");

export const isHiddenProvider = (state, id) => (state.hiddenProviders || []).some((entry) => entry.id === id);

// members：只测这些成员（按 ref）；不给 = 全部。分组内停用的成员默认跳过，includeOff 时照测。
// → { targets: [{ providerId, model, keyId?, group: { id, name, ref } }], skipped: [{ groupId, ref, reason }] }，顺序同分组里的成员。
export function expandGroup(state, group, { members, includeOff = false } = {}) {
  const wanted = Array.isArray(members) ? new Set(members) : null;
  const targets = [];
  const skipped = [];
  for (const member of group.members || []) {
    if (wanted && !wanted.has(member.ref)) continue;
    const skip = (reason) => skipped.push({ groupId: group.id, ref: member.ref, reason });
    if (member.off && !includeOff) {
      skip("off-in-group");
      continue;
    }
    const provider = state.providers.find((item) => item.id === member.providerId);
    if (!provider) {
      skip(isHiddenProvider(state, member.providerId) ? "provider-off" : "provider-unknown");
      continue;
    }
    if (!member.model || (provider.models?.length && !provider.models.some((item) => item.id === member.model))) {
      skip("no-model");
      continue;
    }
    const keyId = member.keyId;
    if (keyId && !provider.keys?.some((key) => key.id === keyId && key.account && !key.off)) {
      skip("key-unknown");
      continue;
    }
    targets.push({ providerId: provider.id, model: member.model, ...(keyId ? { keyId } : {}), group: { id: group.id, name: group.name, ref: member.ref } });
  }
  return { targets, skipped };
}

// 保留旧导出供调用方加载，禁用手工写入和直连。
export const buildGroups = () => [];
export function createManualProvider() {
  throw fail(403, "only the local magpie gateway is supported");
}
export const patchManualProvider = createManualProvider;
export const deleteManualProvider = createManualProvider;
export const mergeModelIds = createManualProvider;
export async function fetchUpstreamModels() { throw fail(403, "sync models from the local magpie gateway"); }

// ---- 发请求时的解析 ----

// api: 'auto' → 模型只支持一种就用它；否则客户端预设对应的协议（prefer，供应商和模型都支持的话）；
// 否则供应商的默认协议（模型支持的话）；否则 Messages → Responses → Chat → Gemini 里第一个可用的。
// avoid：自动回退时排除已被上游拒绝的协议。
export function resolveApi(provider, modelId, wanted = "auto", { prefer, avoid = [] } = {}) {
  const mine = endpointApis(provider);
  if (wanted && wanted !== "auto") {
    if (!APIS.includes(wanted)) throw fail(400, `unknown api: ${wanted}`);
    if (!mine.includes(wanted)) throw missingProtocol(provider, wanted);
    return wanted;
  }
  if (!mine.length) throw fail(400, `provider ${provider.name || provider.id} has no usable endpoint`);
  const model = provider.models?.find((item) => item.id === modelId);
  let supported = model?.apis?.length ? model.apis.filter((api) => mine.includes(api)) : mine;
  if (!supported.length) supported = mine;
  if (avoid.length) {
    supported = supported.filter((api) => !avoid.includes(api));
    if (!supported.length) return null;
  }
  if (supported.length === 1) return supported[0];
  if (prefer && supported.includes(prefer)) return prefer;
  if (model?.apis?.length) return supported[0];
  if (provider.defaultApi && supported.includes(provider.defaultApi)) return provider.defaultApi;
  return API_ORDER.find((api) => supported.includes(api)) || supported[0];
}

// 只用当前网关凭据和本机地址。外部传入的端点及头不能覆盖它们。
export function resolveTarget({ provider, model, api, keyId: wantedKey, store }) {
  const { port, key } = configured(store);
  const baseUrl = `http://${address(port)}/v1`;
  if (provider?.kind !== "gateway" || provider.source !== "magpie" || provider.off ||
      Object.values(provider.endpoints || {}).some((value) => value !== baseUrl) || (api && !Object.values(NATIVE).includes(api))) {
    throw fail(400, "only the configured local gateway is supported, sync again");
  }
  const target = { baseUrl, apiKey: key, model: `${provider.id}/${model}`, route: "gateway", secrets: [key] };
  if (wantedKey) {
    const snapshot = snapshots.get(store);
    const account = snapshot?.accounts?.get(provider.id)?.get(wantedKey);
    if (!account || snapshot.port !== port || snapshot.fingerprint !== digest(key) ||
        !provider.keys?.some((entry) => entry.account && !entry.off && entry.id === wantedKey) ||
        (account.models && !account.models.some((row) => row.id === model))) {
      throw fail(400, "selected account unavailable for this model, sync again");
    }
    const header = encodeURIComponent(account.pin);
    target.extraHeaders = { [ACCOUNT_HEADER]: header };
    target.accountPin = account.pin;
    target.keyId = wantedKey;
    target.keyHint = wantedKey.slice(ACCOUNT_PREFIX.length);
    target.secrets.push(account.pin, header);
  }
  return target;
}

// 把对象里所有出现的敏感串换成掩码（上游的报错有时会把密钥原样回显）。
export function redactDeep(value, secrets) {
  const list = (secrets || []).filter((secret) => typeof secret === "string" && secret.length > 0).sort((a, b) => b.length - a.length);
  if (!list.length) return value;
  const scrub = (text) => {
    let out = text;
    for (const secret of list) if (out.includes(secret)) out = out.split(secret).join("[redacted]");
    return out;
  };
  const walk = (item) => {
    if (typeof item === "string") return scrub(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") {
      const out = {};
      for (const [name, inner] of Object.entries(item)) out[scrub(name)] = walk(inner);
      return out;
    }
    return item;
  };
  return walk(value);
}
