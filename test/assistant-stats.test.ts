import { beforeEach, describe, expect, it, vi } from "vitest";
import { AI_TOOLS, describeProposal, isFinal, lookupLabel, needsPasskey, proposalFields, proposalNote, propose, runLookup, runProposal, selectChanges, type ChangeTool, type Proposal } from "../src/ai/tools";
import { loadConfig } from "../src/config";
import { app } from "../src/index";
import { translator } from "../src/i18n";
import { storeMailboxMessage, type MailboxFolder } from "../src/mailbox";
import { ALIAS_TOOLS } from "../src/mcp";
import { loadSettings, saveSettingKeys } from "../src/settings";
import { isoDate } from "../src/stats";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** What the assistant has for statistics, the activity list, contacts and mail that was held back. */
let env: Env;
let db: D1Database;
let sent: { to: { email: string }; subject: string }[];
let sendFails: string | null;
const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);
const day = (ago: number) => isoDate(Math.floor(now / DAY) * DAY - ago * DAY);
/** Noon UTC some days ago. */
const noon = (ago: number) => (Math.floor(now / DAY) - ago) * DAY + DAY / 2;

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
const addAlias = (address: string, mode = "all", deletedAt: number | null = null) =>
	run("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at, deleted_at) VALUES (?1, (SELECT COUNT(*) + 1 FROM aliases), ?1, ?2, ?3, 1, 1, ?4)", address, mode, mode === "none" ? 0 : 1, deletedAt);
let rows = 0;
const addForward = (alias: string, status: string, at: number, subject = "Hello") =>
	run("INSERT INTO forwards (id, inbound_id, alias_address, subject, status, trackers_removed, created_at, updated_at) VALUES (?1, ?1, ?2, ?3, ?4, 2, ?5, ?5)", `f${(rows += 1)}`, alias, subject, status, at);
const addContact = (id: string, alias: string, email: string, columns: Record<string, unknown> = {}) => {
	const row: Record<string, unknown> = { id, alias_address: alias, email, reverse_local: `secret-${id}`, created_at: 1000, ...columns };
	return run(`INSERT INTO contacts (${Object.keys(row).join(", ")}, num_id) VALUES (${Object.keys(row).map(() => "?").join(", ")}, (SELECT COUNT(*) + 1 FROM contacts))`, ...Object.values(row));
};
const look = async (name: string, args: Record<string, unknown> = {}, zone?: unknown) => {
	const outcome = await runLookup(db, await loadSettings(db), name, args, zone);
	return outcome.error ? { error: outcome.content } : (JSON.parse(outcome.content) as Record<string, any>);
};
const plan = async (tool: ChangeTool, args: Record<string, unknown>, workersPlan?: "free" | "paid") => propose(db, await loadSettings(db), tool, args, [], workersPlan);
const proposal = async (...args: Parameters<typeof plan>): Promise<Proposal> => {
	const outcome = await plan(...args);
	if ("error" in outcome) throw new Error(outcome.error);
	return outcome.proposal;
};
const approve = async (approved: Proposal) => runProposal({ env, config: await loadConfig(env), settings: await loadSettings(db) }, approved);

beforeEach(async () => {
	db = testDb();
	sent = [];
	sendFails = null;
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: {
			send: async (message: (typeof sent)[number]) => {
				if (sendFails) throw new Error(sendFails);
				sent.push(message);
				return { messageId: `<s${sent.length}@test>` };
			},
		},
	} as unknown as Env;
	await saveSettingKeys(db, { aiAssistant: true, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await run("INSERT INTO config (key, value) VALUES ('siteOrigin', 'https://alias.test')");
	await addAlias("shop@a.test");
	await addAlias("news@a.test");
});

describe("statistics for the assistant", () => {
	beforeEach(async () => {
		await addForward("shop@a.test", "sent", noon(3));
		await addForward("shop@a.test", "skipped", noon(3));
		await addForward("news@a.test", "sent", noon(3));
		await addForward("news@a.test", "sent", noon(120));
		await run("INSERT INTO events (id, kind, alias_address, status, created_at) VALUES ('e1', 'reply', 'shop@a.test', 'sent', ?)", noon(1));
	});

	it("are for the last 30 days, some days or a period, with only the days that had mail", async () => {
		expect(await look("get_statistics")).toEqual({
			from: day(29),
			to: day(0),
			time_zone: "UTC",
			totals: { forwarded: 2, skipped: 1, failed: 0, replied: 1, sent: 0, trackers_removed: 6 },
			days_with_mail: [{ day: day(3), forwarded: 2, skipped: 1, trackers_removed: 6 }, { day: day(1), replied: 1 }],
			busiest_aliases: [{ alias: "shop@a.test", forwarded: 1, skipped: 1, failed: 0 }, { alias: "news@a.test", forwarded: 1, skipped: 0, failed: 0 }],
		});
		expect(await look("get_statistics", { days: 2 })).toMatchObject({ from: day(1), to: day(0), totals: { forwarded: 0, replied: 1 } });
		expect(await look("get_statistics", { from: day(121), to: day(119) })).toMatchObject({ from: day(121), to: day(119), days_with_mail: [{ day: day(120), forwarded: 1, trackers_removed: 2 }] });
		const long = await look("get_statistics", { days: 200 });
		expect(long.days_with_mail).toBeUndefined();
		expect(long.weeks_with_mail).toHaveLength(2);
		expect(long.weeks_with_mail[1]).toEqual({ from: day(6), to: day(0), forwarded: 2, skipped: 1, replied: 1, trackers_removed: 6 });
	});

	it("can be about one alias", async () => {
		const one = await look("get_statistics", { alias: "Shop@a.test" });
		expect(one).toMatchObject({ alias: "shop@a.test", totals: { forwarded: 1, skipped: 1, replied: 1 } });
		expect(one).not.toHaveProperty("busiest_aliases");
		for (const alias of ["nobody@a.test", "", 7]) expect(await look("get_statistics", { alias })).toEqual({ error: "There is no such alias." });
	});

	it("count the days where the owner lives, and in UTC when that is not known", async () => {
		await addForward("shop@a.test", "failed", Math.floor(noon(10) / DAY) * DAY + 17 * 3600);
		const failed = async (zone?: unknown) => (await look("get_statistics", {}, zone)).days_with_mail.find((entry: { failed?: number }) => entry.failed).day;
		expect([await failed("Asia/Taipei"), await failed(), await failed("Mars/Base")]).toEqual([day(9), day(10), day(10)]);
	});

	it("say what is wrong with a period instead of guessing", async () => {
		for (const args of [{ from: "yesterday" }, { to: "2026-02-30" }, { from: 5 }, { from: null }]) expect((await look("get_statistics", args)).error).toContain("days written like");
		expect((await look("get_statistics", { from: day(1), to: day(2) })).error).toBe("from must not be after to.");
		for (const args of [{ from: day(800), to: day(500) }, { to: day(500) }, { from: day(-2) }]) expect((await look("get_statistics", args)).error).toBe(`There are numbers only for the days from ${day(365)} to ${day(0)}.`);
		expect(await look("get_statistics", { from: day(800), to: day(300) })).toMatchObject({ from: day(365), to: day(300) });
		for (const days of [0, -1, 367, 1.5, "7"]) expect((await look("get_statistics", { days })).error).toContain("from 1 to 366");
	});

	it("fit into one answer for every day there can be", async () => {
		for (let ago = 0; ago < 92; ago += 1) for (const status of ["sent", "skipped", "failed"]) await addForward("shop@a.test", status, noon(ago));
		expect((await look("get_statistics", { days: 92 })).days_with_mail.length).toBeGreaterThanOrEqual(91);
		expect((await look("get_statistics", { days: 366 })).weeks_with_mail.length).toBeGreaterThan(10);
	});

	it("reach it in a conversation, with the time zone of the browser", async () => {
		const asked: { messages: { role: string; content: string }[] }[] = [];
		const replies = [{ tool_calls: [{ id: "c1", type: "function", function: { name: "get_statistics", arguments: JSON.stringify({ from: day(3), to: day(1), alias: "shop@a.test" }) } }] }, { content: "ok" }];
		env = { ...env, AI: { run: vi.fn(async (_model: string, body: (typeof asked)[number]) => (asked.push(structuredClone(body)), { choices: [{ message: replies.shift() }] })) } } as unknown as Env;
		const response = await app.fetch(
			new Request("https://alias.test/assistant/turn", { method: "POST", headers: { Cookie: await signIn(db), Origin: "https://alias.test", "Content-Type": "application/json" }, body: JSON.stringify({ message: "how much?", zone: "Asia/Taipei" }) }),
			env,
		);
		const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as { type: string; text?: string });
		expect(events.find((event) => event.type === "step")!.text).toContain(`Statistics · shop@a.test · ${day(3)} – ${day(1)}`);
		expect(JSON.parse(asked[1]!.messages.at(-1)!.content)).toMatchObject({ time_zone: "Asia/Taipei", totals: { forwarded: 1, skipped: 1 } });
	});
});

describe("the activity list for the assistant", () => {
	it("can be narrowed as on its page, and says how much there is", async () => {
		for (let n = 0; n < 5; n += 1) await addForward("shop@a.test", "skipped", noon(5) + n, `S${n}`);
		await addForward("news@a.test", "failed", noon(5));
		await addForward("shop@a.test", "skipped", noon(8));
		const narrowed = await look("list_activity", { kind: "forward", status: "skipped", alias: "SHOP@a.test", from: day(5), to: day(5), limit: 2, page: 2 });
		expect(narrowed).toMatchObject({ total: 5, page: 2, pages: 3 });
		expect(narrowed.activity.map((item: { detail: string }) => item.detail)).toEqual(["S2 · 2 tracker(s)", "S1 · 2 tracker(s)"]);
		expect((await look("list_activity")).total).toBe(7);
		for (const [args, message] of [[{ kind: "smtp_send" }, "kind must be one of"], [{ status: "ok" }, "status must be one of"], [{ from: "today" }, "days written like"], [{ alias: "" }, "alias must be"]] as const) expect((await look("list_activity", args)).error).toContain(message);
	});
});

describe("contacts for the assistant", () => {
	beforeEach(async () => {
		await addAlias("gone@a.test", "all", 5);
		await addContact("c1", "shop@a.test", "bob@store.test", { name: "Bob\u202e\u{e0041} Store", forward_count: 3, last_forward_at: 5000 });
		await addContact("c2", "news@a.test", "bob@store.test", { blocked: 1 });
		await addContact("c3", "news@a.test", "eve@else.test");
		await addContact("c4", "gone@a.test", "bob@store.test");
	});
	const blocked = async () => (await db.prepare("SELECT id FROM contacts WHERE blocked = 1 ORDER BY id").all<{ id: string }>()).results.map(({ id }) => id);

	it("are listed without what nobody sees in a name, and without their reverse aliases", async () => {
		const found = await look("list_contacts", { search: "bob" });
		expect(found).toMatchObject({ total: 2, page: 1, pages: 1 });
		expect(found.contacts).toEqual([
			{ id: "c1", alias: "shop@a.test", email: "bob@store.test", name: "Bob Store", forwarded: 3, replied: 0, sent: 0, last_mail: new Date(5_000_000).toISOString() },
			{ id: "c2", alias: "news@a.test", email: "bob@store.test", blocked: true, forwarded: 0, replied: 0, sent: 0, last_mail: new Date(1_000_000).toISOString() },
		]);
		expect((await look("list_contacts", { blocked: true })).contacts.map((contact: { id: string }) => contact.id)).toEqual(["c2"]);
		expect((await look("list_contacts", { blocked: "yes" })).error).toContain("true or false");
	});

	it("are blocked and unblocked only as ticked, each for its own alias", async () => {
		const both = await proposal("block_contacts", { ids: ["c1", "c3", "c1"] });
		expect(proposalFields(translator("en"), both)).toEqual([{ key: "c1", label: "Alias · shop@a.test", to: "bob@store.test" }, { key: "c3", label: "Alias · news@a.test", to: "eve@else.test" }]);
		expect([needsPasskey(both), isFinal(both), await blocked()]).toEqual([false, false, ["c2"]]);
		// Not the help of the contacts page, which begins with everyone there is.
		expect(proposalNote(translator("en"), both)).toMatch(/^Blocking a contact stops that sender's mail to that one alias\./);
		const one = selectChanges(both, ["c1"])!;
		expect(await approve(one)).toMatchObject({ ok: true, content: '{"blocked":[{"alias":"shop@a.test","email":"bob@store.test"}]}' });
		expect(await blocked()).toEqual(["c1", "c2"]);
		expect(describeProposal(one)).toEqual([{ alias: "shop@a.test", detail: "Block contacts: bob@store.test" }]);
		expect(await approve(await proposal("unblock_contacts", { ids: ["c1", "c2"] }))).toMatchObject({ ok: true });
		expect(await blocked()).toEqual([]);
		expect(selectChanges(both, ["c4"])).toBeNull();
	});

	it("are refused when they are not there or already so, and skipped when they went in the meantime", async () => {
		for (const ids of [undefined, [], ["c1", 2], "c1", Array(51).fill("c1")]) expect(await plan("block_contacts", { ids }), String(ids)).toEqual({ error: expect.stringContaining("1 to 50") });
		expect(await plan("block_contacts", { ids: ["c1", "nope", "c4"] })).toEqual({ error: "There is no such contact: nope, c4" });
		expect(await plan("block_contacts", { ids: ["c1", "c2"] })).toEqual({ error: "Already blocked: c2" });
		expect(await plan("unblock_contacts", { ids: ["c1"] })).toEqual({ error: "Not blocked: c1" });
		const waiting = await proposal("block_contacts", { ids: ["c1", "c3"] });
		await run("DELETE FROM contacts WHERE id = 'c1'");
		expect(await approve(waiting)).toMatchObject({ ok: true, content: expect.stringContaining('"not_done":["c1"]'), did: { contacts: [{ id: "c3" }] }, message: { key: "ai.err.partly" } });
		await run("DELETE FROM contacts WHERE id = 'c3'");
		expect(await approve(waiting)).toMatchObject({ ok: false, message: { key: "ai.err.stale" } });
	});
});

describe("forwarding held-back mail for the assistant", () => {
	const store = async (subject: string, folder: MailboxFolder = "Skipped", from = "bob@store.test") => {
		const raw = new TextEncoder().encode(`From: ${from}\r\nTo: shop@a.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@x>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nText`);
		return (await storeMailboxMessage(env, await loadConfig(env), await loadSettings(db), { folder, aliasAddress: "shop@a.test", fromAddress: from, toAddress: "shop@a.test", raw }))!.id;
	};
	const flagsOf = async (id: string) => (await db.prepare("SELECT flags FROM mailbox_messages WHERE id = ?").bind(id).first<{ flags: string }>())!.flags;

	it("sends what the owner approved to the owner, also when the alias is off", async () => {
		await run("UPDATE aliases SET forward_mode = 'none', forward_enabled = 0 WHERE address = 'shop@a.test'");
		const [one, two] = [await store("One"), await store("Two", "Failed")];
		const both = await proposal("resend_mail", { ids: [one, two] }, "paid");
		expect(proposalFields(translator("en"), both)).toMatchObject([{ key: one, mail: one, label: "Skipped · From: bob@store.test", to: "One" }, { key: two, label: "Failed · From: bob@store.test", to: "Two" }]);
		expect([needsPasskey(both), isFinal(both), sent]).toEqual([false, false, []]);
		const picked = selectChanges(both, [one])!;
		expect(await approve(picked)).toMatchObject({ ok: true, content: JSON.stringify({ forwarded: [one] }) });
		expect(sent.map((message) => [JSON.stringify(message.to), message.subject])).toEqual([[expect.stringContaining("me@home.test"), expect.stringContaining("One")]]);
		expect([await flagsOf(one), await flagsOf(two)]).toEqual([expect.stringContaining("$Forwarded"), "[]"]);
		expect(describeProposal(picked)).toEqual([{ alias: "shop@a.test", detail: "Forward messages to you. From: bob@store.test; One" }]);
	});

	it("says why when it did not work, and which when only some did", async () => {
		const [one, two] = [await store("One"), await store("Two")];
		const both = await proposal("resend_mail", { ids: [one, two] }, "paid");
		await run("DELETE FROM mailbox_messages WHERE id = ?", one);
		expect(await approve(both)).toMatchObject({ ok: true, content: expect.stringContaining(`"not_done":[{"id":"${one}"`), did: { messages: [{ id: two }] }, message: { key: "ai.err.partly", params: { done: "1", count: "2" } } });
		sendFails = "mailbox full";
		expect(await approve(selectChanges(both, [two])!)).toMatchObject({ ok: false, content: expect.stringContaining("mailbox full"), message: { key: "notice.mbResendFailed", params: { reason: expect.stringContaining("mailbox full") } } });
	});

	it("takes only mail that came in and was kept, and no more than one request has room for", async () => {
		const [own, bare, fine] = [await store("Mine", "Sent", "shop@a.test"), await store("Bare"), await store("Fine")];
		await run("UPDATE mailbox_messages SET storage_kind = 'headers_only' WHERE id = ?", bare);
		expect(await plan("resend_mail", { ids: [own, bare, fine] }, "paid")).toEqual({ error: expect.stringContaining(`not ${own}, ${bare}`) });
		const ids = [fine, await store("B")];
		expect(await plan("resend_mail", { ids })).toEqual({ error: expect.stringContaining("1 to 1 ") });
		expect(await plan("resend_mail", { ids: [fine] })).toHaveProperty("proposal");
		expect(await plan("resend_mail", { ids }, "paid")).toHaveProperty("proposal");
		expect(await plan("resend_mail", { ids: Array(26).fill(fine) }, "paid")).toEqual({ error: expect.stringContaining("1 to 25 ") });
	});
});

describe("the tools", () => {
	it("are named once, and each is a lookup with a label or a change with a title", () => {
		const names = AI_TOOLS.map((tool) => tool.name);
		expect(new Set(names).size).toBe(names.length);
		const t = translator("en");
		for (const name of ["get_statistics", "list_contacts", "list_activity"]) expect(lookupLabel(t, name, {}), name).toMatch(/^\w+$/);
		expect(lookupLabel(t, "list_activity", { search: "order", from: "2026-12-01" })).toBe("Activity “order” · 2026-12-01 –");
	});

	it("over MCP are the same as before: no statistics, contacts, activity or mail", () => expect(ALIAS_TOOLS.map((tool) => tool.name)).toEqual(["list_domains", "list_aliases", "create_alias", "set_alias_mode", "set_alias_note"]));
});
