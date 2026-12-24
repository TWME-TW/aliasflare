import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/apikeys";
import { APP_SCRIPT } from "../src/client";
import worker, { app } from "../src/index";
import { LOCAL_MAILBOX_ADDRESS } from "../src/mailbox";
import { forwardToStatements } from "../src/recipients";
import { createRule, type RuleInput } from "../src/rules";
import { loadSettings, saveSettings, type Settings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";
type Sent = { to: { email: string }; subject: string; replyTo: string };
let db: D1Database;
let env: Env;
let cookie: string;
let sent: Sent[];
let sendFails: string | null;

beforeEach(async () => {
	db = testDb();
	sent = [];
	sendFails = null;
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: {
			send: async (message: Sent) => {
				if (sendFails) throw new Error(sendFails);
				sent.push(message);
				return { messageId: `<s${sent.length}@test>` };
			},
		},
	} as unknown as Env;
	await change({ addyApi: true, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', ?)").bind(ORIGIN).run();
	cookie = await signIn(db);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const change = async (values: Partial<Settings>) => saveSettings(db, { ...(await loadSettings(db)), ...values });
const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run();
const addAlias = (address: string, mode = "all", destination: string | null = null) =>
	run(
		"INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, destination, created_at, updated_at) VALUES (?1, (SELECT COUNT(*) + 1 FROM aliases), ?1, ?2, ?3, ?4, 1, 1)",
		address,
		mode,
		mode === "none" ? 0 : 1,
		destination,
	);
const rule = (input: Partial<RuleInput>) =>
	createRule(db, { name: "Rule", operator: "AND", conditions: [{ type: "subject", match: "contains", values: ["hello"] }], actions: [{ type: "block", value: "" }], forwards: true, replies: false, sends: false, active: true, ...input });

async function deliver(to: string, { from = "bob@store.test", subject = "Hello", headers = [] as string[] } = {}) {
	const raw = [`From: Bob <${from}>`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@x>`, ...headers, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "", "Text"].join("\r\n");
	const message = { to, from, headers: new Headers({ From: from, To: to, Subject: subject }), raw: new Response(raw).body, rawSize: raw.length, setReject: () => undefined, forward: async () => undefined };
	// A failed delivery is thrown, so that Email Routing tries again.
	await worker.email!(message as never, env).catch(() => undefined);
}

type Stored = { id: string; folder: string; subject: string; flags: string };
const stored = async () => (await db.prepare("SELECT id, folder, subject, flags FROM mailbox_messages ORDER BY created_at, uid").all<Stored>()).results;
const only = async () => {
	const messages = await stored();
	expect(messages).toHaveLength(1);
	return messages[0]!;
};
const get = async (path: string) => (await app.fetch(new Request(ORIGIN + path, { headers: { cookie } }), env)).text();
const post = async (path: string, fields: [string, string][] = [], headers: Record<string, string> = {}) =>
	app.fetch(new Request(ORIGIN + path, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) }), env);
const resend = async (id: string) => noticeOf((await post(`/mailbox/${id}/resend`)).headers.get("location"));

describe("mail that was held back, forwarded after all", () => {
	const PROMOTION = ["List-Unsubscribe: <https://store.test/u>"];
	const reasons: [string, () => Promise<unknown>, string[]?][] = [
		["the alias is off", () => addAlias("shop@a.test", "none")],
		["the alias blocks promotions", () => addAlias("shop@a.test", "no_promotions"), PROMOTION],
		["the sender's domain is on the blocklist", () => run("INSERT INTO blocklist (id, kind, value, created_at) VALUES ('b1', 'domain', 'store.test', 1)")],
		["the contact is blocked", async () => {
			await addAlias("shop@a.test");
			await run("INSERT INTO contacts (id, num_id, alias_address, email, reverse_local, blocked, created_at) VALUES ('c1', 1, 'shop@a.test', 'bob@store.test', 'reply+c1', 1, 1)");
		}],
		["a rule blocks it", () => rule({})],
		["a rule quarantines it", () => rule({ actions: [{ type: "quarantine", value: "" }] })],
	];

	it.each(reasons)("goes out once and stays blocked for the next: %s", async (_, block, headers = []) => {
		await block();
		await deliver("shop@a.test", { headers });
		expect(sent).toEqual([]);
		const { id, folder } = await only();
		expect(folder).toBe("Skipped");
		expect(await resend(id)).toBe("Message resent.");
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ to: { email: "me@home.test" }, subject: "Hello", replyTo: expect.stringMatching(/@r\.a\.test$/) });
		// Marked, and not a second one of it.
		expect(await only()).toMatchObject({ id, folder: "Skipped", flags: JSON.stringify(["$Forwarded"]) });
		expect(await db.prepare("SELECT resent_at FROM forwards WHERE status = 'skipped'").first("resent_at")).toBeGreaterThan(0);
		await deliver("shop@a.test", { headers });
		expect(sent).toHaveLength(1);
		expect(await stored()).toHaveLength(2);
	});

	it("still follows the rules after the one that blocked it", async () => {
		await rule({ name: "Stop" });
		await rule({ name: "Rename", actions: [{ type: "subject", value: "Renamed" }] });
		await deliver("shop@a.test");
		const { id } = await only();
		expect(await resend(id)).toBe("Message resent.");
		expect(sent[0]!.subject).toBe("Renamed");
		// What has to be encrypted never goes out in the clear, this way either.
		await rule({ name: "Encrypt", actions: [{ type: "encryption", value: "true" }] });
		expect(await resend(id)).toBe("Could not resend this message: this forwarding address has PGP encryption on, but its key is missing");
		expect(sent).toHaveLength(1);
		const counted = await db.prepare("SELECT name, applied FROM rules ORDER BY position").all();
		expect(counted.results).toEqual([{ name: "Stop", applied: 1 }, { name: "Rename", applied: 2 }, { name: "Encrypt", applied: 1 }]);
	});

	it("says why when it cannot be forwarded, and is not stored again for it", async () => {
		await addAlias("shop@a.test", "none");
		await deliver("shop@a.test");
		const { id } = await only();
		await run("UPDATE aliases SET deleted_at = 5");
		expect(await resend(id)).toBe("Could not resend this message: the alias was deleted");
		await run("UPDATE aliases SET deleted_at = NULL");
		await change({ defaultDestination: "" });
		expect(await resend(id)).toBe("Could not resend this message: no forwarding address");
		await change({ defaultDestination: "me@home.test" });
		sendFails = "mailbox full";
		expect(await resend(id)).toBe("Could not resend this message: mailbox full");
		// Forgotten since, and mail makes no new aliases any more: the owner has to make it first.
		await run("DELETE FROM aliases");
		await change({ createAliasesFromMail: false, storeSkippedUnknownAlias: true });
		expect(await resend(id)).toBe("Could not resend this message: no such alias");
		expect(await resend("mb_none")).toBe("Could not resend this message: Message not found or has no target alias.");
		expect(sent).toEqual([]);
		expect(await only()).toMatchObject({ id, flags: "[]" });
	});

	it("is on the apps' list of failed deliveries once, however often it is tried", async () => {
		const { key } = await createApiKey(db, "app", "apps");
		const failed = async () => ((await (await app.fetch(new Request(`${ORIGIN}/api/v1/failed-deliveries`, { headers: { Authorization: `Bearer ${key}` } }), env)).json()) as { data: { resent: boolean }[] }).data;
		await addAlias("shop@a.test");
		sendFails = "mailbox full";
		await deliver("shop@a.test");
		const { id, folder } = await only();
		expect(folder).toBe("Failed");
		await resend(id);
		await resend(id);
		expect(await failed()).toMatchObject([{ resent: false, is_stored: true }]);
		expect(await stored()).toHaveLength(1);
		sendFails = null;
		expect(await resend(id)).toBe("Message resent.");
		expect(await failed()).toMatchObject([{ resent: true }]);
	});
});

describe("mail in the inbox, forwarded from there", () => {
	it("goes out although a rule stores it, and is not stored twice", async () => {
		await rule({ actions: [{ type: "store", value: "" }] });
		await deliver("shop@a.test");
		const { id, folder } = await only();
		expect(folder).toBe("INBOX");
		await change({ storeForwardedCopy: true });
		expect(await resend(id)).toBe("Message resent.");
		expect(sent).toHaveLength(1);
		expect(await stored()).toHaveLength(1);
	});

	it("has nowhere to go when the alias only stores its mail", async () => {
		await addAlias("shop@a.test", "all", LOCAL_MAILBOX_ADDRESS);
		await deliver("shop@a.test");
		expect(await resend((await only()).id)).toBe("Could not resend this message: this mail is only kept in the built-in mailbox, where it already is");
		expect(await stored()).toHaveLength(1);
		// Skipped mail for such an alias comes to the inbox.
		await run("UPDATE aliases SET forward_mode = 'none', forward_enabled = 0");
		await deliver("shop@a.test", { subject: "Second" });
		const second = (await stored()).find((message) => message.subject === "Second")!;
		expect(second.folder).toBe("Skipped");
		expect(await resend(second.id)).toBe("Message resent.");
		expect((await stored()).map(({ folder, subject }) => `${folder}: ${subject}`).sort()).toEqual(["INBOX: Hello", "INBOX: Second", "Skipped: Second"]);
		expect(sent).toEqual([]);
	});

	it("is not called sent because it is kept there too, when the other address did not get it", async () => {
		await addAlias("shop@a.test");
		await db.batch(forwardToStatements(db, ["shop@a.test"], "me@home.test", ["me@home.test", LOCAL_MAILBOX_ADDRESS], 1));
		await deliver("shop@a.test");
		expect(sent).toHaveLength(1);
		const { id, folder } = await only();
		expect(folder).toBe("INBOX");
		sendFails = "mailbox full";
		expect(await resend(id)).toBe("Could not resend this message: mailbox full");
		expect(await only()).toMatchObject({ id, flags: "[]" });
		sendFails = null;
		expect(await resend(id)).toBe("Message resent.");
		expect(sent).toHaveLength(2);
		expect(await only()).toMatchObject({ id, flags: JSON.stringify(["$Forwarded"]) });
	});
});

/** The messages of a page that can be picked, by subject, and those marked as sent on. */
const listed = (page: string) => {
	const rows = page.split("<tr>").filter((row) => row.includes("mb-subj-link"));
	const subject = (row: string) => row.match(/mb-subj-link"[^>]*>(?:<b>)?([^<]*)/)![1];
	return { all: rows.map(subject), offered: rows.filter((row) => row.includes("data-pick")).map(subject), done: rows.filter((row) => /data-done(?! hidden)/.test(row)).map(subject) };
};
/** A message put straight into the mailbox. */
const put = (id: string, values: Record<string, unknown> = {}) => {
	const row = { id, folder: "Skipped", uid: Number(id.replace(/\D/g, "")), alias_address: "shop@a.test", from_address: "bob@store.test", to_address: "shop@a.test", subject: id, storage_kind: "d1", flags: "[]", created_at: Number(id.replace(/\D/g, "")), updated_at: 1, ...values };
	return run(`INSERT INTO mailbox_messages (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
};

describe("picking mail to forward after all", () => {
	const batch = (ids: string[], back = "/mailbox?folder=Skipped") => post("/mailbox/resend", [["back", back], ...ids.map((id): [string, string] => ["ids", id])]);
	const three = async () => {
		await addAlias("shop@a.test", "none");
		for (const subject of ["One", "Two", "Three"]) await deliver("shop@a.test", { subject });
		return (await stored()).map(({ id }) => id);
	};

	it("forwards what was picked, and says how many went out", async () => {
		const ids = await three();
		const response = await batch(ids.slice(0, 2));
		expect(response.headers.get("location")).toMatch(/^\/mailbox\?folder=Skipped&notice=/);
		expect(noticeOf(response.headers.get("location"))).toBe("Messages resent: 2 of 2.");
		expect(sent.map((message) => message.subject)).toEqual(["One", "Two"]);
		expect(listed(await get("/mailbox?folder=Skipped"))).toEqual({ all: ["Three", "Two", "One"], offered: ["Three"], done: ["Two", "One"] });
		expect(noticeOf((await batch([])).headers.get("location"))).toBe("Nothing is selected.");
		expect((await batch([], "https://evil.test/")).headers.get("location")).toMatch(/^\/\?notice=/);
	});

	it("takes a few at a time on the Workers Free plan", async () => {
		await run("INSERT INTO config (key, value) VALUES ('workersPlan', 'free')");
		const ids = await three();
		expect(noticeOf((await batch(ids)).headers.get("location"))).toBe("Messages resent: 2 of 3.");
		expect(sent).toHaveLength(2);
	});

	it("gives the reason when none went out", async () => {
		const ids = await three();
		await run("UPDATE aliases SET deleted_at = 5");
		expect(noticeOf((await batch(ids)).headers.get("location"))).toBe("Could not resend this message: the alias was deleted");
		await run("UPDATE aliases SET deleted_at = NULL");
		sendFails = `no ${"x".repeat(5000)}`;
		const answer = (await batch(ids)).headers.get("location")!;
		expect(noticeOf(answer)).toContain("Could not resend this message: no xxx");
		expect(answer.length).toBeLessThan(400);
	});

	it("answers the page's script, which asks for them one by one", async () => {
		const [id] = await three();
		const ask = async () => {
			const response = await post(`/mailbox/${id}/resend`, [], { "X-Autosave": "1" });
			return [response.status, await response.json()];
		};
		expect(await ask()).toEqual([200, { ok: true, message: "Message resent." }]);
		await run("UPDATE aliases SET deleted_at = 5");
		expect(await ask()).toEqual([400, { ok: false, message: "Could not resend this message: the alias was deleted" }]);
	});

	it("offers only what can be forwarded, where mail waits for that", async () => {
		await put("m1");
		await put("m2", { storage_kind: "headers_only" });
		await put("m3", { alias_address: null });
		await put("m4", { flags: '["\\\\Seen","$Forwarded"]' });
		// A reply of the owner's that could not be sent, and one a mail app sent.
		await put("m5", { folder: "Failed", from_address: "shop@a.test", to_address: "bob@store.test", reason: "failed" });
		await put("m6", { folder: "Failed", reason: "smtp_failed" });
		await put("m7", { folder: "Failed" });
		await put("m8", { folder: "INBOX" });
		expect(listed(await get("/mailbox?folder=Skipped"))).toEqual({ all: ["m4", "m3", "m2", "m1"], offered: ["m1"], done: ["m4"] });
		expect(listed(await get("/mailbox?folder=Failed"))).toMatchObject({ offered: ["m7"], done: [] });
		for (const folder of ["all", "INBOX", "Sent", "Trash"]) {
			const page = await get(`/mailbox?folder=${folder}`);
			expect(page).not.toContain("data-pick");
			expect(page).not.toContain('id="bulk"');
		}
		// With nothing left to pick there is no form for it either.
		await run("UPDATE mailbox_messages SET flags = '[\"$Forwarded\"]' WHERE id = 'm1'");
		expect(await get("/mailbox?folder=Skipped")).not.toContain('id="bulk"');
	});

	it("has the button on a message's own page only when it can be forwarded", async () => {
		await addAlias("shop@a.test", "none");
		await deliver("shop@a.test");
		const { id } = await only();
		expect(await get(`/mailbox/${id}`)).toContain(`/mailbox/${id}/resend`);
		await resend(id);
		const page = await get(`/mailbox/${id}`);
		expect(page).toContain('<span class="pill ok">Resent</span>');
		expect(page).toContain(`/mailbox/${id}/resend`);
		await run("UPDATE mailbox_messages SET folder = 'Failed', reason = 'failed', from_address = 'shop@a.test', to_address = 'bob@store.test'");
		expect(await get(`/mailbox/${id}`)).not.toContain(`/mailbox/${id}/resend`);
	});

	it("shows the latest of it on the alias's page, and the rest in the mailbox", async () => {
		await addAlias("shop@a.test");
		await addAlias("myshop@a.test");
		expect(await get("/aliases/shop%40a.test")).not.toContain('id="skipped"');
		for (let n = 1; n <= 12; n += 1) await put(`m${n}`);
		await put("m13", { alias_address: "myshop@a.test" });
		await put("m14", { folder: "Failed" });
		const page = await get("/aliases/shop%40a.test");
		expect(listed(page).offered).toEqual(["m12", "m11", "m10", "m9", "m8", "m7", "m6", "m5", "m4", "m3"]);
		const link = page.match(/href="(\/mailbox\?folder=Skipped[^"]*)">Mailbox \(12\)/)![1]!.replace(/&amp;/g, "&");
		// All of this alias's, and not those of an alias whose address ends like it.
		expect(listed(await get(link)).all).toHaveLength(12);
		expect(listed(await get("/mailbox?folder=Skipped&q=alias:shop")).all).toHaveLength(13);
		await run("UPDATE aliases SET deleted_at = 5");
		expect(await get("/aliases/shop%40a.test")).not.toContain('id="skipped"');
	});
});

describe("the page's script", () => {
	it("asks for one message at a time, marks what went out and keeps the rest picked", async () => {
		const listeners: Record<string, (event: unknown) => unknown> = {};
		const button = { textContent: "Resend", disabled: false, setAttribute() {}, removeAttribute() {} };
		const toast = { textContent: "", hidden: true, classList: { toggle: (_: string, bad: boolean) => (toast.bad = bad) }, bad: false };
		const boxes = ["mb_1", "mb_2", "mb_3", "mb_4"].map((value) => {
			const mark = { hidden: true };
			return { value, checked: value !== "mb_4", mark, addEventListener() {}, closest: () => ({ querySelector: () => mark }), remove: () => void left.delete(value) };
		});
		const left = new Set(boxes.map(({ value }) => value));
		const bulk = {
			dataset: { each: "/mailbox/{id}/resend", msgDone: "Messages resent: {count} of {total}.", msgFailed: "Something went wrong", noneSelected: "Nothing is selected." },
			querySelector: (selector: string) => (selector === "button" ? button : null),
			addEventListener: (type: string, listener: (event: unknown) => unknown) => (listeners[type] = listener),
			toggleAttribute() {},
		};
		const document = {
			documentElement: { lang: "en" },
			querySelector: (selector: string) => (selector === "form[data-bulk]" ? bulk : selector === "[data-toast]" ? toast : null),
			querySelectorAll: (selector: string) => (selector === "input[data-pick]" ? boxes.filter(({ value }) => left.has(value)) : []),
			getElementById: () => null,
			addEventListener() {},
		};
		const answers: (() => Response)[] = [];
		const asked: string[] = [];
		const progress: string[] = [];
		const fetch = async (url: string) => {
			asked.push(url);
			progress.push(button.textContent);
			return answers.shift()!();
		};
		new Function("document", "window", "addEventListener", "location", "fetch", APP_SCRIPT)(document, { addEventListener() {} }, () => {}, {}, fetch);
		const submit = async () => {
			const event = { defaultPrevented: false, preventDefault: () => (event.defaultPrevented = true) };
			asked.length = progress.length = 0;
			await listeners.submit!(event);
			expect(event.defaultPrevented).toBe(true);
		};
		const ok = () => Response.json({ ok: true, message: "Message resent." });
		const refused = () => Response.json({ ok: false, message: "Could not resend this message: the alias was deleted" }, { status: 400 });

		answers.push(ok, refused, ok);
		await submit();
		expect(asked).toEqual(["/mailbox/mb_1/resend", "/mailbox/mb_2/resend", "/mailbox/mb_3/resend"]);
		expect(progress).toEqual(["Resend 1 / 3", "Resend 2 / 3", "Resend 3 / 3"]);
		expect([...left]).toEqual(["mb_2", "mb_4"]);
		expect(boxes.map(({ mark }) => mark.hidden)).toEqual([false, true, false, true]);
		expect(toast).toMatchObject({ textContent: "Messages resent: 2 of 3. Could not resend this message: the alias was deleted", bad: true, hidden: false });
		expect(button).toMatchObject({ textContent: "Resend", disabled: false });

		answers.push(ok);
		await submit();
		expect(asked).toEqual(["/mailbox/mb_2/resend"]);
		expect(toast).toMatchObject({ textContent: "Messages resent: 1 of 1.", bad: false });

		// Signed out in the meantime: the sign-in page comes back, and there is no point in going on.
		boxes[3]!.checked = true;
		boxes[1]!.checked = true;
		left.add("mb_2");
		answers.push(() => new Response("<html>"));
		await submit();
		expect(asked).toEqual(["/mailbox/mb_2/resend"]);
		expect(toast).toMatchObject({ textContent: "Messages resent: 0 of 2. Something went wrong", bad: true });

		for (const box of boxes) box.checked = false;
		await submit();
		expect(asked).toEqual([]);
		expect(toast).toMatchObject({ textContent: "Nothing is selected.", bad: true });
	});
});
