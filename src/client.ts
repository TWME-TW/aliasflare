/** Browser script for passkey sign-in and registration, served from /assets/passkey.js. */
export const PASSKEY_SCRIPT = `
(() => {
  const b64ToBuf = (value) => {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  };
  const bufToB64 = (buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  };
  const post = async (url, body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body || {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Request failed (" + response.status + ")");
    return data;
  };
  const show = (form, message) => {
    const box = form.querySelector("[data-error]");
    if (box) { box.textContent = message; box.hidden = !message; }
    // In a long form the button may be far from the message.
    if (box && message) box.scrollIntoView({ block: "center" });
  };

  async function register(form, base) {
    const fields = Object.fromEntries(new FormData(form));
    const { options } = await post(base + "/options", fields);
    const publicKey = {
      ...options,
      challenge: b64ToBuf(options.challenge),
      user: { ...options.user, id: b64ToBuf(options.user.id) },
      excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64ToBuf(c.id) })),
    };
    const credential = await navigator.credentials.create({ publicKey });
    if (!credential) throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
    const r = credential.response;
    const response = {
      id: credential.id,
      rawId: bufToB64(credential.rawId),
      type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      authenticatorAttachment: credential.authenticatorAttachment || undefined,
      response: {
        clientDataJSON: bufToB64(r.clientDataJSON),
        attestationObject: bufToB64(r.attestationObject),
        transports: r.getTransports ? r.getTransports() : undefined,
      },
    };
    await post(base + "/verify", { ...fields, response });
  }

  async function login(base, preset) {
    const { options } = preset || await post(base + "/options");
    const publicKey = {
      ...options,
      challenge: b64ToBuf(options.challenge),
      allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64ToBuf(c.id) })),
    };
    const credential = await navigator.credentials.get({ publicKey });
    if (!credential) throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
    const r = credential.response;
    await post(base + "/verify", {
      response: {
        id: credential.id,
        rawId: bufToB64(credential.rawId),
        type: credential.type,
        clientExtensionResults: credential.getClientExtensionResults(),
        authenticatorAttachment: credential.authenticatorAttachment || undefined,
        response: {
          clientDataJSON: bufToB64(r.clientDataJSON),
          authenticatorData: bufToB64(r.authenticatorData),
          signature: bufToB64(r.signature),
          userHandle: r.userHandle ? bufToB64(r.userHandle) : undefined,
        },
      },
    });
  }

  // Adding or removing a passkey, adding an API key, or changing the connection once a key is stored
  // asks for the passkey again, unless it was confirmed a few minutes ago.
  async function reauth() {
    const first = await post("/reauth/options");
    if (!first.fresh) await login("/reauth", first);
  }

  // For the assistant panel, which confirms some approvals.
  window.aliasflareReauth = reauth;

  const failed = (form, error) => {
    const messages = form.querySelector("[data-msg-unsupported]")?.dataset || {};
    const cancelled = error && (error.name === "NotAllowedError" || error.name === "AbortError");
    show(form, cancelled ? (messages.msgCancelled || "The passkey prompt was cancelled or timed out.") : ((error && error.message) || String(error)));
  };

  for (const form of document.querySelectorAll("form[data-reauth]")) {
    form.addEventListener("submit", async (event) => {
      // The page script asked first (data-confirm) and the answer was no.
      if (event.defaultPrevented || !form.reportValidity()) return;
      const submitter = event.submitter;
      if (submitter && submitter.hasAttribute && submitter.hasAttribute("data-no-reauth")) return;
      // data-reauth="a b" asks only when one of these fields got a new value (a submitter may override with data-reauth-fields).
      const reauthAttr = (submitter && submitter.dataset && submitter.dataset.reauthFields !== undefined) ? submitter.dataset.reauthFields : form.dataset.reauth;
      const fields = reauthAttr ? reauthAttr.split(" ") : [];
      if (fields.length && !fields.some((name) => {
        const field = form.elements[name];
        if (!field) return false;
        if (field.type === "checkbox") return field.checked;
        if (field.options) return !Array.from(field.options).some((option) => option.selected && option.defaultSelected);
        return field.value.trim() && field.value !== field.defaultValue;
      })) return;
      event.preventDefault();
      show(form, "");
      const button = (submitter && submitter.tagName === "BUTTON") ? submitter : form.querySelector("button");
      if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
      try {
        if (window.PublicKeyCredential) await reauth();
        if (submitter && submitter.name) {
          const hidden = document.createElement("input");
          hidden.type = "hidden";
          hidden.name = submitter.name;
          hidden.value = submitter.value || "";
          form.appendChild(hidden);
        }
        HTMLFormElement.prototype.submit.call(form);
      } catch (error) {
        failed(form, error);
        if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
      }
    });
  }

  for (const form of document.querySelectorAll("form[data-passkey]")) {
    form.addEventListener("submit", async (event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      show(form, "");
      const messages = form.querySelector("[data-msg-unsupported]")?.dataset || {};
      if (!window.PublicKeyCredential) return show(form, messages.msgUnsupported || "This browser does not support passkeys.");
      const button = form.querySelector("button");
      if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
      try {
        const flow = form.dataset.passkey;
        if (flow === "login") await login("/login");
        else if (flow === "setup" || flow === "recover") await register(form, "/" + flow);
        else if (flow === "replace") { await reauth(); await register(form, "/passkeys/replace"); }
        else { await reauth(); await register(form, "/passkeys"); }
        location.href = form.dataset.next || "/";
      } catch (error) {
        failed(form, error);
      } finally {
        if (button) { button.disabled = false; button.removeAttribute("aria-busy"); }
      }
    });
  }
})();
`;

/** The browser build of OpenPGP.js, copied into public/ at build time (scripts/vendor-openpgp.mjs). */
export const OPENPGP_BROWSER = "/vendor/openpgp.min.mjs";

/** Small progressive enhancements for every page: the language menu applies on change. */
export const APP_SCRIPT = `(() => {
  "use strict";
  for (const select of document.querySelectorAll("select[data-autosubmit]")) {
    select.addEventListener("change", () => select.form && select.form.requestSubmit());
  }

  // Compose: To searches the people the aliases have mail with, and picking one also picks the
  // alias that person knows; From searches every alias. Both refine their list as you type.
  for (const input of document.querySelectorAll("input[data-recipient-search]")) {
    const list = input.list;
    const fromSelect = document.getElementById(input.dataset.fromSelect || "");
    if (!list) continue;
    const aliasFor = new Map();
    let timer = 0;
    let asked = "";
    const search = async () => {
      const q = input.value.trim();
      if (q === asked) return;
      asked = q;
      try {
        const response = await fetch(input.dataset.recipientSearch + "?q=" + encodeURIComponent(q), { headers: { Accept: "application/json" } });
        if (!response.ok || asked !== q) return;
        const data = await response.json();
        list.replaceChildren();
        aliasFor.clear();
        for (const r of data.recipients || data.aliases || []) {
          const option = document.createElement("option");
          option.value = r.email;
          const label = [r.name, r.alias].filter(Boolean).join(" · ");
          if (label) option.label = label;
          list.append(option);
          if (r.alias) aliasFor.set(r.email, r.alias);
        }
      } catch {
        // Suggestions are a convenience: typing an address still works without them.
      }
    };
    // From starts with the recent aliases in its list and a value already chosen; To starts empty.
    if (input.hasAttribute("data-focus-search")) input.addEventListener("focus", search, { once: true });
    else asked = input.value.trim();
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(search, 150);
      const alias = aliasFor.get(input.value.trim());
      if (alias && fromSelect) fromSelect.value = alias;
    });
  }

  // The sending provider's own fields and plan/provider notices stay in sync as options change.
  // The assistant's provider: only the chosen one's fields show.
  const aiProvider = document.getElementById("aiProvider");
  if (aiProvider) aiProvider.addEventListener("change", () => {
    for (const group of document.querySelectorAll("[data-ai-for]")) group.hidden = group.disabled = !group.dataset.aiFor.split(" ").includes(aiProvider.value);
  });

  // The models on offer: looked up when the field is first used, when the provider, address or key
  // changes, or with the button. Names and numbers come from outside, so they go in as text.
  const model = document.getElementById("aiModel");
  const finder = document.querySelector("[data-find-models]");
  if (aiProvider && model && finder) {
    const status = document.querySelector("[data-models]");
    const about = document.querySelector("[data-model-info]");
    const list = document.getElementById("aiModels");
    const key = document.getElementById("aiApiKey");
    const text = status.dataset;
    const fill = (message, values) => message.replace(/\\{(\\w+)\\}/g, (all, name) => values[name] ?? all);
    const say = (message) => { status.textContent = message; status.hidden = !message; };
    let models = new Map();
    const efforts = new Map([...document.getElementById("aiEffort").options].map((option) => [option.value, option.text]));
    // Another provider has other models; going back brings the saved one back.
    const saved = { provider: aiProvider.value, model: model.value };
    aiProvider.addEventListener("change", () => {
      model.placeholder = aiProvider.value === "cloudflare" ? text.default : "";
      if (!model.disabled) model.value = aiProvider.value === saved.provider ? saved.model : "";
    });
    let asked = "";
    const parts = (info) => [
      info.context ? fill(text.msgContext, { count: info.context.toLocaleString(document.documentElement.lang) }) : "",
      info.input !== undefined && info.output !== undefined ? fill(text.msgPrice, { input: "$" + info.input, output: "$" + info.output }) : "",
    ].filter(Boolean);
    const describe = () => {
      const info = models.get(model.value.trim() || (aiProvider.value === "cloudflare" ? text.default : ""));
      const lines = info ? [info.name || info.id, ...parts(info), ...(info.effort && info.effort.length ? [fill(text.msgEffort, { levels: info.effort.map((level) => efforts.get(level) || level).join(", ") })] : []), ...(info.tools === false ? [text.msgNoTools] : [])] : [];
      about.textContent = lines.join(" · ");
      about.hidden = !lines.length;
    };
    const find = async (manual) => {
      const form = new FormData(aiProvider.form);
      // Only what decides the list: typing a model name must not start a new search.
      form.delete("aiModel");
      const now = ["aiProvider", "aiBaseUrl", "aiApiKey"].map((name) => form.get(name) || "").join("\\n");
      if (now === asked && !manual) return;
      asked = now;
      say(text.msgBusy);
      const ask = () => fetch("/settings/ai/models", { method: "POST", credentials: "same-origin", body: new URLSearchParams(form) });
      try {
        let response = await ask();
        let data = await response.json().catch(() => ({}));
        // Without a press of the button nothing should ask for the passkey.
        if (data.reauth && manual && window.aliasflareReauth) {
          await window.aliasflareReauth();
          response = await ask();
          data = await response.json().catch(() => ({}));
        }
        if (asked !== now) return;
        models = new Map((data.models || []).map((info) => [info.id, info]));
        list.replaceChildren(...[...models.values()].map((info) => {
          const option = document.createElement("option");
          option.value = info.id;
          option.label = [info.name && info.name !== info.id ? info.name : "", ...parts(info)].filter(Boolean).join(" · ");
          return option;
        }));
        say(!response.ok ? (data.reauth && !manual ? "" : data.error || text.msgFailed) : models.size ? fill(text.msgFound, { count: models.size }) : text.msgNone);
      } catch (error) {
        if (asked === now) { asked = ""; say(error && error.name === "NotAllowedError" ? "" : text.msgFailed); }
      }
      describe();
    };
    finder.hidden = false;
    finder.addEventListener("click", () => find(true));
    model.addEventListener("focus", () => { if (aiProvider.value === "cloudflare" || key.value || key.dataset.stored || document.getElementById("aiBaseUrl").value) find(false); });
    model.addEventListener("input", describe);
    for (const field of [aiProvider, document.getElementById("aiBaseUrl"), key]) field.addEventListener("change", () => {
      models = new Map(); list.replaceChildren(); say(""); describe();
      if (field.value && (field !== aiProvider || field.value === "cloudflare" || key.dataset.stored)) find(false);
    });
  }

  const provider = document.getElementById("outboundProvider");
  const workersPlan = document.getElementById("workersPlan");
  if (provider) {
    const providerKey = document.querySelector("[data-provider-key]");
    const freeNotice = document.querySelector("[data-free-notice]");
    const brevoNotice = document.querySelector("[data-brevo-notice]");
    const syncConnection = () => {
      const value = provider.value;
      for (const group of document.querySelectorAll(".provider-fields")) {
        const active = group.dataset.provider === value;
        group.hidden = !active;
        const fixed = group.dataset.fixed === "1";
        for (const el of group.querySelectorAll("input, select, textarea")) {
          el.disabled = fixed || !active;
        }
      }
      if (providerKey) providerKey.hidden = value === "cloudflare";
      if (freeNotice && workersPlan) freeNotice.hidden = !(workersPlan.value === "free" && value === "cloudflare");
      if (brevoNotice) brevoNotice.hidden = value !== "brevo";
    };
    provider.addEventListener("change", syncConnection);
    if (workersPlan) workersPlan.addEventListener("change", syncConnection);
    syncConnection();
  }

  // Forward method direct-mode notice updates immediately on Settings.
  const forwardMethod = document.getElementById("forwardMethod");
  const directNote = document.querySelector("[data-direct-note]");
  if (forwardMethod && directNote) {
    forwardMethod.addEventListener("change", () => { directNote.hidden = forwardMethod.value !== "direct"; });
  }

  // Rule editor: only show the action value input for actions that take one, and only attach
  // forwarding-address suggestions for "forwardTo".
  const NO_VALUE_ACTIONS = new Set(["", "block", "removeAttachments", "banner"]);
  for (const select of document.querySelectorAll("select[data-act-type]")) {
    const row = select.closest(".rule-row");
    const input = row && row.querySelector("[data-act-value]");
    if (!input) continue;
    const syncAction = () => {
      const type = select.value;
      const none = NO_VALUE_ACTIONS.has(type);
      input.hidden = none;
      input.disabled = none;
      if (type === "forwardTo") input.setAttribute("list", "rule-destinations");
      else input.removeAttribute("list");
      if (type === "webhook") input.setAttribute("placeholder", "https://");
      else input.removeAttribute("placeholder");
    };
    select.addEventListener("change", syncAction);
    syncAction();
  }

  // Import and long-running setup forms carry shared domains (when present) and prevent double clicks.
  const domainSource = document.querySelector("[data-domains-source]");
  const busyForms = [...document.querySelectorAll("form[data-import], form[data-busy]")];
  for (const form of busyForms) {
    form.addEventListener("submit", () => {
      const hidden = form.querySelector("[data-domains]");
      if (hidden && domainSource) hidden.value = domainSource.value;
      const button = form.querySelector("button.primary, button[type=submit], button");
      if (button) { button.disabled = true; button.setAttribute("aria-busy", "true"); }
    });
  }
  if (busyForms.length) {
    window.addEventListener("pageshow", () => {
      for (const form of busyForms) {
        const button = form.querySelector("button.primary, button[type=submit], button");
        if (button && !button.hasAttribute("data-stay-disabled")) {
          button.disabled = false;
          button.removeAttribute("aria-busy");
        }
      }
    });
  }

  // Theme switcher: applies immediately in the DOM and persists to the af_theme cookie.
  const THEME_ORDER = ["system", "light", "dark"];
  const THEME_ICONS = {
    system: '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8M12 17v4"/>',
    light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2m-7.07-15.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    dark: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  };
  const applyTheme = (mode) => {
    const theme = THEME_ORDER.includes(mode) ? mode : "system";
    if (theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = theme;
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.remove();
    if (theme === "system") {
      for (const [color, media] of [["#f6f8fc", "(prefers-color-scheme: light)"], ["#202124", "(prefers-color-scheme: dark)"]]) {
        const meta = document.createElement("meta");
        meta.name = "theme-color";
        meta.content = color;
        meta.media = media;
        document.head.appendChild(meta);
      }
    } else {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = theme === "dark" ? "#202124" : "#f6f8fc";
      document.head.appendChild(meta);
    }
    const select = document.getElementById("uiTheme");
    if (select && select.value !== theme) {
      select.value = theme;
      const settingsForm = select.closest("form[data-autosave]");
      if (settingsForm && settingsForm._syncLastSent) settingsForm._syncLastSent("uiTheme", theme);
    }
    const next = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length];
    for (const form of document.querySelectorAll("form[data-theme-toggle]")) {
      const input = form.querySelector('input[name="theme"]');
      if (input) input.value = next;
      const button = form.querySelector("button");
      if (!button) continue;
      const label = button.dataset["label" + theme[0].toUpperCase() + theme.slice(1)] || theme;
      const prefix = button.dataset.labelPrefix || "";
      const full = prefix ? prefix + ": " + label : label;
      button.title = full;
      button.setAttribute("aria-label", full);
      const svg = button.querySelector("svg");
      if (svg && THEME_ICONS[theme]) svg.innerHTML = THEME_ICONS[theme];
      const text = button.querySelector(".theme-text");
      if (text) text.textContent = label;
    }
  };
  for (const form of document.querySelectorAll("form[data-theme-toggle]")) {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = new URLSearchParams(new FormData(form));
      const next = body.get("theme") || "system";
      applyTheme(next);
      try {
        await fetch(form.action, {
          method: "POST",
          body,
          headers: { "X-Theme": "1", Accept: "application/json" },
          credentials: "same-origin",
        });
      } catch {
        // The visual change stays applied; the next interaction will persist it.
      }
    });
  }

  // Alias list: select all, the selected count, and batch actions.
  const bulk = document.querySelector("form[data-bulk]");
  if (bulk) {
    const picks = () => [...document.querySelectorAll("input[data-pick]")];
    const all = document.querySelector("[data-select-all]");
    const counter = bulk.querySelector("[data-selected-count]");
    const action = bulk.querySelector("select[name=action]");
    const value = bulk.querySelector("[data-bulk-value]");
    const refresh = () => {
      const list = picks();
      const checked = list.filter((box) => box.checked).length;
      if (counter) counter.textContent = counter.dataset.template.replace("{count}", String(checked));
      bulk.toggleAttribute("data-empty", checked === 0);
      if (all) {
        all.checked = checked > 0 && checked === list.length;
        all.indeterminate = checked > 0 && checked < list.length;
      }
    };
    const labelMenu = bulk.querySelector("[data-bulk-labels]");
    const labelFilter = labelMenu && labelMenu.querySelector("[data-label-filter]");
    // Straight into the search box with a mouse; on a touch screen that would pop up the keyboard.
    const focusFilter = () => { if (labelFilter && matchMedia("(pointer: fine)").matches) labelFilter.focus(); };
    const showValue = (fromUser) => {
      const option = action && action.selectedOptions[0];
      if (value) {
        const needs = !!(option && option.hasAttribute("data-needs-value"));
        value.hidden = !needs;
        // A hidden field is still checked: an address half typed for another action would stop the form without a word.
        value.disabled = !needs;
        if (needs) {
          value.type = action.value === "destination" ? "email" : "text";
          value.multiple = action.value === "destination";
          if (fromUser) value.focus();
        }
      }
      if (labelMenu) {
        const needs = !!(option && option.hasAttribute("data-needs-labels"));
        labelMenu.hidden = !needs;
        if (!needs) labelMenu.open = false;
        else if (fromUser) {
          labelMenu.open = true;
          focusFilter();
        }
      }
    };
    if (labelMenu) {
      const summary = labelMenu.querySelector("summary");
      const boxes = [...labelMenu.querySelectorAll("input[name=labels]")];
      // "All labels" ticks or clears every label the search leaves showing.
      const allBox = labelMenu.querySelector("[data-label-all]");
      const shown = () => boxes.filter((box) => !box.closest("label").hidden);
      const count = () => {
        const n = boxes.filter((box) => box.checked).length;
        summary.textContent = n ? summary.dataset.template.replace("{count}", String(n)) : summary.dataset.empty;
        if (allBox) {
          const visible = shown();
          const ticked = visible.filter((box) => box.checked).length;
          allBox.checked = ticked > 0 && ticked === visible.length;
          allBox.indeterminate = ticked > 0 && ticked < visible.length;
          allBox.disabled = visible.length === 0;
        }
      };
      for (const box of boxes) box.addEventListener("change", count);
      if (allBox) allBox.addEventListener("change", () => { for (const box of shown()) box.checked = allBox.checked; count(); });
      if (labelFilter) {
        labelFilter.addEventListener("input", () => {
          const q = labelFilter.value.trim().toLowerCase();
          for (const box of boxes) box.closest("label").hidden = !!q && !box.closest("label").dataset.name.includes(q);
          count();
        });
        // Enter in the search box filters; it does not submit the batch form.
        labelFilter.addEventListener("keydown", (event) => { if (event.key === "Enter") event.preventDefault(); });
        labelMenu.addEventListener("toggle", () => { if (labelMenu.open) focusFilter(); });
      }
      // A click elsewhere or Escape closes the list, keeping what was ticked.
      document.addEventListener("click", (event) => { if (labelMenu.open && !labelMenu.contains(event.target)) labelMenu.open = false; });
      labelMenu.addEventListener("keydown", (event) => { if (event.key === "Escape" && labelMenu.open) { labelMenu.open = false; summary.focus(); } });
      count();
    }
    if (all) all.addEventListener("change", () => { for (const box of picks()) box.checked = all.checked; refresh(); });
    let lastPicked = null;
    for (const box of picks()) {
      box.addEventListener("click", (event) => {
        if (event.shiftKey && lastPicked && lastPicked !== box) {
          const list = picks();
          const a = list.indexOf(lastPicked);
          const b = list.indexOf(box);
          if (a !== -1 && b !== -1) {
            const [start, end] = a < b ? [a, b] : [b, a];
            for (let i = start; i <= end; i++) list[i].checked = box.checked;
          }
        }
        lastPicked = box;
        refresh();
      });
      box.addEventListener("change", refresh);
    }
    if (action) action.addEventListener("change", () => showValue(true));
    showValue(false);
    refresh();
    // One request for each row picked, where a single one for all could take more than the Workers Free plan
    // gives it. What is done is marked in its row and can no longer be picked; what failed stays picked.
    const askForEach = async (path) => {
      const chosen = picks().filter((box) => box.checked);
      const button = bulk.querySelector("button");
      const label = button.textContent;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      let count = 0;
      let problem = "";
      for (const [index, box] of chosen.entries()) {
        button.textContent = label + " " + (index + 1) + " / " + chosen.length;
        const result = await fetch(path.replace("{id}", encodeURIComponent(box.value)), {
          method: "POST",
          headers: { "X-Autosave": "1", Accept: "application/json" },
          credentials: "same-origin",
        }).then((response) => response.json()).catch(() => null);
        if (result && result.ok) {
          count += 1;
          box.closest("tr").querySelector("[data-done]").hidden = false;
          box.remove();
          refresh();
        } else {
          problem = (result && (result.message || result.error)) || bulk.dataset.msgFailed;
          // Not an answer of this page's: signed out, or offline. The next one would not fare better.
          if (!result) break;
        }
      }
      button.textContent = label;
      button.disabled = false;
      button.removeAttribute("aria-busy");
      show(bulk.dataset.msgDone.replace("{count}", String(count)).replace("{total}", String(chosen.length)) + (problem ? " " + problem : ""), !problem);
    };
    bulk.addEventListener("submit", (event) => {
      if (!picks().some((box) => box.checked)) {
        event.preventDefault();
        show(bulk.dataset.noneSelected, false);
        return;
      }
      const chosen = action ? action.value : "";
      if (labelMenu && (chosen === "label" || chosen === "unlabel") && !labelMenu.querySelector("input[name=labels]:checked")) {
        event.preventDefault();
        labelMenu.open = true;
        const summary = labelMenu.querySelector("summary");
        if (summary) summary.focus();
        show(labelMenu.dataset.none || bulk.dataset.noLabels, false);
        return;
      }
      // data-confirm-delete is the question before the action "delete", and so on.
      const question = chosen && bulk.dataset["confirm" + chosen[0].toUpperCase() + chosen.slice(1)];
      if (question && !confirm(question)) {
        event.preventDefault();
        return;
      }
      if (bulk.dataset.each) {
        event.preventDefault();
        return askForEach(bulk.dataset.each);
      }
    });
  }

  // Settings save as soon as something changes; a short message confirms it.
  const toast = document.querySelector("[data-toast]");
  let toastTimer = 0;
  const show = (message, ok) => {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle("bad", !ok);
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, ok ? 2500 : 6000);
  };
  // Forms that undo something ask first.
  for (const form of document.querySelectorAll("form[data-confirm]")) {
    form.addEventListener("submit", (event) => {
      if (!confirm(form.dataset.confirm)) event.preventDefault();
    });
  }
  const copyTimers = new WeakMap();
  for (const button of document.querySelectorAll("button[data-copy]")) {
    if (!navigator.clipboard) continue;
    button.hidden = false;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
        clearTimeout(copyTimers.get(button));
        button.dataset.copied = "1";
        copyTimers.set(button, setTimeout(() => { delete button.dataset.copied; }, 1600));
        show(button.dataset.msgCopied, true);
      } catch {
        show(button.dataset.copy, false);
      }
    });
  }
  // Saves a text shown once, such as the recovery code, as a file.
  for (const button of document.querySelectorAll("button[data-download]")) {
    if (!window.Blob || !URL.createObjectURL) continue;
    button.hidden = false;
    button.addEventListener("click", () => {
      const url = URL.createObjectURL(new Blob([button.dataset.download], { type: "text/plain" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = button.dataset.filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    });
  }
  // A key pair made in this browser: the public key goes into the form's key field, the private
  // key is saved as a file and never leaves the device. OpenPGP.js loads only when asked for.
  for (const box of document.querySelectorAll("[data-pgp-gen]")) {
    const button = box.querySelector("button[data-pgp-generate]");
    const form = box.closest("form");
    const keyField = form && form.querySelector("textarea[name=key]");
    if (!button || !form || !keyField || !window.Blob || !URL.createObjectURL) continue;
    box.hidden = false;
    button.addEventListener("click", async () => {
      const emailInput = form.querySelector("input[name=email]");
      const email = (button.dataset.email || (emailInput ? emailInput.value : "")).trim().toLowerCase();
      if (!email || (emailInput && !emailInput.checkValidity())) {
        if (emailInput) emailInput.reportValidity();
        return;
      }
      const passphraseInput = box.querySelector("[data-pgp-passphrase]");
      const passphrase = passphraseInput ? passphraseInput.value : "";
      const mod = button.dataset.pgpGenerate;
      if (mod !== ${JSON.stringify(OPENPGP_BROWSER)}) return;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      try {
        const openpgp = await import(mod);
        const { privateKey, publicKey } = await openpgp.generateKey({ type: "curve25519", userIDs: [{ email }], passphrase: passphrase || undefined, format: "armored" });
        const url = URL.createObjectURL(new Blob([privateKey], { type: "application/pgp-keys" }));
        const revoke = () => URL.revokeObjectURL(url);
        const link = document.createElement("a");
        link.href = url;
        link.download = email.replace(/[^a-z0-9.@_+-]/g, "_") + "-private-key.asc";
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(revoke, 60000);
        window.addEventListener("pagehide", revoke, { once: true });
        if (passphraseInput) passphraseInput.value = "";
        keyField.value = publicKey;
        show(button.dataset.msgDone, true);
      } catch {
        show(button.dataset.msgFailed, false);
      } finally {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    });
  }
  document.addEventListener("change", (event) => {
    const form = event.target.multiple && event.target.closest("form[data-more]");
    if (!form) return;
    const emails = event.target.value.split(",").map((v) => v.trim()).filter(Boolean);
    form.dataset.more = emails.length > 1 ? "+" + (emails.length - 1) : "";
    event.target.title = emails.join(", ");
  });
  const autosaveForms = [];
  for (const form of document.querySelectorAll("form[data-autosave]")) {
    let latest = 0;
    let pendingReload = false;
    // Saves run one after another, so an older change can never land after a newer one.
    let queue = Promise.resolve();
    let lastSent = new URLSearchParams(new FormData(form)).toString();
    const mode = form.querySelector("select[name=mode]");
    let shownMode = mode && mode.value;
    form._syncLastSent = (name, val) => {
      if (lastSent === null) return;
      if (name === undefined) {
        lastSent = new URLSearchParams(new FormData(form)).toString();
        return;
      }
      const params = new URLSearchParams(lastSent);
      params.set(name, val);
      lastSent = params.toString();
    };
    const save = (event) => {
      // Switching unsubscribe behavior to "redirect_contact" before filling the redirect address
      // would fail immediately; move focus to the address field so the user can enter it first.
      const target = event && event.target;
      if (target && (target.id === "unsubscribeBehavior" || target.id === "unsubscribeFallback") && target.value === "redirect_contact") {
        const redirect = form.querySelector("#unsubscribeRedirect");
        if (redirect && !redirect.value.trim()) {
          redirect.focus();
          return;
        }
      }
      // Forwarding nothing stops an alias's mail: a slip in the menu is asked about, and taken back.
      if (mode && target === mode) {
        const asked = mode.value === "none" && mode.closest("[data-confirm-none]");
        if (asked && !confirm(asked.dataset.confirmNone)) {
          mode.value = shownMode;
          return;
        }
        shownMode = mode.value;
      }
      const body = new URLSearchParams(new FormData(form)).toString();
      // Enter in a field fires both submit and change: the same values are sent once.
      if (body === lastSent) return;
      lastSent = body;
      const id = ++latest;
      form.dataset.saving = "1";
      queue = queue.then(() => send(id, body));
    };
    const send = async (id, body) => {
      const post = async () => {
        const response = await fetch(form.action, {
          method: "POST",
          body: new URLSearchParams(body),
          headers: { "X-Autosave": "1", Accept: "application/json" },
          credentials: "same-origin",
        });
        return { response, result: await response.json().catch(() => null) };
      };
      try {
        let { response, result } = await post();
        // Mail to an address that got none before: the passkey first, then the same change again.
        if (response.status === 403 && result && result.reauth && window.aliasflareReauth) {
          const confirmed = await window.aliasflareReauth().then(() => true, () => false);
          if (confirmed) ({ response, result } = await post());
        }
        if (result && result.theme) applyTheme(result.theme);
        if (result && result.reload) pendingReload = true;
        if (id !== latest) return; // a newer change is already on its way
        delete form.dataset.saving;
        const ok = !!(response.ok && result && result.ok);
        if (ok && pendingReload) { location.reload(); return; }
        if (!ok) {
          pendingReload = false;
          lastSent = null; // a failed save may be tried again unchanged
        }
        show((result && (result.message || result.error)) || form.dataset.msgFailed, ok);
      } catch {
        if (id === latest) {
          delete form.dataset.saving;
          lastSent = null;
          show(form.dataset.msgFailed, false);
        }
      }
    };
    autosaveForms.push({ form, getLastSent: () => lastSent });
    form.addEventListener("change", save);
    form.addEventListener("submit", (event) => { event.preventDefault(); save(); });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && event.target && event.target.matches("input[type=text], input[type=email]")) event.target.blur();
    });
  }
  if (autosaveForms.length) {
    // One pagehide listener flushes any note currently being typed before the page is left.
    window.addEventListener("pagehide", () => {
      for (const { form, getLastSent } of autosaveForms) {
        if (!form.querySelector("input[type=text]:focus, input[type=email]:focus")) continue;
        const body = new URLSearchParams(new FormData(form)).toString();
        if (body !== getLastSent()) navigator.sendBeacon?.(form.action, new URLSearchParams(body));
      }
    });
  }
  for (const input of document.querySelectorAll("input[data-select]")) {
    input.addEventListener("focus", () => input.select());
    input.focus();
  }
  // Search ergonomics: clearing with the native x button refreshes results; "/" focuses search.
  const searchInput = document.querySelector('form[role="search"] input[type="search"]');
  if (searchInput) {
    searchInput.addEventListener("search", () => {
      if (searchInput.value === "" && searchInput.defaultValue !== "" && searchInput.form) searchInput.form.requestSubmit();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      const active = document.activeElement;
      if (active && (active.matches("input, textarea, select") || active.isContentEditable)) return;
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    });
  }
  // Show timestamps in the browser's own timezone instead of UTC.
  const times = document.querySelectorAll("time[datetime]");
  if (times.length) {
    try {
      const fmt = new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: "medium", timeStyle: "short" });
      for (const el of times) {
        const date = new Date(el.getAttribute("datetime") || "");
        if (Number.isNaN(date.getTime())) continue;
        const text = fmt.format(date);
        const relative = el.hasAttribute("title");
        el.title = text;
        if (!relative) el.textContent = text;
      }
    } catch {}
  }
  // The statistics chart: the day under the pointer, or the one the arrow keys reach, shows its numbers.
  // They are read from the table below the chart, where everybody finds them.
  const chart = document.querySelector("[data-chart]");
  const numbers = chart && document.getElementById(chart.dataset.chart);
  if (numbers) {
    const plot = chart.querySelector(".chart-plot");
    const tip = chart.querySelector("[data-chart-tip]");
    const days = [...plot.querySelectorAll(".day")];
    const keys = [...document.querySelectorAll(".legend .key")];
    const names = [...numbers.tHead.rows[0].cells].map((cell) => cell.textContent);
    // The table has the newest day first.
    const rows = [...numbers.tBodies[0].rows].reverse();
    let shown = -1;
    const showDay = (index) => {
      if (index === shown) return;
      if (days[shown]) days[shown].removeAttribute("data-on");
      shown = index;
      tip.hidden = index < 0;
      if (index < 0) return;
      days[index].setAttribute("data-on", "");
      const cells = [...rows[index].cells].map((cell) => cell.textContent);
      const day = document.createElement("p");
      day.textContent = cells[0];
      tip.replaceChildren(day, ...keys.map((key, i) => {
        const line = document.createElement("p");
        const value = document.createElement("b");
        value.textContent = cells[i + 1];
        line.append(key.cloneNode(), value, names[i + 1]);
        return line;
      }));
      // Beside the day, on the side with more room, so that it does not cover the column it is about.
      const frame = chart.getBoundingClientRect();
      const box = plot.getBoundingClientRect();
      const middle = box.left - frame.left + ((index + 0.5) / days.length) * box.width;
      const left = index < days.length / 2 ? middle + 20 : middle - 20 - tip.offsetWidth;
      tip.style.left = Math.max(0, Math.min(left, frame.width - tip.offsetWidth)) + "px";
    };
    const dayAt = (event) => {
      const box = plot.getBoundingClientRect();
      return Math.max(0, Math.min(days.length - 1, Math.floor(((event.clientX - box.left) / box.width) * days.length)));
    };
    plot.addEventListener("pointermove", (event) => showDay(dayAt(event)));
    plot.addEventListener("pointerdown", (event) => showDay(dayAt(event)));
    plot.addEventListener("pointerleave", () => showDay(-1));
    plot.setAttribute("tabindex", "0");
    plot.addEventListener("focus", () => { if (shown < 0 && plot.matches(":focus-visible")) showDay(days.length - 1); });
    plot.addEventListener("blur", () => showDay(-1));
    plot.addEventListener("keydown", (event) => {
      const last = days.length - 1;
      const to = { ArrowLeft: Math.max(0, shown - 1), ArrowRight: Math.min(last, shown + 1), Home: 0, End: last, Escape: -1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      showDay(to);
    });
  }
  // On a phone the menu is one row that scrolls sideways: keep it where it was from page to page,
  // and bring the current page's link into view when it would be hidden.
  const nav = document.querySelector("nav.sidebar");
  if (nav && nav.scrollWidth > nav.clientWidth) {
    const KEY = "af_nav_x";
    let saved = null;
    try { saved = sessionStorage.getItem(KEY); } catch {}
    if (saved !== null) nav.scrollLeft = Number(saved) || 0;
    const current = nav.querySelector("a[aria-current]");
    if (current) {
      const navRect = nav.getBoundingClientRect();
      const itemRect = current.getBoundingClientRect();
      if (saved === null || itemRect.left < navRect.left || itemRect.right > navRect.right) {
        current.scrollIntoView({ block: "nearest", inline: "center" });
      }
    }
    const remember = () => { try { sessionStorage.setItem(KEY, String(Math.round(nav.scrollLeft))); } catch {} };
    nav.addEventListener("scroll", remember, { passive: true });
    addEventListener("pagehide", remember);
  }
  // So are the tabs of a page, where the last ones start beyond the edge.
  const tab = document.querySelector("nav.subnav a[aria-current]");
  if (tab) {
    const row = tab.parentElement.getBoundingClientRect();
    const own = tab.getBoundingClientRect();
    if (own.left < row.left || own.right > row.right) tab.parentElement.scrollLeft += (own.left + own.right - row.left - row.right) / 2;
  }

  // Turning a page keeps the pager that was clicked where it was on the screen, so the next click
  // lands on the same button instead of the page jumping back to the top.
  const PAGER_KEY = "af_pager";
  const pagers = document.querySelectorAll("nav.pager");
  let pagerSaved = null;
  try { pagerSaved = JSON.parse(sessionStorage.getItem(PAGER_KEY) || "null"); sessionStorage.removeItem(PAGER_KEY); } catch {}
  if (pagerSaved && pagerSaved.path === location.pathname && pagers.length && typeof pagerSaved.top === "number") {
    const pager = pagers[Math.max(0, Math.min(Number(pagerSaved.index) || 0, pagers.length - 1))];
    window.scrollTo(0, Math.max(0, window.scrollY + pager.getBoundingClientRect().top - pagerSaved.top));
  }
  pagers.forEach((pager, index) => {
    pager.addEventListener("click", (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a.pg") : null;
      if (!link) return;
      const top = Math.round(pager.getBoundingClientRect().top);
      try { sessionStorage.setItem(PAGER_KEY, JSON.stringify({ path: location.pathname, index, top })); } catch {}
    });
  });

  // A label's colour: picking one shows it on the closed button and folds the palette away.
  // The palette is placed against the window, not the table: the table's scroll box would cut
  // off a palette opened near its bottom. It opens upwards when there is no room below.
  const placePalette = (pick) => {
    const list = pick.querySelector(".swatches");
    const button = pick.querySelector("summary");
    if (!list || !button) return;
    list.classList.add("floating");
    const box = button.getBoundingClientRect();
    const width = list.offsetWidth;
    const height = list.offsetHeight;
    const rtl = getComputedStyle(pick).direction === "rtl";
    const left = Math.max(8, Math.min(rtl ? box.right - width : box.left, innerWidth - width - 8));
    const below = box.bottom + 6;
    const top = below + height > innerHeight - 8 && box.top - 6 - height >= 8 ? box.top - 6 - height : below;
    list.style.left = left + "px";
    list.style.top = top + "px";
  };
  const placeOpenPalettes = () => { for (const pick of document.querySelectorAll("details.colour-pick[open]")) placePalette(pick); };
  addEventListener("scroll", placeOpenPalettes, { capture: true, passive: true });
  addEventListener("resize", placeOpenPalettes, { passive: true });
  for (const pick of document.querySelectorAll("details.colour-pick")) {
    pick.addEventListener("toggle", () => { if (pick.open) placePalette(pick); });
    const dot = pick.querySelector("summary .dot");
    pick.addEventListener("change", (event) => {
      const swatch = event.target instanceof HTMLInputElement ? event.target.nextElementSibling : null;
      if (dot && swatch && swatch.dataset.colour) dot.dataset.colour = swatch.dataset.colour;
      pick.open = false;
      pick.querySelector("summary").focus();
    });
  }
  document.addEventListener("click", (event) => {
    for (const pick of document.querySelectorAll("details.colour-pick[open]")) if (!pick.contains(event.target)) pick.open = false;
  });

  // The settings page's jump bar marks the section in view.
  const jumps = [...document.querySelectorAll(".jump a[href^='#']")];
  if (jumps.length && "IntersectionObserver" in window) {
    const mark = (id) => { for (const a of jumps) a.toggleAttribute("aria-current", a.getAttribute("href") === "#" + id); };
    const seen = new Map();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) seen.set(entry.target.id, entry.isIntersecting);
      const first = jumps.map((a) => a.getAttribute("href").slice(1)).find((id) => seen.get(id));
      if (first) mark(first);
    }, { rootMargin: "-64px 0px -55% 0px" });
    for (const a of jumps) { const section = document.getElementById(a.getAttribute("href").slice(1)); if (section) observer.observe(section); }
  }

  // A click on a link to another page answers at once: the menu shows where you are going while the
  // next page loads, and a slow load shows a bar along the top.
  const root = document.documentElement;
  const originalCurrent = [...document.querySelectorAll(".sidebar a[aria-current]")].map((a) => [a, a.getAttribute("aria-current") || "page"]);
  const restoreNav = () => {
    root.removeAttribute("data-navigating");
    for (const a of document.querySelectorAll(".sidebar a[aria-current]")) a.removeAttribute("aria-current");
    for (const [a, value] of originalCurrent) a.setAttribute("aria-current", value);
  };
  const leaving = (link) => {
    root.setAttribute("data-navigating", "");
    const item = link && link.closest(".sidebar a");
    if (item) {
      for (const other of document.querySelectorAll(".sidebar a[aria-current]")) other.removeAttribute("aria-current");
      item.setAttribute("aria-current", "page");
    }
  };
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link || link.target || link.hasAttribute("download")) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || url.pathname.startsWith("/assets/")) return;
    // A link to a place on this same page only scrolls.
    if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
    leaving(link);
  });
  // On the document, so that a form a script handles (the assistant's chat) has said so by now.
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (event.defaultPrevented || form.hasAttribute("data-autosave")) return;
    if ((form.getAttribute("method") || "get").toLowerCase() === "get") leaving(null);
  });
  // Coming back with the Back button shows the page as it was left: take the bar away and put the
  // sidebar highlight back on this page's item.
  addEventListener("pagehide", (event) => { if (event.persisted) restoreNav(); });
  addEventListener("pageshow", (event) => { if (event.persisted) restoreNav(); });
})();
`;
