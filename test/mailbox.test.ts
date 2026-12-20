import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/apikeys";
import { CATCH_ALL_NOTE } from "../src/db";
import worker, { app } from "../src/index";
import { cleanupMailbox, emptyMailboxFolder, LOCAL_MAILBOX_ADDRESS, makeSnippet, readMailboxRaw, storeMailboxMessage } from "../src/mailbox";
import { aliasSourceOf } from "../src/forward";
import { callWebhooks, createRule, listRules, runRules } from "../src/rules";
import { loadSettings, saveSettings } from "../src/settings";
import { translator } from "../src/i18n";
import { rulesPage } from "../src/ui";
import { signS3Request, testS3Connection } from "../src/storage";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";

let db: D1Database;
let env: Env;
let key: string;
let sent: unknown[];
let failSend = false;

const ORIGIN = "https://alias.test";

const apiCall = async (path: string, method = "GET", body?: unknown) => {
	const response = await app.fetch(
		new Request(`${ORIGIN}/api${path}`, {
			method,
			headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
		env,
	);
	return { status: response.status, response, json: response.headers.get("content-type")?.includes("json") ? ((await response.json()) as any) : null };
};

async function deliver(to: string, opts: { from?: string; subject?: string; text?: string; html?: string; extraHeaders?: string[] } = {}) {
	const from = opts.from ?? "bob@store.test";
	const raw = [
		`From: Bob <${from}>`,
		`To: ${to}`,
		`Subject: ${opts.subject ?? "Hello"}`,
		`Message-ID: <${crypto.randomUUID()}@x>`,
		...(opts.extraHeaders ?? []),
		"MIME-Version: 1.0",
		...(opts.html
			? ["Content-Type: text/html; charset=UTF-8", "", opts.html]
			: ["Content-Type: text/plain; charset=UTF-8", "", opts.text ?? "Sample body text"]),
	].join("\r\n");
	let rejected: string | null = null;
	try {
		await worker.email!(
			{
				to,
				from,
				headers: new Headers({ From: from, To: to, Subject: opts.subject ?? "Hello" }),
				raw: new Response(raw).body,
				rawSize: raw.length,
				setReject: (why: string) => void (rejected = why),
				forward: async () => undefined,
			} as never,
			env,
		);
	} catch {
		// Expected when forwarding fails (500 retry throw).
	}
	return rejected;
}

beforeEach(async () => {
	db = testDb();
	sent = [];
	failSend = false;
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: {
			send: async (message: unknown) => {
				if (failSend) throw new Error("upstream mailbox full");
				sent.push(message);
				return { messageId: `<s${sent.length}@test>` };
			},
		},
	} as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), addyApi: true, aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	await db.prepare("INSERT INTO config (key, value) VALUES ('siteOrigin', ?)").bind(ORIGIN).run();
	({ key } = await createApiKey(db, "addy-app", "apps"));
});

afterEach(() => vi.unstubAllGlobals());

describe("built-in mailbox default capture of skipped and failed messages", () => {
	it("captures skipped (alias off, promotions, blocklist, rule block) and failed deliveries by default", async () => {
		// 1. Disabled alias -> stored in Skipped
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('off@a.test', 1, 'u1', 'none', 0, 1, 1)")
			.run();
		await deliver("off@a.test", { subject: "When off" });

		// 2. Promotional email on no_promotions alias -> stored in Skipped
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('promo@a.test', 2, 'u2', 'no_promotions', 1, 1, 1)")
			.run();
		await deliver("promo@a.test", { subject: "Sale!", extraHeaders: ["List-Unsubscribe: <https://x.test/u>"] });

		// 3. Blocklisted sender -> stored in Skipped
		await db.prepare("INSERT INTO blocklist (id, kind, value, created_at) VALUES ('bl_1', 'domain', 'spam.test', 1)").run();
		await deliver("shop@a.test", { from: "bad@spam.test", subject: "Spam offer" });

		// 4. Failed delivery -> stored in Failed and downloadable / resendable via addy.io API
		failSend = true;
		await deliver("shop@a.test", { subject: "Important receipt", text: "Receipt #99" });

		const skipped = await db.prepare("SELECT subject, reason, storage_kind FROM mailbox_messages WHERE folder = 'Skipped' ORDER BY uid ASC").all();
		expect(skipped.results).toHaveLength(3);
		expect(skipped.results.map((r: any) => r.reason)).toEqual(["alias_off", "promotions", "blocked_sender"]);
		expect(skipped.results.every((r: any) => r.storage_kind === "d1")).toBe(true);

		const failedList = await apiCall("/v1/failed-deliveries");
		expect(failedList.status).toBe(200);
		expect(failedList.json.data).toHaveLength(1);
		const failedId = failedList.json.data[0].id;
		expect(failedList.json.data[0]).toMatchObject({ is_stored: true, resent: false, recipient_email: "me@home.test" });

		// Download .eml from addy.io API
		const dl = await apiCall(`/v1/failed-deliveries/${failedId}/download`);
		expect(dl.status).toBe(200);
		expect(dl.response.headers.get("content-type")).toBe("message/rfc822");
		expect(await dl.response.text()).toContain("Receipt #99");

		// Fix upstream and resend via addy.io API
		failSend = false;
		const resent = await apiCall(`/v1/failed-deliveries/${failedId}/resend`, "POST");
		expect(resent.status).toBe(200);
		expect(sent).toHaveLength(1);
		expect((await apiCall(`/v1/failed-deliveries/${failedId}`)).json.data.resent).toBe(true);
	});

	it("stores direct local-mailbox aliases and rule store/quarantine actions without external forwarding", async () => {
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, destination, created_at, updated_at) VALUES ('local@a.test', 10, 'u10', 'all', 1, ?, 1, 1)")
			.bind(LOCAL_MAILBOX_ADDRESS)
			.run();
		await deliver("local@a.test", { subject: "Direct local inbox" });
		expect(sent).toHaveLength(0);

		await apiCall("/v1/rules", "POST", {
			name: "Quarantine ads",
			conditions: [{ type: "subject", match: "contains", values: ["newsletter"] }],
			actions: [{ type: "quarantine" }],
		});
		await deliver("shop@a.test", { subject: "Weekly newsletter" });
		expect(sent).toHaveLength(0);

		const inbox = await db.prepare("SELECT subject, folder FROM mailbox_messages ORDER BY folder").all();
		expect(inbox.results).toEqual([
			{ subject: "Direct local inbox", folder: "INBOX" },
			{ subject: "Weekly newsletter", folder: "Skipped" },
		]);
	});
});

describe("R2, S3-compatible object storage, and D1 fallback", () => {
	it("prefers R2 binding when present and deletes blobs on cleanup", async () => {
		const r2Store = new Map<string, Uint8Array>();
		(env as any).MAILBOX_BUCKET = {
			put: async (k: string, v: Uint8Array) => void r2Store.set(k, v),
			get: async (k: string) => (r2Store.has(k) ? { arrayBuffer: async () => r2Store.get(k)!.slice().buffer } : null),
			delete: async (k: string) => void r2Store.delete(k),
		};
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('off@a.test', 1, 'u1', 'none', 0, 1, 1)")
			.run();
		await deliver("off@a.test", { subject: "Stored in R2", text: "Hello R2" });
		expect(r2Store.size).toBe(1);
		const row = (await db.prepare("SELECT * FROM mailbox_messages").first()) as any;
		expect(row.storage_kind).toBe("r2");
		const raw = await readMailboxRaw(env, { mailboxS3: { endpoint: "", bucket: "", region: "auto", accessKeyId: "", secretAccessKey: "", pathStyle: true, prefix: "" } } as any, row);
		expect(new TextDecoder().decode(raw!)).toContain("Hello R2");

		// Retention cleanup deletes both DB row and R2 object.
		const settings = await loadSettings(db);
		const removed = await cleanupMailbox(env, { mailboxS3: { endpoint: "", bucket: "", region: "auto", accessKeyId: "", secretAccessKey: "", pathStyle: true, prefix: "" } } as any, settings, row.created_at + 40 * 86400);
		expect(removed).toBe(1);
		expect(r2Store.size).toBe(0);
	});

	it("signs and round-trips S3-compatible requests (B2 / S3 / MinIO / R2 S3 API)", async () => {
		const s3Store = new Map<string, Uint8Array>();
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (method === "PUT") {
				s3Store.set(url, new Uint8Array(init?.body as Uint8Array));
				return new Response(null, { status: 200 });
			}
			if (method === "GET") {
				const found = s3Store.get(url);
				return found ? new Response(found as BodyInit, { status: 200 }) : new Response("Not Found", { status: 404 });
			}
			if (method === "DELETE") {
				s3Store.delete(url);
				return new Response(null, { status: 204 });
			}
			return new Response("bad", { status: 405 });
		});

		const s3 = {
			endpoint: "https://s3.us-west-004.backblazeb2.com",
			bucket: "my-mail",
			region: "us-west-004",
			accessKeyId: "AKIAEXAMPLE",
			secretAccessKey: "SECRETKEYEXAMPLE",
			pathStyle: true,
			prefix: "aliasflare/",
		};
		const signed = await signS3Request({ method: "PUT", s3, key: "aliasflare/raw/test.eml", body: new TextEncoder().encode("hi") });
		expect(signed.url).toBe("https://s3.us-west-004.backblazeb2.com/my-mail/aliasflare/raw/test.eml");
		expect(signed.headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-west-004\/s3\/aws4_request/);

		const probe = await testS3Connection(s3);
		expect(probe.ok).toBe(true);

		// Configure S3 on config table and verify mailbox stores & reads via S3.
		await db.batch([
			db.prepare("INSERT INTO config (key, value) VALUES ('mailboxS3Endpoint', ?)").bind(s3.endpoint),
			db.prepare("INSERT INTO config (key, value) VALUES ('mailboxS3Bucket', ?)").bind(s3.bucket),
			db.prepare("INSERT INTO config (key, value) VALUES ('mailboxS3Region', ?)").bind(s3.region),
			db.prepare("INSERT INTO config (key, value) VALUES ('mailboxS3AccessKeyId', ?)").bind(s3.accessKeyId),
			db.prepare("INSERT INTO config (key, value) VALUES ('mailboxS3SecretAccessKey', ?)").bind(s3.secretAccessKey),
		]);
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('off@a.test', 1, 'u1', 'none', 0, 1, 1)")
			.run();
		await deliver("off@a.test", { subject: "Stored in B2", text: "Hello S3" });
		const row = (await db.prepare("SELECT storage_kind, storage_key FROM mailbox_messages").first()) as any;
		expect(row.storage_kind).toBe("s3");
		expect(row.storage_key).toMatch(/^aliasflare\/raw\/mb_/);
		expect(s3Store.size).toBe(1);
	});
});

describe("dashboard Webmail UI, sandboxed HTML preview & compose", () => {
	it("renders mailbox list, structured search, sandboxed HTML iframe, and composes from alias", async () => {
		const cookie = await signIn(db);
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('off@a.test', 1, 'u1', 'none', 0, 1, 1), ('shop@a.test', 2, 'u2', 'all', 1, 1, 1)")
			.run();
		await deliver("off@a.test", {
			subject: "HTML Test",
			html: '<base href="https://evil.test/"><meta http-equiv="refresh" content="0; url=https://evil.test/"><META content="a>b" http-equiv=Refresh><p>Hello</p><script>alert(1)</script>',
		});

		const listRes = await app.fetch(new Request(`${ORIGIN}/mailbox?folder=Skipped&q=subject:HTML+is:unread`, { headers: { cookie } }), env);
		expect(listRes.status).toBe(200);
		expect(await listRes.text()).toContain("HTML Test");

		const msg = (await db.prepare("SELECT id FROM mailbox_messages").first<{ id: string }>())!;
		const detailRes = await app.fetch(new Request(`${ORIGIN}/mailbox/${msg.id}`, { headers: { cookie } }), env);
		const detailHtml = await detailRes.text();
		expect(detailHtml).toContain(`src="/mailbox/${msg.id}/html"`);
		expect(detailHtml).toContain('sandbox=""');

		const iframeRes = await app.fetch(new Request(`${ORIGIN}/mailbox/${msg.id}/html`, { headers: { cookie } }), env);
		const iframeHtml = await iframeRes.text();
		expect(iframeRes.headers.get("content-security-policy")).toContain("default-src 'none'");
		// The sandbox directive keeps the preview self-contained even outside the sandboxed iframe.
		expect(iframeRes.headers.get("content-security-policy")).toContain("sandbox");
		// The preview is framed by the detail page: SAMEORIGIN must survive the global middleware.
		expect(iframeRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
		// A meta-refresh or <base> must not be able to navigate the preview to a phishing page.
		expect(iframeHtml).not.toMatch(/<meta[^>]+http-equiv\s*=\s*["']?refresh/i);
		expect(iframeHtml).not.toMatch(/<base\b/i);
		expect(iframeHtml).toContain("Hello");

		// Compose & send from alias -> stored in Sent.
		const composeRes = await app.fetch(
			new Request(`${ORIGIN}/mailbox/compose`, {
				method: "POST",
				headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ from: "shop@a.test", to: "friend@outside.test", subject: "Hi from webmail", text: "Body here" }),
			}),
			env,
		);
		expect(composeRes.status).toBe(302);
		expect(sent).toHaveLength(1);
		const sentRow = await db.prepare("SELECT folder, subject FROM mailbox_messages WHERE folder = 'Sent'").first();
		expect(sentRow).toEqual({ folder: "Sent", subject: "Hi from webmail" });
	});
});

describe("compose from a new address", () => {
	it("creates the alias on an alias domain, and refuses other domains and deleted aliases", async () => {
		const cookie = await signIn(db);
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at, deleted_at) VALUES ('gone@a.test', 1, 'u1', 'all', 1, 1, 1, 5)")
			.run();
		const post = (from: string) =>
			app.fetch(
				new Request(`${ORIGIN}/mailbox/compose`, {
					method: "POST",
					headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ from, to: "friend@outside.test", subject: "Hi", text: "Body" }),
				}),
				env,
			);
		const count = async (address: string) => (await db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE address = ?").bind(address).first<{ n: number }>())!.n;

		await post("brand-new@other.test");
		await post("gone@a.test");
		expect(await count("brand-new@other.test")).toBe(0);
		expect((await db.prepare("SELECT deleted_at FROM aliases WHERE address = 'gone@a.test'").first<{ deleted_at: number }>())!.deleted_at).toBe(5);

		await post("Fresh@A.test");
		expect(await count("fresh@a.test")).toBe(1);
	});
});

describe("mailbox page size", () => {
	it("lists 50 messages by default, honours ?per= from the allowed sizes, and keeps it in the links", async () => {
		const cookie = await signIn(db);
		await db.batch(
			Array.from({ length: 60 }, (_, i) =>
				db
					.prepare("INSERT INTO mailbox_messages (id, folder, uid, subject, created_at, updated_at) VALUES (?, 'INBOX', ?, ?, ?, ?)")
					.bind(`m${i}`, i + 1, `Subject ${i}`, 1000 + i, 1000 + i),
			),
		);
		const list = async (qs: string) => (await (await app.fetch(new Request(`${ORIGIN}/mailbox?folder=INBOX${qs}`, { headers: { cookie } }), env)).text());
		const rows = (page: string) => (page.match(/href="\/mailbox\/m\d+"/g) ?? []).length;

		const def = await list("");
		expect(rows(def)).toBe(50);
		expect(def).toContain('<option value="50" selected>');
		expect(def).toContain("&amp;page=2");

		const small = await list("&per=25");
		expect(rows(small)).toBe(25);
		expect(small).toContain("&amp;per=25&amp;page=2");

		expect(rows(await list("&per=100"))).toBe(60);
		// A size that is not offered falls back to the default.
		expect(rows(await list("&per=7"))).toBe(50);
	});
});

describe("compose recipient search", () => {
	it("suggests the people the aliases have mail with, newest first, with the alias each knows", async () => {
		const cookie = await signIn(db);
		await db.batch([
			db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)"),
			db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at, deleted_at) VALUES ('gone@a.test', 2, 'u2', 'all', 1, 1, 1, 5)"),
			db.prepare("INSERT INTO contacts (id, alias_address, email, name, reverse_local, created_at, last_forward_at) VALUES ('c1', 'shop@a.test', 'alice@x.test', 'Alice Wonder', 'r1', 1, 100)"),
			db.prepare("INSERT INTO contacts (id, alias_address, email, name, reverse_local, created_at, last_forward_at) VALUES ('c2', 'shop@a.test', 'bob@x.test', 'Bob', 'r2', 1, 200)"),
			db.prepare("INSERT INTO contacts (id, alias_address, email, name, reverse_local, created_at, blocked) VALUES ('c3', 'shop@a.test', 'spam@x.test', 'Spammer', 'r3', 1, 1)"),
			db.prepare("INSERT INTO contacts (id, alias_address, email, name, reverse_local, created_at) VALUES ('c4', 'gone@a.test', 'old@x.test', 'Old', 'r4', 1)"),
		]);
		const search = async (q: string) =>
			((await (await app.fetch(new Request(`${ORIGIN}/mailbox/recipients?q=${encodeURIComponent(q)}`, { headers: { cookie } }), env)).json()) as any).recipients;

		expect(await search("")).toEqual([
			{ email: "bob@x.test", name: "Bob", alias: "shop@a.test" },
			{ email: "alice@x.test", name: "Alice Wonder", alias: "shop@a.test" },
		]);
		expect((await search("wonder")).map((r: any) => r.email)).toEqual(["alice@x.test"]);
		expect(await search("%")).toEqual([]);

		// Signed out, nothing is listed.
		expect((await app.fetch(new Request(`${ORIGIN}/mailbox/recipients?q=a`), env)).status).not.toBe(200);

		const page = await (await app.fetch(new Request(`${ORIGIN}/mailbox/compose`, { headers: { cookie } }), env)).text();
		expect(page).toContain('list="composeToList"');
		expect(page).toContain('data-recipient-search="/mailbox/recipients"');
		expect(page).toContain('list="composeFromList"');
		expect(page).toContain('<option value="shop@a.test"></option>');

		// From searches every alias on address, name or note; deleted aliases are left out.
		await db.prepare("UPDATE aliases SET note = 'Online shopping' WHERE address = 'shop@a.test'").run();
		const senders = async (q: string) =>
			((await (await app.fetch(new Request(`${ORIGIN}/mailbox/senders?q=${encodeURIComponent(q)}`, { headers: { cookie } }), env)).json()) as any).aliases;
		expect(await senders("shopping")).toEqual([{ email: "shop@a.test", name: "Online shopping" }]);
		expect(await senders("gone")).toEqual([]);
		expect(await senders("_")).toEqual([]);
	});
});

describe("emptying a large folder", () => {
	it("removes every message, its D1 blob and its R2 object, in grouped statements", async () => {
		const r2Deleted: string[] = [];
		const bucketEnv = { ...env, MAILBOX_BUCKET: { delete: async (keys: string | string[]) => void r2Deleted.push(...[keys].flat()) } } as unknown as Env;
		const rows: D1PreparedStatement[] = [];
		for (let i = 0; i < 1200; i += 1) {
			const r2 = i % 2 === 0;
			rows.push(
				db
					.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, storage_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)")
					.bind(`m${i}`, i < 1100 ? "Trash" : "INBOX", i + 1, r2 ? "r2" : "d1", r2 ? `k${i}` : null),
			);
			if (!r2) rows.push(db.prepare("INSERT INTO mailbox_blobs (message_id, raw_base64, stored_bytes) VALUES (?, 'x', 1)").bind(`m${i}`));
		}
		await db.batch(rows);
		const prepared = vi.spyOn(db, "prepare");

		expect(await emptyMailboxFolder(bucketEnv, { workersPlan: "paid" } as never, "Trash")).toBe(1100);
		expect(r2Deleted).toHaveLength(550);
		expect(await db.prepare("SELECT folder, COUNT(*) AS n FROM mailbox_messages GROUP BY folder").all()).toMatchObject({ results: [{ folder: "INBOX", n: 100 }] });
		expect((await db.prepare("SELECT COUNT(*) AS n FROM mailbox_blobs").first<{ n: number }>())!.n).toBe(50);
		// 3 selects and 22 grouped deletes, far from one request's D1 query limit.
		expect(prepared.mock.calls.length).toBeLessThan(40);
	});
});

describe("mailbox layout with long URLs", () => {
	it("constrains the subject column, snippet, and detail header without inline styles", async () => {
		const cookie = await signIn(db);
		const longUrl = `https://track.example.com/click?token=${"a".repeat(160)}`;
		await db
			.prepare(
				"INSERT INTO mailbox_messages (id, folder, uid, alias_address, from_address, subject, snippet, reason_detail, created_at, updated_at) VALUES ('m_url', 'Failed', 1, 'shop@a.test', 'noreply@track.example.com', ?, ?, ?, 1000, 1000)",
			)
			.bind(`Check ${longUrl}`, `Open ${longUrl}`, `550 see ${longUrl}`)
			.run();

		const listHtml = await (await app.fetch(new Request(`${ORIGIN}/mailbox`, { headers: { cookie } }), env)).text();
		expect(listHtml).toContain('<table class="rt mailbox mt12">');
		expect(listHtml).toContain('<td class="mb-subject"');
		expect(listHtml).toContain('<div class="mb-subj">');
		expect(listHtml).toContain('class="mb-subj-link"');
		expect(listHtml).toContain('class="pill mb-reason bad"');
		expect(listHtml).toContain('<div class="muted mb-snippet">');
		expect(listHtml).not.toMatch(/<style|style="/);

		const detailHtml = await (await app.fetch(new Request(`${ORIGIN}/mailbox/m_url`, { headers: { cookie } }), env)).text();
		expect(detailHtml).toContain('<h2 class="mb-detail-subject">');
		expect(detailHtml).toContain('<p class="help mb-detail-meta">');
		expect(detailHtml).toContain('<p class="muted mb-detail-snippet">');
		expect(detailHtml).not.toMatch(/<style|style="/);

		const css = await (await app.fetch(new Request(`${ORIGIN}/assets/app.css`), env)).text();
		expect(css).toContain("table.mailbox { table-layout:fixed; width:100%; }");
		expect(css).toContain(".mb-snippet { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }");
		expect(css).toContain(".mb-subj-link { min-width:0; max-width:100%; overflow-wrap:anywhere;");
		expect(css).toContain("table.rt.mailbox td.mb-subject > .mb-subj");
	});
});

describe("makeSnippet linear HTML stripping", () => {
	it("strips style, script, comments, and tags cleanly without shifting indices on Unicode", () => {
		expect(makeSnippet("  Hello \n\t world  ", "<p>Ignored</p>")).toBe("Hello world");
		expect(makeSnippet("   \n\t  ", "<style>body { color: red; }</style><!-- note --><p>Hello <b>world</b></p><script>alert(1)</script>")).toBe(
			"Hello world",
		);
		expect(makeSnippet(null, "<p>\u0130stanbul</p><STYLE type='text/css'>a{}</STYLE  ><p>After</p>")).toBe("\u0130stanbul After");
		expect(makeSnippet(null, "<stylesheet>Keep me</stylesheet>")).toBe("Keep me");
	});

	it("handles large adversarial unclosed HTML inputs in linear time without backtracking", async () => {
		const payloads = [
			"<style ".repeat(40_000),
			"<script ".repeat(35_000),
			"<".repeat(256_000),
			"<!--".repeat(64_000),
			"<STYLE ".repeat(40_000) + "</STYLE><p>Tail</p>",
		];
		const started = performance.now();
		for (const html of payloads) {
			const snippet = makeSnippet(null, html);
			expect(snippet.length).toBeLessThanOrEqual(300);
		}
		expect(performance.now() - started).toBeLessThan(250);

		// End-to-end inbound HTML-only mail with unclosed <style repeats to a disabled alias
		await db
			.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('off@a.test', 1, 'u1', 'none', 0, 1, 1)")
			.run();
		const mailStart = performance.now();
		await deliver("off@a.test", { subject: "Adversarial HTML", html: "<style ".repeat(20_000) });
		expect(performance.now() - mailStart).toBeLessThan(500);
		const stored = await db.prepare("SELECT subject, snippet FROM mailbox_messages WHERE folder = 'Skipped'").first<{ subject: string; snippet: string }>();
		expect(stored).toEqual({ subject: "Adversarial HTML", snippet: "" });
	});
});

describe("quota eviction protection, webhook rate limiting, and per-sender catch-all cap", () => {
	it("never evicts INBOX or Sent messages when evict_oldest quota is filled by Skipped mail", async () => {
		const settings = {
			...(await loadSettings(db)),
			mailboxEnabled: true,
			mailboxQuotaMb: 1,
			mailboxQuotaPolicy: "evict_oldest" as const,
			mailboxMaxMessageKb: 2048,
		};
		const config = { workersPlan: "paid" as const, mailboxS3: { endpoint: "", bucket: "", region: "auto", accessKeyId: "", secretAccessKey: "", pathStyle: true, prefix: "" } } as any;
		const body = new TextEncoder().encode("From: a@x.test\r\nTo: shop@a.test\r\nSubject: Big\r\n\r\n" + "X".repeat(600 * 1024));

		// Seed an INBOX message (~600 KB) and a Trash message (~300 KB).
		const inboxMsg = await storeMailboxMessage(env, config, settings, { folder: "INBOX", subject: "Important INBOX", raw: body });
		const trashBody = new TextEncoder().encode("From: a@x.test\r\nTo: shop@a.test\r\nSubject: Trash\r\n\r\n" + "Y".repeat(300 * 1024));
		const trashMsg = await storeMailboxMessage(env, config, settings, { folder: "Trash", subject: "Old Trash", raw: trashBody });
		expect(inboxMsg?.storage_kind).toBe("d1");
		expect(trashMsg?.storage_kind).toBe("d1");

		// Incoming Skipped message (~600 KB) exceeds 1 MB quota: Trash is evicted, INBOX survives,
		// and since remaining INBOX (600 KB) + Skipped (600 KB) > 1 MB, Skipped falls back to headers_only.
		const skippedMsg = await storeMailboxMessage(env, config, settings, { folder: "Skipped", subject: "Spam flood", raw: body });
		expect(skippedMsg?.storage_kind).toBe("headers_only");
		const remaining = await db.prepare("SELECT id, folder FROM mailbox_messages ORDER BY folder").all<{ id: string; folder: string }>();
		expect(remaining.results.map((r) => r.id)).toContain(inboxMsg!.id);
		expect(remaining.results.map((r) => r.id)).not.toContain(trashMsg!.id);
	});

	it("deduplicates rule webhooks per message and rate-limits bursts per target", async () => {
		let calls = 0;
		vi.stubGlobal("fetch", async () => {
			calls += 1;
			return new Response("ok", { status: 200 });
		});
		const url = `https://hooks.example.com/unique-${crypto.randomUUID()}`;
		// The same call twice in one message is made only once.
		await callWebhooks(TEST_SECRET, [{ rule: "r1", url }, { rule: "r1", url }], { alias: "a@a.test", sender: "s@x.test", subject: "hi" });
		expect(calls).toBe(1);

		// Past the limit in Settings, calls are skipped.
		for (let i = 0; i < 35; i += 1) {
			await callWebhooks(TEST_SECRET, [{ rule: "r1", url }], { alias: "a@a.test", sender: "s@x.test", subject: `hi ${i}` }, [], 30);
		}
		expect(calls).toBe(30);
		// 0 is no limit.
		await callWebhooks(TEST_SECRET, [{ rule: "r1", url }], { alias: "a@a.test", sender: "s@x.test", subject: "hi" }, [], 0);
		expect(calls).toBe(31);
	});

	it("applies the webhook limit from Settings to forwarded mail", async () => {
		const hook = `https://hooks.example.com/limit-${crypto.randomUUID()}`;
		let calls = 0;
		vi.stubGlobal("fetch", async (url: string) => {
			if (String(url) === hook) calls += 1;
			return new Response("ok");
		});
		await createRule(db, { name: "Hook", operator: "AND", conditions: [{ type: "subject", match: "contains", values: ["hi"] }], actions: [{ type: "webhook", value: hook }], forwards: true, replies: false, sends: false, active: true });
		await saveSettings(db, { ...(await loadSettings(db)), webhooksPerMinute: 2 });
		for (let i = 0; i < 4; i += 1) await deliver("shop@a.test", { subject: `hi ${i}` });
		expect(calls).toBe(2);
		await saveSettings(db, { ...(await loadSettings(db)), webhooksPerMinute: 3 });
		for (let i = 0; i < 4; i += 1) await deliver("shop@a.test", { subject: `hi again ${i}` });
		expect(calls).toBe(3);
	});

	it("calls a webhook once for each rule when several rules share its URL", async () => {
		const rules: string[] = [];
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			rules.push(JSON.parse(init.body as string).rule);
			return new Response("ok");
		});
		const url = `https://hooks.example.com/shared-${crypto.randomUUID()}`;
		await callWebhooks(TEST_SECRET, [{ rule: "r1", url }, { rule: "r2", url }], { alias: "a@a.test", sender: "s@x.test", subject: "hi" });
		expect(rules.sort()).toEqual(["r1", "r2"]);
	});

	it("keeps storing new INBOX mail at the quota by evicting the oldest, Trash first", async () => {
		const settings = { ...(await loadSettings(db)), mailboxEnabled: true, mailboxQuotaMb: 1, mailboxQuotaPolicy: "evict_oldest" as const, mailboxMaxMessageKb: 2048 };
		const config = { workersPlan: "paid" as const, mailboxS3: { endpoint: "", bucket: "", region: "auto", accessKeyId: "", secretAccessKey: "", pathStyle: true, prefix: "" } } as any;
		const body = (kb: number) => new TextEncoder().encode("From: a@x.test\r\nTo: shop@a.test\r\nSubject: Big\r\n\r\n" + "X".repeat(kb * 1024));
		const store = (folder: "INBOX" | "Trash" | "Skipped", kb: number, quotaMb = 1) => storeMailboxMessage(env, config, { ...settings, mailboxQuotaMb: quotaMb }, { folder, subject: folder, raw: body(kb) });
		const ids = async () => (await db.prepare("SELECT id FROM mailbox_messages").all<{ id: string }>()).results.map((row) => row.id);

		const old = await store("INBOX", 600);
		const trash = await store("Trash", 300);
		const second = await store("INBOX", 300);
		expect(second?.storage_kind).toBe("d1");
		expect(await ids()).toEqual(expect.arrayContaining([old!.id, second!.id]));
		expect(await ids()).not.toContain(trash!.id);

		// Nothing disposable is left: the oldest INBOX message makes room.
		const third = await store("INBOX", 600);
		expect(third?.storage_kind).toBe("d1");
		expect(await ids()).not.toContain(old!.id);

		// Far over the quota, as after lowering it: still evicts, rather than refusing for good.
		await db.prepare("DELETE FROM mailbox_messages").run();
		const trashed = [await store("Trash", 700, 10), await store("Trash", 700, 10), await store("Trash", 700, 10)];
		expect((await store("INBOX", 600))?.storage_kind).toBe("d1");
		expect(await ids()).not.toContain(trashed[0]!.id);

		// A message larger than the whole quota evicts nothing.
		const before = await ids();
		expect((await store("INBOX", 1100))?.storage_kind).toBe("headers_only");
		expect(await ids()).toEqual(expect.arrayContaining(before));
	});

	it("counts new aliases against the verified envelope sender, whatever the From header says", async () => {
		const pass = (domain: string) => `mx.cloudflare.net; dkim=none; spf=pass (mx.cloudflare.net: domain of b@${domain} designates 192.0.2.1 as permitted sender) smtp.mailfrom=b@${domain}`;
		expect(aliasSourceOf("b@x.test", pass("x.test"))).toBe("x.test");
		expect(aliasSourceOf("b@gmail.test", pass("x.test"))).toBe("?");
		expect(aliasSourceOf("b@gmail.test", "mx.cloudflare.net; spf=fail smtp.mailfrom=b@gmail.test")).toBe("?");
		// A second header, or another server's verdict, is the sender's own writing.
		expect(aliasSourceOf("b@gmail.test", "mx.cloudflare.net; spf=none, mx.cloudflare.net; spf=pass smtp.mailfrom=b@gmail.test")).toBe("?");
		expect(aliasSourceOf("b@gmail.test", "evil.test; spf=pass smtp.mailfrom=b@gmail.test")).toBe("?gmail.test");
		expect(aliasSourceOf("b@x.test", null)).toBe("?x.test");
		expect(aliasSourceOf("", pass("x.test"))).toBe("?");

		const mail = async (to: string, envelope: string, from: string, auth: string) => {
			const raw = `Authentication-Results: ${auth}\r\nFrom: <${from}>\r\nTo: ${to}\r\nSubject: Hi\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nHi`;
			let rejected: string | null = null;
			await worker.email!(
				{
					to,
					from: envelope,
					headers: new Headers({ From: from, To: to, Subject: "Hi", "Authentication-Results": auth }),
					raw: new Response(raw).body,
					rawSize: raw.length,
					setReject: (why: string) => void (rejected = why),
					forward: async () => undefined,
				} as never,
				env,
			);
			return rejected;
		};
		await saveSettings(db, { ...(await loadSettings(db)), newAliasesPerSender: 50 });
		// One sender, a different From each time, half of them naming gmail.test.
		let accepted = 0;
		for (let i = 0; i < 60; i += 1) {
			if ((await mail(`r${i}@a.test`, "b@evil.test", i % 2 ? `x${i}@gmail.test` : `x@other${i}.test`, pass("evil.test"))) === null) accepted += 1;
		}
		expect(accepted).toBe(50);
		// The domain it named is not held to account for it.
		expect(await mail("real@a.test", "b@gmail.test", "b@gmail.test", pass("gmail.test"))).toBeNull();

		// Both limits come from Settings: raised, or 0 for none.
		const next = (to: string) => mail(to, "b@evil.test", "b@evil.test", pass("evil.test"));
		const limits = async (newAliasesPerDay: number, newAliasesPerSender: number) => saveSettings(db, { ...(await loadSettings(db)), newAliasesPerDay, newAliasesPerSender });
		await limits(1000, 51);
		expect(await next("s1@a.test")).toBeNull();
		expect(await next("s2@a.test")).not.toBeNull();
		await limits(52, 0);
		expect(await next("s3@a.test")).not.toBeNull();
		// Aliases SMTP made have an allowance of their own.
		await db.prepare("UPDATE aliases SET auto_source = 'smtp' WHERE address = 's1@a.test'").run();
		expect(await next("s3@a.test")).toBeNull();
		await limits(0, 0);
		expect(await next("s4@a.test")).toBeNull();
	});

	it("never applies a rule whose stored regex cannot be run, and says so on the Rules page", async () => {
		const condition = { type: "subject" as const, match: "does not match regex" as const, values: [".*invoice.*"] };
		const rule = await createRule(db, { name: "Invoices only", operator: "OR", conditions: [condition], actions: [{ type: "block", value: "true" }], forwards: true, replies: false, sends: false, active: true });
		const run = async (subject: string) => (await runRules(db, "forwards", { sender: "b@x.test", subject, alias: "s@a.test" })).block;
		expect(await run("Your invoice 42")).toBeUndefined();
		expect(await run("Sale")).toBe("Invoices only");

		await db.prepare("UPDATE rules SET conditions = ? WHERE id = ?").bind(JSON.stringify([{ ...condition, values: ["(?=invoice)"] }]), rule.id).run();
		expect(await run("Your invoice 42")).toBeUndefined();
		expect(await run("Sale")).toBeUndefined();
		const [stored] = await listRules(db);
		expect(String(rulesPage(translator("en"), { rules: [stored!] }))).toContain("not supported");
		expect(String(rulesPage(translator("en"), { rules: [rule] }))).not.toContain("not supported");
	});

	it("enforces a per-sender-domain daily cap on catch-all alias creation so one sender cannot exhaust the site quota", async () => {
		const ts = Math.floor(Date.now() / 1000);
		const stmts: D1PreparedStatement[] = [];
		for (let i = 0; i < 50; i += 1) {
			const addr = `rand${i}@a.test`;
			stmts.push(
				db
					.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, note, auto_source, created_at, updated_at) VALUES (?, ?, ?, 'all', 1, ?, 'spammer.test', ?, ?)")
					.bind(addr, 500 + i, `uc_${i}`, CATCH_ALL_NOTE, ts, ts),
			);
		}
		await db.batch(stmts);
		await saveSettings(db, { ...(await loadSettings(db)), newAliasesPerSender: 50 });

		// 51st catch-all address from spammer.test is rejected (per-sender-domain cap reached).
		const spfPass = (addr: string) => [`Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=${addr}`];
		const rejected = await deliver("brandnew1@a.test", { from: "bot99@spammer.test", subject: "Flood", extraHeaders: spfPass("bot99@spammer.test") });
		expect(rejected).toBe("This address does not exist");

		// A different SPF-verified sender domain can still create a catch-all alias.
		const allowed = await deliver("brandnew2@a.test", { from: "legit@friendly.test", subject: "Welcome", extraHeaders: spfPass("legit@friendly.test") });
		expect(allowed).toBeNull();
		expect(sent).toHaveLength(1);
	});
});
