/**
 * Asks a decision model yes-or-no questions about something and gets a probability for each. Most of these
 * models are called the same way (the "System One" request that TypeSafe's Jev introduced: a state, questions by
 * id, and answers under the same ids): Cloudflare's Clef through the Worker's AI binding, others over HTTPS.
 * OpenAI's Decisions API has a request of its own.
 */
import { safeHttpsUrl } from "./format";
import { readTextLimited } from "./streams";

export const DECISION_PROVIDERS = ["cloudflare", "typesafe", "openrouter", "openai", "baseten", "systemone"] as const;
export type DecisionProvider = (typeof DECISION_PROVIDERS)[number];
export const isDecisionProvider = (value: unknown): value is DecisionProvider => DECISION_PROVIDERS.includes(value as DecisionProvider);

/** Names are the same in every language. The last provider, any other address, is named by a message. */
export const DECISION_PROVIDER_NAMES: Record<Exclude<DecisionProvider, "systemone">, string> = {
	cloudflare: "Cloudflare Workers AI (Clef)",
	typesafe: "TypeSafe (Jev)",
	openrouter: "OpenRouter",
	openai: "OpenAI (Decisions)",
	baseten: "Baseten",
};
/** Fixed, so a stored key goes nowhere else without the provider being changed. */
const ENDPOINTS: Partial<Record<DecisionProvider, string>> = {
	typesafe: "https://api.typesafe.ai/v1/systemone",
	openrouter: "https://openrouter.ai/api/v1/decisions",
	openai: "https://api.openai.com/v1/decisions",
	baseten: "https://inference.baseten.co/v1/systemone",
};
export const DEFAULT_DECISION_MODELS: Record<DecisionProvider, string> = {
	cloudflare: "@cf/cloudflare/clef-2",
	typesafe: "jev-latest",
	openrouter: "~typesafe/jev-latest",
	openai: "gpt-6-luna",
	baseten: "decision-models/baseten-bison-latest",
	systemone: "",
};
const MODEL = /^[\w@~][\w@~.:/+-]{0,199}$/;
/** On Workers AI only Clef takes these questions. */
const CLEF = /^@cf\/cloudflare\/(clef[\w-]*)$/;
export const isDecisionModel = (provider: DecisionProvider, model: string): boolean => (provider === "cloudflare" ? CLEF : MODEL).test(model);

export type DecisionOptions = {
	provider: DecisionProvider;
	/** For "systemone" alone: where its API is. */
	baseUrl: string;
	apiKey: string;
	/** The one chosen, or the provider's default. Empty when there is neither. */
	model: string;
	/** Nothing was chosen, so `model` is the default. */
	defaultModel?: boolean;
	/** An environment value that cannot be used. Nothing is sent anywhere until it is put right. */
	problem?: string;
};

/** Where the questions, the mail in them and the key go; "" for Cloudflare or when no address is set. */
export function decisionEndpoint({ provider, baseUrl }: Pick<DecisionOptions, "provider" | "baseUrl">): string {
	if (provider !== "systemone") return ENDPOINTS[provider] ?? "";
	const base = baseUrl.trim().replace(/\/{1,10}$/, "");
	return !base || /\/(?:systemone|decisions)$/.test(base) ? base : `${base}/systemone`;
}

/** Whether everything is there that a request takes. */
export function decisionsReady(env: Env, options: DecisionOptions): boolean {
	if (options.problem || !options.model) return false;
	if (options.provider === "cloudflare") return !!env.AI;
	// A server of one's own may take no key.
	return options.provider === "systemone" ? !!decisionEndpoint(options) : !!options.apiKey;
}

export class DecisionError extends Error {}

const MAX_ANSWER_BYTES = 256 * 1024;

function requestBody(options: DecisionOptions, state: Record<string, unknown>, questions: string[]): Record<string, unknown> {
	if (options.provider === "openai") {
		return { model: options.model, input: JSON.stringify(state), questions: questions.map((instructions, index) => ({ type: "predicate", name: `q${index}`, instructions })) };
	}
	return { model: CLEF.exec(options.model)?.[1] ?? options.model, state, questions: Object.fromEntries(questions.map((instructions, index) => [`q${index}`, { type: "noul", instructions }])) };
}

type Answer = { name?: unknown; noul?: unknown; probability?: unknown } | null | undefined;

/** The probability of a yes for each question, in their order. Anything missing or strange makes the whole answer useless. */
function readAnswers(body: unknown, count: number): number[] {
	const answers = (body as { answers?: unknown } | null)?.answers;
	return Array.from({ length: count }, (_, index) => {
		const answer = (Array.isArray(answers) ? answers.find((item: Answer) => item?.name === `q${index}`) : (answers as Record<string, Answer> | undefined)?.[`q${index}`]) as Answer;
		const p = Array.isArray(answers) ? answer?.probability : answer?.noul;
		if (typeof p !== "number" || !(p >= 0 && p <= 1)) throw new DecisionError("not the answer that was asked for");
		return p;
	});
}

/** Asks all questions at once. Throws a DecisionError, which never holds the key or the state, when there is no usable answer in time. */
export async function decide(env: Env, options: DecisionOptions, state: Record<string, unknown>, questions: string[], limits: { timeoutMs: number; blockedHosts: string[] }): Promise<number[]> {
	if (!decisionsReady(env, options)) throw new DecisionError(options.problem ?? "the service, its key or the model is not set");
	const body = requestBody(options, state, questions);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const abort = new AbortController();
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			abort.abort();
			reject(new DecisionError("no answer in time"));
		}, limits.timeoutMs);
	});
	try {
		const answer = options.provider === "cloudflare" ? env.AI.run(options.model as never, body as never) : post(options, body, abort.signal, limits.blockedHosts);
		return readAnswers(await Promise.race([answer, late]), questions.length);
	} catch (error) {
		if (error instanceof DecisionError) throw error;
		throw new DecisionError(withoutKey(error instanceof Error ? error.message : "unknown error", options.apiKey));
	} finally {
		clearTimeout(timer);
	}
}

const withoutKey = (text: string, key: string) => (key ? text.replaceAll(key, "…") : text).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);

async function post(options: DecisionOptions, body: Record<string, unknown>, signal: AbortSignal, blockedHosts: string[]): Promise<unknown> {
	const url = safeHttpsUrl(decisionEndpoint(options), blockedHosts);
	if (!url || url.search || url.hash) throw new DecisionError("the address must be a public https address");
	const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
	// Microsoft Foundry takes its keys in a header of their own.
	if (options.apiKey && url.hostname.endsWith(".azure.com")) headers["api-key"] = options.apiKey;
	else if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
	// Redirects are not followed: the key and the mail go only where the owner said.
	const response = await fetch(url.href, { method: "POST", redirect: "manual", headers, body: JSON.stringify(body), signal });
	const text = await readTextLimited(response, MAX_ANSWER_BYTES);
	if (!response.ok) throw new DecisionError(`HTTP ${response.status}${text ? `: ${withoutKey(text, options.apiKey)}` : ""}`);
	try {
		return JSON.parse(text ?? "");
	} catch {
		throw new DecisionError("the answer is not JSON");
	}
}
