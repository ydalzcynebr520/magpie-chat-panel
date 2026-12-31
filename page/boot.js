// 带路页：把它自己（也就是 magpie 页面那个框架）导航到本插件的聊天服务。
//
// 页面跑在 sandbox="allow-scripts" 的 iframe 里，CSP 是 connect-src 'none'，
// 不能 fetch / WebSocket，唯一能做的联网动作就是把自己导航到服务地址。
// 在 magpie web 里，127.0.0.1 是看页面那台电脑而不是服务器，所以优先用
// bridge 给的 magpie.service（magpie 在自己域名下替本服务做的转发，带页面 token）。
// 同时把窗口主题与设计令牌通过查询参数带给聊天页，保持和窗口一致的配色。

(async () => {
  const DEFAULT_PORT = 3487;
  let port = DEFAULT_PORT;
  let theme = "";
  let tokens = null;
  let service = "";

  try {
    const t = await window.magpie?.ready;
    if (t) {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
    }
  } catch { /* 没有 bridge 就退回默认主题 */ }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* 旧版 magpie 没有 service */ }

  try {
    const o = await window.magpie?.options?.get?.();
    if (o && Number.isFinite(Number(o.port)) && Number(o.port) > 0) port = Number(o.port);
  } catch { /* 没有 options 就用默认端口 */ }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  const slim = {};
  for (const [k, v] of Object.entries(tokens || {})) {
    const s = String(v ?? "").trim();
    if (s) slim[k] = s;
  }
  if (Object.keys(slim).length) {
    try { q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim))))); } catch { /* 编码失败就不带令牌 */ }
  }

  function armTimeout(p) {
    setTimeout(function () {
      const said = document.getElementById("said");
      if (!said || !document.body.contains(said)) return;
      said.textContent = "聊天服务没有响应（127.0.0.1:" + p + "）";
      if (document.getElementById("boot-retry")) return;
      const btn = document.createElement("button");
      btn.id = "boot-retry";
      btn.type = "button";
      btn.textContent = "重试";
      btn.style.cssText = "margin-left:10px;padding:2px 12px;font:inherit;cursor:pointer;";
      btn.addEventListener("click", () => location.reload());
      said.parentNode.appendChild(btn);
    }, 6000);
  }

  if (service) {
    armTimeout(port);
    location.replace(service + "?" + q.toString());
    return;
  }

  // 没有 service 通道：只有在本机打开（桌面窗口 / 本机浏览器）时 127.0.0.1 才可达
  const loopback = /^(localhost|127\.|\[::1\]$)/i.test(location.hostname);
  if (!loopback) {
    const said = document.getElementById("said");
    if (said) said.textContent = "远程访问时需要通过 magpie web 的插件服务通道（magpie.service）连接聊天服务，请确认已登录最新版 Magpie 后台。";
    return;
  }
  armTimeout(port);
  location.replace("http://127.0.0.1:" + port + "/?" + q.toString());
})();