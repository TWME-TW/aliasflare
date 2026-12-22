import { afterEach, describe, expect, it, vi } from "vitest";
import { decide, expiredChatStatements } from "../src/ai/agent";
import { anthropicBody, DEFAULT_CLOUDFLARE_MODEL, effectiveBaseUrl, errorDetail, openAiBody, parseAnthropic, parseOpenAi, type AiOptions, type ChatMessage } from "../src/ai/provider";
import { SETTING_SPECS, settingChanges, settingsProblem, type SettingKey } from "../src/ai/settings-spec";
import { loadConfig, redirectsStoredKey, saveConfig } from "../src/config";
import { now } from "../src/db";
import { translator } from "../src/i18n";
import { app } from "../src/index";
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

type Event = { type: string; text?: string; id: string; message?: string; status?: string; passkey?: boolean; waiting?: boolean; fields: { key?: string; label: string; from?: string; to: string; sensitive?: true }[] };
async function turn(env: Env, cookie: string, message?: string): Promise<Event[]> {
	const response = await postJson(env, "/assistant/turn", cookie, message === undefined ? {} : { message });
	expect(response.status).toBe(200);
	return (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as Event);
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
		expect(chat).toMatchObject({ busy: false, items: [{ type: "user", text: "Which domains?" }, { type: "text", text: "You have a.test." }] });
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

	it("keeps one conversation when two first messages arrive together", async () => {
		const { env, cookie } = await setup(fakeAi({ text: "a" }, { text: "b" }));
		await Promise.all([turn(env, cookie, "one"), turn(env, cookie, "two")]);
		expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_chats").first<{ n: number }>())!.n).toBe(1);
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

	it("deletes the conversation on request and after a while", async () => {
		const ai = fakeAi(proposeSettings({ webhooksPerMinute: 60 }), { text: "hi" });
		const { env, cookie } = await setup(ai);
		const card = (await turn(env, cookie, "go"))[1]!;
		expect((await postJson(env, "/assistant/new", cookie, {})).status).toBe(200);
		expect((await answer(env, cookie, card.id, { approve: true })).status).toBe(409);
		await turn(env, cookie, "hi");
		await env.DB.batch(expiredChatStatements(env.DB, now()));
		expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_messages").first<{ n: number }>())!.n).toBe(2);
		await env.DB.batch(expiredChatStatements(env.DB, now() + 31 * 86400));
		for (const table of ["ai_chats", "ai_messages", "ai_actions"]) expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n).toBe(0);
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
		] as const) {
			const bad = { ...env, [name]: value } as Env;
			expect((await request(bad, "/", cookie)).status, name).toBe(200);
			const page = await request(bad, "/settings/ai", cookie);
			expect(page.status, name).toBe(200);
			expect(await page.text()).toMatch(new RegExp(`role="alert">${name} `));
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
