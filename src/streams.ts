/**
 * Reads a body up to `max` bytes. Returns null, after cancelling the rest, when the body is
 * longer, so a large or endless body is never buffered whole.
 */
export async function readLimited(body: ReadableStream<Uint8Array> | null | undefined, max: number): Promise<Uint8Array | null> {
	if (!body) return new Uint8Array(0);
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** A request or response body as text, up to `max` bytes; null when it is longer or says it will be. */
export async function readTextLimited(response: { headers: Headers; body: ReadableStream<Uint8Array> | null }, max: number): Promise<string | null> {
	if (Number(response.headers.get("Content-Length") ?? 0) > max) {
		await response.body?.cancel().catch(() => undefined);
		return null;
	}
	const bytes = await readLimited(response.body, max);
	return bytes ? new TextDecoder().decode(bytes) : null;
}

/** Lets go of a response whose body is not needed, so its connection is not held open. */
export async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => undefined);
}

/** How much of a message is searched for the end of its header section. */
const MAX_HEADER_BYTES = 65536;

/** A message that is read once, whose header section can be looked at before the rest is. */
export type RawMessage = {
	/** The header section, or null when it does not end within 64 KiB (then nothing in it is trusted). */
	head(): Promise<string | null>;
	/** The whole message, from its first byte. To be taken once, after any call to head(). */
	body(): ReadableStream<Uint8Array>;
	/** Lets go of the underlying reader if head() opened one and body() was never taken. */
	cancel(): Promise<void>;
};

/**
 * The header section of a message. Headers end at the first blank line; 64 KiB is far more than
 * any real header section, so one that does not end by then is refused (null) rather than read in
 * part: a second From or Sender past the cut would be seen by the parser but not by the checks.
 */
export function headerSection(raw: Uint8Array): string | null {
	const head = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(raw.subarray(0, MAX_HEADER_BYTES));
	const end = head.search(/\r?\n\r?\n/);
	return end >= 0 ? head.slice(0, end) : null;
}

/** Where the blank line that ends the header section in `bytes` ends, looking from `from` on, or -1. */
function blankLineEnd(bytes: Uint8Array, from: number): number {
	for (let i = bytes.indexOf(10, from); i >= 0 && i < bytes.length - 1; i = bytes.indexOf(10, i + 1)) {
		if (bytes[i + 1] === 10) return i + 2;
		if (bytes[i + 1] === 13 && bytes[i + 2] === 10) return i + 3;
	}
	return -1;
}

/** A stored message's headers with the blank line after them. The rest is not read, nor headers past 1 MB. */
export async function headerBytes(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
	if (body instanceof Uint8Array) {
		const end = blankLineEnd(body, 0);
		return end < 0 ? body : body.subarray(0, end);
	}
	const reader = body.getReader();
	let held = new Uint8Array(MAX_HEADER_BYTES);
	let length = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return held.slice(0, length);
		if (length + value.byteLength > held.byteLength) {
			const larger = new Uint8Array(Math.max(held.byteLength * 2, length + value.byteLength));
			larger.set(held.subarray(0, length));
			held = larger;
		}
		held.set(value, length);
		const searched = Math.max(0, length - 3);
		length += value.byteLength;
		const end = blankLineEnd(held.subarray(0, length), searched);
		if (end >= 0 || length >= 1024 * 1024) {
			await reader.cancel().catch(() => undefined);
			return held.slice(0, end >= 0 ? end : length);
		}
	}
}

/**
 * Wraps a message so its header section can be read first; its stream is not touched before. Only the chunks that hold it are
 * kept; the rest stays unread until body() is, and is never read when body() is not taken.
 */
export function rawMessage(message: { readonly raw: ReadableStream<Uint8Array> }): RawMessage {
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	let chunks: Uint8Array[] = [];
	let head: Promise<string | null> | null = null;
	let bodyTaken = false;
	let cancelled = false;
	let eof = false;
	const readHead = async (): Promise<string | null> => {
		reader = message.raw.getReader();
		const start = new Uint8Array(MAX_HEADER_BYTES);
		let length = 0;
		while (length < MAX_HEADER_BYTES) {
			const { done, value } = await reader.read();
			if (done) {
				eof = true;
				break;
			}
			chunks.push(value);
			const part = value.subarray(0, MAX_HEADER_BYTES - length);
			start.set(part, length);
			const searched = Math.max(0, length - 3);
			length += part.byteLength;
			if (blankLineEnd(start.subarray(0, length), searched) >= 0) break;
		}
		return headerSection(start.subarray(0, length));
	};
	return {
		head: () => (head ??= readHead()),
		body: () => {
			if (bodyTaken) throw new Error("rawMessage.body() may only be taken once");
			if (cancelled) throw new Error("rawMessage has already been cancelled");
			bodyTaken = true;
			if (!reader) return message.raw;
			const rest = reader;
			const drained = eof;
			return new ReadableStream<Uint8Array>({
				async pull(controller) {
					const kept = chunks.shift();
					if (kept) return controller.enqueue(kept);
					if (drained) {
						controller.close();
						return;
					}
					const { done, value } = await rest.read();
					if (done) controller.close();
					else controller.enqueue(value);
				},
				async cancel(reason) {
					chunks = [];
					await rest.cancel(reason).catch(() => undefined);
				},
			});
		},
		cancel: async () => {
			if (cancelled || bodyTaken) return;
			cancelled = true;
			chunks = [];
			if (!reader) return;
			const open = reader;
			reader = null;
			await open.cancel().catch(() => undefined);
		},
	};
}
