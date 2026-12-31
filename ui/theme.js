// 窗口外观：带路页通过 URL 把窗口的真实主题和设计令牌传进来。
//   ?theme=dark|light       → 覆盖 prefers-color-scheme 的兜底配色
//   ?tokens=<base64 JSON>   → 把窗口的 --bg / --card / --fg / --accent… 挂到 :root 上
// 这个脚本在 <head> 里同步执行，赶在首帧之前定好变量，不会先闪一下兜底色。
(function () {
  var root = document.documentElement;
  var params = null;
  try { params = new URLSearchParams(location.search); } catch (err) { params = null; }

  var theme = "";
  try { theme = String((params && params.get("theme")) || "").trim().toLowerCase(); } catch (err) { theme = ""; }
  if (theme === "dark" || theme === "light") root.dataset.theme = theme;

  function applyTokens(tokens) {
    if (!tokens || typeof tokens !== "object") return;
    Object.keys(tokens).forEach(function (key) {
      var value = tokens[key];
      if (typeof value !== "string" || !value.trim()) return;
      var name = String(key).replace(/^--/, "").trim();
      if (!/^[A-Za-z0-9-]+$/.test(name)) return;
      try { root.style.setProperty("--" + name, value.trim()); } catch (err) { /* 单个值坏了不影响其它 */ }
    });
  }

  var raw = "";
  try { raw = String((params && params.get("tokens")) || ""); } catch (err) { raw = ""; }
  if (raw) {
    try { applyTokens(JSON.parse(decodeURIComponent(escape(atob(raw))))); } catch (err) { /* 令牌坏了就当没有 */ }
  }

  // 导航到本服务后，窗口仍会通过 postMessage 推主题变化（跨源可用），跟着换。
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var m = ev.data;
    if (!m || m.magpie !== 1) return;
    var data = null;
    if (m.event === "theme") data = m.data;
    else if (m.method === "theme" && m.result) data = m.result;
    if (!data || typeof data !== "object") return;
    if (typeof data.dark === "boolean") root.dataset.theme = data.dark ? "dark" : "light";
    if (data.tokens && typeof data.tokens === "object") applyTokens(data.tokens);
    if (typeof data.lang === "string" && data.lang) root.lang = data.lang;
  });
  try { window.parent.postMessage({ magpie: 1, id: 0, method: "theme" }, "*"); } catch (err) { /* 不在框架里 */ }
})();