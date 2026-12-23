import { beforeEach, describe, expect, it, vi } from "vitest";
import { categoryState, MAX_CATEGORIES, MAX_CATEGORIZED_PER_DAY, normalizeCategories, parseTags } from "../src/categories";
import { loadConfig } from "../src/config";
import { resendMailboxMessage } from "../src/forward";
import worker, { app } from "../src/index";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Sorting forwarded mail with a decision model, which is played by a stub here. */
const ORIGIN = "https://alias.test";
type Asked = { model: string; state: Record<string, unknown>; questions: Record<string, { type: string; instructions: string }> };
let db: D1Database;
let env: Env;
let sent: { subject: string; text?: string }[];
let asked: Asked[];
let answer: (input: Asked) => unknown;
const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });
/** Answers the questions in order: spam, marketing, then the owner's categories. */
const say = (...p: unknown[]) => (input: Asked) => ({ answers: Object.fromEntries(Object.keys(input.questions).map((id, index) => [id, { type: "noul", noul: p[index] ?? 0 }])) });

beforeEach(async () => {
	db = testDb();
	sent = [];
	asked = [];
	answer = say();
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: { send: async (message: (typeof sent)[number]) => (sent.push(message), { messageId: `<s${sent.length}@test>` }) },
		AI: { run: async (model: string, input: Asked) => (asked.push({ ...input, model: `${model} ${input.model}` }), answer(input)) },
	} as unknown as Env;
	await change({ aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, categorizeMail: true });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
	return () => vi.restoreAllMocks();
});

let count = 0;
async function deliver(options: { subject?: string; body?: string; type?: string; id?: string } = {}) {
	const lines = ["From: Shop <news@s.test>", "To: shop@a.test", `Subject: ${options.subject ?? "Hello"}`, `Message-ID: <${options.id ?? (count += 1)}@x>`, "Date: Mon, 1 Jun 2026 00:00:00 +0000", ...(options.type ? [`Content-Type: ${options.type}`] : [])];
	const raw = [...lines, "", options.body ?? "Hi there", ""].join("\r\n");
	const headers = new Headers(lines.map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)] as [string, string]));
	await worker.email!({ to: "shop@a.test", from: "news@s.test", headers, raw: new Response(raw).body, rawSize: raw.length, forward: async () => undefined, setReject: () => undefined } as never, env);
	return (await db.prepare("SELECT id, status, error, categories, mailbox_message_id AS kept FROM forwards ORDER BY rowid DESC LIMIT 1").first<{ id: string; status: string; error: string | null; categories: string | null; kept: string | null }>())!;
}
const stored = async () => (await db.prepare("SELECT id, folder, reason, categories FROM mailbox_messages").all<{ id: string; folder: string; reason: string; categories: string | null }>()).results;

describe("sorting forwarded mail", () => {
	it("is off until it is turned on, and asks nothing when every category is off", async () => {
		await change({ categorizeMail: false });
		expect((await deliver()).categories).toBeNull();
		await change({ categorizeMail: true, categorizeSpam: false, categorizeMarketing: false });
		expect((await deliver()).categories).toBeNull();
		expect([asked.length, sent.length]).toEqual([0, 2]);
	});

	it("records what the model is sure enough of, and forwards the message as it is", async () => {
		await change({ mailCategories: [{ name: "Bills", description: "receipts" }, { name: "Travel", description: "" }] });
		answer = say(0.1, 0.956, 0.7, 0.69);
		const row = await deliver({ subject: "Offers" });
		expect(parseTags(row.categories)).toEqual([{ kind: "marketing", p: 0.96 }, { kind: "own", name: "Bills", p: 0.7 }]);
		expect([row.status, sent[0]!.subject]).toEqual(["sent", "Offers"]);
		expect(asked[0]!.model).toBe("@cf/cloudflare/clef-2 clef-2");
		const questions = Object.values(asked[0]!.questions);
		expect(questions.map((question) => question.type)).toEqual(Array(4).fill("noul"));
		expect(questions[2]!.instructions).toContain('"Bills", which the recipient describes as "receipts"');
	});

	it("puts the categories in front of the subject when the owner wants that", async () => {
		await change({ categorySubject: true, mailCategories: [{ name: "帳單", description: "" }], language: "en" });
		answer = say(0, 0.9, 0.8);
		await deliver({ subject: "Offers" });
		answer = say();
		await deliver({ subject: "Plain" });
		expect(sent.map((message) => message.subject)).toEqual(["[Marketing] [帳單] Offers", "Plain"]);
	});

	it.each([
		["fails", async () => Promise.reject(new Error("busy"))],
		["gives something else", async () => ({ answers: { q0: { noul: "yes" } } })],
		["gives nothing", async () => null],
	])("forwards the message as usual when the model %s", async (_name, reply) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		await change({ categorySpamAction: "quarantine", categorySubject: true });
		answer = reply;
		expect(await deliver()).toMatchObject({ status: "sent", categories: null });
		expect(sent.map((message) => message.subject)).toEqual(["Hello"]);
	});

	it("does not wait long for an answer", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const real = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => real(run, ms === 5000 ? 5 : ms)) as never);
		answer = () => new Promise(() => undefined);
		expect(await deliver()).toMatchObject({ status: "sent", categories: null });
	});

	it("stops asking after so many messages in a day", async () => {
		await db
			.prepare("INSERT INTO forwards (id, inbound_id, alias_address, status, categories, created_at, updated_at) SELECT 'f' || value, 'i' || value, 'shop@a.test', 'sent', '[]', unixepoch() - 60, 1 FROM json_each(?)")
			.bind(JSON.stringify(Array.from({ length: MAX_CATEGORIZED_PER_DAY }, (_, i) => i)))
			.run();
		expect(await deliver()).toMatchObject({ status: "sent" });
		expect([asked.length, sent.length]).toEqual([0, 1]);
	});

	it("sends the model no encrypted mail", async () => {
		const armor = "-----BEGIN PGP MESSAGE-----\r\n\r\nwV4D\r\n-----END PGP MESSAGE-----";
		await deliver({ body: armor });
		await deliver({ type: 'multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"', body: `--b\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n--b\r\nContent-Type: application/octet-stream\r\n\r\n${armor}\r\n--b--` });
		expect([asked.length, sent.length]).toEqual([0, 2]);
	});

	it("asks once about a message that is tried again", async () => {
		const works = env.EMAIL;
		answer = say(0, 0.9);
		env.EMAIL = { send: async () => Promise.reject(new Error("down")) } as never;
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		await deliver({ id: "again" }).catch(() => undefined);
		env.EMAIL = works;
		expect(parseTags((await deliver({ id: "again" })).categories)).toEqual([{ kind: "marketing", p: 0.9 }]);
		expect([asked.length, sent.length]).toEqual([1, 1]);
	});
});

describe("spam", () => {
	it("is only marked, however sure the model is, until the owner chooses to keep it back", async () => {
		answer = say(1);
		expect(await deliver()).toMatchObject({ status: "sent", categories: '[{"kind":"spam","p":1}]' });
	});

	it("is kept back when it is almost certain, and forwarded when the owner sends it on", async () => {
		await change({ categorySpamAction: "quarantine" });
		answer = say(0.85);
		expect((await deliver()).status).toBe("sent");
		answer = say(0.97);
		const row = await deliver();
		expect(row).toMatchObject({ status: "skipped", error: "quarantined as spam (97%)" });
		const [kept] = await stored();
		expect(kept).toMatchObject({ id: row.kept, folder: "Skipped", reason: "spam", categories: '[{"kind":"spam","p":0.97}]' });
		expect(sent).toHaveLength(1);
		expect(await resendMailboxMessage(env, await loadConfig(env), kept!.id)).toMatchObject({ ok: true });
		expect([asked.length, sent.length]).toEqual([2, 2]);
	});

	it("is forwarded when it cannot be kept whole", async () => {
		await change({ categorySpamAction: "quarantine", mailboxEnabled: false });
		answer = say(1);
		expect((await deliver()).status).toBe("sent");
		await change({ mailboxEnabled: true, mailboxMaxMessageKb: 64 });
		expect((await deliver({ body: "x".repeat(70_000) })).status).toBe("sent");
		expect(await stored()).toEqual([]);
		expect(sent).toHaveLength(2);
	});
});

describe("what the model sees", () => {
	const mail = { from: "a@s.test", fromName: null, subject: "s\r\nx", senderVerified: true, mailingList: false };

	it("is the beginning of the text, without filler nobody can see", () => {
		expect(categoryState({ ...mail, text: `Hi\u200b\u034f \r\n  there ${"y".repeat(5000)}` })).toMatchObject({ subject: "s x", text: expect.stringMatching(/^Hi there y{1991}$/) });
		expect(categoryState({ ...mail, html: "<style>p{}</style><p>Big <b>sale</b></p>" }).text).toBe("Big sale");
	});

	it("does not take long for a large message", () => {
		const start = performance.now();
		categoryState({ ...mail, text: "\u200b ".repeat(2_000_000) });
		categoryState({ ...mail, html: "<p> ".repeat(2_000_000) });
		expect(performance.now() - start).toBeLessThan(1000);
	});
});

describe("the page", () => {
	const send = async (path: string, fields?: Record<string, string>) =>
		app.fetch(
			new Request(ORIGIN + path, {
				method: fields ? "POST" : "GET",
				headers: { cookie: await signIn(db, TEST_SECRET, { verified: false }), Origin: ORIGIN, ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
				body: fields && new URLSearchParams(fields).toString(),
			}),
			env,
		);

	it("saves the settings and the owner's categories, and shows them", async () => {
		const saved = await send("/categories", { categorizeMail: "1", categorizeSpam: "1", categorySpamAction: "quarantine", name_0: " Bills ", description_0: "a <b>", name_1: "", description_1: "gone", name_2: "bills" });
		expect(saved.headers.get("location")).toContain("notice.settingsSaved");
		expect(await loadSettings(db)).toMatchObject({ categorizeMail: true, categorizeSpam: true, categorizeMarketing: false, categorySpamAction: "quarantine", categorySubject: false, mailCategories: [{ name: "Bills", description: "a <b>" }] });
		const html = await (await send("/categories")).text();
		expect(html).toContain('name="name_0" value="Bills"');
		expect(html).toContain('value="a &lt;b&gt;"');
		expect(html).not.toContain("no AI binding");
		delete (env as { AI?: unknown }).AI;
		expect(await (await send("/categories")).text()).toContain("no AI binding");
	});

	it("shows the categories in Activity and in the mailbox, escaped", async () => {
		await change({ mailCategories: [{ name: "<i>Bills", description: "" }], storeForwardedCopy: true });
		answer = say(0.9, 0, 0.8);
		await deliver();
		const id = (await stored())[0]!.id;
		for (const path of ["/activity", "/mailbox?folder=INBOX", `/mailbox/${id}`]) {
			const html = await (await send(path)).text();
			expect(html, path).toContain('<span class="pill tag bad">Spam 90%</span><span class="pill tag">&lt;i&gt;Bills 80%</span>');
		}
	});
});

describe("stored values", () => {
	it("are cleaned", () => {
		expect(normalizeCategories("x")).toEqual([]);
		expect(normalizeCategories([null, { name: 5 }, { name: "a\nb", description: 7 }])).toEqual([{ name: "a b", description: "" }]);
		expect(normalizeCategories(Array.from({ length: 50 }, (_, i) => ({ name: `n${i}` })))).toHaveLength(MAX_CATEGORIES);
		expect([parseTags(null), parseTags("{"), parseTags("{}"), parseTags('[null,{"kind":"x","p":1},{"kind":"own","p":1}]')]).toEqual([null, null, null, []]);
	});
});
