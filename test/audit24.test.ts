import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayError, type MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { createApiKey } from "../src/apikeys";
import { AliasLimitError, ensureAlias, SMTP_AUTO_SOURCE } from "../src/db";
import worker, { app } from "../src/index";
import { compileLinearRegex, testLinearRegex } from "../src/linear-regex";
import { createMailPassword } from "../src/mail-passwords";
import { htmlToPlainText } from "../src/pgp";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { TEST_SECRET } from "./helpers/session";

/**
 * Holds the answers of the batches with this many statements until `count` of them are there: as with many
 * messages at the same moment, every one has looked before the first goes on.
 */
function lookTogether(db: D1Database, statements: number, count: number) {
	const batch = db.batch.bind(db);
	let looked = 0;
	let goOn = () => {};
	const all = new Promise<void>((resolve) => (goOn = resolve));
	db.batch = (async (list: D1PreparedStatement[]) => {
		const results = await batch(list);
		if (list.length === statements && looked < count) {
			looked += 1;
			if (looked === count) goOn();
			await all;
		}
		return results;
	}) as typeof db.batch;
}

/** Regressions for the twenty-fourth security audit. */
describe("addy.io API", () => {
	let db: D1Database;
	let call: (method: string, path: string, body?: unknown) => Promise<{ status: number; data: Record<string, unknown> }>;
	const rule = { name: "Rule", operator: "AND", conditions: [{ type: "sender", match: "is exactly", values: ["x@y.test"] }], actions: [{ type: "block" }] };

	beforeEach(async () => {
		db = testDb();
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", addyApi: true, appSettings: true });
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		const { key } = await createApiKey(db, "k", "apps");
		call = async (method, path, body) => {
			const response = await app.fetch(
				new Request(`https://alias.test/api/v1${path}`, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
				env,
			);
			const text = await response.text();
			return { status: response.status, data: text.startsWith("{") ? ((JSON.parse(text) as { data?: Record<string, unknown> }).data ?? {}) : {} };
		};
	});

	it("keeps what an edit of a rule leaves out", async () => {
		const { data } = await call("POST", "/rules", { ...rule, forwards: false, replies: true, sends: true });
		await call("DELETE", `/active-rules/${data.id}`);
		const edited = await call("PATCH", `/rules/${data.id}`, { ...rule, name: "Renamed" });
		expect(edited.data).toMatchObject({ name: "Renamed", active: false, forwards: false, replies: true, sends: true });
		expect((await call("PATCH", `/rules/${data.id}`, { ...rule, active: true })).data).toMatchObject({ active: true });
	});

	it("does not turn \"any of the conditions\" into \"all\", and changes only what it is given", async () => {
		const conditions = [...rule.conditions, { type: "subject", match: "contains", values: ["sale"] }];
		const { data } = await call("POST", "/rules", { ...rule, operator: "OR", conditions });
		const { operator: _operator, ...rest } = rule;
		expect((await call("PATCH", `/rules/${data.id}`, { ...rest, conditions })).data).toMatchObject({ operator: "OR" });
		expect(await call("PATCH", `/rules/${data.id}`, { name: "Renamed" })).toMatchObject({ status: 200, data: { name: "Renamed", operator: "OR", conditions, actions: [{ type: "block" }] } });
		// Given, but empty: still not a rule.
		expect((await call("PATCH", `/rules/${data.id}`, { conditions: [] })).status).toBe(422);
	});

	it("answers 422 to an operator that is not text", async () => {
		expect((await call("POST", "/rules", { ...rule, operator: { toString: 1 } })).status).toBe(422);
	});

	it("does not detach an alias's recipients when recipient_ids is not a list", async () => {
		await db.prepare("INSERT INTO recipients (id, email, created_at, updated_at) VALUES ('r2', 'work@home.test', 1, 1)").run();
		const { data: alias } = await call("POST", "/aliases", { domain: "a.test", format: "custom", local_part: "shop" });
		const attached = async () => (await db.prepare("SELECT COUNT(*) AS n FROM alias_recipients").first<number>("n")) ?? 0;
		expect((await call("POST", "/alias-recipients", { alias_id: alias.id, recipient_ids: ["r2"] })).status).toBe(200);
		expect((await call("POST", "/alias-recipients", { alias_id: alias.id, recipient_ids: "r2" })).status).toBe(422);
		expect(await attached()).toBe(1);
		// Nor does it leave out the one that is no id.
		expect((await call("POST", "/alias-recipients", { alias_id: alias.id, recipient_ids: ["r2", null] })).status).toBe(400);
		expect(await attached()).toBe(1);
		expect((await call("POST", "/alias-recipients", { alias_id: alias.id, recipient_ids: [] })).status).toBe(200);
		expect(await attached()).toBe(0);
	});

	it("does not make an alias that goes to the default address when recipient_ids is not a list", async () => {
		expect((await call("POST", "/aliases", { domain: "a.test", format: "custom", local_part: "shop", recipient_ids: "r2" })).status).toBe(422);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM aliases").first("n")).toBe(0);
		expect((await call("POST", "/aliases", { domain: "a.test", format: "custom", local_part: "shop" })).status).toBe(201);
	});
});

describe("new aliases per day", () => {
	it("holds for messages that arrive at the same moment", async () => {
		const db = testDb();
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", createAliasesFromMail: true, newAliasesPerSender: 2, newAliasesPerDay: 3 });
		// The two counts, for the day and for the sender.
		lookTogether(db, 2, 12);
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET, WORKERS_PLAN: "paid", EMAIL: { send: async () => ({ messageId: "<s@test>" }) } } as unknown as Env;
		const rejected: string[] = [];
		await Promise.all(
			Array.from({ length: 12 }, (_, i) => {
				const raw = `From: b@x.test\r\nTo: n${i}@a.test\r\nSubject: s\r\nMessage-ID: <${i}@x.test>\r\n\r\nhi\r\n`;
				return worker.email(
					{
						to: `n${i}@a.test`,
						from: "b@x.test",
						headers: new Headers({ From: "b@x.test", "Message-ID": `<${i}@x.test>` }),
						raw: new Response(raw).body,
						rawSize: raw.length,
						setReject: (why: string) => rejected.push(why),
						forward: async () => undefined,
					} as unknown as ForwardableEmailMessage,
					env,
				);
			}),
		);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM aliases").first<number>("n")).toBe(2);
		expect(rejected).toEqual(Array(10).fill("This address does not exist"));
	});

	it("holds for sending too, and a message that is refused is not shown as sent", async () => {
		const db = testDb();
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, smtpEnabled: true, smtpFromPolicy: "auto_create", newAliasesPerDay: 1 });
		const { password } = await createMailPassword(db, { name: "app", username: "u", allowImap: false, allowPop3: false, allowSmtp: true });
		const sent: string[] = [];
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET, WORKERS_PLAN: "paid", EMAIL: { send: async ({ from }: { from: string }) => (sent.push(from), { messageId: "<s@test>" }) } } as unknown as Env;
		// What sending looks up first: the allowance, the alias, its domain and the aliases of the day.
		lookTogether(db, 4, 2);
		const send = (from: string) =>
			app.fetch(
				new Request("https://alias.test/mail-api/v1/smtp/send", {
					method: "POST",
					headers: { Authorization: `Basic ${btoa(`u:${password}`)}`, "Content-Type": "application/json" },
					body: JSON.stringify({ mailFrom: from, rcptTo: ["bob@x.test"], raw: btoa(`From: ${from}\r\nTo: bob@x.test\r\nSubject: s\r\n\r\nhi\r\n`) }),
				}),
				env,
			);
		const answers = await Promise.all([send("one@a.test"), send("two@a.test")]);
		expect(answers.map((answer) => answer.status).sort()).toEqual([200, 429]);
		expect(sent).toHaveLength(1);
		const { results } = await db.prepare("SELECT alias_address, status FROM events WHERE kind = 'smtp_send'").all();
		expect(results).toEqual([{ alias_address: answers[0]!.status === 200 ? "one@a.test" : "two@a.test", status: "ok" }]);
	});

	it("counts aliases made by sending apart, and never refuses one that exists", async () => {
		const db = testDb();
		const make = (address: string) => ensureAlias(db, address, "", { forwardEnabled: true, autoSource: SMTP_AUTO_SOURCE, limits: { perDay: 0, perSource: 1 } });
		await ensureAlias(db, "mail@a.test", "", { forwardEnabled: true, autoSource: "x.test" });
		await make("one@a.test");
		await expect(make("two@a.test")).rejects.toBeInstanceOf(AliasLimitError);
		expect((await make("one@a.test")).address).toBe("one@a.test");
	});
});

describe("text and patterns", () => {
	it("keeps text after a < that starts no tag", () => {
		expect(htmlToPlainText("<p>if x < 5 you pay</p><p>code 1234</p>")).toBe("if x < 5 you pay\ncode 1234");
	});

	it("does not spend time on repeated empty groups", () => {
		const started = Date.now();
		const regex = compileLinearRegex("a(((){1000}){1000}){1000}b");
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(testLinearRegex(regex!, "ab")).toBe(true);
	});
});

describe("IMAP", () => {
	afterEach(() => void vi.useRealTimers());

	/** A mail app with three messages in its folder, and what the Worker was asked to do. */
	async function mailApp(worker: Partial<Record<keyof MailGatewayClient, (...args: never[]) => unknown>>) {
		vi.useFakeTimers();
		let out = "";
		const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, done) { out += chunk.toString(); done(); } });
		const messages = [1, 2, 3].map((uid) => ({ id: `mb_${uid}`, uid, flags: [], size: 1, createdAt: 1, subject: "", from: "a@b.test", to: "a@b.test" }));
		const gateway = { status: async () => ({ protocols: { imap: true } }), imapMessages: async () => ({ uidvalidity: 1, uidnext: 4, messages }), ...worker } as unknown as MailGatewayClient;
		attachImapSession(socket, { gateway, allowPlaintextAuth: true } as Parameters<typeof attachImapSession>[1], true);
		/** What the app is told in this time. */
		const say = async (text: string, ms = 100) => {
			out = "";
			if (text) socket.push(`${text}\r\n`);
			await vi.advanceTimersByTimeAsync(ms);
			return out;
		};
		await say("a LOGIN u p");
		await say("b SELECT INBOX");
		return { socket, say };
	}
	const limited = () => new GatewayError(429, "Rate limit exceeded");

	it("waits out the request limit in a long COPY instead of ending halfway", async () => {
		const copied: string[] = [];
		let asked = 0;
		const { socket, say } = await mailApp({
			imapCopy: async (_creds: unknown, id: string) => {
				if (++asked === 3) throw limited();
				copied.push(id);
			},
		});
		expect(await say("c UID COPY 1:3 Trash")).toBe("");
		expect(await say("", 15_000)).toContain("c OK COPY completed");
		expect(copied).toEqual(["mb_1", "mb_2", "mb_3"]);
		socket.destroy();
	});

	it("keeps telling the app that a long COPY goes on", async () => {
		// A few seconds for each, and the limit in between: many apps give up on a server that is silent for a minute.
		let limitedUntil = 0;
		const { socket, say } = await mailApp({
			imapCopy: async (_creds: unknown, id: string) => {
				if (id === "mb_2") limitedUntil ||= Date.now() + 55_000;
				if (Date.now() < limitedUntil) throw limited();
				await new Promise((resolve) => setTimeout(resolve, 8_000));
			},
		});
		let said = await say("c UID COPY 1:3 Trash");
		for (let waited = 0; !said.includes("c OK COPY completed"); waited += 30_000) {
			expect(waited).toBeLessThan(120_000);
			said = await say("", 30_000);
			expect(said).toMatch(/^(\* OK Still working\r\n)+(c OK COPY completed\r\n)?$|^c OK COPY completed\r\n$/);
		}
		// One that is done at once says nothing more, however long the app was quiet before.
		await say("", 60_000);
		expect(await say("d UID COPY 1 Trash", 9_000)).toBe("d OK COPY completed\r\n");
		socket.destroy();
	});

	it("copies nothing more once the app is gone", async () => {
		const asked: string[] = [];
		const { socket, say } = await mailApp({
			imapCopy: async (_creds: unknown, id: string) => {
				asked.push(id);
				if (asked.length === 2) throw limited();
			},
		});
		await say("c UID COPY 1:3 Trash");
		socket.destroy();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(asked).toEqual(["mb_1", "mb_2"]);
	});

	it("waits out the limit for a message the app uploads, and when it empties the folder", async () => {
		const done: string[] = [];
		let refuse = true;
		const once = (what: string) => async () => {
			refuse = !refuse;
			if (!refuse) throw limited();
			done.push(what);
		};
		const { socket, say } = await mailApp({ imapAppend: once("append"), imapExpunge: once("expunge") });
		await say("c APPEND Sent {5+}");
		expect(await say("hello", 15_000)).toContain("c OK APPEND completed");
		expect(await say("d EXPUNGE", 15_000)).toContain("d OK EXPUNGE completed");
		expect(await say("e CLOSE", 15_000)).toContain("e OK CLOSE completed");
		expect(done).toEqual(["append", "expunge", "expunge"]);
		socket.destroy();
	});

	it("counts only the folder STATUS asks about", async () => {
		const db = testDb();
		await saveSettings(db, { ...(await loadSettings(db)), mailboxEnabled: true, imapEnabled: true });
		const { password } = await createMailPassword(db, { name: "app", username: "u", allowImap: true, allowPop3: false, allowSmtp: false });
		const queries: string[] = [];
		const prepare = db.prepare.bind(db);
		db.prepare = (sql: string) => (queries.push(sql), prepare(sql));
		const folders = async (query: string) => {
			const response = await app.fetch(new Request(`https://alias.test/mail-api/v1/imap/folders${query}`, { headers: { Authorization: `Basic ${btoa(`u:${password}`)}` } }), { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env);
			return ((await response.json()) as { folders: { name: string; exists: number }[] }).folders;
		};
		expect(await folders("?folder=Sent")).toEqual([expect.objectContaining({ name: "Sent", exists: 0, unseen: 0 })]);
		expect(queries.find((sql) => sql.includes("AS unread"))).toContain("WHERE folder = ?");
		expect(await folders("?folder=Nope")).toHaveLength(5);
	});
});
