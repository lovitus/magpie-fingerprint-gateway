// SDK 仅随插件发布，不读取数据目录中的代码。
import * as sdk from "../../vendor/lmfpd-sdk/index.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SDK_PACKAGE = "lmfpd-sdk";
export const SDK_REGISTRIES = Object.freeze([]);
export const SDK_EXPORTS = ["DEFAULT_DATA_URLS", "buildRequest", "generateChallenges", "loadDetector", "parseNumbers"];
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const version = JSON.parse(readFileSync(new URL("../../vendor/lmfpd-sdk/package.json", import.meta.url), "utf8")).version;
export const sdkVersionOf = (module) => module === sdk ? version : null;

export async function loadSdk() {
  return { sdk, version, source: "vendor" };
}

export async function checkSdkUpdate() {
  return { current: version, latest: null, updated: false, disabled: true };
}

/** 比较两个语义化版本号：a>b 为正，a<b 为负。不是合法版本号的一方算更小。 */
export function compareSemver(a, b) {
  const left = SEMVER.exec(String(a ?? ""));
  const right = SEMVER.exec(String(b ?? ""));
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);
  for (let index = 1; index <= 3; index++) {
    const diff = Number(left[index]) - Number(right[index]);
    if (diff) return diff;
  }
  // 带预发布标记的版本低于同号的正式版。
  if (!left[4] || !right[4]) return (left[4] ? 0 : 1) - (right[4] ? 0 : 1);
  const leftParts = left[4].split(".");
  const rightParts = right[4].split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const x = leftParts[index];
    const y = rightParts[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** 校验 npm 的 dist.integrity（SRI，取其中的 sha512）。 */
export function verifyIntegrity(bytes, integrity) {
  const entry = String(integrity ?? "")
    .split(/\s+/)
    .find((item) => item.startsWith("sha512-"));
  if (!entry) return false;
  const expected = entry.slice("sha512-".length).split("?")[0];
  return createHash("sha512").update(bytes).digest("base64") === expected;
}

/**
 * 极简 tar 读取：只取普通文件，返回 Map<路径, Buffer>。
 * 认 ustar 的 prefix 字段和 GNU 长文件名（L）；pax 扩展头（x/g）直接跳过，npm 的包用不到。
 */
export function readTar(buffer, wanted) {
  const files = new Map();
  const field = (offset, length) => {
    const slice = buffer.subarray(offset, offset + length);
    const end = slice.indexOf(0);
    return slice.subarray(0, end < 0 ? length : end).toString("utf8");
  };
  let offset = 0;
  let longName = "";
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(offset + 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("The tarball has a corrupt entry size.");
    const type = String.fromCharCode(header[156] || 48);
    const start = offset + 512;
    if (start + size > buffer.length) throw new Error("The tarball is truncated.");
    const prefix = field(offset + 345, 155);
    const name = longName || (prefix ? `${prefix}/` : "") + field(offset, 100);
    longName = "";
    if (type === "L") longName = buffer.subarray(start, start + size).toString("utf8").replace(/\0+$/, "");
    else if (type === "0" && (!wanted || wanted.includes(name))) files.set(name, Buffer.from(buffer.subarray(start, start + size)));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}
