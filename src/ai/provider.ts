/**
 * Talks to the AI provider the owner chose: Cloudflare AI Gateway through the Worker's AI binding,
 * or any service that speaks the OpenAI chat completions or the Anthropic messages format.
 * The rest of the assistant works with the neutral message types below.
 */
import { hostnameOf, safeHttpsUrl } from "../format";
import { readTextLimited } from "../streams";

export const AI_PROVIDERS = ["cloudflare", "openai", "anthropic"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];
export const isAiProvider = (value: unknown): value is AiProvider => AI_PROVIDERS.includes(value as AiProvider);

/** DeepSeek V4.1 Flash as Cloudflare names it (OpenRouter calls it deepseek/deepseek-v4.1-flash-1214). */
export const DEFAULT_CLOUDFLARE_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
export const DEFAULT_GATEWAY = "default";
export const DEFAULT_BASE_URLS = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com" } as const;
export const GATEWAY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
export const MODEL_PATTERN = /^[\w@][\w@.:/+-]{0,199}$/;

export type AiOptions = {
	provider: AiProvider;
	baseUrl: string;
	apiKey: string;
	model: string;
	gateway: string;
	/** An environment value that cannot be used. Nothing is sent anywhere until it is put right. */
	problem?: string;
};

type Json = Record<string, unknown>;
export type ToolSpec = { name: string; description: string; parameters: Json };
/** args is null when the model sent something that is not a JSON object, or was cut off. */
export type ToolCall = { id: string; name: string; args: Json | null };
export type ToolOutput = { id: string; name: string; content: string; error?: boolean };
export type ChatMessage =
	| { role: "user"; text: string; at: number }
	/** `raw` is what the provider wants back unchanged (its reasoning); only for the same setup, named by `from`. */
	| { role: "assistant"; text: string; calls: ToolCall[]; from?: string; raw?: unknown }
	| { role: "tool"; results: ToolOutput[] };
export type CompletionRequest = { system: string; tools: ToolSpec[]; messages: ChatMessage[]; from: string; blockedHosts: string[]; signal?: AbortSignal };
export type Completion = { text: string; calls: ToolCall[]; raw?: unknown };

/** What went wrong, in the provider's words. Never contains the key. */
export class AiError extends Error {}
/** The model declined to answer. */
export class AiRefusal extends Error {}

const TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 16_000;
/** Workers AI models otherwise stop after a small default. */
const MAX_CLOUDFLARE_TOKENS = 8192;

type Format = "openai" | "anthropic";
/** Claude models on AI Gateway take Anthropic's format; everything else there takes OpenAI's. */
const formatOf = (options: AiOptions): Format =>
	options.provider === "cloudflare" ? (options.model.startsWith("anthropic/") ? "anthropic" : "openai") : options.provider;

/** Without the slashes at the end. */
export function trimSlashes(value: string): string {
	let end = value.length;
	while (value[end - 1] === "/") end -= 1;
	return value.slice(0, end);
}

/** Where requests, and so the key, go: the base URL without the endpoint a pasted URL may end in. */
export function effectiveBaseUrl(options: Pick<AiOptions, "provider" | "baseUrl">): string {
	if (options.provider === "cloudflare") return "";
	return trimSlashes(trimSlashes(options.baseUrl || DEFAULT_BASE_URLS[options.provider]).replace(/\/(?:chat\/completions|messages)$/, ""));
}

function endpoint(options: AiOptions): string {
	const base = effectiveBaseUrl(options);
	if (options.provider === "openai") return `${base}/chat/completions`;
	return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
}

/** The headers that carry the key, for the openai and anthropic formats. */
export function providerHeaders(options: AiOptions): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json" };
	if (options.provider === "anthropic") headers["anthropic-version"] = "2023-06-01";
	if (options.apiKey && options.provider === "anthropic") headers["x-api-key"] = options.apiKey;
	else if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
	return headers;
}

/** Names the setup an answer came from, so `raw` parts only go back to where they came from. */
export async function setupFingerprint(options: AiOptions, system: string, tools: ToolSpec[]): Promise<string> {
	const text = JSON.stringify([options.provider, effectiveBaseUrl(options), options.model, system, tools]);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...digest.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const userText = (message: { text: string; at: number }) => `${message.text}\n\n[Sent ${new Date(message.at * 1000).toISOString()}]`;

function parseArgs(value: unknown): Json | null {
	if (isObject(value)) return value;
	if (typeof value !== "string") return null;
	if (!value.trim()) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return isObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** Ids tie an answer to its call: a missing or repeated one gets a new one. */
function callId(value: unknown, seen: Set<string>): string {
	const id = typeof value === "string" && value && value.length <= 200 && !seen.has(value) ? value : `call_${crypto.randomUUID().replace(/-/g, "")}`;
	seen.add(id);
	return id;
}

export function openAiBody(options: AiOptions, system: string, tools: ToolSpec[], messages: ChatMessage[], from: string): Json {
	const out: Json[] = [{ role: "system", content: system }];
	for (const message of messages) {
		if (message.role === "user") out.push({ role: "user", content: userText(message) });
		else if (message.role === "tool") for (const result of message.results) out.push({ role: "tool", tool_call_id: result.id, content: result.content });
		else {
			const calls = message.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }));
			out.push({
				role: "assistant",
				content: message.text || (calls.length ? null : ""),
				...(calls.length ? { tool_calls: calls } : {}),
				// DeepSeek and others want their reasoning back while a tool loop goes on.
				...(message.from === from && isObject(message.raw) ? message.raw : {}),
			});
		}
	}
	return {
		...(options.provider === "cloudflare" ? { max_completion_tokens: MAX_CLOUDFLARE_TOKENS } : { model: options.model }),
		messages: out,
		...(tools.length ? { tools: tools.map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } })) } : {}),
	};
}

export function parseOpenAi(body: unknown): Completion {
	const choice = isObject(body) && Array.isArray(body.choices) ? (body.choices[0] as unknown) : null;
	const message = isObject(choice) ? choice.message : null;
	if (!isObject(message)) throw new AiError("The answer is not in the OpenAI chat completions format.");
	const content = Array.isArray(message.content)
		? message.content.map((part) => (isObject(part) && typeof part.text === "string" ? part.text : "")).join("")
		: message.content;
	const seen = new Set<string>();
	const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).flatMap((call): ToolCall[] => {
		const fn = isObject(call) ? call.function : null;
		return isObject(call) && isObject(fn) && typeof fn.name === "string" ? [{ id: callId(call.id, seen), name: fn.name, args: parseArgs(fn.arguments) }] : [];
	});
	const text = typeof content === "string" ? content.trim() : "";
	if (!text && !calls.length && typeof message.refusal === "string" && message.refusal) throw new AiRefusal(message.refusal);
	const reasoning = (["reasoning_content", "reasoning"] as const).find((key) => typeof message[key] === "string" && message[key]);
	return { text, calls, ...(reasoning ? { raw: { [reasoning]: message[reasoning] } } : {}) };
}

export function anthropicBody(options: AiOptions, system: string, tools: ToolSpec[], messages: ChatMessage[], from: string): Json {
	const out = messages.map((message): Json => {
		if (message.role === "user") return { role: "user", content: userText(message) };
		if (message.role === "tool") {
			return {
				role: "user",
				content: message.results.map((result) => ({ type: "tool_result", tool_use_id: result.id, content: result.content, ...(result.error ? { is_error: true } : {}) })),
			};
		}
		if (message.from === from && Array.isArray(message.raw) && message.raw.length) return { role: "assistant", content: message.raw };
		const blocks: Json[] = message.calls.map((call) => ({ type: "tool_use", id: call.id, name: call.name, input: call.args ?? {} }));
		if (message.text || !blocks.length) blocks.unshift({ type: "text", text: message.text || "(no answer)" });
		return { role: "assistant", content: blocks };
	});
	return {
		...(options.provider === "cloudflare" ? {} : { model: options.model }),
		max_tokens: MAX_OUTPUT_TOKENS,
		system,
		messages: out,
		...(tools.length ? { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) } : {}),
		// Compatible services may not know the field, so only Anthropic itself gets it.
		...(options.provider === "anthropic" && hostnameOf(effectiveBaseUrl(options)) === "api.anthropic.com" ? { cache_control: { type: "ephemeral" } } : {}),
	};
}

export function parseAnthropic(body: unknown): Completion {
	if (!isObject(body) || !Array.isArray(body.content)) throw new AiError("The answer is not in the Anthropic messages format.");
	if (body.stop_reason === "refusal") throw new AiRefusal("refusal");
	if (body.stop_reason === "schema_enforcement_failed") throw new AiError("The model's answer did not match its tools. Try again.");
	const blocks = body.content.filter(isObject);
	const seen = new Set<string>();
	const calls: ToolCall[] = [];
	for (const block of blocks) {
		if (block.type !== "tool_use" || typeof block.name !== "string") continue;
		block.id = callId(block.id, seen);
		// Cut off (max_tokens): the input may be incomplete, so the call must not run.
		calls.push({ id: block.id as string, name: block.name, args: body.stop_reason === "tool_use" ? parseArgs(block.input) : null });
	}
	const text = blocks.map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : "")).join("").trim();
	return { text, calls, raw: blocks };
}

/** A provider's error text: short, on one line, and without the key should the provider repeat it. */
export function errorDetail(text: string, apiKey: string): string {
	let detail = text;
	try {
		const body: unknown = JSON.parse(text);
		const error = isObject(body) ? (body.error ?? (Array.isArray(body.errors) ? body.errors[0] : null) ?? body.message) : null;
		const message = isObject(error) ? error.message : error;
		if (typeof message === "string") detail = message;
	} catch {
		// Not JSON: the text itself.
	}
	if (apiKey) detail = detail.replaceAll(apiKey, "…");
	return detail.replace(/\p{Cf}+/gu, "").replace(/\p{Cc}+/gu, " ").trim().slice(0, 300);
}

/** Asks the model once. An answer has text, tool calls or both. */
export async function complete(env: Env, options: AiOptions, request: CompletionRequest): Promise<Completion> {
	if (options.problem) throw new AiError(options.problem);
	if (!options.model) throw new AiError("No model is set.");
	const answer = await send(env, options, request);
	if (!answer.text && !answer.calls.length) throw new AiError("The answer is empty.");
	return answer;
}

async function send(
	env: Env,
	options: AiOptions,
	request: CompletionRequest,
): Promise<Completion> {
	const format = formatOf(options);
	const parse = format === "openai" ? parseOpenAi : parseAnthropic;
	const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(request.signal ? [request.signal] : [])]);
	if (signal.aborted) throw new AiError("Stopped.");
	if (options.provider === "cloudflare") {
		if (!env.AI) throw new AiError('This Worker has no AI binding. Add "ai": { "binding": "AI" } to its Wrangler configuration and deploy again.');
		const body = (format === "openai" ? openAiBody : anthropicBody)(options, request.system, request.tools, request.messages, request.from);
		let answer: unknown;
		try {
			// collectLog: the gateway would otherwise keep the whole conversation in its logs.
			answer = await env.AI.run(options.model as string, body, { gateway: { id: options.gateway || DEFAULT_GATEWAY, collectLog: false }, signal });
		} catch (error) {
			throw new AiError(signal.aborted ? "No answer in time." : errorDetail(error instanceof Error ? error.message : String(error), ""));
		}
		return parse(answer);
	}
	const base = safeHttpsUrl(effectiveBaseUrl(options), request.blockedHosts);
	if (!base || base.search || base.hash) throw new AiError("The base URL must be a public https address.");
	const url = safeHttpsUrl(endpoint(options), request.blockedHosts);
	if (!url || url.search || url.hash) throw new AiError("The base URL must be a public https address.");
	const body = (format === "openai" ? openAiBody : anthropicBody)(options, request.system, request.tools, request.messages, request.from);
	const headers = { ...providerHeaders(options), "Content-Type": "application/json" };
	let status: number;
	let text: string | null;
	try {
		// Redirects are not followed: the key and the conversation go only where the owner said.
		const response = await fetch(url, { method: "POST", redirect: "manual", headers, body: JSON.stringify(body), signal });
		status = response.status;
		text = await readTextLimited(response, MAX_RESPONSE_BYTES);
	} catch (error) {
		throw new AiError(signal.aborted ? "No answer in time." : errorDetail(error instanceof Error ? error.message : String(error), options.apiKey));
	}
	if (status < 200 || status > 299) throw new AiError(`HTTP ${status}${text ? `: ${errorDetail(text, options.apiKey)}` : ""}`);
	if (text === null) throw new AiError("The answer is too large.");
	let answer: unknown;
	try {
		answer = JSON.parse(text);
	} catch {
		throw new AiError("The answer is not JSON. Check the base URL.");
	}
	return parse(answer);
}
