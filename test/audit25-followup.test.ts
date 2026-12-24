import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import type { MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { stopChat } from "../src/ai/agent";
import { listMail, readMail } from "../src/ai/mail";
import { MARKDOWN_SCRIPT } from "../src/ai/markdown-script";
import { openAiBody } from "../src/ai/provider";
import { readOpenAiStream } from "../src/ai/stream";
import { createApiKey } from "../src/apikeys";
import { destinationIds, forgetAlias } from "../src/compat/aliases";
import { loadConfig, redirectsOutgoingMail, redirectsStoredKey, saveConfig } from "../src/config";
import { base64ToBytes } from "../src/crypto";
import { clashingDomain } from "../src/domains";
import { aliasesCsv, csvCell, exportAliases } from "../src/export";
import { replaceAddresses } from "../src/format";
import { importAliases, parseAliasCsv, selectByDomain } from "../src/importer";
import worker, { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { cleanupMailbox, emptyMailboxFolder, storeMailboxMessage } from "../src/mailbox";
import { normalizeOutboundOptions } from "../src/outbound";
import { createRecipient, deleteRecipient, setAliasRecipients } from "../src/recipients";
import { addressedTo, singleFromHeader } from "../src/reply";
import { DEFAULT_SETTINGS, loadSettings, normalizeSettings, saveSettingKeys, saveSettings } from "../src/settings";
import { sameSenderSite } from "../src/unsubscribe";
import { EmailMessage } from "./helpers/email";
import { testDb } from "./helpers/d1";
import { quiet } from "./helpers/quiet";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the second part of the twenty-fifth security review, with its optimizations. */

const ORIGIN = "https://alias.test";

function connectBridge(attach: (socket: Duplex) => void) {
	let out = "";
	let paused = false;
	const server = new Duplex({
		read() {},
		write(chunk: Buffer, _encoding, done) {
			out += chunk.toString("latin1");
			done();
		},
		final(done) {
			done();
		},
	});
	const origPause = server.pause.bind(server);
	const origResume = server.resume.bind(server);
	server.pause = () => {
		paused = true;
		return origPause();
	};
	server.resume = () => {
		paused = false;
		return origResume();
	};
	attach(server);
	return {
		server,
		output: () => out,
		isPaused: () => paused,
		async say(...lines: string[]) {
			const from = out.length;
			server.push(lines.map((line) => `${line}\r\n`).join(""));
			await quiet(() => out.length);
			return out.slice(from);
		},
	};
}

describe("1. Bridge memory bounds, STARTTLS/STLS state machine, and auth failure limits", () => {
	it("cuts off IMAP sessions that pipeline APPEND literals past MAX_IMAP_BUFFER_BYTES while an upload is in flight", async () => {
		let releaseAppend = () => {};
		const appendHeld = new Promise<void>((resolve) => (releaseAppend = resolve));
		let appendCalls = 0;
		const gateway = {
			status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: false, smtp: false } }),
			imapAppend: async () => {
				appendCalls += 1;
				await appendHeld;
				return { id: "mb_1", folder: "Sent", uid: 1 };
			},
		} as unknown as MailGatewayClient;

		const client = connectBridge((sock) => attachImapSession(sock, { gateway, allowPlaintextAuth: true }));
		await client.say("a1 LOGIN u p");
		const sixMb = "x".repeat(6 * 1024 * 1024);
		// Pipeline two 6 MiB LITERAL+ APPENDs while the first upload is held: 12 MiB > 10 MiB + 64 KiB cap.
		client.server.push(`a2 APPEND Sent {${sixMb.length}+}\r\n${sixMb}\r\na3 APPEND Sent {${sixMb.length}+}\r\n${sixMb}\r\n`);
		await quiet(() => client.output().length);
		expect(client.output()).toContain("* BYE Buffer limit exceeded");
		expect(appendCalls).toBeLessThanOrEqual(1);
		releaseAppend();
	});

	it("goes on reading from an SMTP client that has sent more than one message's worth", async () => {
		let sent = 0;
		const gateway = {
			status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: false, pop3: false, smtp: true } }),
			smtpSend: async () => ({ messageIds: [`m${(sent += 1)}`] }),
		} as unknown as MailGatewayClient;
		const smtp = connectBridge((sock) => attachSmtpSession(sock, { gateway, allowPlaintextAuth: true }));
		await smtp.say("EHLO client.test", `AUTH PLAIN ${Buffer.from("\0u\0p").toString("base64")}`);
		// Three messages of 4 MB: past the 10 MB that pause it while they wait.
		const line = "x".repeat(60_000);
		for (let i = 0; i < 3; i += 1) {
			await smtp.say("MAIL FROM:<shop@a.test>", "RCPT TO:<bob@store.test>", "DATA");
			expect(await smtp.say(...Array<string>(70).fill(line), ".")).toContain("250 2.0.0 Queued");
		}
		expect(sent).toBe(3);
		expect(smtp.isPaused()).toBe(false);
	});

	it("rejects STARTTLS/STLS after authentication across IMAP, SMTP, and POP3", async () => {
		const gateway = {
			status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } }),
			pop3Messages: async () => [],
		} as unknown as MailGatewayClient;
		const fakeTls = { cert: Buffer.from("cert"), key: Buffer.from("key") };

		const imap = connectBridge((sock) => attachImapSession(sock, { gateway, tls: fakeTls, allowPlaintextAuth: true }));
		await imap.say("a1 LOGIN u p");
		const imapCap = await imap.say("a2 CAPABILITY");
		expect(imapCap).not.toContain("STARTTLS");
		expect(await imap.say("a3 STARTTLS")).toContain("a3 BAD STARTTLS unavailable");

		const smtp = connectBridge((sock) => attachSmtpSession(sock, { gateway, tls: fakeTls, allowPlaintextAuth: true }));
		const b64 = Buffer.from("\0u\0p").toString("base64");
		await smtp.say("EHLO client.test", `AUTH PLAIN ${b64}`);
		const ehlo = await smtp.say("EHLO client.test");
		expect(ehlo).not.toContain("STARTTLS");
		expect(await smtp.say("STARTTLS")).toContain("454 TLS not available");

		const pop3 = connectBridge((sock) => attachPop3Session(sock, { gateway, tls: fakeTls, allowPlaintextAuth: true }));
		await pop3.say("USER u", "PASS p");
		const capa = await pop3.say("CAPA");
		expect(capa).not.toContain("STLS");
		expect(await pop3.say("STLS")).toContain("-ERR STLS unavailable");
	});

	it("disconnects IMAP/POP3/SMTP sessions after 5 malformed or disabled-protocol auth attempts", async () => {
		const disabledGateway = {
			status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: false, pop3: false, smtp: false } }),
		} as unknown as MailGatewayClient;

		const imap = connectBridge((sock) => attachImapSession(sock, { gateway: disabledGateway, allowPlaintextAuth: true }));
		for (let i = 1; i <= 5; i += 1) await imap.say(`a${i} LOGIN u`);
		expect(imap.output()).toContain("* BYE Too many failed logins");

		const pop3 = connectBridge((sock) => attachPop3Session(sock, { gateway: disabledGateway, allowPlaintextAuth: true }));
		for (let i = 1; i <= 5; i += 1) await pop3.say("USER u", "PASS p");
		expect(pop3.server.writableEnded).toBe(true);

		const smtp = connectBridge((sock) => attachSmtpSession(sock, { gateway: disabledGateway, allowPlaintextAuth: true }));
		const b64 = Buffer.from("\0u\0p").toString("base64");
		for (let i = 1; i <= 5; i += 1) await smtp.say(`AUTH PLAIN ${b64}`);
		expect(smtp.server.writableEnded).toBe(true);
	});
});

describe("2. Mail Gateway auth ordering, single-folder STATUS, and atomic mailbox deletions", () => {
	let db: D1Database;
	let env: Env;

	beforeEach(async () => {
		db = testDb();
		env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true });
	});

	it("returns 401 (never 403) to unauthenticated callers when protocols are globally disabled", async () => {
		const bogus = `Basic ${Buffer.from("nobody:afm_invalid_token_value").toString("base64")}`;
		for (const path of ["/mail-api/v1/imap/folders", "/mail-api/v1/pop3/messages", "/mail-api/v1/smtp/send"]) {
			const res = await app.fetch(new Request(`${ORIGIN}${path}`, { method: path.endsWith("/send") ? "POST" : "GET", headers: { Authorization: bogus } }), env);
			expect(res.status, path).toBe(401);
		}
		// Valid credential still receives 403 when the protocol is globally disabled.
		const { password } = await createMailPassword(db, { name: "app", username: "app", allowImap: true, allowPop3: false, allowSmtp: false });
		const valid = `Basic ${Buffer.from(`app:${password}`).toString("base64")}`;
		const res = await app.fetch(new Request(`${ORIGIN}/mail-api/v1/imap/folders`, { headers: { Authorization: valid } }), env);
		expect(res.status).toBe(403);
	});

	it("atomically preserves messages moved out of Trash during emptyMailboxFolder and cleanupMailbox", async () => {
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const msg = (await storeMailboxMessage(env, config, settings, {
			folder: "Trash",
			fromAddress: "a@b.test",
			toAddress: "shop@a.test",
			subject: "Restored mid-flight",
			raw: new TextEncoder().encode("From: a@b.test\r\nSubject: Restored mid-flight\r\n\r\nHello\r\n"),
		}))!;
		// Intercept the SELECT inside emptyMailboxFolder to move the message to INBOX before DELETE runs.
		const origPrepare = db.prepare.bind(db);
		let movedOnce = false;
		const racingDb = new Proxy(db, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) => {
						const stmt = origPrepare(sql);
						if (!movedOnce && sql.startsWith("SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE folder = ?")) {
							const origBind = stmt.bind.bind(stmt);
							stmt.bind = (...args: unknown[]) => {
								const bound = origBind(...args);
								const origAll = bound.all.bind(bound);
								bound.all = async <T = Record<string, unknown>>() => {
									const res = await origAll<T>();
									movedOnce = true;
									await origPrepare("UPDATE mailbox_messages SET folder = 'INBOX', updated_at = 9999999999 WHERE id = ?").bind(msg.id).run();
									return res;
								};
								return bound;
							};
						}
						return stmt;
					};
				}
				const val = Reflect.get(target, prop);
				return typeof val === "function" ? val.bind(target) : val;
			},
		});
		const deleted = await emptyMailboxFolder({ ...env, DB: racingDb } as Env, config, "Trash");
		expect(deleted).toBe(0);
		expect(await db.prepare("SELECT folder FROM mailbox_messages WHERE id = ?").bind(msg.id).first()).toEqual({ folder: "INBOX" });

		// Also verify cleanupMailbox keeps a Trash item restored between SELECT and DELETE.
		await db.prepare("UPDATE mailbox_messages SET folder = 'Trash', updated_at = 1 WHERE id = ?").bind(msg.id).run();
		let restoredInCleanup = false;
		const cleanupDb = new Proxy(db, {
			get(target, prop) {
				if (prop === "batch") {
					return async (stmts: D1PreparedStatement[]) => {
						const res = await target.batch(stmts);
						if (!restoredInCleanup) {
							restoredInCleanup = true;
							await origPrepare("UPDATE mailbox_messages SET folder = 'INBOX', updated_at = 9999999999 WHERE id = ?").bind(msg.id).run();
						}
						return res;
					};
				}
				const val = Reflect.get(target, prop);
				return typeof val === "function" ? val.bind(target) : val;
			},
		});
		const removed = await cleanupMailbox({ ...env, DB: cleanupDb } as Env, config, { ...settings, mailboxRetentionDays: 0 }, 100 * 86400);
		expect(removed).toBe(0);
		expect(await db.prepare("SELECT folder FROM mailbox_messages WHERE id = ?").bind(msg.id).first()).toEqual({ folder: "INBOX" });
		// What is too old for any folder goes wherever it was moved to, and with it what is stored of it.
		await db.prepare("UPDATE mailbox_messages SET folder = 'Trash', updated_at = 1, created_at = 1 WHERE id = ?").bind(msg.id).run();
		restoredInCleanup = false;
		expect(await cleanupMailbox({ ...env, DB: cleanupDb } as Env, config, { ...settings, mailboxRetentionDays: 10 }, 100 * 86400)).toBe(1);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM mailbox_blobs").first("n")).toBe(0);
	});

	it("atomically preserves messages whose \\Deleted flag was cleared before IMAP EXPUNGE deletes them", async () => {
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, imapEnabled: true });
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const msg = (await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			fromAddress: "a@b.test",
			toAddress: "shop@a.test",
			subject: "Un-deleted mid-expunge",
			flags: ["\\Deleted"],
			raw: new TextEncoder().encode("From: a@b.test\r\nSubject: Keep me\r\n\r\nBody\r\n"),
		}))!;
		const { password } = await createMailPassword(db, { name: "imap", username: "imap", allowImap: true, allowPop3: false, allowSmtp: false });
		const origPrepare = db.prepare.bind(db);
		let cleared = false;
		const racingDb = new Proxy(db, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) => {
						const stmt = origPrepare(sql);
						if (!cleared && sql.includes('flags LIKE \'%"\\\\Deleted"%\'') && sql.startsWith("SELECT id, uid")) {
							const origBind = stmt.bind.bind(stmt);
							stmt.bind = (...args: unknown[]) => {
								const bound = origBind(...args);
								const origAll = bound.all.bind(bound);
								bound.all = async <T = Record<string, unknown>>() => {
									const res = await origAll<T>();
									cleared = true;
									await origPrepare("UPDATE mailbox_messages SET flags = '[]' WHERE id = ?").bind(msg.id).run();
									return res;
								};
								return bound;
							};
						}
						return stmt;
					};
				}
				const val = Reflect.get(target, prop);
				return typeof val === "function" ? val.bind(target) : val;
			},
		});
		const res = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/imap/folders/INBOX/expunge`, {
				method: "POST",
				headers: { Authorization: `Basic ${Buffer.from(`imap:${password}`).toString("base64")}` },
			}),
			{ ...env, DB: racingDb } as Env,
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ expunged: [] });
		expect(await db.prepare("SELECT id FROM mailbox_messages WHERE id = ?").bind(msg.id).first()).toEqual({ id: msg.id });
	});
});

describe("3. Auth, config, and settings hardening", () => {
	it("does not let a contacts.destination on a deleted alias bypass passkey confirmation", async () => {
		const db = testDb();
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
		await db.batch([
			db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, deleted_at, created_at, updated_at) VALUES ('old@a.test', 1, 'u1', 'none', 0, 100, 1, 1)"),
			db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, deleted_at, created_at, updated_at) VALUES ('live@a.test', 2, 'u2', 'all', 1, NULL, 1, 1)"),
			db.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, destination, num_id, created_at) VALUES ('ct1', 'old@a.test', 'bob@x.test', 'rev1', 'stale@evil.test', 1, 1)"),
		]);
		const cookie = await signIn(db, TEST_SECRET, { verified: false });
		const res = await app.fetch(
			new Request(`${ORIGIN}/aliases/live%40a.test/destination`, {
				method: "POST",
				headers: { cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded", "X-Autosave": "1" },
				body: "destination=stale%40evil.test",
			}),
			env,
		);
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ reauth: true });
		expect((await db.prepare("SELECT destination FROM aliases WHERE address = 'live@a.test'").first<{ destination: string | null }>())?.destination).toBeNull();
	});

	it("requires reauth for smtpUsername, sesAccessKeyId, and mailbabyOrderId changes, and preserves explicit empty mailboxS3Prefix", async () => {
		const db = testDb();
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		await saveConfig(db, {
			outboundProvider: "smtp",
			outboundApiKey: "secret",
			outboundOptions: JSON.stringify(normalizeOutboundOptions({ smtpHost: "smtp.example.com", smtpPort: 587, smtpUsername: "me" })),
			mailboxS3Prefix: "",
		});
		const cfg = await loadConfig(env);
		expect(cfg.mailboxS3.prefix).toBe("");
		const changedUser = JSON.stringify(normalizeOutboundOptions({ smtpHost: "smtp.example.com", smtpPort: 587, smtpUsername: "attacker" }));
		expect(redirectsStoredKey(cfg, { outboundOptions: changedUser })).toBe(true);
		expect(redirectsOutgoingMail(cfg, { outboundOptions: changedUser })).toBe(true);
	});

	it("the Connection page asks before it sends such a change, also when no key is stored", async () => {
		const db = testDb();
		const page = await (await app.fetch(new Request(`${ORIGIN}/connection`, { headers: { cookie: await signIn(db) } }), { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env)).text();
		const asked = page.match(/action="\/connection"[^>]*data-reauth="([^"]*)"/)![1]!.split(" ");
		expect(asked).toEqual(expect.arrayContaining(["smtpUsername", "sesAccessKeyId", "mailbabyOrderId"]));
		for (const name of asked) expect(page, name).toContain(`name="${name}"`);
	});

	it("treats whitespace-only strings and non-numeric values in clampInt as invalid instead of 0, filters undefined in saveSettingKeys, and normalizes clashingDomain", async () => {
		const normalized = normalizeSettings({
			newAliasesPerDay: "   ",
			webhooksPerMinute: false,
			mailboxRetentionDays: [],
			aiChatRetentionDays: "\t\n",
		});
		expect(normalized.newAliasesPerDay).toBe(DEFAULT_SETTINGS.newAliasesPerDay);
		expect(normalized.webhooksPerMinute).toBe(DEFAULT_SETTINGS.webhooksPerMinute);
		expect(normalized.mailboxRetentionDays).toBe(DEFAULT_SETTINGS.mailboxRetentionDays);
		expect(normalized.aiChatRetentionDays).toBe(DEFAULT_SETTINGS.aiChatRetentionDays);

		const db = testDb();
		await expect(saveSettingKeys(db, { defaultDestination: "me@home.test", defaultFromName: undefined })).resolves.toBeUndefined();
		expect(clashingDomain(["A.TEST", "r.a.test"])).toBe("A.TEST");
		expect(base64ToBytes("SGVs bG8=")).toEqual(new TextEncoder().encode("Hello"));
		expect(base64ToBytes("SGVs=G8=")).toBeNull();
	});
});

describe("4. Mail pipeline hardening (PGP mustKeep, addressedTo, unsubscribe, calendar, regex)", () => {
	it("rebuilds attachment-less multipart/encrypted messages whose body is not valid OpenPGP armor", async () => {
		const db = testDb();
		const sent: unknown[] = [];
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET, EMAIL: { send: async (m: unknown) => (sent.push(m), { messageId: "<m@test>" }) } } as unknown as Env;
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
		const raw =
			'From: bob@store.test\r\nTo: shop@a.test\r\nSubject: Fake PGP\r\nMessage-ID: <fake@x>\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b1"\r\n\r\n<script>preamble</script>\r\n';
		const msg = { to: "shop@a.test", from: "bob@store.test", headers: new Headers({ Subject: "Fake PGP" }), raw: new Response(raw).body, rawSize: raw.length, setReject: () => undefined };
		await worker.email!(msg as never, env);
		expect(sent).toHaveLength(1);
		// Rebuilt rather than kept verbatim via EmailMessage.
		expect(sent[0]).not.toBeInstanceOf(EmailMessage);
	});

	it("rejects bare CR in singleFromHeader/addressedTo and fails closed when dkim=pass lacks a matching DKIM-Signature", () => {
		expect(singleFromHeader("From: a@b.test\rSubject: x")).toBeNull();
		expect(addressedTo("To: reply+r@r.a.test\rSubject: x", "reply+r@r.a.test", "gmail.com")).toBe(false);
		const mangledDkim = "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com; dmarc=pass\r\nDKIM-Signature: v=1; z=foo;bar; h=from:subject\r\nTo: reply+r@r.a.test";
		expect(addressedTo(mangledDkim, "reply+r@r.a.test", "gmail.com")).toBe(false);
	});

	it("blocks cross-user mailto unsubscribe on added multi-tenant mailbox/alias providers", () => {
		for (const domain of ["duck.com", "tuta.com", "fastmail.fm", "simplelogin.io", "addy.io", "mozmail.com"]) {
			expect(sameSenderSite(`victim@${domain}`, `attacker@${domain}`), domain).toBe(false);
		}
		expect(replaceAddresses(`a@x.test${".".repeat(5000)}`, [{ from: "a@x.test", to: "b@y.test" }])).toBe(`b@y.test${".".repeat(5000)}`);
	});
});

describe("5. AI assistant hardening (readMail cap, listMail sanitization, SSE streaming, provider raw, markdown)", () => {
	it("bounds raw MIME parsing in readMail and sanitizes addresses in listMail", async () => {
		const db = testDb();
		const r2 = new Map<string, Uint8Array>();
		const env = {
			DB: db,
			SIGNING_SECRET: TEST_SECRET,
			MAILBOX_BUCKET: {
				put: async (key: string, value: Uint8Array) => void r2.set(key, value),
				get: async (key: string) => {
					const bytes = r2.get(key);
					return bytes ? { arrayBuffer: async () => bytes.slice().buffer, body: new Response(bytes).body } : null;
				},
				delete: async (keys: string | string[]) => {
					for (const k of Array.isArray(keys) ? keys : [keys]) r2.delete(k);
				},
			},
		} as unknown as Env;
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, mailboxMaxMessageKb: 10240 });
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const bigBody = `From: a@b.test\r\nSubject: Big\r\nContent-Type: text/plain\r\n\r\nHello world\r\n${"A".repeat(4.5 * 1024 * 1024)}`;
		const stored = (await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			fromAddress: "ev\u202eil@b.test",
			toAddress: "shop\u200b@a.test",
			aliasAddress: "shop\u202e@a.test",
			subject: "Big",
			raw: new TextEncoder().encode(bigBody),
		}))!;
		const listed = await listMail(db, {});
		expect("data" in listed).toBe(true);
		const first = ((listed as { data: { messages: Record<string, unknown>[] } }).data.messages[0])!;
		expect(first.from).toBe("evil@b.test");
		expect(first.to).toBe("shop@a.test");
		expect(first.alias).toBe("shop@a.test");

		const read = await readMail(env, config, stored.id);
		expect(read?.cut).toBe(true);
		expect(read?.text).toContain("Hello world");
	});

	it("parses fragmented SSE streams linearly, ignores non-finite usage, strips old reasoning_content, and blocks %2f/%5c in markdown links", async () => {
		const encoder = new TextEncoder();
		const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }], usage: { completion_tokens: Number.POSITIVE_INFINITY } })}\n\ndata: [DONE]\n\n`;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < payload.length; i += 3) controller.enqueue(encoder.encode(payload.slice(i, i + 3)));
				controller.close();
			},
		});
		const tokensSeen: number[] = [];
		const parsed = await readOpenAiStream(stream, new AbortController().signal, (part) => tokensSeen.push(part.tokens));
		expect(parsed).toBeTruthy();
		expect(tokensSeen.every((n) => Number.isFinite(n))).toBe(true);

		const body = openAiBody(
			{ provider: "openai", baseUrl: "", apiKey: "k", model: "m", gateway: "" },
			"sys",
			[],
			[
				{ role: "user", text: "turn 1", at: 1700000000 },
				{ role: "assistant", text: "ans 1", calls: [], from: "fp", raw: { reasoning_content: "old thought" } },
				{ role: "user", text: "turn 2", at: 1700000060 },
				{ role: "assistant", text: "", calls: [{ id: "c1", name: "t", args: {} }], from: "fp", raw: { reasoning_content: "live thought" } },
			],
			"fp",
		) as { messages: Record<string, unknown>[] };
		expect(body.messages[2]).not.toHaveProperty("reasoning_content");
		expect(body.messages[4]).toMatchObject({ reasoning_content: "live thought" });

		const checkPage = new Function("target", `${MARKDOWN_SCRIPT.slice(0, MARKDOWN_SCRIPT.indexOf("const LIST"))} return safePage(target);`) as (t: string) => boolean;
		expect(checkPage("/aliases/shop@a.test")).toBe(true);
		expect(checkPage("/aliases/..%2fsettings")).toBe(false);
		expect(checkPage("/aliases/a%5cb")).toBe(false);
	});
});

describe("5b. A turn of the assistant", () => {
	const setup = async (answer: (db: D1Database, call: number) => Promise<object>) => {
		const db = testDb();
		const asked: { role: string; tool_calls?: { id: string }[]; tool_call_id?: string }[][] = [];
		const run = async (_model: string, body: { messages: (typeof asked)[number] }) => {
			asked.push(body.messages);
			return { choices: [{ message: await answer(db, asked.length) }] };
		};
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET, AI: { run } } as unknown as Env;
		await saveSettings(db, { ...DEFAULT_SETTINGS, aiAssistant: true, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
		const cookie = await signIn(db);
		const turn = async (body: object) => {
			const response = await app.fetch(new Request(`${ORIGIN}/assistant/turn`, { method: "POST", headers: { cookie, Origin: ORIGIN, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env);
			return (await response.text()).trim().split("\n").map((event) => JSON.parse(event) as { type: string; id?: string; text?: string });
		};
		return { db, asked, turn };
	};

	it("that is stopped while the model asks for a lookup does not run it, and the conversation goes on", async () => {
		const { asked, turn } = await setup(async (db, call) => {
			if (call > 1) return { content: "Sure." };
			await stopChat(db, (await db.prepare("SELECT id FROM ai_chats").first<string>("id"))!);
			return { content: null, tool_calls: ["a", "b"].map((id) => ({ id, type: "function", function: { name: "list_aliases", arguments: "{}" } })) };
		});
		const events = await turn({ message: "shops?" });
		expect(events.map((event) => event.type)).toContain("stopped");
		expect(events.map((event) => event.type)).not.toContain("step");
		expect((await turn({ chat: events[0]!.id, message: "go on" })).find((event) => event.type === "text")?.text).toBe("Sure.");
		// Providers refuse a call without an answer right behind it, now and in every later turn.
		const messages = asked[1]!;
		const calling = messages.findIndex((message) => message.tool_calls);
		expect(messages.slice(calling + 1, calling + 3)).toMatchObject([{ role: "tool", tool_call_id: "a" }, { role: "tool", tool_call_id: "b" }]);
	});

	it("keeps an answer whose reasoning is too large for D1 without it, also when few characters take many bytes", async () => {
		const { db, turn } = await setup(async () => ({ content: "Done.", reasoning_content: "想".repeat(640_000) }));
		expect((await turn({ message: "think" })).find((event) => event.type === "text")?.text).toBe("Done.");
		const stored = (await db.prepare("SELECT content FROM ai_messages ORDER BY seq DESC LIMIT 1").first<string>("content"))!;
		expect(JSON.parse(stored)).toMatchObject({ role: "assistant", text: "Done." });
		expect(stored).not.toContain("想");
	});
});

describe("6. Multi-recipient API, recipient cleanup, CSV round-trip, and migration 0028 indexes", () => {
	it("handles numeric recipient_ids, rejects empty/non-scalar mailbox_ids, promotes destination on deleteRecipient, and cleans alias_recipients on forgetAlias", async () => {
		const db = testDb();
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test", addyApi: true, simpleloginApi: true });
		const settings = await loadSettings(db);
		const r1 = await createRecipient(db, settings, "one@home.test");
		const r2 = await createRecipient(db, settings, "two@home.test");
		const { key } = await createApiKey(db, "k", "apps");
		const call = async (method: string, path: string, body?: unknown) =>
			app.fetch(
				new Request(`${ORIGIN}/api${path}`, {
					method,
					headers: { Authorization: `Bearer ${key}`, Authentication: key, "Content-Type": "application/json" },
					body: body === undefined ? undefined : JSON.stringify(body),
				}),
				env,
			);

		// Numeric numId + duplicate [uid, numId] accepted and deduplicated in addy.io POST /api/v1/aliases.
		const created = await call("POST", "/v1/aliases", { domain: "a.test", format: "custom", local_part: "multi", recipient_ids: [r1.numId, r1.id, r2.numId] });
		expect(created.status).toBe(201);
		const alias = (await db.prepare("SELECT address, num_id FROM aliases WHERE address = 'multi@a.test'").first<{ address: string; num_id: number }>())!;

		// SimpleLogin PUT rejects empty mailbox_ids and non-scalar elements.
		expect((await call("PUT", `/aliases/${alias.num_id}`, { mailbox_ids: [] })).status).toBe(400);
		expect((await call("PUT", `/aliases/${alias.num_id}`, { mailbox_ids: [null] })).status).toBe(400);

		// Deleting r1 promotes r2 into aliases.destination instead of leaving NULL.
		await deleteRecipient(db, settings, r1.id);
		expect((await db.prepare("SELECT destination FROM aliases WHERE address = 'multi@a.test'").first<{ destination: string | null }>())?.destination).toBe("two@home.test");

		// forgetAlias explicitly removes alias_recipients rows.
		await setAliasRecipients(db, ["multi@a.test"], ["two@home.test", "me@home.test"], "me@home.test");
		await forgetAlias(db, "multi@a.test");
		expect((await db.prepare("SELECT COUNT(*) AS n FROM alias_recipients WHERE alias_address = 'multi@a.test'").first<{ n: number }>())?.n).toBe(0);
	});

	it("preserves known multi-recipient addresses on import, parses display-named CSV recipients, and round-trips leading apostrophe formulas", async () => {
		const db = testDb();
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
		const settings = await loadSettings(db);
		await createRecipient(db, settings, "work@office.test");

		const csv = 'email,description,recipients\nnews@a.test,"\'=1+1","Me <me@home.test>, Work <work@office.test>"\n';
		expect(csvCell("'=1+1")).toBe("''=1+1");
		const exportedSample = aliasesCsv(
			[{ address: "x@a.test", note: "'=1+1", name: null, forward_mode: "all", pinned: 0, destination: null, created_at: 1, last_used_at: null, deleted_at: null }],
			new Map(),
		);
		expect(parseAliasCsv(exportedSample)[0]?.note).toBe("'=1+1");

		const parsed = parseAliasCsv(csv);
		expect(parsed[0]?.destinations).toEqual(["me@home.test", "work@office.test"]);
		await importAliases(db, settings, "csv", selectByDomain(parsed, ["a.test"]), parsed.length, { keepDestinations: false });
		const exported = await exportAliases(db);
		expect(exported).toContain('"me@home.test,work@office.test"');
		expect((await destinationIds("work@office.test")).numId).toBe((await destinationIds("work@office.test")).numId);
	});

	it("uses the migration 0028 indexes for contacts.destination, auth_challenges cleanup, and active domain alias counts", () => {
		const sqlite = new DatabaseSync(":memory:");
		const dir = join(__dirname, "..", "migrations");
		for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) sqlite.exec(readFileSync(join(dir, file), "utf8"));
		const planOf = (sql: string) => (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join(" | ");
		expect(planOf("SELECT destination FROM contacts WHERE destination = 'a@b.test'")).toContain("contacts_destination_idx");
		expect(planOf("SELECT id FROM auth_challenges WHERE expires_at < 100")).toContain("auth_challenges_expires_idx");
		expect(planOf("SELECT COUNT(*) FROM aliases WHERE deleted_at IS NULL AND substr(address, instr(address, '@') + 1) = 'a.test'")).toContain("aliases_domain_active_idx");
	});
});
