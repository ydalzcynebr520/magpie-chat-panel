"use strict";

/* magpie-chat-panel —— 原生 JS，无构建、无外部依赖、无本地存储（opaque origin）。
   聊天窗口（会话）与选中模型都存在服务器端：
     - GET  /api/bootstrap      → 模型、供应商、设置、聊天窗口列表
     - POST /api/conversations  → 保存（新建或覆盖）聊天窗口
     - GET  /api/conversations/:id / PATCH / DELETE
     - POST /api/chat           → SSE 流式回复
*/
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const CHAT_TOKEN = (document.querySelector('meta[name="chat-token"]') || {}).content || "";
  const AUDIO_FILE_RE = /^[a-f0-9]{32}\.mp3$/;

  const els = {
    app: $("#app"),
    convList: $("#conv-list"),
    convCount: $("#conv-count"),
    newChat: $("#new-chat"),
    toggleSide: $("#toggle-side"),
    providerSelect: $("#provider-select"),
    modelSelect: $("#model-select"),
    effortField: $("#effort-field"),
    effortSelect: $("#effort-select"),
    saveState: $("#save-state"),
    saveChat: $("#save-chat"),
    toolsToggle: $("#tools-toggle"),
    voiceToggle: $("#voice-toggle"),
    notice: $("#notice"),
    messages: $("#messages"),
    input: $("#input"),
    send: $("#send"),
    composerModel: $("#composer-model"),
    composerHint: $("#composer-hint"),
  };

  const ICON_SEND = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>';
  const ICON_TOOL = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.4 2.4-2.3-.6-.6-2.3Z"/></svg>';
  const ICON_EDIT = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
  const ICON_PLAY = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>';

  const state = {
    version: "",
    providers: [],
    models: [],
    settings: { provider: "", model: "", system: "", lastModels: {}, magpieTools: true, voiceAutoplay: false },
    toolsEnabled: true,
    voiceAutoplay: false,
    conversations: [],
    conv: null, // { id, title, provider, model, messages: [] }
    selProvider: "",
    selModel: "",
    effort: "",
    streaming: false,
    streamAbort: null,
    requestId: "",
    gatewayError: "",
    player: { audio: null, key: "", file: "", playing: false, loading: false, currentTime: 0, duration: 0, error: "" },
  };

  // ---------------- 基础工具 ----------------

  function uid(prefix) {
    return (prefix || "id") + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  async function api(path, opts = {}) {
    const init = {
      method: opts.method || "GET",
      credentials: "omit",
      cache: "no-store",
      headers: {},
    };
    if (CHAT_TOKEN) init.headers["x-chat-token"] = CHAT_TOKEN;
    if (opts.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, init);
    const text = await res.text().catch(() => "");
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg = data && (data.error || data.message);
      throw new Error(typeof msg === "string" && msg ? msg : "请求失败（HTTP " + res.status + "）");
    }
    return data;
  }

  let toastEl = null;
  let toastTimer = null;
  function toast(text, isError) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.style.background = isError ? "var(--red)" : "var(--fg)";
    toastEl.style.color = isError ? "#fff" : "var(--bg)";
    toastEl.style.display = "block";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.style.display = "none";
    }, 2600);
  }

  function fmtTimeShort(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return pad(d.getHours()) + ":" + pad(d.getMinutes());
    if (d.getFullYear() === now.getFullYear()) return d.getMonth() + 1 + "/" + d.getDate();
    return d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate();
  }

  function fmtTokens(n) {
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n >= 1000000) return (Math.round((n / 1000000) * 10) / 10) + "M";
    if (n >= 1000) return Math.round(n / 1000) + "K";
    return String(n);
  }

  function modelById(id) {
    return state.models.find((m) => m.id === id) || null;
  }

  function modelShortName(id) {
    const m = modelById(id);
    if (m) return m.name;
    return id ? String(id).split("/").pop() : "";
  }

  function isAivsModelId(id) {
    return typeof id === "string" && id.split("/")[0] === "aivs-xiaoai";
  }

  function isAivsSelected() {
    const m = modelById(state.selModel);
    return isAivsModelId(state.selModel) || (m && m.providerId === "aivs-xiaoai");
  }

  function effortLabel(lv) {
    const map = { none: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", max: "最高", xhigh: "极高" };
    return map[lv] || lv;
  }

  // ---------------- Markdown 渲染（先转义，再按块解析） ----------------

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function renderInline(escaped) {
    const codes = [];
    let s = escaped.replace(/`([^`]+)`/g, (m, code) => {
      codes.push(code);
      return "\u0000C" + (codes.length - 1) + "\u0000";
    });
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, label, url) => '<span class="md-link" title="' + url + '">' + label + "</span>");
    s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/~~([^~]+?)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^\w])_([^_\n]+?)_(?!\w)/g, "$1<em>$2</em>");
    s = s.replace(/\u0000C(\d+)\u0000/g, (m, i) => "<code>" + codes[Number(i)] + "</code>");
    return s;
  }

  function renderMarkdown(src) {
    const text = String(src || "").replace(/\r\n?/g, "\n");
    const lines = text.split("\n");
    const out = [];
    let para = [];
    let listType = "";
    let listItems = [];
    let quote = [];
    let inCode = false;
    let codeLang = "";
    let codeLines = [];

    const flushPara = () => {
      if (para.length) {
        out.push("<p>" + para.map((l) => renderInline(escapeHtml(l))).join("<br>") + "</p>");
        para = [];
      }
    };
    const flushList = () => {
      if (listType && listItems.length) {
        out.push("<" + listType + ">" + listItems.map((it) => "<li>" + renderInline(escapeHtml(it)) + "</li>").join("") + "</" + listType + ">");
      }
      listType = "";
      listItems = [];
    };
    const flushQuote = () => {
      if (quote.length) {
        out.push("<blockquote>" + quote.map((l) => renderInline(escapeHtml(l))).join("<br>") + "</blockquote>");
        quote = [];
      }
    };
    const flushAll = () => {
      flushPara();
      flushList();
      flushQuote();
    };
    const flushCode = () => {
      const lang = codeLang.replace(/[^\w+#.-]/g, "").slice(0, 24);
      out.push(
        '<div class="code-block"><div class="code-head"><span>' +
          escapeHtml(lang || "code") +
          '</span><button type="button" class="code-copy" data-copy-code>复制</button></div><pre><code>' +
          escapeHtml(codeLines.join("\n")) +
          "</code></pre></div>"
      );
      inCode = false;
      codeLang = "";
      codeLines = [];
    };

    const splitTableRow = (row) => {
      let s = String(row || "").trim();
      if (s.startsWith("|")) s = s.slice(1);
      if (s.endsWith("|")) s = s.slice(0, -1);
      return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
    };
    const isTableSep = (row) => {
      const cells = splitTableRow(row);
      return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (inCode) {
        if (/^\s*```/.test(line)) flushCode();
        else codeLines.push(line);
        continue;
      }
      if (/^\s*```/.test(line)) {
        flushAll();
        inCode = true;
        codeLang = line.replace(/^\s*```/, "").trim().split(/\s+/)[0] || "";
        codeLines = [];
        continue;
      }
      if (!line.trim()) {
        flushAll();
        continue;
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        flushAll();
        const lv = Math.min(h[1].length, 4);
        const title = h[2].trim().replace(/\s+#+\s*$/, "");
        out.push("<h" + lv + ">" + renderInline(escapeHtml(title)) + "</h" + lv + ">");
        continue;
      }
      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]) && splitTableRow(line).length === splitTableRow(lines[i + 1]).length) {
        flushAll();
        const head = splitTableRow(line);
        let j = i + 2;
        const rows = [];
        while (j < lines.length && lines[j].trim() && lines[j].includes("|")) {
          rows.push(splitTableRow(lines[j]));
          j++;
        }
        const cell = (tag, txt) => "<" + tag + ">" + renderInline(escapeHtml(txt)) + "</" + tag + ">";
        out.push(
          '<div class="md-table-wrap"><table><thead><tr>' +
            head.map((c) => cell("th", c)).join("") +
            "</tr></thead><tbody>" +
            rows
              .map((r) => "<tr>" + head.map((_, k) => cell("td", r[k] || "")).join("") + "</tr>")
              .join("") +
            "</tbody></table></div>"
        );
        i = j - 1;
        continue;
      }
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        flushAll();
        out.push("<hr>");
        continue;
      }
      const q = /^\s*>\s?(.*)$/.exec(line);
      if (q) {
        flushPara();
        flushList();
        quote.push(q[1]);
        continue;
      }
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
      if (ul) {
        flushPara();
        flushQuote();
        if (listType && listType !== "ul") flushList();
        listType = "ul";
        listItems.push(ul[1]);
        continue;
      }
      const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (ol) {
        flushPara();
        flushQuote();
        if (listType && listType !== "ol") flushList();
        listType = "ol";
        listItems.push(ol[1]);
        continue;
      }
      flushQuote();
      flushList();
      para.push(line);
    }
    if (inCode) flushCode(); // 流式输出中尚未闭合的代码块也照常显示
    flushAll();
    return out.join("");
  }

  // ---------------- 模型与选择器 ----------------

  function providerById(id) {
    return state.providers.find((p) => p.id === id) || null;
  }

  function defaultModelForProvider(providerId) {
    const saved = state.settings.lastModels && state.settings.lastModels[providerId];
    const hit = modelById(saved);
    if (hit && hit.providerId === providerId) return hit;
    return state.models.find((m) => m.providerId === providerId) || null;
  }

  function initSelection(keepCurrent) {
    if (keepCurrent && state.selModel && modelById(state.selModel)) {
      const m = modelById(state.selModel);
      state.selProvider = m.providerId;
      return;
    }
    if (keepCurrent && state.selProvider && state.providers.some((p) => p.id === state.selProvider)) {
      const m = defaultModelForProvider(state.selProvider);
      if (m) {
        state.selModel = m.id;
        return;
      }
    }
    let m = modelById(state.settings.model);
    if (!m && state.settings.provider) m = defaultModelForProvider(state.settings.provider);
    if (!m && state.models.length) m = state.models[0];
    if (m) {
      state.selModel = m.id;
      state.selProvider = m.providerId;
    } else {
      state.selModel = "";
      state.selProvider = state.providers[0] ? state.providers[0].id : state.settings.provider || "";
    }
  }

  function renderSelectors() {
    const pSel = els.providerSelect;
    const mSel = els.modelSelect;

    const provs = state.providers.slice();
    if (state.selProvider && !provs.some((p) => p.id === state.selProvider)) {
      provs.push({ id: state.selProvider, name: state.selProvider + "（当前不可用）", count: 0 });
    }
    pSel.textContent = "";
    for (const p of provs) {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.name || p.id;
      if (p.count) o.title = p.count + " 个模型";
      pSel.appendChild(o);
    }
    if (!provs.length) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "（无供应商）";
      pSel.appendChild(o);
    }
    pSel.value = state.selProvider || (provs[0] ? provs[0].id : "");
    pSel.disabled = provs.length === 0;

    const models = state.models.filter((m) => m.providerId === state.selProvider);
    if (state.selModel && !models.some((m) => m.id === state.selModel)) {
      const known = modelById(state.selModel);
      models.unshift(known || { id: state.selModel, name: state.selModel + "（当前不可用）", providerId: state.selProvider, levels: [] });
    }
    mSel.textContent = "";
    for (const m of models) {
      const o = document.createElement("option");
      o.value = m.id;
      o.textContent = m.name || m.id;
      const bits = [];
      if (m.context) bits.push("上下文 " + fmtTokens(m.context));
      if (m.free) bits.push("免费");
      if (m.images) bits.push("支持图片输入");
      o.title = m.id + (bits.length ? "\n" + bits.join(" · ") : "");
      mSel.appendChild(o);
    }
    if (!models.length) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "（无模型）";
      mSel.appendChild(o);
    }
    mSel.value = state.selModel || (models[0] ? models[0].id : "");
    mSel.disabled = models.length === 0;
  }

  function renderEffort() {
    const m = modelById(state.selModel);
    const levels = m && Array.isArray(m.levels) ? m.levels : [];
    els.effortField.hidden = levels.length === 0;
    els.effortSelect.textContent = "";
    const def = document.createElement("option");
    def.value = "";
    def.textContent = "默认";
    els.effortSelect.appendChild(def);
    for (const lv of levels) {
      const o = document.createElement("option");
      o.value = lv;
      o.textContent = effortLabel(lv);
      els.effortSelect.appendChild(o);
    }
    if (!levels.includes(state.effort)) state.effort = "";
    els.effortSelect.value = state.effort;
  }

  function saveSelectionSettings() {
    if (!state.selModel) return;
    const lastModels = Object.assign({}, state.settings.lastModels, { [state.selProvider]: state.selModel });
    const patch = { provider: state.selProvider, model: state.selModel, lastModels };
    state.settings.provider = patch.provider;
    state.settings.model = patch.model;
    state.settings.lastModels = patch.lastModels;
    api("api/settings", { method: "POST", body: patch }).catch(() => {});
  }

  // ---------------- 聊天窗口（会话）列表 ----------------

  function setSaveState(text) {
    els.saveState.textContent = text || "";
  }

  function upsertSummary(saved) {
    const msgs = Array.isArray(saved.messages) ? saved.messages : [];
    const last = msgs[msgs.length - 1];
    const item = {
      id: saved.id,
      title: saved.title,
      provider: saved.provider,
      model: saved.model,
      created: saved.created,
      updated: saved.updated,
      count: msgs.length,
      preview: last ? String(last.content || "").replace(/\s+/g, " ").trim().slice(0, 80) : "",
    };
    const idx = state.conversations.findIndex((c) => c.id === saved.id);
    if (idx >= 0) state.conversations[idx] = item;
    else state.conversations.unshift(item);
    state.conversations.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  }

  function dayGroup(ms) {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t = Number(ms) || 0;
    if (t >= start) return "今天";
    if (t >= start - 86400000) return "昨天";
    if (t >= start - 7 * 86400000) return "最近 7 天";
    return "更早";
  }

  function renderConversations() {
    const list = els.convList;
    list.textContent = "";
    els.convCount.textContent = state.conversations.length ? state.conversations.length + " 个" : "";
    const activeId = state.conv && state.conv.id;

    if (!state.conversations.length) {
      const empty = document.createElement("div");
      empty.className = "conv-empty";
      empty.textContent = "还没有保存的聊天窗口。发送消息后会自动保存，也可以点「新会话」开始新的对话。";
      list.appendChild(empty);
      return;
    }

    let lastGroup = "";
    for (const item of state.conversations) {
      const group = dayGroup(item.updated || item.created);
      if (group !== lastGroup) {
        lastGroup = group;
        const label = document.createElement("div");
        label.className = "conv-group";
        label.textContent = group;
        list.appendChild(label);
      }

      const row = document.createElement("div");
      row.className = "conv-item" + (item.id === activeId ? " active" : "");
      row.dataset.id = item.id;
      row.setAttribute("role", "listitem");
      const tip = [item.title || "新会话", item.model ? modelShortName(item.model) : "", item.updated ? fmtTimeShort(item.updated) : ""]
        .filter(Boolean)
        .join(" · ");
      row.title = tip;

      const main = document.createElement("div");
      main.className = "conv-main";
      const title = document.createElement("div");
      title.className = "conv-title";
      title.textContent = item.title || "新会话";
      main.appendChild(title);

      const actions = document.createElement("div");
      actions.className = "conv-actions";

      const renameBtn = document.createElement("button");
      renameBtn.type = "button";
      renameBtn.className = "icon-btn";
      renameBtn.title = "重命名";
      renameBtn.setAttribute("aria-label", "重命名");
      renameBtn.innerHTML = ICON_EDIT;
      renameBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        startRename(row, item, title);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn danger";
      delBtn.title = "删除聊天窗口";
      delBtn.setAttribute("aria-label", "删除聊天窗口");
      delBtn.innerHTML = ICON_TRASH;
      let disarmTimer = null;
      delBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (delBtn.classList.contains("armed")) {
          if (disarmTimer) clearTimeout(disarmTimer);
          deleteConversation(item.id);
          return;
        }
        delBtn.classList.add("armed");
        delBtn.textContent = "确认";
        delBtn.title = "再点一次删除";
        disarmTimer = setTimeout(() => {
          delBtn.classList.remove("armed");
          delBtn.innerHTML = ICON_TRASH;
          delBtn.title = "删除聊天窗口";
        }, 3000);
      });

      actions.appendChild(renameBtn);
      actions.appendChild(delBtn);
      row.appendChild(main);
      row.appendChild(actions);
      row.addEventListener("click", () => openConversation(item.id));
      list.appendChild(row);
    }
  }

  function startRename(row, item, titleEl) {
    const input = document.createElement("input");
    input.className = "rename-input";
    input.value = item.title || "";
    input.maxLength = 80;
    input.setAttribute("aria-label", "聊天窗口名称");
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (commit) => {
      if (done) return;
      done = true;
      const val = input.value.replace(/\s+/g, " ").trim();
      if (commit && val && val !== item.title) {
        try {
          const saved = await api("api/conversations/" + encodeURIComponent(item.id), { method: "PATCH", body: { title: val } });
          item.title = saved.title;
          if (state.conv && state.conv.id === item.id) state.conv.title = saved.title;
          setSaveState("已保存 " + fmtTimeShort(saved.updated));
        } catch (err) {
          toast("重命名失败：" + (err.message || err), true);
        }
      }
      renderConversations();
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (ev) => ev.stopPropagation());
  }

  async function deleteConversation(id) {
    if (state.streaming) {
      toast("正在生成，先停止再删除", true);
      return;
    }
    try {
      await api("api/conversations/" + encodeURIComponent(id), { method: "DELETE" });
    } catch (err) {
      toast("删除失败：" + (err.message || err), true);
      return;
    }
    state.conversations = state.conversations.filter((c) => c.id !== id);
    if (state.conv && state.conv.id === id) {
      resetAudio();
      newConversation({ focus: false, silent: true });
    }
    renderConversations();
    toast("已删除聊天窗口");
  }

  function newConversation({ focus = true, silent = false } = {}) {
    if (state.streaming) {
      toast("正在生成，先停止再新建会话", true);
      return;
    }
    resetAudio();
    state.conv = {
      id: null,
      title: "新会话",
      provider: state.selProvider,
      model: state.selModel,
      messages: [],
    };
    renderMessages();
    renderConversations();
    setSaveState("");
    updateComposer();
    if (window.innerWidth < 760) els.app.classList.add("collapsed");
    if (focus && window.innerWidth >= 760) els.input.focus();
  }

  async function openConversation(id) {
    if (state.streaming) {
      toast("正在生成，先停止再切换会话", true);
      return;
    }
    if (state.conv && state.conv.id === id) return;
    let conv;
    try {
      conv = await api("api/conversations/" + encodeURIComponent(id));
    } catch (err) {
      toast("打开失败：" + (err.message || err), true);
      return;
    }
    state.conv = {
      id: conv.id,
      title: conv.title || "新会话",
      provider: conv.provider || "",
      model: conv.model || "",
      messages: Array.isArray(conv.messages) ? conv.messages : [],
    };
    resetAudio();
    if (state.conv.model) {
      const m = modelById(state.conv.model);
      if (m) {
        state.selProvider = m.providerId;
        state.selModel = m.id;
      } else {
        state.selModel = state.conv.model;
        state.selProvider = state.conv.provider || state.selProvider;
      }
      state.effort = "";
      renderSelectors();
      renderEffort();
      saveSelectionSettings();
    }
    renderMessages();
    renderConversations();
    setSaveState("已保存 " + fmtTimeShort(conv.updated));
    updateComposer();
    if (window.innerWidth >= 760) els.input.focus();
  }

  // ---------------- 保存聊天窗口 ----------------

  function deriveTitle(text) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, 40) || "新会话";
  }

  async function saveConversation({ manual = false } = {}) {
    const conv = state.conv;
    if (!conv) return null;
    if (state.streaming) {
      if (manual) toast("生成完成后会自动保存");
      return null;
    }
    const msgs = (conv.messages || [])
      .filter((m) => m && (m.role === "user" || m.role === "assistant"))
      .filter((m) => (m.role === "user"
        ? Boolean((m.content || "").trim())
        : Boolean((m.content || "").trim() || (m.reasoning || "").trim() || (Array.isArray(m.tools) && m.tools.length))))
      .map((m) => {
        const o = { role: m.role, content: m.content || "" };
        if (m.reasoning) o.reasoning = m.reasoning;
        if (m.error) o.error = m.error;
        if (m.model) o.model = m.model;
        if (m.ts) o.ts = m.ts;
        if (m.role === "assistant" && m.audio && AUDIO_FILE_RE.test(String(m.audio.file || ""))) {
          o.audio = { file: m.audio.file, mime: "audio/mpeg" };
        }
        if (m.role === "assistant" && Array.isArray(m.tools) && m.tools.length) {
          o.tools = m.tools.map((t) => ({
            id: t.id,
            name: t.name,
            args: t.args && typeof t.args === "object" ? t.args : {},
            result: String(t.result || ""),
            error: t.error === true,
            ok: t.ok !== false && t.error !== true,
            summary: t.summary || "",
          }));
        }
        return o;
      });
    if (!msgs.length) {
      if (manual) toast("还没有可保存的内容");
      return null;
    }
    const payload = {
      id: conv.id || undefined,
      title: conv.title || "新会话",
      provider: conv.provider || state.selProvider,
      model: conv.model || state.selModel,
      messages: msgs,
    };
    try {
      const saved = await api("api/conversations", { method: "POST", body: payload });
      conv.id = saved.id;
      conv.title = saved.title;
      conv.updated = saved.updated;
      upsertSummary(saved);
      renderConversations();
      setSaveState("已保存 " + fmtTimeShort(saved.updated));
      if (manual) toast("聊天窗口已保存");
      return saved;
    } catch (err) {
      setSaveState("保存失败");
      toast("保存失败：" + (err.message || err), true);
      return null;
    }
  }

  // ---------------- 消息渲染 ----------------

  function isNearBottom() {
    const box = els.messages;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 90;
  }

  function scrollBottom() {
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function describeToolCall(t) {
    const a = t && t.args && typeof t.args === "object" ? t.args : {};
    const name = (t && t.name) || "";
    if (name === "magpie_overview") return { label: "读取 Magpie 概览", desc: "" };
    if (name === "magpie_read") return { label: "读取 Magpie", desc: String(a.path || "") };
    if (name === "magpie_write") return { label: "编辑 Magpie", desc: String(a.path || "") };
    if (name === "magpie_provider") {
      const map = { list: "列出供应商", get: "查看供应商", save: "保存供应商", on: "启用供应商", off: "停用供应商", delete: "删除供应商" };
      const id = a.id || (a.patch && typeof a.patch === "object" ? (a.patch.name || a.patch.id) : "");
      return { label: map[a.action] || "供应商管理", desc: id ? String(id) : "" };
    }
    if (name === "magpie_route_group") {
      const map = { list: "列出路由组", get: "查看路由组", save: "保存路由组", delete: "删除路由组", found: "切换自动分组", ofone: "切换单供应商路由组", arrange: "调整路由组顺序" };
      const g = a.group && typeof a.group === "object" ? a.group : {};
      const id = a.id || g.id || g.name || (Array.isArray(a.order) ? a.order.join(", ") : "");
      return { label: map[a.action] || "路由组管理", desc: id ? String(id) : "" };
    }
    if (name === "magpie_gateway_key") {
      const map = { list: "列出网关密钥", add: "新建网关密钥", rename: "重命名网关密钥", remove: "删除网关密钥", on: "启用网关密钥", off: "停用网关密钥", models: "设置密钥可用模型" };
      const id = a.name || a.key || "";
      return { label: map[a.action] || "网关密钥管理", desc: id ? String(id) : "" };
    }
    return { label: name || "工具调用", desc: "" };
  }

  function renderToolList(tools) {
    const list = document.createElement("div");
    list.className = "tool-list";
    for (const t of tools) {
      const info = describeToolCall(t);
      const det = document.createElement("details");
      const running = t.running === true;
      const failed = t.error === true || t.ok === false;
      det.className = "tool-call" + (running ? " running" : failed ? " failed" : "");
      det.dataset.id = t.id || "";
      if (running) det.open = true;
      else if (failed) det.open = true;

      const sum = document.createElement("summary");
      const dot = document.createElement("span");
      dot.className = "tool-dot";
      const label = document.createElement("span");
      label.className = "tool-label";
      label.textContent = info.label;
      const desc = document.createElement("span");
      desc.className = "tool-desc";
      desc.textContent = info.desc || "";
      const status = document.createElement("span");
      status.className = "tool-status";
      status.textContent = running ? "调用中…" : failed ? "失败" : "完成";
      sum.appendChild(dot);
      sum.appendChild(label);
      if (info.desc) sum.appendChild(desc);
      sum.appendChild(status);
      det.appendChild(sum);

      const body = document.createElement("div");
      body.className = "tool-body";
      const argsTitle = document.createElement("div");
      argsTitle.className = "tool-sec-title";
      argsTitle.textContent = "参数";
      const argsPre = document.createElement("pre");
      argsPre.className = "tool-pre";
      let argsText = "";
      try { argsText = JSON.stringify(t.args || {}, null, 2); } catch { argsText = "{}"; }
      argsPre.textContent = argsText.length > 4000 ? argsText.slice(0, 4000) + "…" : argsText;
      body.appendChild(argsTitle);
      body.appendChild(argsPre);

      if (!running) {
        const resTitle = document.createElement("div");
        resTitle.className = "tool-sec-title";
        resTitle.textContent = failed ? "错误" : "结果";
        const resPre = document.createElement("pre");
        resPre.className = "tool-pre";
        const resText = String(t.result || "");
        resPre.textContent = resText.length > 8000 ? resText.slice(0, 8000) + "\n…（已截断）" : (resText || (failed ? "工具执行失败" : "（空）"));
        body.appendChild(resTitle);
        body.appendChild(resPre);
      }
      det.appendChild(body);
      list.appendChild(det);
    }
    return list;
  }

  // ---------------- 小爱原声播放 ----------------

  function audioKeyFor(conv, idx, m) {
    return String((conv && conv.id) || "draft") + ":" + idx + ":" + String((m && m.ts) || "");
  }

  function audioURL(file) {
    return "api/audio/" + encodeURIComponent(file) + "?token=" + encodeURIComponent(CHAT_TOKEN);
  }

  function fmtAudioTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const total = Math.floor(sec);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function syncAudioUI() {
    const p = state.player;
    const bars = document.querySelectorAll(".audio-bar");
    for (const bar of bars) {
      const active = bar.dataset.audioKey === p.key;
      const playing = active && p.playing;
      const btn = bar.querySelector("[data-audio-play]");
      const range = bar.querySelector("[data-audio-seek]");
      const time = bar.querySelector(".audio-time");
      const err = bar.querySelector(".audio-error");
      if (btn) {
        btn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
        btn.disabled = active && p.loading === true;
        btn.title = playing ? "暂停语音" : "播放语音";
        btn.setAttribute("aria-label", btn.title);
      }
      const dur = active && Number.isFinite(p.duration) && p.duration > 0 ? p.duration : 0;
      if (range) {
        range.disabled = !dur;
        range.value = dur ? String(Math.min(1000, Math.max(0, Math.round((p.currentTime / dur) * 1000)))) : "0";
      }
      if (time) time.textContent = active ? fmtAudioTime(p.currentTime) + " / " + (dur ? fmtAudioTime(dur) : "--:--") : "0:00";
      if (err) {
        err.hidden = !(active && p.error);
        if (active && p.error) err.textContent = p.error;
      }
      bar.classList.toggle("playing", playing);
      bar.classList.toggle("loading", active && p.loading === true);
    }
  }

  function resetAudio() {
    const p = state.player;
    if (p.audio) {
      try { p.audio.pause(); } catch { /* ignore */ }
      try { p.audio.removeAttribute("src"); p.audio.load(); } catch { /* ignore */ }
    }
    state.player = { audio: null, key: "", file: "", playing: false, loading: false, currentTime: 0, duration: 0, error: "" };
    syncAudioUI();
  }

  function ensureAudio(key, file) {
    const p = state.player;
    if (p.key === key && p.audio) return p;
    resetAudio();
    const next = state.player;
    const audio = new Audio(audioURL(file));
    audio.preload = "metadata";
    next.audio = audio;
    next.key = key;
    next.file = file;
    next.loading = true;
    audio.addEventListener("loadedmetadata", () => {
      if (state.player.audio !== audio) return;
      state.player.loading = false;
      state.player.duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      syncAudioUI();
    });
    audio.addEventListener("durationchange", () => {
      if (state.player.audio !== audio) return;
      state.player.duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      syncAudioUI();
    });
    audio.addEventListener("timeupdate", () => {
      if (state.player.audio !== audio) return;
      state.player.currentTime = audio.currentTime || 0;
      syncAudioUI();
    });
    audio.addEventListener("play", () => {
      if (state.player.audio !== audio) return;
      state.player.playing = true;
      state.player.loading = false;
      syncAudioUI();
    });
    audio.addEventListener("pause", () => {
      if (state.player.audio !== audio) return;
      state.player.playing = false;
      syncAudioUI();
    });
    audio.addEventListener("ended", () => {
      if (state.player.audio !== audio) return;
      state.player.playing = false;
      state.player.currentTime = state.player.duration || audio.currentTime || 0;
      syncAudioUI();
    });
    audio.addEventListener("error", () => {
      if (state.player.audio !== audio) return;
      state.player.loading = false;
      state.player.playing = false;
      state.player.error = "语音加载失败，可能已过期或被清理。";
      syncAudioUI();
    });
    return next;
  }

  async function playAudio(key, file, { auto = false } = {}) {
    const p = ensureAudio(key, file);
    if (p.error) {
      resetAudio();
      return playAudio(key, file, { auto });
    }
    if (!p.audio) return;
    try {
      await p.audio.play();
    } catch (err) {
      if (err && err.name === "NotAllowedError") {
        if (auto) toast("语音已生成，点击消息下方的播放按钮收听");
        else toast("浏览器阻止了播放，请再点一次播放按钮", true);
      } else if (err && err.name !== "AbortError") {
        p.error = "语音播放失败，请检查浏览器音频权限。";
        syncAudioUI();
        toast(p.error, true);
      }
    }
  }

  function toggleAudio(key, file) {
    const p = state.player;
    if (p.key === key && p.audio) {
      if (p.playing) {
        p.audio.pause();
        return;
      }
      if (p.audio.ended || (Number.isFinite(p.duration) && p.duration > 0 && p.currentTime >= p.duration - 0.05)) {
        try { p.audio.currentTime = 0; } catch { /* ignore */ }
      }
      playAudio(key, file, { auto: false });
      return;
    }
    playAudio(key, file, { auto: false });
  }

  function seekAudio(value) {
    const p = state.player;
    if (!p.audio || !Number.isFinite(p.duration) || p.duration <= 0) return;
    const ratio = Math.min(1, Math.max(0, Number(value) / 1000));
    const t = ratio * p.duration;
    try { p.audio.currentTime = t; } catch { /* ignore */ }
    p.currentTime = t;
    syncAudioUI();
  }

  function buildAudioBar(m, idx) {
    const file = m.audio.file;
    const bar = document.createElement("div");
    bar.className = "audio-bar";
    bar.dataset.audioKey = audioKeyFor(state.conv, idx, m);
    bar.dataset.audioFile = file;
    bar.title = "小爱原声";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "audio-play";
    btn.dataset.audioPlay = "1";
    btn.setAttribute("aria-label", "播放语音");
    btn.title = "播放语音";
    btn.innerHTML = ICON_PLAY;

    const range = document.createElement("input");
    range.type = "range";
    range.className = "audio-range";
    range.min = "0";
    range.max = "1000";
    range.step = "1";
    range.value = "0";
    range.disabled = true;
    range.dataset.audioSeek = "1";
    range.setAttribute("aria-label", "语音播放进度");

    const time = document.createElement("span");
    time.className = "audio-time";
    time.textContent = "0:00";

    const err = document.createElement("span");
    err.className = "audio-error";
    err.hidden = true;

    bar.appendChild(btn);
    bar.appendChild(range);
    bar.appendChild(time);
    bar.appendChild(err);
    return bar;
  }

  function renderMessage(m, idx, isLast) {
    if (m.role === "user") {
      const wrap = document.createElement("div");
      wrap.className = "msg user";
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      bubble.textContent = m.content || "";
      wrap.appendChild(bubble);
      return wrap;
    }

    const wrap = document.createElement("div");
    wrap.className = "msg assistant";

    const card = document.createElement("div");
    card.className = "assistant-card";

    if (m.reasoning) {
      const det = document.createElement("details");
      det.className = "reasoning";
      if (m._streaming) det.open = true;
      const sum = document.createElement("summary");
      sum.textContent = m._streaming ? "思考中…" : "思考过程";
      const body = document.createElement("div");
      body.className = "reasoning-body";
      body.textContent = m.reasoning;
      det.appendChild(sum);
      det.appendChild(body);
      card.appendChild(det);
    }

    if (Array.isArray(m.tools) && m.tools.length) card.appendChild(renderToolList(m.tools));

    if (m.notice) {
      const note = document.createElement("div");
      note.className = "msg-notice";
      note.textContent = m.notice;
      card.appendChild(note);
    }

    const content = document.createElement("div");
    content.className = "md";
    if (m.content) content.innerHTML = renderMarkdown(m.content);
    if (isLast && m._streaming && !m.content) {
      const typing = document.createElement("div");
      typing.className = "typing";
      typing.innerHTML = "<i></i><i></i><i></i>";
      content.appendChild(typing);
    }
    card.appendChild(content);

    if (m.error) {
      const err = document.createElement("div");
      err.className = "msg-error";
      err.textContent = m.error;
      card.appendChild(err);
    }

    if (m.audio && AUDIO_FILE_RE.test(String(m.audio.file || ""))) {
      card.appendChild(buildAudioBar(m, idx));
    }

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const left = document.createElement("span");
    const bits = [];
    if (m.model) bits.push(modelShortName(m.model));
    if (isLast && m._streaming) bits.push("生成中…");
    else if (m.stopped) bits.push("已停止");
    left.textContent = bits.join(" · ");
    meta.appendChild(left);
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    meta.appendChild(spacer);
    if (m.content) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "link-btn";
      copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", () => copyText(m.content, copyBtn));
      meta.appendChild(copyBtn);
    }

    wrap.appendChild(card);
    wrap.appendChild(meta);
    return wrap;
  }

  function renderMessages({ keepScroll = false } = {}) {
    const box = els.messages;
    const stick = keepScroll ? isNearBottom() : true;
    const prevTop = box.scrollTop;
    box.textContent = "";
    const msgs = state.conv && Array.isArray(state.conv.messages) ? state.conv.messages : [];

    if (!msgs.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const h = document.createElement("h1");
      h.textContent = "有什么可以帮你？";
      const p1 = document.createElement("p");
      p1.textContent = "在顶部选择供应商和模型，输入消息开始聊天。";
      const p2 = document.createElement("p");
      p2.textContent = "开启「Magpie 工具」后，模型可以直接读取和编辑 Magpie 的供应商、路由组、网关密钥、插件与设置。";
      const chips = document.createElement("div");
      chips.className = "chips";
      for (const t of ["今天 Magpie 的用量怎么样？", "现在有哪些供应商和模型？", "列出 Magpie 的路由组"]) {
        const c = document.createElement("button");
        c.type = "button";
        c.className = "chip";
        c.textContent = t;
        c.addEventListener("click", () => {
          els.input.value = t + "：";
          autosizeInput();
          updateComposer();
          els.input.focus();
        });
        chips.appendChild(c);
      }
      empty.appendChild(h);
      empty.appendChild(p1);
      empty.appendChild(p2);
      empty.appendChild(chips);
      box.appendChild(empty);
      syncAudioUI();
      return;
    }

    const inner = document.createElement("div");
    inner.className = "messages-inner";
    msgs.forEach((m, idx) => {
      inner.appendChild(renderMessage(m, idx, idx === msgs.length - 1));
    });
    box.appendChild(inner);
    if (stick) box.scrollTop = box.scrollHeight;
    else box.scrollTop = prevTop;
    syncAudioUI();
  }

  let pendingFrame = false;
  function scheduleStreamRender() {
    if (pendingFrame) return;
    pendingFrame = true;
    const run = () => {
      pendingFrame = false;
      renderMessages({ keepScroll: true });
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 50);
  }

  // ---------------- 复制 ----------------

  async function copyText(text, btn) {
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    if (btn) {
      const old = btn.textContent;
      btn.textContent = ok ? "已复制" : "复制失败";
      setTimeout(() => {
        btn.textContent = old;
      }, 1200);
    } else {
      toast(ok ? "已复制" : "复制失败", !ok);
    }
  }

  // ---------------- 对话流 ----------------

  function setBusy(on) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ magpie: 1, method: "busy", params: { busy: !!on } }, "*");
      }
    } catch {
      /* 不在框架里 */
    }
  }

  async function sendMessage() {
    if (state.streaming) return;
    const text = els.input.value.trim();
    if (!text) return;
    if (!state.selModel) {
      toast("没有可用的模型：请先检查 Magpie 网关的供应商配置", true);
      return;
    }
    if (isAivsSelected() && Array.from(text).length > 200) {
      toast("小爱单次最多支持 200 个字符，请缩短消息后重试", true);
      return;
    }
    if (!state.conv) newConversation({ focus: false, silent: true });
    const conv = state.conv;
    conv.provider = state.selProvider || conv.provider;
    conv.model = state.selModel || conv.model;

    conv.messages.push({ role: "user", content: text, ts: Date.now() });
    if (conv.messages.length === 1 && (!conv.title || conv.title === "新会话")) conv.title = deriveTitle(text);
    els.input.value = "";
    autosizeInput();
    renderMessages();
    scrollBottom();
    updateComposer();

    // 先把用户消息存下来（第一次会创建聊天窗口）
    await saveConversation();
    if (state.conv !== conv) return; // 理论上不会发生（生成中禁止切换）

    const history = conv.messages
      .filter((m) => m && (m.role === "user" || m.role === "assistant"))
      .filter((m) => (m.content || "").trim() || (m.role === "assistant" && Array.isArray(m.tools) && m.tools.length))
      .map((m) => {
        const o = { role: m.role, content: m.content || "" };
        if (m.role === "assistant" && Array.isArray(m.tools) && m.tools.length) {
          o.tools = m.tools.map((t) => ({
            id: t.id,
            name: t.name,
            args: t.args && typeof t.args === "object" ? t.args : {},
            result: String(t.result || ""),
            error: t.error === true,
          }));
        }
        return o;
      });

    const asst = { role: "assistant", content: "", reasoning: "", model: conv.model, ts: Date.now(), _streaming: true, _autoPlayed: false };
    conv.messages.push(asst);
    renderMessages();
    scrollBottom();
    await runStream(asst, conv.model, history);
  }

  async function runStream(asst, model, messages) {
    const reqId = uid("r");
    const myAbort = new AbortController();
    state.streaming = true;
    state.requestId = reqId;
    state.streamAbort = myAbort;
    setBusy(true);
    updateComposer();
    renderMessages({ keepScroll: true });

    let sawError = false;
    try {
      const body = { id: reqId, model, messages, tools: state.toolsEnabled !== false };
      if (state.effort) body.reasoningEffort = state.effort;
      if (state.settings.system) body.system = state.settings.system;
      const res = await fetch("api/chat", {
        method: "POST",
        headers: CHAT_TOKEN ? { "content-type": "application/json", "x-chat-token": CHAT_TOKEN } : { "content-type": "application/json" },
        body: JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        signal: myAbort.signal,
      });

      if (!res.ok) {
        let msg = "";
        try {
          const raw = await res.text();
          const j = JSON.parse(raw);
          msg = (j && (j.error || j.message)) || raw;
        } catch {
          /* 忽略解析失败 */
        }
        throw new Error(typeof msg === "string" && msg ? msg : "请求失败（HTTP " + res.status + "）");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const handleBlock = (block) => {
        const payload = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n")
          .trim();
        if (!payload) return;
        let ev;
        try {
          ev = JSON.parse(payload);
        } catch {
          return;
        }
        if (!ev || typeof ev !== "object") return;
        if (ev.type === "reasoning" && ev.text) {
          asst.reasoning += ev.text;
          scheduleStreamRender();
        } else if (ev.type === "delta" && ev.text) {
          asst.content += ev.text;
          scheduleStreamRender();
        } else if (ev.type === "tool_start") {
          if (!Array.isArray(asst.tools)) asst.tools = [];
          asst.tools.push({ id: ev.id, name: ev.name, args: ev.args && typeof ev.args === "object" ? ev.args : {}, running: true });
          scheduleStreamRender();
        } else if (ev.type === "tool_result") {
          if (!Array.isArray(asst.tools)) asst.tools = [];
          let t = asst.tools.find((x) => x && x.id === ev.id);
          if (!t) {
            t = { id: ev.id, name: ev.name || "", args: {}, running: true };
            asst.tools.push(t);
          }
          t.running = false;
          t.ok = ev.ok !== false;
          t.error = ev.ok === false;
          t.summary = ev.summary || "";
          t.result = String(ev.result || "");
          scheduleStreamRender();
        } else if (ev.type === "notice" && ev.message) {
          asst.notice = String(ev.message);
          scheduleStreamRender();
        } else if (ev.type === "voice" && typeof ev.file === "string" && AUDIO_FILE_RE.test(ev.file)) {
          asst.audio = { file: ev.file, mime: "audio/mpeg" };
          scheduleStreamRender();
        } else if (ev.type === "error" && ev.message) {
          asst.error = String(ev.message);
          sawError = true;
          scheduleStreamRender();
        } else if (ev.type === "done") {
          if (ev.stopped) asst.stopped = true;
          if (Array.isArray(asst.tools)) for (const t of asst.tools) if (t) t.running = false;
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          handleBlock(block);
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, "\n");
      if (buffer.trim()) handleBlock(buffer);
      if (!sawError && !asst.content && !asst.reasoning && !asst.stopped && !(Array.isArray(asst.tools) && asst.tools.length)) {
        asst.error = "模型没有返回任何内容";
      }
    } catch (err) {
      if (myAbort.signal.aborted) {
        asst.stopped = true;
      } else {
        asst.error = err && err.message ? err.message : String(err);
        sawError = true;
      }
    } finally {
      asst._streaming = false;
      if (Array.isArray(asst.tools)) for (const t of asst.tools) if (t) t.running = false;
      state.streaming = false;
      state.streamAbort = null;
      state.requestId = "";
      setBusy(false);
      if (asst.stopped && !asst.content && !asst.reasoning && !(Array.isArray(asst.tools) && asst.tools.length) && !asst.error) asst.error = "已停止生成";
      renderMessages({ keepScroll: true });
      updateComposer();
      await saveConversation();
      if (state.settings.voiceAutoplay === true && asst.audio && !asst.error && !asst._autoPlayed && state.conv && Array.isArray(state.conv.messages)) {
        const idx = state.conv.messages.indexOf(asst);
        if (idx >= 0) {
          asst._autoPlayed = true;
          playAudio(audioKeyFor(state.conv, idx, asst), asst.audio.file, { auto: true });
        }
      }
    }
  }

  function stopStreaming() {
    if (!state.streaming) return;
    const id = state.requestId;
    try {
      api("api/chat/stop", { method: "POST", body: { id } }).catch(() => {});
    } catch {
      /* ignore */
    }
    try {
      if (state.streamAbort) state.streamAbort.abort();
    } catch {
      /* ignore */
    }
  }

  // ---------------- 输入框与状态 ----------------

  function autosizeInput() {
    const el = els.input;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight || 24, 180) + "px";
  }

  function updateComposer() {
    const btn = els.send;
    btn.classList.toggle("stop", state.streaming);
    btn.innerHTML = state.streaming ? ICON_STOP : ICON_SEND;
    btn.title = state.streaming ? "停止生成（Esc）" : "发送（Enter）";
    btn.setAttribute("aria-label", btn.title);
    btn.disabled = state.streaming ? false : !els.input.value.trim();
    els.saveChat.disabled = state.streaming;
    if (els.composerModel) els.composerModel.textContent = state.selModel ? modelShortName(state.selModel) : "未选择模型";
    const m = modelById(state.selModel);
    const aivs = isAivsSelected();
    const supportsTools = state.selModel ? (aivs ? false : (m ? m.toolCall !== false : true)) : true;
    if (els.toolsToggle) {
      const on = supportsTools && state.toolsEnabled !== false;
      els.toolsToggle.disabled = !supportsTools;
      els.toolsToggle.classList.toggle("off", !on);
      els.toolsToggle.classList.toggle("unsupported", !supportsTools);
      els.toolsToggle.setAttribute("aria-pressed", on ? "true" : "false");
      els.toolsToggle.title = !supportsTools
        ? "当前模型不支持 Magpie 工具调用，将按普通聊天运行"
        : on
          ? "Magpie 工具已开启：模型可以访问和编辑 Magpie 的内容（供应商、路由组、网关密钥、插件、设置等）。点击关闭"
          : "Magpie 工具已关闭：模型不能访问或编辑 Magpie。点击开启";
    }
    if (els.voiceToggle) {
      const on = aivs && state.voiceAutoplay === true;
      els.voiceToggle.disabled = !aivs;
      els.voiceToggle.classList.toggle("off", !on);
      els.voiceToggle.classList.toggle("unsupported", !aivs);
      els.voiceToggle.setAttribute("aria-pressed", on ? "true" : "false");
      els.voiceToggle.title = !aivs
        ? "自动播放语音仅支持小爱 AIVS 模型；已有语音仍可在消息下方播放"
        : on
          ? "小爱 AIVS 新回复会自动播放原声。点击关闭"
          : "小爱 AIVS 新回复生成后自动播放原声。点击开启";
    }
    if (els.composerHint) {
      els.composerHint.textContent = aivs
        ? "Enter 发送 · Shift+Enter 换行 · Esc 停止生成 · 小爱单次最多 200 字"
        : "Enter 发送 · Shift+Enter 换行 · Esc 停止生成";
    }
  }

  // ---------------- 提示条 / 模型刷新 ----------------

  function showNotice(text, onRetry) {
    const n = els.notice;
    n.textContent = "";
    if (!text) {
      n.hidden = true;
      return;
    }
    n.hidden = false;
    const span = document.createElement("span");
    span.textContent = text;
    n.appendChild(span);
    if (typeof onRetry === "function") {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn";
      b.textContent = "重试";
      b.addEventListener("click", onRetry);
      n.appendChild(b);
    }
  }

  async function refreshModels() {
    showNotice("");
    try {
      const got = await api("api/models");
      state.providers = got.providers || [];
      state.models = got.models || [];
      state.gatewayError = got.gatewayError || "";
    } catch (err) {
      state.gatewayError = err && err.message ? err.message : String(err);
    }
    if (state.gatewayError) showNotice("无法获取模型列表：" + state.gatewayError + "（请检查 Magpie 的供应商配置）", () => refreshModels());
    initSelection(true);
    renderSelectors();
    renderEffort();
    updateComposer();
  }

  // ---------------- 事件绑定与启动 ----------------

  let eventsBound = false;
  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;
    els.newChat.addEventListener("click", () => newConversation());
    els.saveChat.addEventListener("click", () => saveConversation({ manual: true }));
    els.toggleSide.addEventListener("click", () => els.app.classList.toggle("collapsed"));
    if (els.toolsToggle) {
      els.toolsToggle.addEventListener("click", () => {
        state.toolsEnabled = state.toolsEnabled === false;
        updateComposer();
        api("api/settings", { method: "POST", body: { magpieTools: state.toolsEnabled } })
          .then((saved) => { if (saved) state.settings = Object.assign({}, state.settings, saved); })
          .catch(() => {});
      });
    }
    if (els.voiceToggle) {
      els.voiceToggle.addEventListener("click", () => {
        if (!isAivsSelected()) return;
        state.voiceAutoplay = state.voiceAutoplay !== true;
        state.settings.voiceAutoplay = state.voiceAutoplay;
        updateComposer();
        api("api/settings", { method: "POST", body: { voiceAutoplay: state.voiceAutoplay } })
          .then((saved) => { if (saved) state.settings = Object.assign({}, state.settings, saved); })
          .catch(() => {});
      });
    }
    els.messages.addEventListener("click", () => {
      if (window.innerWidth < 760) els.app.classList.add("collapsed");
    });

    els.providerSelect.addEventListener("change", () => {
      state.selProvider = els.providerSelect.value;
      const m = defaultModelForProvider(state.selProvider);
      state.selModel = m ? m.id : "";
      state.effort = "";
      renderSelectors();
      renderEffort();
      saveSelectionSettings();
      updateComposer();
    });

    els.modelSelect.addEventListener("change", () => {
      state.selModel = els.modelSelect.value;
      const m = modelById(state.selModel);
      if (m) state.selProvider = m.providerId;
      state.effort = "";
      renderSelectors();
      renderEffort();
      saveSelectionSettings();
      updateComposer();
    });

    els.effortSelect.addEventListener("change", () => {
      state.effort = els.effortSelect.value;
    });

    els.send.addEventListener("click", () => {
      if (state.streaming) stopStreaming();
      else sendMessage();
    });

    els.input.addEventListener("input", () => {
      autosizeInput();
      updateComposer();
    });

    els.input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        if (state.streaming) return;
        sendMessage();
      }
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && state.streaming) {
        ev.preventDefault();
        stopStreaming();
      }
    });

    els.messages.addEventListener("click", (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      const playBtn = target.closest("[data-audio-play]");
      if (playBtn) {
        const bar = playBtn.closest(".audio-bar");
        if (bar && bar.dataset.audioKey && AUDIO_FILE_RE.test(String(bar.dataset.audioFile || ""))) {
          ev.preventDefault();
          toggleAudio(bar.dataset.audioKey, bar.dataset.audioFile);
        }
        return;
      }
      const btn = target.closest("[data-copy-code]");
      if (!btn) return;
      const block = btn.closest(".code-block");
      const code = block ? block.querySelector("pre code") : null;
      if (code) copyText(code.textContent || "", btn);
    });
    els.messages.addEventListener("input", (ev) => {
      const target = ev.target;
      if (target && typeof target.matches === "function" && target.matches("[data-audio-seek]")) {
        seekAudio(Number(target.value) || 0);
      }
    });
  }

  async function boot() {
    bindEvents();
    if (window.innerWidth < 760) els.app.classList.add("collapsed");
    try {
      const data = await api("api/bootstrap");
      state.version = data.version || "";
      state.settings = Object.assign({ provider: "", model: "", system: "", lastModels: {}, magpieTools: true, voiceAutoplay: false }, data.settings || {});
      state.toolsEnabled = state.settings.magpieTools !== false;
      state.voiceAutoplay = state.settings.voiceAutoplay === true;
      state.providers = data.providers || [];
      state.models = data.models || [];
      state.conversations = data.conversations || [];
      state.gatewayError = data.gatewayError || "";
    } catch (err) {
      showNotice("无法连接到聊天服务：" + (err && err.message ? err.message : String(err)), () => boot());
      state.providers = [];
      state.models = [];
      state.conversations = [];
    }
    if (state.gatewayError) {
      showNotice("无法获取模型列表：" + state.gatewayError + "（请检查 Magpie 的供应商配置）", () => refreshModels());
    }
    initSelection(false);
    renderSelectors();
    renderEffort();
    renderConversations();
    newConversation({ focus: false, silent: true });
    updateComposer();
    autosizeInput();
    if (window.innerWidth >= 760) els.input.focus();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();