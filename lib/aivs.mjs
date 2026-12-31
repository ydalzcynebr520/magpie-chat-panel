// 小爱同学 AIVS 本机桥接：
//   - 通过本机 AIVS 登录页服务（默认 127.0.0.1:3488）的 /api/chat 取得
//     同一次问答的文本回复与 MP3 原声，避免把回复文本再发给小爱造成二次问答。
//   - /api/chat 只允许容器回环访问，这里不暴露 AIVS 凭据。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./gateway.mjs";

export const AIVS_PROVIDER_ID = "aivs-xiaoai";
export const AIVS_TEXT_LIMIT = 200;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export function isAivsModel(model) {
  return typeof model === "string" && model.split("/")[0] === AIVS_PROVIDER_ID;
}

export function aivsModelId(model) {
  if (typeof model !== "string") return "";
  const parts = model.split("/");
  return parts.length > 1 ? parts.slice(1).join("/") : model;
}

export function aivsBaseURL() {
  const envUrl = String(process.env.MAGPIE_CHAT_PANEL_AIVS_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//.test(envUrl)) return envUrl;
  try {
    const j = JSON.parse(readFileSync(join(configDir(), "plugins.json"), "utf8"));
    const list = Array.isArray(j?.plugins) ? j.plugins : [];
    for (const p of list) {
      const spec = String(p?.spec || "");
      if (spec === "aivs-magpie" || spec.endsWith("/aivs-magpie")) {
        const port = Number(p?.options?.loginPagePort);
        if (Number.isInteger(port) && port > 0 && port < 65536) return "http://127.0.0.1:" + port;
      }
    }
  } catch {
    /* 读取不到插件配置时退回默认端口 */
  }
  return "http://127.0.0.1:3488";
}

async function fetchWithTimeout(url, options, timeoutMs, outerSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onAbort = () => controller.abort(new Error("aborted"));
  if (outerSignal) {
    if (outerSignal.aborted) onAbort();
    else outerSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (outerSignal?.aborted) throw Object.assign(new Error("已停止生成"), { aborted: true });
    if (controller.signal.aborted) throw new Error("小爱 AIVS 响应超时，请稍后重试。");
    throw err;
  } finally {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onAbort);
  }
}

export async function aivsHealth(timeoutMs = 1200) {
  try {
    const res = await fetchWithTimeout(aivsBaseURL() + "/api/health", { cache: "no-store" }, timeoutMs, null);
    const j = await res.json().catch(() => null);
    return Boolean(res.ok && j && j.ok === true && j.service === "aivs-login");
  } catch {
    return false;
  }
}

function looksLikeMp3(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // ID3
  return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0; // MPEG frame sync
}

export async function aivsChat({ text, model, voice, signal, timeoutMs = 60000 } = {}) {
  const payload = { text };
  const bare = aivsModelId(model);
  if (bare) payload.model = bare;
  if (typeof voice === "string" && voice.trim()) payload.voice = voice.trim();
  let res;
  try {
    res = await fetchWithTimeout(aivsBaseURL() + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    }, timeoutMs, signal);
  } catch (err) {
    if (err && err.aborted) throw err;
    if (err && typeof err.message === "string" && err.message.includes("超时")) throw err;
    throw new Error("无法连接小爱 AIVS 服务，请确认 AIVS 登录服务已启用并重启插件。");
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error("小爱 AIVS 服务响应异常。");
  }
  if (!res.ok || !data || data.ok !== true) {
    throw new Error(typeof data?.error === "string" && data.error ? data.error : "小爱 AIVS 请求失败，请稍后重试。");
  }
  const reply = typeof data.reply === "string" ? data.reply.trim() : "";
  if (!reply) throw new Error("小爱没有返回文本回复，请换一种说法重试。");
  let audioBuffer = null;
  if (data.audio_mime === "audio/mpeg" && typeof data.audio_base64 === "string" && data.audio_base64) {
    try {
      const buf = Buffer.from(data.audio_base64, "base64");
      if (buf.length > 0 && buf.length <= MAX_AUDIO_BYTES && looksLikeMp3(buf)) audioBuffer = buf;
    } catch {
      audioBuffer = null;
    }
  }
  return { reply, audioBuffer, audioMime: audioBuffer ? "audio/mpeg" : "" };
}

function messageTextOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : p && typeof p.content === "string" ? p.content : ""))
      .join("");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

// 小爱上行只接受 200 个 Unicode 字符，且角色前缀/系统提示/历史工具结果
// 可能影响云端应答。聊天面板只发送最后一条非空用户消息；超长明确报错，
// 绝不截断后偷偷发给上游。
export function buildAivsPrompt(rawMessages) {
  let lastUser = "";
  for (const m of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!m || typeof m !== "object" || m.role !== "user") continue;
    const text = messageTextOf(m.content).trim();
    if (text) lastUser = text;
  }
  if (!lastUser) throw Object.assign(new Error("缺少用户消息"), { status: 400 });
  const len = Array.from(lastUser).length;
  if (len > AIVS_TEXT_LIMIT) {
    throw Object.assign(
      new Error(`小爱单次最多支持 ${AIVS_TEXT_LIMIT} 个字符（当前 ${len} 字），请缩短消息后重试。`),
      { status: 400 },
    );
  }
  return lastUser;
}
