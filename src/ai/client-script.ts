import { MARKDOWN_SCRIPT } from "./markdown-script";

/**
 * Browser script of the chat panel, served from /assets/assistant.js. Everything the model or a
 * stranger wrote is put on the page as text (textContent), never as HTML; answers may have the
 * few elements that markdown-script.ts makes.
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
  const sendButton = form.querySelector("button.primary");
  const editNote = form.querySelector("[data-editing]");
  const stopButton = form.querySelector("[data-stop]");
  const intro = panel.querySelector("[data-intro]");
  const working = panel.querySelector("[data-working]");
  const stage = panel.querySelector("[data-stage]");
  const meter = panel.querySelector("[data-meter]");
  const text = panel.dataset;
  const language = document.documentElement.lang || undefined;
  const history = panel.querySelector("[data-history]");
  const historyButton = panel.querySelector("[data-assistant-history]");
  const newButton = panel.querySelector("[data-assistant-new]");
  const search = history.querySelector("input");
  const none = history.querySelector("[data-none]");
  const list = history.querySelector("ul");
  const OPEN = "af-assistant-open";
  const CHAT = "af-assistant-chat";
  let loaded = false;
  let busy = false;
  // The conversation on show; empty for a new one until its first message is sent.
  let chat = "";
  // Counts what was asked for, so an answer that comes late does not replace something newer.
  let view = 0;
  let listing = 0;
  // The row of the owner's message that is being changed.
  let editing = null;
  // While an answer is written: its row and text so far, the model's thinking, and the connection it comes over.
  let partial = null;
  let written = "";
  let thought = null;
  let connection = null;
  let stopping = false;
  // Since when the assistant has been at it, and the tokens it has written.
  let since = 0;
  let spent = "";
  let timer;

  const store = (key, value) => { try { sessionStorage.setItem(key, value); } catch {} };
  const stored = (key) => { try { return sessionStorage.getItem(key) || ""; } catch { return ""; } };
  const choose = (id) => { chat = id; store(CHAT, id || "new"); };
  const el = (tag, className, content) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  };
${MARKDOWN_SCRIPT}
  const scroll = () => { log.scrollTop = log.scrollHeight; };
  // Whoever scrolled up to read something is not pulled down again.
  const atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;

  const fill = (message, value) => message.replace(/\\{\\w+\\}/, () => value);
  const unit = (value, name) => new Intl.NumberFormat(language, { style: "unit", unit: name, unitDisplay: "narrow" }).format(value);
  const lasted = (seconds) => (seconds < 60 ? unit(seconds, "second") : unit(Math.floor(seconds / 60), "minute") + " " + unit(seconds % 60, "second"));
  const tokensOut = (count, exact) => fill(text.msgTokensOut, (exact ? "" : "~") + count.toLocaleString(language));
  const tick = () => {
    meter.textContent = [lasted(Math.max(0, Math.floor((Date.now() - since) / 1000))), spent].filter(Boolean).join(" · ");
  };
  // Announced to screen readers, so it is set only when it changes.
  const setStage = (label) => { if (stage.textContent !== label) stage.textContent = label; };
  // A turn this page did not start (elsewhere) does not keep it from showing another conversation.
  const setBusy = (value, elsewhere) => {
    busy = value;
    working.hidden = !value;
    clearInterval(timer);
    if (value) {
      setStage(text.msgWorking);
      since = Date.now();
      spent = "";
      tick();
      timer = setInterval(tick, 500);
    }
    offerStop(false);
    sendButton.disabled = value;
    historyButton.disabled = newButton.disabled = value && !elsewhere;
    for (const button of log.querySelectorAll("[data-answer], .msg-fork")) button.disabled = value;
  };
  // The running turn can be stopped with the button that otherwise sends.
  const offerStop = (offer) => {
    if (!offer && document.activeElement === stopButton) input.focus();
    stopButton.hidden = !offer;
    stopButton.disabled = false;
    sendButton.hidden = offer;
  };
  const add = (node) => {
    const follow = atEnd();
    intro.hidden = true;
    log.append(node);
    if (follow) scroll();
    return node;
  };
  const showError = (message) => add(el("p", "msg error", message)).setAttribute("role", "alert");

  const post = (url, body, signal) => fetch(url, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body || {}),
  });

  /** Shows a message's text on request, as the assistant would get it. */
  function peek(id) {
    const box = el("div", "mail-peek");
    const button = el("button", "ghost", text.msgMailShow);
    const body = el("div", "mail-text");
    button.type = "button";
    button.setAttribute("aria-expanded", "false");
    body.hidden = true;
    let there = false;
    button.addEventListener("click", async () => {
      body.hidden = !body.hidden;
      button.textContent = body.hidden ? text.msgMailShow : text.msgMailHide;
      button.setAttribute("aria-expanded", String(!body.hidden));
      if (body.hidden || there) return;
      there = true;
      body.replaceChildren(el("p", "help", text.msgWorking));
      try {
        const mail = await get("/assistant/mail/" + encodeURIComponent(id));
        body.replaceChildren(mail.text ? el("pre", "", mail.text) : el("p", "help", text.msgMailGone));
        if (mail.cut) body.append(el("p", "help", text.msgMailCut));
        if (mail.attachments.length) body.append(el("p", "help", fill(text.msgMailAttachments, mail.attachments.join(", "))));
      } catch {
        there = false;
        body.replaceChildren(el("p", "help", text.msgMailGone));
      }
    });
    box.append(button, body);
    return box;
  }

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
      const label = el("span", "action-label", field.label + (field.at ? " · " + when(field.at) : ""));
      if (field.sensitive) label.append(" ", el("span", "pill bad", text.msgSensitive));
      value.append(label);
      const change = el("span", "action-change");
      if (field.from !== undefined) change.append(el("del", "", field.from), el("span", "arrow", " → "));
      change.append(el(field.from !== undefined ? "ins" : "span", "", field.to));
      value.append(change);
      row.append(value);
      list.append(row);
      if (pending && field.mail) list.append(peek(field.mail));
    }
    box.append(list);
    if (pending) {
      if (item.note) box.append(el("p", "help", item.note));
      if (item.passkey) box.append(el("p", "help", text.msgPasskey));
      const buttons = el("p", "action-buttons");
      const approve = el("button", item.final ? "danger" : "primary", text.msgApprove);
      const decline = el("button", "", text.msgDecline);
      for (const button of [approve, decline]) { button.type = "button"; button.dataset.answer = ""; buttons.append(button); }
      const ticks = [...box.querySelectorAll("input[type=checkbox]")];
      for (const tick of ticks) tick.addEventListener("change", () => { approve.disabled = busy || !ticks.some((t) => t.checked); });
      approve.addEventListener("click", () => answer(box, { approve: true, keys: pick ? ticks.filter((t) => t.checked).map((t) => t.value) : undefined }));
      decline.addEventListener("click", () => answer(box, { approve: false }));
      box.append(buttons);
    }
    return box;
  }

  /** A question of the assistant. One click answers it, or ticks and a button where several options can be chosen. */
  function question(item) {
    const box = el("div", "msg action");
    box.dataset.action = item.id;
    box.dataset.status = item.status;
    box.append(el("p", "question", item.question));
    const pending = item.status === "pending";
    const several = pending && item.multiple;
    const list = el("div", "options");
    const ticks = [];
    item.options.forEach((option, index) => {
      const chosen = (item.chosen || []).includes(index);
      const row = el(several ? "label" : pending ? "button" : "div", "option" + (chosen ? " chosen" : ""));
      const words = el("span");
      words.append(el("b", "", (chosen ? "✓ " : "") + option.label));
      if (option.description) words.append(el("span", "help", option.description));
      if (several) {
        const tick = el("input");
        tick.type = "checkbox";
        ticks.push(tick);
        row.append(tick);
      } else if (pending) {
        row.type = "button";
        row.dataset.answer = "";
        row.addEventListener("click", () => answer(box, { approve: true, choice: [index] }));
      }
      row.append(words);
      list.append(row);
    });
    box.append(list);
    if (several) {
      const buttons = el("p", "action-buttons");
      const done = el("button", "primary", sendButton.textContent);
      done.type = "button";
      done.disabled = true;
      done.addEventListener("click", () => answer(box, { approve: true, choice: ticks.flatMap((tick, index) => (tick.checked ? [index] : [])) }));
      for (const tick of ticks) tick.addEventListener("change", () => { done.disabled = busy || !ticks.some((t) => t.checked); });
      buttons.append(done);
      box.append(buttons);
    }
    return box;
  }
  const cardOf = (item) => (item.type === "question" ? question(item) : card(item));

  // Writing something else withdraws proposals and questions that still wait; the server says when it has.
  function withdraw() {
    for (const box of log.querySelectorAll('[data-status="pending"]')) {
      box.dataset.status = "expired";
      box.querySelector(".action-buttons")?.remove();
      const pill = box.querySelector(".action-head .pill");
      if (pill) pill.textContent = text.msgExpired;
      // No longer an answer, so it stays off when the turn is over.
      for (const control of box.querySelectorAll("input, button")) { control.disabled = true; delete control.dataset.answer; }
    }
  }

  /** A message, with the button that starts a new conversation from it once the server has named it. */
  function said(item) {
    const own = item.type === "user";
    const row = el("div", "said " + (own ? "mine-row" : "theirs-row"));
    const box = own ? el("p", "msg mine", item.text) : el("div", "msg theirs md");
    if (!own) {
      box.append(...markdown(item.text));
      for (const code of box.querySelectorAll("pre")) code.append(copyButton(() => code.querySelector("code").textContent));
    }
    row.append(box);
    if (!own && item.seq) row.append(copyButton(() => item.text));
    name(row, item.seq);
    return row;
  }
  const icon = (kind) => panel.querySelector("template[data-" + kind + "]").content.firstElementChild.cloneNode(true);
  function copyButton(content) {
    const button = icon("copying");
    button.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(content()); } catch { return; }
      const inside = [...button.childNodes];
      if (button.dataset.done) return;
      button.dataset.done = "1";
      button.replaceChildren("✓");
      setTimeout(() => { button.replaceChildren(...inside); delete button.dataset.done; }, 1500);
    });
    return button;
  }
  function name(row, seq) {
    if (!row || !seq) return;
    row.dataset.seq = seq;
    const tool = (kind, action) => {
      const button = icon(kind);
      button.disabled = busy;
      button.addEventListener("click", action);
      row.append(button);
    };
    if (row.classList.contains("mine-row")) tool("edit", () => startEdit(row));
    tool("fork", () => fork(seq));
  }
  const lastOwn = () => [...log.querySelectorAll(".mine-row")].at(-1);

  // Changing a message: it goes back into the box, and what is sent replaces it and all that followed.
  function startEdit(row) {
    if (busy) return;
    stopEdit();
    editing = row;
    row.classList.add("hit");
    input.value = row.querySelector(".msg").textContent;
    editNote.hidden = false;
    input.focus();
  }
  function stopEdit() {
    if (!editing) return;
    editing.classList.remove("hit");
    editing = null;
    editNote.hidden = true;
    input.value = "";
  }
  editNote.querySelector("button").addEventListener("click", () => { stopEdit(); input.focus(); });

  /** An answer that did not come: says so, and offers to ask again or to change the message. */
  function showFailure(reason, body) {
    const box = el("div", "msg failed");
    box.setAttribute("role", "alert");
    box.append(el("b", "", "⚠ " + text.msgReplyFailed));
    if (reason) box.append(el("span", "", reason));
    const buttons = el("p", "action-buttons");
    const button = (label, className, action) => {
      const node = el("button", className, label);
      node.type = "button";
      node.addEventListener("click", () => { if (!busy) action(); });
      buttons.append(node);
    };
    const row = lastOwn();
    // A message the server has is not sent twice: going on asks for its answer again.
    button(text.msgRetry, "primary", () => turn(body && body.message && !(row && row.dataset.seq) ? body : {}));
    if (row) button(text.msgEdit, "", () => startEdit(row));
    box.append(buttons);
    add(box);
  }

  /** Takes away what only showed while an answer was written. */
  function endLive() {
    if (partial) partial.remove();
    if (thought) thought.remove();
    partial = thought = null;
    written = "";
  }

  /** A piece of the answer that is being written. Screen readers get the whole answer when it is there. */
  function live(item) {
    const follow = atEnd();
    if (item.kind === "tool") { if (item.text) setStage(item.text); }
    else setStage(item.kind === "text" ? text.msgWriting : text.msgThinking);
    if (item.kind === "thinking" && item.text) {
      if (!thought) {
        thought = el("p", "msg thought");
        thought.setAttribute("aria-live", "off");
        log.append(thought);
      }
      thought.append(item.text);
      thought.scrollTop = thought.scrollHeight;
    }
    if (item.kind === "text" && item.text) {
      if (thought) { thought.remove(); thought = null; }
      if (!partial) {
        partial = said({ type: "text", text: "" });
        partial.setAttribute("aria-live", "off");
        log.append(partial);
      }
      written += item.text;
      partial.firstElementChild.replaceChildren(...markdown(written));
    }
    if (item.tokens) spent = tokensOut(item.tokens, item.exact);
    tick();
    if (follow) scroll();
  }

  /** What a turn took, with a way to have the last answer written again. */
  function statsLine(item) {
    const line = el("p", "help stats", [lasted(item.seconds), item.output && tokensOut(item.output, item.exact), item.input && fill(text.msgTokensIn, item.input.toLocaleString(language))].filter(Boolean).join(" · "));
    for (const old of log.querySelectorAll(".again")) old.remove();
    const row = lastOwn();
    // Not after a change or a question: asking again would forget what was decided.
    let next = row && row.dataset.seq ? row : null;
    while (next && !next.classList.contains("action")) { if (!next.nextElementSibling) break; next = next.nextElementSibling; }
    if (next && !next.classList.contains("action")) {
      const again = el("button", "ghost again", text.msgRetry);
      again.type = "button";
      again.addEventListener("click", () => { if (!busy) resend(row, row.querySelector(".msg").textContent); });
      line.append(" ", again);
    }
    return line;
  }

  function show(item) {
    if (item.type === "withdrawn") return withdraw();
    if (item.type === "chat") { choose(item.id); return offerStop(true); }
    if (item.type === "sent") return name(lastOwn(), item.seq);
    if (item.type === "live") return live(item);
    if (item.type === "text" && partial) {
      const follow = atEnd();
      partial.replaceWith(said(item));
      partial = null;
      if (follow) scroll();
    }
    else if (item.type === "user" || item.type === "text") add(said(item));
    endLive();
    if (item.type === "action" || item.type === "question") add(cardOf(item));
    else if (item.type === "error") showError(item.message);
    else if (item.type === "step") { add(el("p", "help step" + (item.ok ? "" : " bad"), (item.ok ? "✓ " : "✕ ") + item.text)); setStage(text.msgThinking); }
    else if (item.type === "stopped") add(el("p", "help stopped", text.msgStopped));
    else if (item.type === "stats") add(statsLine(item));
  }

  // The server sends one JSON object per line while the turn runs.
  async function turn(body) {
    for (const box of log.querySelectorAll(".failed, .again")) box.remove();
    setBusy(true);
    setStage(text.msgThinking);
    if (chat) offerStop(true);
    scroll();
    connection = new AbortController();
    let failed = "";
    let ended = false;
    try {
      const response = await post("/assistant/turn", { ...body, chat: chat || undefined, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, page: location.pathname }, connection.signal);
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}));
        ended = true;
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
        for (const line of lines) {
          if (!line) continue;
          const item = JSON.parse(line);
          if (item.type === "end") ended = true;
          else if (item.type === "error") { failed = item.message; ended = true; }
          else show(item);
        }
        if (done) break;
      }
    } catch (error) {
      if (ended) failed = failed || error.message;
    }
    connection = null;
    endLive();
    // The connection broke: the server knows how far it got, and may still be at it. Until it says so, this is not over.
    if (ended || !chat) setBusy(false);
    else if (await load(chat)) {
      const row = lastOwn();
      if (body.message && !(row && row.querySelector(".msg").textContent === body.message)) { input.value = body.message; showError(text.msgFailed); }
      return;
    }
    if (!ended || failed) showFailure(failed || text.msgFailed, body);
  }

  /** Asks the server to end the turn. What it had written by then is kept. */
  async function stop() {
    if (!busy || !chat) return;
    stopButton.disabled = true;
    const response = await post("/assistant/chats/" + encodeURIComponent(chat) + "/stop").catch(() => null);
    if (!busy) return;
    if (!response || !response.ok || response.redirected) {
      stopButton.disabled = false;
      showError(text.msgFailed);
      return;
    }
    stopping = true;
    // The turn looks why its reader left; the page then shows the conversation as the server has it.
    if (connection) connection.abort();
    else load(chat);
  }
  stopButton.addEventListener("click", stop);

  async function answer(box, decision) {
    if (busy) return;
    setBusy(true);
    let next = false;
    try {
      const send = () => post("/assistant/actions/" + encodeURIComponent(box.dataset.action), decision);
      let response = await send();
      let data = await response.json().catch(() => ({}));
      if (response.status === 403 && data.reauth && window.aliasflareReauth) {
        await window.aliasflareReauth();
        response = await send();
        data = await response.json().catch(() => ({}));
      }
      if (data.action) box.replaceWith(cardOf(data.action));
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

  const get = async (url) => {
    const response = await fetch(url, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (!response.ok || response.redirected) throw new Error();
    return response.json();
  };
  const clear = () => {
    endLive();
    for (const node of [...log.children]) if (node !== intro) node.remove();
    intro.hidden = false;
  };

  /** Shows a conversation, or the latest without an id; at a message of it if one is named. */
  async function load(id, seq) {
    const mine = ++view;
    loaded = true;
    stopEdit();
    // Nothing is sent before it is known which conversation it belongs to.
    busy = sendButton.disabled = true;
    try {
      const state = await get("/assistant/chat" + (id ? "?id=" + encodeURIComponent(id) : ""));
      if (mine !== view) return true;
      choose(state.id || "");
      clear();
      for (const item of state.items) show(item);
      setBusy(state.busy, true);
      if (state.busy) { since -= (state.elapsed || 0) * 1000; tick(); offerStop(true); stopButton.disabled = stopping; }
      scroll();
      if (state.failed) showFailure("", {});
      const row = seq && log.querySelector('[data-seq="' + Number(seq) + '"]');
      if (row) { row.classList.add("hit"); row.scrollIntoView({ block: "center" }); }
      // A turn started before this page was opened is still running.
      if (state.busy) setTimeout(() => { if (mine === view) load(state.id); }, stopping ? 400 : 2000);
      else stopping = false;
      return true;
    } catch {
      if (mine !== view) return true;
      setBusy(false);
      if (!log.querySelector(".said")) showError(text.msgFailed);
      return false;
    }
  }

  /** An empty panel. The conversation is made when its first message is sent. */
  function startNew() {
    view += 1;
    loaded = true;
    stopEdit();
    choose("");
    clear();
    setBusy(false);
  }

  async function fork(seq) {
    if (busy) return;
    setBusy(true);
    try {
      const response = await post("/assistant/chats/" + encodeURIComponent(chat) + "/fork", { seq });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || response.redirected) throw new Error(data.error || text.msgFailed);
      if (data.id) await load(data.id);
      else startNew();
      if (data.text) input.value = data.text;
      input.focus();
    } catch (error) {
      setBusy(false);
      showError((error && error.name !== "TypeError" && error.message) || text.msgFailed);
    }
  }

  const when = (at) => new Date(at * 1000).toLocaleString(language, { dateStyle: "medium", timeStyle: "short" });
  const setHistory = (open) => {
    history.hidden = !open;
    log.hidden = form.hidden = open;
    historyButton.setAttribute("aria-expanded", String(open));
    if (!open) { listing += 1; return scroll(); }
    search.value = "";
    list.replaceChildren();
    fillHistory();
    search.focus();
  };

  async function fillHistory() {
    const mine = ++listing;
    const words = search.value.trim();
    let data;
    try {
      data = await get("/assistant/chats" + (words ? "?q=" + encodeURIComponent(words) : ""));
    } catch {
      if (mine === listing) none.textContent = text.msgFailed;
      return;
    }
    if (mine !== listing) return;
    const rows = data.found || data.chats;
    none.textContent = rows.length ? "" : words ? none.dataset.msgNotFound : none.dataset.msgNone;
    list.replaceChildren(...rows.map((row) => (data.found ? foundRow(row) : chatRow(row))));
  }

  function openButton(id, seq, ...lines) {
    const button = el("button", "chat-open");
    button.type = "button";
    if (id === chat) button.setAttribute("aria-current", "true");
    button.append(...lines);
    button.addEventListener("click", async () => { setHistory(false); await load(id, seq); if (!seq) input.focus(); });
    return button;
  }
  function foundRow(row) {
    const item = el("li");
    item.append(openButton(row.chat, row.seq, el("span", "found", row.text), el("span", "help", row.title + " · " + when(row.at))));
    return item;
  }
  function chatRow(row) {
    const item = el("li");
    const lines = [el("b", "", row.title || "…")];
    // Conversations branched off the same one start alike: what was said last tells them apart.
    if (row.latest !== row.title) lines.push(el("span", "", row.latest));
    const remove = panel.querySelector("template[data-delete]").content.firstElementChild.cloneNode(true);
    remove.setAttribute("aria-label", remove.title + ": " + row.title);
    remove.addEventListener("click", async () => {
      if (!confirm(text.msgConfirmDelete)) return;
      const response = await post("/assistant/chats/" + encodeURIComponent(row.id) + "/delete").catch(() => null);
      if (!response || !response.ok || response.redirected) { none.textContent = text.msgFailed; return; }
      if (row.id === chat) startNew();
      await fillHistory();
      search.focus();
    });
    item.append(openButton(row.id, 0, ...lines, el("span", "help", when(row.at))), remove);
    return item;
  }

  // The panel's width is dragged at its edge. It is kept in this browser, since it depends on the
  // screen; the style sheet keeps it within what fits.
  const WIDTH = "af-assistant-width";
  const grip = panel.querySelector("[data-resize]");
  const root = document.documentElement;
  const rtl = getComputedStyle(root).direction === "rtl";
  const measured = () => Math.round(panel.getBoundingClientRect().width);
  // Beside a wide panel the page takes the layout it has in a small window.
  const fitPage = () => document.body.classList.toggle("page-narrow", !panel.hidden && innerWidth >= 1200 && innerWidth - measured() < 780);
  addEventListener("resize", fitPage, { passive: true });
  const setWidth = (width) => {
    if (width) root.style.setProperty("--assistant-width", Math.round(width) + "px");
    else root.style.removeProperty("--assistant-width");
    fitPage();
    if (panel.hidden) return;
    grip.setAttribute("aria-valuenow", String(measured()));
    grip.setAttribute("aria-valuemax", String(innerWidth));
  };
  const keepWidth = (width) => { try { if (width) localStorage.setItem(WIDTH, String(width)); else localStorage.removeItem(WIDTH); } catch {} };
  try { setWidth(Number(localStorage.getItem(WIDTH)) || 0); } catch {}
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    document.body.classList.add("assistant-resizing");
  });
  grip.addEventListener("pointermove", (event) => {
    if (!grip.hasPointerCapture(event.pointerId)) return;
    const box = panel.getBoundingClientRect();
    setWidth(Math.max(1, rtl ? event.clientX - box.left : box.right - event.clientX));
  });
  grip.addEventListener("lostpointercapture", () => {
    document.body.classList.remove("assistant-resizing");
    // A press without a move changes nothing.
    if (root.style.getPropertyValue("--assistant-width")) { setWidth(measured()); keepWidth(measured()); }
  });
  grip.addEventListener("dblclick", () => { setWidth(0); keepWidth(0); });
  grip.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: 32, ArrowRight: -32 }[event.key];
    if (!step) return;
    event.preventDefault();
    setWidth(measured() + (rtl ? -step : step));
    setWidth(measured());
    keepWidth(measured());
  });

  let typing;
  search.addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(fillHistory, 250); });
  historyButton.addEventListener("click", () => setHistory(history.hidden));

  const setOpen = (open, focus) => {
    panel.hidden = !open;
    document.body.classList.toggle("assistant-open", open);
    opener.setAttribute("aria-expanded", String(open));
    store(OPEN, open ? "1" : "");
    if (open && !loaded) { if (stored(CHAT) === "new") startNew(); else load(stored(CHAT)); }
    setWidth(parseFloat(root.style.getPropertyValue("--assistant-width")) || 0);
    if (focus) (open ? input : opener).focus();
    if (open) scroll();
  };
  opener.addEventListener("click", () => setOpen(panel.hidden, true));
  panel.querySelector("[data-assistant-close]").addEventListener("click", () => setOpen(false, true));
  panel.addEventListener("keydown", (event) => { if (event.key !== "Escape") return;
    if (editing) return stopEdit();
    if (history.hidden) return setOpen(false, true);
    setHistory(false);
    historyButton.focus();
  });

  /** Sends a message, in place of an older one and all that followed it if that one is given. */
  function resend(old, message) {
    const body = { message };
    if (old) {
      if (old.dataset.seq) body.replace = Number(old.dataset.seq);
      while (old.nextElementSibling) old.nextElementSibling.remove();
      old.remove();
    }
    show({ type: "user", text: message });
    turn(body);
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || busy) return;
    const old = editing;
    stopEdit();
    input.value = "";
    resend(old, message);
  });
  for (const starter of intro.querySelectorAll("button")) starter.addEventListener("click", () => { if (!busy) resend(null, starter.textContent); });
  input.addEventListener("keydown", (event) => {
    // Enter sends; Shift+Enter, and Enter that confirms an input method's word, do not.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); form.requestSubmit(); }
  });
  // The old conversation stays in the list.
  newButton.addEventListener("click", () => {
    if (!history.hidden) setHistory(false);
    startNew();
    input.focus();
  });

  opener.hidden = false;
  if (stored(OPEN) === "1") setOpen(true, false);
})();
`;
