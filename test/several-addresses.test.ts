import { beforeEach, describe, expect, it } from "vitest";
import { createApiKey } from "../src/apikeys";
import { deleteAlias, destinationIds } from "../src/compat/aliases";
import { exportAliases } from "../src/export";
import { importAliases, parseAliasCsv, selectByDomain } from "../src/importer";
import worker, { app } from "../src/index";
import { parseAddressList } from "../src/recipients";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

/** An alias that forwards to several addresses, set on the dashboard, in a SimpleLogin app or by an import. */
const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
let sent: string[];

beforeEach(async () => {
	db = testDb();
	sent = [];
	env = { DB: db, SIGNING_SECRET: TEST_SECRET, EMAIL: { send: async (message: { to: string | { email: string } }) => (sent.push(typeof message.to === "string" ? message.to : message.to.email), { messageId: "<s@test>" }) } } as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", simpleloginApi: true });
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', ?)").bind(ORIGIN).run();
	for (const [i, address] of ["shop@a.test", "news@a.test"].entries()) await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES (?, ?, ?, 'all', 1, 1, 1)").bind(address, i + 1, `u${i + 1}`).run();
});

const post = async (path: string, form: Record<string, string> | [string, string][], options: { verified?: boolean; autosave?: boolean } = {}) =>
	app.fetch(
		new Request(ORIGIN + path, {
			method: "POST",
			headers: { cookie: await signIn(db, TEST_SECRET, { verified: options.verified }), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...(options.autosave ? { "X-Autosave": "1" } : {}) },
			body: new URLSearchParams(form).toString(),
		}),
		env,
	);
const page = async (path: string) => (await app.fetch(new Request(ORIGIN + path, { headers: { cookie: await signIn(db) } }), env)).text();
const save = (destination: string) => post("/aliases/shop@a.test/destination", { destination });
/** Where the tables say that mail for an alias goes. */
const stored = async (address = "shop@a.test") => ({
	first: await db.prepare("SELECT destination FROM aliases WHERE address = ?").bind(address).first<string | null>("destination"),
	all: (await db.prepare("SELECT recipient_email FROM alias_recipients WHERE alias_address = ? ORDER BY position").bind(address).all<{ recipient_email: string }>()).results.map((row) => row.recipient_email),
});
async function deliver(to = "shop@a.test") {
	const raw = ["From: bob@store.test", `To: ${to}`, "Subject: Hi", `Message-ID: <${crypto.randomUUID()}@store.test>`, "", "Hello", ""].join("\r\n");
	const headers = new Headers({ From: "bob@store.test", "Message-ID": raw.match(/<[^>]+>/)![0] });
	await worker.email!({ to, from: "bob@store.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: () => undefined } as never, env);
	return sent.splice(0);
}

describe("on the dashboard", () => {
	it("saves several addresses, shows all of them, and mail goes to each", async () => {
		expect((await (await post("/aliases/shop@a.test/destination", { destination: "Me@home.test,work@office.test" }, { autosave: true })).json())).toMatchObject({ ok: true });
		expect(await stored()).toEqual({ first: "me@home.test", all: ["me@home.test", "work@office.test"] });
		expect(await deliver()).toEqual(["me@home.test", "work@office.test"]);
		for (const path of ["/", "/aliases/shop@a.test", "/?q=office"]) expect(await page(path)).toMatch(/<input [^>]*type="email" multiple [^>]*value="me@home\.test, work@office\.test"/);
		// The list has room for the first one only.
		expect(await page("/")).toMatch(/data-more="\+1" method="post" action="\/aliases\/shop%40a\.test\/destination"/);
		expect(await page("/")).toMatch(/data-more="" method="post" action="\/aliases\/news%40a\.test\/destination"/);
		expect(await page("/?q=office")).not.toContain("news@a.test");
	});

	it("keeps only the address that is left, and goes back to the default one when there is none", async () => {
		await save("me@home.test, work@office.test, third@x.test");
		await save("me@home.test");
		expect(await stored()).toEqual({ first: "me@home.test", all: [] });
		expect(await deliver()).toEqual(["me@home.test"]);
		await save("work@office.test, third@x.test");
		await save("");
		expect(await stored()).toEqual({ first: null, all: [] });
		expect(await deliver()).toEqual(["me@home.test"]);
	});

	it("refuses the whole list for one address that cannot be used", async () => {
		await save("me@home.test, work@office.test");
		const eleven = Array.from({ length: 11 }, (_, i) => `n${i}@x.test`).join(",");
		for (const [given, why] of [["ok@x.test, nonsense", "The forwarding address is not valid."], ["ok@x.test, other@a.test", "That forwarding address would create a loop."], ["ok@x.test, x@r.a.test", "That forwarding address would create a loop."], [eleven, "An alias can forward to at most 10 addresses."]]) {
			expect(noticeOf((await save(given!)).headers.get("location"))).toBe(why);
			expect(await (await post("/aliases/shop@a.test/destination", { destination: given! }, { autosave: true })).json()).toMatchObject({ ok: false, message: why });
		}
		expect((await stored()).all).toEqual(["me@home.test", "work@office.test"]);
		await save(eleven.slice(0, eleven.lastIndexOf(",")));
		expect((await stored()).all).toHaveLength(10);
	});

	it("asks for the passkey when any of them is new", async () => {
		const fields = { destination: "me@home.test, thief@evil.test" };
		expect((await post("/aliases/shop@a.test/destination", fields, { verified: false })).status).toBe(403);
		expect((await post("/aliases/new", { domain: "a.test", kind: "custom", prefix: "own", ...fields }, { verified: false })).status).toBe(403);
		expect((await post("/aliases/bulk", { action: "destination", value: fields.destination, ids: "shop@a.test" }, { verified: false })).status).toBe(403);
		expect(await stored()).toEqual({ first: null, all: [] });
	});

	it("sets them for a new alias and for several at once, but not for a deleted one", async () => {
		await post("/aliases/new", { domain: "a.test", kind: "custom", prefix: "own", destination: "me@home.test, work@office.test" });
		expect((await stored("own@a.test")).all).toEqual(["me@home.test", "work@office.test"]);
		await post("/aliases/new", { domain: "a.test", kind: "custom", prefix: "one", destination: "work@office.test" });
		expect(await stored("one@a.test")).toEqual({ first: "work@office.test", all: [] });
		await deleteAlias(db, "own@a.test");
		const bulk = await post("/aliases/bulk", [["action", "destination"], ["value", "x@x.test,y@x.test"], ["ids", "shop@a.test"], ["ids", "news@a.test"], ["ids", "own@a.test"]]);
		expect(new URL(bulk.headers.get("location")!, ORIGIN).searchParams.get("n.count")).toBe("2");
		for (const address of ["shop@a.test", "news@a.test"]) expect(await stored(address)).toEqual({ first: "x@x.test", all: ["x@x.test", "y@x.test"] });
		expect((await stored("own@a.test")).all).toEqual(["me@home.test", "work@office.test"]);
		expect(await page("/?filter=deleted")).toContain("me@home.test, work@office.test");
	});
});

describe("in a SimpleLogin app", () => {
	const call = async (method: string, path: string, body?: unknown) => {
		const { key } = await createApiKey(db, "app", "apps");
		const response = await app.fetch(new Request(`${ORIGIN}/api${path}`, { method, headers: { Authentication: key, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), env);
		return { status: response.status, data: (await response.json()) as { mailbox: { email: string }; mailboxes: { id: number; email: string }[]; aliases: { email: string; mailboxes: { email: string }[] }[] } };
	};
	const id = async (email: string) => (await destinationIds(email)).numId;
	const mailboxes = async () => (await call("GET", "/aliases/1")).data.mailboxes.map((mailbox) => mailbox.email);

	it("shows all mailboxes of an alias, and sets, reduces and keeps them", async () => {
		await save("me@home.test, work@office.test");
		expect(await mailboxes()).toEqual(["me@home.test", "work@office.test"]);
		const listed = (await call("GET", "/v2/aliases?page_id=0")).data.aliases;
		expect(Object.fromEntries(listed.map((alias) => [alias.email, alias.mailboxes.map((mailbox) => mailbox.email)]))).toEqual({ "shop@a.test": ["me@home.test", "work@office.test"], "news@a.test": ["me@home.test"] });
		// An app that knows of one mailbox sends that one back with any other change.
		await call("PUT", "/aliases/1", { note: "x", mailbox_id: await id("me@home.test") });
		expect(await mailboxes()).toEqual(["me@home.test", "work@office.test"]);
		await call("PUT", "/aliases/1", { mailbox_ids: [await id("work@office.test"), await id("me@home.test")] });
		expect(await mailboxes()).toEqual(["work@office.test", "me@home.test"]);
		await call("PUT", "/aliases/1", { mailbox_ids: [await id("work@office.test")] });
		expect(await stored()).toEqual({ first: "work@office.test", all: [] });
		// An unknown one changes nothing, rather than being left out.
		expect((await call("PUT", "/aliases/1", { mailbox_ids: [await id("me@home.test"), 5] })).status).toBe(400);
		expect(await mailboxes()).toEqual(["work@office.test"]);
	});

	it("makes an alias with several", async () => {
		await save("work@office.test");
		const { suffixes } = (await call("GET", "/v5/alias/options")).data as unknown as { suffixes: { signed_suffix: string }[] };
		const made = await call("POST", "/v3/alias/custom/new", { alias_prefix: "both", signed_suffix: suffixes[0]!.signed_suffix, mailbox_ids: [await id("me@home.test"), await id("work@office.test")] });
		expect(made.status).toBe(201);
		expect(made.data.mailboxes.map((mailbox) => mailbox.email)).toEqual(["me@home.test", "work@office.test"]);
		expect(await deliver("both@a.test")).toEqual(["me@home.test", "work@office.test"]);
	});
});

describe("export and import", () => {
	const bring = async (csv: string, keepDestinations: boolean) => {
		const aliases = parseAliasCsv(csv);
		return importAliases(db, await loadSettings(db), "csv", selectByDomain(aliases, ["a.test"]), aliases.length, { keepDestinations });
	};

	it("bring back every address of an alias", async () => {
		await save("me@home.test, work@office.test");
		const csv = await exportAliases(db);
		expect(csv).toContain('"me@home.test,work@office.test"');
		await db.batch([db.prepare("DELETE FROM alias_recipients"), db.prepare("DELETE FROM aliases")]);
		expect((await bring(csv, true)).newDestinations).toEqual(["work@office.test"]);
		expect(await stored()).toEqual({ first: "me@home.test", all: ["me@home.test", "work@office.test"] });
		expect(await stored("news@a.test")).toEqual({ first: null, all: [] });
	});

	it("leave out addresses that are new here unless asked, and aliases that are there already", async () => {
		const csv = "email,recipients\nnew@a.test,me@home.test work@office.test\nshop@a.test,me@home.test work@office.test\n";
		await bring(csv, false);
		expect(await stored("new@a.test")).toEqual({ first: null, all: [] });
		await bring(csv, true);
		expect(await stored()).toEqual({ first: null, all: [] });
	});

	it("ask for the passkey when the second address is new", async () => {
		const upload = async (verified: boolean) => {
			const form = new FormData();
			form.set("domains", "a.test");
			form.set("destinations", "1");
			form.set("file", new File(["email,recipients\nnew@a.test,me@home.test thief@evil.test\n"], "a.csv"));
			return app.fetch(new Request(`${ORIGIN}/import/csv`, { method: "POST", headers: { cookie: await signIn(db, TEST_SECRET, { verified }), origin: ORIGIN }, body: form }), env);
		};
		expect((await upload(false)).status).toBe(400);
		expect(await stored("new@a.test")).toEqual({ first: null, all: [] });
		expect((await upload(true)).status).toBe(200);
		expect((await stored("new@a.test")).all).toEqual(["me@home.test", "thief@evil.test"]);
	});
});

it("reads a list of addresses", () => {
	expect(parseAddressList("")).toEqual([]);
	expect(parseAddressList(" A@x.test,b@x.test;c@x.test  d@x.test,,a@x.test ")).toEqual(["a@x.test", "b@x.test", "c@x.test", "d@x.test"]);
	expect(parseAddressList("Me Myself <me@x.test>, b@x.test")).toEqual(["me@x.test", "b@x.test"]);
	for (const bad of ["a@x.test, b", "a@x.test b", "@", "Me <me>"]) expect(parseAddressList(bad)).toBeNull();
});
