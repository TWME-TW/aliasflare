import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MailGatewayClient, type ImapMessageSummary } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";
import { expiredChatStatements, forkChat, runTurn, type TurnEvent } from "../src/ai/agent";
import { deleteMail } from "../src/ai/mail";
import { propose, runLookup, runProposal } from "../src/ai/tools";
import { createApiKey } from "../src/apikeys";
import { loadConfig, saveConfig } from "../src/config";
import { ensureAlias, matchBlockedSenders, matchBlocklistAny, now } from "../src/db";
import { matchesSafeRegex, setDomainFlag } from "../src/domain-settings";
import { resendMailboxMessage } from "../src/forward";
import { translator } from "../src/i18n";
import { parseAliasCsv } from "../src/importer";
import worker, { app } from "../src/index";
import { createMailPassword, parseMailCredentials } from "../src/mail-passwords";
import { deleteAliasMailboxMessages, readMailboxRaw, storeMailboxMessage, updateMailboxFlags } from "../src/mailbox";
import { createRecipient, setRecipientFlag } from "../src/recipients";
import { createRule, evaluateRules } from "../src/rules";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../src/settings";
import { DEFAULT_S3_OPTIONS, normalizeS3Bucket, normalizeS3Prefix, signS3Request, validS3Target } from "../src/storage";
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
		mailboxEnabled: true,
		imapEnabled: true,
		pop3Enabled: true,
		smtpEnabled: true,
		addyApi: true,
		appSettings: true,
	});
});

function createPair(): { server: Duplex; send: (text: string) => void; output: () => string; close: () => void } {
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
	return {
		server,
		send: (text: string) => c2s.write(text),
		output: () => out,
		close: () => {
			c2s.end();
			server.destroy();
		},
	};
}

describe("Audit 20: blocklist candidate chunking (no 90-parameter bypass)", () => {
	it("matches blocked apex domains even when deep subdomains exceed 90 candidates", async () => {
		const ts = now();
		await db.prepare("INSERT INTO blocklist (id, kind, value, hits, created_at) VALUES (?, 'domain', ?, 0, ?)").bind("bl_1", "blocked.test", ts).run();
		const deep1 = `a@${Array.from({ length: 50 }, (_, i) => `s${i}`).join(".")}.innocent.test`;
		const deep2 = `b@${Array.from({ length: 50 }, (_, i) => `t${i}`).join(".")}.blocked.test`;

		const matchAny = await matchBlocklistAny(db, [deep1, deep2]);
		expect(matchAny?.value).toBe("blocked.test");

		const matchSenders = await matchBlockedSenders(db, "shop@a.test", deep1, [deep2]);
		expect(matchSenders.blocklist?.value).toBe("blocked.test");
	});

	it("prefers exact address over domain match across chunks", async () => {
		const ts = now();
		const deep1 = `a@${Array.from({ length: 55 }, (_, i) => `x${i}`).join(".")}.first.test`;
		const deep2 = `exact@${Array.from({ length: 55 }, (_, i) => `y${i}`).join(".")}.second.test`;
		await db.batch([
			db.prepare("INSERT INTO blocklist (id, kind, value, hits, created_at) VALUES (?, 'domain', ?, 0, ?)").bind("bl_d", "first.test", ts),
			db.prepare("INSERT INTO blocklist (id, kind, value, hits, created_at) VALUES (?, 'address', ?, 0, ?)").bind("bl_a", deep2, ts),
		]);
		const match = await matchBlocklistAny(db, [deep1, deep2]);
		expect(match?.kind).toBe("address");
		expect(match?.value).toBe(deep2);
	});
});

describe("Audit 20: WKD host isolation for public/ static assets", () => {
	it("blocks /manifest.webmanifest on openpgpkey.<aliasDomain> while serving it on the dashboard host", async () => {
		const assetFetch = vi.fn(async () => new Response('{"name":"aliasflare"}', { status: 200, headers: { "Content-Type": "application/manifest+json" } }));
		const withAssets = { ...env, ASSETS: { fetch: assetFetch } } as unknown as Env;

		const wkdRes = await app.fetch(new Request("https://openpgpkey.a.test/manifest.webmanifest"), withAssets);
		expect(wkdRes.status).toBe(404);
		expect(assetFetch).not.toHaveBeenCalled();

		const dashRes = await app.fetch(new Request(`${ORIGIN}/manifest.webmanifest`), withAssets);
		expect(dashRes.status).toBe(200);
		expect(assetFetch).toHaveBeenCalledTimes(1);
		expect(dashRes.headers.get("X-Frame-Options")).toBe("DENY");
		expect(dashRes.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
		expect(dashRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(dashRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
	});

	it("configures run_worker_first and baseline headers for public/", () => {
		const wrangler = readFileSync(join(__dirname, "..", "wrangler.jsonc"), "utf8");
		expect(wrangler).toContain('"binding": "ASSETS"');
		expect(wrangler).toContain('"run_worker_first": true');
		const headers = readFileSync(join(__dirname, "..", "public", "_headers"), "utf8");
		expect(headers).toContain("X-Frame-Options: DENY");
		expect(headers).toContain("Strict-Transport-Security: max-age=31536000");
	});
});

describe("Audit 20: subject regex matching beyond 1000 characters", () => {
	it("matches linear regex patterns up to 8192 characters", async () => {
		const longSubject = `${"a".repeat(1500)} urgent-wire-transfer`;
		expect(matchesSafeRegex("urgent-wire-transfer", longSubject)).toBe(true);
		const rule = await createRule(db, {
			name: "Block long subject",
			operator: "AND",
			conditions: [{ type: "subject", match: "matches regex", values: ["urgent-wire-transfer"] }],
			actions: [{ type: "block", value: "" }],
			forwards: true,
			replies: false,
			sends: false,
			active: true,
		});
		const outcome = evaluateRules([rule], "forwards", {
			sender: "x@example.com",
			subject: longSubject,
			alias: "shop@a.test",
		});
		expect(outcome.block).toBe("Block long subject");
	});
});

describe("Audit 20: S3 dot-segment traversal & SigV4 virtual-host casing", () => {
	it("strips dot segments from prefix and rejects dot buckets or keys", async () => {
		expect(normalizeS3Prefix("../../other-bucket/sub/./")).toBe("other-bucket/sub/");
		expect(normalizeS3Prefix("/../..")).toBe("");
		expect(normalizeS3Bucket("..")).toBe("");
		expect(normalizeS3Bucket(".")).toBe("");

		const base = { ...DEFAULT_S3_OPTIONS, endpoint: "https://s3.example.com", bucket: "my-bucket", accessKeyId: "ak", secretAccessKey: "sk", pathStyle: true };
		expect(validS3Target({ ...base, bucket: ".." })).toBe(false);
		expect(validS3Target({ ...base, prefix: "a/../b/" })).toBe(false);
		await expect(signS3Request({ method: "GET", s3: base, key: "raw/../../secret.eml" })).rejects.toThrow(/dot segments/i);
	});

	it("lowercases uppercase buckets in virtual-hosted SigV4 requests", async () => {
		const s3 = { ...DEFAULT_S3_OPTIONS, endpoint: "https://s3.example.com", bucket: "MyBucket", accessKeyId: "ak", secretAccessKey: "sk", pathStyle: false };
		const signed = await signS3Request({ method: "GET", s3, key: "aliasflare/raw/test.eml", date: new Date("2026-01-01T00:00:00Z") });
		expect(signed.url).toBe("https://mybucket.s3.example.com/aliasflare/raw/test.eml");
	});
});

describe("Audit 20: mail credentials bounds, CSV destination unguard, and compose self-loop", () => {
	it("rejects oversized Authorization headers and usernames over 120 chars", () => {
		const longUser = "u".repeat(121);
		const basicLongUser = `Basic ${btoa(`${longUser}:afm_${"a".repeat(40)}`)}`;
		expect(parseMailCredentials(new Headers({ Authorization: basicLongUser }))).toBeNull();
		expect(parseMailCredentials(new Headers({ Authorization: `Bearer afm_${"a".repeat(40)}`, "X-Mail-Username": longUser }))).toBeNull();
		expect(parseMailCredentials(new Headers({ Authorization: `Basic ${"A".repeat(600)}` }))).toBeNull();
		expect(parseMailCredentials(new Headers({ Authorization: `Bearer afm_${"a".repeat(40)}`, "X-Mail-Username": "okuser" }))).toEqual({
			username: "okuser",
			password: `afm_${"a".repeat(40)}`,
		});
	});

	it("unguards formula-escaped destination addresses on CSV re-import", () => {
		const csv = "email,recipients\n'-shop@a.test,'-billing@company.test\n'+dev@a.test,'+team@company.test\n";
		const parsed = parseAliasCsv(csv);
		expect(parsed.map((a) => [a.email, ...a.destinations])).toEqual([
			["-shop@a.test", "-billing@company.test"],
			["+dev@a.test", "+team@company.test"],
		]);
	});

	it("refuses composing mail to an own alias domain", async () => {
		const cookie = await signIn(db);
		await ensureAlias(db, "from@a.test", "", { forwardEnabled: true });
		const form = new URLSearchParams({ from: "from@a.test", to: "loop@a.test", subject: "Hi", text: "Hello" });
		const res = await app.fetch(
			new Request(`${ORIGIN}/mailbox/compose`, {
				method: "POST",
				headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: form,
			}),
			env,
		);
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toContain("notice.mbSendFailed");
	});
});

describe("Audit 20: forgetting aliases cleans up mailbox messages and stays atomic", () => {
	it("deletes associated mailbox messages and blobs when forgetting aliases via UI bulk, AI, and addy API", async () => {
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const cookie = await signIn(db);

		// 1. UI bulk forget (20 aliases > 16 to verify aligned batch chunking).
		const ts = now();
		const addrs: string[] = [];
		for (let i = 0; i < 20; i += 1) {
			const addr = `bulk${i}@a.test`;
			addrs.push(addr);
			await ensureAlias(db, addr, "", { forwardEnabled: true });
			await db.prepare("UPDATE aliases SET deleted_at = ? WHERE address = ?").bind(ts, addr).run();
		}
		await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			aliasAddress: "bulk16@a.test",
			fromAddress: "sender@example.com",
			toAddress: "bulk16@a.test",
			subject: "Orphan check",
			raw: new TextEncoder().encode("From: sender@example.com\r\nSubject: Orphan check\r\n\r\nBody"),
		});
		const body = new URLSearchParams({ action: "forget", back: "/" });
		for (const addr of addrs) body.append("ids", addr);
		const bulkRes = await app.fetch(
			new Request(`${ORIGIN}/aliases/bulk`, {
				method: "POST",
				headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body,
			}),
			env,
		);
		expect(bulkRes.status).toBe(302);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE address LIKE 'bulk%@a.test'").first<{ n: number }>()).toEqual({ n: 0 });
		expect(await db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE alias_address = 'bulk16@a.test'").first<{ n: number }>()).toEqual({ n: 0 });
		expect(await db.prepare("SELECT COUNT(*) AS n FROM mailbox_blobs").first<{ n: number }>()).toEqual({ n: 0 });

		// 2. AI forget_aliases proposal execution.
		await ensureAlias(db, "aiforget@a.test", "", { forwardEnabled: true });
		await db.prepare("UPDATE aliases SET deleted_at = ? WHERE address = 'aiforget@a.test'").bind(ts).run();
		await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			aliasAddress: "aiforget@a.test",
			fromAddress: "s@example.com",
			toAddress: "aiforget@a.test",
			subject: "AI orphan",
			raw: new TextEncoder().encode("From: s@example.com\r\nSubject: AI orphan\r\n\r\nBody"),
		});
		const aiOut = await runProposal({ env, config, settings }, { tool: "forget_aliases", aliases: [{ address: "aiforget@a.test", note: "" }] });
		expect(aiOut.ok).toBe(true);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE alias_address = 'aiforget@a.test'").first<{ n: number }>()).toEqual({ n: 0 });

		// 3. addy.io DELETE /api/v1/aliases/:id/forget.
		const created = await ensureAlias(db, "apiforget@a.test", "", { forwardEnabled: true });
		await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			aliasAddress: "apiforget@a.test",
			fromAddress: "s@example.com",
			toAddress: "apiforget@a.test",
			subject: "API orphan",
			raw: new TextEncoder().encode("From: s@example.com\r\nSubject: API orphan\r\n\r\nBody"),
		});
		const { key } = await createApiKey(db, "addy", "apps");
		const forgetRes = await app.fetch(
			new Request(`${ORIGIN}/api/v1/aliases/${created.uid}/forget`, {
				method: "DELETE",
				headers: { Authorization: `Bearer ${key}` },
			}),
			env,
		);
		expect(forgetRes.status).toBe(204);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE alias_address = 'apiforget@a.test'").first<{ n: number }>()).toEqual({ n: 0 });
	});
});

describe("Audit 20: AI assistant hardening (deleteMail TOCTOU, list_mail search, create_alias, forkChat, empty resume, bounded cleanup)", () => {
	it("prevents deleteMail from deleting a message moved out of its approved folder", async () => {
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const stored = await storeMailboxMessage(env, config, settings, {
			folder: "Trash",
			aliasAddress: "shop@a.test",
			fromAddress: "s@example.com",
			toAddress: "shop@a.test",
			subject: "Keep me",
			raw: new TextEncoder().encode("From: s@example.com\r\nSubject: Keep me\r\n\r\nBody"),
		});
		// Concurrently restored to INBOX before approval executes.
		await db.prepare("UPDATE mailbox_messages SET folder = 'INBOX' WHERE id = ?").bind(stored!.id).run();
		const deleted = await deleteMail(env, config, [
			{ id: stored!.id, folder: "Trash", from: "s@example.com", to: "shop@a.test", subject: "Keep me", alias: "shop@a.test", at: stored!.created_at },
		]);
		expect(deleted).toEqual([]);
		expect(await db.prepare("SELECT folder FROM mailbox_messages WHERE id = ?").bind(stored!.id).first<{ folder: string }>()).toEqual({ folder: "INBOX" });
	});

	it("allows multi-token list_mail search queries over 48 bytes and rejects double-dot create_alias at proposal time", async () => {
		const settings = await loadSettings(db);
		const longMailQuery = "from:notifications@example.com subject:monthly-invoice-receipt";
		expect(longMailQuery.length).toBeGreaterThan(48);
		const lookup = await runLookup(db, settings, "list_mail", { search: longMailQuery });
		expect(lookup.error).toBeUndefined();

		const badAlias = await propose(db, settings, "create_alias", { local_part: "foo..bar", domain: "a.test" });
		expect("error" in badAlias).toBe(true);
	});

	it("expires running actions on forkChat, handles empty resume cleanly, and bounds expiredChatStatements", async () => {
		const ts = now();
		await db.prepare("INSERT INTO ai_chats (id, created_at, updated_at) VALUES ('chat_1', ?, ?)").bind(ts, ts).run();
		const msg = await db
			.prepare("INSERT INTO ai_messages (chat_id, content, created_at) VALUES ('chat_1', ?, ?) RETURNING seq")
			.bind(JSON.stringify({ role: "assistant", text: "Doing it", calls: [{ id: "c1", name: "delete_mail", args: { ids: ["m1"] } }] }), ts)
			.first<{ seq: number }>();
		await db
			.prepare("INSERT INTO ai_actions (id, chat_id, message_seq, call_id, tool, input, status, created_at, expires_at) VALUES ('act_1', 'chat_1', ?, 'c1', 'delete_mail', '{}', 'running', ?, ?)")
			.bind(msg!.seq, ts, ts + 900)
			.run();
		const forked = await forkChat(db, "chat_1", msg!.seq);
		expect(forked?.id).toBeTruthy();
		const forkedAction = await db.prepare("SELECT status FROM ai_actions WHERE chat_id = ?").bind(forked!.id).first<{ status: string }>();
		expect(forkedAction?.status).toBe("failed");

		// Empty chat resume does not call provider.
		await db.prepare("INSERT INTO ai_chats (id, created_at, updated_at) VALUES ('chat_empty', ?, ?)").bind(ts, ts).run();
		const events: TurnEvent[] = [];
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		await runTurn({ env, config, settings }, translator("en"), { chat: "chat_empty", text: null }, (ev) => events.push(ev));
		expect(events.some((e) => e.type === "error")).toBe(false);
		expect(events.at(-1)).toEqual({ type: "end", waiting: false });

		// expiredChatStatements includes LIMIT.
		const stmts = expiredChatStatements(db, ts + 100 * 86400, 30);
		expect(stmts.length).toBe(3);
	});
});

describe("Audit 20: outbound resend guard & Mail Gateway / Bridge fixes", () => {
	it("refuses resending failed outbound SMTP messages through inbound forwarding", async () => {
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const stored = await storeMailboxMessage(env, config, settings, {
			folder: "Failed",
			aliasAddress: "me@a.test",
			fromAddress: "me@a.test",
			toAddress: "friend@example.com",
			subject: "Outbound draft",
			reason: "smtp_failed",
			raw: new TextEncoder().encode("From: me@a.test\r\nTo: friend@example.com\r\nSubject: Outbound draft\r\n\r\nHi"),
		});
		const res = await resendMailboxMessage(env, config, stored!.id);
		expect(res.ok).toBe(false);
		expect(res.detail).toMatch(/outbound/i);
	});

	it("does not auto-create an alias in POST /smtp/send when the domain is deactivated or blocked by a rule", async () => {
		const settings = await loadSettings(db);
		await saveSettings(db, { ...settings, smtpFromPolicy: "auto_create" });
		const { password } = await createMailPassword(db, { name: "Client", username: "u", allowSmtp: true });
		const auth = `Basic ${btoa(`u:${password}`)}`;
		const rawB64 = btoa("From: fresh@a.test\r\nTo: bob@example.com\r\nSubject: BlockedTopic\r\n\r\nHello");

		await createRule(db, {
			name: "Block send",
			operator: "AND",
			conditions: [{ type: "subject", match: "contains", values: ["blockedtopic"] }],
			actions: [{ type: "block", value: "" }],
			forwards: false,
			replies: false,
			sends: true,
			active: true,
		});
		const ruleRes = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/smtp/send`, {
				method: "POST",
				headers: { Authorization: auth, "Content-Type": "application/json" },
				body: JSON.stringify({ mailFrom: "fresh@a.test", rcptTo: ["bob@example.com"], raw: rawB64 }),
			}),
			env,
		);
		expect(ruleRes.status).toBe(403);
		expect(await db.prepare("SELECT 1 FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();

		// Deactivate domain and send a non-blocked subject -> still must not auto-create alias.
		const domainId = (await import("../src/domain-settings")).domainUid("a.test");
		await setDomainFlag(db, await loadSettings(db), await domainId, "active", false);
		const deactRes = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/smtp/send`, {
				method: "POST",
				headers: { Authorization: auth, "Content-Type": "application/json" },
				body: JSON.stringify({
					mailFrom: "fresh2@a.test",
					rcptTo: ["bob@example.com"],
					raw: btoa("From: fresh2@a.test\r\nTo: bob@example.com\r\nSubject: Normal\r\n\r\nHello"),
				}),
			}),
			env,
		);
		expect(deactRes.status).toBe(403);
		expect(await db.prepare("SELECT 1 FROM aliases WHERE address = 'fresh2@a.test'").first()).toBeNull();
	});

	it("rejects whitespace-only JSON raw on IMAP APPEND and hides \\Deleted messages from POP3", async () => {
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const { password } = await createMailPassword(db, { name: "Client", username: "u", allowImap: true, allowPop3: true });
		const auth = `Basic ${btoa(`u:${password}`)}`;

		const appendRes = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/imap/folders/INBOX/append`, {
				method: "POST",
				headers: { Authorization: auth, "Content-Type": "application/json" },
				body: JSON.stringify({ raw: "   \n\t  " }),
			}),
			env,
		);
		expect(appendRes.status).toBe(413);

		const msg = await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			fromAddress: "a@example.com",
			toAddress: "b@a.test",
			subject: "Deleted",
			flags: ["\\Deleted"],
			raw: new TextEncoder().encode("From: a@example.com\r\nSubject: Deleted\r\n\r\nBody"),
		});
		const popRaw = await app.fetch(new Request(`${ORIGIN}/mail-api/v1/pop3/messages/${msg!.id}/raw`, { headers: { Authorization: auth } }), env);
		expect(popRaw.status).toBe(404);
		const popDel = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/pop3/messages/${msg!.id}`, { method: "DELETE", headers: { Authorization: auth } }),
			env,
		);
		expect(popDel.status).toBe(404);
	});

	it("supports batch IMAP flags/move and POP3 delete endpoints", async () => {
		const config = await loadConfig(env);
		const settings = await loadSettings(db);
		const { password } = await createMailPassword(db, { name: "Client", username: "u", allowImap: true, allowPop3: true });
		const auth = `Basic ${btoa(`u:${password}`)}`;
		const m1 = await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			fromAddress: "a@example.com",
			toAddress: "b@a.test",
			subject: "One",
			raw: new TextEncoder().encode("From: a@example.com\r\nSubject: One\r\n\r\n1"),
		});
		const m2 = await storeMailboxMessage(env, config, settings, {
			folder: "INBOX",
			fromAddress: "a@example.com",
			toAddress: "b@a.test",
			subject: "Two",
			raw: new TextEncoder().encode("From: a@example.com\r\nSubject: Two\r\n\r\n2"),
		});

		const flagRes = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/imap/messages/flags`, {
				method: "PATCH",
				headers: { Authorization: auth, "Content-Type": "application/json" },
				body: JSON.stringify({ ids: [m1!.id, m2!.id], add: ["\\Seen"] }),
			}),
			env,
		);
		expect(flagRes.status).toBe(200);
		const flagJson = (await flagRes.json()) as { updated: { id: string; flags: string[] }[] };
		expect(flagJson.updated).toHaveLength(2);
		expect(flagJson.updated.every((u) => u.flags.includes("\\Seen"))).toBe(true);

		const moveRes = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/imap/messages/move`, {
				method: "POST",
				headers: { Authorization: auth, "Content-Type": "application/json" },
				body: JSON.stringify({ ids: [m1!.id, m2!.id], folder: "Trash" }),
			}),
			env,
		);
		expect(moveRes.status).toBe(200);
		expect(((await moveRes.json()) as { moved: string[] }).moved).toHaveLength(2);

		// Restore one to INBOX and batch-delete via POP3.
		await updateMailboxFlags(db, m1!.id, { set: [] });
		await db.prepare("UPDATE mailbox_messages SET folder = 'INBOX' WHERE id = ?").bind(m1!.id).run();
		const popBatch = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/pop3/messages/delete`, {
				method: "POST",
				headers: { Authorization: auth, "Content-Type": "application/json" },
				body: JSON.stringify({ ids: [m1!.id] }),
			}),
			env,
		);
		expect(popBatch.status).toBe(200);
		expect(((await popBatch.json()) as { deleted: string[] }).deleted).toEqual([m1!.id]);
	});

	it("cuts off unauthenticated IMAP clients that buffer >64 KiB behind a pending literal", async () => {
		let resolveStatus!: () => void;
		const statusBlocked = new Promise<void>((r) => {
			resolveStatus = r;
		});
		const gateway = {
			status: vi.fn(async () => {
				await statusBlocked;
				return { ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: false, smtp: false } };
			}),
		} as unknown as MailGatewayClient;
		const pair = createPair();
		attachImapSession(pair.server, { gateway, allowPlaintextAuth: true });
		pair.send("a1 LOGIN u p\r\na2 X {100000+}\r\n");
		pair.send("x".repeat(70 * 1024));
		await quiet(() => pair.output().length);
		expect(pair.output()).toContain("* BYE Line too long");
		resolveStatus();
	});

	it("paginates >1,000 IMAP messages and emits RFC 6851 EXPUNGE on MOVE", async () => {
		const makeMsg = (uid: number): ImapMessageSummary => ({
			id: `m_${uid}`,
			uid,
			flags: [],
			size: 10,
			internalDate: "2026-01-01T00:00:00.000Z",
			createdAt: 1767225600,
			subject: `S${uid}`,
			from: "a@example.com",
			fromName: null,
			to: "b@a.test",
			alias: "b@a.test",
			snippet: "",
			reason: null,
		});
		const page1 = Array.from({ length: 1000 }, (_, i) => makeMsg(i + 1));
		const page2 = [makeMsg(1001), makeMsg(1002)];
		const imapMessages = vi.fn(async (_creds, _folder, sinceUid = 0) => ({
			folder: "INBOX",
			uidvalidity: 1,
			uidnext: 1003,
			messages: sinceUid === 0 ? page1 : sinceUid === 1000 ? page2 : [],
		}));
		const imapMoveBatch = vi.fn(async (_creds, ids: string[]) => ids);
		const gateway = {
			status: vi.fn(async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: false, smtp: false } })),
			imapMessages,
			imapMoveBatch,
		} as unknown as MailGatewayClient;
		const pair = createPair();
		attachImapSession(pair.server, { gateway, allowPlaintextAuth: true });
		pair.send("a1 LOGIN u afm_secret\r\n");
		await quiet(() => pair.output().length);
		pair.send("a2 SELECT INBOX\r\n");
		await quiet(() => pair.output().length);
		expect(pair.output()).toContain("* 1002 EXISTS");
		expect(imapMessages).toHaveBeenCalledWith(expect.anything(), "INBOX", 0);
		expect(imapMessages).toHaveBeenCalledWith(expect.anything(), "INBOX", 1000);

		pair.send("a3 MOVE 1:2 Trash\r\n");
		await quiet(() => pair.output().length);
		expect(imapMoveBatch).toHaveBeenCalledWith(expect.anything(), ["m_1", "m_2"], "Trash");
		expect(pair.output()).toContain("* 2 EXPUNGE\r\n* 1 EXPUNGE\r\n");
	});

	it("dot-stuffs POP3 bare LF and leading dots and rejects empty SMTP AUTH LOGIN usernames", async () => {
		const popGateway = {
			status: vi.fn(async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: false, pop3: true, smtp: false } })),
			pop3Messages: vi.fn(async () => [{ id: "m1", uidl: "m1", folder: "INBOX", size: 20, createdAt: 1767225600 }]),
			pop3Raw: vi.fn(async () => Buffer.from("Line1\n.DotLine\r\nNoEndingCrlf", "ascii")),
		} as unknown as MailGatewayClient;
		const popPair = createPair();
		attachPop3Session(popPair.server, { gateway: popGateway, allowPlaintextAuth: true });
		popPair.send("USER u\r\nPASS afm_secret\r\nRETR 1\r\n");
		await quiet(() => popPair.output().length);
		expect(popPair.output()).toContain("Line1\r\n..DotLine\r\nNoEndingCrlf\r\n.\r\n");

		const smtpGateway = { status: vi.fn() } as unknown as MailGatewayClient;
		const smtpPair = createPair();
		attachSmtpSession(smtpPair.server, { gateway: smtpGateway, allowPlaintextAuth: true });
		smtpPair.send("AUTH LOGIN\r\n\r\n");
		await quiet(() => smtpPair.output().length);
		expect(smtpPair.output()).toContain("535 5.7.8 Authentication credentials invalid");
		expect(smtpGateway.status).not.toHaveBeenCalled();
	});
});

describe("follow-up of the review", () => {
	const deliver = async (raw: string) => {
		const sent: unknown[] = [];
		const withMail = { ...env, EMAIL: { send: async (message: unknown) => (sent.push(message), { messageId: "<s@test>" }) } } as unknown as Env;
		const message = { to: "shop@a.test", from: "bob@store.test", headers: new Headers({ Subject: "Hi" }), raw: new Response(raw).body, rawSize: raw.length, setReject: () => undefined, forward: async () => undefined };
		await worker.email!(message as never, withMail);
		return sent;
	};
	const mail = (body: string) => `From: bob@store.test\r\nTo: shop@a.test\r\nSubject: Hi\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nContent-Type: text/plain\r\n\r\n${body}`;
	const kept = async () => (await db.prepare("SELECT id, folder, storage_kind, storage_key, size_bytes FROM mailbox_messages").all<{ id: string; folder: string; storage_kind: string; storage_key: string | null; size_bytes: number }>()).results;

	it("never keeps a part of a message that is too large as if it were all of it", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), mailboxMaxMessageKb: 64, storeForwardedCopy: true });
		const raw = mail("x".repeat(100 * 1024));
		expect(await deliver(raw)).toHaveLength(1);
		expect(await kept()).toEqual([expect.objectContaining({ folder: "INBOX", storage_kind: "headers_only", size_bytes: raw.length })]);
	});

	it("keeps the whole message when it is skipped because its recipient is off", async () => {
		const settings = { ...(await loadSettings(db)), storeFailed: false, storeForwardedCopy: false, storeSkippedAliasOff: true };
		await saveSettings(db, settings);
		await createRecipient(db, settings, "second@dest.test");
		await ensureAlias(db, "shop@a.test", "", { forwardEnabled: true });
		await db.prepare("UPDATE aliases SET destination = 'second@dest.test' WHERE address = 'shop@a.test'").run();
		const { results } = await db.prepare("SELECT id FROM recipients WHERE email = 'second@dest.test'").all<{ id: string }>();
		await setRecipientFlag(db, settings, results[0]!.id, "active", false);
		const raw = mail("the text");
		expect(await deliver(raw)).toHaveLength(0);
		const [row] = await kept();
		expect(row!.folder).toBe("Skipped");
		expect(new TextDecoder().decode((await readMailboxRaw(env, await loadConfig(env), row as never))!)).toBe(raw);
	});

	it("ends every POP3 message with its dot, also one whose last line is a dot", async () => {
		for (const [text, wire] of [["a\r\n.", "a\r\n..\r\n.\r\n"], ["a\n.\n", "a\r\n..\r\n.\r\n"], [".", "..\r\n.\r\n"], ["", "\r\n.\r\n"]] as const) {
			const pair = createPair();
			const gateway = {
				status: async () => ({ protocols: { pop3: true } }),
				pop3Messages: async () => [{ id: "m1", uidl: "m1", size: 1 }],
				pop3Raw: async () => Buffer.from(text),
			} as unknown as MailGatewayClient;
			attachPop3Session(pair.server, { gateway, allowPlaintextAuth: true });
			pair.send("USER u\r\nPASS afm_secret\r\nRETR 1\r\n");
			await quiet(() => pair.output().length);
			expect(pair.output().split(" octets\r\n")[1], JSON.stringify(text)).toBe(wire);
		}
	});

	it("deletes all stored mail of an alias that is gone, however much there is", async () => {
		const add = db.prepare("INSERT INTO mailbox_messages (id, folder, uid, alias_address, storage_kind, created_at, updated_at) VALUES (?, 'INBOX', ?, ?, 'headers_only', 1, 1)");
		await db.batch(Array.from({ length: 1201 }, (_, i) => add.bind(`m${i}`, i + 1, i ? "gone@a.test" : "stays@a.test")));
		expect(await deleteAliasMailboxMessages(env, await loadConfig(env), ["gone@a.test"])).toBe(1200);
		expect((await kept()).map((row) => row.id)).toEqual(["m0"]);
	});

	it("moves messages in the order asked for", async () => {
		const { password } = await createMailPassword(db, { name: "Client", username: "u", allowImap: true });
		const add = db.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, created_at, updated_at) VALUES (?, 'INBOX', ?, 'headers_only', 1, 1)");
		const ids = ["z", "m", "a", "k"];
		await db.batch(ids.map((id, i) => add.bind(id, i + 1)));
		const response = await app.fetch(
			new Request(`${ORIGIN}/mail-api/v1/imap/messages/move`, { method: "POST", headers: { Authorization: `Basic ${btoa(`u:${password}`)}`, "Content-Type": "application/json" }, body: JSON.stringify({ ids, folder: "Trash" }) }),
			env,
		);
		expect(await response.json()).toEqual({ moved: ids });
		expect((await db.prepare("SELECT id FROM mailbox_messages ORDER BY uid").all<{ id: string }>()).results.map((row) => row.id)).toEqual(ids);
	});

	it("says that stored mail goes too when an alias is deleted for good", () => {
		expect(translator("en")("bulk.confirmForget")).toContain("stored mail");
	});
});
