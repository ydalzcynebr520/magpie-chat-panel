// 和 Magpie 自己的管理后台说话（127.0.0.1:3430 的 /api/*），并把能力包装成模型可调用的工具。
//
// 认证：容器里 Magpie web 用 MAGPIE_WEB_KEY 签发的 cookie `magpie_web_<port>`。
// 插件宿主是 magpie web 的子进程，会继承 MAGPIE_WEB_KEY；如果没继承到（例如别的启动方式），
// 退而从 PID 1 的 environ 里读（容器内 PID 1 就是 magpie web）。
//
// 这个模块不依赖任何第三方包，只用 node 内置的 fetch / fs。

import { readFileSync } from "node:fs";

export const MAX_TOOL_RESULT_CHARS = 16000;

// ---------------- 基础：地址、key、请求 ----------------

function webBase() {
  const raw = String(process.env.MAGPIE_CHAT_PANEL_WEB || "http://127.0.0.1:3430").trim().replace(/\/+$/, "");
  return raw || "http://127.0.0.1:3430";
}

let cachedKey = null;
function webKey() {
  if (cachedKey !== null) return cachedKey;
  let k = String(process.env.MAGPIE_WEB_KEY || "").trim();
  if (!k) {
    try {
      const env = readFileSync("/proc/1/environ", "utf8");
      const hit = env.split("\0").find((x) => x.startsWith("MAGPIE_WEB_KEY="));
      if (hit) k = hit.slice("MAGPIE_WEB_KEY=".length).trim();
    } catch {
      /* 非 Linux 或读不到，忽略 */
    }
  }
  cachedKey = k;
  return k;
}

function cookieName() {
  try {
    const u = new URL(webBase());
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return "magpie_web_" + port;
  } catch {
    return "magpie_web_3430";
  }
}

export function webStatus() {
  return { base: webBase(), key: webKey() ? "set" : "missing" };
}

export function normalizeApiPath(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = u.pathname + u.search;
    } catch {
      return "";
    }
  }
  if (s.includes("\\") || /[\u0000-\u001f\u007f]/.test(s)) return "";
  if (!s.startsWith("/")) s = "/" + s;
  if (!s.startsWith("/api/")) s = "/api/" + s.replace(/^\/+/, "");
  const qIndex = s.indexOf("?");
  const rawPath = qIndex >= 0 ? s.slice(0, qIndex) : s;
  const queryPart = qIndex >= 0 ? s.slice(qIndex + 1) : "";
  const segs = [];
  for (const [index, seg] of rawPath.split("/").entries()) {
    if (seg === "") continue;
    let decoded;
    try { decoded = decodeURIComponent(seg); } catch { return ""; }
    // 统一在解码后拦截 . / .. / 编码斜杠 / 反斜杠，保证策略检查与
    // URL 规范化使用的是同一套路径段。
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) return "";
    if (index === 0 && decoded.toLowerCase() !== "api") return "";
    segs.push(seg);
  }
  if (segs.length < 2) return "";
  const out = "/" + segs.join("/");
  return out + (queryPart ? "?" + queryPart : "");
}

async function rawRequest(path, { method = "GET", body, query, signal, timeoutMs = 25000 } = {}) {
  const norm = normalizeApiPath(path);
  if (!norm) return { ok: false, status: 0, error: "path 不合法" };
  let url;
  try {
    url = new URL(webBase() + norm);
  } catch {
    return { ok: false, status: 0, error: "Magpie 后台地址不合法" };
  }
  if (query && typeof query === "object" && !Array.isArray(query)) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
  }
  const key = webKey();
  if (!key) return { ok: false, status: 0, error: "找不到 MAGPIE_WEB_KEY，无法访问 Magpie 管理 API" };

  const headers = {
    accept: "application/json",
    cookie: cookieName() + "=" + key,
  };
  const init = { method, headers, redirect: "error" };
  if (body !== undefined && method !== "GET" && method !== "HEAD") {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body === null ? {} : body);
  }
  const signals = [];
  if (signal) signals.push(signal);
  if (typeof AbortSignal.timeout === "function") signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length) {
    try {
      init.signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    } catch {
      init.signal = signals[0];
    }
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const msg = err && err.name === "TimeoutError" ? "请求 Magpie 管理 API 超时" : (err && err.message) || String(err);
    return { ok: false, status: 0, error: msg };
  }
  const text = await res.text().catch(() => "");
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    let msg = "";
    if (data && typeof data === "object") msg = data.error || data.message || "";
    if (!msg) msg = typeof data === "string" ? data.slice(0, 300) : "HTTP " + res.status;
    return { ok: false, status: res.status, error: String(msg).trim() || "HTTP " + res.status, data };
  }
  return { ok: true, status: res.status, data };
}

export function magpieGet(path, opts = {}) {
  return rawRequest(path, { ...opts, method: "GET" });
}

export function magpiePost(path, body, opts = {}) {
  const norm = normalizeApiPath(path);
  const block = writeBlocked(norm, body);
  if (block) return Promise.resolve({ ok: false, status: 403, error: block });
  return rawRequest(norm, { ...opts, method: "POST", body: body === undefined ? {} : body });
}

// 这些写入会让 Magpie 失联、退出或影响宿主，一律不让模型通过通用接口调用。
const WRITE_BLOCKED = [
  /^\/api\/quit(\/|$)/i,
  /^\/api\/restart(\/|$)/i,
  /^\/api\/update(\/|$)/i,
  /^\/api\/uninstall(\/|$)/i,
  /^\/api\/datafolder(\/|$)/i,
  /^\/api\/open(\/|$)/i,
  /^\/api\/window(\/|$)/i,
  /^\/api\/cli(\/|$)/i,
  /^\/api\/agents\/cli(\/|$)/i,
  /^\/api\/passkeys(\/|$)/i,
  /^\/api\/remote(\/|$)/i,
  /^\/api\/join(\/|$)/i,
  /^\/api\/settings\/(https|port|lan|allowips|join|mtls|cors)(\/|$)/i,
];

function writeBlocked(normPath, body) {
  const pathOnly = String(normPath || "").split("?")[0];
  if (!pathOnly.startsWith("/api/")) return "只允许访问 /api/* 接口";
  for (const re of WRITE_BLOCKED) {
    if (re.test(pathOnly)) return "出于安全考虑，不允许通过聊天修改这个接口：" + pathOnly;
  }
  // 不要把聊天插件自己关掉或卸载
  if (pathOnly.startsWith("/api/plugins")) {
    let s = "";
    try {
      s = JSON.stringify(body === undefined ? {} : body);
    } catch {
      s = "";
    }
    if (/magpie-chat-panel/i.test(s)) return "不能通过聊天停用或卸载聊天插件本身";
  }
  return "";
}

// ---------------- 结果裁剪（给模型看得懂、又不会撑爆上下文） ----------------

function truncateText(s, n) {
  s = String(s === undefined || s === null ? "" : s);
  if (s.length <= n) return s;
  return s.slice(0, n) + "…（已截断）";
}

function shrinkValue(v, depth = 0, seen = new WeakSet()) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "string" && v.length > 3000) return v.slice(0, 3000) + "…";
    return v;
  }
  if (seen.has(v)) return "[循环引用]";
  seen.add(v);
  if (depth > 8) return "[层级过深]";
  if (Array.isArray(v)) {
    const cap = depth === 0 ? 40 : 25;
    const out = v.slice(0, cap).map((x) => shrinkValue(x, depth + 1, seen));
    if (v.length > cap) out.push("…还有 " + (v.length - cap) + " 项");
    return out;
  }
  const out = {};
  let n = 0;
  for (const [k, val] of Object.entries(v)) {
    if (n >= 80) {
      out["…"] = "字段过多，已截断";
      break;
    }
    n++;
    out[k] = shrinkValue(val, depth + 1, seen);
  }
  return out;
}

export function toToolText(data, budget = 20000) {
  let s;
  if (typeof data === "string") s = data;
  else {
    try {
      s = JSON.stringify(data);
    } catch {
      s = String(data);
    }
  }
  if (typeof s !== "string") s = String(s);
  if (s.length <= budget) return s;
  try {
    const pruned = JSON.stringify(shrinkValue(data));
    if (pruned.length <= budget) return pruned;
    return pruned.slice(0, budget) + "…（结果过长，已截断）";
  } catch {
    return s.slice(0, budget) + "…（结果过长，已截断）";
  }
}

// ---------------- Magpie 数据摘要 ----------------

export function pickProviderSummary(p, detail = false) {
  if (!p || typeof p !== "object") return null;
  const out = {
    id: p.id,
    name: p.name,
    preset: p.preset || "",
    off: p.off === true,
    ready: p.ready !== false,
    key: p.key && p.key.set ? p.key.masked || "已设置" : "未设置",
    billing: p.billingKind || "",
    exposed: Number(p.exposed) || 0,
    chosen: Array.isArray(p.chosen) ? p.chosen.slice() : [],
  };
  if (detail) {
    Object.assign(out, {
      host: p.host || "",
      chat: p.chat || "",
      responses: p.responses || "",
      anthropic: p.anthropic || "",
      gemini: p.gemini || "",
      decide: p.decide || "",
      catalog: p.catalog || "",
      unlisted: p.unlisted === true,
      noModels: p.noModels === true,
      bestInFamily: p.bestInFamily === true,
      freeOnly: p.freeOnly === true,
      routing: p.routing || "",
      affinity: p.affinity || "",
      fallback: Array.isArray(p.fallback) ? p.fallback.slice(0, 20) : [],
      searches: p.searches === true,
      pinUpstream: p.pinUpstream === true,
      unredacted: p.unredacted === true,
      replayReasoning: p.replayReasoning === true,
      streamOff: p.streamOff === true,
      streamOnly: p.streamOnly === true,
      passErrors: p.passErrors === true,
      proxy: p.proxy || "",
      maxConcurrency: p.maxConcurrency ?? null,
      maxAccounts: p.maxAccounts ?? null,
      modelCount: Array.isArray(p.models) ? p.models.length : 0,
      availableModels: (Array.isArray(p.models) ? p.models : []).slice(0, 120).map((m) => {
        const x = { id: m.id, name: m.name };
        if (Array.isArray(m.efforts) && m.efforts.length) x.efforts = m.efforts.slice(0, 10);
        if (m.images === true) x.images = true;
        if (m.free === true) x.free = true;
        return x;
      }),
    });
    if (Array.isArray(p.keyList) && p.keyList.length) {
      out.keys = p.keyList.slice(0, 30).map((k) => ({ id: k.id, masked: k.masked, active: k.active !== false, on: k.on !== false }));
    }
  }
  return out;
}

function compactState(s) {
  if (!s || typeof s !== "object") return s;
  const out = { ...s };
  if (Array.isArray(out.clients)) {
    out.clientsCount = out.clients.length;
    delete out.clients;
  }
  if (out.settings && typeof out.settings === "object") {
    const st = out.settings;
    out.settings = {
      theme: st.theme,
      lang: st.lang,
      currency: st.currency,
      textSize: st.textSize,
      gatewayConversations: st.gatewayConversations,
      publicURL: st.publicURL,
      gateway: st.gateway,
      inContainer: st.inContainer,
      gatewayOn: st.gatewayOn,
      web: st.web,
    };
  }
  return out;
}

function compactGroups(g) {
  if (!g || typeof g !== "object") return g;
  const out = {
    found: g.found === true,
    ofOne: g.ofOne === true,
    groups: Array.isArray(g.groups) ? g.groups : [],
    models: (Array.isArray(g.models) ? g.models : []).map((m) => ({
      id: m.id,
      name: m.name,
      provider: m.provider,
      providerName: m.providerName,
    })),
    gatewayKeys: Array.isArray(g.gatewayKeys) ? g.gatewayKeys : [],
    defaults: g.defaults,
  };
  if (Array.isArray(g.templates) && g.templates.length) {
    out.templates = g.templates.map((t) => ({
      kind: t.kind,
      id: t.group && t.group.id,
      name: t.group && t.group.name,
      routing: t.group && t.group.routing,
      members: t.group && t.group.members,
      why: t.why,
    }));
  }
  return out;
}

function compactProviderList(data) {
  if (!data || typeof data !== "object") return data;
  const out = {
    count: Array.isArray(data.providers) ? data.providers.length : 0,
    providers: (Array.isArray(data.providers) ? data.providers : []).map((p) => pickProviderSummary(p, false)),
  };
  if (data.gateway && typeof data.gateway === "object") {
    out.gateway = {
      running: data.gateway.running,
      url: data.gateway.url,
      publicURL: data.gateway.publicURL,
      models: data.gateway.models,
    };
  }
  return out;
}

function compactRead(pathOnly, data) {
  if (pathOnly === "/api/providers" && data && typeof data === "object" && Array.isArray(data.providers)) {
    return compactProviderList(data);
  }
  if (pathOnly === "/api/state") return compactState(data);
  if (pathOnly === "/api/groups") return compactGroups(data);
  if (pathOnly === "/api/caller-keys" && data && Array.isArray(data.keys)) {
    return { keys: compactKeys(data.keys) };
  }
  return data;
}

function compactKeys(keys) {
  return (Array.isArray(keys) ? keys : []).map((k) => {
    if (!k || typeof k !== "object") return k;
    const o = {};
    for (const field of ["id", "name", "masked", "off", "on", "created", "lastUsed", "models"]) {
      if (k[field] !== undefined) o[field] = k[field];
    }
    return o;
  });
}

// ---------------- 快照（给系统提示一个即时上下文） ----------------

let snapshotCache = { text: "", at: 0 };

export async function buildSnapshot(force = false) {
  if (!force && snapshotCache.text && Date.now() - snapshotCache.at < 6000) return snapshotCache.text;
  try {
    const [st, pv, gr, ck] = await Promise.all([
      magpieGet("/api/state"),
      magpieGet("/api/providers"),
      magpieGet("/api/groups"),
      magpieGet("/api/caller-keys"),
    ]);
    if (!st.ok && !pv.ok) return snapshotCache.text || "";
    const state = st.ok && st.data ? st.data : {};
    const providers = pv.ok && pv.data && Array.isArray(pv.data.providers) ? pv.data.providers : [];
    const groups = gr.ok && gr.data ? gr.data : {};
    const keys = ck.ok && ck.data && Array.isArray(ck.data.keys) ? ck.data.keys : [];
    const snap = {
      gateway: state.gateway || (pv.ok && pv.data && pv.data.gateway ? pv.data.gateway.url : ""),
      gatewayMode: state.gatewayMode,
      servedModels: state.served,
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        preset: p.preset || "",
        off: p.off === true,
        ready: p.ready !== false,
        exposed: p.exposed,
        chosen: Array.isArray(p.chosen) ? p.chosen : [],
      })),
      routeGroups: (Array.isArray(groups.groups) ? groups.groups : []).map((g) => ({
        id: g.id,
        name: g.name,
        routing: g.routing || "",
        members: Array.isArray(g.members) ? g.members : [],
      })),
      gatewayKeys: keys.map((k) => ({ id: k.id, name: k.name, masked: k.masked, off: k.off === true })),
    };
    snapshotCache = { text: truncateText(JSON.stringify(snap), 5000), at: Date.now() };
    return snapshotCache.text;
  } catch {
    return snapshotCache.text || "";
  }
}

// ---------------- 系统提示与工具清单 ----------------

const MAGPIE_PERSONA = `你是内嵌在 Magpie 管理后台「聊天」页面里的助手，既能正常聊天，也能直接访问并编辑这台 Magpie 实例里的内容：供应商、模型、路由组、网关密钥、用量、会话、Artifacts、插件、设置等。

工作方式：
- 用户的问题涉及 Magpie 的数据、配置或状态时，先调用工具读取真实数据再回答，不要凭印象编造。
- 需要修改时先读取现状，再用工具执行修改，完成后复查，并清楚告诉用户改了什么。
- 删除、停用、覆盖等操作先和用户确认清楚对象；对象不明确时先查询再问。
- 工具失败时如实说明错误原因，不要假装成功。
- 回答简洁清晰，使用用户正在使用的语言。`;

const MAGPIE_TOOLS_GUIDE = `可用工具：
- magpie_overview：读取 Magpie 总体状态（供应商、模型、路由组、网关密钥、今日用量、插件等）。
- magpie_read：GET 任意 Magpie Web API。path 可以是 "/api/settings"、"settings"、"usage?period=7d" 这样的形式；query 可传过滤参数。适合读取 /api/settings、/api/usage?period=today|7d|30d、/api/usage/requests、/api/sessions、/api/artifacts、/api/plugins、/api/providers、/api/groups、/api/caller-keys 等。
- magpie_write：POST 任意 Magpie Web API（危险或会导致失联的接口已禁止）。常用：
  · 插件：POST /api/plugins/off {spec, off:true|false} 开关；/api/plugins/add {spec} 安装；/api/plugins/remove {spec} 卸载；/api/plugins/upgrade {spec} 升级。插件列表 GET /api/plugins。
  · 整体设置：POST /api/settings，body 只写要改的字段即可（工具会自动合并当前偏好再提交，忽略只读字段）。先 magpie_read /api/settings 看当前值与可选模型。常用字段：searcher（Web 搜索代搜模型，值为模型 id 如 "google/models/gemini-3.5-flash-lite"、"off"、或留空自动；也可以直接写 "供应商 · 模型名"，工具会解析并转换；注意 searchProvider 只是只读展示名，不是保存字段）、searchFirst（"api" 或 ""）、searchAll（true/false）、theme、lang、currency、accent、textSize 用单项接口。
  · 设置单项：POST /api/settings/<name>，例如 /api/settings/text-size {size:120}。不要改端口/HTTPS/CORS/允许IP/访问控制等可能让后台失联的设置。
  · 原始供应商接口：/api/provider/save、/api/provider/on {id}、/api/provider/off {id}、/api/providers/delete {ids}；优先用 magpie_provider。
  · 原始路由组接口：/api/groups/save、/api/groups/delete {ids}、/api/groups/arrange {order}、/api/groups/found {on}、/api/groups/ofone {on}；优先用 magpie_route_group。
  · 原始网关密钥接口：/api/caller-keys/add-key {name}、rename-key {key,name}、remove-key {key}、on-key/off-key {key}、models-key {key,models}；优先用 magpie_gateway_key。
- magpie_provider：供应商管理。action=list/get/save/on/off/delete。save 修改已有供应商时给 id 和 patch（只写要改的字段，如 {name:"新名字"}、{models:[...]}、{key:"新密钥"}、{chat:"..."} 等）；新增时给 patch（至少 id、name，以及 preset 或 chat/自定义地址，加 key）。models 是模型 id 数组，必须在供应商可用模型里。
- magpie_route_group：路由组管理。action=list/get/save/delete/found/ofone/arrange。组结构 {id, name, members:[模型id 或 "group/<id>"], routing}；routing 常用 ""（默认）/order/fast/rotate/usage/pace/drain/weight 等。save 给 id + group（修改时只需写要改的字段）；delete 给 id 或 ids；arrange 给 order（组 id 数组）；found/ofone 给 on（布尔）。
- magpie_gateway_key：网关密钥管理。action=list/add/rename/remove/on/off/models；add 给 name（可选 secret 自定义），会返回新密钥 secret（只显示一次，记得提醒用户保存）；models 传 [] 表示不限制模型。`;

export function buildSystemPrompt(userSystem, snapshotText) {
  const parts = [];
  const custom = String(userSystem || "").trim();
  if (custom) parts.push(custom);
  parts.push(MAGPIE_PERSONA, MAGPIE_TOOLS_GUIDE);
  if (snapshotText) parts.push("当前 Magpie 状态快照（最近几秒的实时读取，最新数据以工具查询为准）：\n" + snapshotText);
  return parts.join("\n\n");
}

export const MAGPIE_TOOLS = [
  {
    type: "function",
    function: {
      name: "magpie_overview",
      description: "读取 Magpie 的总体状态：网关、供应商与模型、路由组、网关密钥、今日用量、插件。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "magpie_read",
      description:
        "读取任意 Magpie Web API（GET）。path 例如 /api/settings、/api/usage?period=today、/api/usage/requests、/api/sessions、/api/artifacts、/api/plugins、/api/providers、/api/groups、/api/caller-keys、/api/settings 等。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "API 路径，如 /api/settings 或 settings；可带 ?query" },
          query: { type: "object", description: "可选的查询参数对象", additionalProperties: { type: "string" } },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "magpie_write",
      description:
        "向任意 Magpie Web API 发送 POST 请求（编辑 Magpie 的内容）。path 例如 /api/plugins/off、/api/settings/text-size、/api/groups/save、/api/caller-keys/add-key。调用前先读取现状；危险接口（quit/restart/update/卸载/端口/HTTPS/访问控制/停用本聊天插件）会被拒绝。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "API 路径，如 /api/plugins/off" },
          body: { type: "object", description: "POST 的 JSON 请求体", additionalProperties: true },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "magpie_provider",
      description:
        "管理 Magpie 的供应商：list 列出全部、get 查看单个详情、save 新增或修改（已有供应商给 id + patch 只改指定字段）、on/off 启用停用、delete 删除。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "get", "save", "on", "off", "delete"] },
          id: { type: "string", description: "供应商 id，例如 google、workbuddy-ai" },
          patch: { type: "object", description: "save 时新增或修改的字段，如 {name, models, chat, key, catalog}", additionalProperties: true },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "magpie_route_group",
      description:
        "管理 Magpie 的路由组：list 列出路由组与可选模型、get 查看单个、save 新增或修改、delete 删除、found/ofone 开关自动分组、arrange 调整顺序。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "get", "save", "delete", "found", "ofone", "arrange"] },
          id: { type: "string", description: "路由组 id" },
          group: { type: "object", description: "save 时的组内容或要改的字段：{name, members, routing, ...}", additionalProperties: true },
          on: { type: "boolean", description: "found/ofone 的开关" },
          order: { type: "array", items: { type: "string" }, description: "arrange 的组 id 顺序" },
          ids: { type: "array", items: { type: "string" }, description: "delete 时一次删多个组" },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "magpie_gateway_key",
      description:
        "管理 Magpie 的网关密钥（调用 /v1 用的 API key）：list 列出、add 新建（返回新密钥 secret，仅此一次）、rename 改名、remove 删除、on/off 启用停用、models 设置可用的模型（[] 为不限制）。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "add", "rename", "remove", "on", "off", "models"] },
          key: { type: "string", description: "网关密钥的 id（不是密钥本身）" },
          name: { type: "string", description: "add/rename 时的名称" },
          secret: { type: "string", description: "add 时可选：自定义密钥内容，留空由 Magpie 生成" },
          models: { type: "array", items: { type: "string" }, description: "models 动作允许的模型 id 列表，[] 表示不限制" },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
];

// ---------------- 工具实现 ----------------

function errText(res) {
  return res && res.error ? String(res.error) : "请求失败";
}

function pickModelIds(x) {
  if (!x) return [];
  return x.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
}

export function buildProviderSaveBody(existing, patch) {
  const p = patch && typeof patch === "object" ? patch : {};
  if (existing) {
    const body = {
      id: existing.id,
      from: existing.id,
      name: existing.name,
      preset: existing.preset || "",
      key: "",
      chat: existing.chat || "",
      responses: existing.responses || "",
      anthropic: existing.anthropic || "",
      gemini: existing.gemini || "",
      catalog: existing.catalog || "",
      models: Array.isArray(existing.chosen) ? existing.chosen.slice() : [],
      new: false,
    };
    // 回传编辑器会保存的现有字段，避免保存时被重置
    const keep = [
      "routing", "affinity", "sink", "unlisted", "hideGrouped", "noModels", "bestInFamily", "freeOnly",
      "searches", "pinUpstream", "unredacted", "replayReasoning", "flex", "streamOff", "streamOnly",
      "passErrors", "noBalanceProbe", "insecureTLS", "http1", "socket", "proxy", "maxConcurrency",
      "maxAccounts", "maxRPM", "maxSessions", "firstToken", "noQueue", "fallback", "displayName",
    ];
    for (const k of keep) {
      if (existing[k] !== undefined) body[k] = existing[k];
    }
    if (existing.billingKind) body.billing = existing.billingKind;
    for (const [k, v] of Object.entries(p)) {
      if (k === "id" || k === "new" || k === "from" || k === "newId") continue;
      if (v === undefined) continue;
      if (k === "models" && Array.isArray(v)) body.models = pickModelIds(v);
      else body[k] = v;
    }
    if (typeof p.newId === "string" && p.newId.trim()) {
      body.id = p.newId.trim();
      body.from = existing.id;
      delete body.newId;
    }
    return body;
  }
  // 新建
  const body = { ...p, new: true };
  delete body.newId;
  if (Array.isArray(body.models)) body.models = pickModelIds(body.models);
  if (!body.id && body.preset) body.id = String(body.preset);
  if (!body.id && body.name) body.id = String(body.name).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!body.name && body.id) body.name = String(body.id);
  if (body.id) body.id = String(body.id).trim().toLowerCase();
  if (body.key === undefined) body.key = "";
  return body;
}

async function findProvider(id, signal) {
  const res = await magpieGet("/api/providers", { signal });
  if (!res.ok) return { error: res };
  const list = res.data && Array.isArray(res.data.providers) ? res.data.providers : [];
  const hit = list.find((p) => p && String(p.id).toLowerCase() === String(id || "").toLowerCase());
  return { provider: hit || null, list, raw: res.data };
}

async function toolProvider(args, ctx) {
  const action = String(args.action || "").trim();
  const id = String(args.id || "").trim();
  if (action === "list") {
    const res = await magpieGet("/api/providers", ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "读取供应商失败" };
    const list = res.data && Array.isArray(res.data.providers) ? res.data.providers : [];
    return { ok: true, text: toToolText({ count: list.length, providers: list.map((p) => pickProviderSummary(p, false)) }), summary: "列出供应商（" + list.length + " 个）" };
  }
  if (!id) return { ok: false, text: toToolText({ error: "缺少供应商 id" }), summary: "缺少供应商 id" };

  if (action === "get") {
    const found = await findProvider(id, ctx.signal);
    if (found.error) return { ok: false, text: toToolText({ error: errText(found.error) }), summary: "读取供应商失败" };
    if (!found.provider) return { ok: false, text: toToolText({ error: "找不到供应商：" + id }), summary: "找不到供应商" };
    return { ok: true, text: toToolText(pickProviderSummary(found.provider, true), 18000), summary: "查看供应商 " + id };
  }

  if (action === "save") {
    const found = await findProvider(id, ctx.signal);
    if (found.error) return { ok: false, text: toToolText({ error: errText(found.error) }), summary: "读取供应商失败" };
    const patch = args.patch && typeof args.patch === "object" ? { ...args.patch } : {};
    const body = buildProviderSaveBody(found.provider || null, { ...patch, id: found.provider ? found.provider.id : (patch.id || id) });
    const res = await magpiePost("/api/provider/save", body, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res), status: res.status }), summary: "保存供应商失败" };
    let saved = null;
    const list = res.data && Array.isArray(res.data.providers) ? res.data.providers : [];
    saved = list.find((p) => p && String(p.id).toLowerCase() === String(body.id).toLowerCase()) || null;
    return {
      ok: true,
      text: toToolText({ ok: true, message: found.provider ? "供应商已保存" : "供应商已新增", provider: saved ? pickProviderSummary(saved, true) : { id: body.id, name: body.name } }, 16000),
      summary: (found.provider ? "保存供应商 " : "新增供应商 ") + (body.name || body.id),
    };
  }

  if (action === "on" || action === "off") {
    const res = await magpiePost("/api/provider/" + action, { id }, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "切换供应商失败" };
    const p = (res.data && Array.isArray(res.data.providers) ? res.data.providers : []).find((x) => x && x.id === id);
    return {
      ok: true,
      text: toToolText({ ok: true, message: action === "on" ? "已启用 " + id : "已停用 " + id, provider: p ? pickProviderSummary(p, false) : undefined }),
      summary: (action === "on" ? "启用供应商 " : "停用供应商 ") + id,
    };
  }

  if (action === "delete") {
    const res = await magpiePost("/api/providers/delete", { ids: [id] }, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "删除供应商失败" };
    return { ok: true, text: toToolText({ ok: true, message: "已删除供应商 " + id }), summary: "删除供应商 " + id };
  }

  return { ok: false, text: toToolText({ error: "未知 action：" + action }), summary: "参数错误" };
}

async function toolRouteGroup(args, ctx) {
  const action = String(args.action || "").trim();
  const id = String(args.id || "").trim();

  if (action === "list") {
    const res = await magpieGet("/api/groups", ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "读取路由组失败" };
    return { ok: true, text: toToolText(compactGroups(res.data)), summary: "列出路由组" };
  }

  if (action === "get") {
    if (!id) return { ok: false, text: toToolText({ error: "缺少路由组 id" }), summary: "缺少路由组 id" };
    const res = await magpieGet("/api/groups", ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "读取路由组失败" };
    const g = (res.data.groups || []).find((x) => x && x.id === id);
    if (!g) return { ok: false, text: toToolText({ error: "找不到路由组：" + id }), summary: "找不到路由组" };
    return { ok: true, text: toToolText({ group: g, models: compactGroups(res.data).models }, 16000), summary: "查看路由组 " + id };
  }

  if (action === "save") {
    const patch = args.group && typeof args.group === "object" ? { ...args.group } : {};
    const from = String(args.from || id || patch.id || "").trim();
    const res0 = await magpieGet("/api/groups", ctx);
    if (!res0.ok) return { ok: false, text: toToolText({ error: errText(res0) }), summary: "读取路由组失败" };
    const existing = from ? (res0.data.groups || []).find((x) => x && String(x.id).toLowerCase() === from.toLowerCase()) : null;
    let payload;
    if (existing) {
      payload = { ...existing, ...patch, id: String(patch.id || existing.id).trim() };
      if (id && !patch.id && from === existing.id) payload.id = existing.id;
    } else {
      payload = { ...patch, id: String(patch.id || id || "").trim(), name: patch.name || patch.id || id || "" };
      if (!payload.members) payload.members = [];
      if (!payload.id) return { ok: false, text: toToolText({ error: "新建路由组需要 id，例如 {id:'my-group', name:'我的组', members:[...], routing:'order'}" }), summary: "缺少路由组 id" };
    }
    if (Array.isArray(payload.members)) payload.members = payload.members.map((x) => String(x).trim()).filter(Boolean);
    const res = await magpiePost("/api/groups/save", payload, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res), status: res.status }), summary: "保存路由组失败" };
    const saved = (res.data && Array.isArray(res.data.groups) ? res.data.groups : []).find((x) => x && String(x.id).toLowerCase() === String(payload.id).toLowerCase());
    return {
      ok: true,
      text: toToolText({ ok: true, message: existing ? "路由组已保存" : "路由组已新建", group: saved || { id: payload.id, name: payload.name } }, 14000),
      summary: (existing ? "保存路由组 " : "新建路由组 ") + payload.id,
    };
  }

  if (action === "delete") {
    const ids = Array.isArray(args.ids) && args.ids.length ? args.ids.map(String) : id ? [id] : [];
    if (!ids.length) return { ok: false, text: toToolText({ error: "缺少要删除的路由组 id/ids" }), summary: "缺少路由组 id" };
    const res = await magpiePost("/api/groups/delete", { ids }, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "删除路由组失败" };
    return { ok: true, text: toToolText({ ok: true, message: "已删除路由组：" + ids.join("、") }), summary: "删除路由组 " + ids.join("、") };
  }

  if (action === "found" || action === "ofone") {
    const res = await magpiePost("/api/groups/" + action, { on: args.on !== false }, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "切换路由组选项失败" };
    return { ok: true, text: toToolText({ ok: true, found: res.data && res.data.found, ofOne: res.data && res.data.ofOne }), summary: (action === "found" ? "自动分组 " : "单供应商路由组 ") + (args.on !== false ? "开启" : "关闭") };
  }

  if (action === "arrange") {
    const order = Array.isArray(args.order) ? args.order.map(String) : [];
    if (!order.length) return { ok: false, text: toToolText({ error: "缺少 order（路由组 id 数组）" }), summary: "缺少 order" };
    const res = await magpiePost("/api/groups/arrange", { order }, ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "调整路由组顺序失败" };
    return { ok: true, text: toToolText({ ok: true, order }), summary: "调整路由组顺序" };
  }

  return { ok: false, text: toToolText({ error: "未知 action：" + action }), summary: "参数错误" };
}

async function toolGatewayKey(args, ctx) {
  const action = String(args.action || "").trim();
  const key = String(args.key || "").trim();
  const done = (res, okMsg) => {
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res), status: res.status }), summary: "网关密钥操作失败" };
    const out = { ok: true, message: okMsg };
    if (res.data && typeof res.data === "object") {
      if (Array.isArray(res.data.keys)) out.keys = compactKeys(res.data.keys);
      if (res.data.secret) out.secret = res.data.secret;
    }
    return { ok: true, text: toToolText(out, 14000), summary: okMsg };
  };

  if (action === "list") {
    const res = await magpieGet("/api/caller-keys", ctx);
    if (!res.ok) return { ok: false, text: toToolText({ error: errText(res) }), summary: "读取网关密钥失败" };
    return { ok: true, text: toToolText({ keys: compactKeys(res.data && res.data.keys) }), summary: "列出网关密钥" };
  }
  if (action === "add") {
    const name = String(args.name || "").trim() || "新密钥";
    const body = { name };
    if (typeof args.secret === "string" && args.secret.trim()) body.secret = args.secret.trim();
    const res = await magpiePost("/api/caller-keys/add-key", body, ctx);
    return done(res, "新建网关密钥 " + name);
  }
  if (!key) return { ok: false, text: toToolText({ error: "缺少网关密钥 id（key）" }), summary: "缺少 key" };

  if (action === "rename") {
    const name = String(args.name || "").trim();
    if (!name) return { ok: false, text: toToolText({ error: "缺少新名称 name" }), summary: "缺少名称" };
    return done(await magpiePost("/api/caller-keys/rename-key", { key, name }, ctx), "重命名网关密钥为 " + name);
  }
  if (action === "remove") return done(await magpiePost("/api/caller-keys/remove-key", { key }, ctx), "删除网关密钥");
  if (action === "on") return done(await magpiePost("/api/caller-keys/on-key", { key }, ctx), "启用网关密钥");
  if (action === "off") return done(await magpiePost("/api/caller-keys/off-key", { key }, ctx), "停用网关密钥");
  if (action === "models") {
    const models = Array.isArray(args.models) ? args.models.map(String).filter(Boolean) : [];
    return done(await magpiePost("/api/caller-keys/models-key", { key, models }, ctx), "更新网关密钥可用模型");
  }
  return { ok: false, text: toToolText({ error: "未知 action：" + action }), summary: "参数错误" };
}

async function toolOverview(ctx) {
  const [st, pv, gr, ck, us, pl] = await Promise.all([
    magpieGet("/api/state", ctx),
    magpieGet("/api/providers", ctx),
    magpieGet("/api/groups", ctx),
    magpieGet("/api/caller-keys", ctx),
    magpieGet("/api/usage?period=today", ctx),
    magpieGet("/api/plugins", ctx),
  ]);
  const failed = [st, pv, gr, ck].filter((r) => !r.ok).map((r) => r.error).filter(Boolean);
  if (failed.length) {
    return { ok: false, text: toToolText({ error: "读取 Magpie 失败：" + failed[0] }), summary: "读取 Magpie 概览失败" };
  }
  const state = st.data || {};
  const providers = (pv.data && pv.data.providers) || [];
  const groups = gr.data || {};
  const keys = (ck.data && ck.data.keys) || [];
  const out = {
    gateway: state.gateway || (pv.data && pv.data.gateway && pv.data.gateway.url) || "",
    gatewayMode: state.gatewayMode,
    servedModels: state.served,
    providers: providers.map((p) => pickProviderSummary(p, false)),
    routeGroups: (groups.groups || []).map((g) => ({ id: g.id, name: g.name, routing: g.routing || "", members: g.members || [] })),
    foundGroups: groups.found === true,
    ofOneGroups: groups.ofOne === true,
    gatewayKeys: keys.map((k) => ({ id: k.id, name: k.name, masked: k.masked, off: k.off === true })),
  };
  if (us.ok && us.data) {
    const u = us.data;
    out.usageToday = {
      calls: u.calls, errors: u.errors, input: u.input, output: u.output, cache_read: u.cache_read, cost: u.cost,
      topModels: (u.models || []).slice(0, 5).map((m) => ({ id: m.id || m.model, calls: m.calls, input: m.input, output: m.output, cost: m.cost })),
      topProviders: (u.providers || []).slice(0, 5).map((p) => ({ id: p.id || p.provider, calls: p.calls, errors: p.errors, cost: p.cost })),
    };
  }
  if (pl.ok && pl.data) {
    out.plugins = {
      installed: (pl.data.plugins || []).map((p) => ({ name: p.name || p.id || p.spec, spec: p.spec, version: p.version, off: p.off === true })),
    };
  }
  return { ok: true, text: toToolText(out, 20000), summary: "读取 Magpie 概览" };
}

// ---------------- 整体设置（/api/settings）读写 ----------------
// Magpie 前端的「设置」页用 POST /api/settings 保存偏好：服务端只认 prefsKeep 里的字段，
// 直接 POST {searchProvider: "..."} 这种只读/展示字段会被静默忽略。这里先读取当前设置，
// 用 prefsKeep 字段拼出请求体，再把用户/模型给的改动合并进去。
const PREFS_KEEP_KEYS = [
  "theme", "accent", "colorblind", "reduceMotion", "noBird", "lang", "tray", "dock", "dockWindow", "dockNever",
  "lightweight", "keepAwake", "keepAwakeDisplay", "noWSLAgents", "quitNoAsk", "restoreOnQuit", "proxy", "pluginProxy",
  "updateProxy", "updateSource", "sessionTerminal", "uiFont", "codeFont", "fallbackFont", "otel", "trayUsages",
  "redact", "redactPersonal", "redactKinds", "redactWords", "redactWordsAnyCase", "redactWordsWhole", "redactShape",
  "redactImagesOff", "redactImagesStrict", "codexWarmup", "claudeWarmup", "codexWarmAt", "claudeWarmAt", "codexWarmAts",
  "claudeWarmAts", "workbuddyCheckin", "traeCheckin", "minimaxCheckin", "qoderCheckin", "checkinAt", "noStats",
  "noUsageStats", "signInLinkOnly", "skillCheckOff", "replyModel", "noLoopGuard", "claudeLeanPrompt",
  "claudeNoExtraUsage", "claudeRegionHold", "claudeWaysOut", "claudePrintMode", "refusalRetries", "retryAfterCap",
  "keepHeldAfter", "retryCount", "retryCodes", "passCodes", "noUpdatePill", "whatsNew", "noWhatsNew", "noAutoUpdate",
  "updateEvery", "autoRestart", "noAutoDownload", "updateChannel", "trayUsage", "trayUsageEvery", "trayNoLogos",
  "trayAnthropicMark", "trayNoBird", "trayNoNumber", "trayNoActivity", "trayPace", "trayNoCost", "trayWindows",
  "vision", "visionEffort", "searcherEffort", "imageGen", "videoGen", "speechToText", "textToSpeech", "imageTimeout",
  "classifyTimeout", "searcher", "searchFirst", "currency", "totalCurrency", "trayCurrency", "chineseUnits", "inUncached",
  "cardHide", "cardColumns", "dayStart", "usageAlert", "balanceAlert", "resetReminder", "turnDoneAlert", "maskAlert",
  "checkinAlertOff",
];

// 把模型/用户写的搜索代搜设置解析成 Magpie 的 searcher 值（模型 id）。
// 支持：模型 id、供应商 · 模型名、模型名 · 供应商、"供应商 · its web search"、off、空（自动）。
export function resolveSearcherValue(value, settings) {
  const raw = String(value === undefined || value === null ? "" : value).trim();
  if (!raw) return "";
  if (raw === "off") return "off";
  const choices = Array.isArray(settings && settings.searchChoices) ? settings.searchChoices : [];
  if (!choices.length) return raw;
  const norm = (x) => String(x || "").trim().toLowerCase();
  // 1) 直接是 id / provider/@search / provider/small
  for (const c of choices) {
    if (!c) continue;
    if (raw === c.id) return raw;
    if (raw === c.id + "/@search") return raw;
    if (c.small && raw === c.id + "/" + c.small) return raw;
    for (const m of Array.isArray(c.models) ? c.models : []) {
      if (m && raw === m.id) return raw;
    }
  }
  const parts = raw.split(/\s*[·•|]\s*/).map((x) => x.trim()).filter(Boolean);
  // 2) "供应商 · its web search" / "its web search"
  if (parts.length === 1 && /its web search|自带搜索|自带网页搜索/i.test(parts[0])) {
    for (const c of choices) {
      if (!c) continue;
      if (c.service || c.search) return c.service ? c.id : c.id + "/@search";
    }
  }
  if (parts.length === 2 && /its web search|自带搜索|自带网页搜索/i.test(parts[1])) {
    const c = choices.find((x) => x && x.name === parts[0]);
    if (c) return c.service ? c.id : c.search ? c.id + "/@search" : c.id;
  }
  // 3) 供应商名 + 模型名（顺序任意）
  if (parts.length === 2) {
    for (const c of choices) {
      if (!c) continue;
      const models = Array.isArray(c.models) ? c.models : [];
      for (const m of models) {
        if (!m) continue;
        if ((m.name === parts[0] && c.name === parts[1]) || (m.name === parts[1] && c.name === parts[0])) return m.id;
      }
      const smallName = c.smallName || c.small;
      if (smallName && ((smallName === parts[0] && c.name === parts[1]) || (smallName === parts[1] && c.name === parts[0]))) {
        return c.small ? c.id + "/" + c.small : c.id;
      }
    }
  }
  // 4) 忽略大小写的模型名 / 模型 id / 供应商名
  const lc = norm(raw);
  const hitModels = [];
  for (const c of choices) {
    if (!c) continue;
    for (const m of Array.isArray(c.models) ? c.models : []) {
      if (!m) continue;
      if (norm(m.id) === lc || norm(m.name) === lc) hitModels.push(m.id);
    }
  }
  if (hitModels.length === 1) return hitModels[0];
  if (hitModels.length > 1) {
    // 同名模型在多个供应商都有：优先 Google/第一个 choice 里的
    return hitModels[0];
  }
  for (const c of choices) {
    if (c && norm(c.name) === lc) return c.small ? c.id + "/" + c.small : c.id;
  }
  // 5) 包含式匹配（"Gemini 3.5 Flash Lite" 等省略供应商的写法）
  for (const c of choices) {
    if (!c) continue;
    for (const m of Array.isArray(c.models) ? c.models : []) {
      if (!m) continue;
      if (norm(m.name) && (lc.includes(norm(m.name)) || norm(m.name).includes(lc))) return m.id;
    }
  }
  return "";
}

async function toolWriteSettings(args, ctx) {
  const rawBody = args && args.body && typeof args.body === "object" && !Array.isArray(args.body) ? { ...args.body } : {};
  const curRes = await magpieGet("/api/settings", { signal: ctx.signal });
  if (!curRes.ok) return { ok: false, text: toToolText({ error: "读取当前设置失败：" + errText(curRes) }), summary: "读取设置失败" };
  const cur = curRes.data && typeof curRes.data === "object" ? curRes.data : {};
  const patch = {};
  for (const [k, v] of Object.entries(rawBody)) {
    if (v !== undefined) patch[k] = v;
  }
  // searchProvider 是 Magpie 的只读展示字段（如 "Google Gemini · Gemini 3.5 Flash Lite"），
  // 真正要保存的是 searcher（模型 id）。模型常把两者搞混，这里自动转换。
  if (patch.searchProvider !== undefined) {
    const resolved = resolveSearcherValue(patch.searchProvider, cur);
    delete patch.searchProvider;
    if (patch.searcher === undefined) {
      if (!resolved) {
        return {
          ok: false,
          text: toToolText({
            error: "无法把 searchProvider 的值解析成 Magpie 的 searcher 模型 id：" + String(rawBody.searchProvider),
            hint: "searchProvider 是只读展示字段；请用 searcher 传模型 id（例如 google/models/gemini-3.5-flash-lite）或“供应商 · 模型名”。当前可选搜索模型见 GET /api/settings 的 searchChoices。",
          }),
          summary: "searchProvider 参数无效",
        };
      }
      patch.searcher = resolved;
    }
  }
  if (patch.searcher !== undefined) {
    const rawVal = String(patch.searcher === null ? "" : patch.searcher).trim();
    if (!rawVal || rawVal === "off") patch.searcher = rawVal;
    else {
      const resolved = resolveSearcherValue(rawVal, cur);
      if (!resolved) {
        return {
          ok: false,
          text: toToolText({
            error: "找不到对应的搜索模型：" + rawVal,
            hint: "searcher 需要模型 id（例如 google/models/gemini-3.5-flash-lite），可先 GET /api/settings 查看 searchChoices 里的可选模型；留空表示自动，off 表示关闭。",
          }),
          summary: "searcher 参数无效",
        };
      }
      patch.searcher = resolved;
    }
  }
  const payload = {};
  for (const k of PREFS_KEEP_KEYS) if (cur[k] !== undefined) payload[k] = cur[k];
  const applied = [];
  const ignored = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === "clockZone") {
      if (typeof v === "string" && v.trim()) payload.clockZone = v.trim();
      continue;
    }
    if (PREFS_KEEP_KEYS.includes(k)) {
      payload[k] = v;
      applied.push(k);
    } else if (k !== "searchProvider") {
      ignored.push(k);
    }
  }
  const res = await magpiePost("/api/settings", payload, { signal: ctx.signal });
  if (!res.ok) return { ok: false, text: toToolText({ error: errText(res), status: res.status }), summary: "保存设置失败" };
  const ns = res.data && typeof res.data === "object" && res.data.settings && typeof res.data.settings === "object" ? res.data.settings : res.data && typeof res.data === "object" ? res.data : {};
  const changed = [];
  for (const k of applied) {
    if (JSON.stringify(ns[k]) !== JSON.stringify(cur[k])) changed.push(k);
  }
  const out = {
    ok: true,
    message: changed.length ? "设置已保存：" + changed.join("、") : applied.length ? "已提交保存，但设置没有发生变化" : "没有可保存的字段",
    changed,
    searcher: ns.searcher !== undefined ? ns.searcher : cur.searcher,
    searchProvider: ns.searchProvider !== undefined ? ns.searchProvider : cur.searchProvider,
  };
  if (ignored.length) out.ignored = ignored;
  if (applied.length) {
    out.values = {};
    for (const k of applied) if (k in ns) out.values[k] = ns[k];
  }
  return { ok: true, text: toToolText(out), summary: changed.length ? "保存设置：" + changed.join("、") : "保存 Magpie 设置" };
}

export async function executeMagpieTool(name, args, ctx = {}) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  try {
    if (name === "magpie_overview") return await toolOverview(ctx);
    if (name === "magpie_read") {
      const path = String(a.path || "").trim();
      if (!path) return { ok: false, text: toToolText({ error: "缺少 path" }), summary: "缺少 path" };
      const res = await magpieGet(path, { query: a.query, signal: ctx.signal });
      if (!res.ok) {
        return { ok: false, text: toToolText({ ok: false, status: res.status, error: errText(res) }), summary: "读取失败 " + normalizeApiPath(path).split("?")[0] };
      }
      const p = normalizeApiPath(path).split("?")[0];
      return { ok: true, text: toToolText(compactRead(p, res.data)), summary: "GET " + normalizeApiPath(path) };
    }
    if (name === "magpie_write") {
      const path = String(a.path || "").trim();
      if (!path) return { ok: false, text: toToolText({ error: "缺少 path" }), summary: "缺少 path" };
      const norm = normalizeApiPath(path);
      if (norm.split("?")[0] === "/api/settings") return await toolWriteSettings(a, ctx);
      const body = a.body && typeof a.body === "object" ? a.body : {};
      const res = await magpiePost(path, body, { signal: ctx.signal });
      if (!res.ok) return { ok: false, text: toToolText({ ok: false, status: res.status, error: errText(res) }), summary: "POST 失败 " + norm.split("?")[0] };
      return { ok: true, text: toToolText({ ok: true, result: compactRead(norm.split("?")[0], res.data) }), summary: "POST " + norm.split("?")[0] };
    }
    if (name === "magpie_provider") return await toolProvider(a, ctx);
    if (name === "magpie_route_group") return await toolRouteGroup(a, ctx);
    if (name === "magpie_gateway_key") return await toolGatewayKey(a, ctx);
    return { ok: false, text: toToolText({ error: "未知工具：" + name }), summary: "未知工具" };
  } catch (err) {
    return { ok: false, text: toToolText({ error: (err && err.message) || String(err) }), summary: "工具执行异常" };
  }
}

export function toolInputForModel(name, args) {
  // 用于校验：只暴露给我们的 6 个工具
  return MAGPIE_TOOLS.some((t) => t.function && t.function.name === name);
}