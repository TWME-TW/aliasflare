import PostalMime from "postal-mime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import worker, { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { LOCAL_MAILBOX_ADDRESS, storeMailboxMessage } from "../src/mailbox";
import { setAliasRecipients } from "../src/recipients";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { cleanupMailbox, deleteAliasMailboxMessages, deleteMailboxMessagesInFolder, listMailboxMessages } from "../src/mailbox";
import { forkChat } from "../src/ai/agent";
import { createApiKey } from "../src/apikeys";
import { createRule, listRules } from "../src/rules";
import { headerBytes } from "../src/streams";
import { generateKey } from "openpgp";
import { readOpenAiStream } from "../src/ai/stream";
import { isSafeRegex } from "../src/domain-settings";
import { singleSender } from "../src/reply";
import { signS3Request } from "../src/storage";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the twentieth security review. */
type Sent = { from: unknown; to: { email: string } | string; subject?: string; html?: string; text?: string; attachments?: { filename: string; type: string; content: ArrayBuffer }[] };
let db: D1Database;
let env: Env;
let sent: Sent[];
let forwarded: string[];
const ORIGIN = "https://alias.test";
const PASS = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=home.test";

const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });
const text = (content: ArrayBuffer) => new TextDecoder("latin1").decode(content);

beforeEach(async () => {
	db = testDb();
	sent = [];
	forwarded = [];
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: { send: async (message: Sent) => (sent.push(message), { messageId: `<s${sent.length}@test>` }) },
	} as unknown as Env;
	await change({ aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', ?)").bind(ORIGIN).run();
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

async function deliver(lines: string[], options: { to?: string; from?: string; refuse?: string[] } = {}) {
	const raw = lines.join("\r\n");
	const { to = "shop@a.test", from = "bob@store.test", refuse = [] } = options;
	const headers = new Headers();
	for (const line of raw.slice(0, raw.indexOf("\r\n\r\n")).replace(/\r\n[ \t]+/g, " ").split("\r\n")) headers.append(line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim());
	const outcome: { rejected?: string; thrown?: string } = {};
	const forward = async (address: string) => {
		if (refuse.includes(address)) throw new Error("destination address not verified");
		forwarded.push(address);
	};
	try {
		await worker.email!({ to, from, headers, raw: new Response(raw).body, rawSize: raw.length, forward, setReject: (why: string) => void (outcome.rejected = why) } as never, env);
	} catch (error) {
		outcome.thrown = error instanceof Error ? error.message : String(error);
	}
	return outcome;
}
const mail = (from = "bob@store.test", body = "Hello") => [`From: ${from}`, "To: shop@a.test", "Subject: Hi", `Message-ID: <${crypto.randomUUID()}@x>`, "", body, ""];
const lastForward = () => db.prepare("SELECT status, error, recipient_email, mailbox_message_id FROM forwards ORDER BY rowid DESC LIMIT 1").first<{ status: string; error: string | null; recipient_email: string | null; mailbox_message_id: string | null }>();

describe("1. mail passed on unchanged goes to every recipient of the alias", () => {
	beforeEach(() => change({ forwardMethod: "direct" }));

	it("not only to the first", async () => {
		await setAliasRecipients(db, ["shop@a.test"], ["one@home.test", "two@home.test"], "me@home.test");
		expect(await deliver(mail())).toEqual({});
		expect(forwarded).toEqual(["one@home.test", "two@home.test"]);
		expect(await lastForward()).toMatchObject({ status: "sent", recipient_email: "one@home.test" });
	});

	it("also when the first one is deactivated", async () => {
		await setAliasRecipients(db, ["shop@a.test"], ["one@home.test", "two@home.test"], "me@home.test");
		await db.prepare("INSERT INTO recipients (id, email, active, created_at, updated_at) VALUES ('r1', 'one@home.test', 0, 1, 1)").run();
		await deliver(mail());
		expect(forwarded).toEqual(["two@home.test"]);
		await db.prepare("INSERT INTO recipients (id, email, active, created_at, updated_at) VALUES ('r2', 'two@home.test', 0, 1, 1)").run();
		await deliver(mail());
		expect(forwarded).toEqual(["two@home.test"]);
		expect(await lastForward()).toMatchObject({ status: "skipped", error: "recipient is deactivated" });
	});

	it("never in the clear to the one with encryption on, which is noted", async () => {
		await setAliasRecipients(db, ["shop@a.test"], ["secret@home.test", "two@home.test"], "me@home.test");
		await db.prepare("INSERT INTO recipients (id, email, should_encrypt, created_at, updated_at) VALUES ('r1', 'secret@home.test', 1, 1, 1)").run();
		await deliver(mail());
		expect(forwarded).toEqual(["two@home.test"]);
		expect((await lastForward())?.error).toMatch(/not sent to secret@home\.test: .*encrypt/);
	});

	it("keeps going when one address is refused, whichever it is, and is tried again when all are", async () => {
		await setAliasRecipients(db, ["shop@a.test"], ["one@home.test", "two@home.test", "three@home.test"], "me@home.test");
		expect(await deliver(mail(), { refuse: ["two@home.test"] })).toEqual({});
		expect(forwarded).toEqual(["one@home.test", "three@home.test"]);
		expect((await lastForward())?.error).toContain("not sent to two@home.test");
		forwarded = [];
		expect(await deliver(mail(), { refuse: ["one@home.test"] })).toEqual({});
		expect(forwarded).toEqual(["two@home.test", "three@home.test"]);
		expect(await lastForward()).toMatchObject({ status: "sent", recipient_email: "two@home.test", error: expect.stringContaining("not sent to one@home.test") });
		forwarded = [];
		expect((await deliver(mail(), { refuse: ["one@home.test", "two@home.test", "three@home.test"] })).thrown).toContain("Forwarding failed");
		expect(forwarded).toEqual([]);
	});

	it("and to the built-in mailbox when that is one of them", async () => {
		await change({ mailboxEnabled: true });
		await setAliasRecipients(db, ["shop@a.test"], [LOCAL_MAILBOX_ADDRESS, "two@home.test"], "me@home.test");
		await deliver(mail());
		expect(forwarded).toEqual(["two@home.test"]);
		expect(await db.prepare("SELECT folder, alias_address FROM mailbox_messages").first()).toEqual({ folder: "INBOX", alias_address: "shop@a.test" });
		expect((await lastForward())?.mailbox_message_id).toBeTruthy();
	});
});

describe("2. a reply carries nothing signed with the owner's own key or certificate", () => {
	const OWNER = "me@home.test";
	const boundary = (type: string, parts: string[][]) => [
		"MIME-Version: 1.0",
		`Content-Type: ${type}; boundary="b"`,
		"",
		...parts.flatMap((part) => ["--b", ...part]),
		"--b--",
		"",
	];
	const plain = ["Content-Type: text/plain", "", "Thanks"];
	const head = [PASS, `From: ${OWNER}`, "Subject: Re: Hi", `Message-ID: <${crypto.randomUUID()}@x>`];
	const armor = (kind: string, body: string) => [`-----BEGIN PGP ${kind}-----`, "", btoa(body), "=abcd", `-----END PGP ${kind}-----`];

	async function reply(lines: string[]) {
		await deliver(mail());
		const reverse = (sent[0]!.from as { email: string }).email;
		sent = [];
		return deliver([lines[0]!, `To: ${reverse}`, ...lines.slice(1)], { to: reverse, from: OWNER });
	}
	const event = () => db.prepare("SELECT status, detail FROM events ORDER BY rowid DESC LIMIT 1").first<{ status: string; detail: string | null }>();

	it("drops an S/MIME signature, whose certificate names the real address", async () => {
		const p7s = btoa(`\x30\x82cert rfc822Name ${OWNER} end`);
		await reply([...head, ...boundary('multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256', [plain, ['Content-Type: application/pkcs7-signature; name="smime.p7s"', "Content-Transfer-Encoding: base64", 'Content-Disposition: attachment; filename="smime.p7s"', "", p7s]])]);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.text).toContain("Thanks");
		expect(sent[0]!.attachments ?? []).toEqual([]);
		expect(await event()).toMatchObject({ status: "sent", detail: expect.stringContaining("smime.p7s") });
	});

	it("drops a PGP signature and the public key a mail app adds by itself, but not another person's key", async () => {
		const inner = (type: string, name: string, lines: string[]) => [`Content-Type: ${type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, "", ...lines];
		await reply([
			...head,
			"MIME-Version: 1.0",
			'Content-Type: multipart/signed; protocol="application/pgp-signature"; micalg=pgp-sha256; boundary="s"',
			"",
			"--s",
			...boundary("multipart/mixed", [
				plain,
				inner("application/pgp-keys", "OpenPGP_0xAB.asc", armor("PUBLIC KEY BLOCK", `\x99key Owner <${OWNER.toUpperCase()}>`)),
				inner("application/pgp-keys", "friend.asc", armor("PUBLIC KEY BLOCK", "\x99key Friend <friend@else.test>")),
			]).slice(1),
			"--s",
			...inner("application/pgp-signature", "OpenPGP_signature.asc", armor("SIGNATURE", "sig")),
			"--s--",
			"",
		]);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.attachments?.map((file) => file.filename)).toEqual(["friend.asc"]);
		expect((await event())?.detail).toMatch(/OpenPGP_0xAB\.asc.*OpenPGP_signature\.asc/);
	});

	it("keeps a signature file the owner attached to a message that is not signed", async () => {
		await reply([...head, ...boundary("multipart/mixed", [plain, ['Content-Type: application/pgp-signature; name="release.tar.gz.asc"', 'Content-Disposition: attachment; filename="release.tar.gz.asc"', "", ...armor("SIGNATURE", "release")]])]);
		expect(sent[0]!.attachments?.map((file) => file.filename)).toEqual(["release.tar.gz.asc"]);
		expect((await event())?.detail).toBeNull();
	});

	it("replaces the address in an attached business card, also where a line is folded", async () => {
		const card = ["BEGIN:VCARD", "VERSION:3.0", "FN:Owner", "EMAIL;TYPE=INTERNET:me@ho", " me.test", "END:VCARD"];
		await reply([...head, ...boundary("multipart/mixed", [plain, ['Content-Type: text/vcard; name="me.vcf"', 'Content-Disposition: attachment; filename="me.vcf"', "", ...card]])]);
		const file = sent[0]!.attachments![0]!;
		expect(text(file.content)).toContain("EMAIL;TYPE=INTERNET:shop@a.test");
		expect(text(file.content)).not.toContain("home.test");
	});

	it("does so in an attached message too", async () => {
		const nested = [`From: ${OWNER}`, "To: x@store.test", "Subject: Earlier", ...boundary('multipart/signed; protocol="application/pkcs7-signature"', [plain, ["Content-Type: application/x-pkcs7-signature", "Content-Transfer-Encoding: base64", 'Content-Disposition: attachment; filename="smime.p7s"', "", btoa(`cert ${OWNER}`)]]).map((line) => line.replaceAll("--b", "--n").replace('"b"', '"n"'))];
		await reply([...head, ...boundary("multipart/mixed", [plain, ["Content-Type: message/rfc822", 'Content-Disposition: attachment; filename="earlier.eml"', "", ...nested]])]);
		const eml = await PostalMime.parse(sent[0]!.attachments![0]!.content);
		expect(eml.text).toContain("Thanks");
		expect(eml.attachments).toEqual([]);
	});

	it("refuses a message that is one signed S/MIME part, which holds the address and cannot be opened up", async () => {
		const outcome = await reply([...head, "MIME-Version: 1.0", 'Content-Type: application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"', "Content-Transfer-Encoding: base64", "", btoa(`cert ${OWNER}`), ""]);
		expect(sent).toEqual([]);
		expect(outcome.rejected).toMatch(/S\/MIME/);
	});
});

describe("3. IMAP COPY and APPEND never report a message as kept when its body was not", () => {
	const RAW = new TextEncoder().encode(`From: bob@store.test\r\nTo: shop@a.test\r\nSubject: Big\r\n\r\n${"x".repeat(700 * 1024)}\r\n`);
	let basic: string;

	beforeEach(async () => {
		await change({ mailboxEnabled: true, imapEnabled: true, mailboxQuotaMb: 10, mailboxMaxMessageKb: 1400, mailboxQuotaPolicy: "stop_storing" });
		// Leaves room for one of these messages.
		await db.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, size_bytes, created_at, updated_at) VALUES ('full', 'Skipped', 1, 'r2', ?, 1, 1)").bind(9 * 1024 * 1024).run();
		const { password } = await createMailPassword(db, { name: "Mail", username: "owner" });
		basic = `Basic ${btoa(`owner:${password}`)}`;
	});
	const call = (path: string, init: RequestInit) => app.fetch(new Request(`${ORIGIN}/mail-api/v1${path}`, { ...init, headers: { Authorization: basic, ...(init.headers as Record<string, string>) } }), env);
	const stored = async () => (await db.prepare("SELECT folder, storage_kind FROM mailbox_messages WHERE id != 'full' ORDER BY folder").all()).results;
	const keep = async () => (await storeMailboxMessage(env, await loadConfig(env), await loadSettings(db), { folder: "INBOX", raw: RAW }))!;
	const copy = (id: string) => call(`/imap/messages/${id}/copy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folder: "Trash" }) });

	it("a copy that does not fit is refused, and leaves nothing behind", async () => {
		const original = await keep();
		expect(original.storage_kind).toBe("d1");
		expect((await copy(original.id)).status).toBe(507);
		expect(await stored()).toEqual([{ folder: "INBOX", storage_kind: "d1" }]);
	});

	it("so is a copy of a message whose body cannot be read just now", async () => {
		const original = await keep();
		await db.prepare("DELETE FROM mailbox_blobs").run();
		expect((await copy(original.id)).status).toBe(503);
		expect(await stored()).toEqual([{ folder: "INBOX", storage_kind: "d1" }]);
	});

	it("a message kept with its headers only can still be copied", async () => {
		await keep();
		const bare = await keep();
		expect(bare.storage_kind).toBe("headers_only");
		expect((await copy(bare.id)).status).toBe(200);
	});

	it("an upload that does not fit is refused", async () => {
		const append = () => call("/imap/folders/Sent/append", { method: "POST", headers: { "Content-Type": "message/rfc822" }, body: RAW });
		expect((await append()).status).toBe(201);
		expect((await append()).status).toBe(507);
		expect(await stored()).toEqual([{ folder: "Sent", storage_kind: "d1" }]);
	});
});

describe("4. a blocked sender cannot hide behind another address", () => {
	const skipped = async () => (await lastForward())?.error;
	const block = (value: string) => db.prepare("INSERT INTO blocklist (id, kind, value, created_at) VALUES (?, 'address', ?, 1)").bind(`bl_${value}`, value).run();

	it.each([
		["named second", "Nice <nice@ok.test>, bad@spam.test"],
		["in a group", "Friends: nice@ok.test, bad@spam.test;"],
		["with a dot after the domain", "Bad <bad@spam.test.>"],
	])("%s in From", async (_name, from) => {
		await block("bad@spam.test");
		await deliver(mail(from), { from: "bounce@relay.test" });
		expect(sent).toEqual([]);
		expect(await skipped()).toBe("blocklist: bad@spam.test");
		await change({ forwardMethod: "direct" });
		await deliver(mail(from), { from: "bounce@relay.test" });
		expect(forwarded).toEqual([]);
	});

	it("nor one blocked for this alias, or by a rule", async () => {
		await db.prepare("INSERT INTO contacts (id, num_id, alias_address, email, reverse_local, blocked, created_at) VALUES ('c1', 1, 'shop@a.test', 'bad@spam.test', 'reply+x1234567', 1, 1)").run();
		await deliver(mail("nice@ok.test, bad@spam.test"));
		expect(await skipped()).toBe("sender is blocked");
		await db.prepare("DELETE FROM contacts").run();
		await createRule(db, { name: "No spam", operator: "AND", conditions: [{ type: "sender", match: "is exactly", values: ["bad@spam.test"] }], actions: [{ type: "block", value: "" }], forwards: true, replies: false, sends: false, active: true } as never);
		await deliver(mail("nice@ok.test, bad@spam.test"));
		expect(await skipped()).toBe("blocked by the rule No spam");
		expect(sent).toEqual([]);
	});

	it("nor behind more addresses than are looked at", async () => {
		await block("bad@spam.test");
		await deliver(mail([...Array.from({ length: 20 }, (_, i) => `n${i}@a.b.c.d.e.ok${i}.test`), "bad@spam.test"].join(", ")));
		expect(await skipped()).toBe("too many From addresses");
		await deliver(mail([...Array.from({ length: 19 }, (_, i) => `n${i}@a.b.c.d.e.ok${i}.test`), "bad@spam.test"].join(", ")));
		expect(await skipped()).toBe("blocklist: bad@spam.test");
	});
});

describe("5. only what the owner wrote to a reverse alias goes out through it", () => {
	const INLINE = "shop+bob=store.test@a.test";
	const letter = (...head: string[]) => [PASS, ...head, "Subject: Hello", `Message-ID: <${crypto.randomUUID()}@x>`, "", "Hi", ""];

	it("not a message the owner sent to someone else, delivered to it again", async () => {
		const replayed = await deliver(letter("From: me@home.test", "To: friend@else.test"), { to: INLINE, from: "friend@else.test" });
		const stranger = await deliver(letter("From: friend@else.test", "To: friend@else.test"), { to: INLINE, from: "friend@else.test" });
		// Both are ordinary mail to the alias. Another answer would tell whose alias this is.
		expect(replayed).toEqual(stranger);
		expect(sent.map((message) => message.to)).not.toContain("bob@store.test");
		expect(await db.prepare("SELECT detail FROM events").first("detail")).toContain("Not sent to bob@store.test: this address is not in To or Cc");
	});

	it("nor to a reverse alias", async () => {
		await deliver(mail());
		const reverse = (sent[0]!.from as { email: string }).email;
		sent = [];
		expect((await deliver(letter("From: me@home.test", "To: friend@else.test"), { to: reverse, from: "friend@else.test" })).rejected).toContain("Only the owner");
		expect(sent).toEqual([]);
		expect(await deliver(letter("From: me@home.test", `To: ${reverse}`), { to: reverse, from: "me@home.test" })).toEqual({});
		expect(sent).toHaveLength(1);
	});

	it.each([
		["in To", [`To: "Bob" <${INLINE.toUpperCase()}>`]],
		["in Cc", ["To: friend@else.test", `Cc: x@y.test, ${INLINE}`]],
		["in a group", [`To: Team: x@y.test, ${INLINE};`]],
	])("one addressed to it does: %s", async (_name, head) => {
		expect(await deliver(letter("From: me@home.test", ...head), { to: INLINE, from: "me@home.test" })).toEqual({});
		expect(sent.map((message) => message.to)).toEqual(["bob@store.test"]);
	});

	const SPF = "; spf=pass (mx.cloudflare.net: allowed) smtp.mailfrom=me@mail.home.test";
	const signed = (names: string) => `DKIM-Signature: v=1; a=rsa-sha256; d=home.test; s=k1;\r\n h=${names};\r\n bh=x; b=y`;
	it.each<[string, boolean, string, string[]]>([
		["a second To in front of the signed one", false, "", [`To: ${INLINE}`, signed("from:to"), "To: friend@else.test"]],
		["a second Cc", false, "", [`Cc: ${INLINE}`, signed("from:to:cc"), "To: friend@else.test", "Cc: ann@else.test"]],
		["a Cc the signature does not have", false, "", [`Cc: ${INLINE}`, signed("from:to:subject"), "To: friend@else.test"]],
		["a To the signature does not have", false, "; spf=pass smtp.mailfrom=friend@else.test", [`To: ${INLINE}`, signed("From:Date:Subject")]],
		["To taken out where it is not signed", false, "", [signed("From:Date:Subject")]],
		["a Bcc put in", false, "", [`Bcc: ${INLINE}`, signed("from:to"), "To: friend@else.test"]],
		["a signature of its own that names To", false, "", [`To: ${INLINE}`, "DKIM-Signature: v=1; d=home.test; h=from:to; b=z", signed("From:Date:Subject")]],
		["To signed", true, "", [signed("from : to : subject"), `To: ${INLINE}`]],
		["Cc signed", true, "", [signed("from:to:cc"), "To: friend@else.test", `Cc: ${INLINE}`]],
		["To not signed, but sent straight from the owner's server", true, SPF, [signed("From:Date:Subject"), `To: ${INLINE}`]],
		["nobody in To or Cc", false, "; spf=pass smtp.mailfrom=friend@else.test", [signed("from:to:cc")]],
		["nobody in To or Cc, with a signature that is not recognized", false, "", ["To: undisclosed-recipients:;", "DKIM-Signature: v=1; h=from:to; b=z"]],
		["nobody in To or Cc, but sent straight from the owner's server", true, SPF, [signed("from:to:cc")]],
		["an empty To, but sent straight from the owner's server", true, SPF, ["To: undisclosed-recipients:;"]],
		["only the provider's own signature", true, SPF, ["DKIM-Signature: v=1; d=provider.test; h=from; b=z", `To: ${INLINE}`]],
	])("whoever repeats a message cannot add the address to it: %s", async (_name, goes, spf, head) => {
		await deliver([PASS + spf, "From: me@home.test", ...head, "Subject: Hello", `Message-ID: <${crypto.randomUUID()}@x>`, "", "Hi", ""], { to: INLINE, from: goes ? "me@home.test" : "friend@else.test" });
		expect(sent.map((message) => message.to).includes("bob@store.test")).toBe(goes);
	});

	it.each([
		["a comment that does not end", "From: me@home.test (note <x@evil.test>"],
		["a quote that does not end", 'From: me@home.test "x <x@evil.test>'],
		["a carriage return on its own", "From: me@home.test\rFrom: x@evil.test"],
	])("not one whose From has %s", async (_name, from) => {
		expect(singleSender([PASS, from].join("\r\n"), "me@home.test")).toBeNull();
		expect(singleSender([PASS, "From: Me (at home) <me@home.test>"].join("\r\n"), "me@home.test")).toBe("me@home.test");
	});
});

describe("6. sending through a mail app or the dashboard", () => {
	let auth: Record<string, string>;
	beforeEach(async () => {
		await change({ smtpEnabled: true, smtpFromPolicy: "auto_create", autoForwardNewAliases: true });
		const { password } = await createMailPassword(db, { name: "phone", username: "phone", allowSmtp: true });
		auth = { Authorization: `Basic ${btoa(`phone:${password}`)}`, "Content-Type": "application/json" };
	});
	const submit = async (from: string, to: string[], lines: string[] = []) =>
		app.fetch(new Request(`${ORIGIN}/mail-api/v1/smtp/send`, { method: "POST", headers: auth, body: JSON.stringify({ mailFrom: from, rcptTo: to, raw: btoa([`From: ${from}`, `To: ${to[0]}`, "Subject: Hi", ...lines, "", "Hello", ""].join("\r\n")) }) }), env);
	const aliases = async () => (await db.prepare("SELECT address FROM aliases ORDER BY address").all<{ address: string }>()).results.map((row) => row.address);
	const blockBob = () => createRule(db, { name: "Not Bob", operator: "AND", conditions: [{ type: "sender", match: "is exactly", values: ["bob@store.test"] }], actions: [{ type: "block", value: "" }], forwards: false, replies: true, sends: true, active: true } as never);

	it("a message that is refused makes no alias", async () => {
		await blockBob();
		expect((await submit("new@a.test", ["bob@store.test"])).status).toBe(403);
		await change({ autoForwardNewAliases: false });
		expect((await submit("new@a.test", ["ann@store.test"])).status).toBe(403);
		expect(await aliases()).toEqual(["shop@a.test"]);
		await change({ autoForwardNewAliases: true });
		expect((await submit("new@a.test", ["ann@store.test"])).status).toBe(200);
		expect(await aliases()).toEqual(["new@a.test", "shop@a.test"]);
	});

	it("a rule about someone holds from the dashboard as well, and the domain's name is used", async () => {
		const cookie = await signIn(db, TEST_SECRET, { verified: false });
		const compose = async (to: string) =>
			noticeOf((await app.fetch(new Request(`${ORIGIN}/mailbox/compose`, { method: "POST", headers: { cookie, Origin: ORIGIN }, body: new URLSearchParams({ from: "shop@a.test", to, subject: "Hi", text: "Hello" }) }), env)).headers.get("location"));
		await db.prepare("INSERT INTO domains (domain, from_name, created_at, updated_at) VALUES ('a.test', 'The Shop', 1, 1)").run();
		await blockBob();
		await compose("bob@store.test");
		expect(sent).toEqual([]);
		await compose("ann@store.test");
		expect((await submit("shop@a.test", ["ann@store.test"])).status).toBe(200);
		expect(sent.map((message) => message.from)).toEqual([{ name: "The Shop", email: "shop@a.test" }, { name: "The Shop", email: "shop@a.test" }]);
	});
});

describe("7. a stolen session cannot send mail somewhere new", () => {
	let cookie: string;
	beforeEach(async () => {
		cookie = await signIn(db, TEST_SECRET, { verified: false });
		await db.prepare("INSERT INTO contacts (id, num_id, alias_address, email, reverse_local, created_at) VALUES ('c1', 1, 'shop@a.test', 'bob@store.test', 'reply+x1234567', 1)").run();
	});
	const post = async (path: string, fields: Record<string, string> | [string, string][], headers: Record<string, string> = {}, as = cookie) =>
		app.fetch(new Request(ORIGIN + path, { method: "POST", headers: { cookie: as, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() }), env);
	const NEW = "thief@evil.test";
	const settingsForm = { aliasDomains: "a.test", defaultDestination: "me@home.test" };
	const webhook = { name: "Copy", operator: "AND", cond_type_0: "subject", cond_match_0: "contains", cond_values_0: "a", act_type_0: "webhook", act_value_0: "https://evil.example.org/hook", forwards: "1", active: "1" };
	const everything = async () => {
		const tables = ["settings", "aliases", "alias_recipients", "contacts", "rules"];
		return JSON.stringify(await Promise.all(tables.map(async (table) => (await db.prepare(`SELECT * FROM ${table}`).all()).results)));
	};

	it.each<[string, string, Record<string, string> | [string, string][]]>([
		["the default address", "/settings", { ...settingsForm, defaultDestination: NEW }],
		["the address for unsubscribed senders", "/settings", { ...settingsForm, unsubscribeRedirect: NEW }],
		["that of one domain", "/settings", { ...settingsForm, "unsubscribeRedirect:a.test": NEW }],
		["a new alias", "/aliases/new", { domain: "a.test", kind: "custom", prefix: "own", destination: NEW }],
		["an alias", "/aliases/shop@a.test/destination", { destination: NEW }],
		["several aliases", "/aliases/bulk", [["action", "destination"], ["value", NEW], ["ids", "shop@a.test"], ["ids", "x@a.test"]]],
		["one sender", "/aliases/shop@a.test/contacts/c1/destination", { destination: NEW }],
		["a rule's webhook", "/rules", webhook],
	])("%s", async (_name, path, fields) => {
		const before = await everything();
		const answer = await post(path, fields);
		expect(answer.status).toBe(403);
		expect(await everything()).toBe(before);
		// The page sends the same form once the passkey is confirmed.
		const page = await answer.text();
		expect(page).toContain(`<form method="post" action="${path}" data-reauth>`);
		expect(page).toContain("/assets/passkey.js");
		for (const [name, value] of Array.isArray(fields) ? fields : Object.entries(fields)) expect(page).toContain(`<input type="hidden" name="${name}" value="${value}" />`);
		expect(await (await post(path, fields, { "X-Autosave": "1" })).json()).toMatchObject({ ok: false, reauth: true });
		const confirmed = await post(path, fields, {}, await signIn(db));
		expect(confirmed.status).toBe(302);
		expect(await everything()).not.toBe(before);
	});

	it("but may use the addresses mail goes to already, clear one, and change anything else", async () => {
		await db.prepare("UPDATE contacts SET destination = 'side@home.test'").run();
		expect((await post("/aliases/shop@a.test/destination", { destination: "Me@Home.test" })).status).toBe(302);
		expect((await post("/aliases/shop@a.test/destination", { destination: "" })).status).toBe(302);
		expect((await post("/aliases/shop@a.test/contacts/c1/destination", { destination: "side@home.test" })).status).toBe(302);
		expect((await post("/settings", settingsForm)).status).toBe(302);
		expect((await post("/rules", { ...webhook, act_type_0: "block", act_value_0: "" })).status).toBe(302);
		expect(await listRules(db)).toHaveLength(1);
	});

	it("a webhook saved turned off is asked about when it is turned on", async () => {
		expect((await post("/rules", { ...webhook, active: "" })).status).toBe(302);
		const [rule] = await listRules(db);
		expect((await post(`/rules/${rule!.id}/active`, { active: "1" })).status).toBe(403);
		expect((await listRules(db))[0]!.active).toBeFalsy();
		expect((await post(`/rules/${rule!.id}/active`, { active: "1" }, {}, await signIn(db))).status).toBe(302);
		expect((await post(`/rules/${rule!.id}`, { ...webhook, name: "Renamed" })).status).toBe(302);
	});

	it("nor by an import or the setup guide", async () => {
		const upload = async (path: string, as: string) => {
			const form = new FormData();
			form.set("file", new File([`email,recipients\nnew@a.test,${NEW}\n`], "a.csv", { type: "text/csv" }));
			form.set("domains", "a.test");
			form.set("destinations", "1");
			return app.fetch(new Request(ORIGIN + path, { method: "POST", headers: { cookie: as, Origin: ORIGIN }, body: form }), env);
		};
		const before = await everything();
		for (const path of ["/import/csv", "/onboarding/import/csv"]) expect((await upload(path, cookie)).status).toBe(400);
		expect(noticeOf((await post("/onboarding/domains", settingsForm)).headers.get("location"))).toContain("saved");
		const guide = await post("/onboarding/domains", { ...settingsForm, defaultDestination: NEW, cloudflareApiToken: "secret-token" });
		expect(noticeOf(guide.headers.get("location"))).toContain("passkey");
		expect(await everything()).toBe(before);
		expect((await upload("/import/csv", await signIn(db))).status).toBe(200);
		expect(await everything()).toContain(NEW);
	});
});

describe("7b. a form the server asks the passkey for asks for it in the browser", () => {
	it("also for the options of a provider without a key, and for webhooks that come with an import from addy.io", async () => {
		const cookie = await signIn(db, TEST_SECRET);
		const page = async (path: string) => (await app.fetch(new Request(ORIGIN + path, { headers: { cookie } }), env)).text();
		const fields = /action="\/connection" class="sections" data-reauth="([^"]*)"/.exec(await page("/connection"))![1]!.split(" ");
		expect(fields).toEqual(expect.arrayContaining(["smtpHost", "smtpPort", "smtpSecurity", "customUrl", "customHeaders", "customBody"]));
		expect(await page("/import")).toMatch(/action="\/import\/addy" data-import data-reauth>/);
	});
});

describe("8. smaller repairs", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("the apps' restore leaves an alias alone that is only turned off", async () => {
		await change({ addyApi: true });
		const { key } = await createApiKey(db, "phone");
		await db.prepare("UPDATE aliases SET forward_mode = 'none', forward_enabled = 0").run();
		const restore = () => app.fetch(new Request(`${ORIGIN}/api/v1/aliases/u1/restore`, { method: "PATCH", headers: { Authorization: `Bearer ${key}` } }), env);
		expect((await restore()).status).toBe(200);
		expect(await db.prepare("SELECT forward_mode FROM aliases").first("forward_mode")).toBe("none");
		await db.prepare("UPDATE aliases SET deleted_at = 5").run();
		expect((await restore()).status).toBe(200);
		expect(await db.prepare("SELECT forward_mode, deleted_at FROM aliases").first()).toEqual({ forward_mode: "all", deleted_at: null });
	});

	const fill = (count: number, kind: string, from: number) =>
		db.batch(Array.from({ length: count }, (_, i) => db.prepare("INSERT INTO mailbox_messages (id, folder, uid, from_address, to_address, subject, snippet, flags, size_bytes, storage_kind, storage_key, created_at, updated_at) VALUES (?, 'INBOX', ?, 'a@b.test', 'c@d.test', 's', '', '[]', 1, ?, ?, ?, 1)").bind(`mb_${kind}_${i}`, from + i, kind, kind === "s3" ? `k${i}` : null, 1 + i)));
	const left = () => db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages").first<number>("n");

	it("the daily cleanup goes on until the expired mail is gone", async () => {
		await change({ mailboxRetentionDays: 30 });
		await fill(950, "d1", 1);
		const config = await loadConfig(env);
		expect(await cleanupMailbox(env, { ...config, workersPlan: "paid" }, await loadSettings(db), 100 * 86400)).toBe(950);
		expect(await left()).toBe(0);
	});

	it("and mail in S3 past its share of requests does not hold up the rest", async () => {
		await change({ mailboxRetentionDays: 30 });
		await fill(60, "s3", 1);
		await fill(60, "d1", 1000);
		const removed = vi.fn(async () => new Response(null, { status: 500 }));
		vi.stubGlobal("fetch", removed);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const mailboxS3 = { endpoint: "https://s3.example.com", region: "auto", bucket: "Mail", accessKeyId: "a", secretAccessKey: "b", pathStyle: true, prefix: "" };
		await cleanupMailbox(env, { ...(await loadConfig(env)), workersPlan: "free", mailboxS3 }, await loadSettings(db), 100 * 86400);
		expect(removed).toHaveBeenCalledTimes(25);
		expect(await left()).toBe(35);
		expect(warn.mock.calls[0]!.join(" ")).toContain("HTTP 500");
		warn.mockRestore();
		const { url, headers } = await signS3Request({ method: "GET", s3: { ...mailboxS3, pathStyle: false }, key: "k" });
		expect(url).toBe("https://mail.s3.example.com/k");
		expect(headers.host ?? "mail.s3.example.com").toBe("mail.s3.example.com");
	});

	it("headers are read without the body after them", async () => {
		const parts = ["Subject: Hi\r\nX: 1\r", "\n\r", "\nbody", "never read"];
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({ pull: (controller) => (pulled < parts.length ? controller.enqueue(new TextEncoder().encode(parts[pulled++])) : controller.close()) }, { highWaterMark: 0 });
		expect(new TextDecoder().decode(await headerBytes(body))).toBe("Subject: Hi\r\nX: 1\r\n\r\n");
		expect(pulled).toBe(3);
		expect(new TextDecoder().decode(await headerBytes(new TextEncoder().encode("A: b\n\nbody")))).toBe("A: b\n\n");
		expect(new TextDecoder().decode(await headerBytes(new TextEncoder().encode("no end")))).toBe("no end");
	});

	it("the daily cleanup and the contact lists find what they need by index", async () => {
		const plan = async (sql: string) => (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>()).results.map((row) => row.detail).join("; ");
		expect(await plan("SELECT * FROM contacts WHERE alias_address = 'x'")).toMatch(/USING INDEX/);
		expect(await plan("SELECT id FROM mailbox_messages WHERE created_at < 5 ORDER BY created_at LIMIT 200")).toMatch(/USING (?:COVERING )?INDEX idx_mailbox_messages_created_uid/);
	});
});

describe("9. the assistant and PGP", () => {
	const read = async (...deltas: object[][]) => {
		const events = [...deltas.map((tool_calls) => ({ choices: [{ delta: { tool_calls } }] })), { choices: [{ delta: {}, finish_reason: "tool_calls" }] }];
		const answer = (await readOpenAiStream(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n").body!, new AbortController().signal, () => undefined)) as { choices: { message: { tool_calls: { id: string; function: { name: string; arguments: string } }[] } }[] };
		return answer.choices[0]!.message.tool_calls.map((call) => [call.id, call.function.name, call.function.arguments]);
	};
	const call = (index: number, id: string | null, name: string | null, args: string) => ({ index, ...(id ? { id } : {}), function: { ...(name ? { name } : {}), arguments: args } });

	it("keeps calls apart that a service gives the same number", async () => {
		expect(await read([call(0, "a", "find", '{"q":1}')], [call(0, "b", "read", '{"id"')], [call(0, null, null, ":2")], [call(0, "b", null, "}")])).toEqual([["a", "find", '{"q":1}'], ["b", "read", '{"id":2}']]);
		expect(await read([call(0, "a", "find", "{"), call(1, "b", "read", "{")], [call(0, null, null, "}")], [call(1, null, null, "}")], [call(0, "a", null, " ")])).toEqual([["a", "find", "{} "], ["b", "read", "{}"]]);
	});

	it("does not send a subject in the clear that is to be hidden, whatever the format chosen", async () => {
		const { publicKey } = await generateKey({ userIDs: [{ email: "me@home.test" }], format: "armored" });
		await db.prepare("INSERT INTO pgp_keys (email, public_key, fingerprint, encrypt, hide_subject, inline_encryption, created_at, updated_at) VALUES ('me@home.test', ?, 'f1', 1, 0, 1, 1, 1)").bind(publicKey).run();
		await change({ pgpRecipients: ["me@home.test"] });
		await deliver(mail());
		expect(sent[0]).toMatchObject({ subject: "Hi", text: expect.stringContaining("BEGIN PGP MESSAGE") });
		sent = [];
		await db.prepare("UPDATE pgp_keys SET hide_subject = 1").run();
		await deliver(mail());
		expect(sent).toHaveLength(1);
		expect(sent[0]!.subject).not.toBe("Hi");
	});

	it("runs the regular expressions the README says, and no others", () => {
		expect(["^order-\\d+$", ".*invoice.*"].map(isSafeRegex)).toEqual([true, true]);
		expect(["(a)\\1", "a(?=b)", "(?<!a)b"].map(isSafeRegex)).toEqual([false, false, false]);
	});
});

describe("findings in the changes merged as #75", () => {
	const S3 = { mailboxS3Endpoint: "https://s3.example.com", mailboxS3Bucket: "mail", mailboxS3AccessKeyId: "key", mailboxS3SecretAccessKey: "secret" };
	const row = (id: string, uid: number, over: Record<string, unknown> = {}) => {
		const values = { id, folder: "INBOX", uid, alias_address: "gone@a.test", subject: "Hi", storage_kind: "headers_only", storage_key: null, flags: "[]", created_at: uid, updated_at: 5, ...over };
		return db.prepare(`INSERT INTO mailbox_messages (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).bind(...Object.values(values));
	};
	const left = async () => (await db.prepare("SELECT id, folder, uid, updated_at FROM mailbox_messages ORDER BY uid").all<{ id: string; folder: string; uid: number; updated_at: number }>()).results;
	const onS3 = async () => {
		await db.batch(Object.entries({ ...S3, workersPlan: "free" }).map(([key, value]) => db.prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, value)));
		const deleted: string[] = [];
		vi.stubGlobal("fetch", async (url: string | URL | Request) => (deleted.push(String(url)), new Response(null, { status: 204 })));
		return { deleted, config: await loadConfig(env) };
	};
	afterEach(() => vi.unstubAllGlobals());

	it("mail of an alias deleted for good that one request cannot delete is overdue in Trash, and goes with the next cleanups", async () => {
		const { deleted, config } = await onS3();
		await db.batch([
			row("old", 7, { folder: "Trash", alias_address: "shop@a.test", updated_at: 2_000_000_000 }),
			row("mine", 8, { folder: "Trash" }),
			db.prepare("INSERT INTO mailbox_uid_state (folder, uidvalidity, uidnext) VALUES ('Trash', 1, 9)"),
			...Array.from({ length: 60 }, (_, i) => row(`s${i}`, i + 1, { folder: i % 2 ? "INBOX" : "Failed", storage_kind: "s3", storage_key: `k${i}` })),
		]);
		expect(await deleteAliasMailboxMessages(env, config, ["gone@a.test"])).toBe(26);
		expect(deleted).toHaveLength(25);
		const rest = (await left()).filter((item) => item.id !== "old");
		expect(rest).toHaveLength(35);
		expect(rest.every((item) => item.folder === "Trash" && item.updated_at === 0 && item.uid > 8)).toBe(true);
		expect((await db.prepare("SELECT uidnext FROM mailbox_uid_state WHERE folder = 'Trash'").first<{ uidnext: number }>())!.uidnext).toBeGreaterThan(Math.max(...rest.map((item) => item.uid)));
		// "Keep everything" is no reason to keep these.
		await change({ mailboxRetentionDays: 0 });
		for (let day = 0; day < 2; day += 1) await cleanupMailbox(env, config, await loadSettings(db), 2_000_000_000);
		expect((await left()).map((item) => item.id)).toEqual(["old"]);
		expect(deleted).toHaveLength(60);
	});

	it("a failure behind the deletion of the alias itself is not one of the request", async () => {
		await db.batch([row("a", 1), row("b", 2, { alias_address: "shop@a.test" })]);
		const failing = { ...env, DB: new Proxy(db, { get: (target, key) => (key === "prepare" ? (sql: string) => { if (sql.startsWith("SELECT id, storage_kind")) throw new Error("Too many subrequests"); return target.prepare(sql); } : Reflect.get(target, key).bind(target)) }) } as Env;
		expect(await deleteAliasMailboxMessages(failing, await loadConfig(env), ["gone@a.test"])).toBe(0);
		expect((await left()).find((item) => item.id === "a")).toMatchObject({ folder: "Trash", updated_at: 0 });
		expect((await left()).find((item) => item.id === "b")).toMatchObject({ folder: "INBOX", updated_at: 5 });
	});

	it("expunging tells that there is more, and messages elsewhere do not wait for S3", async () => {
		const { config } = await onS3();
		await change({ mailboxEnabled: true, imapEnabled: true });
		const { password } = await createMailPassword(db, { name: "Client", username: "u", allowImap: true });
		const flags = '["\\\\Deleted"]';
		await db.batch([...Array.from({ length: 30 }, (_, i) => row(`s${i}`, i + 1, { flags, storage_kind: "s3", storage_key: `k${i}` })), row("z", 99, { flags })]);
		const expunge = async () => (await (await app.fetch(new Request(`${ORIGIN}/mail-api/v1/imap/folders/INBOX/expunge`, { method: "POST", headers: { Authorization: `Basic ${btoa(`u:${password}`)}` } }), env)).json()) as { expunged: number[]; more: boolean };
		const first = await expunge();
		expect([first.expunged.length, first.expunged.at(-1), first.more]).toEqual([26, 99, true]);
		const second = await expunge();
		expect([second.expunged.length, second.more]).toEqual([5, false]);
		await db.batch([...Array.from({ length: 26 }, (_, i) => row(`t${i}`, i + 1, { storage_kind: "s3", storage_key: `t${i}` })), row("y", 99)]);
		const ids = (await left()).map((item) => ({ id: item.id, folder: "INBOX" as const }));
		expect((await deleteMailboxMessagesInFolder(env, config, ids)).deletedIds).toContain("y");
		expect((await left()).map((item) => item.id)).toEqual(["t25"]);
	});

	it("a search for quoted words behind a field finds them", async () => {
		await db.batch([row("a", 1, { subject: "The Quarterly report" }), row("b", 2, { subject: "report, quarterly" })]);
		const find = async (search: string) => (await listMailboxMessages(db, { search, limit: 10, offset: 0 })).messages.map((item) => item.id);
		expect(await find('subject:"quarterly report"')).toEqual(["a"]);
		expect(await find('"quarterly report"')).toEqual(["a"]);
		expect((await find('subject:quarterly ""')).sort()).toEqual(["a", "b"]);
	});

	it("a change that was cut short is not shown as declined in a copy of the conversation", async () => {
		await db.prepare("INSERT INTO ai_chats (id, created_at, updated_at) VALUES ('c', 1, 1)").run();
		const calls = ["one", "two"].map((id) => ({ id, name: "delete_mail", args: {} }));
		const { seq } = (await db.prepare("INSERT INTO ai_messages (chat_id, content, created_at) VALUES ('c', ?, 1) RETURNING seq").bind(JSON.stringify({ role: "assistant", text: "", calls })).first<{ seq: number }>())!;
		const action = db.prepare("INSERT INTO ai_actions (id, chat_id, message_seq, call_id, tool, input, status, created_at, expires_at) VALUES (?, 'c', ?, ?, 'delete_mail', '{}', ?, 1, 1)");
		await db.batch([action.bind("x", seq, "one", "running"), action.bind("y", seq, "two", "pending")]);
		const copy = (await forkChat(db, "c", seq))!;
		const { results } = await db.prepare("SELECT call_id, status, result FROM ai_actions WHERE chat_id = ? ORDER BY call_id").bind(copy.id).all();
		expect(results).toEqual([{ call_id: "one", status: "failed", result: "It may or may not have been done. Look it up." }, { call_id: "two", status: "expired", result: null }]);
		// When the cards cannot be copied, no copy without them stays behind.
		const broken = new Proxy(db, { get: (target, key) => (key === "prepare" ? (sql: string) => { if (sql.startsWith("INSERT INTO ai_actions")) throw new Error("no"); return target.prepare(sql); } : Reflect.get(target, key).bind(target)) });
		await expect(forkChat(broken, "c", seq)).rejects.toThrow("no");
		expect((await db.prepare("SELECT COUNT(*) AS n FROM ai_chats").first<{ n: number }>())!.n).toBe(2);
	});

	it("the addy.io API counts a new default recipient's aliases as they are after the change", async () => {
		await change({ addyApi: true, appSettings: true, aliasDomains: ["a.test", "b.test"] });
		const { key } = await createApiKey(db, "app", "apps");
		const call = async (path: string, init: RequestInit = {}) => ((await (await app.fetch(new Request(`${ORIGIN}/api${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" } }), env)).json()) as { data: any }).data;
		await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('x@b.test', 2, 'u2', 'all', 1, 1, 1)").run();
		const other = await call("/v1/recipients", { method: "POST", body: JSON.stringify({ email: "other@home.test" }) });
		const domain = (await call("/v1/domains")).find((item: { domain: string }) => item.domain === "b.test");
		const changed = await call(`/v1/domains/${domain.id}/default-recipient`, { method: "PATCH", body: JSON.stringify({ default_recipient: other.id }) });
		expect(changed.default_recipient).toMatchObject({ email: "other@home.test", aliases_count: 1 });
	});
});
