import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as openpgp from "openpgp";
import { loadConfig, redirectsOutgoingMail, redirectsStoredKey, saveConfig } from "../src/config";
import { ensureAlias } from "../src/db";
import { app } from "../src/index";
import { normalizeOutboundOptions } from "../src/outbound";
import { createRule, listRules, type RuleInput } from "../src/rules";
import { loadSettings, saveSettings } from "../src/settings";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

/** Regressions for the twenty-first security review: region options change where a stored key is sent. */
let db: D1Database;
let env: Env;
const ORIGIN = "https://alias.test";

beforeEach(async () => {
	db = testDb();
	env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
	await saveConfig(db, {
		siteOrigin: ORIGIN,
		outboundProvider: "mailgun",
		outboundApiKey: "stored-mailgun-key",
		outboundOptions: JSON.stringify(normalizeOutboundOptions({ mailgunRegion: "us", sesRegion: "us-east-1", sesAccessKeyId: "AKIA" })),
	});
});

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

describe("outbound region options are a key destination", () => {
	it("counts mailgunRegion and sesRegion as a new destination for the stored key", async () => {
		const config = await loadConfig(env);
		const eu = JSON.stringify(normalizeOutboundOptions({ mailgunRegion: "eu" }));
		const us = JSON.stringify(normalizeOutboundOptions({ mailgunRegion: "us" }));
		const otherSes = JSON.stringify(normalizeOutboundOptions({ sesRegion: "eu-west-1" }));
		expect(redirectsStoredKey(config, { outboundOptions: eu })).toBe(true);
		expect(redirectsStoredKey(config, { outboundOptions: us })).toBe(false);
		expect(redirectsStoredKey(config, { outboundOptions: otherSes })).toBe(true);
		expect(redirectsOutgoingMail(config, { outboundOptions: eu })).toBe(true);
		// A key typed along replaces the stored one; the mail still goes somewhere new.
		expect(redirectsStoredKey(config, { outboundApiKey: "typed", outboundOptions: eu })).toBe(false);
		expect(redirectsOutgoingMail(config, { outboundApiKey: "typed", outboundOptions: eu })).toBe(true);
	});

	it("needs a recent passkey confirmation to change mailgunRegion", async () => {
		const before = await loadConfig(env);
		expect(await save({ outboundProvider: "mailgun", mailgunRegion: "eu" }, false)).toBe("notice.reauth");
		expect(await loadConfig(env)).toEqual(before);
		expect(await save({ outboundProvider: "mailgun", mailgunRegion: "eu" }, true)).toBe("notice.connectionSaved");
		expect((await loadConfig(env)).outboundOptions.mailgunRegion).toBe("eu");
	});

	it("needs one to change sesRegion as well", async () => {
		await saveConfig(db, {
			outboundProvider: "ses",
			outboundApiKey: "stored-ses-key",
			outboundOptions: JSON.stringify(normalizeOutboundOptions({ sesRegion: "us-east-1", sesAccessKeyId: "AKIA" })),
		});
		expect(await save({ outboundProvider: "ses", sesRegion: "eu-west-1" }, false)).toBe("notice.reauth");
		expect((await loadConfig(env)).outboundOptions.sesRegion).toBe("us-east-1");
		expect(await save({ outboundProvider: "ses", sesRegion: "eu-west-1" }, true)).toBe("notice.connectionSaved");
		expect((await loadConfig(env)).outboundOptions.sesRegion).toBe("eu-west-1");
	});

	it("asks in the browser when a region field changes and no key is stored yet", async () => {
		await saveConfig(db, { outboundApiKey: "" });
		const html = await (await app.fetch(new Request(`${ORIGIN}/connection`, { headers: { cookie: await signIn(db) } }), env)).text();
		expect(html).toContain(
			'data-reauth="publicUrl mailflareUrl outboundProvider outboundApiKey smtpHost smtpPort smtpSecurity smtpUsername mailgunRegion sesRegion sesAccessKeyId mailbabyOrderId customUrl customHeaders customBody mailboxS3Endpoint mailboxS3Bucket"',
		);
	});
});

describe("a session without a recent passkey cannot let a block rule stop blocking mail a later rule sends out", () => {
	const block = (name = "Block"): RuleInput => ({
		name,
		operator: "AND",
		conditions: [{ type: "sender", match: "contains", values: ["spam"] }],
		actions: [{ type: "block", value: "true" }],
		forwards: true,
		replies: false,
		sends: false,
		active: true,
	});
	const hook = (name = "Hook"): RuleInput => ({
		name,
		operator: "AND",
		conditions: [{ type: "sender", match: "contains", values: ["spam"] }],
		actions: [{ type: "webhook", value: "https://hook.example.org/x" }],
		forwards: true,
		replies: false,
		sends: false,
		active: true,
	});
	const form = (name: string, action: "block" | "subject", active = "1") => ({
		name,
		operator: "AND",
		cond_type_0: "sender",
		cond_match_0: "contains",
		cond_values_0: "spam",
		act_type_0: action,
		act_value_0: action === "subject" ? "Hi" : "",
		forwards: "1",
		active,
	});
	async function post(path: string, fields: Record<string, string>, verified: boolean): Promise<string> {
		const response = await app.fetch(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields).toString(),
			}),
			env,
		);
		if (response.status === 403) return "asked";
		return new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "done";
	}
	beforeEach(async () => {
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	});

	it("by deleting it, turning it off, or making it block less", async () => {
		const { id } = await createRule(db, block());
		await createRule(db, hook());
		expect(await post(`/rules/${id}`, form("Block", "subject"), false)).toBe("asked");
		expect(await post(`/rules/${id}/active`, { active: "0" }, false)).toBe("asked");
		expect(await post(`/rules/${id}/delete`, {}, false)).toBe("asked");
		expect((await listRules(db)).map((rule) => `${rule.name}:${rule.active ? "on" : "off"}`)).toEqual(["Block:on", "Hook:on"]);
		expect(await post(`/rules/${id}/delete`, {}, true)).toBe("notice.ruleDeleted");
	});

	it("by moving it below the rule that sends mail out, and moving such a rule above it", async () => {
		const first = await createRule(db, block());
		const second = await createRule(db, hook());
		expect(await post(`/rules/${first.id}/move`, { step: "1" }, false)).toBe("asked");
		expect(await post(`/rules/${second.id}/move`, { step: "-1" }, false)).toBe("asked");
		expect((await listRules(db)).map((rule) => rule.name)).toEqual(["Block", "Hook"]);
	});

	it("but not when no rule that sends mail out follows it, or it already stopped blocking", async () => {
		const { id } = await createRule(db, block());
		const { id: other } = await createRule(db, { ...block("Later"), actions: [{ type: "subject", value: "Hi" }] });
		expect(await post(`/rules/${id}/delete`, {}, false)).toBe("notice.ruleDeleted");
		expect(await post(`/rules/${other}/delete`, {}, false)).toBe("notice.ruleDeleted");
	});
});

describe("a session without a recent passkey cannot replace or delete a WKD key", () => {
	let mine: string;
	let theirs: string;
	beforeAll(async () => {
		const make = async () => (await openpgp.generateKey({ type: "curve25519", userIDs: [{ name: "Shop", email: "shop@a.test" }], format: "armored" })).publicKey;
		[mine, theirs] = [await make(), await make()];
	});
	beforeEach(async () => {
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
		await ensureAlias(db, "shop@a.test", "", { forwardEnabled: true });
	});
	/** Sends a WKD form; "asked" when the answer is to confirm the passkey first. */
	async function wkd(path: string, fields: Record<string, string>, verified: boolean): Promise<string> {
		const response = await app.fetch(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields).toString(),
			}),
			env,
		);
		if (response.status === 403) {
			expect(await response.text()).toContain(`<form method="post" action="${path}" data-reauth>`);
			return "asked";
		}
		return new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "done";
	}
	const fingerprint = async () => db.prepare("SELECT fingerprint FROM wkd_keys").first<string | null>("fingerprint");

	it("nor publish a first one, but the same one again", async () => {
		expect(await wkd("/aliases/shop%40a.test/wkd", { key: mine }, false)).toBe("asked");
		expect(await fingerprint()).toBeNull();
		expect(await wkd("/aliases/shop%40a.test/wkd", { key: mine }, true)).toBe("notice.wkdSaved");
		expect(await wkd("/aliases/shop%40a.test/wkd", { key: mine }, false)).toBe("notice.wkdSaved");
	});

	it("another key in its place, or deleting it, is asked about", async () => {
		await wkd("/aliases/shop%40a.test/wkd", { key: mine }, true);
		const before = await fingerprint();
		expect(await wkd("/aliases/shop%40a.test/wkd", { key: theirs }, false)).toBe("asked");
		expect(await fingerprint()).toBe(before);
		expect(await wkd("/aliases/shop%40a.test/wkd/delete", {}, false)).toBe("asked");
		expect(await fingerprint()).toBe(before);
		expect(await wkd("/aliases/shop%40a.test/wkd", { key: theirs }, true)).toBe("notice.wkdSaved");
		expect(await fingerprint()).not.toBe(before);
		expect(await wkd("/aliases/shop%40a.test/wkd/delete", {}, true)).toBe("notice.wkdDeleted");
		expect(await fingerprint()).toBeNull();
	});

	it("nor by deleting the alias for good and making it again", async () => {
		await wkd("/aliases/shop%40a.test/wkd", { key: mine }, true);
		const before = await fingerprint();
		expect(await wkd("/aliases/bulk", { action: "delete", ids: "shop@a.test" }, false)).toBe("notice.bulkDone");
		expect(await wkd("/aliases/bulk", { action: "forget", ids: "shop@a.test" }, false)).toBe("asked");
		expect(await fingerprint()).toBe(before);
		expect(await wkd("/aliases/bulk", { action: "forget", ids: "shop@a.test" }, true)).toBe("notice.bulkDone");
		expect(await fingerprint()).toBeNull();
		// An alias without a published key goes as before.
		await ensureAlias(db, "news@a.test", "", { forwardEnabled: true });
		await wkd("/aliases/bulk", { action: "delete", ids: "news@a.test" }, false);
		expect(await wkd("/aliases/bulk", { action: "forget", ids: "news@a.test" }, false)).toBe("notice.bulkDone");
		expect(await db.prepare("SELECT COUNT(*) AS n FROM aliases").first("n")).toBe(0);
	});

	it("deleting when there is no key does not ask", async () => {
		expect(await wkd("/aliases/shop%40a.test/wkd/delete", {}, false)).toBe("notice.wkdDeleted");
	});
});

describe("deleting a PGP key asks for the passkey whatever else the form carries", () => {
	let key: string;
	beforeAll(async () => {
		key = (await openpgp.generateKey({ type: "curve25519", userIDs: [{ email: "me@home.test" }], format: "armored" })).publicKey;
	});
	beforeEach(async () => {
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	});
	async function post(path: string, fields: Record<string, string>, verified: boolean): Promise<string> {
		const response = await app.fetch(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields).toString(),
			}),
			env,
		);
		if (response.status === 403) return "asked";
		return new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "done";
	}
	const keys = async () => db.prepare("SELECT COUNT(*) AS n FROM pgp_keys").first<number>("n");

	it("also when an on=1 field comes along, which a delete does not use", async () => {
		expect(await post("/encryption", { email: "me@home.test", key }, true)).toBe("notice.pgpSaved");
		expect(await post("/encryption/me%40home.test/encrypt", { on: "1" }, true)).toBe("notice.pgpOn");
		expect(await post("/encryption/me%40home.test/delete", { on: "1" }, false)).toBe("asked");
		expect(await keys()).toBe(1);
		expect(await post("/encryption/me%40home.test/delete", { on: "1" }, true)).toBe("notice.pgpDeleted");
		expect(await keys()).toBe(0);
	});

	it("and a key with encryption off is still deleted without asking", async () => {
		expect(await post("/encryption", { email: "me@home.test", key }, true)).toBe("notice.pgpSaved");
		expect(await post("/encryption/me%40home.test/delete", { on: "1" }, false)).toBe("notice.pgpDeleted");
		expect(await keys()).toBe(0);
	});
});
