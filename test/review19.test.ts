import { Duplex, PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayError, MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession, matchSequenceSet } from "../bridge/src/imap";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { ruleNeedsPasskey, type RuleProposal } from "../src/ai/rules";
import { needsPasskey, propose } from "../src/ai/tools";
import { base64ToBytes, bytesToBase64 } from "../src/crypto";
import { SETTING_SPECS } from "../src/ai/settings-spec";
import { createApiKey } from "../src/apikeys";
import { ConfigError, loadConfig, ownHosts, redirectsStoredKey, saveConfig } from "../src/config";
import { ensureAlias, ensureContact } from "../src/db";
import { translator } from "../src/i18n";
import { parseAliasCsv, parseCsv } from "../src/importer";
import { app } from "../src/index";
import { compileLinearRegex } from "../src/linear-regex";
import { createMailPassword } from "../src/mail-passwords";
import { storeMailboxMessage } from "../src/mailbox";
import { pgpKind } from "../src/mime";
import { issueSetupCode } from "../src/passkeys";
import { createRecipient, deleteRecipient } from "../src/recipients";
import { dmarcPassedByCloudflare, singleFromHeader, singleSender } from "../src/reply";
import { createRule, evaluateRules, listRules, type RuleInput } from "../src/rules";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../src/settings";
import { DEFAULT_S3_OPTIONS, signS3Request, testS3Connection, validS3Target } from "../src/storage";
import { transformForward } from "../src/transform";
import { sameSenderSite, siteOf } from "../src/unsubscribe";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";
import { quiet } from "./helpers/quiet";

const ORIGIN = "https://alias.test";

let db: D1Database;
let env: Env;

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
	await saveConfig(db, { siteOrigin: ORIGIN });
	await saveSettings(db, {
		...DEFAULT_SETTINGS,
		aliasDomains: ["a.test"],
		defaultDestination: "owner@dest.test",
	});
});

function createPair(): { server: Duplex; send: (text: string) => void; output: () => string } {
	const c2s = new PassThrough();
	const s2c = new PassThrough();
	const server = new Duplex({
		read() {},
		write(chunk, enc, cb) {
			s2c.write(chunk, enc, cb);
		},
	});
	c2s.on("data", (d) => server.push(d));
	let out = "";
	s2c.on("data", (d) => (out += d.toString("utf8")));
	return { server, send: (text: string) => c2s.write(text), output: () => out };
}

describe("AI assistant passkey step-up coverage", () => {
	const baseRule = (actions: RuleInput["actions"]): RuleInput => ({
		name: "Keep local",
		operator: "AND",
		conditions: [{ type: "sender", match: "is exactly", values: ["bank@example.com"] }],
		actions,
		forwards: true,
		replies: false,
		sends: false,
		active: true,
	});

	it("requires passkey when deleting, disabling, or weakening active store/quarantine rules", () => {
		for (const actionType of ["store", "quarantine"] as const) {
			const before = baseRule([{ type: actionType, value: "" }]);
			const del: RuleProposal = { tool: "delete_rule", id: "r1", before };
			const disable: RuleProposal = { tool: "change_rule", id: "r1", before, after: { ...before, active: false } };
			const weaken: RuleProposal = {
				tool: "change_rule",
				id: "r1",
				before,
				after: { ...before, conditions: [{ type: "sender", match: "is exactly", values: ["other@example.com"] }] },
			};
			const rename: RuleProposal = { tool: "change_rule", id: "r1", before, after: { ...before, name: "Renamed" } };
			expect(ruleNeedsPasskey(del)).toBe(true);
			expect(ruleNeedsPasskey(disable)).toBe(true);
			expect(ruleNeedsPasskey(weaken)).toBe(true);
			expect(ruleNeedsPasskey(rename)).toBe(false);
		}
	});

	it("requires passkey when deleting, disabling, or stripping active forwardTo rules", () => {
		const before = baseRule([{ type: "forwardTo", value: "vault@dest.test" }]);
		expect(ruleNeedsPasskey({ tool: "delete_rule", id: "r1", before })).toBe(true);
		expect(ruleNeedsPasskey({ tool: "change_rule", id: "r1", before, after: { ...before, active: false } })).toBe(true);
		expect(ruleNeedsPasskey({ tool: "change_rule", id: "r1", before, after: { ...before, actions: [{ type: "addLabel", value: "x" }] } })).toBe(true);
		expect(ruleNeedsPasskey({ tool: "change_rule", id: "r1", before, after: { ...before, name: "Renamed" } })).toBe(false);
	});

	it("marks mailboxEnabled, bannerLocation, createAliasesFromMail, and aliasesFromMailOff as sensitive", () => {
		for (const key of ["mailboxEnabled", "bannerLocation", "createAliasesFromMail", "aliasesFromMailOff"] as const) {
			expect(SETTING_SPECS[key].sensitive).toBe(true);
		}
	});
});

describe("rules engine quarantine short-circuiting", () => {
	it("stops evaluating downstream webhook rules once a quarantine rule matches", async () => {
		await createRule(db, {
			name: "Quarantine spam",
			operator: "AND",
			conditions: [{ type: "sender", match: "contains", values: ["phish"] }],
			actions: [{ type: "quarantine", value: "" }],
			forwards: true,
			replies: false,
			sends: false,
			active: true,
		});
		await createRule(db, {
			name: "Notify webhook",
			operator: "AND",
			conditions: [{ type: "sender", match: "contains", values: ["phish"] }],
			actions: [{ type: "webhook", value: "https://hooks.example.org/alert" }],
			forwards: true,
			replies: false,
			sends: false,
			active: true,
		});
		const rules = await listRules(db);
		const outcome = evaluateRules(rules, "forwards", {
			sender: "phish@bad.example",
			displayFrom: "Phish <phish@bad.example>",
			alias: "shop@a.test",
			aliasDescription: "",
			subject: "hi",
			extension: "",
		});
		expect(outcome.quarantineInMailbox).toBe(true);
		expect(outcome.webhooks ?? []).toEqual([]);
		expect(outcome.applied).toHaveLength(1);
	});
});

describe("S3 SSRF validation, checkEnv, and region reauth", () => {
	it("blocks virtual-hosted S3 bucket colliding with own hosts or mailflareUrl", async () => {
		const blocked = ownHosts({
			...(await loadConfig(env)),
			publicUrl: "https://alias.example.com",
			siteOrigin: "https://alias.example.com",
			mailflareUrl: "https://mailflare.example.net",
		});
		const baseS3 = {
			...DEFAULT_S3_OPTIONS,
			endpoint: "https://example.net",
			bucket: "mailflare",
			accessKeyId: "AKIA",
			secretAccessKey: "secret",
			pathStyle: false,
		};
		expect(validS3Target(baseS3, blocked)).toBe(false);
		await expect(signS3Request({ method: "GET", s3: baseS3, key: "k", blockedHosts: blocked })).rejects.toThrow();
		const probe = await testS3Connection(baseS3, blocked);
		expect(probe.ok).toBe(false);
		// Invalid DNS bucket label is also rejected when pathStyle is false.
		expect(validS3Target({ ...baseS3, endpoint: "https://s3.example.org", bucket: "bad_bucket" }, blocked)).toBe(false);
		expect(validS3Target({ ...baseS3, endpoint: "https://s3.example.org", bucket: "good-bucket" }, blocked)).toBe(true);
	});

	it("rejects unsafe MAILBOX_S3_ENDPOINT when loading env config", async () => {
		const badEnv = { DB: db, SIGNING_SECRET: TEST_SECRET, MAILBOX_S3_ENDPOINT: "http://169.254.169.254" } as unknown as Env;
		await expect(loadConfig(badEnv)).rejects.toThrow(ConfigError);
	});

	it("reports S3 region changes in redirectsStoredKey when keeping a stored secret", async () => {
		const baseCfg = await loadConfig(env);
		const cfg = {
			...baseCfg,
			mailboxS3: {
				...DEFAULT_S3_OPTIONS,
				endpoint: "https://s3.example.net",
				bucket: "bucket",
				region: "us-east-1",
				accessKeyId: "AKIA",
				secretAccessKey: "stored",
			},
		};
		expect(redirectsStoredKey(cfg, { mailboxS3Region: "eu-west-1" })).toBe(true);
		expect(redirectsStoredKey(cfg, { mailboxS3Region: "eu-west-1", mailboxS3SecretAccessKey: "new-secret" })).toBe(false);
		expect(redirectsStoredKey(cfg, { mailboxS3Region: "us-east-1" })).toBe(false);
	});
});

describe("global middleware OPTIONS, Cloudflare token reauth, and mailbox HTML/attachments/compose", () => {
	it("handles OPTIONS /api/* preflight without touching D1", async () => {
		let prepares = 0;
		const countedDb = new Proxy(db, {
			get(target, name) {
				if (name === "prepare") {
					return (sql: string) => {
						prepares += 1;
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, name) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as D1Database;
		const res = await app.fetch(new Request(`${ORIGIN}/api/v1/aliases`, { method: "OPTIONS" }), { ...env, DB: countedDb });
		expect(res.status).toBe(204);
		expect(prepares).toBe(0);
	});

	it("requires recent passkey verification to use env CLOUDFLARE_API_TOKEN on /connection/cloudflare and /onboarding/domains", async () => {
		const cfEnv = { ...env, CLOUDFLARE_API_TOKEN: "env-cf-token" } as unknown as Env;
		const cookieUnverified = await signIn(db, TEST_SECRET, { verified: false });

		const cfRes = await app.fetch(
			new Request(`${ORIGIN}/connection/cloudflare`, {
				method: "POST",
				headers: { cookie: cookieUnverified, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ aliasDomains: "a.test" }).toString(),
			}),
			cfEnv,
		);
		expect(new URL(cfRes.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice")).toBe("notice.reauth");

		const onbRes = await app.fetch(
			new Request(`${ORIGIN}/onboarding/domains`, {
				method: "POST",
				headers: { cookie: cookieUnverified, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ aliasDomains: "newdom.test", intent: "cloudflare" }).toString(),
			}),
			cfEnv,
		);
		expect(new URL(onbRes.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice")).toBe("notice.reauth");
		// Rejected reauth must not partially overwrite saved domains.
		expect((await loadSettings(db)).aliasDomains).toEqual(["a.test"]);
	});

	it("strips <link> prefetch tags in /mailbox/:id/html and handles emoji filenames crossing the 120-char slice", async () => {
		const settings = { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "owner@dest.test", mailboxEnabled: true };
		await saveSettings(db, settings);
		const emojiName = `${"a".repeat(119)}\u{1F600}.txt`;
		const raw = new TextEncoder().encode(
			[
				"From: alice@remote.test",
				"To: shop@a.test",
				"Subject: Hello",
				'Content-Type: multipart/mixed; boundary="b1"',
				"",
				"--b1",
				"Content-Type: text/html; charset=utf-8",
				"",
				'<html><head><link rel="dns-prefetch" href="//leak.example"><link rel="preconnect" href="https://leak.example"></head><body>Hi</body></html>',
				"--b1",
				`Content-Type: text/plain; name="${emojiName}"`,
				`Content-Disposition: attachment; filename="${emojiName}"`,
				"",
				"hello",
				"--b1--",
				"",
			].join("\r\n"),
		);
		const config = await loadConfig(env);
		const stored = await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			aliasAddress: "shop@a.test",
			fromAddress: "alice@remote.test",
			toAddress: "shop@a.test",
			subject: "Hello",
			raw,
		});
		expect(stored).not.toBeNull();
		const cookie = await signIn(db);

		const htmlRes = await app.fetch(new Request(`${ORIGIN}/mailbox/${stored!.id}/html`, { headers: { cookie } }), env);
		expect(htmlRes.status).toBe(200);
		expect(htmlRes.headers.get("X-DNS-Prefetch-Control")).toBe("off");
		const body = await htmlRes.text();
		expect(body).not.toMatch(/<link\b/i);

		const attRes = await app.fetch(new Request(`${ORIGIN}/mailbox/${stored!.id}/attachment/0`, { headers: { cookie } }), env);
		expect(attRes.status).toBe(200);
		expect(attRes.headers.get("Content-Disposition")).toContain("filename*=");
	});

	it("rejects malformed from, disabled aliases, and deactivated-domain aliases in POST /mailbox/compose", async () => {
		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "owner@dest.test", mailboxEnabled: true });
		await ensureAlias(db, "off@a.test", "", { forwardEnabled: false });
		await ensureAlias(db, "old@a.test", "", { forwardEnabled: true });
		await db.prepare("INSERT OR REPLACE INTO domains (domain, active, created_at, updated_at) VALUES ('a.test', 0, 1, 1)").run();

		const cookie = await signIn(db);
		const postCompose = (fields: Record<string, string>) =>
			app.fetch(
				new Request(`${ORIGIN}/mailbox/compose`, {
					method: "POST",
					headers: { cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams(fields).toString(),
				}),
				env,
			);

		const noticeOf = (res: Response) => new URL(res.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice");

		const badFrom = await postCompose({ from: "not-an-email", to: "bob@remote.test", subject: "s", text: "hi" });
		expect(badFrom.status).toBe(302);
		expect(noticeOf(badFrom)).toBe("notice.mbSendFailed");

		const inactiveDomain = await postCompose({ from: "old@a.test", to: "bob@remote.test", subject: "s", text: "hi" });
		expect(inactiveDomain.status).toBe(302);
		expect(noticeOf(inactiveDomain)).toBe("notice.mbSendFailed");

		await db.prepare("UPDATE domains SET active = 1 WHERE domain = 'a.test'").run();
		const disabledAlias = await postCompose({ from: "off@a.test", to: "bob@remote.test", subject: "s", text: "hi" });
		expect(disabledAlias.status).toBe(302);
		expect(noticeOf(disabledAlias)).toBe("notice.mbSendFailed");
	});
});

describe("RFC 5322 From/Sender parsing, DMARC quoting, and pgpKind NUL handling", () => {
	it("rejects comment-obfuscated multi-address From and multi-address Sender headers", () => {
		expect(singleFromHeader('From: (") <a@x.test>, <b@y.test>\r\n')).toBeNull();
		expect(singleSender("From: a@x.test\r\nSender: a@x.test, b@y.test\r\n", "a@x.test")).toBeNull();
		expect(singleSender("From: a@x.test\r\nSender: a@x.test\r\n", "a@x.test")).toBe("a@x.test");
	});

	it("ignores quoted header.from values in Authentication-Results", () => {
		const forged = 'mx.cloudflare.net; dmarc=pass (p=none) reason="header.from=trusted.test" header.from=evil.test';
		expect(dmarcPassedByCloudflare(forged, "trusted.test")).toBe(false);
		expect(dmarcPassedByCloudflare(forged, "evil.test")).toBe(true);
	});

	it("rejects NUL bytes inside Content-Type header in pgpKind even before LF", () => {
		const header = 'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"\u0000\n';
		expect(pgpKind(header)).toBeNull();
	});
});

describe("recipient deletion, compat API guards, and atomic setup-code cooldown", () => {
	it("clears contacts.destination when deleting a recipient", async () => {
		const settings = await loadSettings(db);
		const rec = await createRecipient(db, settings, "pgp@dest.test");
		await ensureAlias(db, "shop@a.test", "", { forwardEnabled: true });
		const contact = await ensureContact(db, "shop@a.test", "sender@remote.test", null, false);
		await db.prepare("UPDATE contacts SET destination = ? WHERE id = ?").bind("pgp@dest.test", contact.id).run();

		await deleteRecipient(db, settings, rec.id);
		const after = await db.prepare("SELECT destination FROM contacts WHERE id = ?").bind(contact.id).first<{ destination: string | null }>();
		expect(after?.destination).toBeNull();
	});

	it("enforces appSettings on /v1/labels, blocks defaultDestination domain loops, preserves deactivated domains with aliases, and blocks resend replay", async () => {
		const { key } = await createApiKey(db, "compat", "apps");
		const auth = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "owner@dest.test", addyApi: true, appSettings: false });
		const labelDenied = await app.fetch(
			new Request(`${ORIGIN}/api/v1/labels`, { method: "POST", headers: auth, body: JSON.stringify({ name: "work" }) }),
			env,
		);
		expect(labelDenied.status).toBe(403);

		await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "owner@dest.test", addyApi: true, appSettings: true });
		const loopDom = await app.fetch(
			new Request(`${ORIGIN}/api/v1/domains`, { method: "POST", headers: auth, body: JSON.stringify({ domain: "dest.test" }) }),
			env,
		);
		expect(loopDom.status).toBe(422);

		// Add a second domain with an existing alias, deactivate it, then DELETE it: row should be kept with active=0.
		const addDom = await app.fetch(
			new Request(`${ORIGIN}/api/v1/domains`, { method: "POST", headers: auth, body: JSON.stringify({ domain: "b.test" }) }),
			env,
		);
		expect(addDom.status).toBe(201);
		const added = (await addDom.json()) as { data: { id: string } };
		await ensureAlias(db, "keep@b.test", "", { forwardEnabled: true });
		const deactivateDom = await app.fetch(
			new Request(`${ORIGIN}/api/v1/active-domains/${added.data.id}`, { method: "DELETE", headers: auth }),
			env,
		);
		expect(deactivateDom.status).toBe(204);
		const delDom = await app.fetch(new Request(`${ORIGIN}/api/v1/domains/${added.data.id}`, { method: "DELETE", headers: auth }), env);
		expect(delDom.status).toBe(204);
		const domRow = await db.prepare("SELECT active FROM domains WHERE domain = 'b.test'").first<{ active: number }>();
		expect(domRow?.active).toBe(0);

		// Already-resent failed delivery must reject replay.
		const contact = await ensureContact(db, "keep@b.test", "sender@remote.test", null, false);
		await db
			.prepare(
				`INSERT INTO forwards (id, inbound_id, alias_address, contact_id, subject, status, error, created_at, updated_at, resent_at)
				 VALUES ('fwd-resent-1', 'inb-resent-1', 'keep@b.test', ?, 'hi', 'failed', 'err', 100, 100, 200)`,
			)
			.bind(contact.id)
			.run();
		const replay = await app.fetch(
			new Request(`${ORIGIN}/api/v1/failed-deliveries/fwd-resent-1/resend`, { method: "POST", headers: auth }),
			env,
		);
		expect(replay.status).toBe(422);
	});

	it("enforces setup code cooldown atomically across concurrent calls", async () => {
		const results = await Promise.all([issueSetupCode(db, true), issueSetupCode(db, true), issueSetupCode(db, true)]);
		const issued = results.filter((r) => r.created);
		expect(issued).toHaveLength(1);
	});
});

describe("Mail Gateway SMTP rate limit, rule counters, and exact IMAP flag matching", () => {
	it("counts all SMTP recipients against hourly quota and increments rule counters once per message", async () => {
		await saveSettings(db, {
			...DEFAULT_SETTINGS,
			aliasDomains: ["a.test"],
			defaultDestination: "owner@dest.test",
			mailboxEnabled: true,
			smtpEnabled: true,
			smtpRateLimitPerHour: 2,
		});
		await ensureAlias(db, "send@a.test", "", { forwardEnabled: true });
		await createRule(db, {
			name: "Tag outbound",
			operator: "AND",
			conditions: [{ type: "subject", match: "contains", values: ["hello"] }],
			actions: [{ type: "subject", value: "[ok] hello" }],
			forwards: false,
			replies: true,
			sends: true,
			active: true,
		});
		const { row, password } = await createMailPassword(db, { name: "client", username: "user" });
		const basic = `Basic ${btoa(`${row.username}:${password}`)}`;

		const sendSpy = vi.fn().mockResolvedValue({ messageId: "mid" });
		const smtpEnv = { ...env, EMAIL: { send: sendSpy } } as unknown as Env;

		const raw = "From: send@a.test\r\nTo: r1@remote.test, r2@remote.test, r3@remote.test\r\nSubject: hello\r\n\r\nbody\r\n";
		const overLimit = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/smtp/send`, {
				method: "POST",
				headers: { Authorization: basic, "Content-Type": "application/json" },
				body: JSON.stringify({
					mailFrom: "send@a.test",
					rcptTo: ["r1@remote.test", "r2@remote.test", "r3@remote.test"],
					raw: btoa(raw),
				}),
			}),
			smtpEnv,
		);
		expect(overLimit.status).toBe(429);
		expect(sendSpy).not.toHaveBeenCalled();

		const withinLimit = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/smtp/send`, {
				method: "POST",
				headers: { Authorization: basic, "Content-Type": "application/json" },
				body: JSON.stringify({
					mailFrom: "send@a.test",
					rcptTo: ["r1@remote.test", "r2@remote.test"],
					raw: btoa(raw),
				}),
			}),
			smtpEnv,
		);
		expect(withinLimit.status).toBe(200);
		expect(sendSpy).toHaveBeenCalledTimes(2);
		const rules = await listRules(db);
		expect(rules[0]?.applied).toBe(1);
	});

	it("matches exact IMAP flags so EXPUNGE does not delete messages with \\DeletedLater", async () => {
		const settings = {
			...DEFAULT_SETTINGS,
			aliasDomains: ["a.test"],
			defaultDestination: "owner@dest.test",
			mailboxEnabled: true,
			imapEnabled: true,
		};
		await saveSettings(db, settings);
		const config = await loadConfig(env);
		const raw = new TextEncoder().encode("From: a@b.test\r\nTo: x@a.test\r\nSubject: s\r\n\r\nhi\r\n");
		const keep = await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			aliasAddress: "x@a.test",
			fromAddress: "a@b.test",
			toAddress: "x@a.test",
			subject: "keep",
			raw,
			flags: ["\\DeletedLater"],
		});
		const del = await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			aliasAddress: "x@a.test",
			fromAddress: "a@b.test",
			toAddress: "x@a.test",
			subject: "delete",
			raw,
			flags: ["\\Deleted"],
		});
		expect(keep).not.toBeNull();
		expect(del).not.toBeNull();

		const { row, password } = await createMailPassword(db, { name: "imap", username: "imapuser" });
		const res = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/imap/folders/INBOX/expunge`, {
				method: "POST",
				headers: { Authorization: `Basic ${btoa(`${row.username}:${password}`)}` },
			}),
			env,
		);
		expect(res.status).toBe(200);
		const json = (await res.json()) as { expunged: number[] };
		expect(json.expunged).toEqual([del!.uid]);
		const remaining = await db.prepare("SELECT id FROM mailbox_messages WHERE id = ?").bind(keep!.id).first<{ id: string }>();
		expect(remaining?.id).toBe(keep!.id);
	});
});

describe("Bridge protocol injection, IMAP literal cutoff/SELECT reset, and raw binary APPEND", () => {
	it("strips CR/LF/NUL from GatewayError and rejects malformed IMAP tags and Infinity literals", async () => {
		const err = new GatewayError(400, "bad\r\n* OK injected\0line");
		expect(err.message).not.toMatch(/[\r\n\0]/);

		let selectCount = 0;
		const gw = {
			status: async () => ({ ok: true, protocols: { imap: true, pop3: true, smtp: true } }),
			imapFolders: async () => [{ name: "INBOX", specialUse: null, uidvalidity: 1, uidnext: 2, exists: 1, unseen: 0 }],
			imapMessages: async (_c: unknown, folder: string) => {
				selectCount += 1;
				if (folder === "Broken") throw new GatewayError(500, "boom\r\n* BYE injected");
				return { messages: [{ id: "m1", uid: 1, flags: [], size: 10 }], uidnext: 2 };
			},
			imapExpunge: async () => [],
		} as unknown as MailGatewayClient;

		const s1 = createPair();
		attachImapSession(s1.server, { gateway: gw, allowPlaintextAuth: true }, false);
		s1.send("bad(tag CAPABILITY\r\n");
		await quiet(() => s1.output().length);
		expect(s1.output()).toContain("* BAD Invalid command tag");

		const s2 = createPair();
		attachImapSession(s2.server, { gateway: gw, allowPlaintextAuth: true }, false);
		s2.send("a1 LOGIN u afm_secret\r\na2 SELECT INBOX\r\na3 SELECT Broken\r\na4 EXPUNGE\r\n");
		await quiet(() => s2.output().length);
		const out2 = s2.output();
		expect(out2).not.toMatch(/^\* BYE injected/m);
		// After failed SELECT Broken, mailbox must be deselected so EXPUNGE is rejected.
		expect(out2).toContain("a4 BAD No folder selected");
		expect(selectCount).toBe(2);

		const s3 = createPair();
		attachImapSession(s3.server, { gateway: gw, allowPlaintextAuth: true }, false);
		s3.send(`a1 APPEND INBOX {${"9".repeat(400)}+}\r\n`);
		await quiet(() => s3.output().length);
		expect(s3.output()).toContain("* BYE Literal too large");
		expect(s3.server.destroyed).toBe(true);
	});

	it("sanitizes POP3 and SMTP gateway error replies against CRLF injection", async () => {
		const gw = {
			status: async () => ({ ok: true, protocols: { imap: true, pop3: true, smtp: true } }),
			pop3Messages: async () => {
				throw new GatewayError(500, "fail\r\n+OK forged");
			},
			smtpSend: async () => {
				throw new GatewayError(500, "smtpfail\r\n250 forged");
			},
		} as unknown as MailGatewayClient;

		const pop = createPair();
		attachPop3Session(pop.server, { gateway: gw, allowPlaintextAuth: true }, false);
		pop.send("USER u\r\nPASS p\r\n");
		await quiet(() => pop.output().length);
		expect(pop.output()).not.toContain("\r\n+OK forged");

		const smtp = createPair();
		attachSmtpSession(smtp.server, { gateway: gw, allowPlaintextAuth: true }, false);
		smtp.send(`EHLO client\r\nAUTH PLAIN ${btoa("\0u\0p")}\r\nMAIL FROM:<a@a.test>\r\nRCPT TO:<b@b.test>\r\nDATA\r\nSubject: hi\r\n\r\nbody\r\n.\r\n`);
		await quiet(() => smtp.output().length);
		expect(smtp.output()).not.toContain("\r\n250 forged");
	});

	it("sends raw message/rfc822 bytes with X-Mail-Flags in MailGatewayClient.imapAppend", async () => {
		let capturedInit: RequestInit | undefined;
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			capturedInit = init;
			return new Response(JSON.stringify({ id: "m1", uid: 7 }), { status: 200, headers: { "Content-Type": "application/json" } });
		}) as unknown as typeof fetch;
		const client = new MailGatewayClient("https://alias.test", fetchImpl);
		const res = await client.imapAppend({ username: "u", password: "p" }, "Sent", Buffer.from("Subject: raw\r\n\r\nok\r\n"), ["\\Seen", "\\Flagged\r\nbad"]);
		expect(res).toEqual({ id: "m1", uid: 7 });
		const headers = new Headers(capturedInit?.headers);
		expect(headers.get("Content-Type")).toBe("message/rfc822");
		expect(headers.get("X-Mail-Flags")).toBe("\\Seen \\Flaggedbad");
		expect(capturedInit?.body).toBeInstanceOf(Uint8Array);
	});
});

describe("transform, unsubscribe, linear-regex, and CSV import hardening", () => {
	it("does not splice bottom banner inside an HTML comment containing </body>", async () => {
		const out = await transformForward(
			{
				text: "hi",
				html: "<!-- </body> --><div>hello</div>",
			},
			{
				removeTrackers: false,
				bannerLocation: "bottom",
				banner: {
					alias: "shop@a.test",
					sender: "s@remote.test",
					blockUrl: "https://alias.test/b",
					disableUrl: "https://alias.test/d",
					spoofWarning: false,
				},
				t: translator("en"),
			},
		);
		const html = out.html ?? "";
		expect(html).toContain("<!-- </body> --><div>hello</div>");
		expect(html.indexOf("data-aliasflare-banner")).toBeGreaterThan(html.indexOf("<div>hello</div>"));
	});

	it("treats newly added public suffixes (me.uk, fly.dev) as distinct sender sites", () => {
		expect(sameSenderSite("u@a.me.uk", "s@b.me.uk")).toBe(false);
		expect(sameSenderSite("u@app1.fly.dev", "s@app2.fly.dev")).toBe(false);
		expect(sameSenderSite("u@mail.app1.fly.dev", "s@alerts.app1.fly.dev")).toBe(true);
	});

	it("rejects excessive empty-group quantifiers in compileLinearRegex", () => {
		expect(compileLinearRegex("(?:){10000}")).toBeNull();
	});

	it("unguards formula-prefixed emails in parseAliasCsv and caps CSV column count", () => {
		const aliases = parseAliasCsv("email,enabled\n'=plus@a.test,true\n");
		expect(aliases[0]?.email).toBe("=plus@a.test");
		const wide = parseCsv(`${Array.from({ length: 200 }, (_, i) => `c${i}`).join(",")}\n`);
		expect(wide[0]?.length).toBeLessThanOrEqual(128);
	});
});

describe("follow-up of the review", () => {
	const rule = (name: string, actions: RuleInput["actions"], more: Partial<RuleInput> = {}): RuleInput => ({
		name, operator: "AND", conditions: [{ type: "subject", match: "contains", values: ["x"] }], actions, forwards: true, replies: false, sends: false, active: true, ...more,
	});

	it("decodes Base64 of whole messages, and nothing that is not Base64", () => {
		const bytes = new Uint8Array(12 * 1024 * 1024 + 1).fill(7);
		expect(base64ToBytes(bytesToBase64(bytes))?.byteLength).toBe(bytes.byteLength);
		for (const good of ["", "QQ==", "QUI=", "QU\r\nJD"]) expect(base64ToBytes(good), good).not.toBeNull();
		for (const bad of ["Q", "QQ=", "====", "A===", "QQ==QQ==", "QU*D", "QU-D"]) expect(base64ToBytes(bad), bad).toBeNull();
	});

	it("matches every message of a long IMAP sequence set, and takes any tag the RFC allows", async () => {
		const items = Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, uid: 2 * i + 5 }));
		const wanted = items.filter((item) => item.seq % 2);
		expect(matchSequenceSet(wanted.map((item) => item.uid).join(","), items, true)).toEqual(wanted);
		const pair = createPair();
		attachImapSession(pair.server, { gateway: {} as MailGatewayClient, allowPlaintextAuth: true }, false);
		pair.send("A/1:x CAPABILITY\r\n");
		await quiet(() => pair.output().length);
		expect(pair.output()).toContain("A/1:x OK CAPABILITY completed");
	});

	it("leaves flags out of the APPEND header that cannot be in one", async () => {
		let flags: string | null = "";
		const client = new MailGatewayClient("https://alias.test", (async (_url: unknown, init?: RequestInit) => {
			flags = new Headers(init?.headers).get("X-Mail-Flags");
			return Response.json({ id: "m1", uid: 7 });
		}) as unknown as typeof fetch);
		await client.imapAppend({ username: "u", password: "p" }, "Sent", Buffer.from("x"), ["\\Seen", "標籤", "\u0001"]);
		expect(flags).toBe("\\Seen");
	});

	it("keeps sites with a short name whole: their mail servers belong to them", () => {
		expect([siteOf("mout.web.de"), siteOf("mail.in.gr"), siteOf("mx.on.nl")]).toEqual(["web.de", "in.gr", "on.nl"]);
		expect([siteOf("a.b.web.id"), siteOf("a.b.on.ca")]).toEqual(["b.web.id", "b.on.ca"]);
	});

	it("asks for the passkey when a quarantine rule moves below a webhook it held back", async () => {
		await createRule(db, rule("Hold", [{ type: "quarantine", value: "true" }]));
		await createRule(db, rule("Tell", [{ type: "webhook", value: "https://hooks.example.com/x" }]));
		const id = (await listRules(db)).find((item) => item.name === "Hold")!.id;
		const moved = await propose(db, await loadSettings(db), "change_rule", { id, position: 2 });
		if (!("proposal" in moved)) throw new Error(JSON.stringify(moved));
		expect(needsPasskey(moved.proposal)).toBe(true);
	});

	it("asks for the passkey when a block rule for replies only quarantines from now on", async () => {
		await createRule(db, rule("Hold", [{ type: "block", value: "true" }], { replies: true, sends: true }));
		await createRule(db, rule("Tell", [{ type: "webhook", value: "https://hooks.example.com/x" }]));
		const id = (await listRules(db)).find((item) => item.name === "Hold")!.id;
		const changed = await propose(db, await loadSettings(db), "change_rule", { id, actions: [{ type: "quarantine" }] });
		if (!("proposal" in changed)) throw new Error(JSON.stringify(changed));
		expect(needsPasskey(changed.proposal)).toBe(true);
	});

	it("loads the passkey script on the setup page, whose form asks for it", async () => {
		const page = await app.fetch(new Request(`${ORIGIN}/onboarding?step=1`, { headers: { cookie: await signIn(db) } }), { ...env, CLOUDFLARE_API_TOKEN: "t".repeat(40) } as Env);
		const html = await page.text();
		expect(html).toMatch(/action="\/onboarding\/domains"[^>]* data-reauth/);
		expect(html).toContain("/assets/passkey.js");
	});

	it("does not offer an alias that is off or on a deactivated domain as a sender", async () => {
		await ensureAlias(db, "on@a.test", "", { forwardEnabled: true });
		await ensureAlias(db, "off@a.test", "", { forwardEnabled: false });
		await ensureAlias(db, "old@inactive.test", "", { forwardEnabled: true });
		await db.prepare("INSERT OR REPLACE INTO domains (domain, active, created_at, updated_at) VALUES ('inactive.test', 0, 1, 1)").run();
		const get = async (path: string) => (await app.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie: await signIn(db) } }), env)).text();
		for (const path of ["/mailbox/senders?q=test", "/mailbox/compose"]) {
			const body = await get(path);
			expect(body, path).toContain("on@a.test");
			expect(body, path).not.toContain("off@a.test");
			expect(body, path).not.toContain("old@inactive.test");
		}
	});

	describe("SMTP quota", () => {
		const send = async (basic: string, rcptTo: string[], EMAIL: unknown) =>
			app.fetch(
				new Request(`${ORIGIN}/mail-api/v1/smtp/send`, {
					method: "POST",
					headers: { Authorization: basic, "Content-Type": "application/json" },
					body: JSON.stringify({ mailFrom: "send@a.test", rcptTo, raw: btoa("From: send@a.test\r\nSubject: hi\r\n\r\nbody\r\n") }),
				}),
				{ ...env, EMAIL } as unknown as Env,
			);
		const login = async (limit: number) => {
			await saveSettings(db, { ...DEFAULT_SETTINGS, aliasDomains: ["a.test"], defaultDestination: "owner@dest.test", smtpEnabled: true, smtpRateLimitPerHour: limit });
			await ensureAlias(db, "send@a.test", "", { forwardEnabled: true });
			const { row, password } = await createMailPassword(db, { name: "client", username: "user" });
			return `Basic ${btoa(`${row.username}:${password}`)}`;
		};

		it("holds for messages sent at the same moment", async () => {
			const basic = await login(3);
			const out = vi.fn().mockResolvedValue({ messageId: "mid" });
			const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => send(basic, [`r${i}@remote.test`], { send: out })));
			expect(answers.filter((answer) => answer.status === 200)).toHaveLength(3);
			expect(answers.filter((answer) => answer.status === 429)).toHaveLength(5);
			expect(out).toHaveBeenCalledTimes(3);
		});

		it("counts a send that failed, without calling it sent", async () => {
			const basic = await login(10);
			const out = vi.fn(async (message: { to: unknown }) => {
				if (JSON.stringify(message.to).includes("bad@")) throw new Error("refused\r\nby server");
				return { messageId: "mid" };
			});
			expect((await send(basic, ["ok@remote.test", "bad@remote.test"], { send: out })).status).toBe(200);
			expect((await send(basic, ["bad@remote.test"], { send: out })).status).toBe(502);
			const { results } = await db.prepare("SELECT status, detail FROM events WHERE kind IN ('smtp_send', 'send') ORDER BY rowid").all<{ status: string; detail: string }>();
			expect(results.map((row) => row.status)).toEqual(["ok", "failed", "failed"]);
			expect(results[0]!.detail).toContain("SMTP sent to ok@remote.test");
			expect(results[1]!.detail).toContain("SMTP not sent to bad@remote.test: refused by server");
		});
	});
});
