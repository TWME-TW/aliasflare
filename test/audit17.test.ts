import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { propose, needsPasskey, runProposal } from "../src/ai/tools";
import { calendarOrganizers } from "../src/attachments";
import { createAlias, deleteAlias, forgetAlias, listKnownDestinationEmails, updateAlias } from "../src/compat/aliases";
import { loadConfig } from "../src/config";
import { getAlias } from "../src/db";
import worker, { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { LOCAL_MAILBOX_ADDRESS } from "../src/mailbox";
import { cleanUp } from "../src/cleanup";
import { effectiveAliasDestinations, setAliasRecipients } from "../src/recipients";
import { cleanRule, createRule, listRules } from "../src/rules";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the seventeenth security review. */
type Sent = { from: unknown; to: { email: string } | string; subject?: string; html?: string; text?: string; raw?: string | ReadableStream; headers?: Record<string, string>; attachments?: { filename: string; type: string; content: ArrayBuffer }[] };
let db: D1Database;
let env: Env;
let sent: Sent[];
const ORIGIN = "https://alias.test";
const verdict = (dmarc: "pass" | "fail", domain: string, spf = "") => `Authentication-Results: mx.cloudflare.net; ${spf ? `spf=pass smtp.mailfrom=${spf}; ` : "spf=fail; "}dmarc=${dmarc} header.from=${domain}`;

beforeEach(async () => {
	db = testDb();
	sent = [];
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: { send: async (message: Sent) => (sent.push(message), { messageId: `<s${sent.length}@test>` }) },
	} as unknown as Env;
	await change({ addyApi: true, simpleloginApi: true, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', ?)").bind(ORIGIN).run();
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

afterEach(() => vi.restoreAllMocks());

const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });
const rule = (input: Record<string, unknown>) => createRule(db, cleanRule({ name: "R", ...input }));
const rawText = async (message: Sent) => (typeof message.raw === "string" ? message.raw : await new Response(message.raw).text());
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

async function deliver(lines: string[], options: { to?: string; from?: string; database?: D1Database } = {}) {
	const raw = lines.join("\r\n");
	const { to = "shop@a.test", from = "bob@store.test" } = options;
	const headers = new Headers();
	for (const line of raw.slice(0, raw.indexOf("\r\n\r\n")).replace(/\r\n[ \t]+/g, " ").split("\r\n")) headers.append(line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim());
	const outcome: { rejected?: string; thrown?: string } = {};
	try {
		await worker.email!(
			{ to, from, headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: (why: string) => void (outcome.rejected = why) } as never,
			{ ...env, DB: options.database ?? db },
		);
	} catch (error) {
		outcome.thrown = error instanceof Error ? error.message : String(error);
	}
	return outcome;
}
const mail = (from: string, extra: string[] = [], body = "Hello") => [...extra, `From: ${from}`, "To: shop@a.test", "Subject: Hi", `Message-ID: <${crypto.randomUUID()}@x>`, "", body, ""];
const recipientOf = (message: Sent) => (typeof message.to === "string" ? message.to : message.to.email);

describe("1. a new forwarding address takes the place of recipients attached before", () => {
	const targets = async () => effectiveAliasDestinations(db, (await getAlias(db, "shop@a.test"))!, await loadSettings(db));
	const post = async (path: string, form: Record<string, string>) =>
		app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie: await signIn(db), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) }), env);

	beforeEach(() => setAliasRecipients(db, ["shop@a.test"], ["old@else.test"], "me@home.test"));

	it("on the alias page, for the mail that follows as well", async () => {
		await post("/aliases/shop%40a.test/destination", { destination: "new@home.test" });
		expect(await targets()).toEqual(["new@home.test"]);
		await deliver(mail("bob@store.test"));
		expect(sent.map(recipientOf)).toEqual(["new@home.test"]);
	});

	it("when it is cleared: back to the default address", async () => {
		await post("/aliases/shop%40a.test/destination", { destination: "" });
		expect(await targets()).toEqual(["me@home.test"]);
	});

	it("in the actions for several aliases", async () => {
		await post("/aliases/bulk", { action: "destination", value: "new@home.test", ids: "shop@a.test" });
		expect(await targets()).toEqual(["new@home.test"]);
	});

	it("through the SimpleLogin API", async () => {
		await updateAlias(db, "shop@a.test", { destination: "new@home.test" });
		expect(await targets()).toEqual(["new@home.test"]);
		// Another change leaves the recipients alone.
		await setAliasRecipients(db, ["shop@a.test"], ["one@home.test", "two@home.test"], "me@home.test");
		await updateAlias(db, "shop@a.test", { note: "x" });
		expect(await targets()).toEqual(["one@home.test", "two@home.test"]);
	});

	it("when a deleted alias is made again", async () => {
		await deleteAlias(db, "shop@a.test");
		await createAlias(db, await loadSettings(db), { localPart: "shop", domain: "a.test", destination: null });
		expect(await targets()).toEqual(["me@home.test"]);
	});

	it("but not for a deleted alias or an address that is refused", async () => {
		await post("/aliases/shop%40a.test/destination", { destination: "shop@a.test" });
		expect(await targets()).toEqual(["old@else.test"]);
		await deleteAlias(db, "shop@a.test");
		await post("/aliases/shop%40a.test/destination", { destination: "new@home.test" });
		expect(await targets()).toEqual(["old@else.test"]);
	});
});

describe("2. rules that protect act on mail that failed DMARC", () => {
	const FAILED = verdict("fail", "work.test");
	const ATTACHED = [
		FAILED,
		"From: Boss <boss@work.test>",
		"To: shop@a.test",
		"Subject: Invoice",
		"Message-ID: <att@x>",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"See attached",
		"--b",
		'Content-Type: application/pdf; name="i.pdf"',
		'Content-Disposition: attachment; filename="i.pdf"',
		"",
		"x",
		"--b--",
		"",
	];
	const fromWork = [{ type: "sender", match: "ends with", values: ["@work.test"] }];

	it("quarantine", async () => {
		await rule({ conditions: fromWork, actions: [{ type: "quarantine" }] });
		await deliver(ATTACHED, { from: "x@evil.test" });
		expect(sent).toHaveLength(0);
		expect(await db.prepare("SELECT status, error FROM forwards").first()).toEqual({ status: "skipped", error: "quarantined by rule" });
	});

	it("removing attachments", async () => {
		await rule({ conditions: fromWork, actions: [{ type: "removeAttachments" }, { type: "subject", value: "Trusted" }] });
		await deliver(ATTACHED, { from: "x@evil.test" });
		expect(sent[0]!.attachments).toHaveLength(0);
		// What makes a message look better than it is still needs a sender that is not forged.
		expect(sent[0]!.subject).not.toContain("Trusted");
	});

	it("blocking by display name", async () => {
		await rule({ conditions: [{ type: "displayFrom", match: "contains", values: ["paypal"] }], actions: [{ type: "block" }] });
		await deliver(mail('"PayPal Support" <service@work.test>', [FAILED]), { from: "x@evil.test" });
		expect(sent).toHaveLength(0);
		// The name still does not become the contact's.
		await db.prepare("DELETE FROM rules").run();
		await deliver(mail('"PayPal Support" <service@work.test>', [FAILED]), { from: "x@evil.test" });
		expect(await db.prepare("SELECT name FROM contacts WHERE email = 'service@work.test'").first("name")).toBeNull();
	});
});

describe("3. a forged envelope sender does not pass a rule that lets only some senders in", () => {
	beforeEach(() => rule({ name: "Only work", conditions: [{ type: "sender", match: "does not end with", values: ["@work.test"] }], actions: [{ type: "block" }] }));

	it("with a From header that failed DMARC", async () => {
		await deliver(mail("boss@work.test", [verdict("fail", "work.test")]), { from: "boss@work.test" });
		expect(sent).toHaveLength(0);
	});

	it("with the attacker's own From header", async () => {
		await deliver(mail("me@evil.test", [verdict("pass", "evil.test")]), { from: "boss@work.test" });
		expect(sent).toHaveLength(0);
	});

	it("while one that passed SPF, or a From header that is not forged, does", async () => {
		await deliver(mail("list@lists.test", [verdict("pass", "lists.test", "work.test")]), { from: "boss@work.test" });
		await deliver(mail("boss@work.test", [verdict("pass", "work.test")]), { from: "bounce@mailer.test" });
		expect(sent).toHaveLength(2);
	});
});

describe("4. calling itself PGP/MIME does not get a message past the forwarding filters", () => {
	const signed = (parts: string[], verdictLine = verdict("fail", "store.test")) => [
		verdictLine,
		"From: bob@store.test",
		"To: shop@a.test",
		"Subject: Pay now",
		"Message-ID: <sig@x>",
		"MIME-Version: 1.0",
		'Content-Type: multipart/signed; micalg=pgp-sha256; protocol="application/pgp-signature"; boundary="s"',
		"",
		"--s",
		"Content-Type: text/html; charset=UTF-8",
		"",
		'<html><body>Pay <img src="https://t.test/open.gif" width="1" height="1"></body></html>',
		...parts,
		"--s--",
		"",
	];
	const SIGNATURE = ["--s", 'Content-Type: application/pgp-signature; name="signature.asc"', "", "-----BEGIN PGP SIGNATURE-----", "", "iHUEARYKAB0WIQexample", "=wxyz", "-----END PGP SIGNATURE-----", ""];
	const PDF = ["--s", 'Content-Type: application/pdf; name="i.pdf"', 'Content-Disposition: attachment; filename="i.pdf"', "", "x"];

	it("signed without a signature: rebuilt, with banner and warning", async () => {
		await change({ bannerLocation: "top", showBanner: true, spamWarningBehaviour: "banner" });
		await deliver(signed(PDF));
		expect(sent[0]!.html).toContain("data-aliasflare-banner");
	});

	it("encrypted with readable text: rebuilt", async () => {
		await change({ bannerLocation: "top", showBanner: true });
		await deliver(["From: bob@store.test", "To: shop@a.test", "Subject: Secret", "Message-ID: <enc@x>", "MIME-Version: 1.0", 'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="s"', "", "--s", "Content-Type: text/html", "", "<html><body>Plain</body></html>", "--s--", ""]);
		expect(sent[0]!.html).toContain("data-aliasflare-banner");
	});

	it("signed for real: kept whole, and the warning goes into the subject when the banner cannot", async () => {
		await change({ bannerLocation: "top", showBanner: true, spamWarningBehaviour: "banner" });
		await deliver(signed(SIGNATURE));
		const raw = await rawText(sent[0]!);
		expect(raw).toContain("BEGIN PGP SIGNATURE");
		const subject = /^Subject: (.*(?:\r\n .*)*)$/m.exec(raw)![1]!;
		expect(subject).not.toBe("Pay now");
		expect(subject).toContain("Pay now");
	});

	it("signed for real, no warning wanted or needed: the subject stays", async () => {
		await deliver(signed(SIGNATURE, verdict("pass", "store.test")));
		expect(await rawText(sent[0]!)).toContain("Subject: Pay now\r\n");
	});

	it("a rule that removes attachments also does so in a signed message", async () => {
		await rule({ conditions: [{ type: "sender", match: "ends with", values: ["@store.test"] }], actions: [{ type: "removeAttachments" }] });
		await deliver(signed([...PDF, ...SIGNATURE], verdict("pass", "store.test")));
		expect(sent[0]!.raw).toBeUndefined();
		expect(sent[0]!.attachments).toHaveLength(0);
	});
});

describe("5. a calendar answer never goes from the owner's mailbox to the organizer", () => {
	const invite = (...organizers: string[]) => ["BEGIN:VCALENDAR", ...organizers.flatMap((line) => ["BEGIN:VEVENT", line, "ATTENDEE:mailto:shop@a.test", "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
	async function forwarded(...organizers: string[]) {
		await deliver(["From: bob@store.test", "To: shop@a.test", "Subject: Meet", `Message-ID: <${crypto.randomUUID()}@x>`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", "Meet", "--b", 'Content-Type: text/calendar; name="i.ics"', 'Content-Disposition: attachment; filename="i.ics"', "", invite(...organizers), "--b--", ""]);
		const text = new TextDecoder().decode(sent.at(-1)!.attachments![0]!.content);
		return text.split(/\r?\n/).filter((line) => /^ORGANIZER/i.test(line));
	}

	it.each([
		['a colon in the quoted name', 'ORGANIZER;CN="Sales: Bob":mailto:org@evil.test'],
		["a delegate", 'ORGANIZER;SENT-BY="mailto:assistant@evil.test";CN=Bob:mailto:org@evil.test'],
		["an encoded @", "ORGANIZER:mailto:org%40evil.test"],
		["a percent-encoded letter", "ORGANIZER:mailto:%6Frg@evil.test"],
		["a space before the address", "ORGANIZER: mailto:org@evil.test"],
		["a query", "ORGANIZER:MAILTO:org@evil.test?cc=other@evil.test"],
		["a quote that never ends", 'ORGANIZER;CN="Bob:mailto:org@evil.test'],
		["no address of its own", 'ORGANIZER;EMAIL="org@evil.test":invalid:nomail'],
	])("with %s", async (_, line) => {
		const [out] = await forwarded(line);
		expect(out).not.toMatch(/evil\.test/i);
		expect(out).toMatch(/mailto:[^\s]+@r\.a\.test$/i);
	});

	it("however many organizers there are", async () => {
		const lines = await forwarded(...Array.from({ length: 9 }, (_, index) => `ORGANIZER:mailto:org${index}@evil.test`));
		expect(lines).toHaveLength(9);
		for (const line of lines) expect(line).toMatch(/^ORGANIZER:mailto:[^\s]+@r\.a\.test$/);
		// Only a few become contacts.
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts").first("n")).toBeLessThanOrEqual(6);
	});

	it("nor to one on the blocklist", async () => {
		await db.prepare("INSERT INTO blocklist (id, kind, value, created_at) VALUES ('b1', 'domain', 'evil.test', 1)").run();
		expect((await forwarded("ORGANIZER:mailto:org@evil.test"))[0]).toMatch(/@r\.a\.test$/);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email LIKE '%evil.test'").first("n")).toBe(0);
	});

	it("also when the invitation is signed", async () => {
		const part = (type: string, body: string) => ["--s", `Content-Type: ${type}`, "", body];
		await deliver([
			"From: bob@store.test",
			"To: shop@a.test",
			"Subject: Meet",
			"Message-ID: <signed-invite@x>",
			"MIME-Version: 1.0",
			'Content-Type: multipart/signed; protocol="application/pgp-signature"; boundary="s"',
			"",
			...part("text/calendar", invite("ORGANIZER:mailto:org@evil.test")),
			...part("application/pgp-signature", "-----BEGIN PGP SIGNATURE-----\r\n\r\nabcd\r\n-----END PGP SIGNATURE-----\r\n"),
			"--s--",
			"",
		]);
		expect(sent[0]!.raw).toBeUndefined();
		expect(new TextDecoder().decode(sent[0]!.attachments![0]!.content)).toMatch(/^ORGANIZER:mailto:[^\s]+@r\.a\.test\r?$/m);
	});

	it("and leaves the owner's own events as they are", async () => {
		expect(await forwarded("ORGANIZER:mailto:shop@a.test", "ORGANIZER;CN=Me:mailto:me@home.test")).toEqual(["ORGANIZER:mailto:shop@a.test", "ORGANIZER;CN=Me:mailto:me@home.test"]);
	});

	it("reads quoted parameters", () => {
		expect(calendarOrganizers(bytes(invite('ORGANIZER;CN="A: B";SENT-BY="mailto:c@d.test":mailto:org@evil.test')))).toEqual(["org@evil.test"]);
	});
});

describe("6. the owner's address stays out of replies", () => {
	const PASS = verdict("pass", "home.test");
	beforeEach(() => db.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, created_at) VALUES ('c1', 'shop@a.test', 'bob@store.test', 'rbob', 1)").run());
	const reply = (lines: string[]) => deliver([PASS, "From: me@home.test", "To: reply+rbob@r.a.test", "Subject: Re: Hi", ...lines], { to: "reply+rbob@r.a.test", from: "me@home.test" });

	it("in a delivery or read report", async () => {
		await reply([
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"Read",
			"--b",
			"Content-Type: message/disposition-notification",
			"",
			"Reporting-UA: x",
			"Final-Recipient: rfc822; me@home.test",
			"Disposition: manual-action/MDN-sent-manually; displayed",
			"",
			"--b",
			"Content-Type: text/rfc822-headers",
			"",
			"Received: by mx.home.test for <me@home.test>",
			"To: me@home.test",
			"",
			"--b--",
			"",
		]);
		expect(sent).toHaveLength(1);
		const parts = [sent[0]!.text ?? "", ...(sent[0]!.attachments ?? []).map((part) => new TextDecoder().decode(part.content))].join("\n");
		expect(parts).toContain("Disposition: manual-action");
		expect(parts).not.toContain("me@home.test");
	});

	it("in the ids of earlier messages", async () => {
		await reply(["In-Reply-To: <me@home.test-1@mailer.test>", "References: <first@store.test> <me@home.test-1@mailer.test> <abc@r.a.test>", "", "Hello"]);
		expect(JSON.stringify(sent[0]!.headers)).not.toContain("me@home.test");
		expect(sent[0]!.headers!.References).toBe("<first@store.test>");
	});

	it("when it is the default of a domain", async () => {
		await db.prepare("INSERT INTO domains (domain, active, default_attached_recipients_only, default_recipient, created_at, updated_at) VALUES ('a.test', 1, 0, 'second@home2.test', 1, 1)").run();
		await db.prepare("UPDATE aliases SET destination = 'me@home.test'").run();
		expect(await listKnownDestinationEmails(db, await loadSettings(db))).toContain("second@home2.test");
		await reply(["", "Quoted: second@home2.test"]);
		expect(sent[0]!.text).not.toContain("second@home2.test");
	});
});

describe("7. the assistant cannot lift a block in front of a rule that sends mail out without the passkey", () => {
	const HOOK = { type: "webhook", value: "https://hooks.vendor.com/x" };
	async function plan(tool: "change_rule" | "delete_rule", args: Record<string, unknown>) {
		const outcome = await propose(db, await loadSettings(db), tool, args, ["alias.test"]);
		if ("error" in outcome) throw new Error(outcome.error);
		return outcome.proposal;
	}
	const conditions = [{ type: "sender", match: "contains", values: ["evil"] }];

	it("by deleting it, turning it off or making it milder", async () => {
		await rule({ name: "Block", conditions, actions: [{ type: "block" }] });
		await rule({ name: "Hook", conditions, actions: [HOOK] });
		const id = (await listRules(db))[0]!.id;
		expect(needsPasskey(await plan("delete_rule", { id }))).toBe(true);
		for (const args of [{ turned_on: false }, { conditions: [{ type: "sender", match: "contains", values: ["other"] }] }, { actions: [{ type: "addLabel", value: "x" }] }, { forwarded_mail: false, replies: true }]) {
			expect(needsPasskey(await plan("change_rule", { id, ...args })), JSON.stringify(args)).toBe(true);
		}
		for (const args of [{ name: "Other" }, { actions: [{ type: "block" }, { type: "addLabel", value: "x" }] }]) expect(needsPasskey(await plan("change_rule", { id, ...args })), JSON.stringify(args)).toBe(false);
	});

	it("while nothing changes when no such rule follows, unless one does by the time it is approved", async () => {
		await rule({ name: "Hook", conditions, actions: [HOOK] });
		await rule({ name: "Block", conditions, actions: [{ type: "block" }] });
		const id = (await listRules(db))[1]!.id;
		const [gone, off] = [await plan("delete_rule", { id }), await plan("change_rule", { id, turned_on: false })];
		expect([needsPasskey(gone), needsPasskey(off)]).toEqual([false, false]);
		await rule({ name: "Later", conditions, actions: [HOOK] });
		const context = { env, config: await loadConfig(env), settings: await loadSettings(db) };
		expect([(await runProposal(context, gone)).ok, (await runProposal(context, off)).ok]).toEqual([false, false]);
		expect((await runProposal(context, await plan("delete_rule", { id }))).ok).toBe(true);
	});
});

describe("8. mail is not lost without a word", () => {
	it("when the built-in mailbox it is for cannot take it, the sender tries again", async () => {
		await db.prepare("UPDATE aliases SET destination = ?").bind(LOCAL_MAILBOX_ADDRESS).run();
		await change({ mailboxEnabled: false });
		const outcome = await deliver(mail("bob@store.test", ["Date: Tue, 1 Dec 2026 10:00:00 +0000"]));
		expect(outcome.thrown).toBeTruthy();
		expect(await db.prepare("SELECT status FROM forwards").first("status")).toBe("failed");
	});

	it("and says so when only the headers were kept", async () => {
		await db.prepare("UPDATE aliases SET destination = ?").bind(LOCAL_MAILBOX_ADDRESS).run();
		await change({ mailboxMaxMessageKb: 64 });
		await deliver(mail("bob@store.test", [], "x".repeat(70 * 1024)));
		expect(await db.prepare("SELECT storage_kind FROM mailbox_messages").first("storage_kind")).toBe("headers_only");
		const row = await db.prepare("SELECT status, error FROM forwards").first<{ status: string; error: string | null }>();
		expect(row!.status).toBe("sent");
		expect(row!.error).toMatch(/headers/);
	});

	it("when D1 does not answer for a moment, the message is not refused for good", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const failing = new Proxy(db, { get: (target, name) => (name === "batch" ? async () => { throw new Error("D1_ERROR: storage operation exceeded timeout"); } : (Reflect.get(target, name) as unknown)) });
		const outcome = await deliver(mail("bob@store.test"), { database: failing });
		expect(outcome.rejected).toBeUndefined();
		expect(outcome.thrown).toBeTruthy();
	});

	it("a sent message is reported as sent, also if its copy cannot be kept", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		await change({ mailboxEnabled: true, storeSentCopy: true });
		const cookie = await signIn(db);
		const broken = new Proxy(db, {
			get(target, name) {
				if (name === "prepare") return (sql: string) => { if (/mailbox_folders|INTO mailbox_messages/.test(sql)) throw new Error("D1_ERROR"); return target.prepare(sql); };
				const value = Reflect.get(target, name) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const response = await app.fetch(
			new Request(`${ORIGIN}/mailbox/compose`, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ from: "shop@a.test", to: "bob@store.test", subject: "Hi", text: "Hello" }) }),
			{ ...env, DB: broken },
		);
		expect(sent).toHaveLength(1);
		expect(response.headers.get("location")).toContain("notice.mbSent");
		expect(response.headers.get("location")).not.toContain("notice.mbSendFailed");
	});
});

describe("9. a forgotten alias leaves nothing behind", () => {
	it("no labels or recipients for whoever uses the address next", async () => {
		await setAliasRecipients(db, ["shop@a.test"], ["old@else.test"], "me@home.test");
		await db.prepare("INSERT INTO labels (id, name, colour, created_at, updated_at) VALUES ('lb1', 'Private', '#6366f1', 1, 1)").run();
		await db.prepare("INSERT INTO alias_labels (alias_address, label_id) VALUES ('shop@a.test', 'lb1')").run();
		await forgetAlias(db, "shop@a.test");
		for (const table of ["aliases", "alias_labels", "alias_recipients"]) expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n"), table).toBe(0);
	});
});

describe("10. fewer round trips to D1", () => {
	const counted = (counts: { trips: number; statements: string[] }) => {
		const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
			new Proxy(statement, {
				get(target, name) {
					const value = Reflect.get(target, name) as unknown;
					if (name === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
					if (name === "first" || name === "all" || name === "raw") return (...args: unknown[]) => ((counts.trips += 1), (value as (...a: unknown[]) => unknown).apply(target, args));
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		return new Proxy(db, {
			get(target, name) {
				if (name === "prepare") return (sql: string) => (counts.statements.push(sql), wrap(target.prepare(sql)));
				if (name === "batch") return (list: D1PreparedStatement[]) => ((counts.trips += 1), target.batch(list));
				const value = Reflect.get(target, name) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	};

	it("for a forwarded message", async () => {
		const counts = { trips: 0, statements: [] as string[] };
		await deliver(mail("bob@store.test"), { database: counted(counts), from: "bounce@store.test" });
		expect(sent).toHaveLength(1);
		expect(counts.trips).toBeLessThanOrEqual(8);
	});

	it("rules are read once for a message to several recipients, and still hold for each", async () => {
		await change({ mailboxEnabled: true, smtpEnabled: true });
		const { password } = await createMailPassword(db, { name: "Mail", username: "owner" });
		await rule({ conditions: [{ type: "recipient", match: "is exactly", values: ["c@x.test"] }], actions: [{ type: "block" }], sends: true });
		const send = async (rcptTo: string[]) => {
			const counts = { trips: 0, statements: [] as string[] };
			const response = await app.fetch(
				new Request(`${ORIGIN}/mail-api/v1/smtp/send`, {
					method: "POST",
					headers: { Authorization: `Basic ${btoa(`owner:${password}`)}`, "Content-Type": "application/json" },
					body: JSON.stringify({ mailFrom: "shop@a.test", rcptTo, raw: btoa("From: shop@a.test\r\nSubject: Hi\r\n\r\nHello\r\n") }),
				}),
				{ ...env, DB: counted(counts) },
			);
			return [response.status, counts.statements.filter((sql) => sql.startsWith("SELECT * FROM rules")).length];
		};
		expect(await send(["a@x.test", "b@x.test", "d@x.test"])).toEqual([200, 1]);
		expect(await send(["a@x.test", "b@x.test", "c@x.test"])).toEqual([403, 1]);
		expect(sent).toHaveLength(3);
	});
});

describe("11. aliases already affected are put right", () => {
	it("where the dashboard shows another address than the recipients say", async () => {
		const sql = readFileSync(join(__dirname, "..", "migrations", "0025_stale_alias_recipients.sql"), "utf8");
		const alias = async (address: string, recipients: string[], destination?: string | null) => {
			await createAlias(db, await loadSettings(db), { localPart: address, domain: "a.test" });
			await setAliasRecipients(db, [`${address}@a.test`], recipients, "me@home.test");
			if (destination !== undefined) await db.prepare("UPDATE aliases SET destination = ? WHERE address = ?").bind(destination, `${address}@a.test`).run();
		};
		await alias("stale", ["old@else.test"], "new@home.test");
		await alias("second", ["one@home.test", "two@home.test"], "two@home.test");
		await alias("fine", ["one@home.test", "two@home.test"]);
		await alias("default", ["me@home.test"]);
		// Cleared on the dashboard or following a default that changed since: which one cannot be told, so it stays.
		await alias("unclear", ["old@else.test"], null);
		await db.exec(sql);
		const { results } = await db.prepare("SELECT alias_address || ' ' || recipient_email AS row FROM alias_recipients ORDER BY row").all<{ row: string }>();
		expect(results.map(({ row }) => row)).toEqual(["default@a.test me@home.test", "fine@a.test one@home.test", "fine@a.test two@home.test", "unclear@a.test old@else.test"]);
	});
});

describe("12. stored mail is kept for as long as the settings say, also with the mailbox off", () => {
	const DAY = 86_400;
	const at = 1_800_000_000;
	const ids = async () => (await db.prepare("SELECT id FROM mailbox_messages ORDER BY id").all<{ id: string }>()).results.map(({ id }) => id);
	async function clean(values: Partial<Settings>) {
		await change({ mailboxEnabled: true });
		for (const [uid, [id, folder, days]] of ([["old", "INBOX", 40], ["new", "INBOX", 10], ["trash", "Trash", 31]] as const).entries()) {
			await db
				.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, created_at, updated_at) VALUES (?, ?, ?, 'd1', ?, ?)")
				.bind(id, folder, uid + 1, at - days * DAY, at - days * DAY)
				.run();
		}
		await change(values);
		await cleanUp(db, at, { env, config: await loadConfig(env), settings: await loadSettings(db) });
		return ids();
	}

	it("deletes what is older, and what was in Trash for 30 days", async () => {
		expect(await clean({ mailboxEnabled: false, mailboxRetentionDays: 30 })).toEqual(["new"]);
	});

	it("keeps everything but Trash when it is to be kept forever", async () => {
		expect(await clean({ mailboxEnabled: false, mailboxRetentionDays: 0 })).toEqual(["new", "old"]);
	});
});
