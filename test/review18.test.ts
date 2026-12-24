import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { loadConfig, redirectsStoredKey, saveConfig } from "../src/config";
import { likePattern } from "../src/format";
import { createApiKey } from "../src/apikeys";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
});

/** A db whose prepared statements remember the bound values of LIKE patterns. */
function recordLikePatterns(database: D1Database): { db: D1Database; patterns: string[] } {
	const patterns: string[] = [];
	const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
		new Proxy(statement, {
			get(target, name) {
				const value = Reflect.get(target, name) as unknown;
				if (name === "bind") {
					return (...args: unknown[]) => {
						if (/\bLIKE\b/i.test(sql)) for (const arg of args) if (typeof arg === "string" && arg.includes("%")) patterns.push(arg);
						return wrap((value as (...a: unknown[]) => D1PreparedStatement).apply(target, args), sql);
					};
				}
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	return {
		db: new Proxy(database, {
			get(target, name) {
				const value = Reflect.get(target, name) as unknown;
				if (name === "prepare") return (sql: string) => wrap((value as (sql: string) => D1PreparedStatement).call(target, sql), sql);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as D1Database,
		patterns,
	};
}

describe("stored S3 secret", () => {
	beforeEach(async () => {
		await saveConfig(db, {
			siteOrigin: ORIGIN,
			mailboxS3Endpoint: "https://s3.example.net",
			mailboxS3Bucket: "bucket",
			mailboxS3AccessKeyId: "AKIA",
			mailboxS3SecretAccessKey: "stored-s3-secret",
		});
	});

	const postConnection = async (fields: Record<string, string>, verified: boolean) =>
		app.fetch(
			new Request(`${ORIGIN}/connection`, {
				method: "POST",
				headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields).toString(),
			}),
			env,
		);

	const noticeOf = (response: Response) => new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice");

	it.each([
		["the endpoint", { mailboxS3Endpoint: "https://attacker.example.org" }],
		["the bucket", { mailboxS3Bucket: "other-bucket" }],
		["the path style", { mailboxS3PathStyleShown: "1", mailboxS3PathStyle: "0" }],
	])("needs a recent passkey confirmation to change %s while keeping the stored secret", async (_name, fields) => {
		const before = await loadConfig(env);
		expect(noticeOf(await postConnection(fields, false))).toBe("notice.reauth");
		expect(await loadConfig(env)).toEqual(before);
		expect(noticeOf(await postConnection(fields, true))).toBe("notice.connectionSaved");
	});

	it("takes the secret typed again, and does not ask when nothing it signs for changed", async () => {
		// A new S3 endpoint or bucket moves later mail copies, so the key typed along does not excuse it.
		expect(noticeOf(await postConnection({ mailboxS3Endpoint: "https://attacker.example.org", mailboxS3SecretAccessKey: "typed" }, false))).toBe("notice.reauth");
		// Changing only the path style (which host the request goes to) is the stored key's own matter.
		expect(noticeOf(await postConnection({ mailboxS3PathStyleShown: "1", mailboxS3PathStyle: "0", mailboxS3SecretAccessKey: "typed" }, false))).toBe("notice.connectionSaved");
		await saveConfig(db, { mailboxS3PathStyle: "true", mailboxS3SecretAccessKey: "stored-s3-secret" });
		const unchanged = { mailboxS3Endpoint: "https://s3.example.net", mailboxS3Bucket: "bucket", mailboxS3PathStyleShown: "1", mailboxS3PathStyle: "1" };
		expect(noticeOf(await postConnection(unchanged, false))).toBe("notice.connectionSaved");
		// Clearing the endpoint stops S3 use; nothing stored is sent anywhere.
		expect(noticeOf(await postConnection({ mailboxS3Endpoint: "" }, false))).toBe("notice.connectionSaved");
	});

	it("asks in the browser once an S3 secret is stored, and before that only for what sends mail elsewhere", async () => {
		const page = async () => (await app.fetch(new Request(`${ORIGIN}/connection`, { headers: { cookie: await signIn(db) } }), env)).text();
		expect(await page()).toMatch(/<form method="post" action="\/connection" class="sections" data-reauth>/);
		await saveConfig(db, { mailboxS3SecretAccessKey: "" });
		expect(await page()).toContain('<form method="post" action="/connection" class="sections" data-reauth="publicUrl mailflareUrl outboundProvider outboundApiKey smtpHost smtpPort smtpSecurity smtpUsername mailgunRegion sesRegion sesAccessKeyId mailbabyOrderId customUrl customHeaders customBody mailboxS3Endpoint mailboxS3Bucket">');
	});

	it("is reported by redirectsStoredKey only when the URL style changes and the stored secret stays", async () => {
		const config = await loadConfig(env);
		// Endpoint and bucket moves are redirectsMailCopies' (the mail goes there, whoever's key signs it).
		expect(redirectsStoredKey(config, { mailboxS3Endpoint: "https://attacker.example.org" })).toBe(false);
		expect(redirectsStoredKey(config, { mailboxS3PathStyle: "0" })).toBe(true);
		expect(redirectsStoredKey(config, { mailboxS3PathStyle: "0", mailboxS3SecretAccessKey: "typed" })).toBe(false);
		expect(redirectsStoredKey(config, { mailboxS3PathStyle: "1" })).toBe(false);
		// With S3 off (endpoint cleared), a style change sends nothing anywhere.
		expect(redirectsStoredKey(config, { mailboxS3Endpoint: "", mailboxS3PathStyle: "0" })).toBe(false);
	});
});

describe("LIKE patterns within D1's 50-byte limit", () => {
	it("escapes wildcards and cuts a term to fit the limit, counting the percent signs and escapes", () => {
		expect(likePattern("Abc")).toBe("%abc%");
		expect(likePattern("100%")).toBe("%100!%%");
		expect(likePattern("a_b!")).toBe("%a!_b!!%");
		expect(likePattern("x".repeat(200))).toBe(`%${"x".repeat(48)}%`);
		// Each escape counts as two bytes; a multi-byte character is kept whole or left out.
		expect(likePattern("_".repeat(100))).toBe(`%${"!_".repeat(24)}%`);
		expect(likePattern("字".repeat(30))).toBe(`%${"字".repeat(16)}%`);
		for (const search of ["x".repeat(200), "字".repeat(100), "%_!".repeat(60), "İ".repeat(50)]) expect(new TextEncoder().encode(likePattern(search)).length).toBeLessThanOrEqual(50);
	});

	it("keeps every search surface's pattern within 50 bytes", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", simpleloginApi: true, addyApi: true, mcpServer: true, mailboxEnabled: true });
		await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
		const { key } = await createApiKey(db, "test", "apps");
		const { key: mcpKey } = await createApiKey(db, "mcp", "mcp");
		const cookie = await signIn(db, TEST_SECRET);
		const long = "x".repeat(200);
		const { db: recorded, patterns } = recordLikePatterns(db);
		const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${ORIGIN}${path}`, init), { ...env, DB: recorded });

		for (const path of [`/?q=${long}`, `/activity?q=${long}`, `/mailbox?folder=INBOX&q=${long}`, `/mailbox/recipients?q=${long}`, `/mailbox/senders?q=${long}`]) {
			expect((await call(path, { headers: { cookie } })).status, path).toBe(200);
		}
		expect((await call(`/api/v1/aliases?filter[search]=${long}`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);
		expect((await call(`/api/v1/blocklist?filter[search]=${long}`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);
		expect((await call(`/api/v2/aliases?query=${long}`, { headers: { Authentication: key } })).status).toBe(200);
		const rpc = await call("/mcp", { method: "POST", headers: { Authorization: `Bearer ${mcpKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_aliases", arguments: { search: long } } }) });
		expect(rpc.status).toBe(200);
		expect(patterns.length).toBeGreaterThan(0);
		for (const pattern of patterns) expect(new TextEncoder().encode(pattern).length, pattern).toBeLessThanOrEqual(50);
	});
});
