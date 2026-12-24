/**
 * Stateless SMTP Submission server (RFC 6409: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA)
 * backed by aliasflare's Mail Gateway API (/mail-api/v1/smtp/send).
 * Never operates as an open relay: authentication with a Mail App Password is always mandatory.
 */
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { cleanProtocolText, GatewayError, type GatewayCredentials, type MailGatewayClient } from "./gateway.js";
import type { BridgeTlsOptions } from "./imap.js";
import { drained, loginDeadline, loginLimiter, MAX_LOGIN_FAILURES, MAX_PREAUTH_BYTES, PREAUTH_TIMEOUT_MS } from "./session.js";

export type SmtpServerOptions = {
	gateway: MailGatewayClient;
	hostname?: string;
	tls?: BridgeTlsOptions;
	allowPlaintextAuth?: boolean;
};

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
/** Lines are held one by one: millions of tiny ones take far more memory than their bytes. */
const MAX_DATA_LINES = 200_000;
/** Bytes a client may send without a line break before the session is closed. */
const MAX_LINE_BYTES = 64 * 1024;
/** RFC 5321 4.5.3.1.4 allows a command 512 octets, and extensions add to that. */
const MAX_COMMAND_CHARS = 4096;
/** Lines that may wait to be handled before sign-in. */
const MAX_PREAUTH_LINES = 128;
/** An idle session is closed after this long (RFC 5321 4.5.3.2 suggests 5 minutes per command). */
const IDLE_TIMEOUT_MS = 10 * 60_000;

/** CRLF as bytes: DATA lines are joined with it exactly as RFC 5321 requires. */
const CRLF = Buffer.from("\r\n", "ascii");

function extractBracketedAddress(arg: string): string | null {
	const match = arg.match(/<([^<>\s@]+@[^<>\s@]+)>/);
	if (match) return match[1]!.trim().toLowerCase();
	const bare = arg.split(/\s+/)[0]?.trim().toLowerCase();
	return bare && bare.includes("@") ? bare : null;
}

export function attachSmtpSession(socket: Duplex, opts: SmtpServerOptions, initialSecure = false): void {
	const host = opts.hostname || "aliasflare-bridge";
	let activeSocket: Duplex = socket;
	let isSecure = initialSecure;
	let creds: GatewayCredentials | null = null;
	let authStage: "plain" | "login_user" | "login_pass" | null = null;
	let loginUser = "";
	let mailFrom: string | null = null;
	let rcptTo: string[] = [];
	let inData = false;
	let dataParts: Buffer[] = [];
	let dataBytes = 0;
	// Set when DATA exceeds the size limit: the message is refused at ".", never sent truncated.
	let dataOverflow = false;
	// Only <CRLF>.<CRLF> ends DATA. If a bare LF did too, text inside a message could end it early and
	// have the rest run as commands, sending a second message (SMTP smuggling).
	let afterCrlf = true;
	let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
	let pendingChunks: Buffer[] = [];
	let pendingBytes = 0;
	let processing = Promise.resolve();
	let pendingLines = 0;
	let queuedBytes = 0;
	let paused = false;
	let closing = false;
	// Raised by STARTTLS: lines that arrived in the clear behind it are dropped, not run under TLS.
	let generation = 0;
	let loginFailures = 0;
	if (socket instanceof net.Socket) socket.setTimeout(PREAUTH_TIMEOUT_MS, () => socket.destroy());
	loginDeadline(socket, () => !!creds);
	const address = socket instanceof net.Socket ? socket.remoteAddress : undefined;
	const countFailure = () => {
		loginFailures += 1;
		if (loginFailures < MAX_LOGIN_FAILURES) return;
		closing = true;
		activeSocket.end("421 4.7.0 Too many failed logins\r\n");
	};

	const clearBuffer = () => {
		buffer = Buffer.alloc(0);
		pendingChunks = [];
		pendingBytes = 0;
	};

	const write = (text: string) => {
		if (!closing && !activeSocket.destroyed && activeSocket.writable) activeSocket.write(text);
	};

	const resetEnvelope = () => {
		mailFrom = null;
		rcptTo = [];
		inData = false;
		dataParts = [];
		dataBytes = 0;
		dataOverflow = false;
	};

	const verifyAuth = async (username: string, password: string) => {
		if (loginLimiter.blocked(address)) {
			write("454 4.7.0 Too many failed logins, try again later\r\n");
			countFailure();
			return;
		}
		// Nobody has an empty name or password. Not asking the Worker, it does not count against the address either.
		if (!username || !password) {
			write("535 5.7.8 Authentication credentials invalid\r\n");
			countFailure();
			return;
		}
		try {
			const candidate = { username, password };
			const status = await opts.gateway.status(candidate);
			if (!status.protocols.smtp) {
				write("535 5.7.8 SMTP submission is disabled for this account or password\r\n");
				countFailure();
				return;
			}
			creds = candidate;
			if (socket instanceof net.Socket) socket.setTimeout(IDLE_TIMEOUT_MS);
			write("235 2.7.0 Authentication successful\r\n");
		} catch (error) {
			// Distinguish temporary gateway failures from bad credentials so clients can back off
			// instead of retry-storming the Worker or assuming the password is wrong.
			if (error instanceof GatewayError && error.status === 429) {
				write("451 4.7.1 Too many requests, try again later\r\n");
				countFailure();
			} else if (error instanceof GatewayError && error.status === 401) {
				loginLimiter.failed(address);
				write("535 5.7.8 Authentication credentials invalid\r\n");
				countFailure();
			} else {
				// Also when the Worker could not be reached: that says nothing about the password.
				write("451 4.3.0 Temporary failure, try again later\r\n");
			}
		}
	};

	/**
	 * Accumulates one DATA line as raw bytes (8BITMIME-safe), unstuffing the leading dot. Clients
	 * stuff dots after CRLF only, so a dot after a bare LF is part of the text.
	 */
	const handleDataLine = (line: Buffer, afterCrlf: boolean) => {
		const unstuffed = afterCrlf && line.length >= 2 && line[0] === 0x2e && line[1] === 0x2e ? line.subarray(1) : line;
		dataBytes += unstuffed.byteLength + 2;
		if (dataOverflow) return;
		if (dataBytes > MAX_MESSAGE_BYTES || dataParts.length >= MAX_DATA_LINES) {
			// Over the limit: stop buffering and remember to refuse the message at ".".
			dataOverflow = true;
			dataParts = [];
			return;
		}
		dataParts.push(unstuffed);
	};

	const handleLine = async (line: string) => {
		if (line === "." && inData) {
			// End of DATA: reset the envelope first, but remember whether the message was over the
			// size limit — an oversized message is refused, never sent truncated.
			const overflow = dataOverflow;
			const parts = dataParts;
			const from = mailFrom!;
			const rcpts = [...rcptTo];
			resetEnvelope();
			if (overflow) {
				write("552 5.3.4 Message exceeds fixed maximum message size\r\n");
				return;
			}
			const totalLen = parts.reduce((sum, part) => sum + part.byteLength + 2, 0);
			const raw = Buffer.allocUnsafe(totalLen);
			let offset = 0;
			for (const part of parts) {
				part.copy(raw, offset);
				offset += part.byteLength;
				CRLF.copy(raw, offset);
				offset += 2;
			}
			// Release DATA line chunks before awaiting the gateway upload so they do not double memory usage.
			parts.length = 0;
			try {
				const result = await opts.gateway.smtpSend(creds!, from, rcpts, raw);
				write(`250 2.0.0 Queued (${cleanProtocolText(result.messageIds[0] ?? "ok", 128)})\r\n`);
			} catch (error) {
				if (error instanceof GatewayError && error.status === 429) {
					write(`451 4.7.1 ${cleanProtocolText(error.message)}\r\n`);
				} else if (error instanceof GatewayError && error.status >= 400 && error.status < 500) {
					write(`550 5.7.1 ${cleanProtocolText(error.message)}\r\n`);
				} else {
					write(`451 4.3.0 ${error instanceof GatewayError ? cleanProtocolText(error.message) : "Temporary failure"}\r\n`);
				}
			}
			return;
		}

		if (authStage === "plain") {
			authStage = null;
			const trimmed = line.trim();
			if (trimmed === "*") {
				write("501 5.7.0 Authentication canceled\r\n");
				return;
			}
			const decoded = Buffer.from(trimmed, "base64").toString("utf8");
			const parts = decoded.split("\0");
			await verifyAuth(parts[1] ?? "", parts[2] ?? "");
			return;
		}
		if (authStage === "login_user") {
			const trimmed = line.trim();
			if (trimmed === "*") {
				authStage = null;
				loginUser = "";
				write("501 5.7.0 Authentication canceled\r\n");
				return;
			}
			loginUser = Buffer.from(trimmed, "base64").toString("utf8").trim();
			if (!loginUser) {
				authStage = null;
				write("535 5.7.8 Authentication credentials invalid\r\n");
				countFailure();
				return;
			}
			authStage = "login_pass";
			write("334 UGFzc3dvcmQ6\r\n"); // Password:
			return;
		}
		if (authStage === "login_pass") {
			authStage = null;
			const user = loginUser;
			loginUser = "";
			const trimmed = line.trim();
			if (trimmed === "*") {
				write("501 5.7.0 Authentication canceled\r\n");
				return;
			}
			const pass = Buffer.from(trimmed, "base64").toString("utf8");
			await verifyAuth(user, pass);
			return;
		}

		const upper = line.toUpperCase();
		if (upper.startsWith("EHLO")) {
			const caps = [`250-${host}`, `250-SIZE ${MAX_MESSAGE_BYTES}`, "250-8BITMIME"];
			if (!isSecure && !creds && opts.tls) caps.push("250-STARTTLS");
			if (isSecure || opts.allowPlaintextAuth) caps.push("250 AUTH PLAIN LOGIN");
			else caps[caps.length - 1] = caps[caps.length - 1]!.replace(/^250-/, "250 ");
			write(`${caps.join("\r\n")}\r\n`);
			return;
		}
		if (upper.startsWith("HELO")) {
			write(`250 ${host}\r\n`);
			return;
		}
		if (upper === "STARTTLS") {
			if (isSecure || creds || !opts.tls || !(activeSocket instanceof net.Socket)) {
				write("454 TLS not available\r\n");
				return;
			}
			write("220 2.0.0 Ready to start TLS\r\n");
			const rawSock = activeSocket;
			rawSock.removeAllListeners("data");
			generation += 1;
			paused = false;
			clearBuffer();
			const tlsSock = new tls.TLSSocket(rawSock, { isServer: true, cert: opts.tls.cert, key: opts.tls.key });
			activeSocket = tlsSock;
			isSecure = true;
			authStage = null;
			loginUser = "";
			resetEnvelope();
			bindSocketEvents(tlsSock);
			return;
		}
		if (upper.startsWith("AUTH ")) {
			if (!isSecure && !opts.allowPlaintextAuth) {
				write("538 5.7.11 Encryption required for requested authentication mechanism\r\n");
				return;
			}
			const parts = line.trim().split(/\s+/);
			const mech = (parts[1] ?? "").toUpperCase();
			if (mech === "PLAIN") {
				if (parts[2]) {
					const decoded = Buffer.from(parts[2], "base64").toString("utf8");
					const fields = decoded.split("\0");
					await verifyAuth(fields[1] ?? "", fields[2] ?? "");
				} else {
					authStage = "plain";
					write("334 \r\n");
				}
				return;
			}
			if (mech === "LOGIN") {
				// Some mail apps send the user name along instead of waiting to be asked.
				loginUser = Buffer.from(parts[2] ?? "", "base64").toString("utf8").trim();
				if (loginUser) {
					authStage = "login_pass";
					write("334 UGFzc3dvcmQ6\r\n"); // Password:
					return;
				}
				authStage = "login_user";
				write("334 VXNlcm5hbWU6\r\n"); // Username:
				return;
			}
			write("504 5.5.4 Unrecognized authentication type\r\n");
			return;
		}
		if (upper === "NOOP") {
			write("250 2.0.0 OK\r\n");
			return;
		}
		if (upper === "RSET") {
			resetEnvelope();
			write("250 2.0.0 Reset\r\n");
			return;
		}
		if (upper === "QUIT") {
			write("221 2.0.0 Bye\r\n");
			activeSocket.end();
			return;
		}
		if (!creds) {
			write("530 5.7.0 Authentication required\r\n");
			return;
		}
		if (upper.startsWith("MAIL FROM:")) {
			const addr = extractBracketedAddress(line.slice(10));
			if (!addr) {
				write("501 5.1.7 Bad sender address syntax\r\n");
				return;
			}
			resetEnvelope();
			mailFrom = addr;
			write("250 2.1.0 OK\r\n");
			return;
		}
		if (upper.startsWith("RCPT TO:")) {
			if (!mailFrom) {
				write("503 5.5.1 Need MAIL command first\r\n");
				return;
			}
			const addr = extractBracketedAddress(line.slice(8));
			if (!addr) {
				write("501 5.1.3 Bad recipient address syntax\r\n");
				return;
			}
			// Refused here, so the mail app says which address it is. SMTPUTF8 is not offered for the same reason.
			if (/[^\x21-\x7e]/.test(addr)) {
				write("553 5.6.7 Addresses with other than ASCII characters are not supported\r\n");
				return;
			}
			if (rcptTo.length >= 20) {
				write("452 4.5.3 Too many recipients\r\n");
				return;
			}
			rcptTo.push(addr);
			write("250 2.1.5 OK\r\n");
			return;
		}
		if (upper === "DATA") {
			if (!mailFrom || !rcptTo.length) {
				write("503 5.5.1 Need MAIL and RCPT first\r\n");
				return;
			}
			inData = true;
			dataParts = [];
			dataOverflow = false;
			dataBytes = 0;
			afterCrlf = true;
			write("354 End data with <CR><LF>.<CR><LF>\r\n");
			return;
		}
		write("500 5.5.2 Command unrecognized\r\n");
	};

	const bindSocketEvents = (sock: Duplex) => {
		sock.on("data", (chunk: Buffer | string) => {
			if (closing) return;
			const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			const held = buffer.length + pendingBytes + incoming.length;
			if ((held > MAX_LINE_BYTES && incoming.indexOf(0x0a) < 0) || (!creds && held + queuedBytes > MAX_PREAUTH_BYTES)) {
				write("500 5.5.6 Line too long\r\n");
				closing = true;
				clearBuffer();
				sock.destroy();
				return;
			}
			pendingChunks.push(incoming);
			pendingBytes += incoming.length;
			if (incoming.indexOf(0x0a) < 0) return;
			if (buffer.length > 0) pendingChunks.unshift(buffer);
			buffer = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks, buffer.length + pendingBytes);
			pendingChunks = [];
			pendingBytes = 0;
			let nl: number;
			// Lines are kept as raw bytes; commands are decoded only when they run, so DATA bodies
			// (which may hold arbitrary 8BITMIME bytes) pass through unmodified.
			while ((nl = buffer.indexOf(0x0a)) >= 0) {
				// Each waiting line costs far more memory than its bytes, and pausing the socket does not stop those of
				// this chunk. Nobody who has yet to sign in has a reason to send this many without waiting for answers.
				if (!creds && pendingLines >= MAX_PREAUTH_LINES) {
					write("500 5.5.6 Too many queued commands\r\n");
					closing = true;
					clearBuffer();
					sock.destroy();
					return;
				}
				// `nl` has moved on by the time the line is done.
				const size = nl + 1;
				let line = buffer.subarray(0, nl);
				buffer = buffer.subarray(nl + 1);
				const crlf = line.length > 0 && line[line.length - 1] === 0x0d;
				if (crlf) line = line.subarray(0, line.length - 1);
				const gen = generation;
				pendingLines += 1;
				queuedBytes += size;
				if (!paused && (pendingLines >= 512 || queuedBytes >= MAX_MESSAGE_BYTES) && typeof sock.pause === "function") {
					paused = true;
					sock.pause();
				}
				processing = processing
					.then(() => {
						if (gen !== generation || closing) return;
						if (inData) {
							const startsLine = afterCrlf;
							afterCrlf = crlf;
							if (startsLine && crlf && line.length === 1 && line[0] === 0x2e) return handleLine(".");
							return handleDataLine(line, startsLine);
						}
						if (!activeSocket.writable) return;
						if (line.length > MAX_COMMAND_CHARS) {
							authStage = null;
							loginUser = "";
							return write("500 5.5.6 Line too long\r\n");
						}
						return handleLine(line.toString("utf8"));
					})
					.catch(() => undefined)
					.then(() => drained(activeSocket))
					.then(() => {
						pendingLines = Math.max(0, pendingLines - 1);
						queuedBytes -= size;
						if (paused && pendingLines < 128 && queuedBytes < MAX_MESSAGE_BYTES / 4 && typeof sock.resume === "function") {
							paused = false;
							sock.resume();
						}
					});
			}
			if (buffer.byteLength > MAX_LINE_BYTES) {
				write("500 5.5.6 Line too long\r\n");
				closing = true;
				clearBuffer();
				sock.destroy();
			}
		});
		sock.on("close", () => {
			closing = true;
			clearBuffer();
		});
		// Without a listener, one reset connection would crash the whole bridge.
		sock.on("error", () => {
			closing = true;
			clearBuffer();
			sock.destroy();
		});
	};

	bindSocketEvents(activeSocket);
	write(`220 ${host} ESMTP aliasflare Bridge ready\r\n`);
}

export function createSmtpServer(opts: SmtpServerOptions, implicitTls = false): net.Server {
	if (implicitTls && opts.tls) {
		return tls.createServer({ cert: opts.tls.cert, key: opts.tls.key }, (sock) => attachSmtpSession(sock, opts, true));
	}
	return net.createServer((sock) => attachSmtpSession(sock, opts, false));
}
