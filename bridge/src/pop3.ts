/**
 * Stateless POP3 server (RFC 1939 + STLS/UIDL/TOP/CAPA)
 * backed by aliasflare's Mail Gateway API (/mail-api/v1/pop3/*).
 */
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { cleanProtocolText, GatewayError, type GatewayCredentials, type MailGatewayClient, type Pop3MessageSummary } from "./gateway.js";
import type { BridgeTlsOptions } from "./imap.js";
import { drained, MAX_LOGIN_FAILURES, MAX_PREAUTH_BYTES, PREAUTH_TIMEOUT_MS } from "./session.js";

export type Pop3ServerOptions = {
	gateway: MailGatewayClient;
	tls?: BridgeTlsOptions;
	allowPlaintextAuth?: boolean;
};

/** Byte-level POP3 dot-stuffing & CRLF normalization (avoids ~4x RAM latin1 string regexes on 25 MiB mail). */
function dotStuff(raw: Buffer): Buffer {
	const chunks: Buffer[] = [];
	const CRLF = Buffer.from("\r\n", "ascii");
	const DOT = Buffer.from(".", "ascii");
	let start = 0;
	let atLineStart = true;
	let endedWithCrlf = false;
	for (let i = 0; i < raw.length; i += 1) {
		const b = raw[i]!;
		if (atLineStart && b === 0x2e) {
			if (i > start) chunks.push(raw.subarray(start, i));
			chunks.push(DOT);
			start = i;
			atLineStart = false;
			endedWithCrlf = false;
			continue;
		}
		if (b === 0x0a) {
			const hasCr = i > 0 && raw[i - 1] === 0x0d;
			if (!hasCr) {
				if (i > start) chunks.push(raw.subarray(start, i));
				chunks.push(CRLF);
				start = i + 1;
			}
			atLineStart = true;
			endedWithCrlf = true;
			continue;
		}
		// Also after a CR on its own: to a client that ends a line there, "<CR>.<CRLF>" in someone's mail would
		// end the message, and the rest of it would read as answers.
		atLineStart = b === 0x0d;
		endedWithCrlf = false;
	}
	if (start < raw.length) chunks.push(raw.subarray(start));
	if (!endedWithCrlf || raw.length === 0) chunks.push(CRLF);
	chunks.push(Buffer.from(".\r\n", "ascii"));
	return Buffer.concat(chunks);
}

function topSlice(raw: Buffer, bodyLines: number): Buffer {
	const normalized = raw.toString("latin1").replace(/\r?\n/g, "\r\n");
	const split = normalized.indexOf("\r\n\r\n");
	if (split < 0) return raw;
	const headers = normalized.slice(0, split + 4);
	const body = normalized.slice(split + 4).split("\r\n").slice(0, Math.max(0, bodyLines)).join("\r\n");
	return Buffer.from(`${headers}${body}`, "latin1");
}

export function attachPop3Session(socket: Duplex, opts: Pop3ServerOptions, initialSecure = false): void {
	let activeSocket: Duplex = socket;
	let isSecure = initialSecure;
	let pendingUser: string | null = null;
	let creds: GatewayCredentials | null = null;
	let messages: Pop3MessageSummary[] = [];
	const deleted = new Set<number>();
	let buffer = "";
	let processing = Promise.resolve();
	let pendingCommands = 0;
	let queuedBytes = 0;
	let closing = false;
	// Raised by STLS: lines that arrived in the clear behind it are dropped, not run under TLS.
	let generation = 0;
	let loginFailures = 0;
	if (socket instanceof net.Socket) socket.setTimeout(PREAUTH_TIMEOUT_MS, () => socket.destroy());

	const write = (text: string | Buffer) => {
		if (!closing && !activeSocket.destroyed && activeSocket.writable) activeSocket.write(text);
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
				buffer = "";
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
					const candidate = { username: pendingUser, password: arg };
					const status = await opts.gateway.status(candidate).catch((error) => {
						if (!(error instanceof GatewayError) || error.status !== 401) throw error;
						return null;
					});
					if (!status) {
						loginFailures += 1;
						write("-ERR [AUTH] Invalid credentials\r\n");
						if (loginFailures >= MAX_LOGIN_FAILURES) {
							closing = true;
							activeSocket.end();
						}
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
				write(dotStuff(raw));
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
				write(dotStuff(topSlice(raw, n)));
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
			buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (!creds && buffer.length + queuedBytes > MAX_PREAUTH_BYTES) {
				write("-ERR Line too long\r\n");
				closing = true;
				buffer = "";
				sock.destroy();
				return;
			}
			let nl: number;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				if (pendingCommands >= 128) {
					write("-ERR Too many queued commands\r\n");
					closing = true;
					buffer = "";
					sock.destroy();
					return;
				}
				const line = buffer.slice(0, nl).replace(/\r$/, "");
				buffer = buffer.slice(nl + 1);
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
				buffer = "";
				sock.destroy();
			}
		});
		sock.on("close", () => {
			closing = true;
			buffer = "";
		});
		// Without a listener, one reset connection would crash the whole bridge.
		sock.on("error", () => {
			closing = true;
			buffer = "";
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
