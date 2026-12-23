// The demo has no server. This runs before the dashboard's own scripts and answers in the server's place:
// changing the page, the language and the colours works, and everything else says that this is a demo.
(() => {
  const note = () => document.querySelector("[data-demo-blocked]");
  const blocked = () => (note() ? note().dataset.demoBlocked : "Demo");
  let timer;
  const say = () => {
    let box = document.querySelector("[data-toast]");
    if (!box) {
      box = document.createElement("div");
      box.className = "toast";
      box.dataset.toast = "";
      box.setAttribute("role", "status");
      document.body.append(box);
    }
    box.textContent = blocked();
    box.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => { box.hidden = true; }, 3500);
  };
  const stop = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };

  // Colours: the dashboard's button changes them, and here the browser remembers them.
  const THEME = "aliasflare-demo-theme";
  const remembered = () => { try { return localStorage.getItem(THEME); } catch { return null; } };
  const remember = (theme) => { try { localStorage.setItem(THEME, theme); } catch { /* A private window may refuse. */ } };
  if (remembered() === "light" || remembered() === "dark") document.documentElement.dataset.theme = remembered();
  addEventListener("DOMContentLoaded", () => {
    const form = document.querySelector("form[data-theme-toggle]");
    const input = form && form.querySelector("input[name=theme]");
    if (!input || !document.documentElement.dataset.theme) return;
    input.value = document.documentElement.dataset.theme;
    form.requestSubmit();
  });

  // The note at the top can be closed. It stays closed in this tab, and is back on the next visit.
  const NOTE = "aliasflare-demo-note";
  const closeNote = () => { document.documentElement.dataset.demoNote = "closed"; };
  try { if (sessionStorage.getItem(NOTE)) closeNote(); } catch { /* Then it shows on every page. */ }
  addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest("[data-demo-close]")) return;
    closeNote();
    try { sessionStorage.setItem(NOTE, "closed"); } catch { /* Closed on this page alone. */ }
  });

  addEventListener("submit", (event) => {
    const form = event.target;
    const action = form.dataset.demoAction || "";
    if (form.hasAttribute("data-theme-toggle")) {
      remember(new FormData(form).get("theme"));
      return;
    }
    // Settings that save themselves, and the assistant: their scripts ask fetch(), which answers below.
    if (form.hasAttribute("data-autosave") || form.hasAttribute("data-chat")) return;
    stop(event);
    const file = location.pathname.split("/").pop() || "index.html";
    if (action === "/lang") openIn(new FormData(form).get("locale"));
    else if (action === "/logout") location.href = "login.html";
    else if (form.dataset.demoGo) location.href = form.dataset.demoGo;
    else if (file === "login.html") location.href = "index.html";
    else say();
  }, true);

  addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest("[data-demo-off]")) return;
    stop(event);
    say();
  }, true);

  const openIn = (language) => { location.href = "../" + language + "/" + (location.pathname.split("/").pop() || "index.html"); };
  addEventListener("change", (event) => {
    if (event.target instanceof Element && event.target.matches("[data-demo-language]")) openIn(event.target.value);
  });

  const files = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const { pathname } = new URL(input, "https://demo.invalid/");
    const method = ((init && init.method) || "GET").toUpperCase();
    if (method === "GET" && pathname === "/assistant/chat") return files("chat.json");
    if (method === "GET" && pathname === "/assistant/chats") return files("chats.json");
    const saved = !!(init && init.headers && init.headers["X-Autosave"]);
    return Response.json({ ok: saved, message: blocked(), error: blocked() }, { status: saved ? 200 : 400 });
  };
  navigator.sendBeacon = () => true;
})();
