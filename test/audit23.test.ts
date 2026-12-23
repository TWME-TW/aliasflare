import { Duplex } from "node:stream";
import { generateKey } from "openpgp";
import { beforeEach, describe, expect, it } from "vitest";
import { type MailGatewayClient } from "../bridge/src/gateway";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { createApiKey } from "../src/apikeys";
import { destinationIds, latestContacts } from "../src/compat/aliases";
import worker, { app } from "../src/index";
import { listRecipients } from "../src/recipients";
import { addressedTo } from "../src/reply";
import { cleanRule, createRule, evaluateRules, listRules, type Rule, type RuleInput } from "../src/rules";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { saveWkdKey, readWkdKey } from "../src/wkd";
import { testDb } from "./helpers/d1";
import { quiet } from "./helpers/quiet";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the twenty-third security audit and optimizations. */
const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
let sent: { from: unknown; to: unknown; subject?: string; attachments?: unknown[] }[];
let failing: boolean;
const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });

beforeEach(async () => {
	db = testDb();
	sent = [];
	failing = false;
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		WORKERS_PLAN: "paid",
		EMAIL: {
			send: async (message: (typeof sent)[number]) => {
				if (failing) throw new Error("upstream down");
				sent.push(message);
				return { messageId: `<s${sent.length}@test>` };
			},
		},
	} as unknown as Env;
	await change({ aliasDomains: ["a.test"], defaultDestination: "me@home.test", addyApi: true, simpleloginApi: true });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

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

describe("Bcc-only DKIM replay protection in addressedTo", () => {
	const INLINE = "shop+bob=store.test@a.test";
	const DMARC = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=home.test; dkim=pass header.d=home.test";
	const SPF = "; spf=pass (mx.cloudflare.net: allowed) smtp.mailfrom=me@mail.home.test";
	const DKIM = "DKIM-Signature: v=1; a=rsa-sha256; d=home.test; s=k1; h=from:to:subject; bh=x; b=y";

	it("rejects replayed DKIM-signed Bcc-only messages without aligned SPF", () => {
		const noTo = [DMARC, DKIM, "From: me@home.test", "Subject: Announcement"].join("\r\n");
		const emptyTo = [DMARC, DKIM, "From: me@home.test", "To: undisclosed-recipients:;", "Subject: Announcement"].join("\r\n");
		const wrongSpf = [
			`${DMARC}; spf=pass smtp.mailfrom=attacker@evil.test`,
			DKIM,
			"From: me@home.test",
			"To: undisclosed-recipients:;",
			"Subject: Announcement",
		].join("\r\n");

		expect(addressedTo(noTo, INLINE, "home.test")).toBe(false);
		expect(addressedTo(emptyTo, INLINE, "home.test")).toBe(false);
		expect(addressedTo(wrongSpf, INLINE, "home.test")).toBe(false);

		// Legitimate Bcc-only messages straight from the owner's server pass aligned SPF and still succeed.
		expect(addressedTo(`${DMARC}${SPF}\r\n${DKIM}\r\nFrom: me@home.test\r\nSubject: Hi`, INLINE, "home.test")).toBe(true);
		expect(addressedTo(`${DMARC}${SPF}\r\n${DKIM}\r\nFrom: me@home.test\r\nTo: undisclosed-recipients:;\r\nSubject: Hi`, INLINE, "home.test")).toBe(true);
	});

	it("blocks a replayed DKIM-signed Bcc-only email from sending via inline send", async () => {
		const raw = [DMARC, DKIM, "From: me@home.test", "To: undisclosed-recipients:;", "Subject: Team update", "Message-ID: <bcc1@home.test>", "", "Secret update", ""].join("\r\n");
		const headers = new Headers({
			"Authentication-Results": DMARC.slice("Authentication-Results: ".length),
			From: "me@home.test",
			To: "undisclosed-recipients:;",
			Subject: "Team update",
			"Message-ID": "<bcc1@home.test>",
		});
		await worker.email!(
			{ to: INLINE, from: "attacker@evil.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: () => undefined } as never,
			env,
		);
		expect(sent.map((m) => m.to)).not.toContain("bob@store.test");
	});
});

describe("protective rules on envelope senders and spoofed display names", () => {
	const makeRule = (input: RuleInput): Rule => {
		const cleaned = cleanRule(input);
		return {
			...cleaned,
			forwards: cleaned.forwards ? 1 : 0,
			replies: cleaned.replies ? 1 : 0,
			sends: cleaned.sends ? 1 : 0,
			active: cleaned.active ? 1 : 0,
			id: "r1",
			position: 0,
			applied: 0,
			last_applied: null,
			created_at: 1,
			updated_at: 1,
		};
	};

	it("applies quarantine and removeAttachments when envelope sender matches even if From is not spoofed", () => {
		const quarantineRule = makeRule(
			rule({
				conditions: [{ type: "sender", match: "ends with", values: ["@evil.test"] }],
				actions: [{ type: "quarantine", value: "true" }],
			}),
		);
		const stripRule = makeRule(
			rule({
				conditions: [{ type: "sender", match: "is exactly", values: ["bounce@evil.test"] }],
				actions: [{ type: "removeAttachments", value: "true" }],
			}),
		);
		const msg = {
			sender: "news@legit-dmarc.test",
			senders: ["news@legit-dmarc.test", "bounce@evil.test"],
			envelopeSender: "bounce@evil.test",
			spoofed: false,
			subject: "Hi",
			alias: "shop@a.test",
		};
		expect(evaluateRules([quarantineRule], "forwards", msg).quarantineInMailbox).toBe(true);
		expect(evaluateRules([stripRule], "forwards", msg).removeAttachments).toBe(true);
	});

	it("does not allow a forged displayFrom to exempt a spoofed message from a negative displayFrom protective rule", () => {
		const blockUntrusted = makeRule(
			rule({
				conditions: [{ type: "displayFrom", match: "does not contain", values: ["My Boss"] }],
				actions: [{ type: "block", value: "true" }],
			}),
		);
		const spoofed = { sender: "boss@corp.test", displayFrom: "My Boss", spoofed: true, subject: "Wire", alias: "shop@a.test" };
		const authentic = { sender: "boss@corp.test", displayFrom: "My Boss", spoofed: false, subject: "Wire", alias: "shop@a.test" };
		expect(evaluateRules([blockUntrusted], "forwards", spoofed).block).toBe("Rule");
		expect(evaluateRules([blockUntrusted], "forwards", authentic).block).toBeUndefined();
	});
});

describe("WKD keys and local-only rules remain protected", () => {
	let key: string;
	let wkdArmor: string;

	beforeEach(async () => {
		await change({ appSensitive: false });
		({ key } = await createApiKey(db, "app", "apps"));
		wkdArmor = (await generateKey({ type: "curve25519", userIDs: [{ email: "shop@a.test" }], format: "armored" })).publicKey;
	});

	async function call(path: string, method = "GET", body?: unknown) {
		const response = await app.fetch(
			new Request(`${ORIGIN}/api${path}`, {
				method,
				headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			env,
		);
		return { status: response.status };
	}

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

	it("blocks Compat API forget endpoints from deleting published WKD keys when appSensitive is off", async () => {
		await saveWkdKey(db, "shop@a.test", await readWkdKey(wkdArmor, "shop@a.test"));
		await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('plain@a.test', 2, 'u2', 'all', 1, 1, 1)").run();

		expect((await call("/v1/aliases/u1/forget", "DELETE")).status).toBe(403);
		expect((await call("/v1/aliases/forget/bulk", "POST", { ids: ["u2", "u1"] })).status).toBe(403);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM wkd_keys WHERE alias_address = 'shop@a.test'").first("n")).toBe(1);
		// An alias without a WKD key can still be forgotten.
		expect((await call("/v1/aliases/u2/forget", "DELETE")).status).toBe(204);
		// With appSensitive on, forgetting the WKD alias succeeds.
		await change({ appSensitive: true });
		expect((await call("/v1/aliases/u1/forget", "DELETE")).status).toBe(204);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM wkd_keys").first("n")).toBe(0);
	});

	it("protects active store and quarantine rules against app keys when appSensitive is off and unverified dashboard sessions", async () => {
		for (const actionType of ["store", "quarantine"] as const) {
			const kept = await createRule(db, rule({ name: `Keep-${actionType}`, actions: [{ type: actionType, value: "true" }] }));
			// Compat API with appSensitive = false
			expect((await call(`/v1/active-rules/${kept.id}`, "DELETE")).status).toBe(403);
			expect((await call(`/v1/rules/${kept.id}`, "DELETE")).status).toBe(403);
			expect((await call(`/v1/rules/${kept.id}`, "PATCH", rule({ name: `Keep-${actionType}`, actions: [{ type: "subject", value: "Hi" }] }))).status).toBe(403);
			// Renaming alone changes nothing and is allowed.
			expect((await call(`/v1/rules/${kept.id}`, "PATCH", rule({ name: `Renamed-${actionType}`, actions: [{ type: actionType, value: "true" }] }))).status).toBe(200);

			// Dashboard without recent passkey confirmation
			expect(await post(`/rules/${kept.id}/active`, { active: "0" }, false)).toBe("asked");
			expect(await post(`/rules/${kept.id}/delete`, {}, false)).toBe("asked");
			expect(
				await post(
					`/rules/${kept.id}`,
					{ name: `Keep-${actionType}`, operator: "AND", cond_type_0: "alias", cond_match_0: "contains", cond_values_0: "shop", act_type_0: "subject", act_value_0: "Hi", forwards: "1", active: "1" },
					false,
				),
			).toBe("asked");
			expect((await listRules(db)).some((r) => r.id === kept.id && r.active)).toBe(true);

			// With passkey confirmation, deleting succeeds.
			expect(await post(`/rules/${kept.id}/delete`, {}, true)).toBe("notice.ruleDeleted");
		}
	});
});

describe("bridge SMTP AUTH hardening and POP3 streaming dot-stuffing", () => {
	function connect(attach: (socket: Duplex) => void) {
		const chunks: Buffer[] = [];
		let outLen = 0;
		const socket = new Duplex({
			read() {},
			write(chunk: Buffer | string, _encoding, done) {
				const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
				chunks.push(buf);
				outLen += buf.length;
				done();
			},
			final(done) {
				done();
			},
		});
		attach(socket);
		return {
			socket,
			async sayRaw(...rawChunks: Buffer[]) {
				const from = outLen;
				for (const c of rawChunks) socket.push(c);
				await quiet(() => outLen);
				return Buffer.concat(chunks).subarray(from);
			},
			async say(...lines: string[]) {
				const buf = await this.sayRaw(Buffer.from(lines.map((l) => `${l}\r\n`).join(""), "utf8"));
				return buf.toString("utf8");
			},
		};
	}

	const gateway = (over: Record<string, unknown> = {}) =>
		({ status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } }), ...over }) as unknown as MailGatewayClient;

	it("resets SMTP authStage on oversized line, supports '*' cancel, and rejects empty AUTH PLAIN locally", async () => {
		let asked = 0;
		const gw = gateway({ status: async () => ((asked += 1), { ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } }) });
		const smtp = connect((sock) => attachSmtpSession(sock, { gateway: gw, allowPlaintextAuth: true }));

		// Oversized line during AUTH PLAIN resets authStage so NOOP works afterwards.
		expect(await smtp.say("AUTH PLAIN")).toContain("334 ");
		expect(await smtp.say("A".repeat(5000))).toContain("500 5.5.6 Line too long");
		expect(await smtp.say("NOOP")).toContain("250 2.0.0 OK");

		// RFC 4954 cancellation during AUTH LOGIN.
		expect(await smtp.say("AUTH LOGIN")).toContain("334 ");
		expect(await smtp.say("*")).toContain("501 5.7.0 Authentication canceled");
		expect(await smtp.say("NOOP")).toContain("250 2.0.0 OK");

		// Malformed AUTH PLAIN with empty fields fails locally without calling gateway.
		expect(await smtp.say(`AUTH PLAIN ${btoa("missing-nulls")}`)).toContain("535 5.7.8");
		expect(asked).toBe(0);
	});

	it("streams POP3 RETR across 64 KiB chunk boundaries and handles split UTF-8 commands", async () => {
		// Construct a > 130 KiB payload with leading dots and bare LFs right across 64 KiB chunk boundaries.
		const partA = Buffer.concat([Buffer.from("From: a@b.test\r\n\r\n"), Buffer.alloc(65536 - 19, 0x61), Buffer.from("\n.dot-at-boundary\r\n"), Buffer.alloc(65536, 0x62), Buffer.from("\r.after-cr")]);
		const gw = gateway({
			pop3Messages: async () => [{ id: "m1", uidl: "u1", size: partA.length }],
			pop3Raw: async () => partA,
		});
		const pop = connect((sock) => attachPop3Session(sock, { gateway: gw, allowPlaintextAuth: true }));
		// Split multi-byte UTF-8 username across two TCP chunks.
		const userCmd = Buffer.from("USER café\r\n", "utf8");
		const splitAt = userCmd.indexOf(0xc3) + 1;
		expect((await pop.sayRaw(userCmd.subarray(0, splitAt), userCmd.subarray(splitAt))).toString("utf8")).toContain("+OK User accepted");
		expect(await pop.say("PASS secret")).toContain("+OK Logged in, 1 messages");
		const retr = await pop.sayRaw(Buffer.from("RETR 1\r\n", "utf8"));
		const firstLineEnd = retr.indexOf("\r\n");
		expect(retr.subarray(0, firstLineEnd).toString("utf8")).toBe(`+OK ${partA.length} octets`);
		const expected = partA.toString("latin1").replace(/\n\.dot/, "\r\n..dot").replace(/\r\.after/, "\r..after");
		expect(retr.subarray(firstLineEnd + 2).toString("latin1") === `${expected}\r\n.\r\n`).toBe(true);
	});
});

describe("memory and D1 optimizations", () => {
	it("preserves raw_headers and size_bytes when an oversized message frees its raw buffer early", async () => {
		await change({ mailboxEnabled: true, storeFailed: true, mailboxMaxMessageKb: 64 });
		failing = true;
		const bigBody = "X".repeat(70 * 1024);
		const raw = `From: sender@ext.test\r\nTo: shop@a.test\r\nSubject: Big Mail\r\nMessage-ID: <big1@ext.test>\r\n\r\n${bigBody}\r\n`;
		const headers = new Headers({ From: "sender@ext.test", To: "shop@a.test", Subject: "Big Mail", "Message-ID": "<big1@ext.test>" });
		await Promise.resolve(
			worker.email!({ to: "shop@a.test", from: "sender@ext.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: () => undefined } as never, env),
		).catch(() => undefined);
		const row = await db.prepare("SELECT storage_kind, size_bytes, raw_headers FROM mailbox_messages WHERE folder = 'Failed'").first<{ storage_kind: string; size_bytes: number; raw_headers: string | null }>();
		expect(row?.storage_kind).toBe("headers_only");
		expect(row?.size_bytes).toBe(raw.length);
		expect(row?.raw_headers).toContain("Subject: Big Mail");
	});

	it("a message that cannot be read is tried again, not kept as an empty one", async () => {
		// Receive-only mode, for the built-in mailbox and an address with encryption on: whether the message is
		// encrypted already is looked up first, and that is when reading it fails.
		await change({ mailboxEnabled: true, forwardMethod: "direct" });
		for (const [i, email] of ["mailbox@local.aliasflare", "ext@home.test"].entries()) await db.prepare("INSERT INTO alias_recipients (alias_address, recipient_email, position) VALUES ('shop@a.test', ?, ?)").bind(email, i).run();
		await db.prepare("INSERT INTO recipients (id, email, active, should_encrypt, created_at, updated_at) VALUES ('r', 'ext@home.test', 1, 1, 1, 1)").run();
		const type = 'multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"';
		const deliver = async (broken: boolean) => {
			const head = ["From: a@ext.test", "To: shop@a.test", "Subject: Hi", "Message-ID: <broken@ext.test>", `Content-Type: ${type}`].join("\r\n");
			const parts = [`${head}\r\n\r\n`, "--b--\r\n"];
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						// The connection breaks after the headers were read.
						if (broken && parts.length === 1) return controller.error(new Error("connection lost"));
						const part = parts.shift();
						if (part === undefined) controller.close();
						else controller.enqueue(new TextEncoder().encode(part));
					},
				},
				{ highWaterMark: 0 },
			);
			const headers = new Headers({ From: "a@ext.test", Subject: "Hi", "Message-ID": "<broken@ext.test>", "Content-Type": type });
			let answer = "accepted";
			await Promise.resolve(worker.email!({ to: "shop@a.test", from: "a@ext.test", headers, raw: body, rawSize: 300, forward: async () => undefined, setReject: () => void (answer = "refused") } as never, env)).catch(() => (answer = "try again"));
			return answer;
		};
		const kept = async () => (await db.prepare("SELECT storage_kind, size_bytes FROM mailbox_messages WHERE folder = 'INBOX'").all()).results;
		expect(await deliver(true)).toBe("try again");
		expect(await kept()).toEqual([]);
		expect(await deliver(false)).toBe("accepted");
		expect(await kept()).toEqual([{ storage_kind: "d1", size_bytes: expect.any(Number) }]);
	});

	it("a failed reply that is too large to keep still shows its beginning", async () => {
		await change({ mailboxEnabled: true, storeFailed: true, mailboxMaxMessageKb: 64 });
		failing = true;
		const auth = "mx.cloudflare.net; dmarc=pass header.from=home.test; spf=pass smtp.mailfrom=me@home.test";
		const raw = [`Authentication-Results: ${auth}`, "From: me@home.test", "To: shop+bob=store.test@a.test", "Subject: Big reply", "Message-ID: <r1@home.test>", "Content-Type: text/plain", "", `Hello Bob, ${"x ".repeat(40 * 1024)}`, ""].join("\r\n");
		const headers = new Headers({ "Authentication-Results": auth, From: "me@home.test", Subject: "Big reply", "Message-ID": "<r1@home.test>" });
		await worker.email!({ to: "shop+bob=store.test@a.test", from: "me@home.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: () => undefined } as never, env);
		expect(await db.prepare("SELECT storage_kind, size_bytes, snippet, raw_headers FROM mailbox_messages WHERE folder = 'Failed'").first()).toMatchObject({ storage_kind: "headers_only", size_bytes: raw.length, snippet: expect.stringMatching(/^Hello Bob, x x/), raw_headers: expect.stringContaining("Subject: Big reply") });
	});

	it("an app can point an alias only at an address it is shown", async () => {
		const { key } = await createApiKey(db, "app", "apps");
		// Only an alias that is deleted still names it.
		await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, deleted_at, created_at, updated_at) VALUES ('gone@a.test', 2, 'u2', 'all', 1, 5, 1, 1)").run();
		await db.prepare("INSERT INTO alias_recipients (alias_address, recipient_email, position) VALUES ('gone@a.test', 'former@home.test', 0)").run();
		const call = (path: string, body?: unknown) =>
			app.fetch(new Request(`${ORIGIN}/api${path}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), env);
		const shown = ((await (await call("/v1/recipients")).json()) as { data: { email: string }[] }).data.map((item) => item.email);
		expect(shown).toEqual(["me@home.test"]);
		const { uid } = await destinationIds("former@home.test");
		expect((await call("/v1/alias-recipients", { alias_id: "u1", recipient_ids: [uid] })).status).toBe(400);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM alias_recipients WHERE alias_address = 'shop@a.test'").first("n")).toBe(0);
	});

	it("fetches latestContacts in one window query and discovers recipients without count scans", async () => {
		await db.prepare("INSERT INTO aliases (address, num_id, uid, destination, forward_mode, forward_enabled, created_at, updated_at) VALUES ('work@a.test', 2, 'u2', 'work@home.test', 'all', 1, 1, 1)").run();
		await db
			.prepare(
				`INSERT INTO contacts (id, alias_address, email, reverse_local, last_forward_at, last_reply_at, created_at) VALUES
				 ('c1', 'shop@a.test', 'old@s.test', 'r1', 100, NULL, 1),
				 ('c2', 'shop@a.test', 'new@s.test', 'r2', 200, 300, 2),
				 ('c3', 'work@a.test', 'boss@w.test', 'r3', 500, NULL, 3)`,
			)
			.run();
		const latest = await latestContacts(db, ["shop@a.test", "work@a.test", "none@a.test"]);
		expect(latest.get("shop@a.test")?.email).toBe("new@s.test");
		expect(latest.get("work@a.test")?.email).toBe("boss@w.test");
		expect(latest.has("none@a.test")).toBe(false);

		const recs = await listRecipients(db, await loadSettings(db), { includeCounts: false });
		expect(recs.map((r) => r.email)).toEqual(["me@home.test", "work@home.test"]);
		expect(recs.every((r) => r.aliasCount === 0)).toBe(true);
	});
});
