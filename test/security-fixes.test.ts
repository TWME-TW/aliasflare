import net from "node:net";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { MailGatewayClient } from "../bridge/src/gateway";
import { attachImapSession, createImapServer } from "../bridge/src/imap";
import { loadConfig, saveConfig } from "../src/config";
import { app, attachmentContentType } from "../src/index";
import { prepareD1BlobPut } from "../src/storage";
import { testDb } from "./helpers/d1";
import { signIn, TEST_SECRET } from "./helpers/session";
import { quiet } from "./helpers/quiet";

const ORIGIN = "https://alias.test";

function imapPair() {
	const c2s = new PassThrough();
	const s2c = new PassThrough();
	const server = new Duplex({
		read() {},
		write(chunk, enc, cb) {
			s2c.write(chunk, enc, cb);
		},
	});
	c2s.on("data", (d) => server.push(d));
	let out = "";
	s2c.on("data", (d) => (out += d.toString()));
	return { server, send: (text: string) => c2s.write(text), output: () => out };
}

function fakeGateway(calls: string[]): MailGatewayClient {
	return {
		status: async () => ({ ok: true, protocols: { imap: true, pop3: true, smtp: true } }),
		imapFolders: async () => [{ name: "INBOX", specialUse: null, uidvalidity: 1, uidnext: 3, exists: 2, unseen: 0 }],
		imapMessages: async () => ({ messages: [{ id: "m1", uid: 1, flags: [], size: 1 }, { id: "m2", uid: 2, flags: [], size: 1 }], uidnext: 3 }),
		imapFlags: async (_c: unknown, id: string) => {
			calls.push(`flags ${id}`);
			return ["\\Deleted"];
		},
		imapExpunge: async () => {
			calls.push("expunge");
			return [];
		},
		imapAppend: async () => {
			calls.push("append");
			return { id: "m3", uid: 3 };
		},
	} as unknown as MailGatewayClient;
}

// A message someone else wrote, which happens to hold IMAP commands.
const HOSTILE = "Subject: hi\r\n\r\nz1 STORE 1:* +FLAGS (\\Deleted)\r\nz2 EXPUNGE\r\nz3 LOGOUT\r\n";

describe("IMAP Bridge: a refused LITERAL+ literal", () => {
	const start = async (login: boolean) => {
		const calls: string[] = [];
		const pair = imapPair();
		attachImapSession(pair.server, { gateway: fakeGateway(calls), allowPlaintextAuth: true }, false);
		if (login) pair.send("a1 LOGIN user afm_secret\r\na2 SELECT INBOX\r\n");
		await quiet(() => pair.output().length);
		return { ...pair, calls };
	};
	const expectSkipped = ({ calls, output, server }: Awaited<ReturnType<typeof start>>, answer: string) => {
		expect(calls).toEqual([]);
		expect(output()).toContain(answer);
		expect(output()).not.toMatch(/^z\d /m);
		// The connection goes on with the command after the message.
		expect(output()).toContain("b1 OK CAPABILITY completed");
		expect(server.destroyed).toBe(false);
	};

	it("is skipped when the message is too large", async () => {
		const session = await start(true);
		const size = 10 * 1024 * 1024 + 1;
		const message = HOSTILE + "x".repeat(size - 2 * HOSTILE.length) + HOSTILE;
		session.send(`a3 APPEND Sent {${size}+}\r\n`);
		for (let i = 0; i < size; i += 1_000_003) session.send(message.slice(i, i + 1_000_003));
		session.send("\r\nb1 CAPABILITY\r\n");
		await quiet(() => session.output().length);
		expectSkipped(session, "a3 NO Message size invalid or too large");
	});

	it("is skipped before login, however the bytes arrive", async () => {
		const session = await start(false);
		for (const char of `a3 APPEND Sent {${HOSTILE.length}+}\r\n${HOSTILE}\r\nb1 CAPABILITY\r\n`) session.send(char);
		await quiet(() => session.output().length);
		expectSkipped(session, "a3 NO Authentication required");
	});

	it("is skipped when empty, and when the command goes on with more literals", async () => {
		const empty = await start(true);
		empty.send("a3 APPEND Sent {0+}\r\n\r\nb1 CAPABILITY\r\n");
		await quiet(() => empty.output().length);
		expectSkipped(empty, "a3 NO Message size invalid or too large");
		const folder = await start(true);
		folder.send(`a3 STATUS {5+}\r\nINBOX {${HOSTILE.length}+}\r\n${HOSTILE} (MESSAGES)\r\nb1 CAPABILITY\r\n`);
		await quiet(() => folder.output().length);
		expectSkipped(folder, "a3 ");
	});

	it("still takes an accepted LITERAL+ APPEND and the commands after it", async () => {
		const { server, send, output, calls } = await start(true);
		send(`a3 APPEND Sent {${HOSTILE.length}+}\r\n${HOSTILE}\r\nb1 CAPABILITY\r\n`);
		await quiet(() => output().length);
		expect(calls).toEqual(["append"]);
		expect(output()).toContain("a3 OK APPEND completed");
		expect(output()).toContain("b1 OK CAPABILITY completed");
		expect(server.destroyed).toBe(false);
	});

	it("runs nothing that was queued once it cuts a flooding connection", async () => {
		const { server, send, output, calls } = await start(true);
		send("z1 STORE 1:* +FLAGS (\\Deleted)\r\n".repeat(200));
		await quiet(() => output().length);
		expect(output()).toContain("* BYE Too many queued commands");
		expect(server.destroyed).toBe(true);
		expect(calls).toEqual([]);
	});

	it("gives a connection 2 minutes to log in, and 31 after that", async () => {
		const server = createImapServer({ gateway: fakeGateway([]), allowPlaintextAuth: true });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const accepted = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
		const client = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
		try {
			const socket = await accepted;
			expect(socket.timeout).toBe(2 * 60_000);
			const loggedIn = new Promise<void>((resolve) => client.on("data", (d) => String(d).includes("LOGIN completed") && resolve()));
			client.write("a1 LOGIN user afm_secret\r\n");
			await loggedIn;
			expect(socket.timeout).toBe(31 * 60_000);
		} finally {
			client.destroy();
			server.close();
		}
	});
});

describe("attachment Content-Type", () => {
	it.each([
		"text/javascript",
		"application/x-javascript",
		"text/x-javascript",
		"text/jscript",
		"text/livescript",
		"text/javascript1.5",
		"application/x-ecmascript",
		"text/css",
		"text/xsl",
		"application/rss+xml",
		"image/svg+xml",
		"text/html",
		"multipart/x-mixed-replace",
		"application/wasm",
	])("serves %s as octet-stream", (type) => {
		expect(attachmentContentType(type)).toBe("application/octet-stream");
	});

	it("keeps passive types", () => {
		expect(attachmentContentType("application/pdf")).toBe("application/pdf");
		expect(attachmentContentType("IMAGE/PNG; name=x.png")).toBe("image/png");
	});

	it("is what the download answers with, sandboxed", async () => {
		const db = testDb();
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		await saveConfig(db, { siteOrigin: ORIGIN });
		const part = (type: string, name: string) => `--b\r\nContent-Type: ${type}\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\nalert(1)\r\n`;
		const raw = `From: a@example.com\r\nTo: b@example.com\r\nSubject: s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${part("application/x-javascript", "a.js")}${part("application/pdf", "b.pdf")}--b--\r\n`;
		await db.prepare("INSERT INTO mailbox_messages (id, folder, uid, storage_kind, created_at, updated_at) VALUES ('m1', 'INBOX', 1, 'd1', 1, 1)").run();
		await (await prepareD1BlobPut(db, "m1", new TextEncoder().encode(raw))).statement.run();
		const get = async (index: number) =>
			app.fetch(new Request(`${ORIGIN}/mailbox/m1/attachment/${index}`, { headers: { cookie: await signIn(db, TEST_SECRET) } }), env);
		const script = await get(0);
		expect(script.status).toBe(200);
		expect(await script.text()).toContain("alert(1)");
		expect(script.headers.get("Content-Type")).toBe("application/octet-stream");
		expect(script.headers.get("Content-Disposition")).toMatch(/^attachment; filename="a.js"/);
		expect(script.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
		expect(script.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
		expect((await get(1)).headers.get("Content-Type")).toBe("application/pdf");
	});
});

describe("S3 mailbox storage", () => {
	async function setup() {
		const db = testDb();
		const env = { DB: db, SIGNING_SECRET: TEST_SECRET } as unknown as Env;
		await saveConfig(db, {
			siteOrigin: ORIGIN,
			mailboxS3Endpoint: "https://s3.example.com",
			mailboxS3Bucket: "mail-copies",
			mailboxS3AccessKeyId: "AKIDEXAMPLE",
			mailboxS3SecretAccessKey: "stored-s3-secret",
		});
		const save = async (fields: Record<string, string>, verified: boolean) => {
			const response = await app.fetch(
				new Request(`${ORIGIN}/connection`, {
					method: "POST",
					headers: { cookie: await signIn(db, TEST_SECRET, { verified }), Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams(fields).toString(),
				}),
				env,
			);
			return new URL(response.headers.get("location") ?? "/", ORIGIN).searchParams.get("notice") ?? "";
		};
		return { env, save };
	}

	it.each([
		["the endpoint", { mailboxS3Endpoint: "https://s3.attacker.example.org" }],
		["the bucket", { mailboxS3Bucket: "attacker-bucket" }],
		// Whoever's key signs the upload, the mail would go to the new place.
		["both, with a key of its own", { mailboxS3Endpoint: "https://s3.attacker.example.org", mailboxS3Bucket: "b", mailboxS3AccessKeyId: "OTHER", mailboxS3SecretAccessKey: "typed" }],
	])("needs a recent passkey confirmation to change %s", async (_name, fields) => {
		const { env, save } = await setup();
		const before = await loadConfig(env);
		expect(await save(fields, false)).toBe("notice.reauth");
		expect((await loadConfig(env)).mailboxS3).toEqual(before.mailboxS3);
		expect(await save(fields, true)).toBe("notice.connectionSaved");
		expect((await loadConfig(env)).mailboxS3).not.toEqual(before.mailboxS3);
	});

	it("needs it to turn S3 on, and cannot be split into clearing and setting", async () => {
		const { save } = await setup();
		expect(await save({ mailboxS3Endpoint: "", mailboxS3Bucket: "" }, false)).toBe("notice.connectionSaved");
		expect(await save({ mailboxS3Endpoint: "https://s3.attacker.example.org" }, false)).toBe("notice.reauth");
		expect(await save({ mailboxS3Bucket: "attacker-bucket" }, false)).toBe("notice.reauth");
	});

	it("saves an unchanged form, a new key or a new prefix without asking", async () => {
		const { save } = await setup();
		const same = { mailboxS3Endpoint: "https://s3.example.com/", mailboxS3Bucket: "mail-copies" };
		expect(await save(same, false)).toBe("notice.connectionSaved");
		expect(await save({ ...same, mailboxS3SecretAccessKey: "rotated", mailboxS3Prefix: "mail/" }, false)).toBe("notice.connectionSaved");
	});
});
