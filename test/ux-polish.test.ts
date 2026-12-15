import { beforeEach, describe, expect, it } from "vitest";
import { signToken } from "../src/crypto";
import { app } from "../src/index";
import { LABEL_COLOURS, createLabel, setAliasLabels } from "../src/labels";
import { createRule } from "../src/rules";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";

let db: D1Database;
let env: Env;
let cookie: string;

const getHtml = async (path: string, extraHeaders: Record<string, string> = {}) => {
	const response = await app.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie, ...extraHeaders } }), env);
	return { status: response.status, html: await response.text() };
};

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
	await saveSettings(db, {
		...(await loadSettings(db)),
		aliasDomains: ["a.test"],
		defaultDestination: "me@home.test",
		simpleloginApi: true,
		mcpServer: true,
	});
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', 'https://alias.test')").run();
	cookie = await signIn(db);
});

describe("UX, tactile feel, and visual polish", () => {
	it("styles textareas, file inputs, copy confirmation, reduced motion, and RTL arrows in app.css without inline styles", async () => {
		const css = await (await app.fetch(new Request(`${ORIGIN}/assets/app.css`), env)).text();
		expect(css).toContain("textarea, select");
		expect(css).toContain("textarea:focus");
		expect(css).toContain("input[type=file]::file-selector-button");
		expect(css).toContain("button.copy[data-copied]");
		expect(css).toContain("@media (prefers-reduced-motion: no-preference)");
		expect(css).toContain("table.aliases tbody tr:has(input[data-pick]:checked)");
		expect(css).toContain('[dir="rtl"] .arrow');
		expect(css).toContain(".table-wrap");

		const js = await (await app.fetch(new Request(`${ORIGIN}/assets/app.js`), env)).text();
		expect(js).not.toContain("style.setProperty");
		expect(js).toContain("data-act-type");
		expect(js).toContain("dataset.copied");
		expect(js).toContain("event.shiftKey");
		expect(js).toContain("Intl.DateTimeFormat");
	});

	it("renders error notices with .notice.bad and role=alert, distinct from success notices", async () => {
		const err = await getHtml("/settings?notice=notice.badDestination");
		expect(err.html).toContain('<p class="notice bad" role="alert">');

		const ok = await getHtml("/settings?notice=notice.settingsSaved");
		expect(ok.html).toContain('<p class="notice" role="status">');
		expect(ok.html).not.toContain('class="notice bad"');
	});

	it("keeps deleted aliases read-only in the list and offers Restore/Delete permanently on the detail page", async () => {
		await db
			.prepare(
				"INSERT INTO aliases (address, num_id, uid, note, forward_mode, forward_enabled, deleted_at, created_at, updated_at) VALUES ('gone@a.test', 1, 'u1', 'old note', 'none', 0, 100, 1, 100)",
			)
			.run();
		await db
			.prepare(
				"INSERT INTO aliases (address, num_id, uid, note, forward_mode, forward_enabled, created_at, updated_at) VALUES ('live@a.test', 2, 'u2', 'active note', 'all', 1, 2, 2)",
			)
			.run();
		await db
			.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, created_at) VALUES ('c1', 'live@a.test', 'bob@store.test', 'rbob', 10)")
			.run();

		const deletedList = await getHtml("/?filter=deleted");
		expect(deletedList.html).toContain('data-deleted="1"');
		expect(deletedList.html).toContain("gone@a.test");
		expect(deletedList.html).not.toContain('action="/aliases/gone%40a.test/note"');

		const deletedDetail = await getHtml("/aliases/gone%40a.test");
		expect(deletedDetail.html).toContain('<span class="pill bad">Deleted</span>');
		expect(deletedDetail.html).toContain('name="action" value="restore"');
		expect(deletedDetail.html).toContain('name="action" value="forget"');
		expect(deletedDetail.html).not.toContain('action="/aliases/gone%40a.test/contacts"');
		expect(deletedDetail.html).not.toContain('action="/aliases/gone%40a.test/note"');

		// Active alias detail page autosaves destination & mode and offers copy button for reverse aliases.
		const activeDetail = await getHtml("/aliases/live%40a.test");
		expect(activeDetail.html).toMatch(/action="\/aliases\/live%40a\.test\/destination" data-autosave/);
		expect(activeDetail.html).toMatch(/action="\/aliases\/live%40a\.test\/mode" data-autosave/);
		expect(activeDetail.html).toContain('data-copy="reply+rbob@r.a.test"');
	});

	it("uses a multi-line textarea on /blocklist so pasted lines are preserved", async () => {
		const page = await getHtml("/blocklist");
		expect(page.html).toContain('<textarea name="value" rows="2"');
		expect(page.html).not.toMatch(/<style|style="/);
	});

	it("disables hidden provider fields, hides key for Cloudflare, and provides live notices on /connection", async () => {
		const page = await getHtml("/connection");
		expect(page.html).toContain('data-provider="smtp" hidden');
		expect(page.html).toMatch(/id="smtpHost"[^>]*disabled/);
		expect(page.html).toContain("data-provider-key hidden");
		expect(page.html).toContain("data-free-notice");
		expect(page.html).toContain("data-brevo-notice");
		expect(page.html).toContain('action="/connection/cloudflare" data-busy');
		expect(page.html).toContain('data-copy="https://alias.test/webhook"');
	});

	it("always renders the direct-mode note on /settings for live toggling and avoids invalid label nesting", async () => {
		const page = await getHtml("/settings");
		expect(page.html).toContain("data-direct-note hidden");
		expect(page.html).not.toMatch(/<label class="check">(?:(?!<\/label>)[\s\S])*?<p class="help">/);
	});

	it("hides and disables action value inputs for valueless rule actions and scopes datalist to forwardTo", async () => {
		const rule = await createRule(db, {
			name: "Mixed",
			operator: "AND",
			conditions: [{ type: "sender", match: "contains", values: ["news"] }],
			actions: [
				{ type: "block", value: "" },
				{ type: "subject", value: "[Tag]" },
				{ type: "forwardTo", value: "me@home.test" },
			],
			forwards: true,
			replies: false,
			sends: false,
			active: true,
		});
		const page = await getHtml(`/rules/${rule.id}`);
		expect(page.html).toMatch(/name="act_value_0"[^>]*hidden disabled/);
		expect(page.html).not.toMatch(/name="act_value_0"[^>]*list="rule-destinations"/);
		expect(page.html).toMatch(/name="act_value_1"[^>]*value="\[Tag\]"/);
		expect(page.html).not.toMatch(/name="act_value_1"[^>]*list="rule-destinations"/);
		expect(page.html).not.toMatch(/name="act_value_1"[^>]*disabled/);
		expect(page.html).toMatch(/name="act_value_2"[^>]*list="rule-destinations"/);
	});

	it("adds one-tap copy buttons on /api-keys for server URL, MCP URL, and newly created key", async () => {
		const created = await app.fetch(
			new Request(`${ORIGIN}/api-keys`, {
				method: "POST",
				headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
				body: "name=Ext&scope=apps",
			}),
			env,
		);
		const html = await created.text();
		expect(html).toContain(`data-copy="${ORIGIN}"`);
		expect(html).toContain(`data-copy="${ORIGIN}/mcp"`);
		expect(html).toMatch(/data-copy="af_[^"]+"/);
	});

	it("maps custom API label colours to palette CSS data-colour values without inline styles", async () => {
		const custom = await createLabel(db, { name: "CustomRed", colour: "#ff0000" });
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('red@a.test', 1, 'u1', 'all', 1, 1, 1)")
			.run();
		await setAliasLabels(db, ["red@a.test"], [custom.id]);

		const dash = await getHtml("/");
		const match = dash.html.match(/class="label-chip"[^>]*data-colour="(#[0-9a-f]{6})"/);
		expect(match).not.toBeNull();
		expect((LABEL_COLOURS as readonly string[]).includes(match![1]!)).toBe(true);
		expect(dash.html).not.toMatch(/<style|style="/);
	});

	it("gives the batch label list a search box and an All labels choice, however few labels there are", async () => {
		await createLabel(db, { name: "Only" });
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('one@a.test', 1, 'u1', 'all', 1, 1, 1)")
			.run();
		const { html } = await getHtml("/");
		const menu = html.slice(html.indexOf("data-bulk-labels"), html.indexOf("</details>", html.indexOf("data-bulk-labels")));
		expect(menu).toContain("data-label-filter");
		// The All labels box has no name, so it is never sent as a label of its own.
		expect(menu).toMatch(/<input type="checkbox" data-label-all \/><span>All labels<\/span>/);
		expect(menu.indexOf("data-label-all")).toBeLessThan(menu.indexOf('name="labels"'));
	});

	it("keeps language switcher on /unsubscribe/:token and hides dead-end CTA when fallback is none", async () => {
		await saveSettings(db, {
			...(await loadSettings(db)),
			unsubscribeBehavior: "preserve_original",
			unsubscribeFallback: "none",
		});
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('news@a.test', 1, 'u1', 'all', 1, 1, 1)")
			.run();
		await db
			.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, created_at) VALUES ('c1', 'news@a.test', 'sender@shop.test', 'r1', 1)")
			.run();
		await db
			.prepare("INSERT INTO forwards (id, inbound_id, alias_address, contact_id, status, created_at, updated_at) VALUES ('fw1', 'm1', 'news@a.test', 'c1', 'sent', 1, 1)")
			.run();

		const token = await signToken(TEST_SECRET, "unsubscribe", "fw1", 600);
		const response = await app.fetch(new Request(`${ORIGIN}/unsubscribe/${token}`), env);
		const html = await response.text();
		expect(response.status).toBe(200);
		expect(html).toContain(`name="next" value="/unsubscribe/${token}"`);
		expect(html).not.toContain('<form method="post"><button class="primary">');
	});
});

describe("review follow-ups", () => {
	const post = (path: string, form: Record<string, string>) =>
		app.fetch(
			new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }),
			env,
		);
	const savedOptions = async () => JSON.parse(((await db.prepare("SELECT value FROM config WHERE key = 'outboundOptions'").first<{ value: string }>())?.value) ?? "{}");

	it("keeps another provider's saved fields when only the chosen provider's fields are sent", async () => {
		await post("/connection", { outboundProvider: "smtp", smtpHost: "smtp.example.com", smtpPort: "587", smtpSecurity: "starttls", smtpUsername: "me" });
		expect(await savedOptions()).toMatchObject({ smtpHost: "smtp.example.com", smtpUsername: "me" });
		// The SMTP fields are disabled once Mailgun is chosen, so only Mailgun's region arrives.
		await post("/connection", { outboundProvider: "mailgun", mailgunRegion: "eu" });
		expect(await savedOptions()).toMatchObject({ smtpHost: "smtp.example.com", smtpUsername: "me", mailgunRegion: "eu" });
	});

	it("groups each rule condition and action in its own card", async () => {
		const { html } = await getHtml("/rules/new");
		expect([...html.matchAll(/<div class="rule-row">/g)].length).toBeGreaterThanOrEqual(3);
		expect([...html.matchAll(/<div class="rule-row act">/g)].length).toBeGreaterThanOrEqual(1);
		expect(html).not.toContain('<div class="row">\n<select name="cond_type_0"');
	});

	it("lets addresses break only before the @, and shows where a contact's mail goes", async () => {
		await db.prepare("INSERT INTO aliases (address, num_id, uid, destination, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'inbox@home.test', 1, 1)").run();
		await db.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, created_at) VALUES ('c1', 'shop@a.test', 'bob@store.test', 'r0', 1)").run();
		const { html } = await getHtml("/aliases/shop%40a.test");
		expect(html).toContain('<code class="addr">bob<wbr />@store.test</code>');
		// The reverse alias (reply+r0@r.a.test) breaks the same way.
		expect(html).toMatch(/<code class="addr">[^<]*r0<wbr \/>@r\.a\.test<\/code>/);
		expect(html).toContain('placeholder="inbox@home.test"');
		const list = (await getHtml("/")).html;
		expect(list).toContain('placeholder="default" title="me@home.test"');
	});
});

describe("moving between pages", () => {
	it("does not fetch pages ahead, and only shows a bar when a page is slow", async () => {
		const dashboard = await app.fetch(new Request(`${ORIGIN}/`, { headers: { cookie } }), env);
		expect(dashboard.headers.get("Speculation-Rules")).toBeNull();
		const css = await (await app.fetch(new Request(`${ORIGIN}/assets/app.css`), env)).text();
		expect(css).not.toContain("@view-transition");
		expect(css).toContain("nav-sweep");
		expect(css).toMatch(/html\[data-navigating\] body::before \{[^}]*opacity:0;[^}]*nav-show 0s \.3s/);
	});

	it("restores the sidebar highlight and clears data-navigating on back/forward cache navigation", async () => {
		const js = await (await app.fetch(new Request(`${ORIGIN}/assets/app.js`), env)).text();
		class FakeElement {
			attrs = new Map<string, string>();
			href = "";
			target = "";
			constructor(public kind: "html" | "sidebar-link", init: { href?: string; ariaCurrent?: string } = {}) {
				if (init.href) this.href = init.href;
				if (init.ariaCurrent) this.attrs.set("aria-current", init.ariaCurrent);
			}
			getAttribute(name: string) { return this.attrs.get(name) ?? null; }
			setAttribute(name: string, value: string) { this.attrs.set(name, value); }
			removeAttribute(name: string) { this.attrs.delete(name); }
			hasAttribute(name: string) { return this.attrs.has(name); }
			closest(selector: string) {
				if (this.kind === "sidebar-link" && (selector === "a[href]" || selector === ".sidebar a")) return this;
				return null;
			}
		}
		const root = new FakeElement("html");
		const aliasesLink = new FakeElement("sidebar-link", { href: `${ORIGIN}/`, ariaCurrent: "page" });
		const settingsLink = new FakeElement("sidebar-link", { href: `${ORIGIN}/settings` });
		const sidebarLinks = [aliasesLink, settingsLink];
		const docListeners = new Map<string, Array<(event: unknown) => void>>();
		const winListeners = new Map<string, Array<(event: unknown) => void>>();
		const add = (map: Map<string, Array<(event: unknown) => void>>) => (type: string, fn: (event: unknown) => void) => {
			const list = map.get(type) ?? [];
			list.push(fn);
			map.set(type, list);
		};
		const doc = {
			documentElement: root,
			getElementById: () => null,
			querySelector: () => null,
			querySelectorAll: (selector: string) =>
				selector === ".sidebar a[aria-current]" ? sidebarLinks.filter((a) => a.hasAttribute("aria-current")) : [],
			addEventListener: add(docListeners),
		};
		const win = { addEventListener: add(winListeners) };
		const run = new Function("window", "document", "location", "Element", "addEventListener", "sessionStorage", js);
		run(win, doc, { href: `${ORIGIN}/`, origin: ORIGIN, pathname: "/", search: "" }, FakeElement, win.addEventListener, {
			getItem: () => null,
			setItem: () => {},
			removeItem: () => {},
		});

		const click = (target: FakeElement) => {
			for (const fn of docListeners.get("click") ?? []) fn({ target, button: 0, defaultPrevented: false });
		};
		const fire = (type: string, event: unknown) => {
			for (const fn of winListeners.get(type) ?? []) fn(event);
		};

		// Clicking Settings immediately moves the sidebar highlight while the next page loads.
		click(settingsLink);
		expect(root.hasAttribute("data-navigating")).toBe(true);
		expect(aliasesLink.getAttribute("aria-current")).toBeNull();
		expect(settingsLink.getAttribute("aria-current")).toBe("page");

		// A non-persisted pageshow must not disturb an in-flight navigation.
		fire("pageshow", { persisted: false });
		expect(root.hasAttribute("data-navigating")).toBe(true);
		expect(settingsLink.getAttribute("aria-current")).toBe("page");

		// Returning via Back button (bfcache) restores the original sidebar highlight and clears data-navigating.
		fire("pageshow", { persisted: true });
		expect(root.hasAttribute("data-navigating")).toBe(false);
		expect(aliasesLink.getAttribute("aria-current")).toBe("page");
		expect(settingsLink.getAttribute("aria-current")).toBeNull();

		// Entering bfcache (persisted pagehide) also leaves the cached DOM clean.
		click(settingsLink);
		expect(settingsLink.getAttribute("aria-current")).toBe("page");
		fire("pagehide", { persisted: true });
		expect(root.hasAttribute("data-navigating")).toBe(false);
		expect(aliasesLink.getAttribute("aria-current")).toBe("page");
		expect(settingsLink.getAttribute("aria-current")).toBeNull();
	});

	it("reads the configuration, settings and session in one round trip", async () => {
		let batches = 0;
		let others = 0;
		let inBatch = false;
		const counted = new Proxy(db, {
			get(target, prop) {
				if (prop === "batch") return async (statements: D1PreparedStatement[]) => { batches += 1; inBatch = true; try { return await target.batch(statements); } finally { inBatch = false; } };
				if (prop === "prepare") return (sql: string) => { const statement = target.prepare(sql); return new Proxy(statement, { get(t, p) { if (p === "first" || p === "all" || p === "run") { if (!inBatch) others += 1; } if (p === "bind") return (...args: unknown[]) => { const bound = t.bind(...args); return new Proxy(bound, { get(bt, bp) { if (bp === "first" || bp === "all" || bp === "run") { if (!inBatch) others += 1; } const v = Reflect.get(bt, bp); return typeof v === "function" ? v.bind(bt) : v; } }); }; const v = Reflect.get(t, p); return typeof v === "function" ? v.bind(t) : v; } }); };
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const fast = { ...env, DB: counted } as Env;
		const response = await app.fetch(new Request(`${ORIGIN}/settings`, { headers: { cookie } }), fast);
		expect(response.status).toBe(200);
		expect({ batches, others }).toEqual({ batches: 1, others: 0 });
		// A cookie naming a live session but signed with another key is still refused.
		const id = cookie.match(/af_session=([^.;]+)/)![1];
		const forged = `__Host-af_session=${id}.9999999999.forged`;
		const refused = await app.fetch(new Request(`${ORIGIN}/settings`, { headers: { cookie: forged } }), env);
		expect(refused.status).toBe(302);
		expect(refused.headers.get("location")).toBe("/login");
	});

	it("puts a jump bar on the settings page and the theme in its own section", async () => {
		const { html } = await getHtml("/settings");
		expect(html).toContain('<nav class="jump"');
		for (const id of ["language-settings", "forwarding", "unsubscribe", "clients"]) {
			expect(html).toContain(`href="#${id}"`);
			expect(html).toContain(`<section id="${id}">`);
		}
		expect(html).toContain("<h2>Display and language</h2>");
	});

	it("folds each label's palette behind one colour dot", async () => {
		await createLabel(db, { name: "Work", colour: LABEL_COLOURS[0] });
		const { html } = await getHtml("/labels");
		expect([...html.matchAll(/<details class="colour-pick">/g)]).toHaveLength(2);
		expect(html).toContain(`<span class="dot" data-colour="${LABEL_COLOURS[0]}">`);
	});
});

describe("no jump when a page opens", () => {
	it("holds the first paint until the page script has put the page in place", async () => {
		const { html } = await getHtml("/?per=25");
		expect(html).toContain('<link rel="expect" href="#page-end" blocking="render" />');
		// The mark comes after the page script, so the script runs before anything is shown.
		expect(html.indexOf('<span id="page-end" hidden></span>')).toBeGreaterThan(html.indexOf('<script src="/assets/app.js'));
		const css = await (await app.fetch(new Request(`${ORIGIN}/assets/app.css`), env)).text();
		expect(css).toContain("color-mix(in oklab, var(--primary) 35%, var(--bg))");
	});
});
