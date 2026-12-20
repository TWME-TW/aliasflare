import { beforeEach, describe, expect, it } from "vitest";
import { dmarcVerifiedSender } from "../src/forward";
import worker from "../src/index";
import { loadSettings, saveSettings } from "../src/settings";
import { rawMessage, readLimited } from "../src/streams";
import { testDb } from "./helpers/d1";
import { TEST_SECRET } from "./helpers/session";

const FAIL = "mx.cloudflare.net; spf=pass smtp.mailfrom=x@evil.test; dmarc=fail header.from=vip.test";
const FORGED = "mx.cloudflare.net; spf=pass smtp.mailfrom=x@evil.test; dmarc=pass header.from=vip.test";
let db: D1Database;
let env: Env;
let forwardedTo: string[];
let sent: unknown[];

beforeEach(async () => {
	db = testDb();
	forwardedTo = [];
	sent = [];
	env = { DB: db, SIGNING_SECRET: TEST_SECRET, WORKERS_PLAN: "paid", EMAIL: { send: async (m: unknown) => (sent.push(m), { messageId: `<s${sent.length}@test>` }) } } as unknown as Env;
	await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test", mailboxEnabled: true, imapEnabled: true });
	await db.prepare("INSERT INTO aliases (address, num_id, uid, forward_mode, forward_enabled, created_at, updated_at) VALUES ('shop@a.test', 1, 'u1', 'all', 1, 1, 1)").run();
});

/** Delivers mail whose raw headers hold `results`, while message.headers shows only `shown` (or nothing). */
async function deliver(input: { to?: string; from?: string; envelope?: string; results: string[]; shown?: string; extraHeaders?: string }): Promise<string | null> {
	const { to = "shop@a.test", from = "boss@vip.test", envelope = "x@evil.test", results, shown, extraHeaders = "" } = input;
	const raw = `${results.map((value) => `Authentication-Results: ${value}\r\n`).join("")}${extraHeaders}From: ${from}\r\nTo: ${to}\r\nSubject: Hi\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nHello\r\n`;
	let rejected: string | null = null;
	await worker.email!(
		{
			to,
			from: envelope,
			headers: new Headers({ From: from, To: to, Subject: "Hi", ...(shown ? { "Authentication-Results": shown } : {}) }),
			raw: new Response(raw).body,
			rawSize: raw.length,
			setReject: (why: string) => void (rejected = why),
			forward: async (target: string) => void forwardedTo.push(target),
		} as never,
		env,
	);
	return rejected;
}

describe("Cloudflare's verdict is read from the raw message", () => {
	const note = async () => (await db.prepare("SELECT note FROM aliases WHERE address = 'shop@a.test'").first<{ note: string | null }>())?.note ?? null;
	const rule = (actions: unknown[]) =>
		db.prepare("INSERT INTO rules (id, name, position, operator, conditions, actions, active, forwards, replies, sends, created_at, updated_at) VALUES ('r1', 'VIP', 0, 'AND', ?, ?, 1, 1, 0, 0, 1, 1)")
			.bind(JSON.stringify([{ type: "sender", match: "is exactly", values: ["boss@vip.test"] }]), JSON.stringify(actions)).run();

	it("does not let a pass the sender wrote apply sender rules to mail passed through unchanged", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), forwardMethod: "direct" });
		await rule([{ type: "aliasDescription", value: "from the VIP" }]);
		await deliver({ results: [FAIL, FORGED], shown: FORGED });
		expect(forwardedTo).toEqual(["me@home.test"]);
		expect(await note()).toBeNull();
		// Mail that did pass still gets the rule.
		await deliver({ results: [FORGED] });
		expect(forwardedTo).toHaveLength(2);
		expect(await note()).toBe("from the VIP");
	});

	it("counts a new alias by the raw SPF verdict, not by one the sender wrote", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), createAliasesFromMail: true });
		const spf = (verdict: string) => `mx.cloudflare.net; spf=${verdict} smtp.mailfrom=b@gmail.test`;
		await deliver({ to: "new1@a.test", envelope: "b@gmail.test", results: [spf("fail"), spf("pass")], shown: spf("pass") });
		await deliver({ to: "new2@a.test", envelope: "b@gmail.test", results: [spf("pass")] });
		const { results } = await db.prepare("SELECT address, auto_source FROM aliases WHERE address LIKE 'new%' ORDER BY address").all();
		expect(results).toEqual([{ address: "new1@a.test", auto_source: "?" }, { address: "new2@a.test", auto_source: "gmail.test" }]);
	});

	it("puts oversized headers and missing Cloudflare verdicts into the shared unverified bucket", async () => {
		await saveSettings(db, { ...(await loadSettings(db)), createAliasesFromMail: true, newAliasesPerSender: 2 });
		const pad = `X-Pad: ${"a".repeat(900)}\r\n`.repeat(80);
		expect(await deliver({ to: "pad1@a.test", envelope: "x@fake1.test", results: [], extraHeaders: pad })).toBeNull();
		expect(await deliver({ to: "pad2@a.test", envelope: "x@fake2.test", results: ["other.mx; spf=pass smtp.mailfrom=x@fake2.test"] })).toBeNull();
		// A third unverified sender under a different envelope domain hits the shared "?" cap.
		expect(await deliver({ to: "pad3@a.test", envelope: "x@fake3.test", results: [], extraHeaders: pad })).toBe("This address does not exist");
		const { results } = await db.prepare("SELECT address, auto_source FROM aliases WHERE address LIKE 'pad%' ORDER BY address").all();
		expect(results).toEqual([{ address: "pad1@a.test", auto_source: "?" }, { address: "pad2@a.test", auto_source: "?" }]);
	});

	it("takes inline sends from the owner even when message.headers lacks the verdict, and not from a forger", async () => {
		const to = "shop+bob=store.test@a.test";
		const pass = "mx.cloudflare.net; dmarc=pass header.from=home.test";
		expect(await deliver({ to, from: "me@home.test", envelope: "me@home.test", results: [pass] })).toBeNull();
		expect(sent).toMatchObject([{ to: "bob@store.test" }]);
		sent = [];
		await deliver({ to, from: "me@home.test", results: ["mx.cloudflare.net; dmarc=fail header.from=home.test", pass], shown: pass });
		expect(sent).not.toMatchObject([{ to: "bob@store.test" }]);
	});

	it("has no verified sender without one From header and a complete header section", () => {
		const ar = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=home.test";
		expect(dmarcVerifiedSender(`${ar}\r\nFrom: me@home.test`)).toBe("me@home.test");
		expect(dmarcVerifiedSender(`${ar}\r\nFrom: "Owner"\r\n <me@home.test>`)).toBe("me@home.test");
		expect(dmarcVerifiedSender(`${ar}\r\nFrom: me@home.test\r\nFrom: x@evil.test`)).toBeNull();
		expect(dmarcVerifiedSender(null)).toBeNull();
	});
});

describe("rawMessage", () => {
	const stream = (parts: string[], onPull = () => {}) => {
		const queue = parts.map((part) => new TextEncoder().encode(part));
		return new ReadableStream<Uint8Array>({ pull: (c) => { onPull(); const next = queue.shift(); if (next) c.enqueue(next); else c.close(); } }, { highWaterMark: 0 });
	};

	it("finds the header section across any chunk split, and still gives the whole message", async () => {
		for (const text of ["A: 1\r\nB: 2\r\n\r\nbody\r\n\r\nmore", "A: 1\nB: 2\n\nbody"]) {
			for (let cut = 1; cut < text.length; cut += 1) {
				const source = rawMessage({ raw: stream([text.slice(0, cut), text.slice(cut)]) });
				expect((await source.head())?.split(/\r?\n/)).toEqual(["A: 1", "B: 2"]);
				expect(new TextDecoder().decode((await readLimited(source.body(), 1000))!)).toBe(text);
			}
		}
	});

	it("leaves the body unread, stops looking after 64 KiB, cancels on close, and refuses double body reads", async () => {
		let pulls = 0;
		let cancelled = 0;
		const tracked = (parts: string[]) => {
			const queue = parts.map((part) => new TextEncoder().encode(part));
			return new ReadableStream<Uint8Array>(
				{
					pull: (c) => {
						pulls += 1;
						const next = queue.shift();
						if (next) c.enqueue(next);
						else c.close();
					},
					cancel: () => {
						cancelled += 1;
					},
				},
				{ highWaterMark: 0 },
			);
		};
		const s1 = rawMessage({ raw: tracked(["A: 1\r\n\r\n", "x", "y", "z"]) });
		await s1.head();
		expect(pulls).toBe(1);
		await s1.cancel();
		expect(cancelled).toBe(1);
		expect(() => s1.body()).toThrow();

		pulls = 0;
		const s2 = rawMessage({ raw: tracked(Array(50).fill("A".repeat(8192))) });
		expect(await s2.head()).toBeNull();
		expect(pulls).toBe(8);
		await s2.cancel();
		expect(cancelled).toBe(2);

		// A direct pass-through cancels the unread body once forwarding finishes.
		await saveSettings(db, { ...(await loadSettings(db)), forwardMethod: "direct" });
		pulls = 0;
		cancelled = 0;
		const directRaw = tracked([
			`Authentication-Results: ${FORGED}\r\nFrom: boss@vip.test\r\nTo: shop@a.test\r\nSubject: Hi\r\nMessage-ID: <c1@x>\r\n\r\n`,
			"body-1",
			"body-2",
		]);
		await worker.email!(
			{
				to: "shop@a.test",
				from: "boss@vip.test",
				headers: new Headers({ From: "boss@vip.test", To: "shop@a.test", Subject: "Hi" }),
				raw: directRaw,
				rawSize: 200,
				setReject: () => undefined,
				forward: async (target: string) => void forwardedTo.push(target),
			} as never,
			env,
		);
		expect(forwardedTo).toEqual(["me@home.test"]);
		expect(pulls).toBe(1);
		expect(cancelled).toBe(1);

		const s3 = rawMessage({ raw: stream(["A: 1\r\n\r\nbody"]) });
		await s3.head();
		expect(new TextDecoder().decode((await readLimited(s3.body(), 1000))!)).toBe("A: 1\r\n\r\nbody");
		expect(() => s3.body()).toThrow();
	});
});
