/**
 * Stateless POP3 server (RFC 1939 + STLS/UIDL/TOP/CAPA)
 * backed by aliasflare's Mail Gateway API (/mail-api/v1/pop3/*).
 */
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { cleanProtocolText, GatewayError, type GatewayCredentials, type MailGatewayClient, type Pop3MessageSummary } from "./gateway.js";
import type { BridgeTlsOptions } from "./imap.js";
import { drained, loginDeadline, loginLimiter, MAX_LOGIN_FAILURES, MAX_PREAUTH_BYTES, PREAUTH_TIMEOUT_MS } from "./session.js";

export type Pop3ServerOptions = {
	gateway: MailGatewayClient;
	tls?: BridgeTlsOptions;
	allowPlaintextAuth?: boolean;
};

const LF = 0x0a;
const CR = 0x0d;
const DOT = 0x2e;

/**
 * Byte-level POP3 dot-stuffing and CRLF normalization, with the end of the answer behind it. Counts first and
 * fills one buffer then: a piece for every line made 400 MB and more of a 6 MB message of tiny lines.
 */
export function dotStuff(raw: Buffer): Buffer {
	const fill = (out: Buffer | null): number => {
		let at = 0;
		let previous = -1;
		for (let i = 0; i < raw.length; i += 1) {
			const byte = raw[i]!;
			// Also after a CR on its own: to a client that ends a line there, "<CR>.<CRLF>" in someone's mail would
			// end the message, and the rest of it would read as answers.
			const extra = byte === DOT && (previous === -1 || previous === LF || previous === CR) ? DOT : byte === LF && previous !== CR ? CR : 0;
			if (extra) {
				if (out) out[at] = extra;
				at += 1;
			}
			if (out) out[at] = byte;
			at += 1;
			previous = byte;
		}
		const end = previous === LF ? ".\r\n" : "\r\n.\r\n";
		out?.write(end, at, "latin1");
		return at + end.length;
	};
	const out = Buffer.allocUnsafe(fill(null));
	fill(out);
	return out;
}

const DOT_STUFF_CHUNK_BYTES = 64 * 1024;

/**
 * Streams POP3 dot-stuffing and CRLF normalization in bounded chunks so a 25 MB RETR never allocates
 * a second 25-50 MB buffer alongside the raw message inside a memory-capped container.
 */
async function writeDotStuffed(raw: Buffer, write: (chunk: Buffer | string) => boolean, drain: () => Promise<void>): Promise<void> {
	let previous = -1;
	for (let start = 0; start < raw.length; start += DOT_STUFF_CHUNK_BYTES) {
		const slice = raw.subarray(start, Math.min(start + DOT_STUFF_CHUNK_BYTES, raw.length));
		// Worst case is 2 bytes out per byte in (every byte is a leading dot or bare LF).
		const out = Buffer.allocUnsafe(slice.length * 2);
		let at = 0;
		for (let i = 0; i < slice.length; i += 1) {
			const byte = slice[i]!;
			const extra = byte === DOT && (previous === -1 || previous === LF || previous === CR) ? DOT : byte === LF && previous !== CR ? CR : 0;
			if (extra) {
				out[at] = extra;
				at += 1;
			}
			out[at] = byte;
			at += 1;
			previous = byte;
		}
		if (!write(out.subarray(0, at))) return;
		await drain();
	}
	write(previous === LF ? ".\r\n" : "\r\n.\r\n");
}

/** The header section and the first lines of the body. */
export function topSlice(raw: Buffer, bodyLines: number): Buffer {
	let inBody = false;
	let left = bodyLines;
	let lineStart = 0;
	for (let nl = raw.indexOf(LF); nl >= 0; nl = raw.indexOf(LF, lineStart)) {
		const empty = nl === lineStart || (nl === lineStart + 1 && raw[lineStart] === CR);
		lineStart = nl + 1;
		if (inBody) left -= 1;
		else if (empty) inBody = true;
		if (inBody && left <= 0) return raw.subarray(0, lineStart);
	}
	return raw;
}

export function attachPop3Session(socket: Duplex, opts: Pop3ServerOptions, initialSecure = false): void {
	let activeSocket: Duplex = socket;
	let isSecure = initialSecure;
	let pendingUser: string | null = null;
	let creds: GatewayCredentials | null = null;
	let messages: Pop3MessageSummary[] = [];
	const deleted = new Set<number>();
	let buffer: Buffer = Buffer.alloc(0);
	let processing = Promise.resolve();
	let pendingCommands = 0;
	let queuedBytes = 0;
	let closing = false;
	// Raised by STLS: lines that arrived in the clear behind it are dropped, not run under TLS.
	let generation = 0;
	let loginFailures = 0;
	if (socket instanceof net.Socket) socket.setTimeout(PREAUTH_TIMEOUT_MS, () => socket.destroy());
	loginDeadline(socket, () => !!creds);
	const address = socket instanceof net.Socket ? socket.remoteAddress : undefined;
	const countFailure = () => {
		loginFailures += 1;
		if (loginFailures < MAX_LOGIN_FAILURES) return;
		closing = true;
		activeSocket.end();
	};

	const write = (text: string | Buffer): boolean => {
		if (closing || activeSocket.destroyed || !activeSocket.writable) return false;
		activeSocket.write(text);
		return true;
	};

	const handleLine = async (line: string) => {
		const sp = line.indexOf(" ");
		const cmd = (sp < 0 ? line : line.slice(0, sp)).trim().toUpperCase();
		const arg = sp < 0 ? "" : line.slice(sp + 1).trim();

		try {
			if (cmd === "CAPA") {
				const lines = ["+OK Capability list follows", "TOP", "UIDL", "USER"];
				if (!isSecure && opts.tls) lines.push("STLS");
				lines.push("IMPLEMENTATION aliasflare-bridge", ".");
				write(`${lines.join("\r\n")}\r\n`);
				return;
			}
			if (cmd === "STLS") {
				if (isSecure || !opts.tls || !(activeSocket instanceof net.Socket)) {
					write("-ERR STLS unavailable\r\n");
					return;
				}
				write("+OK Begin TLS negotiation\r\n");
				const rawSock = activeSocket;
				rawSock.removeAllListeners("data");
				generation += 1;
				buffer = Buffer.alloc(0);
				const tlsSock = new tls.TLSSocket(rawSock, { isServer: true, cert: opts.tls.cert, key: opts.tls.key });
				activeSocket = tlsSock;
				isSecure = true;
				bindSocketEvents(tlsSock);
				return;
			}
			if (cmd === "NOOP") {
				write("+OK\r\n");
				return;
			}
			if (cmd === "QUIT") {
				let removed = true;
				if (creds && deleted.size > 0) {
					const ids = [...deleted].map((idx) => messages[idx]?.id).filter((id): id is string => !!id);
					removed = await opts.gateway.pop3DeleteBatch(creds, ids).then(() => true, () => false);
				}
				// RFC 1939 section 6: a client that is told so asks again next time, instead of taking them for gone.
				write(removed ? "+OK aliasflare POP3 signing off\r\n" : "-ERR some deleted messages not removed\r\n");
				closing = true;
				activeSocket.end();
				return;
			}
			if (!creds) {
				if (cmd === "USER") {
					if (!isSecure && !opts.allowPlaintextAuth) {
						write("-ERR TLS required before USER\r\n");
						return;
					}
					pendingUser = arg;
					write("+OK User accepted\r\n");
					return;
				}
				if (cmd === "PASS") {
					if (!pendingUser) {
						write("-ERR Send USER first\r\n");
						return;
					}
					if (loginLimiter.blocked(address)) {
						write("-ERR [SYS/TEMP] Too many failed logins, try again later\r\n");
						countFailure();
						return;
					}
					const candidate = { username: pendingUser, password: arg };
					const status = await opts.gateway.status(candidate).catch((error) => {
						if (!(error instanceof GatewayError) || (error.status !== 401 && error.status !== 429)) throw error;
						return error.status;
					});
					if (typeof status === "number") {
						if (status === 401) loginLimiter.failed(address);
						write(status === 401 ? "-ERR [AUTH] Invalid credentials\r\n" : "-ERR [SYS/TEMP] Too many requests, try again later\r\n");
						countFailure();
						return;
					}
					if (!status.protocols.pop3) {
						write("-ERR POP3 is disabled for this account or password\r\n");
						return;
					}
					messages = await opts.gateway.pop3Messages(candidate);
					creds = candidate;
					// RFC 1939: an inactivity autologout timer of at least 10 minutes.
					if (socket instanceof net.Socket) socket.setTimeout(10 * 60_000);
					write(`+OK Logged in, ${messages.length} messages\r\n`);
					return;
				}
				write("-ERR Authenticate first\r\n");
				return;
			}

			if (cmd === "STAT") {
				let count = 0;
				let octets = 0;
				messages.forEach((m, i) => {
					if (!deleted.has(i)) {
						count += 1;
						octets += m.size;
					}
				});
				write(`+OK ${count} ${octets}\r\n`);
				return;
			}
			if (cmd === "LIST") {
				if (arg) {
					const idx = Number.parseInt(arg, 10) - 1;
					const msg = messages[idx];
					if (!msg || deleted.has(idx)) write("-ERR No such message\r\n");
					else write(`+OK ${idx + 1} ${msg.size}\r\n`);
					return;
				}
				const lines = ["+OK scan listing follows"];
				messages.forEach((m, i) => {
					if (!deleted.has(i)) lines.push(`${i + 1} ${m.size}`);
				});
				lines.push(".");
				write(`${lines.join("\r\n")}\r\n`);
				return;
			}
			if (cmd === "UIDL") {
				if (arg) {
					const idx = Number.parseInt(arg, 10) - 1;
					const msg = messages[idx];
					if (!msg || deleted.has(idx)) write("-ERR No such message\r\n");
					else write(`+OK ${idx + 1} ${cleanProtocolText(msg.uidl, 128)}\r\n`);
					return;
				}
				const lines = ["+OK unique-id listing follows"];
				messages.forEach((m, i) => {
					if (!deleted.has(i)) lines.push(`${i + 1} ${cleanProtocolText(m.uidl, 128)}`);
				});
				lines.push(".");
				write(`${lines.join("\r\n")}\r\n`);
				return;
			}
			if (cmd === "RETR") {
				const idx = Number.parseInt(arg, 10) - 1;
				const msg = messages[idx];
				if (!msg || deleted.has(idx)) {
					write("-ERR No such message\r\n");
					return;
				}
				const raw = await opts.gateway.pop3Raw(creds, msg.id);
				write(`+OK ${raw.byteLength} octets\r\n`);
				await writeDotStuffed(raw, write, () => drained(activeSocket));
				return;
			}
			if (cmd === "TOP") {
				const [numStr, linesStr] = arg.split(/\s+/);
				const idx = Number.parseInt(numStr ?? "", 10) - 1;
				const n = Number.parseInt(linesStr ?? "0", 10);
				const msg = messages[idx];
				if (!msg || deleted.has(idx) || !Number.isFinite(n) || n < 0) {
					write("-ERR Invalid arguments\r\n");
					return;
				}
				const raw = await opts.gateway.pop3Raw(creds, msg.id);
				write("+OK top of message follows\r\n");
				await writeDotStuffed(topSlice(raw, n), write, () => drained(activeSocket));
				return;
			}
			if (cmd === "DELE") {
				const idx = Number.parseInt(arg, 10) - 1;
				if (!messages[idx] || deleted.has(idx)) {
					write("-ERR No such message\r\n");
					return;
				}
				deleted.add(idx);
				write(`+OK message ${idx + 1} marked for deletion\r\n`);
				return;
			}
			if (cmd === "RSET") {
				deleted.clear();
				write("+OK\r\n");
				return;
			}
			write("-ERR Unknown command\r\n");
		} catch (error) {
			const msg = error instanceof GatewayError ? cleanProtocolText(error.message) : "Server error";
			write(`-ERR ${msg}\r\n`);
		}
	};

	const bindSocketEvents = (sock: Duplex) => {
		sock.on("data", (chunk: Buffer | string) => {
			if (closing) return;
			const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			const held = buffer.length + incoming.length;
			if (!creds && held + queuedBytes > MAX_PREAUTH_BYTES) {
				write("-ERR Line too long\r\n");
				closing = true;
				buffer = Buffer.alloc(0);
				sock.destroy();
				return;
			}
			// Reject oversized single lines before concatenating an unbounded chunk.
			if (held > 8 * 1024 && incoming.indexOf(LF) < 0) {
				write("-ERR Line too long\r\n");
				closing = true;
				buffer = Buffer.alloc(0);
				sock.destroy();
				return;
			}
			buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming], held);
			let nl: number;
			while ((nl = buffer.indexOf(LF)) >= 0) {
				if (nl > 8 * 1024) {
					write("-ERR Line too long\r\n");
					closing = true;
					buffer = Buffer.alloc(0);
					sock.destroy();
					return;
				}
				if (pendingCommands >= 128) {
					write("-ERR Too many queued commands\r\n");
					closing = true;
					buffer = Buffer.alloc(0);
					sock.destroy();
					return;
				}
				const end = nl > 0 && buffer[nl - 1] === CR ? nl - 1 : nl;
				const line = buffer.subarray(0, end).toString("utf8");
				buffer = buffer.subarray(nl + 1);
				const gen = generation;
				pendingCommands += 1;
				queuedBytes += nl + 1;
				processing = processing
					.then(() => (gen === generation && !closing ? handleLine(line) : undefined))
					.catch(() => undefined)
					.then(() => drained(activeSocket))
					.then(() => {
						pendingCommands = Math.max(0, pendingCommands - 1);
						queuedBytes -= nl + 1;
					});
			}
			// RFC 1939 commands are at most 255 octets; anything this long is not a client.
			if (buffer.length > 8 * 1024) {
				write("-ERR Line too long\r\n");
				closing = true;
				buffer = Buffer.alloc(0);
				sock.destroy();
			}
		});
		sock.on("close", () => {
			closing = true;
			buffer = Buffer.alloc(0);
		});
		// Without a listener, one reset connection would crash the whole bridge.
		sock.on("error", () => {
			closing = true;
			buffer = Buffer.alloc(0);
			sock.destroy();
		});
	};

	bindSocketEvents(activeSocket);
	write("+OK aliasflare POP3 Bridge ready\r\n");
}

export function createPop3Server(opts: Pop3ServerOptions, implicitTls = false): net.Server {
	if (implicitTls && opts.tls) {
		return tls.createServer({ cert: opts.tls.cert, key: opts.tls.key }, (sock) => attachPop3Session(sock, opts, true));
	}
	return net.createServer((sock) => attachPop3Session(sock, opts, false));
}
