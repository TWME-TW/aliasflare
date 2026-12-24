/**
 * Reads the event streams of both formats. The pieces are put together to the answer the provider
 * would have sent in one go, so the same parsers check either kind.
 */
export type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

/** What went wrong, in the provider's words. Never contains the key. */
export class AiError extends Error {}

/** A piece of an answer as it comes in. `name` is there when a tool call begins; `tokens` is what this answer has so far. */
export type LivePart = { kind: "thinking" | "text" | "tool"; text: string; name?: string; tokens: number };
type Listener = (part: LivePart) => void;

/** Every token comes in an event of a few hundred bytes. */
const MAX_STREAM_BYTES = 64 * 1024 * 1024;
const MAX_ANSWER_LENGTH = 2 * 1024 * 1024;
const MAX_CALLS = 64;
const MAX_BLOCKS = 256;

const INCOMPLETE = "The answer stopped in the middle.";

/** About how many tokens a text has: the exact count comes with the end of the answer, if at all. */
export function estimateTokens(text: string): number {
	let plain = 0;
	for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) < 0x250) plain += 1;
	return plain / 4 + (text.length - plain) * 0.7;
}

/** Calls back with each event's JSON, or with null for the end mark of the OpenAI format. */
async function readEvents(stream: ReadableStream<Uint8Array>, signal: AbortSignal, onEvent: (event: unknown) => void): Promise<void> {
	const reader = stream.getReader();
	const cancel = () => void reader.cancel().catch(() => undefined);
	signal.addEventListener("abort", cancel, { once: true });
	const decoder = new TextDecoder();
	let rest = "";
	let total = 0;
	const emitLine = (line: string) => {
		// Both formats put an event's data on one line and repeat its name there.
		if (!line.startsWith("data:")) return;
		const data = line.slice(5).trim();
		if (data === "[DONE]") onEvent(null);
		else if (data) onEvent(JSON.parse(data));
	};
	try {
		for (;;) {
			// Aborting cancels the stream, which also ends a read that waits.
			const { done, value } = await reader.read();
			if (signal.aborted) throw new AiError(INCOMPLETE);
			total += value?.byteLength ?? 0;
			const scanFrom = rest.length;
			rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
			if (total > MAX_STREAM_BYTES || rest.length > MAX_ANSWER_LENGTH) throw new AiError("The answer is too large.");
			// Scan only newly appended bytes for newlines so large single-line events stay O(N).
			let lineStart = 0;
			let nl = rest.indexOf("\n", scanFrom);
			while (nl >= 0) {
				emitLine(rest.slice(lineStart, nl));
				lineStart = nl + 1;
				nl = rest.indexOf("\n", lineStart);
			}
			if (lineStart > 0) rest = rest.slice(lineStart);
			if (done) {
				if (rest) emitLine(rest);
				rest = "";
				return;
			}
		}
	} catch (error) {
		cancel();
		throw error instanceof SyntaxError ? new AiError("A part of the answer is not JSON.") : error;
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

/** Counts what has come in and passes it on. */
function meter(onPart: Listener) {
	let tokens = 0;
	let length = 0;
	const charge = (size: number) => {
		length += size;
		if (length > MAX_ANSWER_LENGTH) throw new AiError("The answer is too large.");
	};
	return {
		charge,
		exact(count: unknown) {
			if (typeof count === "number" && Number.isFinite(count) && count > tokens) tokens = count;
		},
		/** `text` counts; it is passed on unless it is a tool's arguments. */
		add(kind: LivePart["kind"], text: string, name?: string) {
			charge(text.length);
			tokens += estimateTokens(text);
			onPart({ kind, text: kind === "tool" ? "" : text, ...(name ? { name } : {}), tokens: Math.ceil(tokens) });
		},
	};
}

export async function readOpenAiStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal, onPart: Listener): Promise<Json> {
	const count = meter(onPart);
	const said: Record<string, string> = {};
	const calls = new Map<unknown, { id: unknown; function: { name: string; arguments: string } }>();
	let lastKey: unknown;
	let lastIndex: unknown;
	let usage: Json | undefined;
	let finish: unknown;
	let ended = false;
	const add = (field: string, kind: LivePart["kind"], text: unknown) => {
		if (typeof text !== "string" || !text) return;
		said[field] = (said[field] ?? "") + text;
		count.add(kind, text);
	};
	await readEvents(stream, signal, (event) => {
		if (event === null) ended = true;
		if (!isObject(event)) return;
		if (event.error) throw new AiError(JSON.stringify(event));
		if (isObject(event.usage)) {
			usage = event.usage;
			count.exact(usage.completion_tokens);
		}
		const choice: unknown = Array.isArray(event.choices) ? event.choices[0] : null;
		if (!isObject(choice)) return;
		finish = choice.finish_reason ?? finish;
		const delta = choice.delta;
		if (!isObject(delta)) return;
		add("reasoning_content", "thinking", delta.reasoning_content);
		// Some services send the same reasoning under both names.
		if (!delta.reasoning_content) add("reasoning", "thinking", delta.reasoning);
		if (Array.isArray(delta.content)) for (const part of delta.content) add("content", "text", isObject(part) ? part.text : null);
		else add("content", "text", delta.content);
		add("refusal", "text", delta.refusal);
		for (const part of Array.isArray(delta.tool_calls) ? (delta.tool_calls as unknown[]) : []) {
			if (!isObject(part)) continue;
			const fn = isObject(part.function) ? part.function : {};
			const args = typeof fn.arguments === "string" ? fn.arguments : isObject(fn.arguments) ? JSON.stringify(fn.arguments) : "";
			// Without an index, an id begins a new call and anything else belongs to the last one.
			let key = part.index ?? (part.id ? `id:${String(part.id)}` : lastKey);
			// Some services give calls made together the same index: one that names a tool under another id is
			// a call of its own, and what follows without an id belongs to the last.
			const same = calls.get(key);
			if (same && part.id && same.id && part.id !== same.id && (fn.name || calls.has(`id:${String(part.id)}`))) key = `id:${String(part.id)}`;
			else if (same && !part.id && typeof lastKey === "string" && calls.get(lastKey) && part.index === lastIndex) key = lastKey;
			const known = calls.get(key);
			if (known) {
				known.function.arguments += args;
				count.add("tool", args);
			} else {
				if (calls.size >= MAX_CALLS) throw new AiError("The answer is too large.");
				const name = typeof fn.name === "string" ? fn.name : "";
				calls.set(key, { id: part.id, function: { name, arguments: args } });
				lastKey = key;
				lastIndex = part.index;
				const idLen = typeof part.id === "string" ? part.id.length : 0;
				count.charge(64 + idLen);
				count.add("tool", name + args, name);
			}
		}
	});
	if (signal.aborted || (!ended && !finish)) throw new AiError(INCOMPLETE);
	return { choices: [{ message: { ...said, ...(calls.size ? { tool_calls: [...calls.values()] } : {}) }, finish_reason: finish ?? null }], ...(usage ? { usage } : {}) };
}

export async function readAnthropicStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal, onPart: Listener): Promise<Json> {
	const count = meter(onPart);
	const blocks = new Map<unknown, Json>();
	/** The input of a tool call comes as pieces of JSON text. */
	const inputs = new Map<unknown, string>();
	let usage: Json = {};
	let stopReason: string | null | undefined;
	let ended = false;
	await readEvents(stream, signal, (event) => {
		if (!isObject(event)) return;
		if (event.type === "error") throw new AiError(JSON.stringify(event));
		if (event.type === "message_stop") ended = true;
		if (event.type === "message_start" && isObject(event.message) && isObject(event.message.usage)) usage = event.message.usage;
		if (event.type === "message_delta") {
			if (isObject(event.delta) && (typeof event.delta.stop_reason === "string" || event.delta.stop_reason === null)) {
				stopReason = event.delta.stop_reason;
			}
			if (isObject(event.usage)) {
				usage = { ...usage, ...event.usage };
				count.exact(usage.output_tokens);
			}
		}
		if (event.type === "content_block_start" && isObject(event.content_block)) {
			if (!blocks.has(event.index) && blocks.size >= MAX_BLOCKS) throw new AiError("The answer is too large.");
			const block = { ...event.content_block };
			const initial =
				(block.type === "text" && typeof block.text === "string" ? block.text.length : 0) +
				(block.type === "thinking" && typeof block.thinking === "string" ? block.thinking.length : 0);
			count.charge(Math.max(0, JSON.stringify(block).length - initial));
			blocks.set(event.index, block);
			if (block.type === "tool_use") {
				inputs.set(event.index, "");
				count.add("tool", "", typeof block.name === "string" ? block.name : undefined);
			} else if (block.type === "thinking") count.add("thinking", typeof block.thinking === "string" ? block.thinking : "");
			else if (block.type === "text" && typeof block.text === "string" && block.text) count.add("text", block.text);
		}
		const block = blocks.get(event.index);
		if (event.type !== "content_block_delta" || !block || !isObject(event.delta)) return;
		const { delta } = event;
		if (delta.type === "text_delta" && typeof delta.text === "string") {
			block.text = `${typeof block.text === "string" ? block.text : ""}${delta.text}`;
			count.add("text", delta.text);
		} else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
			block.thinking = `${typeof block.thinking === "string" ? block.thinking : ""}${delta.thinking}`;
			count.add("thinking", delta.thinking);
		} else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
			block.signature = `${typeof block.signature === "string" ? block.signature : ""}${delta.signature}`;
			count.charge(delta.signature.length);
		} else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
			inputs.set(event.index, (inputs.get(event.index) ?? "") + delta.partial_json);
			count.add("tool", delta.partial_json);
		}
	});
	if (signal.aborted || !ended) throw new AiError(INCOMPLETE);
	// The parser reads the text as JSON, and puts an empty input where it is not complete.
	for (const [index, input] of inputs) if (input) blocks.get(index)!.input = input;
	return { content: [...blocks.values()], ...(stopReason !== undefined ? { stop_reason: stopReason } : {}), usage };
}
