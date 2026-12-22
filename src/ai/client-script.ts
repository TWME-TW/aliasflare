/**
 * Browser script of the chat panel, served from /assets/assistant.js. Everything the model or a
 * stranger wrote is put on the page as text (textContent), never as HTML or a link.
 */
export const ASSISTANT_SCRIPT = `
(() => {
  "use strict";
  const panel = document.getElementById("assistant");
  const opener = document.querySelector("[data-assistant-open]");
  if (!panel || !opener) return;
  const log = panel.querySelector("[data-log]");
  const form = panel.querySelector("form[data-chat]");
  const input = form.querySelector("textarea");
  const sendButton = form.querySelector("button");
  const intro = panel.querySelector("[data-intro]");
  const working = panel.querySelector("[data-working]");
  const text = panel.dataset;
  const OPEN = "af-assistant-open";
  let loaded = false;
  let busy = false;

  const remember = (open) => { try { sessionStorage.setItem(OPEN, open ? "1" : ""); } catch {} };
  const remembered = () => { try { return sessionStorage.getItem(OPEN) === "1"; } catch { return false; } };
  const el = (tag, className, content) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  };
  const scroll = () => { log.scrollTop = log.scrollHeight; };
  const setBusy = (value) => {
    busy = value;
    working.hidden = !value;
    sendButton.disabled = value;
    for (const button of log.querySelectorAll("[data-answer]")) button.disabled = value;
    if (value) scroll();
  };
  const add = (node) => { intro.hidden = true; log.insertBefore(node, working); scroll(); return node; };
  const showError = (message) => add(el("p", "msg error", message)).setAttribute("role", "alert");

  const post = (url, body) => fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body || {}),
  });

  function card(item) {
    const box = el("div", "msg action");
    box.dataset.action = item.id;
    box.dataset.status = item.status;
    const head = el("p", "action-head");
    head.append(el("b", "", item.title), el("span", "pill" + (item.status === "done" ? " ok" : item.status === "pending" ? "" : " bad"), item.statusText));
    box.append(head);
    const pending = item.status === "pending";
    const pick = pending && item.fields.length > 1 && item.fields.every((field) => field.key);
    const list = el("div", "action-fields");
    for (const field of item.fields) {
      const row = el(pick ? "label" : "div", "action-field");
      if (pick) {
        const tick = el("input");
        tick.type = "checkbox";
        tick.checked = true;
        tick.value = field.key;
        row.append(tick);
      }
      const value = el("span", "action-value");
      const label = el("span", "action-label", field.label);
      if (field.sensitive) label.append(" ", el("span", "pill bad", text.msgSensitive));
      value.append(label);
      const change = el("span", "action-change");
      if (field.from !== undefined) change.append(el("del", "", field.from), el("span", "arrow", " → "));
      change.append(el(field.from !== undefined ? "ins" : "span", "", field.to));
      value.append(change);
      row.append(value);
      list.append(row);
    }
    box.append(list);
    if (pending) {
      if (item.passkey) box.append(el("p", "help", text.msgPasskey));
      const buttons = el("p", "action-buttons");
      const approve = el("button", "primary", text.msgApprove);
      const decline = el("button", "", text.msgDecline);
      for (const button of [approve, decline]) { button.type = "button"; button.dataset.answer = ""; buttons.append(button); }
      const ticks = [...box.querySelectorAll("input[type=checkbox]")];
      for (const tick of ticks) tick.addEventListener("change", () => { approve.disabled = busy || !ticks.some((t) => t.checked); });
      approve.addEventListener("click", () => answer(box, true, pick ? ticks.filter((t) => t.checked).map((t) => t.value) : undefined));
      decline.addEventListener("click", () => answer(box, false));
      box.append(buttons);
    }
    return box;
  }

  // Writing something else withdraws proposals that still wait; the server says when it has.
  function withdraw() {
    for (const box of log.querySelectorAll('[data-status="pending"]')) {
      box.dataset.status = "expired";
      box.querySelector(".action-buttons").remove();
      box.querySelector(".action-head .pill").textContent = text.msgExpired;
      for (const tick of box.querySelectorAll("input")) tick.disabled = true;
    }
  }

  function show(item) {
    if (item.type === "withdrawn") return withdraw();
    if (item.type === "action") add(card(item));
    else if (item.type === "error") showError(item.message);
    else if (item.type === "user" || item.type === "text") add(el("p", "msg " + (item.type === "user" ? "mine" : "theirs"), item.text));
  }

  // The server sends one JSON object per line while the turn runs.
  async function turn(body) {
    setBusy(true);
    try {
      const response = await post("/assistant/turn", body);
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || text.msgFailed);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let rest = "";
      for (;;) {
        const { done, value } = await reader.read();
        rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = rest.split("\\n");
        rest = lines.pop();
        for (const line of lines) if (line) show(JSON.parse(line));
        if (done) break;
      }
    } catch (error) {
      showError((error && error.name !== "TypeError" && error.message) || text.msgFailed);
    } finally {
      setBusy(false);
    }
  }

  async function answer(box, approve, keys) {
    if (busy) return;
    setBusy(true);
    let next = false;
    try {
      const send = () => post("/assistant/actions/" + encodeURIComponent(box.dataset.action), { approve, keys });
      let response = await send();
      let data = await response.json().catch(() => ({}));
      if (response.status === 403 && data.reauth && window.aliasflareReauth) {
        await window.aliasflareReauth();
        response = await send();
        data = await response.json().catch(() => ({}));
      }
      if (data.action) box.replaceWith(card(data.action));
      if (data.message) showError(data.message);
      if (!response.ok) throw new Error(data.error || text.msgFailed);
      next = !log.querySelector('[data-status="pending"]');
    } catch (error) {
      const cancelled = error && (error.name === "NotAllowedError" || error.name === "AbortError");
      showError(cancelled ? text.msgCancelled : (error && error.name !== "TypeError" && error.message) || text.msgFailed);
    } finally {
      setBusy(false);
    }
    // Every proposal has its answer: the assistant sees them and goes on.
    if (next) await turn({});
  }

  async function load() {
    loaded = true;
    try {
      const response = await fetch("/assistant/chat", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (!response.ok || response.redirected) throw new Error();
      const state = await response.json();
      for (const node of log.querySelectorAll(".msg")) node.remove();
      intro.hidden = state.items.length > 0;
      for (const item of state.items) show(item);
      setBusy(state.busy);
      // A turn started before this page was opened is still running.
      if (state.busy) setTimeout(load, 2000);
    } catch {
      setBusy(false);
      showError(text.msgFailed);
    }
  }

  const setOpen = (open, focus) => {
    panel.hidden = !open;
    document.body.classList.toggle("assistant-open", open);
    opener.setAttribute("aria-expanded", String(open));
    remember(open);
    if (open && !loaded) load();
    if (focus) (open ? input : opener).focus();
    if (open) scroll();
  };
  opener.addEventListener("click", () => setOpen(panel.hidden, true));
  panel.querySelector("[data-assistant-close]").addEventListener("click", () => setOpen(false, true));
  panel.addEventListener("keydown", (event) => { if (event.key === "Escape") setOpen(false, true); });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || busy) return;
    input.value = "";
    show({ type: "user", text: message });
    turn({ message });
  });
  input.addEventListener("keydown", (event) => {
    // Enter sends; Shift+Enter, and Enter that confirms an input method's word, do not.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); form.requestSubmit(); }
  });
  panel.querySelector("[data-assistant-new]").addEventListener("click", async () => {
    if (busy || !confirm(text.msgConfirmNew)) return;
    const response = await post("/assistant/new").catch(() => null);
    if (!response || !response.ok) return showError(text.msgFailed);
    for (const node of log.querySelectorAll(".msg")) node.remove();
    intro.hidden = false;
    input.focus();
  });

  opener.hidden = false;
  if (remembered()) setOpen(true, false);
})();
`;
