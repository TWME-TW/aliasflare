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
		expect((await call("POST", "/alias-recipients", { alias_id: alias.id, recipient_ids: [] })).status).toBe(200);
		expect(await attached()).toBe(0);
	});
});

describe("new aliases per day", () => {
	it("holds for messages that arrive at the same moment", async () => {
		const db = testDb();
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", createAliasesFromMail: true, newAliasesPerSender: 2, newAliasesPerDay: 3 });
		// As with the real D1, an answer takes a while: every message has looked before the first alias is there.
		const batch = db.batch.bind(db);
		db.batch = (async (statements: D1PreparedStatement[]) => {
			const results = await batch(statements);
			await new Promise((resolve) => setTimeout(resolve, 20));
			return results;
		}) as typeof db.batch;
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
		const regex = compileLinearRegex("a(((){500}){500}){500}b");
		expect(Date.now() - started).toBeLessThan(100);
		expect(testLinearRegex(regex!, "ab")).toBe(true);
	});
});

describe("IMAP", () => {
	afterEach(() => void vi.useRealTimers());

	it("waits out the request limit in a long COPY instead of ending halfway", async () => {
		vi.useFakeTimers();
		let out = "";
		const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, done) { out += chunk.toString(); done(); } });
		const copied: string[] = [];
		let asked = 0;
		const messages = [1, 2, 3].map((uid) => ({ id: `mb_${uid}`, uid, flags: [], size: 1, createdAt: 1, subject: "", from: "a@b.test", to: "a@b.test" }));
		const gateway = {
			status: async () => ({ protocols: { imap: true } }),
			imapMessages: async () => ({ uidvalidity: 1, uidnext: 4, messages }),
			imapCopy: async (_creds: unknown, id: string) => {
				if (++asked === 3) throw new GatewayError(429, "Rate limit exceeded");
				copied.push(id);
			},
		} as unknown as MailGatewayClient;
		attachImapSession(socket, { gateway, allowPlaintextAuth: true } as Parameters<typeof attachImapSession>[1], true);
		for (const line of ["a LOGIN u p", "b SELECT INBOX", "c UID COPY 1:3 Trash"]) {
			socket.push(`${line}\r\n`);
			await vi.advanceTimersByTimeAsync(100);
		}
		expect(out).not.toContain("\r\nc ");
		await vi.advanceTimersByTimeAsync(15_000);
		expect(out).toContain("c OK COPY completed");
		expect(copied).toEqual(["mb_1", "mb_2", "mb_3"]);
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
