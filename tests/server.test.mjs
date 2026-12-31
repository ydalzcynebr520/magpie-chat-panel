import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

async function freePort() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function startFake(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    handler(req, res, body).catch((err) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const mp3 = Buffer.from([0xff, 0xf3, 0x48, 0xc4, 0x00, 0x00, 0x11, 0x22]);

test("chat panel hardens API, routes AIVS directly with voice, and honors model tool capability", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "chat-panel-test-"));
  const gatewayCalls = [];
  const aivsCalls = [];
  let gateway = null;
  let aivs = null;
  let panel = null;
  try {
    gateway = await startFake(async (req, res, body) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [
          { id: "aivs-xiaoai/LX04", owned_by: "aivs-xiaoai", tool_call: false },
          { id: "test/plain", owned_by: "test", tool_call: false },
        ] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        gatewayCalls.push(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "网关回复" }, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404); res.end();
    });
    aivs = await startFake(async (req, res, body) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "aivs-login" }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        aivsCalls.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, reply: "你好呀", audio_base64: mp3.toString("base64"), audio_mime: "audio/mpeg" }));
        return;
      }
      res.writeHead(404); res.end();
    });
    process.env.XDG_CONFIG_HOME = tmp;
    process.env.MAGPIE_CHAT_PANEL_GATEWAY = gateway.url;
    process.env.MAGPIE_CHAT_PANEL_AIVS_URL = aivs.url;
    const { normalizeApiPath } = await import("../lib/magpie.mjs");
    assert.equal(normalizeApiPath("/api/plugins/%2e%2e/quit"), "");
    assert.equal(normalizeApiPath("/api/plugins/..%2fquit"), "");
    assert.equal(normalizeApiPath("/api\\quit"), "");
    assert.equal(normalizeApiPath("/api/caller-keys"), "/api/caller-keys");
    const { startServer } = await import("../lib/server.mjs");
    const port = await freePort();
    panel = await startServer({ options: { port } });
    const base = `http://127.0.0.1:${panel.port}`;

    const html = await (await fetch(base + "/")).text();
    assert.ok(!html.includes("__CHAT_TOKEN__"), "token placeholder must be replaced");
    const token = /<meta name="chat-token" content="([a-f0-9]+)">/.exec(html)?.[1];
    assert.ok(token && token.length >= 32);
    const auth = { "content-type": "application/json", "x-chat-token": token };
    assert.equal((await fetch(base + "/api/bootstrap")).status, 403);
    const boot = await (await fetch(base + "/api/bootstrap", { headers: auth })).json();
    assert.equal(boot.voice.autoplay, false);
    assert.equal(boot.voice.aivs, true);
    assert.ok(boot.models.some((m) => m.id === "test/plain" && m.toolCall === false));

    const chat = async (body) => {
      const r = await fetch(base + "/api/chat", { method: "POST", headers: auth, body: JSON.stringify(body) });
      return { status: r.status, text: await r.text(), ct: r.headers.get("content-type") || "" };
    };
    const tooLong = await chat({ id: "r0", model: "aivs-xiaoai/LX04", messages: [{ role: "user", content: "字".repeat(201) }] });
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.text, /200/u);

    const aivsRes = await chat({
      id: "r1", model: "aivs-xiaoai/LX04",
      messages: [
        { role: "assistant", content: "上一轮", tools: [{ name: "magpie_read", args: { path: "x" }, result: "secret" }] },
        { role: "user", content: " 你好 " },
      ],
    });
    assert.equal(aivsRes.status, 200);
    assert.deepEqual(aivsCalls, [{ text: "你好", model: "LX04" }]);
    assert.equal(gatewayCalls.length, 0);
    const events = aivsRes.text.split("\n\n").filter(Boolean).map((b) => JSON.parse(b.replace(/^data: /, "")));
    assert.equal(events.find((e) => e.type === "delta").text, "你好呀");
    const voice = events.find((e) => e.type === "voice");
    assert.match(voice.file, /^[a-f0-9]{32}\.mp3$/);
    const audioUrl = base + "/api/audio/" + voice.file;
    assert.equal((await fetch(audioUrl)).status, 403);
    const audioRes = await fetch(audioUrl + "?token=" + encodeURIComponent(token));
    assert.equal(audioRes.status, 200);
    assert.equal(audioRes.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual(Buffer.from(await audioRes.arrayBuffer()), mp3);

    const saved = await (await fetch(base + "/api/conversations", {
      method: "POST", headers: auth, body: JSON.stringify({
        title: "语音测试", provider: "aivs-xiaoai", model: "aivs-xiaoai/LX04",
        messages: [{ role: "user", content: "你好" }, { role: "assistant", content: "你好呀", audio: { file: voice.file } }],
      }),
    })).json();
    assert.equal(saved.messages[1].audio.file, voice.file);
    const convRes = await fetch(base + `/api/conversations/${saved.id}`, { method: "DELETE", headers: auth });
    assert.equal(convRes.status, 200);
    assert.equal(existsSync(join(tmp, "magpie", "chat-panel", "audio", voice.file)), false);

    const plainRes = await chat({
      id: "r2", model: "test/plain",
      messages: [{ role: "user", content: "hi" }],
      tools: true,
    });
    assert.equal(plainRes.status, 200);
    assert.match(plainRes.text, /网关回复/);
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0].tools, undefined);
    assert.equal(gatewayCalls[0].tool_choice, undefined);
    assert.deepEqual(gatewayCalls[0].messages, [{ role: "user", content: "hi" }]);
  } finally {
    if (panel) await panel.close();
    if (aivs) await aivs.close();
    if (gateway) await gateway.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
