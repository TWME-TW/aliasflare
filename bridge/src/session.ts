/** What the IMAP, POP3 and SMTP sessions share to stay within bounds, whoever is on the other end. */
import type { Duplex } from "node:stream";

/** How long a connection may take to log in, and be silent before it has. */
export const PREAUTH_TIMEOUT_MS = 2 * 60_000;
/** Wrong passwords on one connection before it is closed. */
export const MAX_LOGIN_FAILURES = 5;
/** Failed logins from one address before the next are refused here, and for how long they count. */
export const MAX_ADDRESS_FAILURES = 30;
export const ADDRESS_FAILURE_WINDOW_MS = 10 * 60_000;
const MAX_TRACKED_ADDRESSES = 10_000;

const PRIVATE_ADDRESS = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

/**
 * What failures are counted under, or null for no limit. An IPv6 network counts as one address: a single host
 * has all of a /64 to choose from. A private address may be Docker's or a proxy's and stand for everyone, who
 * would then be shut out together.
 */
function addressKey(address: string | undefined): string | null {
	if (!address) return null;
	const plain = address.replace(/^::ffff:(?=\d+\.)/i, "").replace(/%.*$/, "");
	if (PRIVATE_ADDRESS.test(plain)) return null;
	if (!plain.includes(":")) return plain;
	const [head = "", tail] = plain.split("::");
	const left = head.split(":").filter(Boolean);
	const right = tail?.split(":").filter(Boolean) ?? [];
	const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
	return [...left, ...Array.from({ length: zeros }, () => "0"), ...right].slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}

/**
 * Failed logins by address, over all connections. Each one is a request to the Worker, which allows the bridge
 * so many a minute: without this, whoever can reach the port could use them up, and nobody's mail app would work.
 */
export class LoginLimiter {
	private readonly failures = new Map<string, { count: number; until: number }>();

	/** Whether this address may not try now. */
	blocked(address: string | undefined): boolean {
		const key = addressKey(address);
		if (key === null) return false;
		const entry = this.failures.get(key);
		if (!entry) return false;
		if (entry.until > Date.now()) return entry.count >= MAX_ADDRESS_FAILURES;
		this.failures.delete(key);
		return false;
	}

	failed(address: string | undefined): void {
		const key = addressKey(address);
		if (key === null) return;
		const entry = this.failures.get(key);
		if (entry && entry.until > Date.now()) {
			entry.count += 1;
			return;
		}
		// The oldest go first: entries stay in the order they were made.
		this.failures.delete(key);
		if (this.failures.size >= MAX_TRACKED_ADDRESSES) this.failures.delete(this.failures.keys().next().value!);
		this.failures.set(key, { count: 1, until: Date.now() + ADDRESS_FAILURE_WINDOW_MS });
	}
}

/** One for all protocols: they share the Worker's allowance. */
export const loginLimiter = new LoginLimiter();

/** What is held of a connection before it has logged in, the lines that wait their turn included: more than a login takes. */
export const MAX_PREAUTH_BYTES = 64 * 1024;

/**
 * Ends a connection that has not logged in in time, however busy it keeps itself: the socket's own timeout
 * starts again with every byte, so a NOOP now and then would hold one of the few places for good.
 */
export function loginDeadline(socket: Duplex, loggedIn: () => boolean): void {
	const timer = setTimeout(() => {
		if (!loggedIn()) socket.destroy();
	}, PREAUTH_TIMEOUT_MS);
	timer.unref?.();
	socket.once("close", () => clearTimeout(timer));
}

/**
 * Waits until the client has taken what was written to it. A client that sends commands and never reads
 * the answers would otherwise have them pile up in memory, before it even logged in, and a slow one
 * would have its whole mailbox held here. Resolves at once when nothing is waiting or the socket is gone.
 */
export function drained(socket: Duplex): Promise<void> {
	if (socket.destroyed || !socket.writableNeedDrain) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			socket.off("drain", done);
			socket.off("close", done);
			resolve();
		};
		socket.on("drain", done);
		socket.on("close", done);
	});
}
