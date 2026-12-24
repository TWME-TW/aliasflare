import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayError, type MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { rulesForModel } from "../src/ai/rules";
import { joinLabels, splitLabels } from "../src/export";
import { parseAliasCsv } from "../src/importer";
import worker, { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { createRule } from "../src/rules";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { quiet } from "./helpers/quiet";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the twenty-third security review. */
const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET, EMAIL: { send: async () => ({ messageId: "<s@test>" }) } } as unknown as Env;
	await change({ aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, imapEnabled: true, pop3Enabled: true, pop3DeleteAction: "expunge" });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, note, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'Über uns', 'all', 1, 1, 1)").run();
});
afterEach(() => (vi.useRealTimers(), vi.restoreAllMocks()));

describe("a stored message that cannot be read", () => {
	const add = (id: string, kind: string, uid: number) =>
		db.prepare("INSERT INTO mailbox_messages (id, folder, uid, subject, snippet, flags, storage_kind, storage_key, created_at, updated_at) VALUES (?, 'INBOX', ?, 'Hi', 'first line', '[]', ?, 'raw/x.eml', 1, 1)").bind(id, uid, kind).run();

	it("is an error for mail apps, not a short form they would take for the message", async () => {
		// Neither R2 nor S3 is set up any more, and the blob of the third is gone.
		await add("m1", "r2", 1);
		await add("m2", "s3", 2);
		await add("m3", "d1", 3);
		await add("m4", "headers_only", 4);
		const made = await createMailPassword(db, { name: "Phone", allowImap: true, allowPop3: true, allowSmtp: true });
		const read = async (path: string) => {
			const response = await app.fetch(new Request(`${ORIGIN}/mail-api/v1${path}`, { headers: { Authorization: `Basic ${btoa(`aliasflare:${made.password}`)}` } }), env);
			return { status: response.status, text: await response.text() };
		};
		for (const id of ["m1", "m2", "m3"]) {
			for (const path of [`/pop3/messages/${id}/raw`, `/imap/messages/${id}/raw`, `/imap/messages/${id}/raw?part=headers`]) {
				const { status, text } = await read(path);
				expect(status, path).toBe(503);
				expect(text).not.toContain("first line");
			}
		}
		// Of this one there never was more.
		for (const path of ["/pop3/messages/m4/raw", "/imap/messages/m4/raw"]) expect(await read(path)).toMatchObject({ status: 200, text: expect.stringContaining("first line") });
	});

	function connect(imapRaw: (id: string) => Promise<Buffer>, count = 3) {
		let out = "";
		const messages = Array.from({ length: count }, (_, i) => i + 1).map((uid) => ({ id: `m${uid}`, uid, flags: [], size: 10, createdAt: 1, subject: "Hi", from: "a@x.test", to: "shop@a.test" }));
		const gateway = {
			status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } }),
			imapFolders: async () => [{ name: "INBOX", specialUse: null, exists: count, unseen: 0, uidvalidity: 1, uidnext: count + 1 }],
			imapFolderState: async () => ({ uidnext: count + 1 }),
			imapMessages: async (_: unknown, folder: string, since = 0) => ({ folder, uidvalidity: 1, uidnext: count + 1, messages: messages.filter((item) => item.uid > since) }),
			imapRaw: async (_: unknown, id: string) => imapRaw(id),
		} as unknown as MailGatewayClient;
		const socket = new Duplex({
			read() {},
			write(chunk, _encoding, done) {
				out += chunk.toString();
				done();
			},
		});
		attachImapSession(socket, { gateway, allowPlaintextAuth: true });
		return async (...lines: string[]) => {
			const from = out.length;
			socket.push(lines.map((line) => `${line}\r\n`).join(""));
			await quiet(() => out.length);
			return out.slice(from);
		};
	}

	it("does not keep the others from an IMAP app, which is told", async () => {
		const say = connect(async (id) => {
			if (id === "m2") throw new GatewayError(503, "Gateway HTTP 503");
			return Buffer.from(`Message-ID: <${id}@x>\r\n\r\nbody of ${id}\r\n`);
		});
		await say("a LOGIN u p", "b EXAMINE INBOX");
		const out = await say("c FETCH 1:3 (UID BODY.PEEK[])");
		expect(out).toContain("body of m1");
		expect(out).toContain("body of m3");
		expect(out).not.toContain("* 2 FETCH");
		expect(out).toMatch(/c NO 1 of the messages cannot be read right now\r\n$/);
		expect(await say("d SEARCH HEADER Message-ID <m1@x>")).toContain("* SEARCH 1\r\n");
		// It could be the one that cannot be read.
		expect(await say("d SEARCH HEADER Message-ID <m9@x>")).toMatch(/^d NO 1 of the messages cannot be read right now\r\n$/);
		expect(await say("e FETCH 1 BODY.PEEK[]")).toContain("e OK FETCH completed");
	});

	it("does not wait for one after another when no store answers", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const asked: string[] = [];
		const say = connect(async (id) => {
			asked.push(id);
			// As long as a store may take.
			vi.setSystemTime(Date.now() + 15_000);
			throw new GatewayError(503, "Gateway HTTP 503");
		}, 40);
		await say("a LOGIN u p", "b EXAMINE INBOX");
		expect(await say("c FETCH 1:* BODY.PEEK[]")).toMatch(/^(\* OK Still working\r\n)+c NO /);
		expect(asked).toHaveLength(5);
		expect(await say("d SEARCH HEADER Message-ID <m1@x>")).toMatch(/^(\* OK Still working\r\n)+d NO /);
		expect(asked).toHaveLength(10);
	});

	it("ends a FETCH when the Worker fails in another way", async () => {
		const asked: string[] = [];
		const say = connect(async (id) => {
			asked.push(id);
			throw new GatewayError(500, "Gateway HTTP 500");
		});
		await say("a LOGIN u p", "b EXAMINE INBOX");
		expect(await say("c FETCH 1:3 BODY.PEEK[]")).toMatch(/^c NO /);
		expect(asked).toEqual(["m1"]);
	});

	it("CHECK is answered in an open folder", async () => {
		const say = connect(async () => Buffer.from(""));
		await say("a LOGIN u p");
		expect(await say("b CHECK")).toMatch(/^b BAD /);
		await say("c EXAMINE INBOX");
		expect(await say("d CHECK")).toContain("d OK CHECK completed");
	});
});

describe("mail for the built-in mailbox and a deactivated address", () => {
	async function deliver(): Promise<string> {
		const raw = "From: bob@s.test\r\nTo: shop@a.test\r\nSubject: Hi\r\nMessage-ID: <1@s.test>\r\n\r\nbody";
		let answer = "accepted";
		await Promise.resolve(worker.email!({ to: "shop@a.test", from: "bob@s.test", headers: new Headers({ From: "bob@s.test", "Message-ID": "<1@s.test>" }), raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: () => void (answer = "refused") } as never, env)).catch(() => (answer = "try again"));
		return answer;
	}

	it("is tried again, not taken for sent, when the mailbox does not keep it", async () => {
		for (const [i, email] of ["mailbox@local.aliasflare", "ext@home.test"].entries()) await db.prepare("INSERT INTO alias_recipients (alias_address, recipient_email, position) VALUES ('shop@a.test', ?, ?)").bind(email, i).run();
		await db.prepare("INSERT INTO recipients (id, email, active, created_at, updated_at) VALUES ('r', 'ext@home.test', 0, 1, 1)").run();
		await change({ mailboxEnabled: false });
		expect(await deliver()).toBe("try again");
		expect(await db.prepare("SELECT status FROM forwards").first("status")).toBe("failed");
		await change({ mailboxEnabled: true });
		expect(await deliver()).toBe("accepted");
		expect(await db.prepare("SELECT status FROM forwards").first("status")).toBe("sent");
		expect(await db.prepare("SELECT COUNT(*) AS n FROM mailbox_messages WHERE folder = 'INBOX'").first("n")).toBe(1);
	});
});

it("finds a note by the capital letters it was written with, beyond A to Z too", async () => {
	const cookie = await signIn(db, TEST_SECRET);
	for (const [query, found] of [["Über", true], ["Über UNS", true], ["Ünter", false]] as const) {
		const page = await (await app.fetch(new Request(`${ORIGIN}/?q=${encodeURIComponent(query)}`, { headers: { cookie } }), env)).text();
		expect(page.includes("shop@a.test"), query).toBe(found);
	}
});

it("labels with a semicolon or backslash come back from an export as they were", () => {
	const names = ["R&D; ops", "a\\", "\\;b", "Plain"];
	expect(splitLabels(joinLabels(names))).toEqual(names);
	expect(splitLabels("Work;Banks;;")).toEqual(["Work", "Banks"]);
	expect(splitLabels("")).toEqual([]);
	expect(parseAliasCsv(`email,labels\nx@a.test,${joinLabels(names)}\n`)[0]!.labels).toEqual(names);
});

it("the assistant sees long rules page by page", async () => {
	const values = (length: number) => Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(length, "x"));
	const input = { operator: "AND" as const, actions: [{ type: "block" as const, value: "true" }], forwards: true, replies: false, sends: false, active: true };
	expect(await rulesForModel(db, undefined, 10_000)).toEqual({ rules: [] });
	for (let i = 0; i < 5; i += 1) await createRule(db, { ...input, name: `Rule ${i}`, conditions: [{ type: "sender", match: "is exactly", values: values(200) }] });
	await createRule(db, { ...input, name: "Huge", conditions: Array.from({ length: 4 }, () => ({ type: "sender" as const, match: "is exactly" as const, values: values(200) })) });
	type Page = { rules: { name: string; conditions?: unknown; too_long?: string }[]; pages: number };
	const names: string[] = [];
	const { pages } = (await rulesForModel(db, 1, 10_000)) as unknown as Page;
	expect(pages).toBeGreaterThan(1);
	for (let page = 1; page <= pages; page += 1) {
		const shown = (await rulesForModel(db, page, 10_000)) as unknown as Page;
		expect(JSON.stringify(shown).length).toBeLessThan(10_200);
		names.push(...shown.rules.map((rule) => rule.name));
		for (const rule of shown.rules) expect(!!rule.too_long).toBe(rule.name === "Huge");
	}
	expect(names).toEqual(["Rule 0", "Rule 1", "Rule 2", "Rule 3", "Rule 4", "Huge"]);
});
