import { beforeEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config";
import { parseInlineSend } from "../src/format";
import { handleReverseAliasMail } from "../src/reply";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { TEST_SECRET } from "./helpers/session";

let db: D1Database;
let env: Env;
let sent: { from: unknown; to: unknown; subject?: string; text?: string }[];
const CONFIG = { outboundProvider: "cloudflare", workersPlan: "paid" } as AppConfig;
const ADDRESS = "shop+bob=store.test@a.test";
const alias = { aliasAddress: "shop@a.test", recipient: "bob@store.test" };

beforeEach(async () => {
	db = testDb();
	sent = [];
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: { send: async (message: (typeof sent)[number]) => (sent.push(message), { messageId: `<s${sent.length}@test>` }) },
	} as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

const mail = (from: string, dmarcDomain: string, to = ADDRESS) =>
	`Authentication-Results: mx.cloudflare.net; spf=pass; dmarc=pass header.from=${dmarcDomain}\r\nFrom: ${from}\r\nTo: ${to}\r\nSubject: Hello\r\nContent-Type: text/plain\r\n\r\nFresh message\r\n`;

const run = async (raw: string, target = alias, to = ADDRESS) => {
	let rejected: string | null = null;
	await handleReverseAliasMail(
		{ to, raw: new Response(raw).body, rawSize: raw.length, setReject: (why: string) => void (rejected = why) } as never,
		env,
		CONFIG,
		undefined,
		target,
	);
	return rejected as string | null;
};

describe("parseInlineSend", () => {
	it("reads alias+recipient=domain@alias-domain and preserves + in recipient local-part", () => {
		expect(parseInlineSend("Shop+Bob=Store.test@a.test")).toEqual({ aliasLocal: "shop", recipient: "bob@store.test" });
		expect(parseInlineSend("Shop+Bob+Tag=Store.test@a.test")).toEqual({ aliasLocal: "shop", recipient: "bob+tag@store.test" });
	});
	it("ignores addresses that are not inline sends", () => {
		for (const address of [
			"shop@a.test",
			"shop+tag@a.test",
			"shop+=x.test@a.test",
			"+bob=store.test@a.test",
			"shop+bob=store@a.test",
			"shop+bob=.store.test@a.test",
			"shop+bob=store..test@a.test",
			"shop+a=b=c.test@a.test",
		]) {
			expect(parseInlineSend(address)).toBeNull();
		}
	});
});

describe("inline send", () => {
	it("sends from an existing alias to the recipient when the owner writes, and keeps the contact", async () => {
		expect(await run(mail("me@home.test", "home.test"))).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.from)).toContain("shop@a.test");
		expect(JSON.stringify(sent[0]!.to)).toContain("bob@store.test");
		const contact = await db.prepare("SELECT email, sent_count FROM contacts WHERE alias_address = 'shop@a.test'").first<{ email: string; sent_count: number }>();
		expect(contact).toEqual({ email: "bob@store.test", sent_count: 1 });
	});

	it("creates a new alias on an active alias domain when the owner writes, then sends", async () => {
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("me@home.test", "home.test", freshTo), freshTarget, freshTo)).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.from)).toContain("fresh@a.test");
		expect(JSON.stringify(sent[0]!.to)).toContain("bob@store.test");
		const created = await db.prepare("SELECT address, note FROM aliases WHERE address = 'fresh@a.test'").first<{ address: string; note: string }>();
		expect(created).toEqual({ address: "fresh@a.test", note: "Created from inline send" });
	});

	it("rejects a stranger to a new alias and creates neither alias nor contact", async () => {
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("stranger@other.test", "other.test", freshTo), freshTarget, freshTo)).toMatch(/owner/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts").first()).toEqual({ n: 0 });
	});

	it("does not resurrect a soft-deleted alias", async () => {
		await db.prepare("UPDATE aliases SET deleted_at = 100 WHERE address = 'shop@a.test'").run();
		expect(await run(mail("me@home.test", "home.test"))).toMatch(/does not exist/i);
		expect(sent).toHaveLength(0);
	});

	it("rejects a new alias on a deactivated domain", async () => {
		await db.prepare("INSERT INTO domains (domain, active, created_at, updated_at) VALUES ('a.test', 0, 1, 1)").run();
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("me@home.test", "home.test", freshTo), freshTarget, freshTo)).toMatch(/deactivated/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
	});

	it("rejects the owner's address without a DMARC pass", async () => {
		expect(await run(mail("me@home.test", "other.test"))).toMatch(/owner/i);
		expect(sent).toHaveLength(0);
	});
});
