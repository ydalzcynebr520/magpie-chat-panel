// 和 Magpie 自己的网关说话：列模型、发流式 chat completions。
// 网关是 OpenAI 兼容的，这里只用内置 fetch，不装任何依赖。

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_GATEWAY = "http://127.0.0.1:3425";

// 与 magpie 自己的配置目录保持一致：
//   XDG_CONFIG_HOME=/config  →  /config/magpie（Docker 容器里就是这样）
//   否则                      →  ~/.config/magpie
export function configDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "magpie");
  return join(homedir(), ".config", "magpie");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function configuredGatewayPort() {
  const j = readJson(join(configDir(), "settings.json"), null);
  const p = Number(j && (j.port ?? j.gatewayPort ?? j.listen));
  if (Number.isFinite(p) && p > 0 && p < 65536) return "http://127.0.0.1:" + p;
  return "";
}

// 候选网关地址：显式指定的 → MAGPIE_ADDR → settings.json 的 port → 默认 3425
function candidates() {
  const out = [];
  const push = (u) => {
    if (!u) return;
    let s = String(u).trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(s)) return;
    // 0.0.0.0 / [::] 监听地址在本机要用回环去连
    s = s.replace(/\/\/(0\.0\.0\.0|\[::\])(?=[:/])/, "//127.0.0.1");
    if (!out.includes(s)) out.push(s);
  };
  push(process.env.MAGPIE_CHAT_PANEL_GATEWAY);
  const addr = process.env.MAGPIE_ADDR;
  if (addr && /^[\w.\-[\]:]+:\d+$/.test(addr)) push("http://" + addr);
  push(configuredGatewayPort());
  push(DEFAULT_GATEWAY);
  return out;
}

// 本机调用网关：优先读插件环境里的 key，其次读 magpie 自己生成的 caller-keys.json
// （回环请求网关通常不需要 key，带着也无害）。
let keyLoaded = false;
let cachedKey = "";
function callerKey() {
  if (keyLoaded) return cachedKey;
  keyLoaded = true;
  cachedKey = String(process.env.MAGPIE_API_KEY || process.env.MAGPIE_GATEWAY_KEY || "").trim();
  if (!cachedKey) {
    const list = readJson(join(configDir(), "caller-keys.json"), []);
    const arr = Array.isArray(list) ? list : Array.isArray(list?.keys) ? list.keys : [];
    const hit = arr.find((k) => k && typeof k.secret === "string" && k.secret) || null;
    if (hit) cachedKey = hit.secret;
  }
  return cachedKey;
}

// 注意：带 Authorization 调网关时，/v1/models 的响应会少掉 magpie_label（供应商展示名）。
// 本插件服务与网关同在容器内，回环请求不需要 key，所以默认不带；只有显式配置了
// key、或网关回 401 时才带上 caller-keys.json 里的那把。
function headers(extra = {}, withCallerKey = false) {
  const h = { "content-type": "application/json", ...extra };
  const key =
    process.env.MAGPIE_CHAT_PANEL_GATEWAY_KEY ||
    process.env.MAGPIE_API_KEY ||
    process.env.MAGPIE_GATEWAY_KEY ||
    (withCallerKey ? callerKey() : "");
  if (key) h.authorization = "Bearer " + key;
  return h;
}

let picked = { url: "", at: 0 };

// 找到第一个真的答得上 /v1/models 的地址；都没答上就返回第一个候选，让后面报错
export async function resolveGateway(force = false) {
  if (!force && picked.url && Date.now() - picked.at < 60e3) return picked.url;
  const list = candidates();
  for (const url of list) {
    try {
      const res = await fetch(url + "/v1/models", { headers: headers(), signal: AbortSignal.timeout(2500) });
      if (res.ok || res.status === 401) {
        picked = { url, at: Date.now() };
        return url;
      }
    } catch {
      /* 换下一个 */
    }
  }
  return list[0] || DEFAULT_GATEWAY;
}

export function gatewayURL() {
  return picked.url || candidates()[0] || DEFAULT_GATEWAY;
}

function providerNames() {
  const j = readJson(join(configDir(), "providers.json"), null);
  const arr = Array.isArray(j?.providers) ? j.providers : Array.isArray(j) ? j : [];
  const map = {};
  for (const p of arr) {
    if (p && p.id && p.name) map[String(p.id)] = String(p.name);
  }
  return map;
}

function errorText(status, text) {
  const raw = String(text || "").trim();
  try {
    const j = JSON.parse(raw);
    const m = j?.error?.message || j?.message || (typeof j?.error === "string" ? j.error : "");
    if (m && String(m).trim()) return `网关错误（HTTP ${status}）：${String(m).trim()}`;
  } catch {
    /* 不是 JSON，按原文返回 */
  }
  return `网关错误（HTTP ${status}）${raw ? "：" + raw.slice(0, 400) : ""}`;
}

// 列出网关上的模型，按供应商（owned_by）分组。
// 返回 { models, providers, gateway }，失败时 throw 带可读信息的 Error。
export async function listModels() {
  let gw = await resolveGateway();
  let res;
  try {
    res = await fetch(gw + "/v1/models", { headers: headers(), signal: AbortSignal.timeout(12000) });
  } catch (err) {
    // 网关可能刚重启或换了端口：重探一次
    gw = await resolveGateway(true);
    res = await fetch(gw + "/v1/models", { headers: headers(), signal: AbortSignal.timeout(12000) });
  }
  if (res.status === 401) {
    // 这个网关要求 key：带上 caller-keys.json 里的那把再试一次
    const key = callerKey();
    if (key) res = await fetch(gw + "/v1/models", { headers: headers({}, true), signal: AbortSignal.timeout(12000) });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(errorText(res.status, text));
  }
  const j = await res.json().catch(() => null);
  const data = Array.isArray(j?.data) ? j.data : [];
  const names = providerNames();
  const providers = new Map();
  const models = [];
  for (const raw of data) {
    if (!raw || typeof raw !== "object" || !raw.id) continue;
    const id = String(raw.id);
    const providerId = String(raw.owned_by || id.split("/")[0] || "other");
    const label = String(raw.magpie_label || "");
    let providerName = "";
    const dot = label.lastIndexOf(" · ");
    if (dot >= 0) providerName = label.slice(dot + 3).trim();
    if (!providerName) providerName = String(names[providerId] || "").trim() || providerId;
    const levels = Array.isArray(raw.reasoning_levels)
      ? raw.reasoning_levels.map(String).filter(Boolean)
      : Array.isArray(raw.supported_reasoning_levels)
        ? raw.supported_reasoning_levels.map((x) => String(x?.effort || x || "")).filter(Boolean)
        : [];
    const inputs = Array.isArray(raw.modalities?.input) ? raw.modalities.input : [];
    const model = {
      id,
      name: String(raw.display_name || raw.name || id),
      providerId,
      providerName,
      reasoning: raw.reasoning === true,
      levels,
      context: Number(raw.context_length ?? raw.context_window ?? 0) || 0,
      output: Number(raw.max_output_tokens ?? 0) || 0,
      images: inputs.includes("image"),
      free: raw.free === true,
      toolCall: raw.tool_call !== false,
    };
    models.push(model);
    if (!providers.has(providerId)) providers.set(providerId, { id: providerId, name: providerName, count: 0 });
    providers.get(providerId).count += 1;
  }
  return { models, providers: [...providers.values()], gateway: gw };
}

// 发一个流式 chat completions 请求；返回 fetch 的 Response（body 是 SSE 流）。
// 上游返回非 2xx 时抛出带网关错误信息的 Error。
export async function chatCompletions(body, signal) {
  let gw = await resolveGateway();
  const post = (h) =>
    fetch(gw + "/v1/chat/completions", {
      method: "POST",
      headers: h,
      body: JSON.stringify(body),
      signal,
    });
  let res;
  try {
    res = await post(headers({ accept: "text/event-stream" }));
  } catch (err) {
    if (signal && signal.aborted) throw err;
    // 网关可能刚换端口：重探一次再试
    gw = await resolveGateway(true);
    res = await post(headers({ accept: "text/event-stream" }));
  }
  if (res.status === 401) {
    const key = callerKey();
    if (key) res = await post(headers({ accept: "text/event-stream" }, true));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const e = new Error(errorText(res.status, text));
    e.status = res.status;
    e.raw = text;
    throw e;
  }
  return res;
}