// Native Claude Code Web Workspace UI controller.
// Zero external dependencies, strict CSP compliant (no innerHTML, no inline styles, no hardcoded colors).

import { fmtMoney, fmtRelative, fmtTokens, h } from "./format.js";
import { t } from "./i18n.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_PENDING_ATTACHMENTS = 8;

/**
 * Parse bootstrap parameters from URL hash (e.g. #tab=workspace&token=...) and search (?tab=workspace).
 * Returns { view: "workspace"|"dashboard"|"", token: string, cleanHash: string, hadToken: boolean }.
 */
export function parseHashBootstrap(hashStr = "", searchStr = "") {
  const rawHash = String(hashStr || "").replace(/^#/, "");
  const hp = new URLSearchParams(rawHash);
  const token = String(hp.get("token") || "").trim();
  const hadToken = hp.has("token");
  if (hadToken) hp.delete("token");

  const hashTab = String(hp.get("tab") || "").trim().toLowerCase();
  let searchTab = "";
  try {
    searchTab = String(new URLSearchParams(String(searchStr || "")).get("tab") || "").trim().toLowerCase();
  } catch {}

  let view = "";
  if (hashTab === "workspace" || hashTab === "dashboard") view = hashTab;
  else if (searchTab === "workspace" || searchTab === "dashboard") view = searchTab;

  const remaining = hp.toString();
  const cleanHash = remaining ? `#${remaining}` : "";
  return { view, token, cleanHash, hadToken };
}

/** True when Enter should submit the composer (never during IME composition or Shift+Enter). */
export function shouldSendOnKeydown(e, composing = false) {
  if (!e || e.key !== "Enter") return false;
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (composing || e.isComposing || e.keyCode === 229 || e.which === 229) return false;
  return true;
}

/** Create a Tabler-style outline SVG icon via DOM API (no innerHTML). */
function svgIcon(elements, size = 14) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of elements) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.appendChild(node);
  }
  return svg;
}

const ICONS = {
  plus: () => svgIcon([["path", { d: "M12 5v14M5 12h14" }]], 14),
  folder: () => svgIcon([["path", { d: "M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" }]], 14),
  paperclip: () => svgIcon([["path", { d: "M15 7l-6.5 6.5a1.5 1.5 0 0 0 3 3L18 10a3 3 0 0 0-6-6l-6.5 6.5a4.5 4.5 0 0 0 9 9L20 13" }]], 15),
  send: () => svgIcon([["path", { d: "M10 14l11 -11" }], ["path", { d: "M21 3l-6.5 18a.55 .55 0 0 1 -1 0l-3.5 -7l-7 -3.5a.55 .55 0 0 1 0 -1l18 -6.5" }]], 14),
  stop: () => svgIcon([["rect", { x: "6", y: "6", width: "12", height: "12", rx: "2" }]], 14),
  copy: () => svgIcon([["rect", { x: "8", y: "8", width: "12", height: "12", rx: "2" }], ["path", { d: "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" }]], 13),
  edit: () => svgIcon([["path", { d: "M7 7H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-1" }], ["path", { d: "M20.385 6.585a2.1 2.1 0 0 0-2.97-2.97L9 12v3h3l8.385-8.415z" }]], 13),
  trash: () => svgIcon([["path", { d: "M4 7h16" }], ["path", { d: "M10 11v6M14 11v6" }], ["path", { d: "M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12" }], ["path", { d: "M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" }]], 13),
  tool: () => svgIcon([["path", { d: "M7 10h3v-3l-3.5 -3.5a6 6 0 0 1 8 8l6 6a2 2 0 0 1 -3 3l-6 -6a6 6 0 0 1 -8 -8l3.5 3.5" }]], 13),
  brain: () => svgIcon([["circle", { cx: "12", cy: "12", r: "8" }], ["path", { d: "M12 8v4l2.5 2.5" }]], 13),
  file: () => svgIcon([["path", { d: "M14 3v4a1 1 0 0 0 1 1h4" }], ["path", { d: "M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2z" }]], 13),
  download: () => svgIcon([["path", { d: "M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" }], ["path", { d: "M7 11l5 5l5-5" }], ["path", { d: "M12 4v12" }]], 13),
  shield: () => svgIcon([["path", { d: "M12 3a12 12 0 0 0 8.5 3A12 12 0 0 1 12 21 12 12 0 0 1 3.5 6 12 12 0 0 0 12 3" }]], 14),
};

/** Append inline formatted text (`code` and **bold**) safely using text nodes only. */
function appendInline(parent, text) {
  const s = String(text || "");
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(s.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("`")) {
      const code = document.createElement("code");
      code.className = "ws-inline-code";
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = tok.slice(2, -2);
      parent.appendChild(strong);
    }
    last = m.index + tok.length;
  }
  if (last < s.length) parent.appendChild(document.createTextNode(s.slice(last)));
}

/**
 * Safely render Markdown-lite (fenced code blocks, headings, lists, inline code/bold, paragraphs)
 * strictly with DOM nodes + textContent (zero innerHTML, immune to XSS).
 */
export function renderMarkdownSafe(container, rawText) {
  container.replaceChildren();
  const text = String(rawText || "");
  if (!text) return;

  // Split out fenced code blocks ```lang\n...\n```
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const fence = /^```([A-Za-z0-9._+-]*)\s*$/.exec(lines[i]);
    if (fence) {
      const lang = fence[1] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing ```
      const codeText = codeLines.join("\n");
      const copyBtn = h("button", { type: "button", class: "btn btn-quiet btn-xs ws-copy-btn" }, ICONS.copy(), h("span", { class: "ws-copy-lbl" }, t("ws.copyCode")));
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard?.writeText(codeText);
          const lbl = copyBtn.querySelector(".ws-copy-lbl");
          if (lbl) lbl.textContent = t("ws.copiedCode");
          setTimeout(() => {
            if (lbl) lbl.textContent = t("ws.copyCode");
          }, 1500);
        } catch {}
      });
      const pre = document.createElement("pre");
      pre.className = "ws-code-pre";
      const codeEl = document.createElement("code");
      codeEl.textContent = codeText;
      pre.appendChild(codeEl);
      container.appendChild(
        h(
          "div",
          { class: "ws-code-block" },
          h("div", { class: "ws-code-head" }, h("span", { class: "ws-code-lang" }, lang || "code"), copyBtn),
          pre,
        ),
      );
      continue;
    }

    // Blank lines
    if (!lines[i].trim()) {
      i += 1;
      continue;
    }

    // Heading (# / ## / ###)
    const heading = /^(#{1,3})\s+(.+)$/.exec(lines[i]);
    if (heading) {
      const tag = heading[1].length === 1 ? "h3" : heading[1].length === 2 ? "h4" : "h5";
      const el = document.createElement(tag);
      el.className = "ws-md-h";
      appendInline(el, heading[2]);
      container.appendChild(el);
      i += 1;
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(lines[i])) {
      const ul = document.createElement("ul");
      ul.className = "ws-md-list";
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInline(li, lines[i].replace(/^\s*[-*]\s+/, ""));
        ul.appendChild(li);
        i += 1;
      }
      container.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(lines[i])) {
      const ol = document.createElement("ol");
      ol.className = "ws-md-list ws-md-olist";
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement("li");
        appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ""));
        ol.appendChild(li);
        i += 1;
      }
      container.appendChild(ol);
      continue;
    }

    // Paragraph lines until blank / block boundary
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,3}\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    p.className = "ws-md-p";
    para.forEach((line, idx) => {
      if (idx > 0) p.appendChild(document.createElement("br"));
      appendInline(p, line);
    });
    container.appendChild(p);
  }
}

/** Parse one SSE frame block ("event: ...\ndata: ...") into { event, data }. */
export function parseSseFrame(frameText) {
  let event = "message";
  const dataLines = [];
  for (const raw of String(frameText || "").split(/\r?\n/)) {
    if (!raw || raw.startsWith(":")) continue;
    const idx = raw.indexOf(":");
    const field = idx >= 0 ? raw.slice(0, idx).trim() : raw.trim();
    const val = idx >= 0 ? raw.slice(idx + 1).replace(/^ /, "") : "";
    if (field === "event") event = val;
    else if (field === "data") dataLines.push(val);
  }
  if (!dataLines.length) return null;
  const joined = dataLines.join("\n");
  try {
    return { event, data: JSON.parse(joined) };
  } catch {
    return { event, data: { raw: joined } };
  }
}

function fmtDuration(ms) {
  const n = Number(ms) || 0;
  if (n <= 0) return "";
  if (n < 1000) return `${n}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("file_read_failed"));
    reader.readAsDataURL(file);
  });
}

/**
 * Create and mount the Workspace UI controller.
 */
export function createWorkspaceController({
  getCurrency = () => "CNY",
  getRate = () => 7.25,
  onUnauthorized = () => {},
  onRoleChange = () => {},
  onAnnounce = () => {},
} = {}) {
  const $ = (id) => document.getElementById(id);

  const state = {
    mounted: false,
    forbidden: false,
    status: {
      claudeBinAvailable: true,
      lockBusy: false,
      egressBlocked: false,
      activeSessionId: "",
      workspaceRoot: "",
      models: [],
      defaultPermissionMode: "bypassPermissions",
      permissionModes: ["bypassPermissions", "acceptEdits", "plan"],
    },
    projects: [],
    selectedProject: "default",
    sessions: [],
    activeSessionId: "",
    activeSession: null,
    messages: [],
    pendingAttachments: [],
    selectedModel: "",
    selectedPermissionMode: "bypassPermissions",
    permissionTouched: false,
    streaming: false,
    stopping: false,
    composing: false,
    renamingSessionId: "",
    confirmDeleteSessionId: "",
    filesOpen: false,
    filesLoading: false,
    projectFiles: [],
    filesTruncated: false,
    filePreview: null, // { path, name, kind, content, dataUrl, error }
    banner: null, // { kind: "warn"|"danger"|"forbidden", text: string }
    streamAbortController: null,
  };

  async function wsApi(path, opts = {}) {
    const res = await fetch(path, { credentials: "same-origin", ...opts });
    if (res.status === 401) {
      onUnauthorized();
      const err = new Error("unauthorized");
      err.status = 401;
      throw err;
    }
    let body = null;
    try {
      body = await res.json();
    } catch {}
    if (res.status === 403) {
      state.forbidden = true;
      setBanner("forbidden", t("ws.errForbidden"));
      renderAll();
      const err = new Error((body && body.error) || "forbidden");
      err.status = 403;
      throw err;
    }
    if (!res.ok || !body || body.ok === false) {
      const err = new Error((body && (body.message || body.error)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = body?.error || "";
      throw err;
    }
    state.forbidden = false;
    return body;
  }

  function setBanner(kind, text) {
    state.banner = text ? { kind, text } : null;
    renderBanner();
  }

  function renderBanner() {
    const box = $("wsBanner");
    if (!box) return;
    box.replaceChildren();
    if (!state.banner) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.className = `ws-banner ws-banner-${state.banner.kind}`;
    box.appendChild(h("p", { class: "ws-banner-text" }, state.banner.text));

    if (state.banner.kind === "forbidden") {
      const input = h("input", {
        id: "wsUnlockInput",
        type: "password",
        class: "ws-unlock-input",
        autocomplete: "current-password",
        spellcheck: "false",
        placeholder: t("ws.unlockPlaceholder"),
        "aria-label": t("ws.unlockLabel"),
      });
      const errEl = h("span", { class: "ws-unlock-err", role: "alert" });
      const btn = h("button", { type: "submit", class: "btn btn-ink btn-sm" }, t("ws.unlockSubmit"));
      const form = h("form", { class: "ws-unlock-form", novalidate: "novalidate" }, input, btn, errEl);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const tok = input.value.trim();
        if (!tok) return;
        btn.disabled = true;
        errEl.textContent = "";
        try {
          const r = await fetch("/api/auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: tok }),
          });
          if (!r.ok) {
            errEl.textContent = t("ws.unlockFailed");
            return;
          }
          let loginBody = null;
          try {
            loginBody = await r.json();
          } catch {}
          if (loginBody?.role) onRoleChange(loginBody.role);
          input.value = "";
          state.forbidden = false;
          setBanner(null, "");
          await refreshAll();
        } catch {
          errEl.textContent = t("ws.unlockFailed");
        } finally {
          btn.disabled = false;
        }
      });
      box.appendChild(form);
    }
  }

  function renderStatusPill() {
    const pill = $("wsStatusPill");
    if (!pill) return;
    const st = state.status;
    let tone = "ok";
    let text = t("ws.statusReady");
    if (st.egressBlocked) {
      tone = "danger";
      text = t("ws.statusEgressBlocked");
    } else if (state.streaming || st.lockBusy) {
      tone = "warn";
      text = t("ws.statusBusy");
    } else if (st.claudeBinAvailable === false) {
      tone = "danger";
      text = t("ws.statusUnavailable");
    }
    pill.dataset.tone = tone;
    pill.replaceChildren(h("span", { class: "ws-dot", "aria-hidden": "true" }), h("span", {}, text));
  }

  function renderProjects() {
    const sel = $("wsProjectSelect");
    if (!sel) return;
    const list = state.projects.length ? state.projects : [{ name: "default" }];
    if (!list.some((p) => p.name === state.selectedProject)) {
      state.selectedProject = list[0].name;
    }
    sel.replaceChildren(...list.map((p) => h("option", { value: p.name }, p.name)));
    sel.value = state.selectedProject;
  }

  function renderModelSelect() {
    const sel = $("wsModelSelect");
    if (!sel) return;
    const current = String(state.selectedModel || "").trim();
    const opts = [
      { id: "", label: t("ws.modelDefault") },
      { id: "sonnet", label: t("ws.modelSonnet") },
      { id: "opus", label: t("ws.modelOpus") },
      { id: "haiku", label: t("ws.modelHaiku") },
    ];
    if (current && !opts.some((o) => o.id === current)) {
      opts.push({ id: current, label: current });
    }
    sel.replaceChildren(
      ...opts.map((o) => h("option", { value: o.id, ...(o.id === current ? { selected: "" } : {}) }, o.label)),
    );
    sel.value = current;
    if (typeof sel.selectedIndex === "number" && sel.selectedIndex < 0) {
      sel.selectedIndex = 0;
    }
  }

  function renderPermSelect() {
    const sel = $("wsPermSelect");
    if (!sel) return;
    const current = state.selectedPermissionMode || "bypassPermissions";
    const opts = [
      { id: "bypassPermissions", label: t("ws.permBypass") },
      { id: "acceptEdits", label: t("ws.permAcceptEdits") },
      { id: "plan", label: t("ws.permPlan") },
    ];
    sel.replaceChildren(
      ...opts.map((o) => h("option", { value: o.id, ...(o.id === current ? { selected: "" } : {}) }, o.label)),
    );
    sel.value = current;
    sel.disabled = state.forbidden || state.streaming;
  }

  function renderSessions() {
    const ul = $("wsSessionList");
    if (!ul) return;
    if (!state.sessions.length) {
      ul.replaceChildren(h("li", { class: "ws-sessions-empty" }, t("ws.sessionsEmpty")));
      return;
    }
    const items = state.sessions.map((s) => {
      const active = s.id === state.activeSessionId;
      const titleText = s.title || t("ws.untitled");
      if (state.renamingSessionId === s.id) {
        const inp = h("input", {
          type: "text",
          class: "ws-rename-input",
          value: titleText,
          maxlength: "120",
          "aria-label": t("ws.renamePrompt"),
        });
        const saveBtn = h("button", { type: "submit", class: "btn btn-ink btn-xs" }, t("ws.renameSave"));
        const form = h("form", { class: "ws-rename-form" }, inp, saveBtn);
        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          const nextTitle = inp.value.trim();
          state.renamingSessionId = "";
          if (nextTitle && nextTitle !== s.title) {
            try {
              const out = await wsApi(`/api/v1/workspace/sessions/${encodeURIComponent(s.id)}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ title: nextTitle }),
              });
              s.title = out.session.title;
              if (state.activeSession && state.activeSession.id === s.id) state.activeSession.title = out.session.title;
            } catch (err) {
              setBanner("danger", t("ws.errGeneric", { err: err.message }));
            }
          }
          renderSessions();
          renderStageHeader();
        });
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            state.renamingSessionId = "";
            renderSessions();
          }
        });
        return h("li", { class: `ws-session-item${active ? " is-active" : ""}` }, form);
      }

      if (state.confirmDeleteSessionId === s.id) {
        const confirmBtn = h("button", { type: "button", class: "btn btn-danger-line btn-xs ws-del-confirm-btn" }, t("ws.deleteConfirmBtn"));
        const cancelBtn = h("button", { type: "button", class: "btn btn-quiet btn-xs ws-del-cancel-btn" }, t("ws.projectCancel"));
        confirmBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          state.confirmDeleteSessionId = "";
          if (state.streaming && state.activeSessionId === s.id) {
            setBanner("warn", t("ws.errSessionRunning"));
            renderSessions();
            return;
          }
          try {
            await wsApi(`/api/v1/workspace/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" });
            state.sessions = state.sessions.filter((x) => x.id !== s.id);
            if (state.activeSessionId === s.id) {
              state.activeSessionId = "";
              state.activeSession = null;
              state.messages = [];
              state.pendingAttachments = [];
            }
            onAnnounce(t("ws.deleted"));
            renderAll();
          } catch (err) {
            setBanner("danger", err.code === "session_running" ? t("ws.errSessionRunning") : t("ws.errGeneric", { err: err.message }));
            renderSessions();
          }
        });
        cancelBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.confirmDeleteSessionId = "";
          renderSessions();
        });
        return h(
          "li",
          { class: `ws-session-item ws-session-confirm${active ? " is-active" : ""}` },
          h(
            "div",
            { class: "ws-confirm-bar", role: "group", "aria-label": t("ws.deleteConfirm", { title: titleText }) },
            h("span", { class: "ws-confirm-text" }, t("ws.deleteConfirm", { title: titleText })),
            h("div", { class: "ws-confirm-actions" }, confirmBtn, cancelBtn),
          ),
        );
      }

      const mainBtn = h(
        "button",
        { type: "button", class: "ws-session-btn", "aria-current": active ? "true" : "false" },
        h("span", { class: "ws-session-title" }, titleText),
        h(
          "span",
          { class: "ws-session-meta" },
          h("span", { class: "ws-proj-tag" }, s.project || "default"),
          h("span", { class: "ws-time tnum" }, s.updated_at ? fmtRelative(s.updated_at) : ""),
        ),
      );
      mainBtn.addEventListener("click", () => selectSession(s.id));

      const renameBtn = h(
        "button",
        { type: "button", class: "ws-icon-btn", title: t("ws.rename"), "aria-label": t("ws.rename") },
        ICONS.edit(),
      );
      renameBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.confirmDeleteSessionId = "";
        state.renamingSessionId = s.id;
        renderSessions();
        ul.querySelector(".ws-rename-input")?.focus();
      });

      const delBtn = h(
        "button",
        { type: "button", class: "ws-icon-btn ws-icon-danger", title: t("ws.delete"), "aria-label": t("ws.delete") },
        ICONS.trash(),
      );
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (state.streaming && state.activeSessionId === s.id) {
          setBanner("warn", t("ws.errSessionRunning"));
          return;
        }
        state.renamingSessionId = "";
        state.confirmDeleteSessionId = s.id;
        renderSessions();
      });

      return h(
        "li",
        { class: `ws-session-item${active ? " is-active" : ""}` },
        mainBtn,
        h("div", { class: "ws-session-actions" }, renameBtn, delBtn),
      );
    });
    ul.replaceChildren(...items);
  }

  function renderStageHeader() {
    const titleEl = $("wsStageTitle");
    const metaEl = $("wsStageMeta");
    if (!titleEl || !metaEl) return;
    const sess = state.activeSession;
    titleEl.textContent = sess ? sess.title || t("ws.untitled") : t("ws.title");

    const chips = [];
    const proj = sess ? sess.project : state.selectedProject;
    chips.push(h("span", { class: "ws-meta-pill" }, ICONS.folder(), h("span", {}, proj || "default")));
    if (sess) {
      chips.push(
        h(
          "span",
          { class: `ws-meta-pill${sess.claude_session_id ? " ws-meta-pill-ok" : ""}` },
          sess.claude_session_id ? t("ws.continuing") : t("ws.freshContext"),
        ),
      );
      if (sess.turn_count > 0) {
        const statsText = t("ws.sessionStats", {
          turns: sess.turn_count,
          tokens: fmtTokens(sess.total_tokens || 0),
          cost: fmtMoney(sess.total_cost_usd || 0, getCurrency(), getRate()),
        });
        chips.push(h("span", { class: "ws-meta-stats tnum" }, statsText));
      }
    }
    metaEl.replaceChildren(...chips);
    renderFilesToggle();
  }

  function currentProjectName() {
    return (state.activeSession && state.activeSession.project) || state.selectedProject || "default";
  }

  function renderFilesToggle() {
    const btn = $("wsFilesToggleBtn");
    const lbl = $("wsFilesToggleLabel");
    const fileCount = state.projectFiles.filter((f) => f.kind === "file").length;
    if (lbl) lbl.textContent = t("ws.filesBtn", { n: fileCount });
    if (btn) btn.setAttribute("aria-expanded", String(state.filesOpen));
    const zip = $("wsFilesZipBtn");
    if (zip) {
      zip.setAttribute("href", `/api/v1/workspace/projects/${encodeURIComponent(currentProjectName())}/archive.zip`);
    }
  }

  function renderFilePreview() {
    const box = $("wsFilePreview");
    if (!box) return;
    const p = state.filePreview;
    if (!p) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    const closeBtn = h(
      "button",
      { type: "button", class: "btn btn-quiet btn-xs", "aria-label": t("ws.filesPreviewClose") },
      "×",
    );
    closeBtn.addEventListener("click", () => {
      state.filePreview = null;
      renderFilePreview();
    });
    const head = h(
      "div",
      { class: "ws-file-preview-head" },
      h("span", { class: "ws-file-preview-name", title: p.path || p.name }, p.name || p.path),
      closeBtn,
    );
    let body;
    if (p.error) {
      body = h("p", { class: "ws-file-preview-err" }, t("ws.filesPreviewFailed", { err: p.error }));
    } else if (p.kind === "image" && p.dataUrl) {
      body = h("div", { class: "ws-file-preview-img-wrap" }, h("img", { class: "ws-file-preview-img", src: p.dataUrl, alt: p.name }));
    } else {
      const pre = document.createElement("pre");
      pre.className = "ws-file-preview-pre";
      const code = document.createElement("code");
      code.textContent = p.content || "";
      pre.appendChild(code);
      body = pre;
    }
    box.replaceChildren(head, body);
  }

  function renderFilesDrawer() {
    const drawer = $("wsFilesDrawer");
    const list = $("wsFilesList");
    renderFilesToggle();
    if (!drawer || !list) return;
    drawer.hidden = !state.filesOpen;
    if (!state.filesOpen) return;
    renderFilePreview();
    if (state.filesLoading) {
      list.replaceChildren(h("p", { class: "ws-files-empty" }, t("ws.filesLoading")));
      return;
    }
    if (!state.projectFiles.length) {
      list.replaceChildren(h("p", { class: "ws-files-empty" }, t("ws.filesEmpty")));
      return;
    }
    const proj = currentProjectName();
    const rows = state.projectFiles.map((entry) => {
      const depth = Math.min(4, Math.max(0, String(entry.path || "").split("/").length - 1));
      const indentCls = depth > 0 ? ` ws-file-indent-${depth}` : "";
      if (entry.kind === "dir") {
        return h(
          "div",
          { class: `ws-file-row ws-file-dir${indentCls}` },
          h("span", { class: "ws-file-main" }, ICONS.folder(), h("span", { class: "ws-file-name", title: entry.path }, entry.name)),
        );
      }
      const dlHref = `/api/v1/workspace/projects/${encodeURIComponent(proj)}/download?path=${encodeURIComponent(entry.path)}`;
      const canPreview = entry.previewKind === "text" || entry.previewKind === "image";
      const mainEl = canPreview
        ? h(
            "button",
            { type: "button", class: "ws-file-main ws-file-open", title: entry.path },
            ICONS.file(),
            h("span", { class: "ws-file-name" }, entry.name),
          )
        : h(
            "span",
            { class: "ws-file-main", title: entry.path },
            ICONS.file(),
            h("span", { class: "ws-file-name" }, entry.name),
          );
      if (canPreview) {
        mainEl.addEventListener("click", () => openFilePreview(entry));
      }
      const dlLink = h(
        "a",
        { class: "btn btn-quiet btn-xs ws-file-dl", href: dlHref, download: entry.name, title: t("ws.filesDownload") },
        ICONS.download(),
        h("span", {}, t("ws.filesDownload")),
      );
      return h(
        "div",
        { class: `ws-file-row${indentCls}${state.filePreview?.path === entry.path ? " is-active" : ""}` },
        mainEl,
        h("span", { class: "ws-file-size tnum" }, fmtBytes(entry.size)),
        dlLink,
      );
    });
    if (state.filesTruncated) {
      rows.push(h("p", { class: "ws-files-empty" }, t("ws.filesTruncated", { n: state.projectFiles.length })));
    }
    list.replaceChildren(...rows);
  }

  async function refreshProjectFiles() {
    if (state.forbidden) return;
    const proj = currentProjectName();
    state.filesLoading = true;
    if (state.filesOpen) renderFilesDrawer();
    try {
      const out = await wsApi(`/api/v1/workspace/projects/${encodeURIComponent(proj)}/files`);
      state.projectFiles = Array.isArray(out.files) ? out.files : [];
      state.filesTruncated = Boolean(out.truncated);
    } catch {
      state.projectFiles = [];
      state.filesTruncated = false;
    } finally {
      state.filesLoading = false;
      renderFilesDrawer();
    }
  }

  async function openFilePreview(entry) {
    const proj = currentProjectName();
    try {
      const out = await wsApi(
        `/api/v1/workspace/projects/${encodeURIComponent(proj)}/file-preview?path=${encodeURIComponent(entry.path)}`,
      );
      state.filePreview = out;
    } catch (err) {
      state.filePreview = { path: entry.path, name: entry.name, error: err?.message || "preview_failed" };
    }
    renderFilesDrawer();
  }

  function renderToolCard(tool) {
    const statusText = tool.isError ? t("ws.toolError") : tool.done ? t("ws.toolDone") : t("ws.toolRunning");
    const statusCls = tool.isError ? "ws-tool-err" : tool.done ? "ws-tool-ok" : "ws-tool-run";
    const summary = h(
      "summary",
      { class: "ws-tool-summary" },
      h("span", { class: "ws-tool-icon" }, ICONS.tool()),
      h("span", { class: "ws-tool-name" }, tool.name || "Tool"),
      tool.summary ? h("span", { class: "ws-tool-arg" }, tool.summary) : null,
      h("span", { class: `ws-tool-state ${statusCls}` }, statusText),
    );
    const bodyParts = [];
    if (tool.input) {
      const pre = document.createElement("pre");
      pre.className = "ws-tool-pre";
      pre.textContent = tool.input;
      bodyParts.push(h("div", { class: "ws-tool-sec" }, h("span", { class: "ws-tool-lbl" }, t("ws.toolInput")), pre));
    }
    if (tool.output) {
      const pre = document.createElement("pre");
      pre.className = "ws-tool-pre";
      pre.textContent = tool.output;
      bodyParts.push(h("div", { class: "ws-tool-sec" }, h("span", { class: "ws-tool-lbl" }, t("ws.toolOutput")), pre));
    }
    return h("details", { class: "ws-tool" }, summary, h("div", { class: "ws-tool-body" }, ...bodyParts));
  }

  function renderAttachmentsRow(attachments, sessionId) {
    if (!Array.isArray(attachments) || !attachments.length) return null;
    const nodes = attachments.map((att) => {
      if (att.kind === "image") {
        const src =
          att.previewDataUrl ||
          (sessionId && att.safeName ? `/api/v1/workspace/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(att.safeName)}` : "");
        const img = src ? h("img", { class: "ws-att-thumb", src, alt: att.filename || "image" }) : null;
        return h("div", { class: "ws-att-card ws-att-image" }, img, h("span", { class: "ws-att-name" }, att.filename || att.safeName));
      }
      return h("div", { class: "ws-att-card" }, ICONS.file(), h("span", { class: "ws-att-name" }, att.filename || att.safeName));
    });
    return h("div", { class: "ws-msg-attachments" }, ...nodes);
  }

  function renderMessageNode(msg) {
    const isUser = msg.role === "user";
    const article = document.createElement("article");
    article.className = `ws-msg ${isUser ? "ws-msg-user" : "ws-msg-assistant"}`;
    article.dataset.msgId = msg.id || "";

    const head = h("div", { class: "ws-msg-head" }, h("span", { class: "ws-msg-role" }, isUser ? t("ws.roleUser") : t("ws.roleAssistant")));
    article.appendChild(head);

    if (isUser) {
      const attRow = renderAttachmentsRow(msg.attachments, msg.session_id || state.activeSessionId);
      if (attRow) article.appendChild(attRow);
      if (msg.content) {
        const body = document.createElement("div");
        body.className = "ws-msg-text";
        body.textContent = msg.content;
        article.appendChild(body);
      }
      return article;
    }

    // Assistant: Thinking collapsible hairline card
    if (msg.thinking) {
      const pre = document.createElement("pre");
      pre.className = "ws-thinking-body";
      pre.textContent = msg.thinking;
      article.appendChild(
        h(
          "details",
          { class: "ws-thinking" },
          h("summary", { class: "ws-thinking-summary" }, ICONS.brain(), h("span", {}, t("ws.thinking"))),
          pre,
        ),
      );
    }

    // Assistant: Tool calls
    if (Array.isArray(msg.tool_events) && msg.tool_events.length) {
      const wrap = h("div", { class: "ws-tools" }, ...msg.tool_events.map(renderToolCard));
      article.appendChild(wrap);
    }

    // Assistant: Safe Markdown body
    const bodyEl = document.createElement("div");
    bodyEl.className = "ws-msg-body";
    renderMarkdownSafe(bodyEl, msg.content);
    article.appendChild(bodyEl);

    // Assistant: Lightweight metadata footer
    const metaParts = [];
    if (msg.status === "streaming") {
      metaParts.push(h("span", { class: "ws-meta-badge ws-meta-badge-stream" }, t("ws.metaStreaming")));
    } else if (msg.status === "aborted") {
      metaParts.push(h("span", { class: "ws-meta-badge ws-meta-badge-warn" }, t("ws.metaAborted")));
    } else if (msg.status === "timeout") {
      metaParts.push(h("span", { class: "ws-meta-badge ws-meta-badge-warn" }, t("ws.metaTimeout")));
    } else if (msg.status === "interrupted") {
      metaParts.push(h("span", { class: "ws-meta-badge ws-meta-badge-warn" }, t("ws.metaInterrupted")));
    } else if (msg.status === "error") {
      metaParts.push(h("span", { class: "ws-meta-badge ws-meta-badge-err" }, t("ws.metaError")));
    }
    if (msg.duration_ms > 0) metaParts.push(h("span", { class: "tnum" }, fmtDuration(msg.duration_ms)));
    const u = msg.usage || {};
    const totTok = (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
    if (totTok > 0) metaParts.push(h("span", { class: "tnum" }, t("ws.metaTokens", { n: fmtTokens(totTok) })));
    if (msg.cost_usd > 0) metaParts.push(h("span", { class: "tnum" }, fmtMoney(msg.cost_usd, getCurrency(), getRate())));

    if (metaParts.length) {
      article.appendChild(h("div", { class: "ws-msg-meta" }, ...metaParts));
    }
    return article;
  }

  function renderEmptyState(timeline) {
    const proj = state.activeSession ? state.activeSession.project : state.selectedProject;
    const prompts = [
      { title: t("ws.quick1Title"), prompt: t("ws.quick1Prompt") },
      { title: t("ws.quick2Title"), prompt: t("ws.quick2Prompt") },
      { title: t("ws.quick3Title"), prompt: t("ws.quick3Prompt") },
      { title: t("ws.quick4Title"), prompt: t("ws.quick4Prompt") },
    ];
    const cards = prompts.map((item) => {
      const btn = h(
        "button",
        { type: "button", class: "ws-quick-card" },
        h("span", { class: "ws-quick-title" }, item.title),
        h("span", { class: "ws-quick-preview" }, item.prompt),
      );
      btn.addEventListener("click", () => {
        const inp = $("wsInput");
        if (inp) {
          inp.value = item.prompt;
          syncInputRows();
          inp.focus();
        }
      });
      return btn;
    });

    timeline.replaceChildren(
      h(
        "div",
        { class: "ws-empty" },
        h("h3", { class: "ws-empty-title" }, t("ws.emptyTitle")),
        h("p", { class: "ws-empty-desc" }, t("ws.emptyDesc")),
        h(
          "div",
          { class: "ws-empty-badges" },
          h("span", { class: "ws-empty-badge" }, ICONS.folder(), h("span", {}, t("ws.badgeProject", { project: proj || "default" }))),
          h("span", { class: "ws-empty-badge" }, ICONS.shield(), h("span", {}, t("ws.badgeIsolated"))),
        ),
        h("p", { class: "ws-quick-heading" }, t("ws.quickTitle")),
        h("div", { class: "ws-quick-grid" }, ...cards),
      ),
    );
  }

  function renderTimeline({ scrollBottom = false } = {}) {
    const timeline = $("wsTimeline");
    if (!timeline) return;
    if (!state.messages.length) {
      renderEmptyState(timeline);
      return;
    }
    timeline.replaceChildren(...state.messages.map(renderMessageNode));
    if (scrollBottom && typeof timeline.scrollHeight === "number") {
      timeline.scrollTop = timeline.scrollHeight;
    }
  }

  function renderPendingAttachments() {
    const bar = $("wsAttachList");
    if (!bar) return;
    if (!state.pendingAttachments.length) {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    bar.hidden = false;
    const chips = state.pendingAttachments.map((att, idx) => {
      const removeBtn = h(
        "button",
        { type: "button", class: "ws-chip-x", "aria-label": t("ws.attachRemove", { name: att.filename }) },
        "×",
      );
      removeBtn.addEventListener("click", () => {
        state.pendingAttachments.splice(idx, 1);
        renderPendingAttachments();
      });
      const preview =
        att.kind === "image" && att.previewDataUrl
          ? h("img", { class: "ws-chip-thumb", src: att.previewDataUrl, alt: att.filename })
          : ICONS.file();
      return h("span", { class: "ws-attach-chip" }, preview, h("span", { class: "ws-attach-chip-name" }, att.filename), removeBtn);
    });
    bar.replaceChildren(...chips);
  }

  function renderComposerControls() {
    const sendBtn = $("wsSendBtn");
    const abortBtn = $("wsAbortBtn");
    const input = $("wsInput");
    const attachBtn = $("wsAttachBtn");
    const permSel = $("wsPermSelect");
    if (sendBtn) {
      sendBtn.hidden = state.streaming;
      sendBtn.disabled = state.forbidden || state.status.claudeBinAvailable === false || state.status.egressBlocked === true;
    }
    if (abortBtn) {
      abortBtn.hidden = !state.streaming;
      abortBtn.disabled = state.stopping;
      const lbl = abortBtn.querySelector(".ws-abort-lbl");
      if (lbl) lbl.textContent = state.stopping ? t("ws.stopping") : t("ws.stop");
    }
    if (input) input.disabled = state.forbidden;
    if (attachBtn) attachBtn.disabled = state.forbidden || state.streaming;
    if (permSel) permSel.disabled = state.forbidden || state.streaming;
  }

  function renderAll() {
    renderBanner();
    renderStatusPill();
    renderProjects();
    renderModelSelect();
    renderPermSelect();
    renderSessions();
    renderStageHeader();
    renderFilesDrawer();
    renderTimeline();
    renderPendingAttachments();
    renderComposerControls();
  }

  function syncInputRows() {
    const inp = $("wsInput");
    if (!inp) return;
    const lines = String(inp.value || "").split("\n").length;
    inp.rows = Math.min(8, Math.max(2, lines));
  }

  // ---------- Actions ----------

  async function refreshAll() {
    if (state.forbidden) {
      renderAll();
      return;
    }
    try {
      const [status, projRes, sessRes] = await Promise.all([
        wsApi("/api/v1/workspace/status"),
        wsApi("/api/v1/workspace/projects"),
        wsApi("/api/v1/workspace/sessions"),
      ]);
      state.status = status;
      if (!state.permissionTouched && status.defaultPermissionMode) {
        state.selectedPermissionMode = status.defaultPermissionMode;
      }
      state.projects = Array.isArray(projRes.projects) ? projRes.projects : [];
      state.sessions = Array.isArray(sessRes.sessions) ? sessRes.sessions : [];
      if (status.egressBlocked) {
        setBanner("danger", t("ws.errEgressBlocked"));
      } else if (status.claudeBinAvailable === false) {
        setBanner("warn", t("ws.errUnavailable"));
      } else if (state.banner?.kind === "forbidden") {
        setBanner(null, "");
      }
      if (state.activeSessionId && state.sessions.some((s) => s.id === state.activeSessionId)) {
        await selectSession(state.activeSessionId, { silent: true });
      } else if (state.sessions.length > 0 && !state.activeSessionId) {
        await selectSession(state.sessions[0].id, { silent: true });
      } else {
        renderAll();
        void refreshProjectFiles();
      }
    } catch (err) {
      if (err?.status !== 401 && err?.status !== 403) {
        setBanner("danger", t("ws.errGeneric", { err: err?.message || "unknown" }));
      }
    }
  }

  async function selectSession(id, { silent = false } = {}) {
    if (!id) return;
    // Detach any prior SSE listener without killing the background turn.
    if (state.streamAbortController && state.activeSessionId !== id) {
      try { state.streamAbortController.abort(); } catch {}
      state.streamAbortController = null;
      state.streaming = false;
    }
    try {
      const detail = await wsApi(`/api/v1/workspace/sessions/${encodeURIComponent(id)}`);
      state.activeSessionId = detail.session.id;
      state.activeSession = detail.session;
      state.selectedProject = detail.session.project || "default";
      state.selectedModel = detail.session.model || "";
      state.messages = Array.isArray(detail.messages) ? detail.messages : [];
      state.pendingAttachments = [];
      state.filePreview = null;
      if (!silent) setBanner(null, "");
      renderAll();
      renderTimeline({ scrollBottom: true });
      void refreshProjectFiles();

      const lastMsg = state.messages.at(-1);
      const isLive =
        state.status.activeSessionId === detail.session.id ||
        (lastMsg && lastMsg.role === "assistant" && lastMsg.status === "streaming");
      if (isLive && !state.streaming) {
        void attachToSessionStream(detail.session.id);
      }
    } catch (err) {
      if (err?.status !== 401 && err?.status !== 403) {
        setBanner("danger", t("ws.errGeneric", { err: err?.message || "unknown" }));
      }
    }
  }

  async function ensureSession() {
    if (state.activeSessionId && state.activeSession) return state.activeSession;
    const created = await wsApi("/api/v1/workspace/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project: state.selectedProject || "default",
        model: state.selectedModel || "",
      }),
    });
    state.activeSession = created.session;
    state.activeSessionId = created.session.id;
    state.sessions = [created.session, ...state.sessions.filter((s) => s.id !== created.session.id)];
    state.messages = [];
    renderSessions();
    renderStageHeader();
    return created.session;
  }

  async function createNewChat() {
    if (state.streaming) return;
    setBanner(null, "");
    try {
      const created = await wsApi("/api/v1/workspace/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project: state.selectedProject || "default",
          model: state.selectedModel || "",
        }),
      });
      state.activeSession = created.session;
      state.activeSessionId = created.session.id;
      state.sessions = [created.session, ...state.sessions];
      state.messages = [];
      state.pendingAttachments = [];
      renderAll();
      $("wsInput")?.focus();
    } catch (err) {
      if (err?.status !== 401 && err?.status !== 403) {
        setBanner("danger", t("ws.errGeneric", { err: err?.message || "unknown" }));
      }
    }
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (state.pendingAttachments.length + files.length > MAX_PENDING_ATTACHMENTS) {
      setBanner("warn", t("ws.attachLimit"));
      return;
    }
    try {
      const sess = await ensureSession();
      for (const file of files) {
        onAnnounce(t("ws.attachUploading", { name: file.name || "file" }));
        const dataUrl = await readFileAsDataUrl(file);
        const comma = dataUrl.indexOf(",");
        const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
        const out = await wsApi("/api/v1/workspace/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: sess.id,
            filename: file.name || "pasted-image.png",
            mimeType: file.type || "",
            dataBase64: base64,
          }),
        });
        const att = { ...out.attachment };
        if (att.kind === "image") att.previewDataUrl = dataUrl;
        state.pendingAttachments.push(att);
        renderPendingAttachments();
      }
      setBanner(null, "");
    } catch (err) {
      if (err?.status !== 401 && err?.status !== 403) {
        setBanner("danger", t("ws.attachFailed", { err: err?.message || "upload_failed" }));
      }
    }
  }

  async function consumeSseResponse(res, handleFrame) {
    let buf = "";
    const processBuf = () => {
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        handleFrame(frame);
      }
    };
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        processBuf();
      }
      buf += dec.decode();
      processBuf();
      if (buf.trim()) handleFrame(buf);
    } else if (typeof res.text === "function") {
      buf = await res.text();
      processBuf();
      if (buf.trim()) handleFrame(buf);
    }
  }

  function makeStreamFrameHandler(sessionId, liveAssistant, tempUserMsg = null) {
    return (frameText) => {
      const parsed = parseSseFrame(frameText);
      if (!parsed) return;
      const { event, data } = parsed;
      if (event === "start") {
        if (data.assistantMessageId) liveAssistant.id = data.assistantMessageId;
        if (tempUserMsg && data.userMessage?.id) tempUserMsg.id = data.userMessage.id;
        if (data.title && state.activeSession) {
          state.activeSession.title = data.title;
          const sRow = state.sessions.find((x) => x.id === sessionId);
          if (sRow) sRow.title = data.title;
          renderSessions();
          renderStageHeader();
        }
        return;
      }
      if (event === "snapshot") {
        if (data.assistantMessageId) liveAssistant.id = data.assistantMessageId;
        liveAssistant.content = String(data.content || "");
        liveAssistant.thinking = String(data.thinking || "");
        liveAssistant.tool_events = Array.isArray(data.tool_events) ? data.tool_events : [];
        liveAssistant.status = "streaming";
        if (data.claudeSessionId && state.activeSession) {
          state.activeSession.claude_session_id = data.claudeSessionId;
          renderStageHeader();
        }
        renderTimeline({ scrollBottom: true });
        return;
      }
      if (event === "init") {
        if (data.claudeSessionId && state.activeSession) {
          state.activeSession.claude_session_id = data.claudeSessionId;
          renderStageHeader();
        }
        return;
      }
      if (event === "thinking") {
        liveAssistant.thinking += String(data.delta || "");
        renderTimeline({ scrollBottom: true });
        return;
      }
      if (event === "text") {
        liveAssistant.content += String(data.delta || "");
        renderTimeline({ scrollBottom: true });
        return;
      }
      if (event === "tool_use" && data.tool) {
        if (!liveAssistant.tool_events.some((x) => x.id === data.tool.id)) {
          liveAssistant.tool_events.push(data.tool);
        }
        renderTimeline({ scrollBottom: true });
        return;
      }
      if (event === "tool_result") {
        const item = liveAssistant.tool_events.find((x) => x.id === data.toolUseId);
        if (item) {
          item.output = String(data.output || "");
          item.isError = Boolean(data.isError);
          item.done = true;
        }
        renderTimeline({ scrollBottom: true });
        return;
      }
      if (event === "done" || event === "aborted" || event === "timeout") {
        if (data.message) Object.assign(liveAssistant, data.message);
        else liveAssistant.status = event === "aborted" ? "aborted" : event === "timeout" ? "timeout" : "done";
        if (data.session) {
          state.activeSession = data.session;
          state.sessions = [data.session, ...state.sessions.filter((x) => x.id !== data.session.id)];
        }
        renderSessions();
        renderStageHeader();
        renderTimeline({ scrollBottom: true });
        return;
      }
      if (event === "error") {
        if (data.assistantMessage) Object.assign(liveAssistant, data.assistantMessage);
        else {
          liveAssistant.status = "error";
          if (!liveAssistant.content && data.message) liveAssistant.content = String(data.message);
        }
        if (data.session) {
          state.activeSession = data.session;
          state.sessions = [data.session, ...state.sessions.filter((x) => x.id !== data.session.id)];
        }
        setBanner("danger", String(data.message || data.error || "error"));
        renderSessions();
        renderStageHeader();
        renderTimeline({ scrollBottom: true });
      }
    };
  }

  async function attachToSessionStream(sessionId) {
    if (!sessionId || state.streaming || state.forbidden) return;
    let liveAssistant = [...state.messages].reverse().find((m) => m.role === "assistant" && m.status === "streaming");
    if (!liveAssistant) {
      liveAssistant = {
        id: `tmp_re_${Date.now()}`,
        session_id: sessionId,
        role: "assistant",
        content: "",
        thinking: "",
        tool_events: [],
        usage: {},
        cost_usd: 0,
        duration_ms: 0,
        status: "streaming",
        created_at: Date.now(),
      };
      state.messages.push(liveAssistant);
    }

    state.streaming = true;
    state.stopping = false;
    state.status.lockBusy = true;
    renderStatusPill();
    renderComposerControls();
    renderTimeline({ scrollBottom: true });

    const ac = typeof AbortController === "function" ? new AbortController() : null;
    state.streamAbortController = ac;
    try {
      const res = await fetch(`/api/v1/workspace/sessions/${encodeURIComponent(sessionId)}/stream`, {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "text/event-stream" },
        ...(ac ? { signal: ac.signal } : {}),
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) return;
      await consumeSseResponse(res, makeStreamFrameHandler(sessionId, liveAssistant));
    } catch (err) {
      if (err?.name !== "AbortError") {
        setBanner("danger", t("ws.errGeneric", { err: err?.message || "stream_error" }));
      }
    } finally {
      if (state.streamAbortController === ac) {
        state.streamAbortController = null;
        state.streaming = false;
        state.stopping = false;
        state.status.lockBusy = false;
        state.status.activeSessionId = "";
        renderStatusPill();
        renderComposerControls();
        renderTimeline({ scrollBottom: true });
        void refreshProjectFiles();
      }
    }
  }

  async function sendMessage() {
    if (state.streaming || state.forbidden) return;
    const input = $("wsInput");
    const text = String(input?.value || "").trim();
    if (!text && state.pendingAttachments.length === 0) return;

    setBanner(null, "");
    let sess;
    try {
      sess = await ensureSession();
    } catch (err) {
      if (err?.status !== 401 && err?.status !== 403) {
        setBanner("danger", t("ws.errGeneric", { err: err?.message || "unknown" }));
      }
      return;
    }

    const outgoingAttachments = state.pendingAttachments.slice();
    const payloadAttachments = outgoingAttachments.map(({ previewDataUrl: _p, ...rest }) => rest);

    if (input) {
      input.value = "";
      syncInputRows();
    }
    state.pendingAttachments = [];
    renderPendingAttachments();

    const tempUserMsg = {
      id: `tmp_u_${Date.now()}`,
      session_id: sess.id,
      role: "user",
      content: text,
      attachments: outgoingAttachments,
      status: "done",
      created_at: Date.now(),
    };
    const liveAssistant = {
      id: `tmp_a_${Date.now()}`,
      session_id: sess.id,
      role: "assistant",
      content: "",
      thinking: "",
      tool_events: [],
      usage: {},
      cost_usd: 0,
      duration_ms: 0,
      status: "streaming",
      created_at: Date.now() + 1,
    };

    state.messages.push(tempUserMsg, liveAssistant);
    state.streaming = true;
    state.stopping = false;
    state.status.lockBusy = true;
    renderStatusPill();
    renderComposerControls();
    renderTimeline({ scrollBottom: true });

    const ac = typeof AbortController === "function" ? new AbortController() : null;
    state.streamAbortController = ac;

    try {
      const res = await fetch("/api/v1/workspace/chat", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          sessionId: sess.id,
          message: text,
          model: state.selectedModel || "",
          permissionMode: state.selectedPermissionMode || "bypassPermissions",
          attachments: payloadAttachments,
        }),
        ...(ac ? { signal: ac.signal } : {}),
      });

      if (res.status === 401) {
        state.messages.splice(-2, 2);
        onUnauthorized();
        return;
      }
      if (res.status === 403) {
        state.messages.splice(-2, 2);
        state.forbidden = true;
        setBanner("forbidden", t("ws.errForbidden"));
        return;
      }
      if (res.status === 409) {
        let j = null;
        try { j = await res.json(); } catch {}
        state.messages.splice(-2, 2);
        if (input) {
          input.value = text;
          syncInputRows();
        }
        state.pendingAttachments = outgoingAttachments;
        setBanner("warn", (j && j.message) || t("ws.errBusy"));
        return;
      }
      if (!res.ok) {
        let j = null;
        try { j = await res.json(); } catch {}
        liveAssistant.status = "error";
        liveAssistant.content = (j && (j.message || j.error)) || `HTTP ${res.status}`;
        if (j?.error === "egress_blocked") state.status.egressBlocked = true;
        setBanner("danger", liveAssistant.content);
        return;
      }

      await consumeSseResponse(res, makeStreamFrameHandler(sess.id, liveAssistant, tempUserMsg));
    } catch (err) {
      if (err?.name !== "AbortError") {
        liveAssistant.status = "error";
        if (!liveAssistant.content) liveAssistant.content = err?.message || "stream_error";
        setBanner("danger", t("ws.errGeneric", { err: err?.message || "stream_error" }));
      }
    } finally {
      state.streaming = false;
      state.stopping = false;
      state.streamAbortController = null;
      state.status.lockBusy = false;
      renderStatusPill();
      renderComposerControls();
      renderPendingAttachments();
      renderTimeline({ scrollBottom: true });
      void refreshProjectFiles();
    }
  }

  async function abortGeneration() {
    if (!state.streaming || state.stopping) return;
    state.stopping = true;
    renderComposerControls();
    try {
      await wsApi("/api/v1/workspace/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: state.activeSessionId }),
      });
    } catch {}
  }

  // ---------- Event wiring ----------

  function bindOnce() {
    if (state.mounted) return;
    state.mounted = true;

    $("wsNewChatBtn")?.addEventListener("click", createNewChat);

    $("wsProjectSelect")?.addEventListener("change", (e) => {
      state.selectedProject = e.target.value || "default";
      state.filePreview = null;
      if (!state.activeSession || state.messages.length === 0) {
        renderStageHeader();
        renderTimeline();
      }
      void refreshProjectFiles();
    });

    $("wsFilesToggleBtn")?.addEventListener("click", () => {
      state.filesOpen = !state.filesOpen;
      renderFilesDrawer();
      if (state.filesOpen) void refreshProjectFiles();
    });

    $("wsFilesRefreshBtn")?.addEventListener("click", () => {
      void refreshProjectFiles();
    });

    $("wsPermSelect")?.addEventListener("change", (e) => {
      state.selectedPermissionMode = e.target.value || "bypassPermissions";
      state.permissionTouched = true;
    });

    const newProjForm = $("wsNewProjectForm");
    const newProjInput = $("wsNewProjectInput");
    const newProjMsg = $("wsNewProjectMsg");

    $("wsNewProjectBtn")?.addEventListener("click", () => {
      if (!newProjForm) return;
      newProjForm.hidden = !newProjForm.hidden;
      if (newProjMsg) newProjMsg.textContent = "";
      if (!newProjForm.hidden) newProjInput?.focus();
    });
    $("wsNewProjectCancel")?.addEventListener("click", () => {
      if (newProjForm) newProjForm.hidden = true;
      if (newProjInput) newProjInput.value = "";
      if (newProjMsg) newProjMsg.textContent = "";
    });
    newProjForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = String(newProjInput?.value || "").trim();
      if (!name) return;
      if (newProjMsg) newProjMsg.textContent = "";
      try {
        const out = await wsApi("/api/v1/workspace/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        state.projects.push(out.project);
        state.selectedProject = out.project.name;
        if (newProjInput) newProjInput.value = "";
        newProjForm.hidden = true;
        renderProjects();
        renderStageHeader();
        renderTimeline();
        onAnnounce(t("ws.projectCreated", { name: out.project.name }));
      } catch (err) {
        if (newProjMsg) {
          newProjMsg.textContent =
            err.code === "project_exists"
              ? t("ws.projectExists")
              : err.code === "invalid_project_name"
                ? t("ws.projectInvalid")
                : err.message;
        }
      }
    });

    $("wsModelSelect")?.addEventListener("change", async (e) => {
      state.selectedModel = e.target.value || "";
      if (state.activeSessionId) {
        try {
          await wsApi(`/api/v1/workspace/sessions/${encodeURIComponent(state.activeSessionId)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: state.selectedModel }),
          });
          if (state.activeSession) state.activeSession.model = state.selectedModel;
        } catch {}
      }
    });

    const input = $("wsInput");
    input?.addEventListener("input", syncInputRows);
    input?.addEventListener("compositionstart", () => {
      state.composing = true;
    });
    input?.addEventListener("compositionend", () => {
      state.composing = false;
    });
    input?.addEventListener("keydown", (e) => {
      if (shouldSendOnKeydown(e, state.composing)) {
        e.preventDefault();
        sendMessage();
      }
    });
    input?.addEventListener("paste", (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const files = [];
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile?.();
          if (f) files.push(f);
        }
      }
      if (files.length) {
        e.preventDefault();
        uploadFiles(files);
      }
    });

    const fileInput = $("wsFileInput");
    $("wsAttachBtn")?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", () => {
      if (fileInput.files?.length) uploadFiles(fileInput.files);
      fileInput.value = "";
    });

    const composer = $("wsComposer");
    composer?.addEventListener("dragover", (e) => {
      e.preventDefault();
      composer.classList.add("is-dragging");
    });
    composer?.addEventListener("dragleave", (e) => {
      if (!composer.contains(e.relatedTarget)) composer.classList.remove("is-dragging");
    });
    composer?.addEventListener("drop", (e) => {
      e.preventDefault();
      composer.classList.remove("is-dragging");
      if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
    });

    $("wsSendBtn")?.addEventListener("click", sendMessage);
    $("wsAbortBtn")?.addEventListener("click", abortGeneration);
  }

  return {
    state,
    activate() {
      bindOnce();
      renderAll();
      return refreshAll();
    },
    relocalize() {
      if (!state.mounted) return;
      renderAll();
    },
    resetAuth() {
      state.forbidden = false;
      state.sessions = [];
      state.activeSessionId = "";
      state.activeSession = null;
      state.messages = [];
      state.pendingAttachments = [];
      setBanner(null, "");
    },
    sendMessage,
    abortGeneration,
    uploadFiles,
  };
}
