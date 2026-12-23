/** What the IMAP, POP3 and SMTP sessions share to stay within bounds, whoever is on the other end. */
import type { Duplex } from "node:stream";

/** How long a connection may take to log in, and be silent before it has. */
export const PREAUTH_TIMEOUT_MS = 2 * 60_000;
/** Wrong passwords on one connection before it is closed. */
export const MAX_LOGIN_FAILURES = 5;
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
