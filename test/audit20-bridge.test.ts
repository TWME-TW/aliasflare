import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayError, MailGatewayClient, type ImapMessageSummary } from "../bridge/src/gateway";
import { attachImapSession } from "../bridge/src/imap";
import { attachPop3Session } from "../bridge/src/pop3";
import { attachSmtpSession } from "../bridge/src/smtp";

/** Regressions for the twentieth security review: the IMAP / POP3 / SMTP bridge. */

/** A client on the other end of the connection. With `reads: false` it never takes an answer. */
function connect(attach: (socket: Duplex) => void, { reads = true } = {}) {
	let out = "";
	let held: (() => void) | null = null;
	let taking = reads;
	const server = new Duplex({
		read() {},
		write(chunk: Buffer, _encoding, done) {
			out += chunk.toString("latin1");
			if (taking) done();
			else held = done;
		},
		final(done) {
			done();
		},
	});
	attach(server);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
	return {
		server,
		output: () => out,
		/** Sends the lines and returns what came back. */
		async say(...lines: string[]) {
			const from = out.length;
			server.push(lines.map((line) => `${line}\r\n`).join(""));
			await settle();
			return out.slice(from);
		},
		async startReading() {
			taking = true;
			held?.();
			await settle();
		},
	};
}

const message = (uid: number, over: Partial<ImapMessageSummary> = {}): ImapMessageSummary =>
	({ id: `mb_${uid}`, uid, flags: [], size: 100 * uid, internalDate: "", createdAt: Date.UTC(2026, 0, uid) / 1000, subject: `Subject ${uid}`, from: `s${uid}@example.org`, fromName: null, to: "shop@a.test", alias: "shop@a.test", snippet: "", reason: null, ...over }) as ImapMessageSummary;

const RAW = "Subject: Hi\r\nFrom: a@example.org\r\nX-Long: 1\r\n 2\r\n\r\nLine one\r\nLine two\r\n";

/** A mailbox whose requests are recorded. */
function mailbox(messages: ImapMessageSummary[]) {
	const calls: string[] = [];
	const box = { messages, uidnext: Math.max(0, ...messages.map((item) => item.uid)) + 1 };
	const gateway = {
		status: async () => ({ ok: true, username: "u", mailboxEnabled: true, protocols: { imap: true, pop3: true, smtp: true } }),
		imapFolders: async () => (calls.push("folders"), [{ name: "INBOX", specialUse: null, uidvalidity: 1, uidnext: box.uidnext, exists: box.messages.length, unseen: 0 }]),
		imapFolderState: async () => (calls.push("state"), { uidnext: box.uidnext }),
		imapMessages: async () => (calls.push("list"), { folder: "INBOX", uidvalidity: 1, uidnext: box.uidnext, messages: box.messages.map((item) => ({ ...item })) }),
		imapRaw: async (_creds: unknown, id: string, headersOnly?: boolean) => (calls.push(`raw ${id}${headersOnly ? " headers" : ""}`), Buffer.from(headersOnly ? RAW.slice(0, RAW.indexOf("\r\n\r\n") + 4) : RAW)),
		imapFlags: async (_creds: unknown, id: string, change: Record<string, string[]>) => (calls.push(`flags ${id} ${JSON.stringify(change)}`), change.add ?? change.set ?? []),
		imapFlagsBatch: async (_creds: unknown, ids: string[], change: Record<string, string[]>) => (calls.push(`flags ${ids}`), Object.fromEntries(ids.map((id) => [id, change.add ?? change.set ?? []]))),
		imapMoveBatch: async (_creds: unknown, ids: string[]) => {
			calls.push(`move ${ids}`);
			box.messages = box.messages.filter((item) => !ids.includes(item.id));
			return ids;
		},
		imapExpunge: async () => {
			const gone = box.messages.filter((item) => item.flags.includes("\\Deleted"));
			box.messages = box.messages.filter((item) => !gone.includes(item));
			calls.push(`expunge ${gone.length}`);
			return gone.map((item) => item.uid);
		},
	};
	return { box, calls, gateway: gateway as unknown as MailGatewayClient };
}

async function open(messages: ImapMessageSummary[], command = "SELECT") {
	const made = mailbox(messages);
	const client = connect((socket) => attachImapSession(socket, { gateway: made.gateway, allowPlaintextAuth: true }));
	await client.say("a LOGIN u p");
	await client.say(`b ${command} INBOX`);
	made.calls.length = 0;
	return { ...made, ...client };
}

afterEach(() => vi.useRealTimers());

describe("a client that sends commands and does not read the answers", () => {
	it.each([
		["IMAP", attachImapSession, "a CAPABILITY"],
		["POP3", attachPop3Session, "CAPA"],
		["SMTP", attachSmtpSession, "EHLO x"],
	] as const)("is not served more until it does, before it logs in (%s)", async (_name, attach, command) => {
		const { gateway } = mailbox([]);
		const client = connect((socket) => (attach as typeof attachImapSession)(socket, { gateway, allowPlaintextAuth: true }), { reads: false });
		for (let i = 0; i < 40; i += 1) await client.say(...Array.from({ length: 50 }, () => command));
		// What waits to be sent stays near the stream's own limit, not at 2,000 answers.
		expect(client.server.writableLength).toBeLessThan(client.server.writableHighWaterMark + 4096);
		client.server.destroy();
	});

	it("goes on once it reads", async () => {
		const { gateway } = mailbox([]);
		const client = connect((socket) => attachImapSession(socket, { gateway, allowPlaintextAuth: true }), { reads: false });
		await client.say("a1 CAPABILITY", "a2 NOOP");
		await client.startReading();
		expect(client.output()).toContain("a2 OK NOOP completed");
	});
});

describe("before logging in", () => {
	it("nothing longer than a command line is kept", async () => {
		const { gateway } = mailbox([]);
		const client = connect((socket) => attachImapSession(socket, { gateway, allowPlaintextAuth: true }));
		client.server.push(`a LOGIN {200000+}\r\n${"x".repeat(100_000)}`);
		await client.say("");
		expect(client.output()).toContain("* BYE Line too long");
	});

	it.each([
		["IMAP", attachImapSession, () => `a LOGIN u ${"x".repeat(1000)}`],
		["POP3", attachPop3Session, () => `USER ${"x".repeat(1000)}`],
		["SMTP", attachSmtpSession, () => `NOOP ${"x".repeat(1000)}`],
	] as const)("the lines that wait behind a login being checked count too (%s)", async (name, attach, line) => {
		let checks = 0;
		const gateway = { status: () => ((checks += 1), new Promise(() => undefined)) } as unknown as MailGatewayClient;
		const client = connect((socket) => attach(socket, { gateway, allowPlaintextAuth: true }));
		client.server.on("error", () => undefined);
		await client.say(...{ IMAP: ["a LOGIN u p"], POP3: ["USER u", "PASS p"], SMTP: [`AUTH PLAIN ${btoa("\0u\0p")}`] }[name]);
		expect(checks).toBe(1);
		for (let i = 0; i < 40; i += 1) await client.server.push(`${line()}\r\n`);
		await client.say();
		expect(client.server.destroyed).toBe(false);
		for (let i = 0; i < 40; i += 1) if (!client.server.destroyed) client.server.push(`${line()}\r\n`);
		await client.say();
		expect(client.output()).toMatch(/Line too long/);
		expect(client.server.destroyed).toBe(true);
	});

	it.each([
		["IMAP", attachImapSession, (i: number) => [`a${i} LOGIN u wrong`]],
		["POP3", attachPop3Session, () => ["USER u", "PASS wrong"]],
		["SMTP", attachSmtpSession, () => [`AUTH PLAIN ${btoa("\0u\0wrong")}`]],
	] as const)("the connection ends after five wrong passwords (%s)", async (_name, attach, attempt) => {
		const status = vi.fn(async () => {
			throw new GatewayError(401, "Invalid credentials");
		});
		const client = connect((socket) => (attach as typeof attachImapSession)(socket, { gateway: { status } as unknown as MailGatewayClient, allowPlaintextAuth: true }));
		for (let i = 0; i < 8; i += 1) if (client.server.writable) await client.say(...attempt(i));
		expect(status).toHaveBeenCalledTimes(5);
		expect(client.server.writable).toBe(false);
	});
});

describe("IMAP message numbers", () => {
	const five = () => [1, 2, 3, 4, 5].map((uid) => message(uid));

	it("are kept right: what went elsewhere is announced before what is new", async () => {
		const session = await open(five());
		session.box.messages = [message(1), message(3), message(5, { flags: ["\\Seen"] }), message(6)];
		session.box.uidnext = 7;
		const out = await session.say("c NOOP");
		expect(out.split("\r\n").filter(Boolean)).toEqual(["* 4 EXPUNGE", "* 2 EXPUNGE", "* 4 EXISTS", "* 3 FETCH (UID 5 FLAGS (\\Seen))", "c OK NOOP completed"]);
	});

	it("after a move and an expunge, the last first", async () => {
		const session = await open(five());
		expect(await session.say("c MOVE 2,4 Trash")).toBe("* 4 EXPUNGE\r\n* 2 EXPUNGE\r\nc OK MOVE completed\r\n");
		expect(session.calls).toEqual(["move mb_2,mb_4", "list"]);
		// Nothing moves when the folder is the same one.
		expect(await session.say("d MOVE 1 INBOX")).toBe("d OK MOVE completed\r\n");
		const many = await open(Array.from({ length: 501 }, (_, i) => message(i + 1, { flags: ["\\Deleted"] })));
		const out = await many.say("c EXPUNGE");
		expect(out.split("\r\n").slice(0, 501)).toEqual(Array.from({ length: 501 }, (_, i) => `* ${501 - i} EXPUNGE`));
	});

	it("while idle, with a light look each time and a full one now and then", async () => {
		const session = await open(five());
		vi.useFakeTimers();
		session.server.push("c IDLE\r\n");
		await vi.advanceTimersByTimeAsync(9 * 60_000 + 100);
		expect(session.calls).toEqual(Array(9).fill("state"));
		session.box.messages = five().slice(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(session.calls.slice(9)).toEqual(["folders", "list"]);
		expect(session.output()).toContain("* 1 EXPUNGE");
	});
});

describe("the end of a session", () => {
	it("nothing sent behind LOGOUT runs", async () => {
		const { calls, gateway } = mailbox([message(1), message(2)]);
		const client = connect((socket) => attachImapSession(socket, { gateway, allowPlaintextAuth: true }));
		await client.say("a LOGIN u p", "b SELECT INBOX");
		await client.say("c LOGOUT", "d STORE 1:2 +FLAGS (\\Deleted)", "e EXPUNGE");
		expect(client.output()).toContain("c OK LOGOUT completed");
		expect(calls).toEqual(["list"]);
	});

	const pop3 = async (over: object, ...lines: string[]) => {
		const gateway = { status: async () => ({ protocols: { pop3: true } }), pop3Messages: async () => [1, 2].map((id) => ({ id: `m${id}`, uidl: `m${id}`, size: 1 })), ...over } as unknown as MailGatewayClient;
		const client = connect((socket) => attachPop3Session(socket, { gateway, allowPlaintextAuth: true }));
		await client.say("USER u", "PASS p");
		return client.say(...lines);
	};

	it("POP3 says when messages could not be deleted", async () => {
		const asked: string[][] = [];
		const pop3DeleteBatch = async (_creds: unknown, ids: string[]) => void asked.push(ids);
		expect(await pop3({ pop3DeleteBatch }, "DELE 1", "DELE 2", "QUIT")).toMatch(/\+OK aliasflare POP3 signing off\r\n$/);
		expect(asked).toEqual([["m1", "m2"]]);
		expect(await pop3({ pop3DeleteBatch: async () => Promise.reject(new GatewayError(500, "no")) }, "DELE 1", "QUIT")).toMatch(/-ERR some deleted messages not removed\r\n$/);
	});

	it("a dot behind a lone CR in a message does not end it", async () => {
		expect(await pop3({ pop3Raw: async () => Buffer.from("a\r.\r\n+OK 1 octets\r\n") }, "RETR 1")).toBe("+OK 19 octets\r\na\r..\r\n+OK 1 octets\r\n.\r\n");
	});
});

describe("IMAP SEARCH", () => {
	const listed = [
		message(1, { flags: ["\\Seen", "\\Deleted"], subject: "Invoice (May)" }),
		message(2, { flags: ["\\Seen"], from: "bob@store.test", fromName: "Bob" }),
		message(3, { flags: ["\\Flagged", "$Work"], snippet: "Your parcel" }),
		message(4),
	];
	it.each([
		["ALL", "1 2 3 4"],
		["NOT DELETED", "2 3 4"],
		["UNDELETED SEEN", "2"],
		["OR SEEN FLAGGED", "1 2 3"],
		["NOT (OR SEEN FLAGGED)", "4"],
		["(UNSEEN UNFLAGGED)", "4"],
		["2:3", "2 3"],
		["UID 3:* UNSEEN", "3 4"],
		["KEYWORD $Work", "3"],
		["LARGER 200", "3 4"],
		["SINCE 2-Jan-2026 BEFORE 4-Jan-2026", "2 3"],
		["ON 2-Jan-2026", "2"],
		['FROM "bob"', "2"],
		['SUBJECT "invoice (may)"', "1"],
		["TEXT parcel", "3"],
		["CHARSET UTF-8 HEADER Subject invoice", "1"],
		["RECENT", ""],
	])("%s", async (query, found) => {
		const session = await open(listed);
		expect(await session.say(`c SEARCH ${query}`)).toBe(`* SEARCH${found ? ` ${found}` : ""}\r\nc OK SEARCH completed\r\n`);
	});

	describe("for a Message-ID, which mail apps look up right after saving a draft or a sent message", () => {
		const carrying = async (count: number, holder: number) => {
			const session = await open(Array.from({ length: count }, (_, i) => message(i + 1)));
			(session.gateway as unknown as { imapRaw: unknown }).imapRaw = async (_creds: unknown, id: string, headersOnly: boolean) => {
				session.calls.push(`raw ${id}${headersOnly ? " headers" : ""}`);
				return Buffer.from(`Subject: x\r\nReferences: <Draft.1@app>\r\nMessage-ID: ${id === `mb_${holder}` ? "\r\n <Draft.1@app>" : `<${id}@else>`}\r\n\r\n`);
			};
			return session;
		};

		it("finds it, the newest first", async () => {
			const session = await carrying(60, 59);
			expect(await session.say('c UID SEARCH UNDELETED HEADER Message-ID "<draft.1@app>"')).toBe("* SEARCH 59\r\nc OK SEARCH completed\r\n");
			expect(session.calls).toEqual(["raw mb_60 headers", "raw mb_59 headers"]);
			expect(await (await carrying(3, 2)).say("c SEARCH NOT HEADER Message-ID <Draft.1@app>")).toContain("* SEARCH 1 3\r\n");
		});

		it("says there is none only when it looked at all of them", async () => {
			expect(await (await carrying(3, 99)).say("c SEARCH HEADER MESSAGE-ID <Draft.1@app>")).toBe("* SEARCH\r\nc OK SEARCH completed\r\n");
			const many = await carrying(60, 2);
			expect(await many.say("c SEARCH HEADER MESSAGE-ID <Draft.1@app>")).toMatch(/^c BAD Not among the newest 50/);
			expect(many.calls).toHaveLength(50);
			expect(await many.say(`d SEARCH ${[1, 2, 3, 4, 5].map((i) => `HEADER Message-ID <mb_${61 - i}@else>`).join(" ")}`)).toMatch(/^d BAD Too many/);
		});

		it("also one just saved to the open folder", async () => {
			const session = await open([message(1)]);
			(session.gateway as unknown as { imapAppend: unknown }).imapAppend = async () => (session.box.messages.push(message(2)), (session.box.uidnext = 3), { id: "mb_2", uid: 2 });
			session.server.push("c APPEND INBOX {5+}\r\nabcde\r\n");
			expect(await session.say()).toContain("* 2 EXISTS\r\nc OK APPEND completed\r\n");
			expect(await session.say("d UID SEARCH 2")).toContain("* SEARCH 2\r\n");
		});
	});

	it("refuses what it does not know, rather than answer another question", async () => {
		const session = await open(listed);
		for (const query of ["MODSEQ 5", "NOT", "OR SEEN", "(SEEN", "HEADER X-Spam yes", "BEFORE yesterday", "", "TEXT {5}", "NOT ".repeat(60) + "SEEN"]) {
			const out = await session.say(`c SEARCH ${query}`);
			expect(out, query).toMatch(/^(?:\+ [^\r]*\r\n)?c BAD /);
			expect(out).not.toContain("* SEARCH");
			await session.say("");
		}
	});
});

describe("IMAP FETCH and STORE", () => {
	it("reads only the headers when only those are asked for", async () => {
		const session = await open([message(1)]);
		const out = await session.say('c FETCH 1 (UID BODY.PEEK[HEADER.FIELDS ("Subject" X-Long)])');
		expect(session.calls).toEqual(["raw mb_1 headers"]);
		expect(out).toBe("* 1 FETCH (UID 1 BODY[HEADER.FIELDS (Subject X-Long)] {30}\r\nSubject: Hi\r\nX-Long: 1\r\n 2\r\n\r\n)\r\nc OK FETCH completed\r\n");
		expect(await session.say("d FETCH 1 BODY.PEEK[HEADER.FIELDS.NOT (Subject X-Long)]")).toContain("From: a@example.org\r\n\r\n)");
	});

	it("answers RFC822.HEADER and RFC822.TEXT with that part, and only TEXT marks the message seen", async () => {
		const session = await open([message(1)]);
		expect(await session.say("c FETCH 1 RFC822.HEADER")).not.toContain("Line one");
		expect(session.calls.filter((call) => call.startsWith("flags"))).toEqual([]);
		const text = await session.say("d FETCH 1 RFC822.TEXT");
		expect(text).toContain("RFC822.TEXT {20}\r\nLine one\r\nLine two\r\n)");
		expect(text).toContain("FLAGS (\\Seen)");
		expect(session.calls).toContain('flags mb_1 {"add":["\\\\Seen"]}');
	});

	it("sends the piece asked for, and does not download the message again for the next", async () => {
		const session = await open([message(1)], "EXAMINE");
		expect(await session.say("c UID FETCH 1 BODY[]<0.10>")).toContain("BODY[]<0> {10}\r\nSubject: H)");
		expect(await session.say("d UID FETCH 1 BODY[]<10.4>")).toContain("BODY[]<10> {4}\r\ni\r\nF)");
		expect(await session.say("e UID FETCH 1 BODY[]<9999.4>")).toContain("BODY[]<9999> {0}\r\n)");
		expect(session.calls).toEqual(["raw mb_1"]);
	});

	it("stops when the client is gone", async () => {
		const session = await open(Array.from({ length: 50 }, (_, i) => message(i + 1)));
		session.server.push("c FETCH 1:* BODY.PEEK[]\r\n");
		session.server.destroy();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(session.calls.length).toBeLessThan(3);
	});

	it("refuses a STORE it does not know instead of clearing the flags", async () => {
		const session = await open([message(1, { flags: ["\\Seen"] })]);
		expect(await session.say("c STORE 1 +X-GM-LABELS (Work)")).toMatch(/^c BAD /);
		expect(await session.say("d STORE 1 FLAGS")).toMatch(/^d BAD /);
		expect(session.calls).toEqual([]);
		expect(await session.say("e STORE 1 +FLAGS.SILENT (\\Flagged)")).toBe("e OK STORE completed\r\n");
	});

	it("does not offer UIDPLUS, whose UID EXPUNGE it does not have", async () => {
		const session = await open([]);
		expect(await session.say("c CAPABILITY")).not.toContain("UIDPLUS");
	});
});

describe("the bridge's requests", () => {
	const creds = { username: "u", password: "p" };
	const client = (answer: (path: string) => Response) => {
		const paths: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			paths.push(url.pathname.replace(/^.*\/imap/, "/imap") + url.search);
			return answer(url.pathname + url.search);
		});
		return { paths, gateway: new MailGatewayClient("https://alias.test") };
	};
	afterEach(() => vi.unstubAllGlobals());

	it("change, move and delete one message at a time on a Worker that cannot do many", async () => {
		const { paths, gateway } = client((path) => {
			if (/\/messages\/(?:flags|move|delete)$/.test(path)) return Response.json({ error: "Not found" }, { status: 404 });
			const id = /messages\/(m\d)/.exec(path)![1];
			return id === "m2" ? Response.json({ error: "Message not found" }, { status: 404 }) : Response.json({ id, flags: ["\\Seen"] });
		});
		expect(await gateway.imapFlagsBatch(creds, ["m1", "m2", "m3"], { add: ["\\Seen"] })).toEqual({ m1: ["\\Seen"], m3: ["\\Seen"] });
		expect(await gateway.imapMoveBatch(creds, ["m1", "m2", "m3"], "Trash")).toEqual(["m1", "m3"]);
		await gateway.pop3DeleteBatch(creds, ["m1", "m2", "m3"]);
		expect(paths.filter((path) => path.includes("/pop3/")).map((path) => path.replace(/^.*\/pop3/, ""))).toEqual(["/messages/delete", "/messages/m1", "/messages/m2", "/messages/m3"]);
		// Any other failure is one: nothing is done twice.
		const broken = client(() => Response.json({ error: "no" }, { status: 500 }));
		await expect(broken.gateway.imapMoveBatch(creds, ["m1", "m3"], "Trash")).rejects.toThrow();
		expect(broken.paths).toHaveLength(1);
	});

	it("go on until every message is expunged or deleted, however few the Worker does at a time", async () => {
		const left = Array.from({ length: 60 }, (_, i) => `m${i}`);
		const { paths, gateway } = client((path) => {
			const done = left.splice(0, 25);
			return Response.json(path.endsWith("/expunge") ? { expunged: done.map((_, i) => i + 1), more: left.length > 0 } : { deleted: done });
		});
		expect(await gateway.imapExpunge(creds, "Trash")).toHaveLength(60);
		expect(paths).toHaveLength(3);
		left.push(...Array.from({ length: 60 }, (_, i) => `m${i}`));
		await gateway.pop3DeleteBatch(creds, [...left, "gone"]);
		expect(left).toEqual([]);
		// The last request asks for "gone" alone, which nobody can delete: that ends it.
		expect(paths).toHaveLength(7);
		// A Worker from before says nothing of more.
		let calls = 0;
		const old = client(() => Response.json({ expunged: Array.from({ length: (calls += 1) === 1 ? 500 : 3 }, (_, i) => i) }));
		expect(await old.gateway.imapExpunge(creds, "Trash")).toHaveLength(503);
		expect(old.paths).toHaveLength(2);
	});

	it("fall back to the folder list on a Worker without the light route", async () => {
		const { gateway } = client((path) => (path.endsWith("/state") ? Response.json({ error: "Not found" }, { status: 404 }) : Response.json({ folders: [{ name: "INBOX", uidnext: 9, exists: 4 }] })));
		expect(await gateway.imapFolderState(creds, "INBOX")).toMatchObject({ uidnext: 9, exists: 4 });
	});
});
