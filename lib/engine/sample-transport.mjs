import http from "node:http";
import { Duplex, Readable } from "node:stream";
import { createBrotliDecompress, createUnzip } from "node:zlib";

// 旧接口保留，忽略设置、环境变量和系统代理。
export const proxyChoice = () => ({ mode: "off" });
export const sampleProxy = async () => null;

export function gatewayUrl(address, baseUrl) {
  const parse = (value) => {
    if (typeof value !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/|$)/.test(value) || /[\s\\#]/.test(value) || !URL.canParse(value)) {
      throw new Error("仅允许本机 127.0.0.1 网关请求。");
    }
    return new URL(value);
  };
  const url = parse(address);
  if (baseUrl !== undefined) {
    const base = parse(baseUrl);
    if (base.search || url.origin !== base.origin) throw new Error("请求与本机网关不同源或网关地址无效。");
  }
  return url;
}

// 使用独立的直连连接，避免全局 fetch 或全局 Agent 继承代理。
function nodeRequest(url, init) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: init.method, headers: init.headers, signal: init.signal, agent: false }, (incoming) => {
      try {
        const status = incoming.statusCode;
        if (status >= 300 && status < 400) throw new Error("取样端点返回重定向，未转发请求。");
        let body = null;
        if ([204, 205, 304].includes(status)) incoming.resume();
        else {
          body = Readable.toWeb(incoming);
          const encoding = incoming.headers["content-encoding"]?.toLowerCase();
          const decoder = encoding === "br" ? createBrotliDecompress() : ["gzip", "deflate"].includes(encoding) ? createUnzip() : null;
          if (decoder) body = body.pipeThrough(Duplex.toWeb(decoder));
        }
        resolve(new Response(body, { status, statusText: incoming.statusMessage, headers: incoming.headers }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    request.on("error", reject);
    request.end(init.body);
  });
}

export async function fetchSample(address, init, _choice, baseUrl, fetchImpl) {
  const url = gatewayUrl(address, baseUrl);
  init.signal?.throwIfAborted();
  if (!fetchImpl) return nodeRequest(url, init);
  const response = await fetchImpl(url.href, { ...init, redirect: "error" });
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    throw new Error("取样端点返回重定向，未转发请求。");
  }
  return response;
}
