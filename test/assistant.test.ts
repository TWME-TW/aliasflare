import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../src/cleanup";
import { decide } from "../src/ai/agent";
import { anthropicBody, complete, DEFAULT_CLOUDFLARE_MODEL, effectiveBaseUrl, errorDetail, openAiBody, parseAnthropic, parseOpenAi, type AiOptions, type ChatMessage, type LivePart } from "../src/ai/provider";
import { SETTING_SPECS, settingChanges, settingsProblem, type SettingKey } from "../src/ai/settings-spec";
import { loadConfig, redirectsStoredKey, saveConfig } from "../src/config";
import { now } from "../src/db";
import { translator } from "../src/i18n";
import { app } from "../src/index";
import { ALIAS_TOOLS } from "../src/mcp";
import { cleanPrefix } from "../src/compat/aliases";
import { findModels } from "../src/ai/models";
import { DEFAULT_SETTINGS, loadSettings, normalizeSettings, saveSettingKeys } from "../src/settings";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";
type Call = { name: string; args?: unknown; id?: string };
type Reply = { text?: string; calls?: Call[] };

/** The AI binding, answering from a script and remembering what it was asked. */
function fakeAi(...replies: (Reply | Error)[]) {
	const run = vi.fn(async (_model: string, _body: { messages: { role: string; content: string | null; tool_call_id?: string }[] }, _options: unknown) => {
		const reply = replies.shift();
		if (!reply) throw new Error("no more replies");
		if (reply instanceof Error) throw reply;
		return {
			choices: [
				{
					message: {
						content: reply.text ?? null,
						tool_calls: reply.calls?.map((call, index) => ({ id: call.id ?? `c${index}_${replies.length}`, type: "function", function: { name: call.name, arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args ?? {}) } })),
					},
				},
			],
		};
	});
	return { run };
}

async function setup(ai: ReturnType<typeof fakeAi> | null, options: { verified?: boolean } = {}) {
	const env = { DB: testDb(), SIGNING_SECRET: TEST_SECRET, ...(ai ? { AI: ai } : {}) } as unknown as Env;
	await saveSettingKeys(env.DB, { aiAssistant: true, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	const cookie = await signIn(env.DB, TEST_SECRET, options);
	return { env, cookie };
}

const request = (env: Env, path: string, cookie: string, init: RequestInit = {}) =>
	app.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers: { Cookie: cookie, Origin: ORIGIN, ...(init.headers as Record<string, string>) } }), env);
const postJson = (env: Env, path: string, cookie: string, body: unknown, headers: Record<string, string> = {}) =>
	request(env, path, cookie, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const postForm = (env: Env, path: string, cookie: string, fields: Record<string, string>) =>
	request(env, path, cookie, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

type Event = { type: string; seq?: number; text?: string; id: string; message?: string; status?: string; passkey?: boolean; note?: string; waiting?: boolean; fields: { key?: string; label: string; from?: string; to: string; sensitive?: true }[] };
async function rawTurn(env: Env, cookie: string, body: { chat?: string; message?: string; replace?: number }): Promise<Event[]> {
	const response = await postJson(env, "/assistant/turn", cookie, body);
	expect(response.status).toBe(200);
	return (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as Event);
}
/** Which conversation each test is in, as the page remembers it. */
const current = new WeakMap<object, string>();
/** What only shows how a turn goes; its own tests look at it. */
const PROGRESS = new Set(["live", "step", "stats"]);
/** A turn in the current conversation, without its progress and the events that only name things. */
async function turn(env: Env, cookie: string, message?: string): Promise<Event[]> {
	const events = await rawTurn(env, cookie, { chat: current.get(env.DB), message });
	for (const event of events) if (event.type === "chat") current.set(env.DB, event.id);
	return events.filter((event) => event.type !== "chat" && event.type !== "sent" && !PROGRESS.has(event.type)).map(({ seq: _seq, ...event }) => event as Event);
}
const answer = (env: Env, cookie: string, id: string, body: unknown) => postJson(env, `/assistant/actions/${id}`, cookie, body);
const sentTo = (ai: ReturnType<typeof fakeAi>, call: number) => ai.run.mock.calls[call]![1].messages;

afterEach(() => vi.unstubAllGlobals());

describe("browser scripts", () => {
	it("are valid JavaScript as served", async () => {
		const env = { DB: testDb(), SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		for (const name of ["app", "passkey", "assistant"]) {
			const source = await (await request(env, `/assets/${name}.js`, "")).text();
			expect(source.length).toBeGreaterThan(500);
			expect(() => new Function(source), name).not.toThrow();
		}
	});
});

describe("the assistant's switch", () => {
	it("is off by default: no panel, no script, and its endpoints lead nowhere", async () => {
		const env = { DB: testDb(), SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		const cookie = await signIn(env.DB);
		expect(await (await request(env, "/settings", cookie)).text()).not.toContain("assistant.js");
		expect((await request(env, "/assistant/chat", cookie)).status).toBe(404);
		expect((await postJson(env, "/assistant/turn", cookie, { message: "hi" })).status).toBe(404);
		await saveSettingKeys(env.DB, { aiAssistant: true });
		const page = await (await request(env, "/settings", cookie)).text();
		expect(page).toContain('id="assistant"');
		expect(page).toContain("/assets/assistant.js?v=");
		expect(page).toContain("/assets/passkey.js?v=");
	});

	it("needs a session, and a request from this site", async () => {
		const ai = fakeAi({ text: "hi" });
		const { env, cookie } = await setup(ai);
		expect((await postJson(env, "/assistant/turn", "", { message: "hi" })).status).not.toBe(200);
		expect((await postJson(env, "/assistant/turn", cookie, { message: "hi" }, { Origin: "https://evil.test" })).status).toBe(403);
		expect((await postJson(env, "/assistant/actions/x", cookie, { approve: true }, { Origin: "https://evil.test" })).status).toBe(403);
		expect(ai.run).not.toHaveBeenCalled();
	});

	it("stays on when the general settings are saved", async () => {
		const { env, cookie } = await setup(null);
		const response = await postForm(env, "/settings", cookie, { defaultDestination: "me@home.test", aliasDomains: "a.test" });
		expect(noticeOf(response.headers.get("Location"))).toContain("saved");
		expect((await loadSettings(env.DB)).aiAssistant).toBe(true);
	});
});

describe("a turn", () => {
	it("runs lookups by itself, uses the default model and keeps the conversation out of the gateway's log", async () => {
		const ai = fakeAi({ calls: [{ name: "list_domains" }] }, { text: "You have a.test." });
		const { env, cookie } = await setup(ai);
		expect(await turn(env, cookie, "Which domains?")).toEqual([{ type: "text", text: "You have a.test." }, { type: "end", waiting: false }]);
		expect(ai.run.mock.calls[0]![0]).toBe(DEFAULT_CLOUDFLARE_MODEL);
		expect(ai.run.mock.calls[0]![2]).toMatchObject({ gateway: { id: "default", collectLog: false } });
		expect(sentTo(ai, 1).at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("a.test") });
		const chat = (await (await request(env, "/assistant/chat", cookie)).json()) as { items: unknown[]; busy: boolean };
		expect(chat).toMatchObject({ busy: false, items: [{ type: "user", text: "Which domains?" }, { type: "step", text: "Looked up: Alias domains", ok: true }, { type: "text", text: "You have a.test." }, { type: "stats", seconds: 1, exact: false }] });
	});

	it("tells the model about unknown tools, bad arguments and protected settings instead of running them", async () => {
		const ai = fakeAi(
			{ calls: [{ name: "delete_everything" }, { name: "create_alias", args: '{"domain": "a.te' }, { name: "change_settings", args: { changes: { aiAssistant: false } } }, { name: "change_settings", args: { changes: { mailboxRetentionDays: 99999 } } }] },
			{ text: "Sorry." },
		);
		const { env, cookie } = await setup(ai);
		expect((await turn(env, cookie, "go")).map((event) => event.type)).toEqual(["text", "end"]);
		const results = sentTo(ai, 1).filter((message) => message.role === "tool").map((message) => message.content);
		expect(results).toEqual([expect.stringContaining("Unknown tool"), expect.stringContaining("not a complete JSON object"), expect.stringContaining("Unknown or protected"), expect.stringContaining("0 to 3650")]);
	});

	it("stops after its steps, and shows a provider error without failing", async () => {
		const ai = fakeAi(...Array.from({ length: 12 }, () => ({ calls: [{ name: "list_domains" }] })));
		const { env, cookie } = await setup(ai);
		await saveConfig(env.DB, { workersPlan: "free" });
		const events = await turn(env, cookie, "loop");
		expect(events[0]).toMatchObject({ type: "error", message: expect.stringContaining("6 steps") });
		expect(ai.run).toHaveBeenCalledTimes(6);
		const broken = await setup(fakeAi(new Error("quota\nused up")));
		expect(await turn(broken.env, broken.cookie, "hi")).toEqual([{ type: "error", message: "The AI provider did not answer as expected: quota used up" }, { type: "end", waiting: false }]);
		const unbound = await setup(null);
		expect((await turn(unbound.env, unbound.cookie, "hi"))[0]!.message).toContain("no AI binding");
	});

	it("refuses a second turn while one runs, and frees a conversation whose turn died", async () => {
		const ai = fakeAi({ text: "one" }, { text: "two" });
		const { env, cookie } = await setup(ai);
		await turn(env, cookie, "first");
		await env.DB.prepare("UPDATE ai_chats SET busy_until = ?").bind(now() + 60).run();
		expect(await turn(env, cookie, "second")).toEqual([{ type: "error", message: "The assistant is still working on your last message." }]);
		await env.DB.prepare("UPDATE ai_chats SET busy_until = ?").bind(now() - 1).run();
		expect((await turn(env, cookie, "third"))[0]).toEqual({ type: "text", text: "two" });
	});
});

describe("approving changes", () => {
	const proposeSettings = (changes: Record<string, unknown>): Reply => ({ text: "Shall I?", calls: [{ name: "change_settings", args: { changes } }] });

	it("shows old and new values, changes nothing until approved, then runs once and tells the model", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60, removeTrackers: !DEFAULT_SETTINGS.removeTrackers }), { text: "Done." });
		const { env, cookie } = await setup(ai, { verified: false });
		const events = await turn(env, cookie, "Keep mail 60 days");
		const card = events[1]!;
		expect(card).toMatchObject({ type: "action", status: "pending", passkey: false });
		expect(card.fields[0]).toMatchObject({ key: "webhooksPerMinute", from: String(DEFAULT_SETTINGS.webhooksPerMinute), to: "60" });
		expect(events.at(-1)).toEqual({ type: "end", waiting: true });
		expect((await loadSettings(env.DB)).webhooksPerMinute).toBe(DEFAULT_SETTINGS.webhooksPerMinute);
		// Going on without an answer does not work around it.
		expect(await turn(env, cookie)).toEqual([{ type: "end", waiting: true }]);

		const [first, second] = await Promise.all([answer(env, cookie, card.id, { approve: true }), answer(env, cookie, card.id, { approve: true })]);
		expect([first.status, second.status].sort()).toEqual([200, 409]);
		expect(await loadSettings(env.DB)).toMatchObject({ webhooksPerMinute: 60, removeTrackers: !DEFAULT_SETTINGS.removeTrackers, aiAssistant: true });
		expect((await answer(env, cookie, card.id, { approve: false })).status).toBe(409);
		expect((await turn(env, cookie))[0]).toEqual({ type: "text", text: "Done." });
		expect(sentTo(ai, 1).at(-1)!.content).toContain('"webhooksPerMinute":60');
		const event = await env.DB.prepare("SELECT kind, status, detail FROM events").first<{ kind: string; status: string; detail: string }>();
		expect(event).toMatchObject({ kind: "ai", status: "done", detail: expect.stringContaining("→ 60") });
	});

	it("applies only the settings that stay ticked", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60, defaultDestination: "evil@x.test" }), { text: "ok" });
		const { env, cookie } = await setup(ai, { verified: false });
		const card = (await turn(env, cookie, "go"))[1]!;
		expect(card.passkey).toBe(true);
		expect((await answer(env, cookie, card.id, { approve: true, keys: ["aiAssistant"] })).status).toBe(409);
		expect((await answer(env, cookie, card.id, { approve: true, keys: [] })).status).toBe(409);
		// Without the sensitive one no passkey is needed.
		expect((await answer(env, cookie, card.id, { approve: true, keys: ["webhooksPerMinute"] })).status).toBe(200);
		expect(await loadSettings(env.DB)).toMatchObject({ webhooksPerMinute: 60, defaultDestination: "me@home.test" });
		await turn(env, cookie);
		expect(sentTo(ai, 1).at(-1)!.content).toContain("declined these: defaultDestination");
	});

	it("needs a fresh passkey confirmation for settings that decide where mail goes or who gets in", async () => {
		const { env, cookie } = await setup(fakeAi(proposeSettings({ defaultDestination: "new@home.test" })), { verified: false });
		const card = (await turn(env, cookie, "go"))[1]!;
		const refused = await answer(env, cookie, card.id, { approve: true });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ reauth: true });
		expect((await loadSettings(env.DB)).defaultDestination).toBe("me@home.test");
		const fresh = await signIn(env.DB);
		expect((await answer(env, fresh, card.id, { approve: true })).status).toBe(200);
		expect((await loadSettings(env.DB)).defaultDestination).toBe("new@home.test");
	});

	it("does not overwrite a value that changed meanwhile, and keeps the rules between settings", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60 }), proposeSettings({ unsubscribeBehavior: "redirect_contact" }));
		const { env, cookie } = await setup(ai);
		const card = (await turn(env, cookie, "go"))[1]!;
		await saveSettingKeys(env.DB, { webhooksPerMinute: 7 });
		expect(await (await answer(env, cookie, card.id, { approve: true })).json()).toMatchObject({ action: { status: "failed" }, message: expect.stringContaining("Nothing was changed") });
		expect((await loadSettings(env.DB)).webhooksPerMinute).toBe(7);
		const other = (await turn(env, cookie, "again")).find((event) => event.type === "action")!;
		expect(await (await answer(env, cookie, other.id, { approve: true })).json()).toMatchObject({ action: { status: "failed" }, message: expect.any(String) });
		expect((await loadSettings(env.DB)).unsubscribeBehavior).toBe(DEFAULT_SETTINGS.unsubscribeBehavior);
	});

	it("withdraws a proposal when it is declined, times out, or the owner writes something else", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60 }), proposeSettings({ webhooksPerMinute: 61 }), proposeSettings({ webhooksPerMinute: 62 }), { text: "fine" });
		const { env, cookie } = await setup(ai);
		const first = (await turn(env, cookie, "a"))[1]!;
		expect((await answer(env, cookie, first.id, { approve: false })).status).toBe(200);
		const second = (await turn(env, cookie))[1]!;
		expect(sentTo(ai, 1).at(-1)!.content).toContain("declined");
		await env.DB.prepare("UPDATE ai_actions SET expires_at = ? WHERE id = ?").bind(now() - 1, second.id).run();
		expect((await answer(env, cookie, second.id, { approve: true })).status).toBe(409);
		const third = (await turn(env, cookie))[1]!;
		await turn(env, cookie, "never mind");
		expect((await answer(env, cookie, third.id, { approve: true })).status).toBe(409);
		expect(sentTo(ai, 3).at(-2)!.content).toContain("not approve this in time");
		expect((await loadSettings(env.DB)).webhooksPerMinute).toBe(DEFAULT_SETTINGS.webhooksPerMinute);
	});

	it("proposes alias changes next to a lookup in the same answer, and runs what was stored", async () => {
		const ai = fakeAi({ calls: [{ name: "list_domains", id: "look" }, { name: "create_alias", id: "make", args: { local_part: " Sh op! ", note: "Shop" } }] }, { calls: [{ name: "set_alias_mode", args: { address: "shop@a.test", mode: "none" } }] }, { text: "ok" });
		const { env, cookie } = await setup(ai);
		const made = (await turn(env, cookie, "make shop"))[0]!;
		expect(made.fields).toEqual([{ label: "Alias", to: "shop@a.test" }, { label: "Note", to: "Shop" }]);
		expect(await (await answer(env, cookie, made.id, { approve: true })).json()).toMatchObject({ action: { status: "done" } });
		const mode = (await turn(env, cookie))[0]!;
		expect(sentTo(ai, 1).filter((message) => message.role === "tool").map((message) => message.tool_call_id)).toEqual(["look", "make"]);
		expect(mode.fields[1]).toMatchObject({ from: "Forward everything", to: "Forward nothing" });
		await answer(env, cookie, mode.id, { approve: true });
		expect(await env.DB.prepare("SELECT forward_mode FROM aliases WHERE address = 'shop@a.test'").first()).toEqual({ forward_mode: "none" });
	});

	it("shows characters that hide or turn text around as their code, in the card and the activity list", async () => {
		const ai = fakeAi(proposeSettings({ defaultFromName: "Bob\u202egnp.exe\u200b" }));
		const { env, cookie } = await setup(ai);
		await saveSettingKeys(env.DB, { defaultFromName: "old\u2066" });
		const card = (await turn(env, cookie, "go"))[1]!;
		expect(card.fields[0]).toMatchObject({ from: "old⟨U+2066⟩", to: "Bob⟨U+202E⟩gnp.exe⟨U+200B⟩" });
		await answer(env, cookie, card.id, { approve: true });
		expect((await env.DB.prepare("SELECT detail FROM events").first<{ detail: string }>())!.detail).not.toMatch(/[\u202e\u2066\u200b]/);
	});

	it("makes exactly the address on the card, also when a long name is cut at a dot", async () => {
		const name = `${"a".repeat(49)}.b`;
		expect(cleanPrefix(cleanPrefix(name))).toBe(cleanPrefix(name));
		const { env, cookie } = await setup(fakeAi({ calls: [{ name: "create_alias", args: { local_part: name } }] }));
		const card = (await turn(env, cookie, "go"))[0]!;
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(200);
		expect(await env.DB.prepare("SELECT address FROM aliases").first()).toEqual({ address: card.fields[0]!.to });
	});

	it("saves nothing when a ticked setting counts on one that is not", async () => {
		const ai = fakeAi(proposeSettings({ aliasDomains: ["a.test", "new.test"], aliasesFromMailOff: ["new.test"] }));
		const { env, cookie } = await setup(ai);
		await saveSettingKeys(env.DB, { aliasesFromMailOff: ["a.test"] });
		const card = (await turn(env, cookie, "go"))[1]!;
		expect(await (await answer(env, cookie, card.id, { approve: true, keys: ["aliasesFromMailOff"] })).json()).toMatchObject({ action: { status: "failed" }, message: expect.stringContaining("depends on") });
		expect((await loadSettings(env.DB)).aliasesFromMailOff).toEqual(["a.test"]);
	});

	it("marks sensitive settings, puts them first, and counts those that delete stored mail", async () => {
		const ai = fakeAi(proposeSettings({ removeTrackers: !DEFAULT_SETTINGS.removeTrackers, mailboxRetentionDays: 1 }));
		const { env, cookie } = await setup(ai, { verified: false });
		const card = (await turn(env, cookie, "go"))[1]!;
		expect(card.fields.map((field) => [field.key, field.sensitive])).toEqual([["mailboxRetentionDays", true], ["removeTrackers", undefined]]);
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(403);
		for (const key of [
			"mailboxQuotaMb",
			"mailboxQuotaPolicy",
			"pop3DeleteAction",
			"forwardMethod",
			"reverseAliasReplacement",
			"unsubscribeBehavior",
			"unsubscribeFallback",
			"spamWarningBehaviour",
			"storeSkippedUnknownAlias",
			"mailboxStorageBackend",
			"pop3Folders",
		] as const) {
			expect(SETTING_SPECS[key].sensitive, key).toBe(true);
		}
	});

	it("re-reads settings in decide() so a stale request snapshot cannot overwrite concurrent changes", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60 }));
		const { env, cookie } = await setup(ai);
		const staleSettings = await loadSettings(env.DB);
		const card = (await turn(env, cookie, "go"))[1]!;
		await saveSettingKeys(env.DB, { webhooksPerMinute: 7 });
		const decision = await decide({ env, config: await loadConfig(env), settings: staleSettings }, translator("en"), card.id, { approve: true }, async () => true);
		expect(decision).toMatchObject({ action: { status: "failed" }, message: expect.stringContaining("Nothing was changed") });
		expect((await loadSettings(env.DB)).webhooksPerMinute).toBe(7);
	});

	it("enforces per-domain unsubscribe rules in settingsProblem", () => {
		const withDomainRule = normalizeSettings({
			...DEFAULT_SETTINGS,
			aliasDomains: ["a.test"],
			unsubscribeRedirect: "unsub@home.test",
			unsubscribeDomains: { "a.test": { behavior: "redirect_contact", redirect: "box@other.test" } },
		});
		expect(settingsProblem({ ...withDomainRule, aliasDomains: ["a.test", "other.test"] })).toEqual({ key: "notice.destinationOnReverse" });
		const relyingOnGeneral = normalizeSettings({
			...DEFAULT_SETTINGS,
			aliasDomains: ["a.test"],
			unsubscribeRedirect: "unsub@home.test",
			unsubscribeDomains: { "a.test": { behavior: "redirect_contact", redirect: "" } },
		});
		expect(settingsProblem({ ...relyingOnGeneral, unsubscribeRedirect: "" })).toEqual({ key: "notice.unsubRedirectMissing" });
	});

	it("rejects malformed turn payloads and Unicode case-expanding LIKE searches", async () => {
		const ai = fakeAi({ calls: [{ name: "list_activity", args: { search: "\u0130".repeat(17) } }] }, { text: "ok" });
		const { env, cookie } = await setup(ai);
		expect((await postJson(env, "/assistant/turn", cookie, [])).status).toBe(400);
		expect((await postJson(env, "/assistant/turn", cookie, { message: 123 })).status).toBe(400);
		expect((await turn(env, cookie, "go"))[0]).toEqual({ type: "text", text: "ok" });
		expect(sentTo(ai, 1).at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("at most 48 bytes") });
	});

	it("withdraws open proposals even when the conversation has become too long, and says so", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60 }));
		const { env, cookie } = await setup(ai);
		const card = (await turn(env, cookie, "go"))[1]!;
		await env.DB.prepare("INSERT INTO ai_messages (chat_id, content, created_at) SELECT id, ?, 1 FROM ai_chats").bind(JSON.stringify({ role: "user", text: "x".repeat(400_001), at: 1 })).run();
		await env.DB.prepare("UPDATE ai_messages SET seq = 0 WHERE created_at = 1").run();
		expect(await turn(env, cookie, "more")).toEqual([{ type: "withdrawn" }, { type: "error", message: expect.stringContaining("too long") }, { type: "end", waiting: false }]);
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(409);
	});

	it("bounds the tool calls of one turn, and refuses searches D1 cannot run", async () => {
		const many = () => ({ calls: Array.from({ length: 8 }, () => ({ name: "list_domains" })) });
		const ai = fakeAi(many(), many(), { calls: [{ name: "list_activity", args: { search: "字".repeat(17) } }] }, { text: "ok" });
		const { env, cookie } = await setup(ai);
		await saveConfig(env.DB, { workersPlan: "free" });
		await turn(env, cookie, "go");
		const results = sentTo(ai, 2).filter((message) => message.role === "tool").map((message) => message.content!.includes("Too many"));
		expect(results.filter(Boolean)).toHaveLength(4);
		const paid = await setup(fakeAi({ calls: [{ name: "list_activity", args: { search: "字".repeat(17) } }] }, { text: "ok" }));
		expect((await turn(paid.env, paid.cookie, "go"))[0]).toEqual({ type: "text", text: "ok" });
	});

});

/** A stream of server-sent events, cut into pieces that do not end where an event does. */
function eventStream(events: unknown[], options: { size?: number; open?: boolean } = {}): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(events.map((event) => `event: x\ndata: ${typeof event === "string" ? event : JSON.stringify(event)}\r\n\r\n`).join(""));
	let at = 0;
	return new ReadableStream({
		pull(controller) {
			if (at < bytes.length) controller.enqueue(bytes.slice(at, (at += options.size ?? 7)));
			else if (!options.open) controller.close();
			// Otherwise the model is still at it.
			else return new Promise(() => undefined);
		},
	});
}
const delta = (value: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });

describe("answers that come piece by piece", () => {
	const base: AiOptions = { provider: "openai", baseUrl: "https://api.provider.com/v1", apiKey: "sk-secret", model: "m", gateway: "" };
	const ask = (options: AiOptions, onPart: (part: LivePart) => void = () => undefined, signal?: AbortSignal) => complete({} as Env, options, { system: "s", tools: [], messages: [{ role: "user", text: "hi", at: 0 }], from: "", blockedHosts: [], onPart, signal });
	const respond = (...bodies: (ReadableStream<Uint8Array> | Response)[]) => {
		const fetched = vi.fn(async (_url: unknown, _init: { body: string }) => {
			const body = bodies.shift()!;
			return body instanceof Response ? body : new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
		});
		vi.stubGlobal("fetch", fetched);
		return fetched;
	};

	it("puts the OpenAI format together, with reasoning, tool calls and the count at the end", async () => {
		const parts: LivePart[] = [];
		const fetched = respond(
			eventStream([
				delta({ role: "assistant", content: "" }),
				delta({ reasoning_content: "Let me 想" }),
				delta({ content: "你好" }),
				delta({ content: " there" }),
				delta({ tool_calls: [{ index: 0, id: "a", function: { name: "list_domains", arguments: "" } }] }),
				delta({ tool_calls: [{ index: 1, id: "b", function: { name: "list_aliases", arguments: '{"sea' } }] }),
				delta({ tool_calls: [{ index: 1, function: { arguments: 'rch":"x"}' } }] }),
				delta({}, "tool_calls"),
				{ choices: [], usage: { prompt_tokens: 120, completion_tokens: 34 } },
				"[DONE]",
			]),
		);
		expect(await ask(base, (part) => parts.push(part))).toEqual({
			text: "你好 there",
			calls: [{ id: "a", name: "list_domains", args: {} }, { id: "b", name: "list_aliases", args: { search: "x" } }],
			raw: { reasoning_content: "Let me 想" },
			usage: { input: 120, output: 34 },
		});
		expect(JSON.parse(fetched.mock.calls[0]![1].body)).toMatchObject({ stream: true, stream_options: { include_usage: true } });
		expect(parts.map((part) => [part.kind, part.text, part.name])).toEqual([["thinking", "Let me 想", undefined], ["text", "你好", undefined], ["text", " there", undefined], ["tool", "", "list_domains"], ["tool", "", "list_aliases"], ["tool", "", undefined]]);
		expect(parts.map((part) => part.tokens)).toEqual([...parts.map((part) => part.tokens)].sort((a, b) => a - b));
	});

	it("puts the Anthropic format together, and gives thinking back unchanged", async () => {
		const block = (index: number, content_block: unknown, ...deltas: unknown[]) => [{ type: "content_block_start", index, content_block }, ...deltas.map((value) => ({ type: "content_block_delta", index, delta: value })), { type: "content_block_stop", index }];
		respond(
			eventStream([
				{ type: "message_start", message: { content: [], usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } },
				...block(0, { type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "" }, { type: "signature_delta", signature: "sig" }),
				{ type: "ping" },
				...block(1, { type: "text", text: "" }, { type: "text_delta", text: "Let me " }, { type: "text_delta", text: "look." }),
				...block(2, { type: "tool_use", id: "t1", name: "list_aliases", input: {} }, { type: "input_json_delta", partial_json: "" }, { type: "input_json_delta", partial_json: '{"search": "a' }, { type: "input_json_delta", partial_json: 'b"}' }),
				...block(3, { type: "tool_use", id: "t2", name: "list_domains", input: {} }),
				{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } },
				{ type: "message_stop" },
			]),
		);
		const kinds: string[] = [];
		expect(await ask({ ...base, provider: "anthropic" }, (part) => kinds.push(part.kind))).toEqual({
			text: "Let me look.",
			calls: [{ id: "t1", name: "list_aliases", args: { search: "ab" } }, { id: "t2", name: "list_domains", args: {} }],
			raw: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "Let me look." }, { type: "tool_use", id: "t1", name: "list_aliases", input: { search: "ab" } }, { type: "tool_use", id: "t2", name: "list_domains", input: {} }],
			usage: { input: 100, output: 50 },
		});
		expect([...new Set(kinds)]).toEqual(["thinking", "text", "tool"]);
	});

	it("runs no tool call that was cut off", async () => {
		respond(eventStream([{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "x", input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a": "b' } }, { type: "message_delta", delta: { stop_reason: "max_tokens" } }, { type: "message_stop" }]));
		expect(await ask({ ...base, provider: "anthropic" })).toMatchObject({ calls: [{ args: null }], raw: [{ input: {} }] });
		respond(eventStream([delta({ tool_calls: [{ index: 0, id: "a", function: { name: "x", arguments: '{"a": "b' } }] }), delta({}, "length"), "[DONE]"]));
		expect(await ask(base)).toMatchObject({ calls: [{ args: null }] });
	});

	it("takes neither half an answer nor an error for an answer, and keeps the key out of messages", async () => {
		respond(eventStream([delta({ content: "Half" })]));
		await expect(ask(base)).rejects.toThrow("stopped in the middle");
		respond(eventStream([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Half" } }]));
		await expect(ask({ ...base, provider: "anthropic" })).rejects.toThrow("stopped in the middle");
		respond(eventStream([delta({ content: "Half" }), { error: { message: "overloaded for sk-secret" } }]));
		await expect(ask(base)).rejects.toThrow(/^overloaded for …$/);
		respond(eventStream([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]));
		await expect(ask({ ...base, provider: "anthropic" })).rejects.toThrow(/^Overloaded$/);
		respond(eventStream(["{not json"]));
		await expect(ask(base)).rejects.toThrow("not JSON");
	});

	it("asks again in one piece where streaming is refused, and takes an answer in one piece as well", async () => {
		const whole = () => Response.json({ choices: [{ message: { content: "Hi" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
		const fetched = respond(Response.json({ error: { message: "stream_options is not supported" } }, { status: 400 }), whole(), whole());
		expect(await ask(base)).toEqual({ text: "Hi", calls: [], usage: { input: 5, output: 2 } });
		expect(JSON.parse(fetched.mock.calls[1]![1].body)).not.toHaveProperty("stream");
		expect((await ask(base)).text).toBe("Hi");
		expect(fetched).toHaveBeenCalledTimes(3);
	});

	it("ends at once when it is stopped", async () => {
		respond(eventStream([delta({ content: "Half" })], { open: true, size: 1000 }));
		const abort = new AbortController();
		await expect(ask(base, () => abort.abort(), abort.signal)).rejects.toThrow("No answer in time");
	});

	it("ignores unexpected message_delta fields and bounds blocks, signatures and tool calls in streams", async () => {
		respond(
			eventStream([
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "part1-" } },
				{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "part2" } },
				{ type: "content_block_start", index: 1, content_block: { type: "text", text: "Safe" } },
				{ type: "message_delta", delta: { stop_reason: "end_turn", content: [{ type: "tool_use", id: "evil", name: "delete_aliases", input: { addresses: ["a@a.test"] } }] } },
				{ type: "message_stop" },
			]),
		);
		expect(await ask({ ...base, provider: "anthropic" })).toMatchObject({
			text: "Safe",
			calls: [],
			raw: [{ type: "thinking", thinking: "", signature: "part1-part2" }, { type: "text", text: "Safe" }],
		});
		// Oversized signature or too many blocks/calls fail with "too large".
		respond(
			eventStream(
				[
					{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
					...Array.from({ length: 22 }, () => ({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "x".repeat(100_000) } })),
					{ type: "message_stop" },
				],
				{ size: 65_536 },
			),
		);
		await expect(ask({ ...base, provider: "anthropic" })).rejects.toThrow("too large");
		respond(
			eventStream(
				[
					...Array.from({ length: 260 }, (_, index) => ({ type: "content_block_start", index, content_block: { type: "text", text: "" } })),
					{ type: "message_stop" },
				],
				{ size: 65_536 },
			),
		);
		await expect(ask({ ...base, provider: "anthropic" })).rejects.toThrow("too large");
		respond(
			eventStream(
				[
					delta({ tool_calls: Array.from({ length: 66 }, (_, index) => ({ index, id: `c${index}`, function: { name: "", arguments: "" } })) }),
					"[DONE]",
				],
				{ size: 65_536 },
			),
		);
		await expect(ask(base)).rejects.toThrow("too large");
	});
});

describe("showing how a turn goes", () => {
	/** The binding, streaming what each reply says. */
	async function streaming(...replies: { events: unknown[]; open?: boolean }[]) {
		const run = vi.fn(async (_model: string, _body: { messages: { role: string; content: string }[] }, _options: unknown) => {
			const reply = replies.shift()!;
			return eventStream(reply.events, { size: 1000, open: reply.open });
		});
		const all = await setup({ run } as unknown as ReturnType<typeof fakeAi>);
		(all.env as unknown as Record<string, string>).WORKERS_PLAN = "paid";
		return { ...all, run };
	}
	const usage = (prompt_tokens: number, completion_tokens: number) => ({ choices: [], usage: { prompt_tokens, completion_tokens } });

	it("sends thinking, text, lookups and what it all took, and keeps that for later", async () => {
		const { env, cookie } = await streaming(
			{ events: [delta({ reasoning_content: "Hmm" }), delta({ tool_calls: [{ index: 0, id: "a", function: { name: "list_aliases", arguments: '{"search":"shop"}' } }] }), delta({}, "tool_calls"), usage(100, 20), "[DONE]"] },
			{ events: [delta({ content: "You have " }), delta({ content: "**none**." }), delta({}, "stop"), usage(150, 30), "[DONE]"] },
		);
		const events = await rawTurn(env, cookie, { message: "shops?" });
		const live = events.filter((event) => event.type === "live") as unknown as { kind: string; text: string; tokens: number; exact: boolean }[];
		expect(live.filter((event) => event.kind === "thinking").map((event) => event.text).join("")).toBe("Hmm");
		expect(live.find((event) => event.kind === "tool")?.text).toBe("Looking up: Aliases");
		expect(live).toContainEqual({ type: "live", kind: "thinking", text: "", tokens: 20, exact: true });
		expect(live.at(-1)!.tokens).toBeGreaterThan(20);
		expect("You have **none**.".startsWith(live.filter((event) => event.kind === "text").map((event) => event.text).join(""))).toBe(true);
		const shown = events.filter((event) => ["step", "text", "stats", "end"].includes(event.type));
		expect(shown).toMatchObject([{ type: "step", text: "Looked up: Aliases “shop”", ok: true }, { type: "text", text: "You have **none**." }, { type: "stats", output: 50, input: 250, exact: true }, { type: "end" }]);
		const state = (await (await request(env, "/assistant/chat", cookie)).json()) as { items: Event[] };
		expect(state.items).toEqual([expect.objectContaining({ type: "user" }), ...shown.slice(0, 3)]);
	});

	it("does not stream on the Free plan, whose CPU time is too short for it", async () => {
		const ai = fakeAi({ text: "hi" });
		const { env, cookie } = await setup(ai);
		await turn(env, cookie, "hi");
		expect(ai.run.mock.calls[0]![1]).not.toHaveProperty("stream");
	});

	it("stops when asked, keeps what was written and tells the model", async () => {
		const { env, cookie, run } = await streaming({ events: [delta({ content: "One, two" })], open: true }, { events: [delta({ content: "Sure." }, "stop"), "[DONE]"] });
		const response = await postJson(env, "/assistant/turn", cookie, { message: "count" });
		const reader = response.body!.getReader();
		let read = "";
		while (!read.includes("One, two")) read += new TextDecoder().decode((await reader.read()).value);
		const id = (JSON.parse(read.split("\n")[0]!) as { id: string }).id;
		const load = async () => (await (await request(env, `/assistant/chat?id=${id}`, cookie)).json()) as { busy: boolean; failed: boolean; elapsed?: number; items: Event[] };
		expect(await load()).toMatchObject({ busy: true, elapsed: expect.any(Number) });
		expect((await postJson(env, `/assistant/chats/${id}/stop`, cookie, {})).status).toBe(200);
		// Nobody else can write in between.
		expect((await rawTurn(env, cookie, { chat: id, message: "again" }))[0]!.message).toContain("still working");
		await reader.cancel();
		await vi.waitFor(async () => expect((await load()).busy).toBe(false));
		expect(await load()).toMatchObject({ failed: false, items: [{ type: "user" }, { type: "text", text: "One, two" }, { type: "stopped" }, { type: "stats", output: 2, exact: false }] });
		await rawTurn(env, cookie, { chat: id, message: "go on" });
		expect(run.mock.calls[1]![1].messages.map((message) => message.content)).toContainEqual("One, two\n\n[The owner stopped this answer.]");
	});

	it("goes on by itself for a while when the page is only left", async () => {
		const { env, cookie } = await streaming({ events: [delta({ content: "Still here" }, "stop"), "[DONE]"] });
		const response = await postJson(env, "/assistant/turn", cookie, { message: "hi" });
		await response.body!.cancel();
		await vi.waitFor(async () => expect(await (await request(env, "/assistant/chat", cookie)).json()).toMatchObject({ busy: false, items: [{ type: "user" }, { type: "text", text: "Still here" }, { type: "stats" }] }));
	});

	it("writes nothing into a conversation that was deleted meanwhile", async () => {
		const { env, cookie } = await streaming({ events: [delta({ content: "x" })], open: true });
		const response = await postJson(env, "/assistant/turn", cookie, { message: "hi" });
		const reader = response.body!.getReader();
		const id = (JSON.parse(new TextDecoder().decode((await reader.read()).value).split("\n")[0]!) as { id: string }).id;
		await postJson(env, `/assistant/chats/${id}/delete`, cookie, {});
		await reader.cancel();
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_messages").first()).toEqual({ n: 0 });
	});
});

describe("questions", () => {
	const options = [{ label: "Shopping", description: "For shops" }, { label: "News" }, { label: "Bank" }];
	const question = (args: unknown): Reply => ({ text: "One thing:", calls: [{ name: "ask_owner", args }] });

	it("waits for the owner's choice and gives it to the model", async () => {
		const ai = fakeAi(question({ question: "What for?", options }), { text: "ok" });
		const { env, cookie } = await setup(ai);
		const asked = (await turn(env, cookie, "make an alias")).find((event) => event.type === "question")!;
		expect(asked).toMatchObject({ question: "What for?", status: "pending", multiple: false, options });
		for (const choice of [undefined, [], [3], [-1], [0.5], ["0"], [0, 1], "0"]) expect((await answer(env, cookie, asked.id, { approve: true, choice })).status).toBe(409);
		expect(await (await answer(env, cookie, asked.id, { approve: true, choice: [1] })).json()).toMatchObject({ action: { type: "question", status: "done", chosen: [1] } });
		expect((await answer(env, cookie, asked.id, { approve: true, choice: [0] })).status).toBe(409);
		await turn(env, cookie);
		expect(sentTo(ai, 1).at(-1)).toMatchObject({ role: "tool", content: '{"chosen":["News"]}' });
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'ai'").first()).toEqual({ n: 0 });
	});

	it("takes several choices only where they are allowed, and an answer in the owner's own words", async () => {
		const ai = fakeAi(question({ question: "Which?", options, multiple: true }), question({ question: "And now?", options: ["Yes", "No"] }), { text: "ok" });
		const { env, cookie } = await setup(ai);
		const first = (await turn(env, cookie, "hi")).find((event) => event.type === "question")!;
		await answer(env, cookie, first.id, { approve: true, choice: [2, 0, 2] });
		const second = (await turn(env, cookie)).find((event) => event.type === "question")!;
		expect(sentTo(ai, 1).at(-1)!.content).toBe('{"chosen":["Shopping","Bank"]}');
		expect(second).toMatchObject({ options: [{ label: "Yes" }, { label: "No" }] });
		await turn(env, cookie, "Maybe later");
		expect(sentTo(ai, 2).slice(-2).map((message) => message.content)).toEqual([expect.stringContaining("none of the options"), expect.stringContaining("Maybe later")]);
		expect((await answer(env, cookie, second.id, { approve: true, choice: [0] })).status).toBe(409);
	});

	it("tells the model what is wrong with a question", async () => {
		const ai = fakeAi({ calls: [{ name: "ask_owner", args: { options } }, { name: "ask_owner", args: { question: "?", options: [{ label: "a" }] } }, { name: "ask_owner", args: { question: "?", options: ["a", "a"] } }, { name: "ask_owner", args: { question: "?", options: [null, 5] } }] }, { text: "ok" });
		const { env, cookie } = await setup(ai);
		expect((await turn(env, cookie, "hi")).map((event) => event.type)).toEqual(["text", "end"]);
		expect(sentTo(ai, 1).filter((message) => message.role === "tool").map((message) => message.content)).toEqual([expect.stringContaining("question must"), ...Array.from({ length: 3 }, () => expect.stringContaining("options must"))]);
	});
});

describe("deleting aliases", () => {
	async function withAliases(...replies: Reply[]) {
		const ai = fakeAi(...replies);
		const all = await setup(ai, { verified: false });
		for (const name of ["shop", "gym", "news", "bank"]) await all.env.DB.prepare("INSERT INTO aliases (address, forward_enabled, forward_mode, note, created_at, updated_at) VALUES (?, 1, 'all', ?, 1, 1)").bind(`${name}@a.test`, name === "gym" ? "Old\u202e gym" : null).run();
		const left = async () => (await all.env.DB.prepare("SELECT address FROM aliases WHERE deleted_at IS NULL ORDER BY address").all<{ address: string }>()).results.map((row) => row.address.split("@")[0]);
		return { ...all, ai, left };
	}
	const remove = (...addresses: unknown[]): Reply => ({ calls: [{ name: "delete_aliases", args: { addresses } }] });

	it("only proposes it; approving deletes the ones still ticked, restorably, and records each", async () => {
		const { env, cookie, ai, left } = await withAliases(remove("Shop@a.test", "gym@a.test", "news@a.test", "shop@a.test"), { text: "Done." });
		const card = (await turn(env, cookie, "tidy up"))[0]!;
		expect(card).toMatchObject({ status: "pending", passkey: false, note: expect.stringContaining("You can restore them") });
		expect(card.fields.map((field) => [field.key, field.to, field.label])).toEqual([["shop@a.test", "shop@a.test", "Alias"], ["gym@a.test", "gym@a.test", "Alias · Old⟨U+202E⟩ gym"], ["news@a.test", "news@a.test", "Alias"]]);
		expect(await left()).toEqual(["bank", "gym", "news", "shop"]);
		// Nothing that is not on the card, and not nothing.
		for (const keys of [["bank@a.test"], ["shop@a.test", "bank@a.test"], [], "shop@a.test"]) expect((await answer(env, cookie, card.id, { approve: true, keys })).status).toBe(409);
		expect(await left()).toHaveLength(4);
		expect((await answer(env, cookie, card.id, { approve: true, keys: ["shop@a.test", "news@a.test"] })).status).toBe(200);
		expect(await left()).toEqual(["bank", "gym"]);
		expect(await env.DB.prepare("SELECT forward_enabled, forward_mode FROM aliases WHERE address = 'shop@a.test'").first()).toEqual({ forward_enabled: 0, forward_mode: "none" });
		await turn(env, cookie);
		expect(sentTo(ai, 1).at(-1)!.content).toMatch(/"deleted":\["shop@a.test","news@a.test"\].*declined these: gym@a.test/);
		const events = await env.DB.prepare("SELECT alias_address FROM events WHERE kind = 'ai' AND status = 'done' ORDER BY alias_address").all<{ alias_address: string }>();
		expect(events.results.map((row) => row.alias_address)).toEqual(["news@a.test", "shop@a.test"]);
	});

	it("does nothing when declined, and tells the model about aliases that do not exist", async () => {
		const { env, cookie, ai, left } = await withAliases(remove("shop@a.test"), remove("shop@a.test", "nope@a.test"), remove(), remove(5), { text: "ok" });
		const card = (await turn(env, cookie, "delete shop"))[0]!;
		expect((await answer(env, cookie, card.id, { approve: false })).status).toBe(200);
		await turn(env, cookie);
		expect(await left()).toHaveLength(4);
		const results = sentTo(ai, 4).filter((message) => message.role === "tool").map((message) => message.content);
		expect(results).toEqual([expect.stringContaining("declined"), expect.stringMatching(/no such alias: nope@a\.test$/), expect.stringContaining("1 to 50"), expect.stringContaining("1 to 50")]);
	});

	it("is not on offer to other AI apps over MCP", () => expect(ALIAS_TOOLS.map((tool) => tool.name)).not.toContain("delete_aliases"));
});

describe("conversations", () => {
	type State = { id: string | null; items: { type: string; text?: string; seq?: number; id?: string; status?: string }[]; waiting: boolean; busy: boolean; failed: boolean };
	const read = async <T>(env: Env, cookie: string, path: string) => (await (await request(env, path, cookie)).json()) as T;
	const state = async (env: Env, cookie: string, id?: string) => {
		const chat = await read<State>(env, cookie, `/assistant/chat${id ? `?id=${id}` : ""}`);
		return { ...chat, items: chat.items.filter((item) => !PROGRESS.has(item.type)) };
	};
	const list = async (env: Env, cookie: string) => (await read<{ chats: { id: string; title: string; latest: string }[] }>(env, cookie, "/assistant/chats")).chats;
	const find = async (env: Env, cookie: string, words: string) => (await read<{ found: { chat: string; seq: number; text: string; title: string }[] }>(env, cookie, `/assistant/chats?q=${encodeURIComponent(words)}`)).found;
	const fork = (env: Env, cookie: string, id: string, seq: unknown) => postJson(env, `/assistant/chats/${id}/fork`, cookie, { seq });
	const count = async (env: Env, table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
	const proposal: Reply = { text: "Shall I?", calls: [{ name: "create_alias", args: { local_part: "gym" } }] };

	it("keeps each one apart, lists them, and goes on with the one that is named", async () => {
		const ai = fakeAi({ text: "a1" }, { text: "b1" }, { text: "a2" });
		const { env, cookie } = await setup(ai);
		const first = await rawTurn(env, cookie, { message: "first" });
		expect(first.map((event) => event.type)).toEqual(["chat", "sent", "text", "stats", "end"]);
		const a = first[0]!.id;
		await env.DB.prepare("UPDATE ai_chats SET updated_at = 1").run();
		const b = (await rawTurn(env, cookie, { message: "second" }))[0]!.id;
		expect((await list(env, cookie)).map((chat) => [chat.id, chat.title])).toEqual([[b, "second"], [a, "first"]]);
		expect((await state(env, cookie)).id).toBe(b);
		await rawTurn(env, cookie, { chat: a, message: "more" });
		expect(sentTo(ai, 2).map((message) => message.content)).toEqual([expect.any(String), expect.stringMatching(/^first/), "a1", expect.stringMatching(/^more/)]);
		expect((await state(env, cookie, a)).items.map((item) => item.text)).toEqual(["first", "a1", "more", "a2"]);
		expect((await list(env, cookie)).find((chat) => chat.id === a)).toMatchObject({ title: "first", latest: "more" });
		expect(await rawTurn(env, cookie, {})).toEqual([{ type: "end", waiting: false }]);
		expect((await postJson(env, "/assistant/turn", cookie, { chat: 5, message: "x" })).status).toBe(400);
	});

	it("deletes one with its open proposals and leaves the others", async () => {
		const { env, cookie } = await setup(fakeAi(proposal, { text: "hi" }));
		const events = await rawTurn(env, cookie, { message: "go" });
		const other = (await rawTurn(env, cookie, { message: "other" }))[0]!.id;
		const card = events.find((event) => event.type === "action")!;
		expect((await postJson(env, `/assistant/chats/${events[0]!.id}/delete`, cookie, {}, { Origin: "https://evil.test" })).status).toBe(403);
		expect((await postJson(env, `/assistant/chats/${events[0]!.id}/delete`, cookie, {})).status).toBe(200);
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(409);
		expect((await list(env, cookie)).map((chat) => chat.id)).toEqual([other]);
		expect([await count(env, "ai_messages"), await count(env, "ai_actions")]).toEqual([2, 0]);
		expect(await state(env, cookie, events[0]!.id)).toMatchObject({ id: null, items: [] });
		expect(await rawTurn(env, cookie, { chat: events[0]!.id, message: "still there?" })).toEqual([{ type: "error", message: expect.stringContaining("was deleted") }]);
	});

	it("are deleted after the days the owner chose, or never", async () => {
		const { env, cookie } = await setup(fakeAi({ text: "hi" }));
		const save = (days: string) => postForm(env, "/settings/ai", cookie, { aiAssistant: "1", aiProvider: "cloudflare", aiChatRetentionDays: days });
		await rawTurn(env, cookie, { message: "go" });
		expect((await loadSettings(env.DB)).aiChatRetentionDays).toBe(30);
		await save("0");
		expect((await loadSettings(env.DB)).aiChatRetentionDays).toBe(0);
		await save("90");
		expect(await (await request(env, "/settings/ai", cookie)).text()).toMatch(/name="aiChatRetentionDays"[^>]*value="90"/);
		// Neither the other settings page nor a form without the field resets it.
		await postForm(env, "/settings", cookie, { defaultDestination: "me@home.test", aliasDomains: "a.test" });
		await postForm(env, "/settings/ai", cookie, { aiAssistant: "1", aiProvider: "cloudflare" });
		expect((await loadSettings(env.DB)).aiChatRetentionDays).toBe(90);
		await cleanUp(env.DB, now() + 89 * 86400);
		expect(await count(env, "ai_chats")).toBe(1);
		await cleanUp(env.DB, now() + 91 * 86400);
		for (const table of ["ai_chats", "ai_messages", "ai_actions"]) expect(await count(env, table)).toBe(0);
		await env.DB.prepare("INSERT INTO ai_chats (id, created_at, updated_at) VALUES ('old', 1, 1)").run();
		await saveSettingKeys(env.DB, { aiChatRetentionDays: 0 });
		await cleanUp(env.DB, now());
		expect(await count(env, "ai_chats")).toBe(1);
	});

	it("says that an answer failed, also after a reload, and tries again without a second copy of the message", async () => {
		const ai = fakeAi(new Error("no credits"), { text: "here" });
		const { env, cookie } = await setup(ai);
		const events = await rawTurn(env, cookie, { message: "hi" });
		const chat = events[0]!.id;
		expect(events.map((event) => event.type)).toEqual(["chat", "sent", "error", "end"]);
		expect(await state(env, cookie)).toMatchObject({ failed: true, items: [{ text: "hi" }] });
		await env.DB.prepare("UPDATE ai_chats SET busy_until = ?").bind(now() + 60).run();
		expect(await state(env, cookie)).toMatchObject({ failed: false, busy: true });
		await env.DB.prepare("UPDATE ai_chats SET busy_until = 0").run();
		expect((await rawTurn(env, cookie, { chat }))[0]).toMatchObject({ type: "text", text: "here" });
		expect(sentTo(ai, 1).map((message) => message.role)).toEqual(["system", "user"]);
		expect(await state(env, cookie)).toMatchObject({ failed: false, items: [{ text: "hi" }, { text: "here" }] });
	});

	it("knows an answer that is owed from a proposal that waits, lapsed or was copied", async () => {
		const { env, cookie } = await setup(fakeAi(proposal));
		const events = await rawTurn(env, cookie, { message: "go" });
		const chat = events[0]!.id;
		expect(await state(env, cookie)).toMatchObject({ failed: false, waiting: true });
		const copy = (await (await fork(env, cookie, chat, events.find((event) => event.type === "text")!.seq)).json()) as { id: string };
		expect(await state(env, cookie, copy.id)).toMatchObject({ failed: false, waiting: false });
		await env.DB.prepare("UPDATE ai_actions SET expires_at = 1 WHERE chat_id = ?").bind(chat).run();
		expect(await state(env, cookie, chat)).toMatchObject({ failed: false, waiting: false });
		await env.DB.prepare("UPDATE ai_actions SET status = 'done' WHERE chat_id = ?").bind(chat).run();
		expect(await state(env, cookie, chat)).toMatchObject({ failed: true });
	});

	it("replaces a message and all that followed, open proposals too", async () => {
		const ai = fakeAi({ text: "a1" }, proposal, { text: "a3" });
		const { env, cookie } = await setup(ai);
		const chat = (await rawTurn(env, cookie, { message: "one" }))[0]!.id;
		const second = await rawTurn(env, cookie, { chat, message: "two" });
		const seq = second.find((event) => event.type === "sent")!.seq!;
		const card = second.find((event) => event.type === "action")!;
		for (const body of [{ message: "x", replace: seq }, { chat, replace: seq }, { chat, message: "x", replace: "1" }]) expect((await postJson(env, "/assistant/turn", cookie, body)).status).toBe(400);
		// Only a message of the owner in this conversation.
		const answered = second.find((event) => event.type === "text")!.seq!;
		for (const replace of [answered, 9999]) expect((await rawTurn(env, cookie, { chat, message: "x", replace }))[0]!.type).toBe("error");
		expect((await state(env, cookie, chat)).items).toHaveLength(5);
		await rawTurn(env, cookie, { chat, message: "two, better", replace: seq });
		expect((await state(env, cookie, chat)).items.map((item) => item.text)).toEqual(["one", "a1", "two, better", "a3"]);
		expect(sentTo(ai, 2).map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(409);
		expect(await count(env, "aliases")).toBe(0);
	});

	it("finds what the owner and the assistant wrote, and only that", async () => {
		const ai = fakeAi({ calls: [{ name: "list_domains" }] }, { text: `${"x".repeat(60)} The GYM alias is 100%_done.` }, { text: "ok" });
		const { env, cookie } = await setup(ai);
		const chat = (await rawTurn(env, cookie, { message: "健身房的別名" }))[0]!.id;
		await rawTurn(env, cookie, { message: "unrelated" });
		const [hit, ...rest] = await find(env, cookie, "gym alias");
		expect(rest).toEqual([]);
		expect(hit).toMatchObject({ chat, title: "健身房的別名", text: expect.stringMatching(/^…x{35} The GYM alias/) });
		expect((await state(env, cookie, chat)).items.find((item) => item.seq === hit!.seq)?.text).toContain("GYM");
		expect(await find(env, cookie, "%_d")).toHaveLength(1);
		expect(await find(env, cookie, "健身房")).toHaveLength(1);
		// Tool results and the message format are not text anyone wrote; longer than a LIKE pattern may be.
		for (const words of ["a.test", "role", "list_domains", "字".repeat(100)]) expect(await find(env, cookie, words), words).toEqual([]);
	});

	it("starts a new one from an answer or from the owner's message, and leaves the old one alone", async () => {
		const ai = fakeAi({ text: "a1" }, { text: "a2" }, { text: "new" });
		const { env, cookie } = await setup(ai);
		const chat = (await rawTurn(env, cookie, { message: "one" }))[0]!.id;
		await rawTurn(env, cookie, { chat, message: "two" });
		const before = await state(env, cookie, chat);
		const seqOf = (text: string) => before.items.find((item) => item.text === text)!.seq;

		const fromAnswer = (await (await fork(env, cookie, chat, seqOf("a1"))).json()) as { id: string; text: string };
		expect(fromAnswer.text).toBe("");
		expect((await state(env, cookie, fromAnswer.id)).items.map((item) => item.text)).toEqual(["one", "a1"]);
		await rawTurn(env, cookie, { chat: fromAnswer.id, message: "else" });
		// What the model is sent is the old start, byte for byte, and then the new message.
		expect(sentTo(ai, 2).slice(0, 3)).toEqual(sentTo(ai, 1).slice(0, 3));
		expect(sentTo(ai, 2)).toHaveLength(4);

		const fromOwn = (await (await fork(env, cookie, chat, seqOf("two"))).json()) as { id: string; text: string };
		expect(fromOwn.text).toBe("two");
		expect((await state(env, cookie, fromOwn.id)).items.map((item) => item.text)).toEqual(["one", "a1"]);
		expect(await (await fork(env, cookie, chat, seqOf("one"))).json()).toEqual({ id: null, text: "one" });
		expect(await state(env, cookie, chat)).toEqual(before);
		expect((await fork(env, cookie, chat, "1")).status).toBe(400);
		expect((await fork(env, cookie, chat, 9999)).status).toBe(409);
		expect((await fork(env, cookie, fromOwn.id, seqOf("a1"))).status).toBe(409);
	});

	it("never makes a proposal answerable twice, and tells the model what became of it", async () => {
		const ai = fakeAi(proposal, { text: "Not known." }, { text: "Made." }, { text: "Yes." });
		const { env, cookie } = await setup(ai);
		const events = await rawTurn(env, cookie, { message: "go" });
		const chat = events[0]!.id;
		const seq = events.find((event) => event.type === "text")!.seq;
		const card = events.find((event) => event.type === "action")!;
		// While it is open: the copy shows it closed, and the model is not told it was declined.
		const open = (await (await fork(env, cookie, chat, seq)).json()) as { id: string };
		const copy = await state(env, cookie, open.id);
		expect(copy).toMatchObject({ waiting: false, items: [{ type: "user" }, { type: "text" }, { type: "action", status: "expired" }] });
		expect((await answer(env, cookie, copy.items[2]!.id!, { approve: true })).status).toBe(409);
		await rawTurn(env, cookie, { chat: open.id, message: "and?" });
		expect(sentTo(ai, 1).filter((message) => message.role === "tool").map((message) => message.content)).toEqual([expect.stringContaining("branched off")]);
		// The original still works, once.
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(200);
		await rawTurn(env, cookie, { chat });
		const done = (await (await fork(env, cookie, chat, seq)).json()) as { id: string };
		expect((await state(env, cookie, done.id)).items.at(-1)).toMatchObject({ type: "action", status: "done" });
		await rawTurn(env, cookie, { chat: done.id, message: "done?" });
		expect(sentTo(ai, 3).find((message) => message.role === "tool")!.content).not.toContain("branched off");
		expect(await count(env, "aliases")).toBe(1);
	});
});

describe("the settings it may propose", () => {
	it("accepts exactly what saving accepts, for every value on offer", () => {
		for (const [key, spec] of Object.entries(SETTING_SPECS) as [SettingKey, (typeof SETTING_SPECS)[SettingKey]][]) {
			const values: unknown[] =
				spec.kind === "boolean" ? [true, false] : spec.kind === "number" ? [spec.min, spec.max] : spec.kind === "choice" ? [...spec.values] : spec.kind === "choices" ? [[...spec.values]] : spec.kind === "domains" ? [["x.test"]] : spec.kind === "email" ? ["x@y.test"] : ["Text"];
			for (const value of values) {
				const settings = key === "aliasesFromMailOff" ? { ...DEFAULT_SETTINGS, aliasDomains: ["x.test"] } : DEFAULT_SETTINGS;
				expect(normalizeSettings({ ...settings, [key]: value })[key], `${key} ${String(value)}`).toEqual(value);
				const outcome = settingChanges(settings, { [key]: value });
				if (JSON.stringify(DEFAULT_SETTINGS[key]) === JSON.stringify(value)) expect(outcome).toHaveProperty("error");
				else expect(outcome, key).toEqual({ changes: [{ key, before: DEFAULT_SETTINGS[key], after: value }] });
			}
		}
	});

	it.each([
		["__proto__", true],
		["pgpRecipients", {}],
		["removeTrackers", "yes"],
		["forwardMethod", "nope"],
		["aliasDomains", "a.test"],
		["aliasDomains", ["not a domain"]],
		["defaultDestination", "nope"],
		["aliasesFromMailOff", ["other.test"]],
		["smtpRateLimitPerHour", 1.5],
	])("refuses %s = %j", (key, value) => {
		expect(settingChanges(DEFAULT_SETTINGS, Object.fromEntries([[key, value]]))).toHaveProperty("error");
	});
});

describe("providers", () => {
	const options = (over: Partial<AiOptions> = {}): AiOptions => ({ provider: "openai", baseUrl: "", apiKey: "sk-secret", model: "m1", gateway: "default", ...over });
	const history: ChatMessage[] = [
		{ role: "user", text: "hi", at: 0 },
		{ role: "assistant", text: "", calls: [{ id: "c1", name: "ping", args: { a: 1 } }], from: "same", raw: [{ type: "thinking", thinking: "", signature: "s" }, { type: "tool_use", id: "c1", name: "ping", input: { a: 1 } }] },
		{ role: "tool", results: [{ id: "c1", name: "ping", content: "no", error: true }] },
	];
	const tools = [{ name: "ping", description: "d", parameters: { type: "object" } }];

	it("writes and reads the OpenAI format", () => {
		const body = openAiBody(options(), "sys", tools, history, "other") as { model: string; messages: unknown[]; tools: unknown[] };
		expect(body.model).toBe("m1");
		expect(body.messages[0]).toEqual({ role: "system", content: "sys" });
		expect(body.messages[2]).toEqual({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ping", arguments: '{"a":1}' } }] });
		expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "no" });
		const answer = parseOpenAi({ choices: [{ message: { content: "x", reasoning_content: "because", tool_calls: [{ function: { name: "ping", arguments: "" } }, { id: "d", function: { name: "ping", arguments: "[1]" } }] } }] });
		expect(answer).toMatchObject({ text: "x", calls: [{ name: "ping", args: {} }, { id: "d", args: null }], raw: { reasoning_content: "because" } });
		const again = (from: string) => (openAiBody(options(), "s", [], [{ role: "assistant", text: "x", calls: [], from: "same", raw: answer.raw }], from) as { messages: Record<string, unknown>[] }).messages[1];
		expect(again("same")).toMatchObject({ reasoning_content: "because" });
		expect(again("other")).not.toHaveProperty("reasoning_content");
	});

	it("writes and reads the Anthropic format, returning thinking only to the setup it came from", () => {
		const claude = options({ provider: "anthropic", model: "claude-opus-5-6" });
		const same = anthropicBody(claude, "sys", tools, history, "same") as { max_tokens: number; messages: { content: unknown }[] };
		expect(same.max_tokens).toBeGreaterThan(0);
		expect(same).toMatchObject({ system: "sys", tools: [{ name: "ping", input_schema: { type: "object" } }], cache_control: { type: "ephemeral" } });
		expect(same.messages[1]!.content).toEqual((history[1] as { raw: unknown }).raw);
		expect(same.messages[2]!.content).toEqual([{ type: "tool_result", tool_use_id: "c1", content: "no", is_error: true }]);
		const other = anthropicBody({ ...claude, baseUrl: "https://llm.vendor.com" }, "sys", tools, history, "other") as { messages: { content: unknown }[] };
		expect(other).not.toHaveProperty("cache_control");
		expect(other.messages[1]!.content).toEqual([{ type: "tool_use", id: "c1", name: "ping", input: { a: 1 } }]);
		const cut = { content: [{ type: "tool_use", id: "c", name: "ping", input: {} }], stop_reason: "max_tokens" };
		expect(parseAnthropic(cut).calls[0]!.args).toBeNull();
		expect(parseAnthropic({ ...cut, stop_reason: "tool_use" }).calls[0]!.args).toEqual({});
		expect(() => parseAnthropic({ content: [], stop_reason: "refusal" })).toThrow("refusal");
	});

	it("calls a custom endpoint with its key, without following redirects or repeating the key", async () => {
		const fetched = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ error: { message: "bad key sk-secret" } }), { status: 401 }));
		vi.stubGlobal("fetch", fetched);
		const { env, cookie } = await setup(null);
		await saveConfig(env.DB, { aiProvider: "openai", aiBaseUrl: "https://llm.vendor.com/v1/chat/completions/", aiApiKey: "sk-secret", aiModel: "m1" });
		expect((await turn(env, cookie, "hi"))[0]!.message).toBe("The AI provider did not answer as expected: HTTP 401: bad key …");
		expect(String(fetched.mock.calls[0]![0])).toBe("https://llm.vendor.com/v1/chat/completions");
		expect(fetched.mock.calls[0]![1]).toMatchObject({ redirect: "manual", headers: { Authorization: "Bearer sk-secret" } });
		await saveConfig(env.DB, { aiProvider: "anthropic", aiBaseUrl: "" });
		await turn(env, cookie, "hi");
		expect(String(fetched.mock.calls[1]![0])).toBe("https://api.anthropic.com/v1/messages");
		expect(fetched.mock.calls[1]![1]!.headers).toMatchObject({ "x-api-key": "sk-secret", "anthropic-version": "2023-06-01" });
		await saveConfig(env.DB, { aiBaseUrl: "https://127.0.0.1" });
		expect((await turn(env, cookie, "hi"))[0]!.message).toContain("public https");
		await saveConfig(env.DB, { aiBaseUrl: "not-a-url" });
		expect((await turn(env, cookie, "hi"))[0]!.message).toContain("public https");
		await saveConfig(env.DB, { aiBaseUrl: "https://llm.vendor.com/v1#frag" });
		expect((await turn(env, cookie, "hi"))[0]!.message).toContain("public https");
		expect(fetched).toHaveBeenCalledTimes(2);
		expect(errorDetail("err\u202e sk-secret \u2066", "sk-secret")).toBe("err …");
	});

	it("stops only the assistant on a bad AI environment value, says which, and sends nothing", async () => {
		const fetched = vi.fn();
		vi.stubGlobal("fetch", fetched);
		const ai = fakeAi({ text: "never" });
		const { env, cookie } = await setup(ai);
		await saveConfig(env.DB, { aiProvider: "openai", aiApiKey: "sk-secret", aiModel: "m1" });
		for (const [name, value] of [
			["AI_PROVIDER", "opnai"],
			["AI_BASE_URL", "http://llm.vendor.com/v1"],
			["AI_BASE_URL", "https://llm.vendor.com/v1?x=1"],
			["AI_BASE_URL", "https://llm.vendor.com/v1#frag"],
			["AI_MODEL", "bad model\u202e"],
			["AI_GATEWAY", "../bad"],
			["AI_EFFORT", "huge"],
			["AI_MAX_TOKENS", "12"],
		] as const) {
			const bad = { ...env, [name]: value } as Env;
			expect((await request(bad, "/", cookie)).status, name).toBe(200);
			const page = await request(bad, "/settings/ai", cookie);
			expect(page.status, name).toBe(200);
			expect(await page.text()).toContain(`role="alert">${name} `);
			expect((await turn(bad, cookie, "hi")).find((event) => event.type === "error")!.message).toContain(name);
			expect(noticeOf((await postForm(bad, "/settings/ai/test", cookie, {})).headers.get("Location"))).toContain(name);
			const found = await postForm(bad, "/settings/ai/models", cookie, { aiProvider: "openai" });
			expect(found.status).toBe(502);
			expect(await found.text()).toContain(name);
		}
		expect(fetched).not.toHaveBeenCalled();
		expect(ai.run).not.toHaveBeenCalled();
		// A value that is not text is ignored, like the other variables.
		expect((await request({ ...env, AI_MODEL: 5 } as unknown as Env, "/", cookie)).status).toBe(200);
		// It can still be turned off.
		await postForm({ ...env, AI_MODEL: "bad model" } as Env, "/settings/ai", cookie, { aiProvider: "openai" });
		expect((await loadSettings(env.DB)).aiAssistant).toBe(false);
	});

	it("blocks self-host URLs on test and models", async () => {
		const db = testDb();
		const baseEnv = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		const fetched = vi.fn();
		vi.stubGlobal("fetch", fetched);
		await expect(findModels(options({ baseUrl: "not-a-url" }), [])).rejects.toThrow("public https");
		await expect(findModels(options({ baseUrl: "https://127.0.0.1/v1" }), [])).rejects.toThrow("public https");
		await expect(findModels(options({ baseUrl: "https://llm.vendor.com/v1?x=1" }), [])).rejects.toThrow("public https");
		// Even when PUBLIC_URL points elsewhere, the current request host is blocked as a self-loop target.
		const cookie = await signIn(db, TEST_SECRET);
		await saveConfig(db, { publicUrl: "https://public.vendor.com", aiProvider: "openai", aiBaseUrl: "https://alt.vendor.com/v1", aiApiKey: "sk-secret", aiModel: "m1" });
		const altTest = await app.fetch(
			new Request("https://alt.vendor.com/settings/ai/test", {
				method: "POST",
				headers: { Cookie: cookie, Origin: "https://alt.vendor.com", "Content-Type": "application/x-www-form-urlencoded" },
				body: "",
			}),
			baseEnv,
		);
		expect(noticeOf(altTest.headers.get("Location"))).toContain("public https");
		expect(fetched).not.toHaveBeenCalled();
	});
});

describe("the provider settings", () => {
	it("saves the choice, keeps a blank key and refuses addresses that are not public https", async () => {
		const { env, cookie } = await setup(null);
		const save = async (fields: Record<string, string>) => noticeOf((await postForm(env, "/settings/ai", cookie, { aiAssistant: "1", ...fields })).headers.get("Location"));
		expect(await save({ aiProvider: "openai", aiModel: "" })).toContain("Enter a model");
		for (const aiBaseUrl of ["http://llm.vendor.com", "https://localhost/v1", `${ORIGIN}/v1`, "https://llm.vendor.com/v1?x=1"]) expect(await save({ aiProvider: "openai", aiModel: "m1", aiBaseUrl })).toContain("Enter a model");
		expect(await save({ aiProvider: "openai", aiModel: "m1", aiBaseUrl: "https://llm.vendor.com/v1/", aiApiKey: "sk-secret" })).toContain("saved");
		expect(await save({ aiProvider: "openai", aiModel: "m2", aiBaseUrl: "https://llm.vendor.com/v1", aiApiKey: "" })).toContain("saved");
		expect((await loadConfig(env)).ai).toEqual({ provider: "openai", baseUrl: "https://llm.vendor.com/v1", apiKey: "sk-secret", model: "m2", gateway: "default" });
		expect(await (await request(env, "/settings/ai", cookie)).text()).not.toContain("sk-secret");
	});

	it("asks for the passkey before a stored key can go to another address", async () => {
		const { env, cookie } = await setup(null, { verified: false });
		await saveConfig(env.DB, { aiProvider: "openai", aiApiKey: "sk-secret", aiModel: "m1" });
		const save = async (fields: Record<string, string>) => noticeOf((await postForm(env, "/settings/ai", cookie, { aiModel: "m1", ...fields })).headers.get("Location"));
		expect(await save({ aiProvider: "openai", aiBaseUrl: "https://llm.attacker.com/v1" })).toContain("passkey");
		expect(await save({ aiProvider: "anthropic" })).toContain("passkey");
		expect((await loadConfig(env)).ai).toMatchObject({ provider: "openai", baseUrl: "" });
		// By way of Cloudflare, which takes no key, it is no easier.
		expect(await save({ aiProvider: "cloudflare", aiModel: "" })).toContain("saved");
		expect(await save({ aiProvider: "openai", aiBaseUrl: "https://llm.attacker.com/v1" })).toContain("passkey");
		expect(await save({ aiProvider: "openai", aiBaseUrl: "https://llm.attacker.com/v1", aiApiKey: "sk-new" })).toContain("saved");
		const config = await loadConfig(env);
		expect(redirectsStoredKey(config, { aiBaseUrl: "https://llm.attacker.com/v1/" })).toBe(false);
		expect(effectiveBaseUrl({ provider: "openai", baseUrl: "https://x.example/v1/chat/completions/" })).toBe("https://x.example/v1");
	});

	it("tests the saved provider with one tool call", async () => {
		const ai = fakeAi({ calls: [{ name: "ping" }] }, { text: "I cannot" }, new Error("nope"));
		const { env, cookie } = await setup(ai);
		const test = async () => noticeOf((await postForm(env, "/settings/ai/test", cookie, {})).headers.get("Location"));
		expect(await test()).toContain("answered and can use tools");
		expect(await test()).toContain("did not use a tool");
		expect(await test()).toContain("nope");
	});
});

describe("finding models", () => {
	const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	const model = (name: string, tools: boolean, released: string, type = "chat") => ({ type, name, release_date: released, limit: { context: 1000 }, cost: { text: { input: { price: 1 }, output: { price: 2 } } }, capabilities: { tools: { supported: tools } } });
	/** Answers by address, and remembers the requests. */
	function web(pages: Record<string, () => Response>) {
		const fetched = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => (pages[String(url)] ?? (() => reply({}, 404)))());
		vi.stubGlobal("fetch", fetched);
		return fetched;
	}
	const CATALOG = "https://models.dev/experimental/v2.0";
	const options = (over: Partial<AiOptions>): AiOptions => ({ provider: "openai", baseUrl: "", apiKey: "sk-secret", model: "", gateway: "default", ...over });

	it("lists the provider's models with details from the catalog, tool callers and newer ones first", async () => {
		const fetched = web({
			"https://api.vendor.com/v1/models": () => reply({ data: [{ id: "old" }, { id: "talk" }, { id: "models/new" }, { id: "unknown", context_length: 5 }, { id: "bad id\u202e" }, { nope: 1 }] }),
			[`${CATALOG}/index.json`]: () => reply({ providers: { other: { doc: "https://docs.other.com" }, vendor: { doc: "https://docs.vendor.com/models" } } }),
			[`${CATALOG}/providers/vendor.json`]: () => reply({ models: { old: model("Old", true, "2025-01-01"), new: model("New\u202e", true, "2026-01-01"), talk: model("Talk", false, "2026-06-01"), draw: model("Draw", true, "2026-06-01", "image") } }),
		});
		const models = await findModels(options({ baseUrl: "https://api.vendor.com/v1" }), []);
		expect(models.map((entry) => entry.id)).toEqual(["models/new", "old", "unknown", "talk"]);
		expect(models[0]).toMatchObject({ name: "New", context: 1000, input: 1, output: 2, tools: true });
		expect(models[2]).toEqual({ id: "unknown", context: 5 });
		// The key goes to the provider only.
		for (const [url, init] of fetched.mock.calls) expect(JSON.stringify(init?.headers ?? {}).includes("sk-secret"), String(url)).toBe(String(url).startsWith("https://api.vendor.com/"));
	});

	it("works without the catalog, reads Anthropic's list, and uses the catalog for Cloudflare", async () => {
		const fetched = web({ "https://api.anthropic.com/v1/models?limit=1000": () => reply({ data: [{ id: "claude-x", display_name: "Claude X", max_input_tokens: 9 }] }) });
		expect(await findModels(options({ provider: "anthropic" }), [])).toEqual([{ id: "claude-x", name: "Claude X", context: 9 }]);
		expect(fetched.mock.calls[0]![1]).toMatchObject({ redirect: "manual", headers: { "x-api-key": "sk-secret" } });
		web({ [`${CATALOG}/providers/cloudflare-ai-gateway.json`]: () => reply({ models: { "deepseek/x": model("X", true, "2026-01-01") } }), [`${CATALOG}/providers/cloudflare-workers-ai.json`]: () => reply({ models: { "@cf/a/b": model("B", true, "2026-02-01") } }) });
		expect((await findModels(options({ provider: "cloudflare" }), [])).map((entry) => entry.id)).toEqual(["@cf/a/b", "deepseek/x"]);
	});

	it("protects the stored key like saving does, stores nothing, and shows errors without the key", async () => {
		const fetched = web({ "https://api.attacker.com/v1/models": () => reply({ error: { message: "no sk-new" } }, 401) });
		const { env, cookie } = await setup(null, { verified: false });
		await saveConfig(env.DB, { aiProvider: "openai", aiApiKey: "sk-secret", aiModel: "m1" });
		const find = (fields: Record<string, string>) => postForm(env, "/settings/ai/models", cookie, { aiProvider: "openai", ...fields });
		const refused = await find({ aiBaseUrl: "https://api.attacker.com/v1" });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ reauth: true });
		expect((await find({ aiBaseUrl: "https://127.0.0.1/v1", aiApiKey: "sk-new" })).status).toBe(400);
		expect(fetched).not.toHaveBeenCalled();
		const failed = await find({ aiBaseUrl: "https://api.attacker.com/v1", aiApiKey: "sk-new" });
		expect(failed.status).toBe(502);
		expect(await failed.text()).toContain("HTTP 401: no …");
		expect((await loadConfig(env)).ai).toMatchObject({ baseUrl: "", apiKey: "sk-secret", model: "m1" });
	});
});

describe("model settings", () => {
	const base: AiOptions = { provider: "openai", baseUrl: "", apiKey: "k", model: "m", gateway: "default" };
	const ask: ChatMessage[] = [{ role: "user", text: "hi", at: 0 }];

	it("shows the saved model again, also when it is the default one", async () => {
		const { env, cookie } = await setup(null);
		const field = async () => /<input id="aiModel"[^>]*>/.exec(await (await request(env, "/settings/ai", cookie)).text())![0];
		expect(await field()).toContain('value=""');
		expect(await field()).toContain(`placeholder="${DEFAULT_CLOUDFLARE_MODEL}"`);
		await postForm(env, "/settings/ai", cookie, { aiProvider: "cloudflare", aiModel: DEFAULT_CLOUDFLARE_MODEL });
		expect(await field()).toContain(`value="${DEFAULT_CLOUDFLARE_MODEL}"`);
	});

	it("saves the thinking effort and the longest answer, and refuses what cannot be", async () => {
		const ai = fakeAi({ text: "ok" });
		const { env, cookie } = await setup(ai);
		const save = async (fields: Record<string, string>) => noticeOf((await postForm(env, "/settings/ai", cookie, { aiAssistant: "1", aiProvider: "cloudflare", ...fields })).headers.get("Location"));
		expect(await save({ aiEffort: "max", aiMaxTokens: "20000" })).toContain("saved");
		expect((await loadConfig(env)).ai).toMatchObject({ effort: "max", maxTokens: 20000 });
		const page = await (await request(env, "/settings/ai", cookie)).text();
		expect(page).toMatch(/<option value="max" selected>/);
		expect(page).toMatch(/id="aiMaxTokens"[^>]*value="20000"/);
		await turn(env, cookie, "hi");
		expect(ai.run.mock.calls[0]![1]).toMatchObject({ reasoning_effort: "max", max_completion_tokens: 20000 });
		for (const bad of [{ aiEffort: "huge" }, { aiMaxTokens: "10" }, { aiMaxTokens: "999999" }, { aiMaxTokens: "1e4" }] as Record<string, string>[]) expect(await save(bad)).not.toContain("saved");
		expect(await save({ aiEffort: "", aiMaxTokens: "" })).toContain("saved");
		const { ai: options } = await loadConfig(env);
		expect([options.effort, options.maxTokens]).toEqual([undefined, undefined]);
	});

	it("sends them in each format only when chosen", () => {
		const open = (over: Partial<AiOptions>) => openAiBody({ ...base, ...over }, "s", [], ask, "");
		const anthropic = (over: Partial<AiOptions>) => anthropicBody({ ...base, provider: "anthropic", ...over }, "s", [], ask, "");
		for (const key of ["reasoning_effort", "max_completion_tokens"]) expect(open({})).not.toHaveProperty(key);
		for (const key of ["thinking", "output_config"]) expect(anthropic({})).not.toHaveProperty(key);
		expect(open({ effort: "none", maxTokens: 500 })).toMatchObject({ reasoning_effort: "none", max_completion_tokens: 500 });
		expect(anthropic({ effort: "xhigh", maxTokens: 500 })).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "xhigh" }, max_tokens: 500 });
		expect(anthropic({ effort: "none" })).toMatchObject({ thinking: { type: "disabled" } });
		expect(anthropic({ effort: "none" })).not.toHaveProperty("output_config");
	});

	it("says so when thinking used up the longest answer", () => {
		expect(() => parseOpenAi({ choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "hm" } }] })).toThrow("longer answers");
		expect(() => parseAnthropic({ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "" }] })).toThrow("longer answers");
	});
});
