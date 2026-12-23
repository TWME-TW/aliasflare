/** What the IMAP, POP3 and SMTP sessions share to stay within bounds, whoever is on the other end. */
import type { Duplex } from "node:stream";

/** How long a connection may be silent before it has logged in. */
export const PREAUTH_TIMEOUT_MS = 2 * 60_000;
/** Wrong passwords on one connection before it is closed. */
export const MAX_LOGIN_FAILURES = 5;
/** What is held of a connection before it has logged in, the lines that wait their turn included: more than a login takes. */
export const MAX_PREAUTH_BYTES = 64 * 1024;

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
