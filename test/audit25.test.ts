import { Duplex } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { decide } from "../src/ai/agent";
import { propose } from "../src/ai/tools";
import { createApiKey, type ApiKeyScope } from "../src/apikeys";
import { rewriteAttachment } from "../src/attachments";
import { APP_SCRIPT } from "../src/client";
import { destinationIds } from "../src/compat/aliases";
import { loadConfig } from "../src/config";
import { exportAliases } from "../src/export";
import { replaceAddresses } from "../src/format";
import { translator } from "../src/i18n";
import { fetchAddy, importAliases, parseAliasCsv, selectByDomain } from "../src/importer";
import worker, { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { deleteMailboxMessagesInFolder, emptyMailboxFolder, getMailboxMessage, LOCAL_MAILBOX_ADDRESS, moveMailboxMessage, storeMailboxMessage, updateMailboxFlags } from "../src/mailbox";
import { setAliasRecipients } from "../src/recipients";
import { createRule } from "../src/rules";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Findings of the twenty-fifth security review. */
const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
let sent: string[];
let failing: Map<string, number>;

/** Sending to an address in `failing` fails as many times as it says. */
const trySend = (to: string) => {
	const left = failing.get(to) ?? 0;
	if (left > 0) {
		failing.set(to, left - 1);
		throw new Error("destination address is not verified");
	}
	sent.push(to);
};

beforeEach(async () => {
	db = testDb();
	sent = [];
	failing = new Map();
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: { send: async (message: { to: string | { email: string } }) => (trySend(typeof message.to === "string" ? message.to : message.to.email), { messageId: "<s@test>" }) },
	} as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', ?)").bind(ORIGIN).run();
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

async function deliver(to = "shop@a.test") {
	const raw = ["From: bob@store.test", `To: ${to}`, "Subject: Hi", `Message-ID: <${crypto.randomUUID()}@store.test>`, "", "Hello", ""].join("\r\n");
	const headers = new Headers({ From: "bob@store.test", "Message-ID": raw.match(/<[^>]+>/)![0] });
	let failed = false;
	await worker.email!({ to, from: "bob@store.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async (address: string) => trySend(address), setReject: () => undefined } as never, env).catch(() => {
		failed = true;
	});
	return { sent: sent.splice(0), failed };
}
const lastForward = () => db.prepare("SELECT status, error FROM forwards ORDER BY rowid DESC LIMIT 1").first<{ status: string; error: string | null }>();

describe.each(["rewrite", "direct"] as const)("an alias with several addresses, one of which fails (%s)", (forwardMethod) => {
	beforeEach(async () => {
		await saveSettings(db, { ...(await loadSettings(db)), forwardMethod });
		await setAliasRecipients(db, ["shop@a.test"], ["gone@old.test", "me@home.test", "work@office.test"], "me@home.test");
	});

	it("reaches the others when the first one never works", async () => {
		failing.set("gone@old.test", Infinity);
		expect(await deliver()).toEqual({ sent: ["me@home.test", "work@office.test"], failed: false });
		expect(await lastForward()).toMatchObject({ status: "sent", error: expect.stringContaining("not sent to gone@old.test: destination address is not verified") });
	});

	it("gives one that failed for a moment a second try, and the others one copy each", async () => {
		failing.set("gone@old.test", 1);
		expect(await deliver()).toEqual({ sent: ["me@home.test", "work@office.test", "gone@old.test"], failed: false });
		expect((await lastForward())!.error ?? "").not.toContain("not sent to");
	});

	it("still fails, so that it is sent again, when nobody got it", async () => {
		for (const address of ["gone@old.test", "me@home.test", "work@office.test"]) failing.set(address, Infinity);
		expect(await deliver()).toEqual({ sent: [], failed: true });
		expect(await lastForward()).toMatchObject({ status: "failed", error: "destination address is not verified" });
	});

	it("reaches the built-in mailbox when that is one of them and no other works", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), mailboxEnabled: true });
		await setAliasRecipients(db, ["shop@a.test"], ["gone@old.test", LOCAL_MAILBOX_ADDRESS], "me@home.test");
		failing.set("gone@old.test", Infinity);
		expect(await deliver()).toEqual({ sent: [], failed: false });
		expect(await db.prepare("SELECT folder, COUNT(*) AS n FROM mailbox_messages").first()).toEqual({ folder: "INBOX", n: 1 });
		expect(await lastForward()).toMatchObject({ status: "sent", error: expect.stringContaining("not sent to gone@old.test: destination address is not verified") });
		// Not kept either: the sending server has to try again.
		await saveSettings(db, { ...(await loadSettings(db)), mailboxEnabled: false });
		expect(await deliver()).toEqual({ sent: [], failed: true });
	});
});

describe("the field of the batch actions", () => {
	it("does not stop another action with an address left in it", () => {
		const listeners: Record<string, () => void> = {};
		const action = { value: "", selectedOptions: [{ hasAttribute: (name: string) => name === "data-needs-value" && action.value === "destination" }], addEventListener: (type: string, listener: () => void) => (listeners[type] = listener) };
		const value = { type: "text", multiple: false, hidden: false, disabled: false, value: "", focus() {} };
		const bulk = { querySelector: (selector: string) => (selector === "select[name=action]" ? action : selector === "[data-bulk-value]" ? value : null), addEventListener() {}, toggleAttribute() {} };
		const document = { documentElement: { lang: "en" }, querySelector: (selector: string) => (selector === "form[data-bulk]" ? bulk : null), querySelectorAll: () => [], getElementById: () => null, addEventListener() {} };
		new Function("document", "window", "addEventListener", "location", APP_SCRIPT)(document, { addEventListener() {} }, () => {}, {});
		action.value = "destination";
		listeners.change!();
		expect(value).toMatchObject({ hidden: false, disabled: false, type: "email", multiple: true });
		value.value = "not an address";
		action.value = "delete";
		listeners.change!();
		expect(value).toMatchObject({ hidden: true, disabled: true });
	});
});

it("an import brings back every address that is in use here, also one that is only the second of an alias", async () => {
	await setAliasRecipients(db, ["shop@a.test"], ["me@home.test", "work@office.test"], "me@home.test");
	const csv = await exportAliases(db);
	await db.prepare("DELETE FROM aliases").run();
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('other@a.test', 2, 'u2', 'all', 1, 1, 1)").run();
	await setAliasRecipients(db, ["other@a.test"], ["me@home.test", "work@office.test"], "me@home.test");
	const extra = csv.replace("work@office.test", "work@office.test,new@else.test");
	const result = await importAliases(db, await loadSettings(db), "csv", selectByDomain(parseAliasCsv(extra), ["a.test"]), 1);
	expect(result).toMatchObject({ created: 1, newDestinations: [] });
	const { results } = await db.prepare("SELECT recipient_email FROM alias_recipients WHERE alias_address = 'shop@a.test' ORDER BY position").all<{ recipient_email: string }>();
	expect(results.map((row) => row.recipient_email)).toEqual(["me@home.test", "work@office.test"]);
});

it("mailbox_ids that are not ids are refused, not an error of the server", async () => {
	await saveSettings(db, { ...(await loadSettings(db)), simpleloginApi: true });
	const { key } = await createApiKey(db, "app", "apps");
	const response = await app.fetch(new Request(`${ORIGIN}/api/aliases/1`, { method: "PUT", headers: { Authentication: key, "Content-Type": "application/json" }, body: JSON.stringify({ mailbox_ids: [{ toString: 1 }, { toString: 1 }] }) }), env);
	expect(response.status).toBe(400);
});

describe("a note that a protecting rule goes by", () => {
	const note = async (value: string, verified: boolean, path = "/aliases/shop%40a.test/note", fields: Record<string, string> = { note: value }) =>
		(await app.fetch(new Request(ORIGIN + path, { method: "POST", headers: { cookie: await signIn(db, TEST_SECRET, { verified }), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) }), env)).status;
	const stored = () => db.prepare("SELECT note FROM aliases").first<string | null>("note");
	beforeEach(() => db.prepare("UPDATE aliases SET note = 'secret bank'").run());

	it.each(["encryption", "block", "quarantine", "store"] as const)("needs the passkey to stop %s", async (type) => {
		await createRule(db, { name: "Protect", operator: "AND", conditions: [{ type: "alias_description", match: "contains", values: ["secret"] }], actions: [{ type, value: type === "encryption" ? "true" : "" }], forwards: true, replies: false, sends: false, active: true });
		expect(await note("shop", false)).toBe(403);
		expect(await note("", false, "/aliases/bulk", { action: "note", value: "shop", ids: "shop@a.test" })).toBe(403);
		expect(await stored()).toBe("secret bank");
		// The rule goes on as before with this one.
		expect(await note("secret shop", false)).toBe(302);
		expect(await note("shop", true)).toBe(302);
		expect(await stored()).toBe("shop");
	});

	const protect = () => createRule(db, { name: "Protect", operator: "AND", conditions: [{ type: "alias_description", match: "contains", values: ["secret"] }], actions: [{ type: "encryption", value: "true" }], forwards: true, replies: false, sends: false, active: true });
	const withKey = async (scope: ApiKeyScope, method: string, path: string, body: unknown) => {
		const { key } = await createApiKey(db, scope, scope);
		return app.fetch(new Request(ORIGIN + path, { method, headers: { Authentication: key, Authorization: `Bearer ${key}`, "X-Requested-With": "XMLHttpRequest", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) }), env);
	};
	const change = async (update: object) => saveSettings(db, { ...(await loadSettings(db)), ...update });

	it.each([
		["the SimpleLogin API", (note: string) => withKey("apps", "PUT", "/api/aliases/1", { note })],
		["the addy.io API", (note: string) => withKey("apps", "PATCH", "/api/v1/aliases/u1", { description: note })],
	] as const)("%s may change it only when apps may make such changes", async (_name, send) => {
		await protect();
		await change({ simpleloginApi: true, addyApi: true, appSensitive: false });
		expect((await send("shop")).status).toBe(403);
		expect(await stored()).toBe("secret bank");
		expect((await send("secret shop")).status).toBe(200);
		await change({ appSensitive: true });
		expect((await send("shop")).status).toBe(200);
		expect(await stored()).toBe("shop");
	});

	it("an MCP key may change it only then, too", async () => {
		await protect();
		await change({ mcpServer: true, appSensitive: false });
		const send = async (note: string) => ((await (await withKey("mcp", "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_alias_note", arguments: { address: "Shop@a.test", note } } })).json()) as { result: { isError?: boolean } }).result.isError ?? false;
		expect(await send("shop")).toBe(true);
		expect(await stored()).toBe("secret bank");
		expect(await send("secret shop")).toBe(false);
		await change({ appSensitive: true });
		expect(await send("shop")).toBe(false);
	});

	it("approving it for the assistant asks for the passkey, also when the rule came after the card", async () => {
		const settings = await loadSettings(db);
		const suggest = async (note: string) => {
			const outcome = await propose(db, settings, "set_alias_note", { address: "shop@a.test", note });
			if ("error" in outcome) throw new Error(outcome.error);
			await db.prepare("INSERT INTO ai_chats (id, created_at, updated_at) VALUES ('c', 1, 1) ON CONFLICT DO NOTHING").run();
			const id = crypto.randomUUID();
			await db.prepare("INSERT INTO ai_actions (id, chat_id, message_seq, call_id, tool, input, status, created_at, expires_at) VALUES (?, 'c', 1, ?, 'set_alias_note', ?, 'pending', 1, 9999999999)").bind(id, id, JSON.stringify(outcome.proposal)).run();
			return { id, proposal: outcome.proposal };
		};
		const approve = async (id: string, verified: boolean) => decide({ env, config: await loadConfig(env), settings }, translator("en"), id, { approve: true }, async () => verified);
		const early = await suggest("shop");
		expect(early.proposal).not.toHaveProperty("decides");
		await protect();
		expect(await approve(early.id, false)).toEqual({ reauth: true });
		const card = await suggest("shop");
		expect(card.proposal).toMatchObject({ decides: true });
		expect(await approve(card.id, false)).toEqual({ reauth: true });
		expect(await stored()).toBe("secret bank");
		expect(await approve(card.id, true)).toMatchObject({ action: { status: "done", passkey: true } });
		expect(await stored()).toBe("shop");
	});

	it("an import that gives an alias its first note asks as well", async () => {
		await createRule(db, { name: "Protect", operator: "AND", conditions: [{ type: "alias_description", match: "does not contain", values: ["public"] }], actions: [{ type: "encryption", value: "true" }], forwards: true, replies: false, sends: false, active: true });
		const upload = async (value: string, verified: boolean) => {
			const body = new FormData();
			body.set("domains", "a.test");
			body.set("file", new File([`email,description\nshop@a.test,${value}\n`], "aliases.csv", { type: "text/csv" }));
			return (await app.fetch(new Request(`${ORIGIN}/import/csv`, { method: "POST", headers: { cookie: await signIn(db, TEST_SECRET, { verified }), origin: ORIGIN }, body }), env)).status;
		};
		// The note it has stays, whatever the file says.
		expect(await upload("public", false)).toBe(200);
		expect(await stored()).toBe("secret bank");
		await db.prepare("UPDATE aliases SET note = NULL").run();
		expect(await upload("public", false)).toBe(400);
		expect(await stored()).toBeNull();
		expect(await upload("shop", false)).toBe(200);
		expect(await stored()).toBe("shop");
		await db.prepare("UPDATE aliases SET note = ''").run();
		expect(await upload("public", true)).toBe(200);
		expect(await stored()).toBe("public");
	});

	it("is free to change when the rule never applies because of an expression that cannot run", async () => {
		await protect();
		await db.prepare("UPDATE rules SET conditions = ?").bind(JSON.stringify([{ type: "alias_description", match: "contains", values: ["secret"] }, { type: "subject", match: "matches regex", values: ["(a+)+$"] }])).run();
		expect(await note("shop", false)).toBe(302);
	});

	it("is free to change without such a rule", async () => {
		await createRule(db, { name: "Subject", operator: "AND", conditions: [{ type: "alias_description", match: "contains", values: ["secret"] }], actions: [{ type: "subject", value: "Hi" }], forwards: true, replies: false, sends: false, active: true });
		expect(await note("shop", false)).toBe(302);
	});
});

describe("the owner's address in a reply", () => {
	const scrub = (body: string, from: string) => replaceAddresses(body, [{ from, to: "shop@a.test" }], { encodedPlus: true });

	it("goes however its marks are written", () => {
		for (const written of ["o'brien@home.test", "o&#39;brien@home.test", "o&#x27;brien&#64;home.test", "O&apos;Brien@home.test", "o%27brien%40home.test"]) {
			expect(scrub(`<a href="mailto:${written}">me</a>`, "o'brien@home.test")).toBe('<a href="mailto:shop@a.test">me</a>');
		}
		expect(scrub("a&amp;b@home.test, a%26b%40home.test", "a&b@home.test")).toBe("shop@a.test, shop@a.test");
		// One that has an escape in its own name is still found as it is.
		expect(scrub("a%2bb@home.test", "a%2bb@home.test")).toBe("shop@a.test");
		expect(scrub("no&#39;brien@home.test xo'brien@home.test", "o'brien@home.test")).toBe("no&#39;brien@home.test xo'brien@home.test");
	});

	it("goes in the script of its domain too", () => {
		const owner = "me@xn--bcher-kva.de";
		for (const written of [owner, "me@bücher.de", "Me@BÜCHER.de", "me%40b%C3%BCcher.de", "me@b&#252;cher.de"]) expect(scrub(`To: ${written}>`, owner)).toBe("To: shop@a.test>");
		expect(scrub("me@bücher.de.example some@bücher.de", owner)).toBe("me@bücher.de.example some@bücher.de");
		// A calendar is read one character per byte.
		const calendar = new TextEncoder().encode("ATTENDEE;CN=Zoë:mailto:me@bücher.de\r\n").buffer as ArrayBuffer;
		expect(new TextDecoder().decode(rewriteAttachment(calendar, "calendar", [{ from: owner, to: "shop@a.test" }]))).toBe("ATTENDEE;CN=Zoë:mailto:shop@a.test\r\n");
	});

	it.each([
		["o'brien@home.test", "<blockquote>To: o&#39;brien@home.test</blockquote>"],
		["me@xn--bcher-kva.de", "<blockquote>To: me@bücher.de</blockquote>"],
	])("does not reach the correspondent (%s)", async (owner, html) => {
		await saveSettings(db, { ...(await loadSettings(db)), defaultDestination: owner });
		await db.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, num_id, created_at) VALUES ('c1', 'shop@a.test', 'bob@store.test', 'ra_abcdefgh', 1, 1)").run();
		const messages: { html?: string }[] = [];
		const sending = { ...env, EMAIL: { send: async (message: { html?: string }) => (messages.push(message), { messageId: "<s@test>" }) } } as unknown as Env;
		const domain = owner.split("@")[1];
		const to = "reply+ra_abcdefgh@r.a.test";
		const raw = [`Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=${domain}; spf=pass smtp.mailfrom=${owner}`, `From: ${owner}`, `To: ${to}`, "Subject: Re: Hi", "Content-Type: text/html; charset=utf-8", "", html, ""].join("\r\n");
		await worker.email!({ to, from: owner, headers: new Headers(), raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: (reason: string) => { throw new Error(reason); } } as never, sending);
		expect(messages).toHaveLength(1);
		expect(messages[0]!.html).toContain("To: shop@a.test");
	});
});

describe("deleting stored mail while another device moves it", () => {
	const CONFIG = { workersPlan: "paid", mailboxS3: {} } as never;
	let bucket: Map<string, unknown>;
	let meanwhile: (() => Promise<unknown>) | null;
	let call: (method: string, path: string, body?: string, type?: string) => Promise<Response>;

	beforeEach(async () => {
		bucket = new Map();
		meanwhile = null;
		await saveSettings(db, { ...(await loadSettings(db)), mailboxEnabled: true, imapEnabled: true, pop3Enabled: true, pop3DeleteAction: "expunge", mailboxMaxMessageKb: 8192 });
		// The other device is quicker: its change comes in right before the rows are deleted.
		let deleting = false;
		const racing = new Proxy(db, {
			get: (target, key) => {
				if (key === "prepare") return (sql: string) => ((deleting ||= sql.startsWith("DELETE FROM mailbox_messages")), target.prepare(sql));
				if (key !== "batch") return Reflect.get(target, key).bind(target);
				return async (statements: D1PreparedStatement[]) => {
					if (deleting && meanwhile) await meanwhile();
					if (deleting) meanwhile = null;
					return target.batch(statements);
				};
			},
		});
		env = {
			...env,
			DB: racing,
			MAILBOX_BUCKET: {
				put: async (key: string, value: unknown) => void bucket.set(key, value),
				delete: async (keys: string | string[]) => void [keys].flat().forEach((key) => bucket.delete(key)),
			},
		} as unknown as Env;
		const { password } = await createMailPassword(db, { name: "u", username: "u", allowImap: true, allowPop3: true });
		call = async (method, path, body, type = "application/json") => app.fetch(new Request(`${ORIGIN}/mail-api/v1${path}`, { method, headers: { Authorization: `Basic ${btoa(`u:${password}`)}`, "Content-Type": type }, ...(body === undefined ? {} : { body }) }), env);
	});
	const store = async (folder: "INBOX" | "Trash", flags: string[] = []) => (await storeMailboxMessage({ ...env, DB: db } as Env, CONFIG, await loadSettings(db), { folder, flags, raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello") }))!.id;

	it("expunging keeps one that left the folder or is no longer marked", async () => {
		const [moved, unmarked, gone] = [await store("Trash", ["\\Deleted"]), await store("Trash", ["\\Deleted"]), await store("Trash", ["\\Deleted"])];
		meanwhile = async () => {
			await moveMailboxMessage(db, moved, "INBOX");
			await updateMailboxFlags(db, unmarked, { remove: ["\\Deleted"] });
		};
		expect(((await (await call("POST", "/imap/folders/Trash/expunge")).json()) as { expunged: number[] }).expunged).toEqual([3]);
		expect((await getMailboxMessage(db, moved))?.folder).toBe("INBOX");
		expect((await getMailboxMessage(db, unmarked))?.folder).toBe("Trash");
		expect(await getMailboxMessage(db, gone)).toBeNull();
		expect(bucket.size).toBe(2);
	});

	it("POP3 and emptying a folder keep it too", async () => {
		const [one, several, trashed] = [await store("INBOX"), await store("INBOX"), await store("Trash")];
		meanwhile = () => moveMailboxMessage(db, one, "Sent");
		expect((await call("DELETE", `/pop3/messages/${one}`)).status).toBe(200);
		expect(meanwhile).toBeNull();
		expect((await getMailboxMessage(db, one))?.folder).toBe("Sent");
		meanwhile = () => moveMailboxMessage(db, several, "Sent");
		expect(await (await call("POST", "/pop3/messages/delete", JSON.stringify({ ids: [several] }))).json()).toMatchObject({ deleted: [] });
		expect((await getMailboxMessage(db, several))?.folder).toBe("Sent");
		meanwhile = () => moveMailboxMessage(db, trashed, "INBOX");
		expect(await emptyMailboxFolder(env, CONFIG, "Trash")).toBe(0);
		expect((await getMailboxMessage(db, trashed))?.folder).toBe("INBOX");
		expect(bucket.size).toBe(3);
	});

	it("takes few queries for many messages in several folders", async () => {
		await db.batch(Array.from({ length: 600 }, (_, i) => db.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, created_at, updated_at) VALUES (?, ?, ?, 'headers_only', 1, 1)").bind(`m${i}`, i % 2 ? "INBOX" : "Trash", i + 1)));
		const batches = vi.spyOn(db, "batch");
		// The last one is not where it is said to be.
		const items = Array.from({ length: 600 }, (_, i) => ({ id: `m${i}`, folder: i % 2 && i < 599 ? ("INBOX" as const) : ("Trash" as const) }));
		expect((await deleteMailboxMessagesInFolder({ ...env, DB: db } as Env, CONFIG, items)).deletedIds).toHaveLength(599);
		expect(batches).toHaveBeenCalledTimes(2);
	});

	it.each([["small", 10], ["large", 3 * 1024 * 1024]])("a %s message a mail app uploads is listed with its sender, recipient and subject", async (_size, length) => {
		const response = await call("POST", "/imap/folders/Sent/append", `From: Me <me@a.test>\r\nTo: Friend <friend@store.test>\r\nSubject: Quarterly report\r\n\r\n${"x".repeat(length)}\r\n`, "message/rfc822");
		const { id } = (await response.json()) as { id: string };
		expect(await getMailboxMessage(db, id)).toMatchObject({ from_address: "me@a.test", from_name: "Me", to_address: "friend@store.test", subject: "Quarterly report" });
	});
});

describe("mail that another aliasflare forwarded", () => {
	/** Delivers mail that carries this header; returns the header of the copy sent on, or why it was not. */
	const pass = async (header: string) => {
		const copies: string[] = [];
		const sending = { ...env, EMAIL: { send: async (message: { headers: Record<string, string> }) => (copies.push(message.headers["X-Aliasflare"]!), { messageId: "<s@test>" }) } } as unknown as Env;
		const id = `<${crypto.randomUUID()}@store.test>`;
		const lines = ["From: bob@store.test", "To: shop@a.test", "Subject: Hi", `Message-ID: ${id}`, ...header.split("\n").map((value) => `X-Aliasflare: ${value}`)];
		const raw = [...lines, "", "Hello", ""].join("\r\n");
		const headers = new Headers({ From: "bob@store.test", "Message-ID": id });
		for (const value of header.split("\n")) headers.append("X-Aliasflare", value);
		await worker.email!({ to: "shop@a.test", from: "bob@store.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async (_to: string, added: Headers) => void copies.push(added.get("X-Aliasflare")!), setReject: () => undefined } as never, sending);
		return copies[0] ?? (await lastForward())?.status;
	};

	it.each(["rewrite", "direct"] as const)("goes on, and never in circles (%s)", async (forwardMethod) => {
		await saveSettings(db, { ...(await loadSettings(db)), forwardMethod });
		expect(await pass("news@other.example")).toBe("news@other.example, shop@a.test");
		expect(await pass("news@other.example\nx@third.example")).toBe("news@other.example, x@third.example, shop@a.test");
		// It was here before, by itself or on the way.
		expect(await pass("other@a.test")).toBe("skipped");
		expect(await pass("news@other.example, shop@a.test")).toBe("skipped");
		// Cannot be read, or through too many.
		expect(await pass("yes")).toBe("skipped");
		expect(await pass("1@b.example, 2@c.example, 3@d.example, 4@e.example")).toBe("skipped");
	});
});

describe("the default address of a domain in the SimpleLogin API", () => {
	const call = async (method: string, path: string, body?: unknown) => {
		const { key } = await createApiKey(db, "app");
		return (await (await app.fetch(new Request(ORIGIN + path, { method, headers: { Authentication: key, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), env)).json()) as any;
	};
	const destination = () => db.prepare("SELECT destination FROM aliases").first<string | null>("destination");
	beforeEach(async () => {
		await saveSettings(db, { ...(await loadSettings(db)), simpleloginApi: true });
		await db.prepare("INSERT INTO domains (domain, default_recipient, created_at, updated_at) VALUES ('a.test', 'work@office.test', 1, 1)").run();
	});

	it("is shown where mail goes there, and can be chosen", async () => {
		expect((await call("GET", "/api/aliases/1")).mailbox.email).toBe("work@office.test");
		expect((await call("GET", "/api/v2/aliases?page_id=0")).aliases[0].mailbox.email).toBe("work@office.test");
		expect((await call("GET", "/api/v2/mailboxes")).mailboxes.map((mailbox: any) => [mailbox.email, mailbox.nb_alias, mailbox.default])).toEqual([["me@home.test", 0, true], ["work@office.test", 1, false]]);
		expect(await deliver()).toMatchObject({ sent: ["work@office.test"] });
	});

	it("stays the default when an app sends it back, and gives way to another one", async () => {
		const id = async (email: string) => (await destinationIds(email)).numId;
		await call("PUT", "/api/aliases/1", { mailbox_ids: [await id("work@office.test")], name: "Shop" });
		expect(await destination()).toBeNull();
		await call("PUT", "/api/aliases/1", { mailbox_ids: [await id("me@home.test")] });
		expect(await destination()).toBe("me@home.test");
		await call("PUT", "/api/aliases/1", { mailbox_id: await id("work@office.test") });
		expect(await destination()).toBeNull();
	});
});

describe("replies from an alias's own addresses only", () => {
	it("stays on through an export and import, and comes over from addy.io", async () => {
		await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, attached_recipients_only, created_at, updated_at) VALUES ('strict@a.test', 2, 'u2', 'all', 1, 1, 1, 1)").run();
		const csv = await exportAliases(db);
		await db.prepare("DELETE FROM aliases").run();
		await importAliases(db, await loadSettings(db), "csv", selectByDomain(parseAliasCsv(csv), ["a.test"]), 2);
		const { results } = await db.prepare("SELECT address, attached_recipients_only AS only_own FROM aliases ORDER BY address").all();
		expect(results).toEqual([{ address: "shop@a.test", only_own: 0 }, { address: "strict@a.test", only_own: 1 }]);
		// A file without the column says nothing about it.
		expect(parseAliasCsv("alias\nx@a.test")[0]!.attachedOnly).toBe(false);
		const answer = { data: [{ id: "1", email: "x@a.test", active: true, recipients: [], attached_recipients_only: true }], meta: { last_page: 1 } };
		const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(answer));
		expect((await fetchAddy("https://addy.test", "key"))[0]).toMatchObject({ email: "x@a.test", attachedOnly: true });
		fetching.mockRestore();
	});
});

describe("the bridge before sign-in", () => {
	const connect = (attach: (socket: Duplex) => void, reads = true) => {
		let out = "";
		// A client that does not read leaves every answer waiting.
		const server = new Duplex({ highWaterMark: 1, read() {}, write(chunk, _encoding, done) { out += String(chunk); if (reads) done(); } });
		server.on("error", () => undefined);
		attach(server);
		return { server, out: () => out };
	};
	const pause = () => new Promise((resolve) => setTimeout(resolve, 2));

	it("SMTP ends a connection that queues thousands of lines instead of keeping them all", async () => {
		const client = connect((socket) => attachSmtpSession(socket, { gateway: {} as never }), false);
		client.server.push("\n".repeat(60_000));
		await pause();
		expect(client.server.destroyed).toBe(true);
	});

	it.each([["SMTP", attachSmtpSession], ["POP3", attachPop3Session]] as const)("%s counts what waits, not all that was ever sent", async (_name, attach) => {
		const client = connect((socket) => attach(socket, { gateway: {} as never }));
		for (let i = 0; i < 40; i += 1) {
			client.server.push(`NOOP ${"x".repeat(3000)}\r\n`);
			await pause();
		}
		expect(client.server.destroyed).toBe(false);
	});

	it("takes the user name that comes with AUTH LOGIN", async () => {
		const seen: unknown[] = [];
		const client = connect((socket) => attachSmtpSession(socket, { allowPlaintextAuth: true, gateway: { status: async (creds: unknown) => (seen.push(creds), { smtp: true }) } as never }));
		client.server.push(`EHLO x\r\nAUTH LOGIN ${btoa("user")}\r\n`);
		await pause();
		expect(client.out()).toMatch(/334 UGFzc3dvcmQ6\r\n$/);
		client.server.push(`${btoa("pass")}\r\n`);
		await pause();
		expect(JSON.stringify(seen)).toMatch(/"user".*"pass"/);
	});
});
