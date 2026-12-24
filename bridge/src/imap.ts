/**
 * Stateless IMAP4rev1 server (RFC 3501 + MOVE/SPECIAL-USE/IDLE/STARTTLS)
 * backed by aliasflare's Mail Gateway API (/mail-api/v1/imap/*).
 */
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { bodyItem, parseFetchItems } from "./fetch.js";
import { cleanProtocolText, GatewayError, type GatewayCredentials, type ImapMessageSummary, type MailGatewayClient } from "./gateway.js";
import { type ListedMessage, MessageIdNeeded, SearchError, searchMessages } from "./search.js";
import { matchSequenceSet } from "./sequence.js";
import { drained, loginDeadline, loginLimiter, MAX_LOGIN_FAILURES, MAX_PREAUTH_BYTES, PREAUTH_TIMEOUT_MS } from "./session.js";

export { matchSequenceSet };

export type BridgeTlsOptions = {
	cert: Buffer;
	key: Buffer;
};

export type ImapServerOptions = {
	gateway: MailGatewayClient;
	tls?: BridgeTlsOptions;
	allowPlaintextAuth?: boolean;
	/** Milliseconds between lightweight folder-status checks during IMAP IDLE (default 60s, min 15s). */
	idlePollMs?: number;
};

const MAX_IMAP_BUFFER_BYTES = 10 * 1024 * 1024 + 64 * 1024;
/** A command line, literals aside, is never this long. */
const MAX_LINE_BYTES = 64 * 1024;
const MAX_PENDING_IMAP_COMMANDS = 128;
/** Messages the Worker lists, and changes or moves, at a time (see its routes), and the most one folder shows. */
const LIST_PAGE = 1000;
const BATCH = 100;
const MAX_LISTED_MESSAGES = 100_000;
/** How many of the newest messages are looked through for a Message-ID, each a request, and for how many of them in one search. */
const MESSAGE_ID_LOOKUPS = 50;
const MAX_MESSAGE_IDS = 4;
const MESSAGE_ID_HEADER = parseFetchItems("BODY.PEEK[HEADER.FIELDS (Message-ID)]").bodies[0]!;
/** While idle, a look at the next UID shows new mail; every so often the whole folder is counted for what was removed elsewhere. */
const IDLE_FULL_CHECK_EVERY = 10;
/** The Worker allows a number of requests a minute for each password: a long FETCH waits its turn. */
const RATE_LIMIT_WAIT_MS = 10_000;
const RATE_LIMIT_TRIES = 7;
/** How long a command works before it says so: some mail apps give up on a silent server after a minute, and start over. */
const KEEP_ALIVE_MS = 15_000;
/** How long one command goes on past messages whose store does not give them out. */
const MAX_LOST_MS = 60_000;
/** How long a connection may be silent after it logged in (RFC 3501 5.4: at least 30 minutes; IDLE clients re-issue within 29). */
const AUTHENTICATED_TIMEOUT_MS = 31 * 60_000;

function quoteImap(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\0]/g, " ")}"`;
}

/** Flags as IMAP atoms only: anything else in one would read as more of the response than a flag. */
export function formatFlags(flags: string[]): string {
	return flags.filter((flag) => flag.length <= 64 && /^\\?[^\s\x00-\x1f\x7f-\uffff(){%*"\\\]]+$/.test(flag)).join(" ");
}

function formatImapDate(epochSec: number): string {
	const d = new Date(epochSec * 1000);
	const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
	const day = String(d.getUTCDate()).padStart(2, " ");
	const mon = months[d.getUTCMonth()];
	const yr = d.getUTCFullYear();
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	const ss = String(d.getUTCSeconds()).padStart(2, "0");
	return `"${day}-${mon}-${yr} ${hh}:${mm}:${ss} +0000"`;
}

function parseAddressTuple(address: string, name?: string | null): string {
	const clean = address.trim();
	const at = clean.indexOf("@");
	const local = at >= 0 ? clean.slice(0, at) : clean;
	const domain = at >= 0 ? clean.slice(at + 1) : "invalid";
	return `((${name ? quoteImap(name) : "NIL"} NIL ${quoteImap(local || "unknown")} ${quoteImap(domain || "invalid")}))`;
}

function buildEnvelope(msg: ImapMessageSummary): string {
	const dateStr = quoteImap(new Date(msg.createdAt * 1000).toUTCString());
	const subject = quoteImap(msg.subject || "");
	const from = parseAddressTuple(msg.from || "unknown@invalid", msg.fromName);
	const to = parseAddressTuple(msg.to || msg.alias || "unknown@invalid");
	const msgId = quoteImap(`<${msg.id}@aliasflare.local>`);
	return `(${dateStr} ${subject} ${from} ${from} ${from} ${to} NIL NIL NIL ${msgId})`;
}

const MAX_DISCARD_LITERAL_BYTES = 100 * 1024 * 1024;
/** RFC 3501 section 9: any printable ASCII except ( ) { % * " \ + */
const IMAP_TAG_PATTERN = /^[^\x00-\x20\x7f-\uffff(){%*"\\+]{1,64}$/;

function tokenizeArgs(rest: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	while (i < rest.length) {
		while (i < rest.length && rest[i] === " ") i += 1;
		if (i >= rest.length) break;
		if (rest[i] === '"') {
			i += 1;
			let val = "";
			while (i < rest.length && rest[i] !== '"') {
				if (rest[i] === "\\" && i + 1 < rest.length) {
					i += 1;
					val += rest[i];
				} else {
					val += rest[i];
				}
				i += 1;
			}
			i += 1; // closing quote
			tokens.push(val);
		} else if (rest[i] === "(") {
			let depth = 0;
			const start = i;
			while (i < rest.length) {
				if (rest[i] === "(") depth += 1;
				else if (rest[i] === ")") {
					depth -= 1;
					if (depth === 0) {
						i += 1;
						break;
					}
				}
				i += 1;
			}
			tokens.push(rest.slice(start, i));
		} else {
			const start = i;
			while (i < rest.length && rest[i] !== " ") i += 1;
			tokens.push(rest.slice(start, i));
		}
	}
	return tokens;
}

function resolveFolderName(raw: string): string {
	const clean = raw.trim();
	if (clean.toUpperCase() === "INBOX") return "INBOX";
	const canonical = ["INBOX", "Skipped", "Failed", "Sent", "Trash"];
	return canonical.find((f) => f.toLowerCase() === clean.toLowerCase()) ?? clean;
}

export function attachImapSession(socket: Duplex, opts: ImapServerOptions, initialSecure = false): void {
	let activeSocket: Duplex = socket;
	let isSecure = initialSecure;
	let creds: GatewayCredentials | null = null;
	let selectedFolder: string | null = null;
	let selectedUidNext = 0;
	let readOnly = false;
	let cachedMessages: ListedMessage[] = [];
	// The message a client reads in pieces (BODY[]<0.65536>), so that each piece is not a download of all of it.
	let openMessage: { id: string; raw: Buffer } | null = null;
	let idleChecks = 0;
	let idleRun = 0;
	let loginFailures = 0;
	let idleTag: string | null = null;
	let idleTimer: ReturnType<typeof setInterval> | null = null;
	let idleInFlight = false;
	let pendingAuthPlainTag: string | null = null;
	let pendingAppend: { tag: string; folder: string; flags: string[]; size: number; remaining: number; chunks: Buffer[] } | null = null;
	let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
	// Accumulate incoming TCP chunks without O(n^2) Buffer.concat on every packet.
	let pendingChunks: Buffer[] = [];
	let pendingBytes = 0;
	let processing = Promise.resolve();
	let pendingCommands = 0;
	let queuedBytes = 0;
	let queuedAppendBytes = 0;
	let paused = false;
	// Raised by STARTTLS: lines that arrived in the clear behind it are dropped, not run under TLS.
	let generation = 0;
	// Set while a line that announced a literal waits for its handler.
	let awaitingLiteral = false;
	// What is left to throw away of a command that was refused with its LITERAL+ literal already on
	// the way: the literal's bytes, then the rest of the command's line.
	let discardBytes = 0;
	let discardLine = false;
	// Set when the bridge cuts the connection or the socket closes/errors: nothing still queued runs.
	let closing = false;
	// When the client last got something, or the command it waits for began.
	let lastSaid = Date.now();
	const idlePollMs = Math.max(15_000, opts.idlePollMs ?? 60_000);
	if (socket instanceof net.Socket) socket.setTimeout(PREAUTH_TIMEOUT_MS, () => socket.destroy());
	loginDeadline(socket, () => !!creds);
	const address = socket instanceof net.Socket ? socket.remoteAddress : undefined;

	const flushChunks = () => {
		if (!pendingChunks.length) return;
		if (buffer.length > 0) pendingChunks.unshift(buffer);
		buffer = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks, buffer.length + pendingBytes);
		pendingChunks = [];
		pendingBytes = 0;
	};

	const clearBuffer = () => {
		buffer = Buffer.alloc(0);
		pendingChunks = [];
		pendingBytes = 0;
		pendingAppend = null;
	};

	const write = (text: string | Buffer) => {
		if (closing || activeSocket.destroyed || !activeSocket.writable) return;
		lastSaid = Date.now();
		activeSocket.write(text);
	};

	const cutOff = (reason: string) => {
		closing = true;
		stopIdle();
		clearBuffer();
		if (!activeSocket.destroyed && activeSocket.writable) {
			const timer = setTimeout(() => activeSocket.destroy(), 1_000);
			timer.unref?.();
			activeSocket.write(`* BYE ${cleanProtocolText(reason)}\r\n`, () => {
				clearTimeout(timer);
				activeSocket.destroy();
			});
		} else {
			activeSocket.destroy();
		}
	};

	const stopIdle = () => {
		if (idleTimer) {
			clearInterval(idleTimer);
			idleTimer = null;
		}
		idleInFlight = false;
		idleTag = null;
	};

	const capabilities = () => {
		const caps = ["IMAP4rev1", "MOVE", "SPECIAL-USE", "IDLE", "LITERAL+"];
		if (!isSecure && !creds && opts.tls) caps.push("STARTTLS");
		if (isSecure || opts.allowPlaintextAuth) caps.push("AUTH=PLAIN");
		else caps.push("LOGINDISABLED");
		return caps.join(" ");
	};

	/** The whole folder, oldest first. The Worker lists 1,000 at a time: the first page alone would hide the newest mail. */
	const loadFolderMessages = async (folder: string) => {
		if (!creds) return null;
		const all: ImapMessageSummary[] = [];
		let sinceUid = 0;
		for (;;) {
			const data = await opts.gateway.imapMessages(creds, folder, sinceUid);
			all.push(...data.messages);
			const lastUid = data.messages[data.messages.length - 1]?.uid ?? 0;
			if (data.messages.length < LIST_PAGE || lastUid <= sinceUid || all.length >= MAX_LISTED_MESSAGES) return { ...data, messages: all };
			sinceUid = lastUid;
		}
	};

	/**
	 * Tells the client which messages are gone, the last first (RFC 3501 7.4.1), and numbers the rest again.
	 * It numbers them by itself from these answers: were one missing, "STORE 5 +FLAGS (\Deleted)" would hit
	 * another message.
	 */
	const announceGone = (gone: (message: ListedMessage) => boolean) => {
		const removed = cachedMessages.filter(gone);
		if (!removed.length) return;
		for (const msg of removed.reverse()) write(`* ${msg.seq} EXPUNGE\r\n`);
		cachedMessages = cachedMessages.filter((msg) => !gone(msg)).map((msg, i) => ({ ...msg, seq: i + 1 }));
	};

	/** Reads the selected folder again and tells the client what is different. */
	const refreshSelected = async (stillWanted: () => boolean = () => true) => {
		const folder = selectedFolder;
		if (!creds || !folder) return;
		const data = await loadFolderMessages(folder);
		if (!data || selectedFolder !== folder || !stillWanted()) return;
		const now = new Map(data.messages.map((m) => [m.uid, m]));
		announceGone((msg) => !now.has(msg.uid));
		const kept = cachedMessages;
		cachedMessages = data.messages.map((m, i) => ({ ...m, seq: i + 1 }));
		selectedUidNext = data.uidnext;
		if (cachedMessages.length > kept.length) write(`* ${cachedMessages.length} EXISTS\r\n`);
		kept.forEach((msg, i) => {
			const nextFlags = now.get(msg.uid)!.flags;
			if (nextFlags.length === msg.flags.length && nextFlags.every((flag, idx) => flag === msg.flags[idx])) return;
			const flags = formatFlags(nextFlags);
			if (flags !== formatFlags(msg.flags)) write(`* ${i + 1} FETCH (UID ${msg.uid} FLAGS (${flags}))\r\n`);
		});
	};

	/** What an idle client is woken for, at the cost of one row most of the time. */
	const syncSelectedIfChanged = async (): Promise<void> => {
		if (!creds || !selectedFolder) return;
		// After DONE nothing may be announced on its own: the next command would count by the old numbers.
		const run = idleRun;
		const stillIdle = () => idleRun === run && !!idleTag;
		idleChecks += 1;
		const thorough = idleChecks % IDLE_FULL_CHECK_EVERY === 0;
		const state = thorough ? (await opts.gateway.imapFolders(creds, selectedFolder)).find((f) => f.name === selectedFolder) : await opts.gateway.imapFolderState(creds, selectedFolder);
		if (!state) return;
		if (!stillIdle() || (state.uidnext === selectedUidNext && (state.exists === undefined || state.exists === cachedMessages.length))) return;
		await refreshSelected(stillIdle);
	};

	/**
	 * Asks again while the Worker says there were too many requests. An app that waits long hears that the command
	 * goes on (RFC 3501 7.1), so this is only for between two answers, never within one.
	 */
	const patiently = async <T>(ask: () => Promise<T>): Promise<T> => {
		for (let tries = 1; ; tries += 1) {
			if (Date.now() - lastSaid >= KEEP_ALIVE_MS) write("* OK Still working\r\n");
			try {
				return await ask();
			} catch (error) {
				if (!(error instanceof GatewayError) || error.status !== 429 || tries >= RATE_LIMIT_TRIES) throw error;
				await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_WAIT_MS));
				// The app left while this waited: what it asked for is not done any more, as it may ask again.
				if (closing || activeSocket.destroyed) throw error;
			}
		}
	};

	/** A message, or at least its headers. */
	const readRaw = async (as: GatewayCredentials, id: string, headersOnly: boolean, inPieces: boolean): Promise<Buffer> => {
		if (openMessage?.id === id) return openMessage.raw;
		openMessage = null;
		const raw = await patiently(() => opts.gateway.imapRaw(as, id, headersOnly));
		if (inPieces && !headersOnly) openMessage = { id, raw };
		return raw;
	};

	/**
	 * Reads one message of several. Null when the Worker has it, but its store does not give it out right now: it
	 * must not keep the others from the app. Asking can take as long as the store may, though, so `lost` adds up
	 * the time, and when no store answers the command ends instead of going through the whole folder.
	 */
	const readOne = async (as: GatewayCredentials, id: string, headersOnly: boolean, inPieces: boolean, lost: { messages: number; ms: number }): Promise<Buffer | null> => {
		const asked = Date.now();
		try {
			return await readRaw(as, id, headersOnly, inPieces);
		} catch (error) {
			lost.messages += 1;
			lost.ms += Date.now() - asked;
			if (!(error instanceof GatewayError) || error.status !== 503 || lost.ms > MAX_LOST_MS) throw error;
			return null;
		}
	};

	/**
	 * Which message has this Message-ID. Mail apps ask right after they saved a draft or a sent message, to
	 * learn its UID, and some save it again when they get no answer. So the newest are looked at first.
	 */
	const findMessageId = async (as: GatewayCredentials, wanted: string): Promise<string | null> => {
		const newest = cachedMessages.slice(-MESSAGE_ID_LOOKUPS).reverse();
		const lost = { messages: 0, ms: 0 };
		for (const msg of newest) {
			if (closing || activeSocket.destroyed) return null;
			const raw = await readOne(as, msg.id, true, false, lost);
			if (!raw) continue;
			const [, value] = bodyItem(MESSAGE_ID_HEADER, raw);
			if (value.toString("latin1").toLowerCase().includes(wanted)) return msg.id;
		}
		// It may be one of these. "Not there" would have some apps save the message again.
		if (lost.messages) throw new GatewayError(503, `${lost.messages} of the messages cannot be read right now`);
		if (newest.length < cachedMessages.length) throw new SearchError(`Not among the newest ${MESSAGE_ID_LOOKUPS} messages, and older ones are not looked through`);
		return null;
	};

	const search = async (as: GatewayCredentials, args: string): Promise<ListedMessage[]> => {
		const byMessageId = new Map<string, string | null>();
		for (;;) {
			try {
				return searchMessages(args, cachedMessages, byMessageId);
			} catch (error) {
				if (!(error instanceof MessageIdNeeded)) throw error;
				if (byMessageId.size >= MAX_MESSAGE_IDS) throw new SearchError("Too many Message-IDs");
				byMessageId.set(error.wanted, await findMessageId(as, error.wanted));
			}
		}
	};

	const handleLine = async (line: string) => {
		lastSaid = Date.now();
		if (idleTag) {
			if (line.trim().toUpperCase() === "DONE") {
				const t = idleTag;
				stopIdle();
				write(`${t} OK IDLE terminated\r\n`);
			}
			return;
		}

		if (pendingAuthPlainTag) {
			const tag = pendingAuthPlainTag;
			pendingAuthPlainTag = null;
			try {
				await completeAuthPlain(tag, line.trim());
			} catch (error) {
				// Without a tagged answer the client would wait for one until it gives up.
				write(`${tag} NO ${error instanceof GatewayError ? cleanProtocolText(error.message) : "Server error"}\r\n`);
			}
			return;
		}

		const firstSpace = line.indexOf(" ");
		if (firstSpace <= 0) return;
		const tag = line.slice(0, firstSpace);
		if (!IMAP_TAG_PATTERN.test(tag)) {
			write("* BAD Invalid command tag\r\n");
			return;
		}
		const remainder = line.slice(firstSpace + 1).trim();
		const cmdSpace = remainder.indexOf(" ");
		const cmd = cleanProtocolText((cmdSpace < 0 ? remainder : remainder.slice(0, cmdSpace)).toUpperCase(), 32);
		const argStr = cmdSpace < 0 ? "" : remainder.slice(cmdSpace + 1).trim();
		if (cmd !== "FETCH" && !/^UID FETCH /i.test(remainder)) openMessage = null;

		try {
			if (cmd === "CAPABILITY") {
				write(`* CAPABILITY ${capabilities()}\r\n${tag} OK CAPABILITY completed\r\n`);
				return;
			}
			if (cmd === "CHECK" && !selectedFolder) {
				write(`${tag} BAD Select a mailbox first\r\n`);
				return;
			}
			if (cmd === "NOOP" || cmd === "CHECK") {
				if (creds && selectedFolder) {
					// An explicit NOOP refreshes fully, so flag changes made elsewhere reach the client;
					// only the IDLE timer uses the lighter counter check.
					await refreshSelected();
				}
				write(`${tag} OK ${cmd} completed\r\n`);
				return;
			}
			if (cmd === "LOGOUT") {
				stopIdle();
				write(`* BYE aliasflare IMAP closing\r\n${tag} OK LOGOUT completed\r\n`);
				// Nothing that was sent behind it runs.
				closing = true;
				activeSocket.end();
				return;
			}
			if (cmd === "STARTTLS") {
				if (isSecure || creds || !opts.tls || !(activeSocket instanceof net.Socket)) {
					write(`${tag} BAD STARTTLS unavailable\r\n`);
					return;
				}
				write(`${tag} OK Begin TLS negotiation now\r\n`);
				const rawSock = activeSocket;
				rawSock.removeAllListeners("data");
				generation += 1;
				paused = false;
				clearBuffer();
				const tlsSock = new tls.TLSSocket(rawSock, { isServer: true, cert: opts.tls.cert, key: opts.tls.key });
				activeSocket = tlsSock;
				isSecure = true;
				bindSocketEvents(tlsSock);
				return;
			}
			if (cmd === "LOGIN") {
				if (!isSecure && !opts.allowPlaintextAuth) {
					write(`${tag} NO [PRIVACYREQUIRED] TLS required for LOGIN\r\n`);
					return;
				}
				const [username, password] = tokenizeArgs(argStr);
				if (!username || !password) {
					loginFailures += 1;
					write(`${tag} BAD Missing username or password\r\n`);
					if (loginFailures >= MAX_LOGIN_FAILURES) cutOff("Too many failed logins");
					return;
				}
				await verifyAndLogin(tag, username, password);
				return;
			}
			if (cmd === "AUTHENTICATE") {
				const args = tokenizeArgs(argStr);
				if ((args[0] ?? "").toUpperCase() !== "PLAIN") {
					write(`${tag} NO Unsupported auth mechanism\r\n`);
					return;
				}
				if (!isSecure && !opts.allowPlaintextAuth) {
					write(`${tag} NO [PRIVACYREQUIRED] TLS required\r\n`);
					return;
				}
				if (args[1]) {
					await completeAuthPlain(tag, args[1]);
				} else {
					pendingAuthPlainTag = tag;
					write("+ \r\n");
				}
				return;
			}

			if (!creds) {
				write(`${tag} NO Authentication required\r\n`);
				return;
			}

			if (cmd === "LIST" || cmd === "LSUB") {
				const [, pattern = "*"] = tokenizeArgs(argStr);
				if (pattern === "") {
					write(`* ${cmd} (\\Noselect) "/" ""\r\n${tag} OK ${cmd} completed\r\n`);
					return;
				}
				const folders = await opts.gateway.imapFolderNames(creds);
				for (const f of folders) {
					if (pattern !== "*" && pattern !== "%" && f.name.toLowerCase() !== pattern.toLowerCase()) continue;
					const attrs = ["\\HasNoChildren"];
					if (f.specialUse) attrs.push(f.specialUse);
					write(`* ${cmd} (${attrs.join(" ")}) "/" ${quoteImap(f.name)}\r\n`);
				}
				write(`${tag} OK ${cmd} completed\r\n`);
				return;
			}

			if (cmd === "STATUS") {
				const args = tokenizeArgs(argStr);
				const folderName = resolveFolderName(args[0] ?? "");
				const wanted = (args[1] ?? "(MESSAGES UNSEEN UIDNEXT UIDVALIDITY)").replace(/[()]/g, "").toUpperCase().split(/\s+/);
				const folders = await opts.gateway.imapFolders(creds, folderName);
				const info = folders.find((f) => f.name === folderName);
				if (!info) {
					write(`${tag} NO Folder does not exist\r\n`);
					return;
				}
				const pairs: string[] = [];
				for (const item of wanted) {
					if (item === "MESSAGES") pairs.push(`MESSAGES ${info.exists}`);
					else if (item === "UNSEEN") pairs.push(`UNSEEN ${info.unseen}`);
					else if (item === "UIDNEXT") pairs.push(`UIDNEXT ${info.uidnext}`);
					else if (item === "UIDVALIDITY") pairs.push(`UIDVALIDITY ${info.uidvalidity}`);
					else if (item === "RECENT") pairs.push("RECENT 0");
				}
				write(`* STATUS ${quoteImap(info.name)} (${pairs.join(" ")})\r\n${tag} OK STATUS completed\r\n`);
				return;
			}

			if (cmd === "SELECT" || cmd === "EXAMINE") {
				const [rawFolder] = tokenizeArgs(argStr);
				const folderName = resolveFolderName(rawFolder ?? "");
				let data: Awaited<ReturnType<typeof loadFolderMessages>>;
				try {
					data = await loadFolderMessages(folderName);
				} catch (error) {
					// RFC 3501 §6.3.1: a failed SELECT deselects any previously selected mailbox.
					selectedFolder = null;
					readOnly = false;
					cachedMessages = [];
					selectedUidNext = 0;
					const msg = error instanceof GatewayError ? cleanProtocolText(error.message) : "Unable to open folder";
					write(`${tag} NO ${msg}\r\n`);
					return;
				}
				if (!data) return;
				selectedFolder = folderName;
				readOnly = cmd === "EXAMINE";
				cachedMessages = data.messages.map((m, i) => ({ ...m, seq: i + 1 }));
				selectedUidNext = data.uidnext;
				const firstUnseen = cachedMessages.find((m) => !m.flags.includes("\\Seen"));
				write(`* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)\r\n`);
				write(`* OK [PERMANENTFLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft \\*)] Flags permitted\r\n`);
				write(`* ${cachedMessages.length} EXISTS\r\n`);
				write(`* 0 RECENT\r\n`);
				if (firstUnseen) write(`* OK [UNSEEN ${firstUnseen.seq}] First unseen\r\n`);
				write(`* OK [UIDVALIDITY ${data.uidvalidity}] UIDs valid\r\n`);
				write(`* OK [UIDNEXT ${data.uidnext}] Predicted next UID\r\n`);
				write(`${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] ${cmd} completed\r\n`);
				return;
			}

			if (cmd === "CLOSE") {
				const [as, folder] = [creds, selectedFolder];
				if (folder && !readOnly) await patiently(() => opts.gateway.imapExpunge(as, folder));
				selectedFolder = null;
				cachedMessages = [];
				write(`${tag} OK CLOSE completed\r\n`);
				return;
			}

			if (cmd === "EXPUNGE") {
				if (!selectedFolder) {
					write(`${tag} BAD No folder selected\r\n`);
					return;
				}
				if (readOnly) {
					write(`${tag} NO Folder is read-only\r\n`);
					return;
				}
				const [as, folder] = [creds, selectedFolder];
				await patiently(() => opts.gateway.imapExpunge(as, folder));
				await patiently(() => refreshSelected());
				write(`${tag} OK EXPUNGE completed\r\n`);
				return;
			}

			if (cmd === "IDLE") {
				idleTag = tag;
				idleRun += 1;
				write("+ idling\r\n");
				idleTimer = setInterval(async () => {
					if (!creds || !selectedFolder || !idleTag || idleInFlight) return;
					idleInFlight = true;
					try {
						await syncSelectedIfChanged();
					} catch {
						// Ignore transient polling errors during IDLE.
					} finally {
						idleInFlight = false;
					}
				}, idlePollMs);
				return;
			}

			if (cmd === "APPEND") {
				const litMatch = argStr.match(/\{(\d+)\+?\}$/);
				if (!litMatch) {
					write(`${tag} BAD Expected literal size\r\n`);
					return;
				}
				const size = Number.parseInt(litMatch[1]!, 10);
				if (!Number.isFinite(size) || size <= 0 || size > 10 * 1024 * 1024) {
					write(`${tag} NO Message size invalid or too large\r\n`);
					return;
				}
				const prefix = argStr.slice(0, litMatch.index).trim();
				const tokens = tokenizeArgs(prefix);
				const folder = resolveFolderName(tokens[0] ?? "Sent");
				const flagTok = tokens.find((t) => t.startsWith("(") && t.endsWith(")"));
				const flags = flagTok ? flagTok.slice(1, -1).trim().split(/\s+/).filter(Boolean) : [];
				pendingAppend = { tag, folder, flags, size, remaining: size, chunks: [] };
				if (!argStr.endsWith("+}")) write("+ Ready for literal data\r\n");
				return;
			}

			// Commands that support both direct and `UID <cmd>` forms.
			let isUid = false;
			let subCmd = cmd;
			let subArgs = argStr;
			if (cmd === "UID") {
				isUid = true;
				const sp = argStr.indexOf(" ");
				subCmd = (sp < 0 ? argStr : argStr.slice(0, sp)).toUpperCase();
				subArgs = sp < 0 ? "" : argStr.slice(sp + 1).trim();
			}

			if (!selectedFolder) {
				write(`${tag} BAD Select a mailbox first\r\n`);
				return;
			}

			if (subCmd === "SEARCH") {
				try {
					const ids = (await search(creds, subArgs)).map((m) => (isUid ? m.uid : m.seq)).join(" ");
					write(`* SEARCH${ids ? ` ${ids}` : ""}\r\n${tag} OK SEARCH completed\r\n`);
				} catch (error) {
					if (!(error instanceof SearchError)) throw error;
					write(`${tag} BAD ${error.message}\r\n`);
				}
				return;
			}

			if (subCmd === "FETCH") {
				const sp = subArgs.indexOf(" ");
				const setStr = sp < 0 ? subArgs : subArgs.slice(0, sp);
				const items = parseFetchItems(sp < 0 ? "ALL" : subArgs.slice(sp + 1));
				const headersOnly = items.bodies.every((item) => item.part !== "all" && item.part !== "text");
				const partial = items.bodies.some((item) => item.partial);

				const as = creds;
				const lost = { messages: 0, ms: 0 };
				for (const msg of matchSequenceSet(setStr, cachedMessages, isUid)) {
					// Nobody is left to read the rest, and each message is a request to the Worker.
					if (closing || activeSocket.destroyed) return;
					const parts: string[] = [];
					if (isUid || items.uid) parts.push(`UID ${msg.uid}`);
					const raw = items.bodies.length ? await readOne(creds, msg.id, headersOnly, partial, lost) : null;
					if (items.bodies.length && !raw) continue;
					if (closing) return;
					if (raw && !readOnly && items.bodies.some((item) => item.marksSeen) && !msg.flags.includes("\\Seen")) {
						msg.flags = await patiently(() => opts.gateway.imapFlags(as, msg.id, { add: ["\\Seen"] }));
						if (!items.flags) parts.push(`FLAGS (${formatFlags(msg.flags)})`);
					}
					if (items.flags) parts.push(`FLAGS (${formatFlags(msg.flags)})`);
					if (items.size) parts.push(`RFC822.SIZE ${msg.size}`);
					if (items.internalDate) parts.push(`INTERNALDATE ${formatImapDate(msg.createdAt)}`);
					if (items.envelope) parts.push(`ENVELOPE ${buildEnvelope(msg)}`);

					write(`* ${msg.seq} FETCH (`);
					write(parts.join(" "));
					// The message is written as it is, not copied into the answer: it can have 25 MB.
					if (raw) {
						items.bodies.forEach((item, i) => {
							const [name, bytes] = bodyItem(item, raw);
							write(`${i > 0 || parts.length ? " " : ""}${name}`);
							write(bytes);
						});
					}
					write(")\r\n");
					await drained(activeSocket);
				}
				write(lost.messages ? `${tag} NO ${lost.messages} of the messages cannot be read right now\r\n` : `${tag} OK FETCH completed\r\n`);
				return;
			}

			if (subCmd === "STORE") {
				if (readOnly) {
					write(`${tag} NO Folder is read-only\r\n`);
					return;
				}
				const tokens = tokenizeArgs(subArgs);
				const setStr = tokens[0] ?? "";
				const action = (tokens[1] ?? "").toUpperCase();
				// Anything else would read as "these flags and no others".
				if (!/^[+-]?FLAGS(?:\.SILENT)?$/.test(action) || tokens[2] === undefined) {
					write(`${tag} BAD Expected FLAGS, +FLAGS or -FLAGS\r\n`);
					return;
				}
				const flagTok = (tokens[2] ?? "").replace(/[()]/g, "").trim();
				const flags = flagTok ? flagTok.split(/\s+/).filter(Boolean) : [];
				const silent = action.includes(".SILENT");
				const targets = matchSequenceSet(setStr, cachedMessages, isUid);
				const payload = action.startsWith("+") ? { add: flags } : action.startsWith("-") ? { remove: flags } : { set: flags };
				const as = creds;
				for (let i = 0; i < targets.length; i += BATCH) {
					if (closing) return;
					const chunk = targets.slice(i, i + BATCH);
					const ids = chunk.map((m) => m.id);
					const saved = await patiently(async () => (ids.length > 1 ? opts.gateway.imapFlagsBatch(as, ids, payload) : { [ids[0]!]: await opts.gateway.imapFlags(as, ids[0]!, payload) }));
					for (const msg of chunk) {
						msg.flags = saved[msg.id] ?? msg.flags;
						if (!silent) write(`* ${msg.seq} FETCH (UID ${msg.uid} FLAGS (${formatFlags(msg.flags)}))\r\n`);
					}
				}
				write(`${tag} OK STORE completed\r\n`);
				return;
			}

			if (subCmd === "COPY" || subCmd === "MOVE") {
				if (subCmd === "MOVE" && readOnly) {
					write(`${tag} NO Folder is read-only\r\n`);
					return;
				}
				const tokens = tokenizeArgs(subArgs);
				const setStr = tokens[0] ?? "";
				const dest = resolveFolderName(tokens[1] ?? "");
				const targets = matchSequenceSet(setStr, cachedMessages, isUid);
				const as = creds;
				if (subCmd === "COPY") {
					// One request each, so a long copy meets the Worker's limit. Ending there, the app would copy the first ones again.
					for (const msg of targets) {
						if (closing) return;
						await patiently(() => opts.gateway.imapCopy(as, msg.id, dest));
					}
				} else if (dest !== selectedFolder) {
					const moved = new Set<string>();
					try {
						for (let i = 0; i < targets.length; i += BATCH) {
							if (closing) return;
							const ids = targets.slice(i, i + BATCH).map((m) => m.id);
							if (ids.length > 1) for (const id of await patiently(() => opts.gateway.imapMoveBatch(as, ids, dest))) moved.add(id);
							else moved.add((await patiently(() => opts.gateway.imapMove(as, ids[0]!, dest))).id);
						}
					} finally {
						// Also when it stopped halfway: the messages before that are gone from this folder.
						announceGone((msg) => moved.has(msg.id));
					}
					await patiently(() => refreshSelected());
				}
				write(`${tag} OK ${subCmd} completed\r\n`);
				return;
			}

			write(`${tag} BAD Unknown command ${cmd}\r\n`);
		} catch (error) {
			const msg = error instanceof GatewayError ? cleanProtocolText(error.message) : "Server error";
			write(`${tag} NO ${msg}\r\n`);
		}
	};

	const verifyAndLogin = async (tag: string, username: string, password: string) => {
		const candidate = { username, password };
		const status = loginLimiter.blocked(address)
			? 429
			: await opts.gateway.status(candidate).catch((error) => {
					if (!(error instanceof GatewayError) || (error.status !== 401 && error.status !== 429)) throw error;
					return error.status;
				});
		if (typeof status === "number") {
			if (status === 401) loginLimiter.failed(address);
			loginFailures += 1;
			write(`${tag} NO ${status === 401 ? "[AUTHENTICATIONFAILED] Invalid credentials" : "[UNAVAILABLE] Too many logins, try again later"}\r\n`);
			if (loginFailures >= MAX_LOGIN_FAILURES) cutOff("Too many failed logins");
			return;
		}
		if (!status.protocols.imap) {
			loginFailures += 1;
			write(`${tag} NO IMAP is disabled for this account or password\r\n`);
			if (loginFailures >= MAX_LOGIN_FAILURES) cutOff("Too many failed logins");
			return;
		}
		creds = candidate;
		if (socket instanceof net.Socket) socket.setTimeout(AUTHENTICATED_TIMEOUT_MS);
		write(`${tag} OK [CAPABILITY ${capabilities()}] LOGIN completed\r\n`);
	};

	const completeAuthPlain = async (tag: string, b64: string) => {
		const decoded = Buffer.from(b64, "base64").toString("utf8");
		const parts = decoded.split("\0");
		const username = parts[1] ?? "";
		const password = parts[2] ?? "";
		if (!username || !password) {
			loginFailures += 1;
			write(`${tag} NO Invalid AUTHENTICATE PLAIN payload\r\n`);
			if (loginFailures >= MAX_LOGIN_FAILURES) cutOff("Too many failed logins");
			return;
		}
		await verifyAndLogin(tag, username, password);
	};

	const pump = () => {
		if (closing) return;
		// Counted before anything else, also while a literal is awaited, and with the lines that wait behind a
		// login being checked: unauthenticated clients must not have megabytes kept for them, and pipelined
		// APPEND uploads cannot accumulate unbounded literals in memory while an upload is in flight.
		const pendingAppendBytes = pendingAppend ? pendingAppend.size - pendingAppend.remaining : 0;
		const buffered = buffer.length + pendingBytes + queuedAppendBytes + pendingAppendBytes;
		if (creds ? buffered > MAX_IMAP_BUFFER_BYTES : buffered + queuedBytes > MAX_PREAUTH_BYTES) return cutOff(creds ? "Buffer limit exceeded" : "Line too long");
		if (!awaitingLiteral) flushChunks();
		while (buffer.length > 0 && !awaitingLiteral && !closing) {
			if (discardBytes > 0) {
				const take = Math.min(discardBytes, buffer.length);
				buffer = buffer.subarray(take);
				discardBytes -= take;
				continue;
			}
			if (pendingAppend) {
				const take = Math.min(pendingAppend.remaining, buffer.length);
				pendingAppend.chunks.push(buffer.subarray(0, take));
				buffer = buffer.subarray(take);
				pendingAppend.remaining -= take;
				if (pendingAppend.remaining === 0) {
					const job = pendingAppend;
					pendingAppend = null;
					// Consume optional trailing CRLF after literal.
					if (buffer.length >= 2 && buffer[0] === 13 && buffer[1] === 10) buffer = buffer.subarray(2);
					else if (buffer.length >= 1 && buffer[0] === 10) buffer = buffer.subarray(1);
					if (pendingCommands >= MAX_PENDING_IMAP_COMMANDS) return cutOff("Too many queued commands");
					pendingCommands += 1;
					queuedAppendBytes += job.size;
					if (!paused && typeof activeSocket.pause === "function") {
						paused = true;
						activeSocket.pause();
					}
					const gen = generation;
					processing = processing
						.then(async () => {
							if (gen !== generation || closing) {
								job.chunks.length = 0;
								return;
							}
							const as = creds;
							if (!as) {
								job.chunks.length = 0;
								write(`${job.tag} NO Authentication required\r\n`);
								return;
							}
							lastSaid = Date.now();
							try {
								const raw = Buffer.concat(job.chunks);
								job.chunks.length = 0;
								await patiently(() => opts.gateway.imapAppend(as, job.folder, raw, job.flags));
								// The client looks for it at once, and this folder is not read again before that (RFC 3501 6.3.11).
								if (job.folder === selectedFolder) await refreshSelected().catch(() => undefined);
								write(`${job.tag} OK APPEND completed\r\n`);
							} catch (error) {
								const msg = error instanceof GatewayError ? cleanProtocolText(error.message) : "APPEND failed";
								write(`${job.tag} NO ${msg}\r\n`);
							}
						})
						.finally(() => {
							job.chunks.length = 0;
							pendingCommands = Math.max(0, pendingCommands - 1);
							queuedAppendBytes = Math.max(0, queuedAppendBytes - job.size);
							if (paused && queuedAppendBytes === 0 && !closing && !activeSocket.destroyed && typeof activeSocket.resume === "function") {
								paused = false;
								activeSocket.resume();
							}
						});
				}
				continue;
			}
			const nl = buffer.indexOf(10);
			if (nl < 0) break;
			// One that came in while a literal was awaited is complete by now, so the check below never saw it.
			if (nl > MAX_LINE_BYTES) return cutOff("Line too long");
			if (pendingCommands >= MAX_PENDING_IMAP_COMMANDS) return cutOff("Too many queued commands");
			const line = buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
			buffer = buffer.subarray(nl + 1);
			// A LITERAL+ literal ({N+}) follows at once, without waiting for "+ Ready".
			const sentLiteral = line.match(/\{(\d+)\+\}$/);
			const parseDiscardSize = (raw: string): number | null => {
				const n = Number(raw);
				return Number.isSafeInteger(n) && n >= 0 && n <= MAX_DISCARD_LITERAL_BYTES ? n : null;
			};
			if (discardLine) {
				// The refused command can go on with another literal (LOGIN {4+} … {8+} …).
				if (sentLiteral) {
					const n = parseDiscardSize(sentLiteral[1]!);
					if (n === null) return cutOff("Literal too large");
					discardBytes = n;
				} else discardLine = false;
				continue;
			}
			const gen = generation;
			// A line announcing a literal ({N}, or LITERAL+ {N+}) is handled before more bytes are read
			// as lines: its handler decides whether those bytes are the literal.
			const literalAhead = /\{\d+\+?\}$/.test(line);
			if (literalAhead) awaitingLiteral = true;
			pendingCommands += 1;
			queuedBytes += nl + 1;
			processing = processing
				.then(() => (gen === generation && !closing ? handleLine(line) : undefined))
				.catch(() => undefined)
				.then(() => drained(activeSocket))
				.then(() => {
					pendingCommands = Math.max(0, pendingCommands - 1);
					queuedBytes -= nl + 1;
					if (!literalAhead) return;
					awaitingLiteral = false;
					// The command did not take its literal (too large, not logged in, …), but the client has
					// already sent it. Those bytes, often a whole message someone else wrote, must never be
					// read as commands (RFC 7888 section 4). After STARTTLS nothing of the old stream is left.
					if (sentLiteral && !pendingAppend && gen === generation && !closing) {
						const n = parseDiscardSize(sentLiteral[1]!);
						if (n === null) {
							cutOff("Literal too large");
							return;
						}
						discardBytes = n;
						discardLine = true;
					}
					pump();
				});
			if (literalAhead) break;
		}
		// A command line (literals aside, which are counted above) is never this long.
		if (!pendingAppend && !awaitingLiteral && buffer.length > MAX_LINE_BYTES) cutOff("Line too long");
	};

	const bindSocketEvents = (sock: Duplex) => {
		sock.on("data", (chunk: Buffer | string) => {
			if (closing) return;
			const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			pendingChunks.push(incoming);
			pendingBytes += incoming.length;
			pump();
		});
		sock.on("close", () => {
			closing = true;
			stopIdle();
			clearBuffer();
		});
		sock.on("error", () => {
			closing = true;
			stopIdle();
			clearBuffer();
			sock.destroy();
		});
	};

	bindSocketEvents(activeSocket);
	write(`* OK [CAPABILITY ${capabilities()}] aliasflare IMAP Bridge ready\r\n`);
}

export function createImapServer(opts: ImapServerOptions, implicitTls = false): net.Server {
	if (implicitTls && opts.tls) {
		return tls.createServer({ cert: opts.tls.cert, key: opts.tls.key }, (sock) => attachImapSession(sock, opts, true));
	}
	return net.createServer((sock) => attachImapSession(sock, opts, false));
}
