import { beforeEach, describe, expect, it } from "vitest";
import { APP_SCRIPT } from "../src/client";
import { app } from "../src/index";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

const QUESTION = "Stop forwarding? Mail that arrives will not be forwarded to you until you turn it back on.";

/** Runs the page's script on a page with only these elements, and answers its questions. */
function run(elements: { form?: object; bulk?: object; picks?: object[] }, answers: boolean[]) {
	const asked: string[] = [];
	const saved: string[] = [];
	const document = {
		documentElement: { lang: "en" },
		querySelector: (selector: string) => (selector === "form[data-bulk]" ? (elements.bulk ?? null) : null),
		querySelectorAll: (selector: string) => (selector === "form[data-autosave]" && elements.form ? [elements.form] : selector === "input[data-pick]" ? (elements.picks ?? []) : []),
		getElementById: () => null,
		addEventListener() {},
	};
	const confirm = (question: string) => {
		asked.push(question);
		return answers.shift()!;
	};
	const fetch = async (_: string, init: { body: URLSearchParams }) => {
		saved.push(init.body.toString());
		return Response.json({ ok: true, message: "Saved" });
	};
	class FormData {
		constructor(private form: { fields: () => [string, string][] }) {}
		[Symbol.iterator] = () => this.form.fields()[Symbol.iterator]();
	}
	new Function("document", "window", "addEventListener", "location", "confirm", "fetch", "FormData", APP_SCRIPT)(document, { addEventListener() {} }, () => {}, {}, confirm, fetch, FormData);
	return { asked, saved };
}

describe("turning forwarding off", () => {
	it("asks first, and puts the menu back when the answer is no", async () => {
		const listeners: Record<string, (event: { target: unknown }) => void> = {};
		const mode = { name: "mode", value: "all", closest: () => ({ dataset: { confirmNone: QUESTION } }) };
		const form = {
			action: "/aliases/shop%40a.test/mode",
			dataset: {},
			fields: () => [["mode", mode.value]],
			querySelector: (selector: string) => (selector === "select[name=mode]" ? mode : null),
			addEventListener: (type: string, listener: (event: { target: unknown }) => void) => (listeners[type] = listener),
		};
		const { asked, saved } = run({ form }, [false, true, false]);
		const choose = async (value: string) => {
			mode.value = value;
			listeners.change!({ target: mode });
			await new Promise((resolve) => setTimeout(resolve, 0));
		};
		await choose("none");
		expect({ asked, saved, shown: mode.value }).toEqual({ asked: [QUESTION], saved: [], shown: "all" });
		// Another mode needs no question, and a no then goes back to that one.
		await choose("no_promotions");
		await choose("none");
		expect(asked).toHaveLength(2);
		expect(saved).toEqual(["mode=no_promotions", "mode=none"]);
		await choose("all");
		await choose("none");
		expect({ saved, shown: mode.value }).toEqual({ saved: ["mode=no_promotions", "mode=none", "mode=all"], shown: "all" });
	});

	it("asks once for a batch, as deleting does, and not for other actions", () => {
		const listeners: Record<string, (event: unknown) => void> = {};
		const action = { value: "", selectedOptions: [], addEventListener() {} };
		const bulk = {
			dataset: { confirmNone: QUESTION, confirmDelete: "Delete?" },
			querySelector: (selector: string) => (selector === "select[name=action]" ? action : null),
			addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] = listener),
			toggleAttribute() {},
		};
		const { asked } = run({ bulk, picks: [{ checked: true, addEventListener() {} }] }, [false, true, false]);
		const stopped = (value: string) => {
			let prevented = false;
			action.value = value;
			listeners.submit!({ preventDefault: () => (prevented = true) });
			return prevented;
		};
		expect(["none", "none", "delete", "no_promotions", "pin"].map(stopped)).toEqual([true, false, true, false, false]);
		expect(asked).toEqual([QUESTION, QUESTION, "Delete?"]);
	});

	describe("in the pages", () => {
		let db: D1Database;
		beforeEach(async () => {
			db = testDb();
			await db.prepare("INSERT INTO aliases (address, num_id, uid, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 1, 1)").run();
		});
		const page = async (path: string) => (await app.fetch(new Request(`https://alias.test${path}`, { headers: { cookie: await signIn(db) } }), { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env)).text();

		it("has the question on the list, its batch form and the alias's own page", async () => {
			const list = await page("/");
			expect(list).toContain(`<table class="rt compact aliases" data-confirm-none="${QUESTION}">`);
			expect(list).toMatch(new RegExp(`<form id="bulk"[^>]* data-confirm-none="${QUESTION.replace("?", "\\?")}"`));
			expect(await page("/aliases/shop%40a.test")).toMatch(new RegExp(`action="/aliases/shop%40a\\.test/mode" data-autosave data-confirm-none="${QUESTION.replace("?", "\\?")}"`));
		});
	});
});
