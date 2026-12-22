/**
 * Finds the models a provider offers, for the settings page: its own list (GET /v1/models), with
 * names, context size, prices and tool support from models.dev, a public catalog. Only the name of
 * the provider is sent to models.dev. Cloudflare documents no such list for its AI binding, so there
 * the catalog is the list.
 */
import { safeHttpsUrl } from "../format";
import { readTextLimited } from "../streams";
import { AiError, effectiveBaseUrl, errorDetail, isAiEffort, MODEL_PATTERN, providerHeaders, type AiEffort, type AiOptions } from "./provider";

/** Prices are US dollars per million tokens. tools is missing when nobody says. */
export type ModelInfo = { id: string; name?: string; context?: number; input?: number; output?: number; tools?: boolean; effort?: AiEffort[]; released?: string };

// One small file per provider; the single file with everything takes too much CPU for the Free plan.
const CATALOG = "https://models.dev/experimental/v2.0";
const CATALOG_CACHE_SECONDS = 86400;
const TIMEOUT_MS = 15_000;
const MAX_LIST_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 1000;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const objectAt = (value: unknown, key: string): Json => (isObject(value) && isObject(value[key]) ? value[key] : {});
const textOf = (value: unknown, max: number) => (typeof value === "string" && value ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, max) : undefined);
const numberOf = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
/** Leaves out what is unknown, so merging never replaces a value with nothing. */
const known = (info: ModelInfo): ModelInfo => Object.fromEntries(Object.entries(info).filter(([, value]) => value !== undefined)) as ModelInfo;

/** A models.dev file, or null: the catalog is a help, never a need. */
async function catalogFile(path: string): Promise<unknown> {
	try {
		const response = await fetch(`${CATALOG}/${path}`, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": CATALOG_CACHE_SECONDS } } } as RequestInit);
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		const text = await readTextLimited(response, MAX_LIST_BYTES);
		return text === null ? null : (JSON.parse(text) as unknown);
	} catch {
		return null;
	}
}

/** The chat models of one models.dev provider, by id. */
async function catalogModels(provider: string): Promise<Map<string, ModelInfo>> {
	const models = objectAt(await catalogFile(`providers/${provider}.json`), "models");
	const found = new Map<string, ModelInfo>();
	for (const [id, model] of Object.entries(models)) {
		if (!isObject(model) || (model.type !== undefined && model.type !== "chat")) continue;
		const cost = objectAt(objectAt(model, "cost"), "text");
		const tools = objectAt(objectAt(model, "capabilities"), "tools").supported;
		const { effort } = objectAt(objectAt(model, "capabilities"), "reasoning");
		found.set(
			id,
			known({
				id,
				name: textOf(model.name, 100),
				context: numberOf(objectAt(model, "limit").context),
				input: numberOf(objectAt(cost, "input").price),
				output: numberOf(objectAt(cost, "output").price),
				tools: typeof tools === "boolean" ? tools : undefined,
				effort: Array.isArray(effort) ? [...new Set(effort.filter(isAiEffort))] : undefined,
				released: textOf(model.release_date, 10),
			}),
		);
	}
	return found;
}

/** The domain someone registered: api.vendor.com and docs.vendor.com are the same vendor. */
function site(host: string): string {
	const labels = host.split(".");
	return labels.slice(labels.length > 2 && /^(?:com|co|net|org)$/.test(labels.at(-2)!) ? -3 : -2).join(".");
}

/** Which models.dev provider answers at this host, going by where its documentation is. */
async function catalogProvider(host: string): Promise<string | null> {
	if (host === "api.openai.com") return "openai";
	if (host === "api.anthropic.com") return "anthropic";
	const same = Object.entries(objectAt(await catalogFile("index.json"), "providers")).filter(([id, provider]) => {
		const doc = isObject(provider) && typeof provider.doc === "string" && URL.canParse(provider.doc) ? new URL(provider.doc).hostname : "";
		return !!doc && site(doc) === site(host) && /^[\w-]{1,60}$/.test(id);
	});
	return (same.find(([id]) => host.split(".").includes(id)) ?? same[0])?.[0] ?? null;
}

/** The provider's own list. OpenAI's and Anthropic's formats both hold it in `data`. */
async function listedModels(options: AiOptions, baseUrl: URL, blockedHosts: string[]): Promise<ModelInfo[]> {
	const base = effectiveBaseUrl(options);
	const path = options.provider === "anthropic" ? `${base.endsWith("/v1") ? "" : "/v1"}/models?limit=1000` : "/models";
	const url = safeHttpsUrl(`${base}${path}`, blockedHosts);
	if (!url || url.origin !== baseUrl.origin) throw new AiError("The base URL must be a public https address.");
	let status: number;
	let text: string | null;
	try {
		// Redirects are not followed: the key goes only where the owner said.
		const response = await fetch(url, { redirect: "manual", headers: providerHeaders(options), signal: AbortSignal.timeout(TIMEOUT_MS) });
		status = response.status;
		text = await readTextLimited(response, MAX_LIST_BYTES);
	} catch (error) {
		throw new AiError(errorDetail(error instanceof Error ? error.message : String(error), options.apiKey));
	}
	if (status < 200 || status > 299) throw new AiError(`HTTP ${status}${text ? `: ${errorDetail(text, options.apiKey)}` : ""}`);
	if (text === null) throw new AiError("The model list is too large.");
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new AiError("The model list is not JSON. Check the base URL.");
	}
	const data = isObject(body) ? body.data : body;
	if (!Array.isArray(data)) throw new AiError("The service sent no model list.");
	return data
		.filter((model): model is Json & { id: string } => isObject(model) && typeof model.id === "string" && MODEL_PATTERN.test(model.id))
		.slice(0, MAX_MODELS)
		.map((model) =>
			known({
				id: model.id,
				name: textOf(model.display_name, 100) ?? textOf(model.name, 100),
				context: numberOf(model.max_input_tokens) ?? numberOf(model.context_length),
			}),
		);
}

/** Models that can call tools first, then those nobody describes; the newest first in each group. */
function sorted(models: ModelInfo[]): ModelInfo[] {
	const rank = (model: ModelInfo) => (model.tools === true ? 0 : model.tools === undefined ? 1 : 2);
	return models.sort((left, right) => rank(left) - rank(right) || (right.released ?? "").localeCompare(left.released ?? ""));
}

export async function findModels(options: AiOptions, blockedHosts: string[]): Promise<ModelInfo[]> {
	if (options.problem) throw new AiError(options.problem);
	if (options.provider === "cloudflare") {
		const lists = await Promise.all([catalogModels("cloudflare-workers-ai"), catalogModels("cloudflare-ai-gateway")]);
		return sorted([...new Map(lists.flatMap((list) => [...list])).values()].filter((model) => MODEL_PATTERN.test(model.id))).slice(0, MAX_MODELS);
	}
	const baseUrl = safeHttpsUrl(effectiveBaseUrl(options), blockedHosts);
	if (!baseUrl || baseUrl.search || baseUrl.hash) throw new AiError("The base URL must be a public https address.");
	const [models, provider] = await Promise.all([listedModels(options, baseUrl, blockedHosts), catalogProvider(baseUrl.hostname)]);
	if (!provider || !models.length) return models;
	const catalog = await catalogModels(provider);
	return sorted(
		models.map((model) => {
			// Some lists write "models/name", and some names end in the date of a snapshot.
			const id = model.id.replace(/^models\//, "");
			const info = catalog.get(model.id) ?? catalog.get(id) ?? catalog.get(id.replace(/-\d{8}$/, ""));
			return { ...info, ...model };
		}),
	);
}
