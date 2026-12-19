import { beforeEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../src/config";
import { parseInlineSend } from "../src/format";
import worker from "../src/index";
import { handleReverseAliasMail } from "../src/reply";
import { createRule } from "../src/rules";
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
		WORKERS_PLAN: "paid",
		EMAIL: { send: async (message: (typeof sent)[number]) => (sent.push(message), { messageId: `<s${sent.length}@test>` }) },
	} as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

const mail = (from: string, dmarcDomain: string, to = ADDRESS, subject = "Hello") =>
	`Authentication-Results: mx.cloudflare.net; spf=pass; dmarc=pass header.from=${dmarcDomain}\r\nFrom: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\nFresh message\r\n`;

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

const deliverEmail = async (to: string, from: string, raw: string, fromHeader = from) => {
	let rejected: string | null = null;
	const authResults = raw.match(/^Authentication-Results: (.*)$/im)?.[1]?.trim();
	await worker.email!(
		{
			to,
			from,
			headers: new Headers({
				From: fromHeader,
				To: to,
				Subject: "Hello",
				Date: "Sat, 19 Dec 2026 00:00:00 +0000",
				...(authResults ? { "Authentication-Results": authResults } : {}),
			}),
			raw: new Response(raw).body,
			rawSize: raw.length,
			setReject: (why: string) => void (rejected = why),
			forward: async () => undefined,
		} as never,
		env,
	);
	return rejected as string | null;
};

describe("parseInlineSend", () => {
	it("reads alias+recipient=domain@alias-domain and preserves + in recipient local-part", () => {
		expect(parseInlineSend("Shop+Bob=Store.test@a.test")).toEqual({ aliasLocal: "shop", recipient: "bob@store.test" });
		expect(parseInlineSend("Shop+Bob+Tag=Store.test@a.test")).toEqual({ aliasLocal: "shop", recipient: "bob+tag@store.test" });
	});
	it("ignores addresses that are not valid inline sends", () => {
		for (const address of [
			"shop@a.test",
			"shop+tag@a.test",
			"shop+=x.test@a.test",
			"+bob=store.test@a.test",
			"shop+bob=store@a.test",
			"shop+bob=.store.test@a.test",
			"shop+bob=store..test@a.test",
			"shop+a=b=c.test@a.test",
			"shop+bob=evil.123@a.test",
			"shop+bob=-bad-.test@a.test",
			"shop+bob,eve=store.test@a.test",
			"shop+<bob>=store.test@a.test",
			'shop+"bob"=store.test@a.test',
			"shop+bob\x00=store.test@a.test",
			".shop.+bob=store.test@a.test",
			"shop..a+bob=store.test@a.test",
			`${"a".repeat(65)}+bob=store.test@a.test`,
			`shop+${"b".repeat(65)}=store.test@a.test`,
		]) {
			expect(parseInlineSend(address)).toBeNull();
		}
	});
});

describe("inline send", () => {
	it("sends from an existing alias to the recipient when the owner writes, and reuses the contact", async () => {
		expect(await run(mail("me@home.test", "home.test"))).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.from)).toContain("shop@a.test");
		expect(JSON.stringify(sent[0]!.to)).toContain("bob@store.test");
		const first = await db.prepare("SELECT id, email, reverse_local, sent_count FROM contacts WHERE alias_address = 'shop@a.test'").first<{ id: string; email: string; reverse_local: string; sent_count: number }>();
		expect(first).toMatchObject({ email: "bob@store.test", sent_count: 1 });

		expect(await run(mail("me@home.test", "home.test"))).toBeNull();
		const second = await db.prepare("SELECT id, email, reverse_local, sent_count FROM contacts WHERE alias_address = 'shop@a.test'").first<{ id: string; email: string; reverse_local: string; sent_count: number }>();
		expect(second).toEqual({ ...first, sent_count: 2 });
	});

	it("creates a new alias on an active alias domain when the owner writes, inheriting domain attached_recipients_only", async () => {
		await db.prepare("INSERT INTO domains (domain, active, default_attached_recipients_only, created_at, updated_at) VALUES ('a.test', 1, 1, 1, 1)").run();
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("me@home.test", "home.test", freshTo), freshTarget, freshTo)).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.from)).toContain("fresh@a.test");
		expect(JSON.stringify(sent[0]!.to)).toContain("bob@store.test");
		const created = await db
			.prepare("SELECT address, note, attached_recipients_only FROM aliases WHERE address = 'fresh@a.test'")
			.first<{ address: string; note: string; attached_recipients_only: number }>();
		expect(created).toEqual({ address: "fresh@a.test", note: "Created from inline send", attached_recipients_only: 1 });
	});

	it("enforces domain default_attached_recipients_only against rule-only recipients on new inline aliases", async () => {
		await db.prepare("INSERT INTO domains (domain, active, default_attached_recipients_only, created_at, updated_at) VALUES ('a.test', 1, 1, 1, 1)").run();
		await db.prepare("INSERT INTO recipients (id, email, can_reply_send, active, created_at, updated_at) VALUES ('r_alt', 'alt@home.test', 1, 1, 1, 1)").run();
		await createRule(db, {
			name: "Forward to alt",
			operator: "AND",
			conditions: [{ type: "sender", match: "contains", values: ["@"] }],
			actions: [{ type: "forwardTo", value: "alt@home.test" }],
			forwards: true,
			replies: false,
			sends: false,
			active: true,
		});
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("alt@home.test", "home.test", freshTo), freshTarget, freshTo)).toMatch(/owner/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
	});

	it("rejects a stranger to a new alias with zero DB writes (aliases, contacts, events)", async () => {
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("stranger@other.test", "other.test", freshTo), freshTarget, freshTo)).toMatch(/owner/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts").first()).toEqual({ n: 0 });
		expect(await db.prepare("SELECT COUNT(*) AS n FROM events").first()).toEqual({ n: 0 });
	});

	it("does not leak domain deactivation or write events to a stranger", async () => {
		await db.prepare("INSERT INTO domains (domain, active, created_at, updated_at) VALUES ('a.test', 0, 1, 1)").run();
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("stranger@other.test", "other.test", freshTo), freshTarget, freshTo)).toMatch(/owner/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM events").first()).toEqual({ n: 0 });
	});

	it("does not resurrect a soft-deleted alias", async () => {
		await db.prepare("UPDATE aliases SET deleted_at = 100 WHERE address = 'shop@a.test'").run();
		expect(await run(mail("me@home.test", "home.test"))).toMatch(/does not exist/i);
		expect(sent).toHaveLength(0);
	});

	it("rejects a new alias on a deactivated domain when the owner writes", async () => {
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

	it("rejects inline sends targeting own alias or reverse-alias domains (loop prevention)", async () => {
		for (const target of [
			{ aliasAddress: "fresh@a.test", recipient: "shop@a.test" },
			{ aliasAddress: "fresh@a.test", recipient: "reply+abc@r.a.test" },
		]) {
			const to = `fresh+${target.recipient.replace("@", "=")}@a.test`;
			expect(await run(mail("me@home.test", "home.test", to), target, to)).toMatch(/loop/i);
		}
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts").first()).toEqual({ n: 0 });
	});

	it("rejects when blocked by a sends rule without creating an orphan alias or contact", async () => {
		await createRule(db, {
			name: "Block store.test",
			operator: "AND",
			conditions: [{ type: "sender", match: "ends with", values: ["@store.test"] }],
			actions: [{ type: "block", value: "" }],
			forwards: false,
			replies: false,
			sends: true,
			active: true,
		});
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("me@home.test", "home.test", freshTo), freshTarget, freshTo)).toMatch(/blocked by the rule/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts").first()).toEqual({ n: 0 });
	});

	it("rejects when recipient can_reply_send is disabled without creating an alias or contact", async () => {
		await db.prepare("INSERT INTO recipients (id, email, can_reply_send, active, created_at, updated_at) VALUES ('r_me', 'me@home.test', 0, 1, 1, 1)").run();
		const freshTo = "fresh+bob=store.test@a.test";
		const freshTarget = { aliasAddress: "fresh@a.test", recipient: "bob@store.test" };
		expect(await run(mail("me@home.test", "home.test", freshTo), freshTarget, freshTo)).toMatch(/not allowed to reply or send/i);
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts").first()).toEqual({ n: 0 });
	});

	it("rejects a disabled existing alias and a blocked contact", async () => {
		await db.prepare("UPDATE aliases SET forward_mode = 'none', forward_enabled = 0 WHERE address = 'shop@a.test'").run();
		expect(await run(mail("me@home.test", "home.test"))).toMatch(/turned off/i);
		expect(sent).toHaveLength(0);

		await db.prepare("UPDATE aliases SET forward_mode = 'all', forward_enabled = 1 WHERE address = 'shop@a.test'").run();
		await db
			.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, blocked, num_id, created_at) VALUES ('ct_1', 'shop@a.test', 'bob@store.test', 'rbob', 1, 1, 1)")
			.run();
		expect(await run(mail("me@home.test", "home.test"))).toMatch(/blocked/i);
		expect(sent).toHaveLength(0);
	});
});

describe("email() handler inline send routing", () => {
	it("routes owner inline sends through email() and creates the new alias", async () => {
		const freshTo = "fresh+bob=store.test@a.test";
		const rejected = await deliverEmail(freshTo, "me@home.test", mail("me@home.test", "home.test", freshTo));
		expect(rejected).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.from)).toContain("fresh@a.test");
		expect(JSON.stringify(sent[0]!.to)).toContain("bob@store.test");
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toEqual({ address: "fresh@a.test" });
	});

	it("keeps +extension inbound forwarding working for external senders even when the tag contains = and .", async () => {
		const extTo = "shop+ref=amazon.com@a.test";
		const raw = `From: orders@amazon.com\r\nTo: ${extTo}\r\nSubject: Order shipped\r\nMessage-ID: <m1@amazon.com>\r\nContent-Type: text/plain\r\n\r\nYour package is on the way\r\n`;
		const rejected = await deliverEmail(extTo, "orders@amazon.com", raw);
		expect(rejected).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.to)).toContain("me@home.test");
		expect(await db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE address = 'shop+ref=amazon.com@a.test'").first()).toEqual({ n: 0 });
	});

	it("lets an existing literal alias win over inline send parsing", async () => {
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('literal+bob=store.test@a.test', 2, 'u2', 'all', 1, 1, 1)")
			.run();
		const to = "literal+bob=store.test@a.test";
		const raw = `From: orders@amazon.com\r\nTo: ${to}\r\nSubject: Direct\r\nMessage-ID: <m2@amazon.com>\r\nContent-Type: text/plain\r\n\r\nDirect inbound\r\n`;
		const rejected = await deliverEmail(to, "orders@amazon.com", raw);
		expect(rejected).toBeNull();
		expect(sent).toHaveLength(1);
		expect(JSON.stringify(sent[0]!.to)).toContain("me@home.test");
	});

	it.each([true, false])("answers a forged From alike whether or not it names the owner's mailbox (catch-all %s)", async (catchAll) => {
		await saveSettings(db, { ...(await loadSettings(db)), createAliasesFromMail: catchAll });
		const outcomes: unknown[] = [];
		for (const [index, [from, envelope, dmarcDomain]] of [
			["guess@home.test", "spoof@evil.test", "evil.test"],
			["me@home.test", "spoof@evil.test", "evil.test"],
			["spoof@evil.test", "me@home.test", "evil.test"],
		].entries()) {
			sent = [];
			const to = `fresh${index}+bob=store.test@a.test`;
			const rejected = await deliverEmail(to, envelope!, mail(from!, dmarcDomain!, to), from);
			// Never sent on to bob: at most forwarded to the owner, like any other mail.
			expect(JSON.stringify(sent.map((message) => message.to))).not.toContain("bob@store.test");
			expect(await db.prepare("SELECT address FROM aliases WHERE address = ?").bind(`fresh${index}@a.test`).first()).toBeNull();
			outcomes.push({ rejected, sent: sent.length });
		}
		expect(outcomes[0]).toEqual(catchAll ? { rejected: null, sent: 1 } : { rejected: "This address does not exist", sent: 0 });
		expect(outcomes[1]).toEqual(outcomes[0]);
		expect(outcomes[2]).toEqual(outcomes[0]);
	});

	it("trusts only Cloudflare's own Authentication-Results, the first one", async () => {
		const to = "shop+bob=store.test@a.test";
		const raw = mail("me@home.test", "home.test", to).replace(
			/^Authentication-Results: (.*)\r\n/,
			"Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=home.test, $1\r\n",
		);
		await deliverEmail(to, "me@home.test", raw);
		expect(JSON.stringify(sent.map((message) => message.to))).not.toContain("bob@store.test");
	});

	it("never sends an automatic reply through an inline address, even when automatic replies are on", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), sendAutoReplies: true });
		const to = "fresh+bob=store.test@a.test";
		const raw = mail("me@home.test", "home.test", to).replace("Subject:", "Auto-Submitted: auto-replied\r\nSubject:");
		expect(await deliverEmail(to, "me@home.test", raw)).toBeNull();
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT address FROM aliases WHERE address = 'fresh@a.test'").first()).toBeNull();
	});
});
