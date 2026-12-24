import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../src/config";
import { app } from "../src/index";
import { normalizeOutboundOptions } from "../src/outbound";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** A session cookie alone must not send a stored key to another address. */
let db: D1Database;
let env: Env;
const ORIGIN = "https://alias.test";

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
	await saveConfig(db, {
		siteOrigin: ORIGIN,
		mailflareUrl: "https://mail.example.com",
		mailflareApiKey: "stored-mailflare-key",
		webhookSecret: "stored-webhook-secret",
		outboundProvider: "custom",
		outboundApiKey: "stored-provider-key",
		outboundOptions: JSON.stringify(normalizeOutboundOptions({ customUrl: "https://api.example.net/send", customHeaders: "Authorization: Bearer {{api_key}}\nX-Tag: a" })),
	});
});

afterEach(() => vi.unstubAllGlobals());

async function save(fields: Record<string, string>, verified: boolean): Promise<string> {
	const response = await app.fetch(
		new Request(`${ORIGIN}/connection`, {
			method: "POST",
			headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(fields).toString(),
		}),
		env,
	);
	return new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "";
}

describe("stored keys on the Connection page", () => {
	it.each([
		["the Mailflare address", { mailflareUrl: "https://attacker.example.org" }],
		["the provider", { outboundProvider: "smtp" }],
		["the custom URL", { customUrl: "https://attacker.example.org/send" }],
		["the custom headers", { customHeaders: "X-Key: {{api_key}}" }],
		["the custom body", { customBody: '{"text": {{api_key}}}' }],
		["the SMTP server", { smtpHost: "smtp.attacker.example.org" }],
		["the SMTP port", { smtpPort: "2525" }],
		["the address of the links in forwarded mail", { publicUrl: "https://attacker.example.org" }],
		["the webhook secret", { webhookSecret: "attackers-secret" }],
	])("needs a recent passkey confirmation to change %s", async (_name, fields) => {
		const before = await loadConfig(env);
		expect(await save(fields, false)).toBe("notice.reauth");
		expect(await loadConfig(env)).toEqual(before);
		expect(await save(fields, true)).toBe("notice.connectionSaved");
	});

	it("never calls the new address with the stored key from an unconfirmed session", async () => {
		const called: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			called.push(new URL(input instanceof Request ? input.url : String(input)).hostname);
			return new Response("{}", { status: 500 });
		});
		await save({ mailflareUrl: "https://attacker.example.org" }, false);
		await app.fetch(new Request(`${ORIGIN}/mailbox?source=mailflare`, { headers: { cookie: await signIn(db, TEST_SECRET, { verified: false }) } }), env);
		expect(called).not.toContain("attacker.example.org");
	});

	it("cannot be split into clearing the address and then setting a new one", async () => {
		expect(await save({ mailflareUrl: "" }, false)).toBe("notice.connectionSaved");
		expect(await save({ mailflareUrl: "https://attacker.example.org" }, false)).toBe("notice.reauth");
	});

	it("asks as well when the key is typed again: whoever runs the new address reads the mail", async () => {
		const before = await loadConfig(env);
		expect(await save({ mailflareUrl: "https://new.example.com", mailflareApiKey: "typed" }, false)).toBe("notice.reauth");
		expect(await save({ customUrl: "https://new.example.org/send", outboundApiKey: "typed" }, false)).toBe("notice.reauth");
		// The same provider, but another account of it.
		expect(await save({ outboundApiKey: "typed" }, false)).toBe("notice.reauth");
		expect(await loadConfig(env)).toEqual(before);
		// Cloudflare's own binding is no one else.
		expect(await save({ outboundProvider: "cloudflare", outboundApiKey: "typed" }, false)).toBe("notice.connectionSaved");
		expect(await save({ outboundProvider: "resend", outboundApiKey: "attackers-account" }, false)).toBe("notice.reauth");
	});

	it("does not count a key typed for one that the environment fixes", async () => {
		env = { ...env, MAILFLARE_API_KEY: "fixed-key" } as Env;
		expect(await save({ mailflareUrl: "https://attacker.example.org", mailflareApiKey: "typed" }, false)).toBe("notice.reauth");
	});

	it("saves everything else, and an unchanged form, without asking", async () => {
		const { outboundOptions } = await loadConfig(env);
		const unchanged = {
			mailflareUrl: "https://mail.example.com",
			outboundProvider: "custom",
			customUrl: outboundOptions.customUrl,
			customHeaders: outboundOptions.customHeaders.replace(/\n/g, "\r\n"),
			customBody: outboundOptions.customBody,
			customIdPath: outboundOptions.customIdPath,
		};
		expect(await save({ ...unchanged, workersPlan: "free", publicUrl: ORIGIN }, false)).toBe("notice.connectionSaved");
	});

	it("asks in the browser once a key is stored, and before that only for what sends mail elsewhere", async () => {
		const html = async () => (await app.fetch(new Request(`${ORIGIN}/connection`, { headers: { cookie: await signIn(db) } }), env)).text();
		const withKeys = await html();
		expect(withKeys).toMatch(/<form method="post" action="\/connection" class="sections" data-reauth>/);
		expect(withKeys).toContain("/assets/passkey.js");
		await saveConfig(db, { mailflareApiKey: "", webhookSecret: "", outboundApiKey: "" });
		expect(await html()).toContain('<form method="post" action="/connection" class="sections" data-reauth="publicUrl mailflareUrl outboundProvider outboundApiKey smtpHost smtpPort smtpSecurity smtpUsername mailgunRegion sesRegion sesAccessKeyId mailbabyOrderId customUrl customHeaders customBody mailboxS3Endpoint mailboxS3Bucket">');
	});
});
