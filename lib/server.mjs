// magpie-chat-panel 的本地服务：
//   - 托管聊天界面 ui/（index.html / app.js / style.css / theme.js / icon.svg）
//   - 提供 /api/*：模型与供应商列表、设置、聊天窗口（会话）的增删改查、流式对话
//   - 数据存在 magpie 的配置目录下：<configDir>/chat-panel/
// 只用 node 内置模块，不装依赖。

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatCompletions, configDir, gatewayURL, listModels } from "./gateway.mjs";
import { MAGPIE_TOOLS, MAX_TOOL_RESULT_CHARS, buildSnapshot, buildSystemPrompt, executeMagpieTool, webStatus } from "./magpie.mjs";
import { aivsChat, aivsHealth, buildAivsPrompt, isAivsModel } from "./aivs.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_DIR = join(here, "..", "ui");
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const MAX_MESSAGES = 400;
const MAX_MESSAGE_CHARS = 400000;
const MAX_TOOL_ROUNDS = 8;
const MAX_TOOL_CALLS_PER_ROUND = 12;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const AUDIO_FILE_RE = /^[a-f0-9]{32}\.mp3$/;
const inflight = new Map(); // requestId -> AbortController
const ACCESS_TOKEN = randomBytes(24).toString("hex");
let modelsCache = { at: 0, data: null };

let DATA_DIR = "";
let CONV_DIR = "";
let SETTINGS_FILE = "";
let AUDIO_DIR = "";

function initStore() {
  DATA_DIR = join(configDir(), "chat-panel");
  CONV_DIR = join(DATA_DIR, "conversations");
  SETTINGS_FILE = join(DATA_DIR, "settings.json");
  AUDIO_DIR = join(DATA_DIR, "audio");
  if (!existsSync(CONV_DIR)) mkdirSync(CONV_DIR, { recursive: true });
  if (!existsSync(AUDIO_DIR)) mkdirSync(AUDIO_DIR, { recursive: true, mode: 0o700 });
}

// ---------------- 文件读写 ----------------

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonFile(file, value) {
  const tmp = file + "." + process.pid + "." + randomBytes(3).toString("hex") + ".tmp";
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

// ---------------- 设置 ----------------

const DEFAULT_SETTINGS = { provider: "", model: "", system: "", lastModels: {}, magpieTools: true, voiceAutoplay: false };

function cleanSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const lastModels = {};
  if (s.lastModels && typeof s.lastModels === "object" && !Array.isArray(s.lastModels)) {
    for (const [k, v] of Object.entries(s.lastModels)) {
      if (typeof k === "string" && typeof v === "string" && k && v) lastModels[k.slice(0, 80)] = v.slice(0, 200);
    }
  }
  return {
    provider: String(s.provider || "").slice(0, 80),
    model: String(s.model || "").slice(0, 200),
    system: String(s.system || "").slice(0, 8000),
    lastModels,
    magpieTools: s.magpieTools !== false,
    voiceAutoplay: s.voiceAutoplay === true,
  };
}

function loadSettings() {
  return cleanSettings(readJsonFile(SETTINGS_FILE, {}));
}

function saveSettings(patch) {
  const next = cleanSettings({ ...loadSettings(), ...(patch && typeof patch === "object" ? patch : {}) });
  writeJsonFile(SETTINGS_FILE, next);
  return next;
}

// ---------------- 聊天窗口（会话） ----------------

function safeId(id) {
  const s = String(id || "").trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : "";
}

function convFile(id) {
  const safe = safeId(id);
  return safe ? join(CONV_DIR, safe + ".json") : "";
}

function cleanToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const t of raw.slice(0, 40)) {
    if (!t || typeof t !== "object") continue;
    const name = String(t.name || "").trim().slice(0, 80);
    if (!name) continue;
    let id = String(t.id || "").trim().replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
    if (!id) id = "call_" + randomBytes(4).toString("hex");
    let args = t.args && typeof t.args === "object" && !Array.isArray(t.args) ? t.args : {};
    try {
      const encoded = JSON.stringify(args);
      if (encoded.length > 12000) args = { _truncated: encoded.slice(0, 12000) };
    } catch {
      args = {};
    }
    const result = typeof t.result === "string" ? t.result.slice(0, MAX_TOOL_RESULT_CHARS) : "";
    out.push({ id, name, args, result, error: t.error === true });
  }
  return out;
}

function cleanAudioRef(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const file = typeof raw.file === "string" ? raw.file : "";
  if (!AUDIO_FILE_RE.test(file)) return null;
  return { file, mime: "audio/mpeg" };
}

function cleanMessages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const m of raw.slice(-MAX_MESSAGES)) {
    if (!m || typeof m !== "object") continue;
    const role = m.role === "assistant" ? "assistant" : m.role === "user" ? "user" : "";
    if (!role) continue;
    const content = typeof m.content === "string" ? m.content.slice(0, MAX_MESSAGE_CHARS) : "";
    const reasoning = typeof m.reasoning === "string" ? m.reasoning.slice(0, MAX_MESSAGE_CHARS) : "";
    const error = typeof m.error === "string" ? m.error.slice(0, 4000) : "";
    const tools = role === "assistant" ? cleanToolCalls(m.tools) : [];
    const audio = role === "assistant" ? cleanAudioRef(m.audio) : null;
    // 空的助手占位（还没吐出内容就被中断/丢弃）不落盘；用户消息为空壳的也跳过
    if (!content.trim() && !reasoning.trim() && !tools.length) continue;
    const item = { role, content };
    if (reasoning) item.reasoning = reasoning;
    if (tools.length) item.tools = tools;
    if (error) item.error = error;
    if (audio) item.audio = audio;
    if (typeof m.model === "string" && m.model) item.model = m.model.slice(0, 200);
    if (Number.isFinite(Number(m.ts))) item.ts = Number(m.ts);
    out.push(item);
  }
  return out;
}

function firstUserLine(messages) {
  const u = messages.find((m) => m.role === "user" && m.content && m.content.trim());
  if (!u) return "";
  return u.content.replace(/\s+/g, " ").trim().slice(0, 40);
}

function deriveTitle(title, messages) {
  const t = String(title || "").replace(/\s+/g, " ").trim();
  if (t && t !== "新会话" && t !== "新对话" && t !== "New chat") return t.slice(0, 80);
  return firstUserLine(messages) || "新会话";
}

function normalizeConversation(c) {
  return {
    id: safeId(c.id),
    title: String(c.title || "新会话").slice(0, 80),
    provider: String(c.provider || "").slice(0, 80),
    model: String(c.model || "").slice(0, 200),
    messages: cleanMessages(c.messages),
    created: Number(c.created) || Date.now(),
    updated: Number(c.updated) || Date.now(),
  };
}

function getConversation(id) {
  const p = convFile(id);
  if (!p) return null;
  const c = readJsonFile(p, null);
  return c && typeof c === "object" ? normalizeConversation(c) : null;
}

function listConversations() {
  let files = [];
  try {
    files = readdirSync(CONV_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    files = [];
  }
  const items = [];
  for (const f of files) {
    const c = readJsonFile(join(CONV_DIR, f), null);
    if (!c || typeof c !== "object") continue;
    const norm = normalizeConversation(c);
    if (!norm.id) continue;
    const last = norm.messages[norm.messages.length - 1];
    items.push({
      id: norm.id,
      title: norm.title,
      provider: norm.provider,
      model: norm.model,
      created: norm.created,
      updated: norm.updated,
      count: norm.messages.length,
      preview: last ? String(last.content || "").replace(/\s+/g, " ").trim().slice(0, 80) : "",
    });
  }
  items.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return items;
}

function saveConversation(input) {
  const rawId = input.id !== undefined && input.id !== null && input.id !== "" ? safeId(input.id) : "";
  if (input.id && !rawId) throw Object.assign(new Error("会话 id 不合法"), { status: 400 });
  const id = rawId || "c_" + Date.now().toString(36) + randomBytes(4).toString("hex");
  const prev = rawId ? getConversation(rawId) : null;
  const messages = cleanMessages(input.messages);
  const now = Date.now();
  const conv = {
    id,
    title: deriveTitle(input.title !== undefined ? input.title : prev?.title, messages),
    provider: String(input.provider !== undefined ? input.provider : prev?.provider || "").slice(0, 80),
    model: String(input.model !== undefined ? input.model : prev?.model || "").slice(0, 200),
    messages,
    created: prev?.created || (Number(input.created) || now),
    updated: now,
  };
  writeJsonFile(convFile(id), conv);
  return conv;
}

// ---------------- HTTP 小工具 ----------------

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  res.setHeader("Access-Control-Allow-Origin", origin === "null" ? "null" : origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Chat-Token");
  res.setHeader("Access-Control-Max-Age", "600");
}

function tokenMatches(candidate) {
  if (typeof candidate !== "string" || !candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(ACCESS_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requestHasToken(req, url, allowQuery = false) {
  const header = req.headers["x-chat-token"];
  if (tokenMatches(Array.isArray(header) ? header[0] : header)) return true;
  return allowQuery && tokenMatches(url.searchParams.get("token") || "");
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("请求体过大"), { status: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (!buf.length) return resolve({});
      try {
        resolve(JSON.parse(buf.toString("utf8")));
      } catch {
        reject(Object.assign(new Error("JSON 格式错误"), { status: 400 }));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

function serveFile(res, file, contentType) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": buf.length,
  });
  res.end(buf);
}

function serveHtml(res) {
  let template;
  try {
    template = readFileSync(join(UI_DIR, "index.html"), "utf8");
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  const html = template.replaceAll("__CHAT_TOKEN__", ACCESS_TOKEN);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
}

function serveAudio(req, res, file) {
  if (!AUDIO_FILE_RE.test(file)) return sendJson(res, 404, { error: "not found" });
  const full = join(AUDIO_DIR, file);
  let stat;
  try { stat = statSync(full); } catch { return sendJson(res, 404, { error: "not found" }); }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AUDIO_BYTES) return sendJson(res, 404, { error: "not found" });
  let buf;
  try { buf = readFileSync(full); } catch { return sendJson(res, 404, { error: "not found" }); }
  const headers = {
    "Content-Type": "audio/mpeg",
    "Cache-Control": "private, max-age=86400",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };
  const range = req.headers.range;
  if (typeof range === "string") {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match) {
      let start = match[1] === "" ? NaN : Number(match[1]);
      let end = match[2] === "" ? NaN : Number(match[2]);
      if (match[1] === "") {
        const suffix = Number(match[2]);
        start = Number.isFinite(suffix) && suffix > 0 ? Math.max(0, buf.length - suffix) : NaN;
        end = buf.length - 1;
      } else if (!Number.isFinite(end)) {
        end = buf.length - 1;
      }
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && start < buf.length) {
        end = Math.min(end, buf.length - 1);
        const chunk = buf.subarray(start, end + 1);
        res.writeHead(206, {
          ...headers,
          "Content-Range": `bytes ${start}-${end}/${buf.length}`,
          "Content-Length": chunk.length,
        });
        res.end(req.method === "HEAD" ? undefined : chunk);
        return;
      }
      res.writeHead(416, { "Content-Range": `bytes */${buf.length}` });
      res.end();
      return;
    }
  }
  res.writeHead(200, { ...headers, "Content-Length": buf.length });
  res.end(req.method === "HEAD" ? undefined : buf);
}

function sseWrite(res, obj) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write("data: " + JSON.stringify(obj) + "\n\n");
  } catch {
    /* 连接已断，忽略 */
  }
}

function textOf(v) {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v.map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : "")).join("");
  }
  return "";
}

// ---------------- 请求处理 ----------------

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/theme.js": ["theme.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};

async function handle(req, res) {
  const origin = req.headers.origin;
  if (origin && origin !== "null" && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
    return sendJson(res, 403, { error: "forbidden origin" });
  }
  if (req.method === "OPTIONS") {
    setCorsHeaders(req, res);
    res.writeHead(204);
    res.end();
    return;
  }
  let url;
  try {
    url = new URL(req.url || "/", "http://127.0.0.1");
  } catch {
    return sendJson(res, 400, { error: "bad url" });
  }
  const path = url.pathname;
  const method = req.method || "GET";

  if (method === "GET" || method === "HEAD") {
    if (path === "/" || path === "/index.html") return serveHtml(res);
    const hit = STATIC[path];
    if (hit) return serveFile(res, join(UI_DIR, hit[0]), hit[1]);
    if (path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === "/api/health") {
      return sendJson(res, 200, { ok: true, version: VERSION });
    }
  }
  if (path.startsWith("/api/")) {
    setCorsHeaders(req, res);
    if (method === "GET" || method === "HEAD") {
      const audioMatch = /^\/api\/audio\/([a-f0-9]{32}\.mp3)$/.exec(path);
      if (audioMatch) {
        if (!requestHasToken(req, url, true)) return sendJson(res, 403, { error: "unauthorized" });
        return serveAudio(req, res, audioMatch[1]);
      }
    }
    if (!requestHasToken(req, url, false)) return sendJson(res, 403, { error: "unauthorized" });
    return handleApi(req, res, path, method);
  }
  return sendJson(res, 404, { error: "not found" });
}

async function handleApi(req, res, path, method) {
  try {
    if (path === "/api/bootstrap" && method === "GET") {
      const settings = loadSettings();
      let models = [];
      let providers = [];
      let gatewayError = "";
      try {
        const got = await listModels();
        models = got.models;
        providers = got.providers;
        modelsCache = { at: Date.now(), data: got };
      } catch (err) {
        gatewayError = err?.message || String(err);
      }
      return sendJson(res, 200, {
        version: VERSION,
        settings,
        providers,
        models,
        gatewayError,
        voice: { autoplay: settings.voiceAutoplay === true, aivs: await aivsHealth() },
        conversations: listConversations(),
      });
    }

    if (path === "/api/models" && method === "GET") {
      try {
        const got = await listModels();
        modelsCache = { at: Date.now(), data: got };
        return sendJson(res, 200, { providers: got.providers, models: got.models, gatewayError: "" });
      } catch (err) {
        return sendJson(res, 200, { providers: [], models: [], gatewayError: err?.message || String(err) });
      }
    }

    if (path === "/api/settings" && method === "GET") return sendJson(res, 200, loadSettings());
    if (path === "/api/settings" && method === "POST") {
      const body = await readBody(req, 256 * 1024);
      return sendJson(res, 200, saveSettings(body));
    }

    if (path === "/api/conversations" && method === "GET") {
      return sendJson(res, 200, { items: listConversations() });
    }
    if (path === "/api/conversations" && method === "POST") {
      const body = await readBody(req, 8 * 1024 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { error: "请求体不合法" });
      const conv = saveConversation(body);
      return sendJson(res, 200, conv);
    }

    const m = /^\/api\/conversations\/([^/]+)$/.exec(path);
    if (m) {
      let rawId = m[1];
      try { rawId = decodeURIComponent(rawId); } catch { /* 原样 */ }
      const id = safeId(rawId);
      if (!id) return sendJson(res, 404, { error: "not found" });
      if (method === "GET") {
        const conv = getConversation(id);
        return conv ? sendJson(res, 200, conv) : sendJson(res, 404, { error: "not found" });
      }
      if (method === "PATCH") {
        const conv = getConversation(id);
        if (!conv) return sendJson(res, 404, { error: "not found" });
        const body = await readBody(req, 64 * 1024);
        if (typeof body.title === "string" && body.title.replace(/\s+/g, " ").trim()) {
          conv.title = body.title.replace(/\s+/g, " ").trim().slice(0, 80);
        }
        conv.updated = Date.now();
        writeJsonFile(convFile(id), conv);
        return sendJson(res, 200, conv);
      }
      if (method === "DELETE") {
        const conv = getConversation(id);
        const p = convFile(id);
        if (existsSync(p)) rmSync(p, { force: true });
        if (conv) {
          for (const msg of conv.messages) {
            const file = msg && msg.audio && typeof msg.audio.file === "string" ? msg.audio.file : "";
            if (AUDIO_FILE_RE.test(file)) {
              try { rmSync(join(AUDIO_DIR, file), { force: true }); } catch { /* ignore */ }
            }
          }
        }
        return sendJson(res, 200, { ok: true });
      }
    }

    if (path === "/api/chat/stop" && method === "POST") {
      const body = await readBody(req, 16 * 1024);
      const ac = inflight.get(String(body.id || ""));
      if (ac) ac.abort(new Error("stop"));
      return sendJson(res, 200, { ok: !!ac });
    }

    if (path === "/api/chat" && method === "POST") return await handleChat(req, res);
  } catch (err) {
    if (!res.headersSent) return sendJson(res, Number(err?.status) || 500, { error: err?.message || String(err) });
    try { res.end(); } catch { /* ignore */ }
    return;
  }
  return sendJson(res, 404, { error: "not found" });
}

// ---------------- 对话：带 Magpie 工具的 agent loop ----------------

function buildGatewayMessages(rawMessages, system) {
  const out = [];
  if (system) out.push({ role: "system", content: system });
  if (Array.isArray(rawMessages)) {
    for (const m of rawMessages) {
      if (!m || typeof m !== "object") continue;
      if (m.role === "user") {
        const content = textOf(m.content);
        if (content.trim()) out.push({ role: "user", content });
        continue;
      }
      if (m.role !== "assistant") continue;
      const content = typeof m.content === "string" ? m.content : "";
      const tools = Array.isArray(m.tools) ? m.tools.filter((t) => t && typeof t === "object" && t.name) : [];
      if (!content.trim() && !tools.length) continue;
      if (tools.length) {
        const calls = tools.map((t) => ({
          id: String(t.id || "call_" + randomBytes(4).toString("hex")),
          type: "function",
          function: {
            name: String(t.name),
            arguments: JSON.stringify(t.args && typeof t.args === "object" && !(t.args instanceof Array) ? t.args : {}),
          },
        }));
        out.push({ role: "assistant", content: null, tool_calls: calls });
        for (let i = 0; i < tools.length; i++) {
          const result = typeof tools[i].result === "string" ? tools[i].result : "";
          out.push({ role: "tool", tool_call_id: calls[i].id, content: result || (tools[i].error ? "工具执行失败" : "") });
        }
        if (content.trim()) out.push({ role: "assistant", content });
      } else {
        out.push({ role: "assistant", content });
      }
    }
  }
  return out;
}

async function consumeStream(upstream, onPayload) {
  const reader = upstream.body && upstream.body.getReader ? upstream.body.getReader() : null;
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  const feed = (chunk) => {
    buffer += String(chunk || "").replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const payload = block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n")
        .trim();
      if (payload) onPayload(payload);
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    feed(decoder.decode(value, { stream: true }));
  }
  feed(decoder.decode());
  const tail = buffer.trim();
  if (tail) {
    const payload = tail
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("\n")
      .trim();
    if (payload) onPayload(payload);
  }
}

function addToolDelta(map, tc) {
  if (!tc || typeof tc !== "object") return;
  const idx = Number.isInteger(tc.index) ? tc.index : map.size;
  let acc = map.get(idx);
  if (!acc) {
    acc = { id: "", name: "", args: "" };
    map.set(idx, acc);
  }
  if (typeof tc.id === "string" && tc.id && !acc.id) acc.id = tc.id;
  const fn = tc.function && typeof tc.function === "object" ? tc.function : {};
  if (typeof fn.name === "string" && fn.name) {
    if (!acc.name) acc.name = fn.name;
    else if (acc.name === fn.name || acc.name.endsWith(fn.name)) { /* 重复的完整名字，忽略 */ }
    else if (fn.name.startsWith(acc.name)) acc.name = fn.name;
    else acc.name += fn.name;
  }
  if (typeof fn.arguments === "string" && fn.arguments) acc.args += fn.arguments;
}

function addUsage(total, u) {
  if (!u || typeof u !== "object") return;
  for (const k of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    const n = Number(u[k]);
    if (Number.isFinite(n) && n > 0) total[k] = (Number(total[k]) || 0) + n;
  }
}

async function cachedModelList() {
  if (modelsCache.data && Date.now() - modelsCache.at < 15000) return modelsCache.data;
  const got = await listModels();
  modelsCache = { at: Date.now(), data: got };
  return got;
}

async function modelSupportsTools(model) {
  if (isAivsModel(model)) return false;
  try {
    const got = await cachedModelList();
    const info = (Array.isArray(got.models) ? got.models : []).find((m) => m && m.id === model);
    if (info && info.toolCall === false) return false;
  } catch {
    /* 模型列表失败时按原行为尝试工具，失败后可重试 */
  }
  return true;
}

async function handleChat(req, res) {
  const body = await readBody(req, 8 * 1024 * 1024);
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) return sendJson(res, 400, { error: "缺少 model" });

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  if (!rawMessages.some((m) => m && m.role === "user" && textOf(m.content).trim())) {
    return sendJson(res, 400, { error: "缺少用户消息" });
  }
  const settings = loadSettings();
  const aivsModel = isAivsModel(model);
  if (aivsModel && await aivsHealth()) {
    return await handleAivsChat(req, res, body, model, { settings, rawMessages });
  }
  const supportsTools = await modelSupportsTools(model);
  const toolsAllowed = supportsTools && (body.tools === undefined ? settings.magpieTools !== false : body.tools !== false);
  const userSystem = typeof body.system === "string" ? body.system.trim() : (settings.system || "").trim();
  const system = toolsAllowed ? buildSystemPrompt(userSystem, await buildSnapshot()) : userSystem;
  const gatewayMessages = buildGatewayMessages(rawMessages, system);

  const baseUpstream = {
    model,
    stream: true,
    stream_options: { include_usage: true },
  };
  const effort = typeof body.reasoningEffort === "string" ? body.reasoningEffort.trim() : "";
  if (effort) baseUpstream.reasoning_effort = effort;
  if (Number.isFinite(Number(body.temperature))) {
    const t = Number(body.temperature);
    if (t >= 0 && t <= 2) baseUpstream.temperature = t;
  }
  if (Number.isFinite(Number(body.maxTokens))) {
    const n = Math.floor(Number(body.maxTokens));
    if (n > 0) baseUpstream.max_tokens = n;
  }

  const requestId = typeof body.id === "string" ? body.id.slice(0, 80) : "";
  const ac = new AbortController();
  if (requestId) inflight.set(requestId, ac);
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      ac.abort(new Error("client closed"));
    }
  });

  const started = Date.now();
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  sseWrite(res, { type: "start", model, at: started, tools: toolsAllowed, voice: false });

  const totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let finishReason = null;
  let stopped = false;
  let toolRounds = 0;
  let noTools = false;
  let attempts = 0;
  let usedTool = false;

  try {
    while (true) {
      if (ac.signal.aborted) {
        stopped = true;
        break;
      }
      const allowTools = toolsAllowed && !noTools && toolRounds < MAX_TOOL_ROUNDS;
      const upstreamBody = { ...baseUpstream, messages: gatewayMessages };
      if (allowTools) {
        upstreamBody.tools = MAGPIE_TOOLS;
        upstreamBody.tool_choice = "auto";
      }
      let upstream;
      try {
        upstream = await chatCompletions(upstreamBody, ac.signal);
      } catch (err) {
        if (ac.signal.aborted) {
          stopped = true;
          break;
        }
        const msg = err?.message || String(err);
        if (allowTools && attempts === 0 && err && err.status === 400 && /tool|function/i.test(msg)) {
          attempts++;
          noTools = true;
          sseWrite(res, { type: "notice", message: "当前模型或供应商不支持工具调用，已切换为普通聊天。" });
          continue;
        }
        throw err;
      }
      attempts++;

      const toolAcc = new Map();
      let roundContent = "";
      let roundFinish = null;
      try {
        await consumeStream(upstream, (payload) => {
          if (!payload || payload === "[DONE]") return;
          let json;
          try {
            json = JSON.parse(payload);
          } catch {
            return;
          }
          if (json && json.error) {
            const em = json.error?.message || (typeof json.error === "string" ? json.error : "上游返回错误");
            throw new Error(String(em));
          }
          const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
          const delta = choice?.delta || {};
          const rtext = textOf(delta.reasoning_content) || textOf(delta.reasoning);
          if (rtext) sseWrite(res, { type: "reasoning", text: rtext });
          const ctext = textOf(delta.content);
          if (ctext) {
            roundContent += ctext;
            sseWrite(res, { type: "delta", text: ctext });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) addToolDelta(toolAcc, tc);
          }
          if (choice && choice.finish_reason) roundFinish = String(choice.finish_reason);
          if (json?.usage && typeof json.usage === "object") {
            addUsage(totalUsage, json.usage);
            sseWrite(res, { type: "usage", usage: totalUsage });
          }
        });
      } catch (err) {
        if (ac.signal.aborted) {
          stopped = true;
          break;
        }
        throw err;
      }

      if (roundFinish) finishReason = roundFinish;
      const calls = [...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c]) => c)
        .filter((c) => c.name && c.name.trim());

      if (calls.length && !allowTools) {
        sseWrite(res, { type: "notice", message: "已达到单次回复的工具调用上限，模型还想继续调用工具，但没有生成最终回答。可以回复「继续」让它接着做。" });
      }

      if (calls.length && allowTools) {
        usedTool = true;
        toolRounds++;
        const usedIds = new Set();
        for (const c of calls) {
          c.name = c.name.trim().slice(0, 80);
          if (!c.id) c.id = "call_" + randomBytes(6).toString("hex");
          while (usedIds.has(c.id)) c.id = "call_" + randomBytes(6).toString("hex");
          usedIds.add(c.id);
        }
        gatewayMessages.push({
          role: "assistant",
          content: roundContent.trim() ? roundContent : null,
          tool_calls: calls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: c.args && c.args.trim() ? c.args : "{}" },
          })),
        });
        for (const c of calls.slice(0, MAX_TOOL_CALLS_PER_ROUND)) {
          if (ac.signal.aborted) break;
          let parsedArgs = {};
          let parseErr = "";
          try {
            const raw = c.args && c.args.trim() ? c.args : "{}";
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedArgs = parsed;
            else parseErr = "工具参数必须是 JSON 对象";
          } catch (e) {
            parseErr = "工具参数不是合法 JSON：" + (e?.message || e);
          }
          sseWrite(res, { type: "tool_start", id: c.id, name: c.name, args: parsedArgs });
          let outcome;
          if (parseErr) {
            outcome = { ok: false, text: JSON.stringify({ error: parseErr }), summary: "参数错误" };
          } else {
            outcome = await executeMagpieTool(c.name, parsedArgs, { signal: ac.signal });
          }
          if (ac.signal.aborted) break;
          const resultText = String(outcome && outcome.text !== undefined ? outcome.text : "").slice(0, MAX_TOOL_RESULT_CHARS);
          const ok = !!(outcome && outcome.ok !== false);
          sseWrite(res, { type: "tool_result", id: c.id, ok, summary: (outcome && outcome.summary) || "", result: resultText });
          gatewayMessages.push({ role: "tool", tool_call_id: c.id, content: resultText || (ok ? "(空)" : "(工具执行失败)") });
        }
        // 超出单轮上限的调用也要补一条工具消息，避免下一轮请求里 tool_calls 没有对应结果
        for (const c of calls.slice(MAX_TOOL_CALLS_PER_ROUND)) {
          gatewayMessages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify({ error: "单轮工具调用过多，已跳过" }) });
        }
        if (ac.signal.aborted) {
          stopped = true;
          break;
        }
        continue;
      }
      break;
    }

    sseWrite(res, {
      type: "done",
      ms: Date.now() - started,
      finishReason,
      stopped,
      toolRounds,
      usedTools: usedTool,
    });
  } catch (err) {
    if (ac.signal.aborted || clientGone) {
      sseWrite(res, { type: "done", ms: Date.now() - started, finishReason, stopped: true, toolRounds });
    } else {
      sseWrite(res, { type: "error", message: err?.message || String(err) });
      sseWrite(res, { type: "done", ms: Date.now() - started, finishReason, stopped: false, toolRounds });
    }
  } finally {
    if (requestId) inflight.delete(requestId);
    try { res.end(); } catch { /* ignore */ }
  }
}

async function handleAivsChat(req, res, body, model, { settings, rawMessages }) {
  let prompt;
  try {
    prompt = buildAivsPrompt(rawMessages);
  } catch (err) {
    return sendJson(res, Number(err?.status) || 400, { error: err?.message || "消息不合法" });
  }
  const requestId = typeof body.id === "string" ? body.id.slice(0, 80) : "";
  const ac = new AbortController();
  if (requestId) inflight.set(requestId, ac);
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      ac.abort(new Error("client closed"));
    }
  });
  const started = Date.now();
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  sseWrite(res, { type: "start", model, at: started, tools: false, voice: true });
  let finishReason = null;
  let stopped = false;
  try {
    const result = await aivsChat({ text: prompt, model, signal: ac.signal });
    if (ac.signal.aborted || clientGone) {
      stopped = true;
    } else {
      let audioFile = "";
      let audioBytes = 0;
      if (result.audioBuffer && result.audioMime === "audio/mpeg") {
        const file = randomBytes(16).toString("hex") + ".mp3";
        try {
          writeFileSync(join(AUDIO_DIR, file), result.audioBuffer, { mode: 0o600 });
          audioFile = file;
          audioBytes = result.audioBuffer.length;
        } catch {
          audioFile = "";
          audioBytes = 0;
        }
      }
      const reply = result.reply;
      sseWrite(res, { type: "delta", text: reply });
      const usage = {
        prompt_tokens: Array.from(prompt).length,
        completion_tokens: Array.from(reply).length,
        total_tokens: Array.from(prompt).length + Array.from(reply).length,
      };
      sseWrite(res, { type: "usage", usage });
      if (audioFile) sseWrite(res, { type: "voice", file: audioFile, mime: "audio/mpeg", bytes: audioBytes });
      finishReason = "stop";
      sseWrite(res, {
        type: "done",
        ms: Date.now() - started,
        finishReason,
        stopped: false,
        toolRounds: 0,
        usedTools: false,
        voice: Boolean(audioFile),
      });
    }
    if (stopped) {
      sseWrite(res, { type: "done", ms: Date.now() - started, finishReason, stopped: true, toolRounds: 0, usedTools: false });
    }
  } catch (err) {
    if (ac.signal.aborted || clientGone || err?.aborted) {
      sseWrite(res, { type: "done", ms: Date.now() - started, finishReason, stopped: true, toolRounds: 0, usedTools: false });
    } else {
      sseWrite(res, { type: "error", message: err?.message || "小爱 AIVS 请求失败，请稍后重试。" });
      sseWrite(res, { type: "done", ms: Date.now() - started, finishReason, stopped: false, toolRounds: 0, usedTools: false });
    }
  } finally {
    if (requestId) inflight.delete(requestId);
    try { res.end(); } catch { /* ignore */ }
  }
}

// ---------------- 启动 ----------------

async function listenWithRetry(server, port, host, tries, waitMs) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === "EADDRINUSE" || err.code === "EADDRNOTAVAIL")) {
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("端口一直被占用");
}

export async function startServer({ options = {} } = {}) {
  initStore();
  const wanted = Number(options && options.port !== undefined ? options.port : process.env.MAGPIE_CHAT_PANEL_PORT);
  const port = Number.isInteger(wanted) && wanted > 0 && wanted < 65536 ? wanted : 3487;
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        if (!res.headersSent) sendJson(res, 500, { error: err?.message || String(err) });
        else res.end();
      } catch { /* ignore */ }
    });
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  await listenWithRetry(server, port, "127.0.0.1", 30, 400);
  server.on("error", (err) => console.error("[magpie-chat-panel] server error:", err?.message || err));
  const actual = server.address().port;
  console.log(`[magpie-chat-panel] listening on http://127.0.0.1:${actual} (data: ${DATA_DIR})`);
  return {
    port: actual,
    server,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}