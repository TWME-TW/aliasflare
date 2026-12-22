import { describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/apikeys";
import { app } from "../src/index";
import { createMailPassword } from "../src/mail-passwords";
import { checkRecoveryCode, makeRecoveryCode, recoveryState } from "../src/recovery";
import { saveSettingKeys } from "../src/settings";
import { registerPasskey } from "./helpers/authenticator";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";

function environment(extra: Record<string, unknown> = {}): Env {
	return { DB: testDb(), SIGNING_SECRET: TEST_SECRET, ...extra } as unknown as Env;
}

const get = (env: Env, path: string, cookie = "") => app.fetch(new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookie } }), env);
const postForm = (env: Env, path: string, cookie: string) =>
	app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" }, body: "" }), env);
const postJson = (env: Env, path: string, body: unknown, cookie = "", origin = ORIGIN) =>
	app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env);

const count = async (env: Env, table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const passkeys = async (env: Env) => (await env.DB.prepare("SELECT id, name FROM passkeys").all<{ id: string; name: string }>()).results;
const cookieNamed = (response: Response, name: string) => response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`) && !value.includes("Max-Age=0"))!.split(";")[0]!;

/** The first step, and the browser's answer to it, ready to send. */
async function begin(env: Env, base: string, body: Record<string, unknown>, cookie = "") {
	const started = await postJson(env, `${base}/options`, body, cookie);
	expect(started.status).toBe(200);
	const { options } = (await started.json()) as { options: { challenge: string; excludeCredentials: unknown[] } };
	return { options, challengeCookie: cookieNamed(started, "__Host-af_challenge"), response: await registerPasskey(options.challenge, ORIGIN) };
}

describe("turning the recovery code on and off", () => {
	it("is off by default: nothing on the sign-in page, and /recover leads nowhere", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		expect(await recoveryState(env.DB)).toEqual({ on: false, ready: false, createdAt: null });
		expect(await (await get(env, "/login")).text()).not.toContain("/recover");
		expect((await get(env, "/recover")).headers.get("Location")).toBe("/login");
		expect((await postJson(env, "/recover/options", { code: "" })).status).toBe(401);
		expect(await (await get(env, "/passkeys", cookie)).text()).toContain("Turn on and make a code");
	});

	it("needs a fresh passkey confirmation to turn on, replace or turn off", async () => {
		const env = environment();
		const stale = await signIn(env.DB, TEST_SECRET, { verified: false });
		expect(noticeOf((await postForm(env, "/recovery-code", stale)).headers.get("Location"))).toBe("Confirm with your passkey first, then try again.");
		expect((await recoveryState(env.DB)).on).toBe(false);
		const code = await makeRecoveryCode(env.DB);
		await postForm(env, "/recovery-code", stale);
		await postForm(env, "/recovery-code/off", stale);
		expect(await checkRecoveryCode(env.DB, code)).not.toBeNull();
	});

	it("shows the code once, stores only its hash, and turning it off ends it", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		const made = await postForm(env, "/recovery-code", cookie);
		expect(made.headers.get("Cache-Control")).toBe("no-store");
		const code = (await made.text()).match(/(?:[0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}/)![0];
		expect(await (await get(env, "/passkeys", cookie)).text()).not.toContain(code);
		const stored = await env.DB.prepare("SELECT hash FROM recovery_code").first<{ hash: string }>();
		expect(stored!.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(await (await get(env, "/login")).text()).toContain('href="/recover"');
		expect((await get(env, "/recover")).status).toBe(200);

		expect(noticeOf((await postForm(env, "/recovery-code/off", cookie)).headers.get("Location"))).toBe("Recovery code turned off.");
		expect(await checkRecoveryCode(env.DB, code)).toBeNull();
		expect((await get(env, "/recover")).headers.get("Location")).toBe("/login");
		expect((await postJson(env, "/recover/options", { code })).status).toBe(401);
	});

	it("accepts the code however it is typed, and only the newest one", async () => {
		const env = environment();
		await signIn(env.DB);
		const first = await makeRecoveryCode(env.DB);
		expect(await checkRecoveryCode(env.DB, ` ${first.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l")} `)).not.toBeNull();
		const second = await makeRecoveryCode(env.DB);
		expect(second).not.toBe(first);
		expect(await checkRecoveryCode(env.DB, first)).toBeNull();
		expect(await checkRecoveryCode(env.DB, second)).not.toBeNull();
		for (const bad of [undefined, null, 5, "", "0", second.slice(0, -1), `${second}0`, {}]) expect(await checkRecoveryCode(env.DB, bad)).toBeNull();
	});
});

describe("recovering with the code", () => {
	it("registers a new passkey, removes the others, signs everyone out, ends the code and tells the owner", async () => {
		const send = vi.fn(async (_message: Record<string, unknown>) => ({}));
		const env = environment({ EMAIL: { send } });
		await saveSettingKeys(env.DB, { aliasDomains: ["me.test"], defaultDestination: "owner@inbox.test" });
		const old = await signIn(env.DB);
		await createApiKey(env.DB, "phone");
		await createMailPassword(env.DB, { name: "mail" });
		const code = await makeRecoveryCode(env.DB);

		const { options, challengeCookie, response } = await begin(env, "/recover", { code });
		expect(options.excludeCredentials).toEqual([]);
		const done = await postJson(env, "/recover/verify", { code, response, name: "New phone" }, challengeCookie);
		expect(await done.json()).toEqual({ ok: true });
		expect(await passkeys(env)).toEqual([{ id: response.id, name: "New phone" }]);
		expect((await get(env, "/settings", old)).headers.get("Location")).toBe("/login");
		const mine = cookieNamed(done, "__Host-af_session");
		const page = await (await get(env, "/passkeys", mine)).text();
		expect(page).toContain("There is no working recovery code");
		expect(await recoveryState(env.DB)).toEqual({ on: true, ready: false, createdAt: null });
		// Kept unless asked otherwise.
		expect([await count(env, "api_keys"), await count(env, "mail_passwords")]).toEqual([1, 1]);

		expect(send).toHaveBeenCalledTimes(1);
		const mail = send.mock.calls[0]![0] as { from: { email: string }; to: string; text: string };
		expect(mail.to).toBe("owner@inbox.test");
		expect(mail.from.email).toBe("aliasflare@r.me.test");
		expect(mail.text).toContain("alias.test");
		expect(mail.text).not.toMatch(/https?:/);
		expect(mail.text).not.toContain(code);
		expect(await (await get(env, "/activity", mine)).text()).toContain("Recovery code used");

		// The code is spent.
		expect((await postJson(env, "/recover/options", { code })).status).toBe(401);
		expect((await postJson(env, "/recover/verify", { code, response }, challengeCookie)).status).toBe(401);
	});

	it("also revokes API keys and mail passwords when asked, and works when the notice cannot be sent", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const env = environment({ EMAIL: { send: async () => { throw new Error("not onboarded"); } } });
		await saveSettingKeys(env.DB, { aliasDomains: ["me.test"], defaultDestination: "owner@inbox.test" });
		await signIn(env.DB);
		await createApiKey(env.DB, "phone");
		await createMailPassword(env.DB, { name: "mail" });
		const code = await makeRecoveryCode(env.DB);
		const { challengeCookie, response } = await begin(env, "/recover", { code });
		expect((await postJson(env, "/recover/verify", { code, response, revoke: "1" }, challengeCookie)).status).toBe(200);
		expect([await count(env, "api_keys"), await count(env, "mail_passwords")]).toEqual([0, 0]);
		expect(error).toHaveBeenCalledWith("Recovery notice not sent:", "not onboarded");
		error.mockRestore();
	});

	it("changes nothing when registering fails, so the code still works", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const env = environment();
		const old = await signIn(env.DB);
		await createApiKey(env.DB, "phone");
		const code = await makeRecoveryCode(env.DB);
		const { challengeCookie } = await begin(env, "/recover", { code });
		const wrong = await registerPasskey("bm90LXRoZS1jaGFsbGVuZ2U", ORIGIN);
		expect((await postJson(env, "/recover/verify", { code, response: wrong, revoke: "1" }, challengeCookie)).status).toBe(400);
		expect(await passkeys(env)).toEqual([{ id: "pk1", name: "Test" }]);
		expect((await get(env, "/settings", old)).status).toBe(200);
		expect(await count(env, "api_keys")).toBe(1);
		expect(await checkRecoveryCode(env.DB, code)).not.toBeNull();
		warn.mockRestore();
	});

	it("asks for the code in both steps, and for a challenge of its own", async () => {
		const env = environment();
		const cookie = await signIn(env.DB);
		const code = await makeRecoveryCode(env.DB);
		const mine = await begin(env, "/recover", { code });
		expect((await postJson(env, "/recover/verify", { response: mine.response }, mine.challengeCookie)).status).toBe(401);
		const adding = await begin(env, "/passkeys", {}, cookie);
		expect((await postJson(env, "/recover/verify", { code, response: adding.response }, adding.challengeCookie)).status).toBe(400);
		expect((await passkeys(env)).map((row) => row.id)).toEqual(["pk1"]);
	});

	it("works once for two attempts at the same moment", async () => {
		const env = environment();
		await signIn(env.DB);
		const code = await makeRecoveryCode(env.DB);
		const [a, b] = [await begin(env, "/recover", { code }), await begin(env, "/recover", { code })];
		const results = await Promise.all([a, b].map((one) => postJson(env, "/recover/verify", { code, response: one.response }, one.challengeCookie)));
		expect(results.filter((result) => result.status === 200)).toHaveLength(1);
		expect(await count(env, "passkeys")).toBe(1);
		expect(await count(env, "sessions")).toBe(1);
	});

	it("does not survive resetting the passkeys from the Cloudflare account", async () => {
		const env = environment({ SETUP_CODE: "a-setup-code-1234" });
		await signIn(env.DB);
		const code = await makeRecoveryCode(env.DB);
		await env.DB.prepare("DELETE FROM passkeys").run();
		expect((await postJson(env, "/recover/options", { code })).status).toBe(401);
		const { challengeCookie, response } = await begin(env, "/setup", { code: "a-setup-code-1234" });
		expect((await postJson(env, "/setup/verify", { response, name: "Fresh" }, challengeCookie)).status).toBe(200);
		expect((await postJson(env, "/recover/options", { code })).status).toBe(401);
		expect(await recoveryState(env.DB)).toEqual({ on: true, ready: false, createdAt: null });
	});

	it("refuses other sites, and is rate limited like signing in", async () => {
		const env = environment();
		await signIn(env.DB);
		const code = await makeRecoveryCode(env.DB);
		for (const step of ["options", "verify"]) expect((await postJson(env, `/recover/${step}`, { code }, "", "https://evil.example")).status).toBe(403);
		const limited = { ...env, LOGIN_RATE_LIMIT: { limit: async () => ({ success: false }) } } as unknown as Env;
		for (const step of ["options", "verify"]) expect((await postJson(limited, `/recover/${step}`, { code })).status).toBe(429);
	});
});

describe("replacing all passkeys while signed in", () => {
	it("needs a fresh confirmation in both steps", async () => {
		const env = environment();
		const stale = await signIn(env.DB, TEST_SECRET, { verified: false });
		for (const step of ["options", "verify"]) expect((await postJson(env, `/passkeys/replace/${step}`, {}, stale)).status).toBe(403);
	});

	it("keeps only the new passkey and this browser, and ends the recovery code", async () => {
		const env = environment();
		const mine = await signIn(env.DB);
		const other = await signIn(env.DB);
		await env.DB.prepare("INSERT INTO passkeys (id, public_key, counter, name, created_at) VALUES ('pk2', 'key', 0, 'Lost phone', 2)").run();
		const code = await makeRecoveryCode(env.DB);
		const { challengeCookie, response } = await begin(env, "/passkeys/replace", {}, mine);
		const done = await postJson(env, "/passkeys/replace/verify", { response, name: "Key" }, `${mine}; ${challengeCookie}`);
		expect(done.status).toBe(200);
		expect(await passkeys(env)).toEqual([{ id: response.id, name: "Key" }]);
		for (const cookie of [mine, other]) expect((await get(env, "/settings", cookie)).status).toBe(302);
		expect((await get(env, "/settings", cookieNamed(done, "__Host-af_session"))).status).toBe(200);
		expect(await checkRecoveryCode(env.DB, code)).toBeNull();

		// The device still has the removed passkeys: confirming offers only the one that counts.
		const asked = await postJson(env, "/reauth/options", {}, cookieNamed(done, "__Host-af_session"));
		const { options } = (await asked.json()) as { options: { allowCredentials: { id: string }[] } };
		expect(options.allowCredentials.map((one) => one.id)).toEqual([response.id]);
		const login = (await (await postJson(env, "/login/options", {})).json()) as { options: { allowCredentials?: unknown[] } };
		expect(login.options.allowCredentials ?? []).toEqual([]);
	});
});
