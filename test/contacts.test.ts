import { beforeEach, describe, expect, it } from "vitest";
import { APP_SCRIPT } from "../src/client";
import { changeContacts, listContacts } from "../src/contacts";
import worker, { app } from "../src/index";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
let cookie: string;
let sent: string[];

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
const addAlias = (address: string, deletedAt: number | null = null) =>
	run("INSERT INTO aliases (address, num_id, uid, created_at, updated_at, deleted_at) VALUES (?1, (SELECT COUNT(*) + 1 FROM aliases), ?1, 1, 1, ?2)", address, deletedAt);
const addContact = (id: string, alias: string, email: string, columns: Record<string, unknown> = {}) => {
	const row: Record<string, unknown> = { id, alias_address: alias, email, reverse_local: `rev${id}`, created_at: 1000, ...columns };
	const names = Object.keys(row);
	return run(`INSERT INTO contacts (${names.join(", ")}, num_id) VALUES (${names.map(() => "?").join(", ")}, (SELECT COUNT(*) + 1 FROM contacts))`, ...Object.values(row));
};
const blocked = async () => (await db.prepare("SELECT id FROM contacts WHERE blocked = 1 ORDER BY id").all<{ id: string }>()).results.map(({ id }) => id);
const all = async () => (await db.prepare("SELECT id FROM contacts ORDER BY id").all<{ id: string }>()).results.map(({ id }) => id);

const open = (path: string, headers: Record<string, string> = {}) => app.fetch(new Request(ORIGIN + path, { headers: { cookie, ...headers } }), env);
const get = async (path: string, headers?: Record<string, string>) => {
	const response = await open(path, headers);
	expect(response.status).toBe(200);
	return response.text();
};
const post = (fields: [string, string][], headers: Record<string, string> = {}) =>
	app.fetch(new Request(`${ORIGIN}/contacts/bulk`, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) }), env);
/** Mail from bob@store.test to an alias. Says whether it was forwarded. */
async function forwarded(to: string): Promise<boolean> {
	const raw = ["From: Bob <bob@store.test>", `To: ${to}`, "Subject: Hello", `Message-ID: <${crypto.randomUUID()}@x>`, "MIME-Version: 1.0", "Content-Type: text/plain", "", "Text"].join("\r\n");
	const before = sent.length;
	await worker.email!({ to, from: "bob@store.test", headers: new Headers({ From: "bob@store.test", To: to, Subject: "Hello" }), raw: new Response(raw).body, rawSize: raw.length, setReject: () => undefined, forward: async () => undefined } as never, env);
	return sent.length > before;
}
/** The ids of the contacts a page lists, in its order. */
const listed = (html: string) => [...html.matchAll(/name="ids" value="([^"]*)"/g)].map(([, id]) => id);
const found = async (query: string) => listed(await get(`/contacts?q=${encodeURIComponent(query)}`));

beforeEach(async () => {
	db = testDb();
	sent = [];
	env = { DB: db, SIGNING_SECRET: TEST_SECRET, EMAIL: { send: async (message: { subject: string }) => ({ messageId: `<s${sent.push(message.subject)}@test>` }) } } as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test", "b.test"], defaultDestination: "me@home.test" });
	cookie = await signIn(db);
	await addAlias("shop@a.test");
	await addAlias("news@b.test");
	await addAlias("gone@a.test", 5);
	await addContact("c1", "shop@a.test", "bob@store.test", { name: "Bob Store", forward_count: 1234, last_forward_at: 2000 });
	await addContact("c2", "shop@a.test", "help@store.test", { reply_count: 2, last_reply_at: 5000 });
	await addContact("c3", "news@b.test", "bob@store.test", { blocked: 1, last_forward_at: 3000 });
	await addContact("c4", "news@b.test", "jane_doe@mail.test", { name: "Jane", sent_count: 1, last_sent_at: 4000 });
	await addContact("c5", "gone@a.test", "bob@store.test", { last_forward_at: 9000 });
});

describe("the list", () => {
	it("has the contacts of every alias but the deleted ones, those with the latest mail first", async () => {
		const html = await get("/contacts");
		expect(listed(html)).toEqual(["c2", "c4", "c3", "c1"]);
		expect(html).toContain("4 entries");
		const row = html.slice(html.indexOf('value="c1"'), html.indexOf("</tr>", html.indexOf('value="c1"')));
		expect(row).toContain("Bob Store<br />");
		expect(row).toContain("bob<wbr />@store.test");
		expect(row).toContain('<a href="/aliases/shop%40a.test">');
		expect(row).toContain('data-copy="reply+revc1@r.a.test"');
		expect(row).toMatch(/data-label="Forwarded">1,234<\/td>\s*<td class="k-count" data-label="Replied">0<\/td>/);
		expect(row).toContain(new Date(2_000_000).toISOString());
		expect(row).not.toContain("Blocked");
		expect(html.match(/<span class="pill bad">Blocked<\/span>/g)).toHaveLength(1);
	});

	it("finds a contact by address, name or alias, and whom a reverse alias stands for", async () => {
		expect(await found("STORE.test")).toEqual(["c2", "c3", "c1"]);
		expect(await found("jane")).toEqual(["c4"]);
		expect(await found("news@b")).toEqual(["c4", "c3"]);
		expect(await found(" Reply+revC3@r.b.test ")).toEqual(["c3"]);
		// Not by a part of its random name, which would only turn up strangers.
		expect(await found("revc3")).toEqual([]);
		// An underscore is only that: it does not stand for any other character.
		expect(await found("jane_doe")).toEqual(["c4"]);
		expect(await found("bob_store")).toEqual([]);
		expect(await get("/contacts?q=nobody")).toContain("No contacts match.");
	});

	it("shows only the blocked ones when asked to, and says so when there is nobody yet", async () => {
		const html = await get("/contacts?filter=blocked");
		expect(listed(html)).toEqual(["c3"]);
		expect(html).toMatch(/<option value="blocked" selected>/);
		await run("DELETE FROM contacts");
		expect(await get("/contacts")).toContain("No contacts yet.");
	});

	it("is paged, and keeps the search on the way", async () => {
		for (let n = 0; n < 30; n += 1) await addContact(`p${n}`, "shop@a.test", `person${n}@many.test`, { blocked: 1, created_at: 100 + n });
		const first = await get("/contacts?q=many&filter=blocked&per=25");
		expect(listed(first)).toHaveLength(25);
		expect(listed(first)[0]).toBe("p29");
		expect(first).toContain('href="/contacts?q=many&amp;filter=blocked&amp;per=25&amp;page=2"');
		expect(first).toContain('name="back" value="/contacts?q=many&amp;filter=blocked&amp;per=25"');
		expect(listed(await get("/contacts?q=many&filter=blocked&per=25&page=2"))).toEqual(["p4", "p3", "p2", "p1", "p0"]);
		// Emptied by a change made on it: the way back is still there.
		const beyond = await get("/contacts?q=many&filter=blocked&per=25&page=3");
		expect(listed(beyond)).toEqual([]);
		expect(beyond).toContain('href="/contacts?q=many&amp;filter=blocked&amp;per=25&amp;page=2"');
	});

	it("is a tab of Filters and labels, and an alias's own contacts lead to it", async () => {
		for (const path of ["/rules", "/labels", "/blocklist", "/contacts"]) {
			const html = await get(path);
			const tabs = html.slice(html.indexOf('<nav class="subnav"'), html.indexOf("</nav>", html.indexOf('<nav class="subnav"')));
			expect([...tabs.matchAll(/<a href="([^"]*)" (aria-current="page")?/g)].map(([, href, current]) => [href, !!current])).toEqual(["/rules", "/labels", "/blocklist", "/contacts"].map((href) => [href, href === path]));
			expect(html).toMatch(/<a href="\/rules" aria-current="page"><svg[^>]*>.*?<\/svg><span>Filters &amp; labels<\/span>/);
		}
		expect(await get("/aliases/shop%40a.test")).toContain('<a href="/contacts">All contacts');
	});
});

describe("several at once", () => {
	it("blocks and unblocks the ones picked, whatever they were before", async () => {
		const answer = await post([["action", "block"], ["ids", "c1"], ["ids", "c3"], ["ids", "c1"], ["back", "/contacts?q=bob"]]);
		expect(answer.status).toBe(302);
		expect(answer.headers.get("Location")).toMatch(/^\/contacts\?q=bob&notice=/);
		expect(noticeOf(answer.headers.get("Location"))).toBe("Updated 2 contacts.");
		expect(await blocked()).toEqual(["c1", "c3"]);
		await post([["action", "unblock"], ["ids", "c3"], ["ids", "c4"]]);
		expect(await blocked()).toEqual(["c1"]);
		// The same sender is another contact for the other alias.
		expect([await forwarded("shop@a.test"), await forwarded("news@b.test")]).toEqual([false, true]);
	});

	it("deletes them, counts only those that were there, and asks first", async () => {
		const answer = await post([["action", "delete"], ["ids", "c1"], ["ids", "c2"], ["ids", "missing"]]);
		expect(noticeOf(answer.headers.get("Location"))).toBe("Updated 2 contacts.");
		expect(await all()).toEqual(["c3", "c4", "c5"]);
		expect(await get("/contacts")).toContain('data-confirm-delete="Delete the selected contacts? Their reverse aliases stop working. If they write again, they get new ones."');
	});

	it("leaves the contacts of a deleted alias for when it is restored", async () => {
		expect(await changeContacts(db, ["c5"], "delete")).toEqual([]);
		expect(await changeContacts(db, ["c5"], "block")).toEqual([]);
		expect(await all()).toContain("c5");
		await run("UPDATE aliases SET deleted_at = NULL");
		expect((await listContacts(db, { query: "", blocked: false }, 1, 0)).contacts).toMatchObject([{ id: "c5", last_at: 9000 }]);
	});

	it("takes a whole page of 200", async () => {
		const ids = Array.from({ length: 200 }, (_, n) => `m${n}`);
		for (const id of ids) await addContact(id, "shop@a.test", `${id}@many.test`);
		const answer = await post([["action", "block"], ...ids.map((id): [string, string] => ["ids", id])]);
		expect(noticeOf(answer.headers.get("Location"))).toBe("Updated 200 contacts.");
	});

	it("changes nothing without a selection or a known action, for another site, or signed out", async () => {
		for (const fields of [[["action", "block"]], [["ids", "c1"]], [["action", "drop"], ["ids", "c1"]]] as [string, string][][]) {
			const answer = await post([...fields, ["back", "https://evil.test/contacts"]]);
			expect(noticeOf(answer.headers.get("Location"))).toBe("Nothing is selected.");
			expect(answer.headers.get("Location")).toMatch(/^\/contacts\?/);
		}
		const pick: [string, string][] = [["action", "delete"], ["ids", "c1"]];
		expect((await post(pick, { origin: "https://evil.test" })).status).toBe(403);
		expect((await post(pick, { cookie: "" })).headers.get("Location") ?? "/login").toMatch(/^\/login/);
		expect((await open("/contacts", { cookie: "" })).headers.get("Location")).toMatch(/^\/login/);
		expect(await all()).toEqual(["c1", "c2", "c3", "c4", "c5"]);
		expect(await blocked()).toEqual(["c3"]);
	});
});

it("brings the current tab into view where the row is wider than the screen", () => {
	const scrolled = (tab: { left: number; right: number }) => {
		const row = { scrollLeft: 0, getBoundingClientRect: () => ({ left: 10, right: 380 }) };
		const current = { parentElement: row, getBoundingClientRect: () => tab };
		const document = {
			documentElement: { lang: "en" },
			querySelector: (selector: string) => (selector === "nav.subnav a[aria-current]" ? current : null),
			querySelectorAll: () => [],
			getElementById: () => null,
			addEventListener() {},
		};
		new Function("document", "window", "addEventListener", "location", APP_SCRIPT)(document, { addEventListener() {} }, () => {}, {});
		return row.scrollLeft;
	};
	expect(scrolled({ left: 20, right: 120 })).toBe(0);
	expect(scrolled({ left: 340, right: 460 })).toBe(205);
	// From right to left the last tabs are beyond the left edge.
	expect(scrolled({ left: -60, right: 60 })).toBe(-195);
});
