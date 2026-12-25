import { applyClient, mergeHeaders } from "./clients.mjs";
import { gatewayUrl } from "./sample-transport.mjs";

// 只向 SDK 传递协议参数，不传 target、账号头或密钥。
export function buildGatewayRequest(sdk, target, { api, effort, serviceTier, stream }, prompt) {
  const base = gatewayUrl(target.baseUrl, target.baseUrl);
  const gemini = api === "gemini";
  const model = target.model;
  const built = sdk.buildRequest({
    baseUrl: gemini ? `${base.origin}/v1beta` : target.baseUrl,
    apiKey: "fplab-no-key",
    model: gemini ? "gateway-model" : model,
    api, effort, serviceTier, stream,
  }, prompt);
  if (built?.error || !built?.url) throw new Error(built?.error || "The request could not be built.");
  const url = gatewayUrl(built.url, target.baseUrl);
  if (gemini) {
    // SDK 只接受单段模型名，网关用 provider/model 路由。
    const parts = String(model ?? "").split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || /[\\?#%]/.test(part))) throw new Error("无效的网关模型名。");
    url.pathname = `/v1beta/models/${parts.map(encodeURIComponent).join("/")}:${stream ? "streamGenerateContent" : "generateContent"}`;
    url.search = stream ? "?alt=sse" : "";
  }
  return { url: url.href, headers: built.headers, body: built.body };
}

export function prepareGatewayRequest(built, target, profile, options) {
  const request = applyClient(built, profile, options);
  request.url = gatewayUrl(request.url, target.baseUrl).href;
  const headers = request.headers;
  for (const name of Object.keys(headers)) {
    if (/^(?:authorization|x-api-key|api-key|x-goog-api-key|host|proxy-authorization|cookie|x-magpie-.*)$/i.test(name)) delete headers[name];
  }
  const key = typeof target.apiKey === "string" ? target.apiKey.trim() : "";
  if (key) {
    if (options.api === "messages") headers["x-api-key"] = key;
    else if (options.api === "gemini") headers["x-goog-api-key"] = key;
    else headers.Authorization = `Bearer ${key}`;
  }
  const account = Object.entries(target.extraHeaders ?? {}).find(([name]) => name.toLowerCase() === "x-magpie-account");
  if (account) request.headers = mergeHeaders(headers, { "X-Magpie-Account": account[1] });
  return request;
}

export function redactGateway(value, target) {
  const key = typeof target?.apiKey === "string" ? target.apiKey.trim() : "";
  if (!key || !value) return value;
  if (typeof value === "string") return value.replaceAll(key, "[masked]");
  if (Array.isArray(value)) return value.map((entry) => redactGateway(entry, target));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactGateway(k, target), redactGateway(v, target)]));
  return value;
}
