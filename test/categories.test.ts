import { beforeEach, describe, expect, it, vi } from "vitest";
import { categoryState, MAX_CATEGORIES, MAX_CATEGORIZED_PER_DAY, normalizeCategories, parseTags } from "../src/categories";
import { loadConfig, saveConfig } from "../src/config";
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
	return () => (vi.restoreAllMocks(), vi.unstubAllGlobals());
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

describe("other services", () => {
	type Call = { url: string; headers: Headers; body: any; redirect?: string };
	let calls: Call[];
	let reply: (body: any) => Response;
	beforeEach(() => {
		calls = [];
		reply = () => Response.json({ answers: { q0: { type: "noul", noul: 0.95 }, q1: { type: "noul", noul: 0.1 } } });
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			const call = { url, headers: new Headers(init.headers), body: JSON.parse(init.body as string), redirect: init.redirect };
			calls.push(call);
			return reply(call.body);
		});
	});

	it.each([
		["typesafe", "", "https://api.typesafe.ai/v1/systemone", "jev-latest"],
		["openrouter", "", "https://openrouter.ai/api/v1/decisions", "~typesafe/jev-latest"],
		["openrouter", "cloudflare/clef-flash", "https://openrouter.ai/api/v1/decisions", "cloudflare/clef-flash"],
		["baseten", "", "https://inference.baseten.co/v1/systemone", "decision-models/baseten-bison-latest"],
	])("are asked in the same way: %s %s", async (decisionProvider, decisionModel, url, model) => {
		await saveConfig(db, { decisionProvider, decisionModel, decisionApiKey: "secret-key" });
		expect(parseTags((await deliver()).categories)).toEqual([{ kind: "spam", p: 0.95 }]);
		expect(calls[0]).toMatchObject({ url, redirect: "manual", body: { model, state: { subject: "Hello" }, questions: { q0: { type: "noul" }, q1: { type: "noul" } } } });
		expect(calls[0]!.headers.get("Authorization")).toBe("Bearer secret-key");
		expect(asked).toEqual([]);
	});

	it("OpenAI has a request and an answer of its own", async () => {
		await saveConfig(db, { decisionProvider: "openai", decisionApiKey: "secret-key" });
		reply = () => Response.json({ answers: [{ type: "predicate", name: "q1", probability: 0.8 }, { type: "predicate", name: "q0", probability: 0.2 }] });
		expect(parseTags((await deliver()).categories)).toEqual([{ kind: "marketing", p: 0.8 }]);
		expect(calls[0]).toMatchObject({ url: "https://api.openai.com/v1/decisions", body: { model: "gpt-6-luna", questions: [{ type: "predicate", name: "q0" }, { type: "predicate", name: "q1" }] } });
		expect(JSON.parse(calls[0]!.body.input)).toMatchObject({ subject: "Hello" });
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		reply = () => Response.json({ answers: [{ type: "refusal", name: "q0" }, { type: "predicate", name: "q1", probability: 0.8 }] });
		expect(await deliver()).toMatchObject({ status: "sent", categories: null });
	});

	it.each([
		["https://models.example.org/v1/", "https://models.example.org/v1/systemone", "Authorization", "Bearer secret-key"],
		["https://models.example.org/api/decisions", "https://models.example.org/api/decisions", "Authorization", "Bearer secret-key"],
		["https://me.services.ai.azure.com/providers/microsoft/v1/systemone", "https://me.services.ai.azure.com/providers/microsoft/v1/systemone", "api-key", "secret-key"],
	])("any address with that API: %s", async (decisionBaseUrl, url, header, value) => {
		await saveConfig(db, { decisionProvider: "systemone", decisionBaseUrl, decisionModel: "mine", decisionApiKey: "secret-key" });
		await deliver();
		expect([calls[0]!.url, calls[0]!.headers.get(header), calls[0]!.body.model]).toEqual([url, value, "mine"]);
	});

	it("get nothing while the key, the address or the model is missing, or for an address inside", async () => {
		for (const config of [{ decisionProvider: "typesafe" }, { decisionProvider: "systemone", decisionModel: "m" }, { decisionProvider: "systemone", decisionModel: "", decisionBaseUrl: "https://m.example.org" }]) {
			await saveConfig(db, config as never);
			expect(await deliver()).toMatchObject({ status: "sent", categories: null });
		}
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		await saveConfig(db, { decisionModel: "m", decisionBaseUrl: "https://10.0.0.1/v1" });
		expect(await deliver()).toMatchObject({ status: "sent", categories: null });
		expect([calls.length, asked.length]).toEqual([0, 0]);
	});

	it("an environment value that cannot be used stops the sorting, and mail goes to no other service", async () => {
		(env as { DECISION_PROVIDER?: string }).DECISION_PROVIDER = "typsafe";
		expect(await deliver()).toMatchObject({ status: "sent", categories: null });
		expect([calls.length, asked.length]).toEqual([0, 0]);
	});

	it("the key is not in what is logged or shown", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		await saveConfig(db, { decisionProvider: "typesafe", decisionApiKey: "secret-key" });
		reply = () => new Response("bad key secret-key", { status: 401 });
		await deliver();
		expect(warn.mock.calls.flat().join(" ")).toContain("HTTP 401: bad key …");
		expect((await send("/categories/test", {})).headers.get("location")).toContain("HTTP+401");
		expect(await (await send("/categories")).text()).not.toContain("secret-key");
	});
});

const send = async (path: string, fields?: Record<string, string>, verified = false) =>
	app.fetch(
		new Request(ORIGIN + path, {
			method: fields ? "POST" : "GET",
			headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
			body: fields && new URLSearchParams(fields).toString(),
		}),
		env,
	);

describe("choosing the service", () => {
	const save = async (fields: Record<string, string>, verified: boolean) => new URL((await send("/categories", { categorizeMail: "1", ...fields }, verified)).headers.get("location")!, ORIGIN).searchParams.get("notice");
	const options = async () => (await loadConfig(env)).decisions;

	it("another service, address or account takes the passkey; another model or Cloudflare does not", async () => {
		expect(await save({ decisionProvider: "typesafe", decisionApiKey: "k1" }, false)).toBe("notice.reauth");
		expect((await options()).provider).toBe("cloudflare");
		expect(await save({ decisionProvider: "typesafe", decisionApiKey: "k1" }, true)).toBe("notice.settingsSaved");
		expect(await save({ decisionProvider: "typesafe", decisionModel: "jev-1.16.0" }, false)).toBe("notice.settingsSaved");
		expect(await options()).toMatchObject({ provider: "typesafe", apiKey: "k1", model: "jev-1.16.0" });
		expect(await save({ decisionProvider: "typesafe", decisionApiKey: "k2" }, false)).toBe("notice.reauth");
		expect(await save({ decisionProvider: "cloudflare" }, false)).toBe("notice.settingsSaved");
	});

	it("a key is not kept for another service", async () => {
		await save({ decisionProvider: "typesafe", decisionApiKey: "k1" }, true);
		await save({ decisionProvider: "openrouter" }, true);
		expect(await options()).toMatchObject({ provider: "openrouter", apiKey: "", model: "~typesafe/jev-latest", defaultModel: true });
		expect(await (await send("/categories")).text()).toContain("has no key, address or model yet");
	});

	it("addresses and models that cannot be used are refused", async () => {
		for (const fields of [
			{ decisionProvider: "cloudflare", decisionModel: "@cf/meta/llama" },
			{ decisionProvider: "typesafe", decisionModel: "a b" },
			{ decisionProvider: "systemone", decisionBaseUrl: "http://models.example.org" },
			{ decisionProvider: "systemone", decisionBaseUrl: "https://alias.test/v1" },
		])
			expect(await save(fields as unknown as Record<string, string>, true), JSON.stringify(fields)).toBe("notice.badDecisionModel");
	});

	it("the model can be tried with a made-up scam", async () => {
		answer = say(0.984);
		const location = (await send("/categories/test", {})).headers.get("location")!;
		expect(location).toContain("notice=notice.decisionWorks&n.percent=98");
		expect(asked[0]!.state.subject).toContain("prize");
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
