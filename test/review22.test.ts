import { Duplex } from "node:stream";
import net from "node:net";
import { generateKey } from "openpgp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFetchItems } from "../bridge/src/fetch";
import { GatewayError, type MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { attachPop3Session } from "../bridge/src/pop3";
import { LoginLimiter, MAX_ADDRESS_FAILURES } from "../bridge/src/session";
import { attachSmtpSession } from "../bridge/src/smtp";
import { createApiKey } from "../src/apikeys";
import worker, { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { createRule, listRules, type RuleInput } from "../src/rules";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";
import { quiet } from "./helpers/quiet";

/** Regressions for the twenty-second security review. */
const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
let sent: unknown[];
let failing: boolean;
const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });

beforeEach(async () => {
	db = testDb();
	sent = [];
	failing = false;
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: {
			send: async (message: unknown) => {
				if (failing) throw new Error("quota exceeded");
				sent.push(message);
				return { messageId: `<s${sent.length}@test>` };
			},
		},
	} as unknown as Env;
	await change({ aliasDomains: ["a.test"], defaultDestination: "me@home.test", addyApi: true, simpleloginApi: true });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});
afterEach(() => vi.useRealTimers());

const rule = (over: Partial<RuleInput>): RuleInput => ({
	name: "Rule",
	operator: "AND",
	conditions: [{ type: "alias", match: "contains", values: ["shop"] }],
	actions: [{ type: "removeAttachments", value: "true" }],
	forwards: true,
	replies: false,
	sends: false,
	active: true,
	...over,
});
const hook = (url: string) => [{ type: "webhook" as const, value: url }];
const encryption = (value: string) => [{ type: "encryption" as const, value }];
const publicKey = async () => (await generateKey({ userIDs: [{ email: "me@home.test" }], format: "armored" })).publicKey;

describe("an app key, when the owner has turned this off", () => {
	let key: string;
	beforeEach(async () => {
		// On until then: SimpleLogin's and addy.io's apps have these features.
		expect((await loadSettings(db)).appSensitive).toBe(true);
		await change({ appSensitive: false });
		({ key } = await createApiKey(db, "app", "apps"));
	});
	async function call(path: string, method = "GET", body?: unknown) {
		const response = await app.fetch(
			new Request(`${ORIGIN}/api${path}`, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
			env,
		);
		const text = await response.text();
		return { status: response.status, json: text ? JSON.parse(text) : null };
	}

	it("cannot add an address that mail could go to", async () => {
		expect((await call("/v1/recipients", "POST", { email: "thief@evil.test" })).status).toBe(403);
		await change({ appSensitive: true });
		expect((await call("/v1/recipients", "POST", { email: "work@home.test" })).status).toBe(201);
	});

	it("cannot have a rule call a new webhook, but can keep one that is called already", async () => {
		expect((await call("/v1/rules", "POST", rule({ actions: hook("https://evil.example.com/h") }))).status).toBe(403);
		// One that is off calls nothing, so turning it on is what counts.
		const off = await createRule(db, rule({ actions: hook("https://evil.example.com/h"), active: false }));
		expect((await call("/v1/active-rules", "POST", { id: off.id })).status).toBe(403);
		const mine = await createRule(db, rule({ actions: hook("https://mine.example.com/h") }));
		expect((await call(`/v1/rules/${mine.id}`, "PATCH", rule({ name: "Renamed", actions: hook("https://mine.example.com/h") }))).status).toBe(200);
		expect((await call(`/v1/rules/${mine.id}`, "PATCH", rule({ actions: hook("https://evil.example.com/h") }))).status).toBe(403);
		expect((await listRules(db)).filter((item) => item.active).map((item) => item.name)).toEqual(["Renamed"]);
	});

	it("cannot turn off a rule that encrypts, or let mail past one that blocks", async () => {
		const encrypts = await createRule(db, rule({ name: "encrypts", actions: encryption("true") }));
		const blocks = await createRule(db, rule({ name: "blocks", actions: [{ type: "block", value: "true" }] }));
		const calls = await createRule(db, rule({ name: "calls", actions: hook("https://mine.example.com/h") }));
		expect((await call("/v1/rules", "POST", rule({ actions: encryption("false") }))).status).toBe(403);
		for (const { id } of [encrypts, blocks]) {
			expect((await call(`/v1/active-rules/${id}`, "DELETE")).status).toBe(403);
			expect((await call(`/v1/rules/${id}`, "DELETE")).status).toBe(403);
		}
		expect((await call("/v1/reorder-rules", "POST", { ids: [encrypts.id, calls.id, blocks.id] })).status).toBe(403);
		// Nothing is let out by these.
		expect((await call("/v1/reorder-rules", "POST", { ids: [blocks.id, encrypts.id, calls.id] })).status).toBe(200);
		expect((await call(`/v1/rules/${calls.id}`, "DELETE")).status).toBe(204);
		expect((await call("/v1/rules/none", "DELETE")).status).toBe(404);
		await change({ appSensitive: true });
		expect((await call(`/v1/rules/${encrypts.id}`, "DELETE")).status).toBe(204);
	});

	it("cannot add, replace, turn off or delete an encryption key", async () => {
		const id = (await call("/v1/recipients")).json.data[0].id as string;
		const mine = await publicKey();
		expect((await call(`/v1/recipient-keys/${id}`, "PATCH", { key_data: mine })).status).toBe(403);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM pgp_keys").first("n")).toBe(0);
		expect((await call(`/v1/recipient-keys/${id}`, "PATCH", { key_data: "not a key" })).status).toBe(422);
		await change({ appSensitive: true });
		expect((await call(`/v1/recipient-keys/${id}`, "PATCH", { key_data: mine })).status).toBe(200);
		await change({ appSensitive: false });
		// The same key again changes nothing.
		expect((await call(`/v1/recipient-keys/${id}`, "PATCH", { key_data: mine })).status).toBe(200);
		expect((await call(`/v1/recipient-keys/${id}`, "PATCH", { key_data: await publicKey() })).status).toBe(403);
		for (const path of ["recipient-keys", "encrypted-recipients", "protected-headers-recipients", "recipients"]) expect((await call(`/v1/${path}/${id}`, "DELETE")).status, path).toBe(403);
		expect(await db.prepare("SELECT encrypt FROM pgp_keys").first("encrypt")).toBe(1);
		await change({ appSensitive: true });
		expect((await call(`/v1/recipient-keys/${id}`, "DELETE")).status).toBe(204);
	});
});

describe("a session without a recent passkey", () => {
	async function post(path: string, fields: Record<string, string>, verified: boolean): Promise<string> {
		const response = await app.fetch(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields).toString(),
			}),
			env,
		);
		return response.status === 403 ? "asked" : (new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "done");
	}

	it("cannot allow apps to make those changes", async () => {
		await change({ appSensitive: false });
		const form = { aliasDomains: "a.test", defaultDestination: "me@home.test", appSensitive: "1" };
		expect(await post("/settings", form, false)).toBe("asked");
		expect((await loadSettings(db)).appSensitive).toBe(false);
		expect(await post("/settings", form, true)).toBe("notice.settingsSaved");
		expect((await loadSettings(db)).appSensitive).toBe(true);
		// Saving again with it on, and turning it off, do not ask.
		expect(await post("/settings", form, false)).toBe("notice.settingsSaved");
		expect(await post("/settings", { ...form, appSensitive: "" }, false)).toBe("notice.settingsSaved");
	});

	it("cannot have mail encrypted to a key of its own", async () => {
		const fields = { email: "me@home.test", key: await publicKey() };
		expect(await post("/encryption", fields, false)).toBe("asked");
		expect(await db.prepare("SELECT COUNT(*) AS n FROM pgp_keys").first("n")).toBe(0);
		expect(await post("/encryption", fields, true)).toBe("notice.pgpSaved");
	});

	it("cannot replace the Mailflare key", async () => {
		const stored = () => db.prepare("SELECT value FROM config WHERE key = 'mailflareApiKey'").first("value");
		expect(await post("/connection", { mailflareApiKey: "first" }, false)).toBe("notice.connectionSaved");
		expect(await post("/connection", { mailflareApiKey: "other" }, false)).toBe("notice.reauth");
		expect(await stored()).toBe("first");
		expect(await post("/connection", { mailflareApiKey: "other" }, true)).toBe("notice.connectionSaved");
		expect(await stored()).toBe("other");
	});
});

describe("mail that cannot be forwarded", () => {
	async function deliver(head: string[], body = "Hello") {
		const lines = ["From: x@s.test", "To: shop@a.test", "Date: Mon, 1 Jun 2026 00:00:00 +0000", ...head];
		const raw = [...lines, "", body, ""].join("\r\n");
		const headers = new Headers(lines.map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)] as [string, string]));
		let answer = "accepted";
		await Promise.resolve(worker.email!({ to: "shop@a.test", from: "x@s.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: (why: string) => void (answer = why) } as never, env)).catch(() => (answer = "try again"));
		return answer;
	}
	const copies = async (folder: string) => db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE folder = ?").bind(folder).first("n");

	it("is refused in the end, not taken and dropped, and kept once", async () => {
		await change({ mailboxEnabled: true, storeFailed: true });
		failing = true;
		const answers = [];
		for (let i = 0; i < 6; i += 1) answers.push(await deliver(["Message-ID: <1@x>"]));
		expect(answers).toEqual([...Array(5).fill("try again"), "The message could not be delivered"]);
		expect(await copies("Failed")).toBe(1);
	});

	it("with too many attachments is refused when no copy is kept", async () => {
		const parts = Array.from({ length: 33 }, (_, i) => `--b\r\nContent-Type: image/png\r\nContent-Disposition: attachment; filename="${i}.png"\r\n\r\nx`).join("\r\n");
		const send = (id: string) => deliver([`Message-ID: <${id}@x>`, 'Content-Type: multipart/mixed; boundary="b"'], `${parts}\r\n--b--`);
		await change({ mailboxEnabled: false });
		expect(await send("2")).toBe("Message too large");
		await change({ mailboxEnabled: true });
		expect(await send("3")).toBe("accepted");
		expect(await copies("Skipped")).toBe(1);
	});
});

describe("the mail gateway", () => {
	it("sends to all recipients or none, and lists folders without counting them", async () => {
		await change({ mailboxEnabled: true, smtpEnabled: true, imapEnabled: true });
		const made = await createMailPassword(db, { name: "Phone", allowImap: true, allowPop3: true, allowSmtp: true });
		const ask = (path: string, body?: unknown) =>
			app.fetch(
				new Request(`${ORIGIN}/mail-api/v1${path}`, {
					method: body ? "POST" : "GET",
					headers: { Authorization: `Basic ${btoa(`aliasflare:${made.password}`)}`, "Content-Type": "application/json" },
					body: body ? JSON.stringify(body) : undefined,
				}),
				env,
			);
		const raw = btoa("From: shop@a.test\r\nTo: ok@example.com\r\nSubject: Hi\r\n\r\nHello\r\n");
		const refused = await ask("/smtp/send", { mailFrom: "shop@a.test", rcptTo: ["ok@example.com", "bob@bücher.example"], raw });
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("bob@bücher.example");
		expect(sent).toHaveLength(0);
		expect((await ask("/smtp/send", { mailFrom: "shop@a.test", rcptTo: ["ok@example.com"], raw })).status).toBe(200);
		expect(sent).toHaveLength(1);
		const folders = async (query: string) => ((await (await ask(`/imap/folders${query}`)).json()) as { folders: Record<string, unknown>[] }).folders;
		expect((await folders("?counts=0"))[0]).not.toHaveProperty("exists");
		expect((await folders(""))[0]).toMatchObject({ name: "INBOX", exists: 0 });
	});
});

describe("the bridge", () => {
	/** A connection from this address, as far as the session can tell. */
	class FakeSocket extends net.Socket {}
	function connect(attach: (socket: Duplex) => void, address?: string) {
		let out = "";
		const handlers = {
			read() {},
			write(chunk: Buffer | string, _encoding: unknown, done: () => void) {
				out += chunk.toString();
				done();
			},
			final: (done: () => void) => done(),
		};
		const socket: Duplex = address ? Object.assign(new FakeSocket(), { _read: handlers.read, _write: handlers.write, _final: handlers.final }) : new Duplex(handlers as never);
		if (address) Object.defineProperty(socket, "remoteAddress", { value: address });
		attach(socket);
		return {
			socket,
			async say(...lines: string[]) {
				const from = out.length;
				socket.push(lines.map((line) => `${line}\r\n`).join(""));
				await quiet(() => out.length);
				return out.slice(from);
			},
		};
	}
	const gateway = (over: Record<string, unknown> = {}) =>
		({ status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } }), ...over }) as unknown as MailGatewayClient;

	it("counts failed logins by address, an IPv6 network as one, for a while", () => {
		vi.useFakeTimers();
		const limiter = new LoginLimiter();
		// Behind Docker or a proxy, one of these can be everyone.
		const shared = ["127.0.0.1", "::ffff:172.17.0.1", "192.168.1.5", "100.64.0.9", "::1", "fd00::1", "fe80::1%eth0"];
		for (let i = 0; i < MAX_ADDRESS_FAILURES; i += 1) {
			expect(limiter.blocked("2001:db8::1")).toBe(false);
			limiter.failed(`2001:db8::${(i + 1).toString(16)}`);
			for (const address of shared) limiter.failed(address);
			limiter.failed("::ffff:192.0.2.1");
		}
		expect(["2001:db8::1", "2001:db8:0:0:ffff::1", "192.0.2.1"].map((address) => limiter.blocked(address))).toEqual([true, true, true]);
		expect(["2001:db8:0:1::1", "192.0.2.2", undefined, ...shared].some((address) => limiter.blocked(address))).toBe(false);
		vi.advanceTimersByTime(10 * 60_000 + 1);
		expect(limiter.blocked("192.0.2.1")).toBe(false);
	});

	it("asks the Worker no more about an address that failed too often, whatever the protocol", async () => {
		let asked = 0;
		const wrong = gateway({ status: async () => ((asked += 1), Promise.reject(new GatewayError(401, "no"))) });
		const opts = { gateway: wrong, allowPlaintextAuth: true };
		for (let i = 0; i < MAX_ADDRESS_FAILURES / 5; i += 1) await connect((socket) => attachImapSession(socket, opts), "198.51.100.7").say(...Array.from({ length: 5 }, (_, n) => `a${n} LOGIN u p`));
		expect(asked).toBe(MAX_ADDRESS_FAILURES);
		expect(await connect((socket) => attachImapSession(socket, opts), "198.51.100.7").say("a LOGIN u p")).toContain("a NO [UNAVAILABLE]");
		expect(await connect((socket) => attachPop3Session(socket, opts), "198.51.100.7").say("USER u", "PASS p")).toContain("-ERR [SYS/TEMP]");
		expect(await connect((socket) => attachSmtpSession(socket, opts), "198.51.100.7").say(`AUTH PLAIN ${btoa("\0u\0p")}`)).toContain("454 4.7.0");
		expect(asked).toBe(MAX_ADDRESS_FAILURES);
		await connect((socket) => attachImapSession(socket, opts), "198.51.100.8").say("a LOGIN u p");
		expect(asked).toBe(MAX_ADDRESS_FAILURES + 1);
	});

	it("closes a connection that keeps logging in while the Worker takes no more requests", async () => {
		const busy = { gateway: gateway({ status: async () => Promise.reject(new GatewayError(429, "busy")) }), allowPlaintextAuth: true };
		const logins = Array.from({ length: 8 }, (_, n) => `a${n} LOGIN u p`);
		expect((await connect((socket) => attachImapSession(socket, busy)).say(...logins)).match(/UNAVAILABLE/g)).toHaveLength(5);
		expect((await connect((socket) => attachSmtpSession(socket, busy)).say(...logins.map(() => `AUTH PLAIN ${btoa("\0u\0p")}`))).match(/^451/gm)).toHaveLength(5);
	});

	it("does not take a Worker it cannot reach for a wrong password", async () => {
		const wrong = { gateway: gateway({ status: async () => Promise.reject(new TypeError("fetch failed")) }), allowPlaintextAuth: true };
		const login = `AUTH PLAIN ${btoa("\0u\0p")}`;
		for (let i = 0; i <= MAX_ADDRESS_FAILURES / 5; i += 1) {
			const said = await connect((socket) => attachSmtpSession(socket, wrong), "198.51.100.9").say(login, login, login, login, login);
			expect(said.match(/^\d{3}/gm)!.filter((code) => code !== "220")).toEqual(Array(5).fill("451"));
		}
		expect(await connect((socket) => attachSmtpSession(socket, { gateway: gateway(), allowPlaintextAuth: true }), "198.51.100.9").say(login)).toContain("235 ");
	});

	it("reads a long FETCH line in no time, and refuses one that is too long behind a literal", async () => {
		const start = performance.now();
		parseFetchItems("BODY[".repeat(50_000));
		expect(performance.now() - start).toBeLessThan(1000);
		expect(parseFetchItems("BODY.PEEK[HEADER.FIELDS (From To)]<0.10>").bodies).toMatchObject([{ part: "fields", fields: ["From", "To"], partial: { from: 0, length: 10 } }]);

		const client = connect((socket) => attachImapSession(socket, { gateway: gateway(), allowPlaintextAuth: true }));
		await client.say("a LOGIN u p");
		expect(await client.say("b NOOP {1}", `c FETCH 1 ${"BODY[".repeat(20_000)}`)).toContain("Line too long");
	});

	it("refuses a recipient it cannot send to when it is named", async () => {
		const client = connect((socket) => attachSmtpSession(socket, { gateway: gateway(), allowPlaintextAuth: true }));
		expect(await client.say("EHLO x")).not.toContain("SMTPUTF8");
		await client.say(`AUTH PLAIN ${btoa("\0u\0p")}`, "MAIL FROM:<shop@a.test>");
		expect(await client.say("RCPT TO:<bob@bücher.example>", "RCPT TO:<ok@example.com>")).toMatch(/^553 5\.6\.7 .*\r\n250 /);
	});
});
