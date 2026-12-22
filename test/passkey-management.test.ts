import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";

function environment(): Env {
	return { DB: testDb(), SIGNING_SECRET: TEST_SECRET } as unknown as Env;
}

function request(env: Env, cookie: string, path: string, body?: Record<string, string>) {
	const headers: Record<string, string> = { Cookie: cookie, Origin: ORIGIN };
	if (!body) return app.fetch(new Request(`${ORIGIN}${path}`, { headers }), env);
	headers["Content-Type"] = "application/x-www-form-urlencoded";
	return app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: new URLSearchParams(body).toString() }), env);
}

const addPasskey = (env: Env, id: string, name: string) =>
	env.DB.prepare("INSERT INTO passkeys (id, public_key, counter, name, created_at) VALUES (?, 'key', 0, ?, 2)").bind(id, name).run();
const names = async (env: Env) => (await env.DB.prepare("SELECT name FROM passkeys ORDER BY created_at").all<{ name: string }>()).results.map((row) => row.name);

describe("removing a passkey", () => {
	it("needs a fresh confirmation, so a stolen session cannot lock the owner out", async () => {
		const env = environment();
		const stale = await signIn(env.DB, TEST_SECRET, { verified: false });
		await addPasskey(env, "pk2", "Phone");
		const refused = await request(env, stale, "/passkeys/pk2/delete", {});
		expect(noticeOf(refused.headers.get("Location"))).toBe("Confirm with your passkey first, then try again.");
		expect(await names(env)).toEqual(["Test", "Phone"]);

		const removed = await request(env, await signIn(env.DB), "/passkeys/pk2/delete", {});
		expect(noticeOf(removed.headers.get("Location"))).toBe("Passkey removed.");
		expect(await names(env)).toEqual(["Test"]);
	});

	it("still refuses to remove the last one", async () => {
		const env = environment();
		const response = await request(env, await signIn(env.DB), "/passkeys/pk1/delete", {});
		expect(noticeOf(response.headers.get("Location"))).toBe("The last passkey cannot be removed.");
		expect(await names(env)).toEqual(["Test"]);
	});

	it("asks before removing, and confirms the passkey in the browser", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		await addPasskey(env, "pk2", "Phone");
		const page = await (await request(env, cookie, "/passkeys")).text();
		expect(page).toContain('action="/passkeys/pk2/delete" data-reauth data-confirm="Remove the passkey Phone?');
	});
});

describe("the passkeys page", () => {
	it("warns while there is only one passkey, and names the address passkeys belong to", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		const alone = await (await request(env, cookie, "/passkeys")).text();
		expect(alone).toContain("You have only one passkey.");
		expect(alone).toContain("This dashboard is open on alias.test.");
		await addPasskey(env, "pk2", "Phone");
		expect(await (await request(env, cookie, "/passkeys")).text()).not.toContain("You have only one passkey.");
	});

	it("renames a passkey, with the same limits as a new one", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		const renamed = await request(env, cookie, "/passkeys/pk1/rename", { name: `  Key\r\n${"x".repeat(80)}` });
		expect(noticeOf(renamed.headers.get("Location"))).toBe("Passkey renamed.");
		expect(await names(env)).toEqual([`Key ${"x".repeat(56)}`]);
		await request(env, cookie, "/passkeys/pk1/rename", { name: "   " });
		expect(await names(env)).toEqual(["Passkey"]);
		const missing = await request(env, cookie, "/passkeys/nope/rename", { name: "x" });
		expect(noticeOf(missing.headers.get("Location"))).toBe("That passkey no longer exists.");
	});

	it("shows a name as text", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		await addPasskey(env, "pk2", `"><script>alert(1)</script>`);
		expect(await (await request(env, cookie, "/passkeys")).text()).not.toContain("<script>alert(1)");
	});
});
