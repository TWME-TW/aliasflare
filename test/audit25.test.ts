import { Duplex } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { APP_SCRIPT } from "../src/client";
import { createApiKey } from "../src/apikeys";
import { exportAliases } from "../src/export";
import { importAliases, parseAliasCsv, selectByDomain } from "../src/importer";
import worker, { app } from "../src/index";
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

	it("is free to change without such a rule", async () => {
		await createRule(db, { name: "Subject", operator: "AND", conditions: [{ type: "alias_description", match: "contains", values: ["secret"] }], actions: [{ type: "subject", value: "Hi" }], forwards: true, replies: false, sends: false, active: true });
		expect(await note("shop", false)).toBe(302);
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
});
