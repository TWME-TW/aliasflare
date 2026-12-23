/** Opens the dashboard's pages one after another, following their links, and saves each as a file. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "../src/index";
import { LANG_COOKIE, loadLocale, LOCALE_LIST, LOCALE_NAMES, translator, type Locale } from "../src/i18n";
import { testDb } from "../test/helpers/d1";
import { signIn, TEST_SECRET } from "../test/helpers/session";
import { DEMO_ORIGIN, fillDemo } from "./data";
import messages from "./messages.json";

type Messages = { note: string; blocked: string; source: string; close: string };
const REPOSITORY = "https://github.com/TWME-TW/aliasflare";
/** Files at the top, shared by all languages. */
const SHARED: Record<string, string> = { "/assets/app.css": "app.css", "/assets/app.js": "app.js", "/assets/passkey.js": "passkey.js", "/assets/assistant.js": "assistant.js", "/favicon.svg": "favicon.svg" };
/** What a site of plain files needs, and nothing from or to anywhere else. Frames hold the sample mail. */
const POLICY = "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; frame-src 'self'; form-action 'none'; base-uri 'none'";
const MAIL_POLICY = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
/** Downloads, and pages about a sign-in or a setup that does not exist here. */
const LEFT_OUT = /^\/(?:export|onboarding|setup|recover|logout|lang|theme|assistant|assets|api|mcp)(?:\/|$)|\/(?:raw|attachment\/\d+)$/;

/** The address of a page that is saved, without what makes no difference here; null for everything else. */
function pageOf(link: string): string | null {
	const url = new URL(link, DEMO_ORIGIN);
	if (url.origin !== DEMO_ORIGIN || LEFT_OUT.test(url.pathname)) return null;
	if (url.pathname === "/mailbox/compose") return url.pathname;
	const kept = url.pathname === "/mailbox" ? "folder" : url.pathname === "/" ? "label" : "";
	for (const name of url.searchParams.keys()) if (name !== kept) return null;
	return url.pathname + url.search;
}

const fileOf = (page: string) => (page === "/" ? "index" : decodeURIComponent(page).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")) + ".html";
const unescape = (text: string) => text.replaceAll("&amp;", "&");

export async function writeSite(out: string, locales: readonly Locale[] = LOCALE_LIST): Promise<{ pages: number; languages: number }> {
	const db = testDb();
	const env = { DB: db, SIGNING_SECRET: TEST_SECRET, AI: {} } as unknown as Env;
	await fillDemo(env, Math.floor(Date.now() / 1000));
	const session = await signIn(db);
	await db.prepare("UPDATE passkeys SET name = 'Laptop', created_at = unixepoch() - 200 * 86400, last_used_at = unixepoch() - 3600 WHERE id = 'pk1'").run();

	const open = async (path: string, locale: Locale, signedIn = true) => {
		const headers = { cookie: `${LANG_COOKIE}=${locale}${signedIn ? `; ${session}` : ""}`, "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140" };
		const response = await app.fetch(new Request(DEMO_ORIGIN + path, { headers }), env);
		if (response.status !== 200) throw new Error(`${path} (${locale}) answered ${response.status}`);
		return response.text();
	};

	for (const [path, file] of Object.entries(SHARED)) writeFileSync(join(out, file), (await open(path, "en")) + (file === "app.css" ? DEMO_STYLE : ""));

	let pages = 0;
	for (const locale of locales) {
		const dir = join(out, locale);
		mkdirSync(dir, { recursive: true });
		await loadLocale(locale);
		const said: Messages = { ...((messages as Record<string, Omit<Messages, "close">>)[locale] ?? messages.en), close: translator(locale)("ai.close") };
		const names = new Map<string, string>();
		const queue = ["/", "/login"];
		const want = (link: string): string | null => {
			const page = pageOf(link);
			if (page === null) return null;
			const file = fileOf(page);
			const known = names.get(file);
			if (known !== undefined && known !== page) throw new Error(`${page} and ${known} would be the same file`);
			if (known === undefined) {
				names.set(file, page);
				if (!queue.includes(page)) queue.push(page);
			}
			return file;
		};
		for (const page of queue.slice()) want(page);
		for (let next = 0; next < queue.length; next += 1) {
			const page = queue[next]!;
			let html = await open(page, locale, page !== "/login");
			if (/^\/mailbox\/[^/]+\/html$/.test(page)) html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MAIL_POLICY}">${html}`;
			else html = demoPage(html, said, locale, want);
			writeFileSync(join(dir, fileOf(page)), html);
			pages += 1;
		}
		for (const [path, file] of [["/assistant/chat", "chat.json"], ["/assistant/chats", "chats.json"]] as const) writeFileSync(join(dir, file), await open(path, locale));
	}
	writeFileSync(join(out, "index.html"), startPage());
	return { pages, languages: locales.length };
}

/** Points a page's links at files, and marks what cannot work here for demo.js to stop. */
function demoPage(html: string, said: Messages, current: Locale, want: (link: string) => string | null): string {
	const shared = (link: string) => SHARED[link.split("?")[0]!];
	const replaced = html
		.replace(/<link rel="manifest"[^>]*>\s*/, "")
		.replace(/<meta name="robots"[^>]*>\s*/, "")
		.replace(/ (href|src)="(\/[^"]*)"/g, (_, name: string, value: string) => {
			const link = unescape(value);
			const file = shared(link) ? `../${shared(link)}` : link === "/apple-touch-icon.png" ? `..${link}` : want(link);
			return file ? ` ${name}="${file}"` : ` ${name}="#" data-demo-off`;
		})
		.replace(/<form\b[^>]*>/g, (form) =>
			form.replace(/ action="(\/[^"]*)"/, (_, value: string) => {
				const link = unescape(value);
				const goes = / method="get"/.test(form) && !/ role="search"/.test(form) ? want(link) : null;
				return ` action="#" data-demo-action="${value}"${goes ? ` data-demo-go="${goes}"` : ""}`;
			}),
		)
		.replace("<head>", () => `<head>\n<meta http-equiv="Content-Security-Policy" content="${POLICY}" />\n<script src="../demo.js"></script>`)
		.replace(/<body([^>]*)>/, (body) => `${body}\n<div class="demo-note" role="note" data-demo-blocked="${escape(said.blocked)}"><span>${escape(said.note)}</span> <a href="${REPOSITORY}">${escape(said.source)}</a> <select data-demo-language aria-label="Language">${options(current)}</select> <button type="button" class="ghost" data-demo-close aria-label="${escape(said.close)}" title="${escape(said.close)}">✕</button></div>`);
	const left = / (?:href|src|action)="\/[^"]*"/.exec(replaced);
	if (left) throw new Error(`A link still leads to the server: ${left[0]}`);
	return replaced;
}

const options = (current: Locale) => LOCALE_LIST.map((locale) => `<option value="${locale}" lang="${locale}"${locale === current ? " selected" : ""}>${escape(LOCALE_NAMES[locale])}</option>`).join("");
const escape = (text: string) => text.replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`);

const DEMO_STYLE = `
.demo-note { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:4px 14px; padding:8px 16px; background:var(--nav-active); color:var(--nav-active-text); font-size:14px; text-align:center; }
.demo-note a { color:inherit; font-weight:600; text-decoration:underline; }
.demo-note button { min-height:32px; padding:0 10px; color:inherit; }
[data-demo-note="closed"] .demo-note { display:none; }
.demo-note select { width:auto; min-height:32px; padding:3px 10px; border-radius:10px; font-size:14px; }
`;

const startPage = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${POLICY}" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>aliasflare demo</title>
<link rel="icon" href="favicon.svg" type="image/svg+xml" />
<script src="start.js" data-languages="${LOCALE_LIST.join(" ")}"></script>
<noscript><meta http-equiv="refresh" content="0; url=en/index.html" /></noscript>
</head>
<body><p><a href="en/index.html">aliasflare demo</a></p></body>
</html>
`;
