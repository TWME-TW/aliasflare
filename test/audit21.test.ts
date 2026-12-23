import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayError, MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { attachPop3Session, dotStuffed, topSlice } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { createApiKey } from "../src/apikeys";
import { loadConfig } from "../src/config";
import { namedSenders } from "../src/forward";
import { importAliases, selectByDomain } from "../src/importer";
import worker, { app } from "../src/index";
import { createLabel } from "../src/labels";
import { createMailPassword } from "../src/mail-passwords";
import { storeMailboxMessage } from "../src/mailbox";
import { encryptedPayload } from "../src/mime";
import { htmlToPlainText } from "../src/pgp";
import { createRule, listRules, type RuleInput } from "../src/rules";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { cleanLink } from "../src/trackers";
import { bannerHtml } from "../src/transform";
import { translator } from "../src/i18n";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the twenty-first security review. */
let db: D1Database;
let env: Env;
let sent: unknown[];
let forwarded: string[];
const ORIGIN = "https://alias.test";
const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });

beforeEach(async () => {
	db = testDb();
	sent = [];
	forwarded = [];
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: { send: async (message: unknown) => (sent.push(message), { messageId: `<s${sent.length}@test>` }) },
	} as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

async function deliver(from: string) {
	const lines = [`From: ${from}`, "To: shop@a.test", "Subject: Hi", `Message-ID: <${crypto.randomUUID()}@x>`];
	const raw = [...lines, "", "Hello", ""].join("\r\n");
	const headers = new Headers(lines.map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)] as [string, string]));
	await worker.email!({ to: "shop@a.test", from: "bounce@relay.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async (to: string) => void forwarded.push(to), setReject: () => undefined } as never, env);
	return db.prepare("SELECT status, error FROM forwards ORDER BY rowid DESC LIMIT 1").first<{ status: string; error: string | null }>();
}

describe("a blocked address in a From entry that is not one address as a whole", () => {
	const written = [
		"bad@spam.test x",
		"ok@ok.test, bad@spam.test x",
		"<bad@spam.test> x",
		"ok@ok.test <bad@spam.test>",
		"bad@spam.test (open",
		"=?utf-8?q?bad=40spam.test?=",
	];

	for (const forwardMethod of ["rewrite", "direct"] as const) {
		it.each(written)(`is still blocked (${forwardMethod}): %s`, async (from) => {
			if (forwardMethod === "direct") await saveSettings(db, { ...(await loadSettings(db)), forwardMethod });
			await db.prepare("INSERT INTO blocklist (id, kind, value, created_at) VALUES ('bl_1', 'address', 'bad@spam.test', 1)").run();
			expect(await deliver(from)).toEqual({ status: "skipped", error: "blocklist: bad@spam.test" });
			expect([sent, forwarded]).toEqual([[], []]);
		});
	}

	it("a name that holds an address does not count next to a real one", () => {
		expect(namedSenders(['"bad@spam.test" <ok@ok.test>'])).toEqual(["ok@ok.test"]);
	});
});

/** Sends a dashboard form; "asked" when the answer is to confirm the passkey first. */
async function post(path: string, fields: Record<string, string>, verified: boolean): Promise<string> {
	const response = await app.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: "POST",
			headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(fields).toString(),
		}),
		env,
	);
	if (response.status === 403) {
		expect(await response.text()).toContain(`<form method="post" action="${path}" data-reauth>`);
		return "asked";
	}
	return new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "done";
}

describe("a session without a recent passkey cannot turn encryption off", () => {
	afterEach(() => vi.unstubAllGlobals());
	const rule = (name: string, encryption: string | null, active = true): RuleInput => ({
		name,
		operator: "AND",
		conditions: [{ type: "alias", match: "contains", values: ["shop"] }],
		actions: [encryption === null ? { type: "removeAttachments", value: "true" } : { type: "encryption", value: encryption }],
		forwards: true,
		replies: false,
		sends: false,
		active,
	});
	const form = (name: string, encryption: string, active = "1") => ({ name, operator: "AND", cond_type_0: "alias", cond_match_0: "contains", cond_values_0: "shop", act_type_0: "encryption", act_value_0: encryption, forwards: "1", active });
	const names = async () => (await listRules(db)).map((item) => `${item.name}:${item.active ? "on" : "off"}`);

	it("with a new rule", async () => {
		expect(await post("/rules", form("plain", "false"), false)).toBe("asked");
		expect(await names()).toEqual([]);
		expect(await post("/rules", form("secret", "true"), false)).toBe("notice.ruleSaved");
		expect(await post("/rules", form("plain", "false"), true)).toBe("notice.ruleSaved");
		expect(await names()).toEqual(["secret:on", "plain:on"]);
	});

	it("by changing, turning off or deleting the rule that encrypts", async () => {
		const { id } = await createRule(db, rule("secret", "true"));
		expect(await post(`/rules/${id}`, form("secret", "false"), false)).toBe("asked");
		expect(await post(`/rules/${id}`, { ...form("secret", "true"), cond_values_0: "other" }, false)).toBe("asked");
		expect(await post(`/rules/${id}/active`, { active: "0" }, false)).toBe("asked");
		expect(await post(`/rules/${id}/delete`, {}, false)).toBe("asked");
		expect(await names()).toEqual(["secret:on"]);
		// Another name changes nothing.
		expect(await post(`/rules/${id}`, form("renamed", "true"), false)).toBe("notice.ruleSaved");
		expect(await post(`/rules/${id}/delete`, {}, true)).toBe("notice.ruleDeleted");
	});

	it("by putting a rule that does not after it", async () => {
		const plain = await createRule(db, rule("plain", "false"));
		await createRule(db, rule("secret", "true"));
		const other = await createRule(db, rule("other", null));
		expect(await post(`/rules/${plain.id}/move`, { step: "1" }, false)).toBe("asked");
		expect(await post(`/rules/${other.id}/move`, { step: "-1" }, false)).toBe("done");
		expect(await names()).toEqual(["plain:on", "other:on", "secret:on"]);
	});

	it("and other rules are saved, turned off and deleted as before", async () => {
		const { id } = await createRule(db, rule("other", null));
		expect(await post(`/rules/${id}/active`, { active: "0" }, false)).toBe("notice.ruleSaved");
		expect(await post(`/rules/${id}/active`, { active: "1" }, false)).toBe("notice.ruleSaved");
		expect(await post(`/rules/${id}/delete`, {}, false)).toBe("notice.ruleDeleted");
	});

	it("with a rule that comes with an import from addy.io", async () => {
		const given = (value: unknown, active: boolean) => ({ name: "plain", operator: "AND", conditions: [{ type: "alias", match: "contains", values: ["shop"] }], actions: [{ type: "encryption", value }], forwards: true, active });
		let rules: unknown[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			const { pathname } = new URL(url);
			if (pathname === "/api/v1/aliases") return Response.json({ data: [{ id: 1, email: "news@a.test", active: true }], meta: { last_page: 1 } });
			return pathname === "/api/v1/rules" ? Response.json({ data: rules }) : new Response("not found", { status: 404 });
		});
		const load = async (verified: boolean) => {
			const headers = { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" };
			return (await app.fetch(new Request(`${ORIGIN}/import/addy`, { method: "POST", headers, body: "apiKey=k&domains=a.test" }), env)).status;
		};
		for (const value of [false, "0"]) {
			rules = [given(value, true)];
			expect(await load(false)).toBe(400);
			expect(await names()).toEqual([]);
		}
		// One that is turned off, or turns encryption on, lets nothing out.
		rules = [given(false, false), { ...given(true, true), name: "secret" }];
		expect(await load(false)).toBe(200);
		expect(await names()).toEqual(["plain:off", "secret:on"]);
		rules = [{ ...given(false, true), name: "plain 2" }];
		expect(await load(true)).toBe(200);
		expect(await names()).toEqual(["plain:off", "secret:on", "plain 2:on"]);
	});

	it("nor delete a key, turn it off, or put another in its place", async () => {
		const { generateKey } = await import("openpgp");
		const make = async () => (await generateKey({ userIDs: [{ email: "me@home.test" }], format: "armored" })).publicKey;
		const [mine, theirs] = [await make(), await make()];
		expect(await post("/encryption", { email: "me@home.test", key: mine }, true)).toBe("notice.pgpSaved");
		expect(await post("/encryption", { email: "me@home.test", key: mine }, false)).toBe("notice.pgpSaved");
		const before = await db.prepare("SELECT fingerprint FROM pgp_keys").first("fingerprint");
		expect(await post("/encryption", { email: "me@home.test", key: theirs }, false)).toBe("asked");
		expect(await post("/encryption/me%40home.test/encrypt", { on: "1" }, false)).toBe("notice.pgpOn");
		expect(await post("/encryption/me%40home.test/encrypt", { on: "0" }, false)).toBe("asked");
		expect(await post("/encryption/me%40home.test/delete", {}, false)).toBe("asked");
		expect(await post("/encryption/me%40home.test/subject", { on: "1" }, false)).toBe("notice.pgpSubject");
		expect(await post("/encryption/me%40home.test/subject", { on: "0" }, false)).toBe("asked");
		expect(await db.prepare("SELECT fingerprint, encrypt FROM pgp_keys").first()).toEqual({ fingerprint: before, encrypt: 1 });
		expect(await post("/encryption", { email: "me@home.test", key: theirs }, true)).toBe("notice.pgpSaved");
		expect(await post("/encryption/me%40home.test/encrypt", { on: "0" }, true)).toBe("notice.pgpOff");
	});
});

describe("links in HTML mail", () => {
	it.each([
		["https://x.test/c?utm_source=n&amp;id=5&amp;token=abc", "https://x.test/c?id=5&amp;token=abc"],
		["https://x.test/c?id=5&amp;utm_source=n", "https://x.test/c?id=5"],
		["https://x.test/c?id=5&#38;fbclid=1&#x26;b=2#part", "https://x.test/c?id=5&#x26;b=2#part"],
		["https://x.test/c?a=&quot;&amp;gclid=1&b=&amp;lt;#x", "https://x.test/c?a=&quot;&b=&amp;lt;#x"],
		["https://x.test/c?utm_source=n", "https://x.test/c"],
	])("lose their tracking parameters and nothing else: %s", (href, cleaned) => {
		expect(cleanLink(href, true)).toEqual({ href: cleaned, changed: true });
	});

	it("stay as they are when there is nothing to remove", () => {
		for (const href of ["https://x.test/c?id=5&amp;b=2#utm_source=1", "https://x.test/#?utm_source=1", "mailto:a@b.test?utm_source=1", "https://x.test/?"]) expect(cleanLink(href, true)).toEqual({ href, changed: false });
	});

	it("as text are read as they are", () => {
		expect(cleanLink("https://x.test/c?utm_source=n&id=5&fbclid=1#a").href).toBe("https://x.test/c?id=5#a");
	});
});

describe("text made from HTML", () => {
	it("is complete after letters that are longer in lower case", () => {
		expect(htmlToPlainText(`${"\u0130".repeat(40)}<STYLE>x</STYLE><p>Your code is 1234</p><p>bye</p>`)).toContain("Your code is 1234\nbye");
	});

	it("takes no longer than its length for tags and headers full of spaces", () => {
		const spaces = " ".repeat(200_000);
		const start = performance.now();
		htmlToPlainText(`<${spaces}>`);
		encryptedPayload({ from: "a@a.test", to: { name: "", email: "b@b.test" }, subject: "s", headers: {} } as never, true, { headers: `Content-Type: multipart/signed;${spaces}boundary=x`, body: new Uint8Array() } as never);
		expect(performance.now() - start).toBeLessThan(1000);
	});

	it("the warning about a forged sender cannot be hidden by the message's own styles", () => {
		const html = bannerHtml({ alias: "a@a.test", sender: "b@b.test", blockUrl: "", disableUrl: "", spoofWarning: true }, 0, translator("en"));
		expect(html.split("<div")[2]).toMatch(/^ style="display:block!important;visibility:visible!important;opacity:1!important/);
	});
});

describe("the built-in mailbox", () => {
	const raw = (kb: number) => new TextEncoder().encode(`From: bob@store.test\r\nSubject: Big\r\n\r\n${"x".repeat(kb * 1024)}`);
	const settle = async () => change({ mailboxEnabled: true, imapEnabled: true, pop3Enabled: true, mailboxMaxMessageKb: 1400, mailboxQuotaPolicy: "evict_oldest" });
	const keep = async (folder: "INBOX" | "Trash", kb: number) => (await storeMailboxMessage(env, await loadConfig(env), { ...(await loadSettings(db)), mailboxQuotaMb: 1 }, { folder, raw: raw(kb) }))!;
	async function mail(path: string, init: RequestInit = {}) {
		const { password } = await createMailPassword(db, { name: "Mail", username: "owner", allowPop3: true });
		return app.fetch(new Request(`${ORIGIN}/mail-api/v1${path}`, { ...init, headers: { Authorization: `Basic ${btoa(`owner:${password}`)}`, "Content-Type": "application/json" } }), env);
	}
	beforeEach(settle);

	it("makes room with more than 50 small messages", async () => {
		const insert = db.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, size_bytes, created_at, updated_at) SELECT 'm' || value, 'INBOX', value, 'd1', 10240, value, 1 FROM json_each(?)");
		await insert.bind(JSON.stringify(Array.from({ length: 100 }, (_, i) => i + 1))).run();
		await db.prepare("INSERT INTO mailbox_uid_state (folder, uidvalidity, uidnext) VALUES ('INBOX', 1, 101)").run();
		expect(await keep("INBOX", 700)).toMatchObject({ storage_kind: "d1", uid: 101 });
	});

	it("gives a message its UID when it is there, not before it is stored", async () => {
		let stored = () => {};
		let uploading = () => {};
		const waiting = new Promise<void>((resolve) => (uploading = resolve));
		env = { ...env, MAILBOX_BUCKET: { put: () => (uploading(), new Promise<void>((resolve) => (stored = resolve))) } } as unknown as Env;
		await change({ mailboxStorageBackend: "r2" });
		const slow = keep("INBOX", 1);
		await waiting;
		const quick = await storeMailboxMessage(env, await loadConfig(env), await loadSettings(db), { folder: "INBOX", subject: "quick" });
		stored();
		expect((await slow).uid).toBeGreaterThan(quick!.uid);
	});

	it("shows POP3 the newest 2,000 messages, oldest first", async () => {
		await db
			.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, size_bytes, created_at, updated_at) SELECT 'm' || value, 'INBOX', value, 'd1', 1, value, 1 FROM json_each(?)")
			.bind(JSON.stringify(Array.from({ length: 2001 }, (_, i) => i + 1)))
			.run();
		const { messages } = (await (await mail("/pop3/messages")).json()) as { messages: { id: string }[] };
		expect([messages.length, messages[0]!.id, messages.at(-1)!.id]).toEqual([2000, "m2", "m2001"]);
	});

	it("copies the headers of a message of which nothing else is kept", async () => {
		const bare = await keep("INBOX", 1200);
		expect(bare.storage_kind).toBe("headers_only");
		const copied = await mail(`/imap/messages/${bare.id}/copy`, { method: "POST", body: JSON.stringify({ folder: "Trash" }) });
		expect(copied.status).toBe(200);
		expect(await db.prepare("SELECT raw_headers, size_bytes FROM mailbox_messages WHERE folder = 'Trash'").first()).toEqual({ raw_headers: "From: bob@store.test\r\nSubject: Big", size_bytes: bare.size_bytes });
	});
});

describe("apps and import", () => {
	it("a label with other capitals than A to Z is put on the imported alias", async () => {
		await createLabel(db, { name: "Éditeurs", colour: undefined });
		const list = [{ email: "new@a.test", enabled: true, note: null, labels: ["Éditeurs"], destination: null, contacts: [], forwarded: 0, blocked: 0, replied: 0, sent: 0, details: {} }] as never;
		await importAliases(db, await loadSettings(db), "csv", selectByDomain(list, ["a.test"]), 1);
		expect((await db.prepare("SELECT l.name FROM alias_labels a JOIN labels l ON l.id = a.label_id WHERE a.alias_address = 'new@a.test'").all()).results).toEqual([{ name: "Éditeurs" }]);
	});

	async function key() {
		const { key } = await createApiKey(db, "App");
		return (path: string, method: string, body?: unknown) =>
			app.fetch(new Request(`${ORIGIN}/api${path}`, { method, headers: { Authentication: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), env);
	}

	it("the default mailbox picked in a SimpleLogin app comes before the domain's own default", async () => {
		await change({ simpleloginApi: true } as never);
		const call = await key();
		const { mailboxes } = (await (await call("/v2/mailboxes", "GET")).json()) as { mailboxes: { id: number; email: string }[] };
		const id = mailboxes.find((item) => item.email === "me@home.test")!.id;
		const destination = () => db.prepare("SELECT destination FROM aliases WHERE address = 'shop@a.test'").first("destination");
		expect((await call("/aliases/1", "PUT", { mailbox_id: id })).status).toBe(200);
		expect(await destination()).toBeNull();
		await db.prepare("INSERT INTO domains (domain, default_recipient, created_at, updated_at) VALUES ('a.test', 'work@home.test', 1, 1)").run();
		expect((await call("/aliases/1", "PUT", { mailbox_id: id })).status).toBe(200);
		expect(await destination()).toBe("me@home.test");
	});

	it("a failed delivery asked for twice at once is sent once, and can be tried again when it fails", async () => {
		await change({ mailboxEnabled: true, storeFailed: true, addyApi: true } as never);
		const works = env.EMAIL;
		const broken = { send: async () => Promise.reject(new Error("down")) } as never;
		env.EMAIL = broken;
		await deliver("bob@store.test").catch(() => undefined);
		const id = await db.prepare("SELECT id FROM forwards").first<string>("id");
		const call = await key();
		const resend = async () => (await call(`/v1/failed-deliveries/${id}/resend`, "POST")).status;
		expect(await resend()).toBe(422);
		env.EMAIL = works;
		expect((await Promise.all([resend(), resend()])).sort()).toEqual([200, 422]);
		expect(sent).toHaveLength(1);
	});
});

describe("the bridge", () => {
	afterEach(() => vi.useRealTimers());
	const socket = () => {
		let out = "";
		const stream = new Duplex({ read() {}, write: (chunk, _encoding, done) => ((out += chunk), done()) });
		return { stream, output: () => out };
	};
	const status = { ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } };

	it.each([
		["IMAP", attachImapSession, "a NOOP", ["a LOGIN u p"]],
		["POP3", attachPop3Session, "NOOP", ["USER u", "PASS p"]],
		["SMTP", attachSmtpSession, "NOOP", [`AUTH PLAIN ${btoa("\0u\0p")}`]],
	] as const)("ends a connection that keeps busy and does not log in, and only that (%s)", async (_name, attach, noop, login) => {
		vi.useFakeTimers();
		const gateway = { status: async () => status, pop3Messages: async () => [] } as unknown as MailGatewayClient;
		const [stranger, owner] = [socket(), socket()];
		for (const { stream } of [stranger, owner]) (attach as typeof attachImapSession)(stream, { gateway, allowPlaintextAuth: true });
		for (const line of login) owner.stream.push(`${line}\r\n`);
		for (let i = 0; i < 5; i += 1) {
			for (const { stream } of [stranger, owner]) if (!stream.destroyed) stream.push(`${noop}\r\n`);
			await vi.advanceTimersByTimeAsync(30_000);
		}
		expect([stranger.stream.destroyed, owner.stream.destroyed]).toEqual([true, false]);
		owner.stream.destroy();
	});

	it("answers AUTHENTICATE PLAIN also when the Worker is not there", async () => {
		const { stream, output } = socket();
		attachImapSession(stream, { gateway: { status: async () => Promise.reject(new GatewayError(503, "Try later")) } as unknown as MailGatewayClient, allowPlaintextAuth: true });
		stream.push(`a AUTHENTICATE PLAIN\r\n${btoa("\0u\0p")}\r\n`);
		await vi.waitFor(() => expect(output()).toContain("a NO Try later\r\n"));
		stream.destroy();
	});

	it("waits for a message to be sent longer than for anything else", async () => {
		const timeouts: number[] = [];
		const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (timeouts.push(ms), new AbortController().signal));
		const client = new MailGatewayClient(ORIGIN, async () => Response.json({ ok: true, messageIds: [] }));
		const creds = { username: "u", password: "p" };
		await client.status(creds);
		await client.smtpSend(creds, "a@a.test", ["b@b.test"], Buffer.from("x"));
		spy.mockRestore();
		expect(timeouts).toEqual([25_000, 300_000]);
	});

	it.each([
		["", "\r\n.\r\n"],
		["a", "a\r\n.\r\n"],
		["a\nb\r\n", "a\r\nb\r\n.\r\n"],
		[".a\r\n..\n.\r\n", "..a\r\n...\r\n..\r\n.\r\n"],
		["a\r.\r\nb", "a\r..\r\nb\r\n.\r\n"],
		["a.b\r", "a.b\r\r\n.\r\n"],
	])("stuffs dots and ends lines for POP3: %j", (raw, stuffed) => {
		expect(Buffer.concat([...dotStuffed(Buffer.from(raw, "latin1"))]).toString("latin1")).toBe(stuffed);
	});

	it("TOP gives the headers and as many lines as asked for", () => {
		const raw = "A: 1\r\nB: 2\r\n\r\none\r\ntwo\r\nthree";
		const top = (lines: number, of = raw) => topSlice(Buffer.from(of), lines).toString();
		expect([top(0), top(2), top(9)]).toEqual(["A: 1\r\nB: 2\r\n\r\n", "A: 1\r\nB: 2\r\n\r\none\r\ntwo\r\n", raw]);
		expect(top(1, "A: 1\n\none\ntwo\n")).toBe("A: 1\n\none\n");
	});
});
