import { beforeEach, describe, expect, it } from "vitest";
import { formatFlags } from "../bridge/src/imap";
import type { AppConfig } from "../src/config";
import { app } from "../src/index";
import { storeMailboxMessage, type MailboxFolder } from "../src/mailbox";
import { createMailPassword } from "../src/mail-passwords";
import { unusableRules } from "../src/rules";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

let db: D1Database;
let env: Env;

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET, WORKERS_PLAN: "paid" } as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, imapEnabled: true });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

describe("quota", () => {
	it("does not evict kept mail for a message that could not be delivered, and evicts Failed before INBOX", async () => {
		const settings = { ...(await loadSettings(db)), mailboxQuotaMb: 1, mailboxMaxMessageKb: 2048, mailboxQuotaPolicy: "evict_oldest" as const };
		const config = { workersPlan: "paid" } as AppConfig;
		const store = (folder: MailboxFolder, kb: number) => storeMailboxMessage(env, config, settings, { folder, subject: folder, raw: new Uint8Array(kb * 1024).fill(66) });
		const kept = await store("INBOX", 700);
		const trash = await store("Trash", 200);
		const failed = await store("Failed", 250);
		expect(failed?.storage_kind).not.toBe("headers_only");
		expect((await store("Failed", 600))?.storage_kind).toBe("headers_only");
		const { results } = await db.prepare("SELECT id FROM mailbox_messages").all<{ id: string }>();
		expect(results.map((row) => row.id)).toContain(kept!.id);
		expect(results.map((row) => row.id)).not.toContain(trash!.id);
		// New INBOX mail evicts Failed before older INBOX mail.
		const newer = await store("INBOX", 250);
		expect(newer?.storage_kind).not.toBe("headers_only");
		const after = (await db.prepare("SELECT id FROM mailbox_messages").all<{ id: string }>()).results.map((row) => row.id);
		expect(after).toContain(kept!.id);
		expect(after).not.toContain(failed!.id);
	});
});

describe("IMAP flags", () => {
	it("keeps only flags, when they are set, added on append, or were stored before", async () => {
		const { password } = await createMailPassword(db, { name: "imap", username: "owner", allowImap: true });
		const call = (path: string, method: string, body: unknown) =>
			app.fetch(new Request(`https://alias.test/mail-api/v1/imap${path}`, { method, headers: { Authorization: `Basic ${btoa(`owner:${password}`)}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env);
		const bad = ["\\Seen) * 5 EXPUNGE (x", "a\r\nb", "\\*", "", "x".repeat(65)];
		const ok64 = "x".repeat(64);
		const added = await call("/folders/INBOX/append", "POST", { raw: btoa("From: a@b.test\r\n\r\nhi\r\n"), flags: [...bad, "\\Flagged", ok64] });
		const { id } = (await added.json()) as { id: string };
		const flags = async (body: unknown) => ((await (await call(`/messages/${id}/flags`, "PATCH", body)).json()) as { flags: string[] }).flags;
		expect(await flags({ add: [...bad, "\\Seen", "$Forwarded", "NonJunk"] })).toEqual(["\\Flagged", ok64, "\\Seen", "$Forwarded", "NonJunk"]);
		await db.prepare("UPDATE mailbox_messages SET flags = ? WHERE id = ?").bind(JSON.stringify([...bad, "\\Seen"]), id).run();
		expect(await flags({ add: [] })).toEqual(["\\Seen"]);
		expect(formatFlags([...bad, "\\Seen", "$Forwarded", ok64])).toBe(`\\Seen $Forwarded ${ok64}`);
	});
});

describe("rules that cannot run", () => {
	it("are named on the dashboard while they are on", async () => {
		const add = (id: string, name: string, pattern: string, active: number) =>
			db.prepare("INSERT INTO rules (id, name, position, operator, conditions, actions, active, forwards, replies, sends, created_at, updated_at) VALUES (?, ?, 0, 'AND', ?, ?, ?, 1, 0, 0, 1, 1)")
				.bind(id, name, JSON.stringify([{ type: "subject", match: "matches regex", values: [pattern] }]), JSON.stringify([{ type: "block", value: "" }]), active).run();
		const home = async () => (await app.fetch(new Request("https://alias.test/", { headers: { Cookie: await signIn(db) } }), env)).text();
		await add("ok", "Fine rule", "spam", 1);
		await add("off", "Off rule", "(a)\\1", 0);
		expect(await home()).not.toContain("never apply");
		await add("bad", "Old <block>", "(a)\\1", 1);
		expect((await unusableRules(db)).map((rule) => rule.name)).toEqual(["Old <block>"]);
		const html = await home();
		expect(html).toContain("never apply");
		expect(html).toContain("Old &lt;block&gt;");
	});
});
