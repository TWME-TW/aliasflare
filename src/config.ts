/**
 * Connection settings. They are entered on the dashboard after the first passkey is
 * registered and kept in D1, so a deploy needs no secrets. An environment variable or
 * secret of the same name, when set, overrides the stored value.
 */
import { hostnameOf, randomToken, safeHttpsUrl } from "./format";
import type { MessageKey } from "./i18n";
import { isOutboundProvider, normalizeOutboundOptions, type OutboundOptions, type OutboundProvider } from "./outbound";
import { AI_EFFORTS, AI_MAX_TOKENS_RANGE, AI_TIMEOUT_RANGE, DEFAULT_CLOUDFLARE_MODEL, DEFAULT_GATEWAY, effectiveBaseUrl, GATEWAY_PATTERN, isAiEffort, isAiProvider, MODEL_PATTERN, parseWithin, type AiOptions } from "./ai/provider";
import { decisionEndpoint, DEFAULT_DECISION_MODELS, isDecisionModel, isDecisionProvider, type DecisionOptions } from "./decisions";
import { DEFAULT_S3_OPTIONS, normalizeS3Bucket, normalizeS3Prefix, validS3Endpoint, type S3Options } from "./storage";

export type AppConfig = {
	mailflareUrl: string;
	mailflareApiKey: string;
	webhookSecret: string;
	signingSecret: string;
	publicUrl: string;
	/**
	 * Origin for links in forwarded mail: the public URL, or else the address the dashboard was
	 * last opened on, since mail arriving through Email Routing comes with no request URL.
	 */
	siteOrigin: string;
	/** Cloudflare API token that lets the dashboard set up Email Routing and Email Sending. */
	cloudflareApiToken: string;
	/** This Worker's name, which the Email Routing rule sends mail to. */
	workerName: string;
	/** What sends mail to other people (replies, unsubscribe mail). */
	outboundProvider: OutboundProvider;
	outboundApiKey: string;
	/** The provider's other settings (SMTP server, AWS region, the custom request…). */
	outboundOptions: OutboundOptions;
	/**
	 * The Workers plan. Free allows 50 subrequests (fetches and D1 queries) and 10 ms of CPU per
	 * request, so imports are smaller and large messages are passed through unchanged.
	 */
	workersPlan: WorkersPlan;
	mailflareService?: Fetcher;
	/** Optional S3-compatible object storage for the built-in mailbox (AWS S3, Backblaze B2, MinIO, R2 S3 API...). */
	mailboxS3: S3Options;
	/** What answers in the AI assistant. */
	ai: AiOptions;
	/** What sorts mail into categories. */
	decisions: DecisionOptions;
};

export const WORKERS_PLANS = ["free", "paid"] as const;
export type WorkersPlan = (typeof WORKERS_PLANS)[number];
export const isWorkersPlan = (value: unknown): value is WorkersPlan => WORKERS_PLANS.includes(value as WorkersPlan);

/**
 * The hosts this deployment answers on, for the checks that call an address the owner typed: a
 * request from here to here would be a loop. Same list outbound.ts and unsubscribe.ts use.
 */
export function ownHosts(config: AppConfig): string[] {
	return [config.publicUrl, config.siteOrigin, config.mailflareUrl].map(hostnameOf).filter((host): host is string => !!host);
}

type StoredKey =
	| "mailflareUrl"
	| "mailflareApiKey"
	| "webhookSecret"
	| "signingSecret"
	| "publicUrl"
	| "cloudflareApiToken"
	| "workerName"
	| "outboundProvider"
	| "outboundApiKey"
	| "outboundOptions"
	| "workersPlan"
	| "mailboxS3Endpoint"
	| "mailboxS3Bucket"
	| "mailboxS3Region"
	| "mailboxS3AccessKeyId"
	| "mailboxS3SecretAccessKey"
	| "mailboxS3PathStyle"
	| "mailboxS3Prefix"
	| "aiProvider"
	| "aiBaseUrl"
	| "aiApiKey"
	| "aiModel"
	| "aiGateway"
	| "aiEffort"
	| "aiMaxTokens"
	| "aiTimeout"
	| "decisionProvider"
	| "decisionBaseUrl"
	| "decisionApiKey"
	| "decisionModel";

const ENV_OVERRIDES: Record<StoredKey, keyof Env> = {
	mailflareUrl: "MAILFLARE_URL",
	mailflareApiKey: "MAILFLARE_API_KEY",
	webhookSecret: "WEBHOOK_SECRET",
	signingSecret: "SIGNING_SECRET",
	publicUrl: "PUBLIC_URL",
	cloudflareApiToken: "CLOUDFLARE_API_TOKEN",
	workerName: "WORKER_NAME",
	outboundProvider: "OUTBOUND_PROVIDER",
	outboundApiKey: "OUTBOUND_API_KEY",
	outboundOptions: "OUTBOUND_OPTIONS",
	workersPlan: "WORKERS_PLAN",
	mailboxS3Endpoint: "MAILBOX_S3_ENDPOINT",
	mailboxS3Bucket: "MAILBOX_S3_BUCKET",
	mailboxS3Region: "MAILBOX_S3_REGION",
	mailboxS3AccessKeyId: "MAILBOX_S3_ACCESS_KEY_ID",
	mailboxS3SecretAccessKey: "MAILBOX_S3_SECRET_ACCESS_KEY",
	mailboxS3PathStyle: "MAILBOX_S3_PATH_STYLE",
	mailboxS3Prefix: "MAILBOX_S3_PREFIX",
	aiProvider: "AI_PROVIDER",
	aiBaseUrl: "AI_BASE_URL",
	aiApiKey: "AI_API_KEY",
	aiModel: "AI_MODEL",
	aiGateway: "AI_GATEWAY",
	aiEffort: "AI_EFFORT",
	aiMaxTokens: "AI_MAX_TOKENS",
	aiTimeout: "AI_TIMEOUT",
	decisionProvider: "DECISION_PROVIDER",
	decisionBaseUrl: "DECISION_BASE_URL",
	decisionApiKey: "DECISION_API_KEY",
	decisionModel: "DECISION_MODEL",
};

/** Which values come from the environment, so the dashboard can show them as fixed. */
export function envOverrides(env: Env): Set<StoredKey> {
	const set = new Set<StoredKey>();
	for (const [key, name] of Object.entries(ENV_OVERRIDES) as [StoredKey, keyof Env][]) {
		const value = env[name];
		if (typeof value === "string" && value.trim()) set.add(key);
	}
	return set;
}

async function readStored(db: D1Database): Promise<Partial<Record<StoredKey | "siteOrigin", string>>> {
	const { results } = await db.prepare("SELECT key, value FROM config").all<{ key: StoredKey | "siteOrigin"; value: string }>();
	return Object.fromEntries(results.map((row) => [row.key, row.value]));
}

export async function saveConfig(db: D1Database, values: Partial<Record<StoredKey | "siteOrigin", string>>): Promise<void> {
	const statement = db.prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
	const entries = Object.entries(values).filter(([, value]) => typeof value === "string");
	if (entries.length) await db.batch(entries.map(([key, value]) => statement.bind(key, value)));
}

/** The outbound options that decide where the provider's key goes, or what carries it. */
const KEY_DESTINATION_OPTIONS = ["smtpHost", "smtpPort", "smtpSecurity", "mailgunRegion", "sesRegion", "customUrl", "customHeaders", "customBody"] as const;

/**
 * True when saving these values would send a stored key somewhere new: another Mailflare address or
 * another provider, server or custom request (for mail or for the AI assistant), with the key itself left as it was. A key typed along
 * with the change replaces the stored one, so nothing stored leaves.
 */
export function redirectsStoredKey(config: AppConfig, values: Partial<Record<StoredKey, string>>): boolean {
	if (config.mailflareApiKey && !values.mailflareApiKey && values.mailflareUrl && values.mailflareUrl !== config.mailflareUrl) return true;
	// Cloudflare's binding takes no key, so a change to it sends nothing.
	if (config.ai.apiKey && !values.aiApiKey && redirectsAssistant(config, values)) return true;
	if (config.mailboxS3.secretAccessKey && !values.mailboxS3SecretAccessKey) {
		// A new endpoint or bucket is redirectsMailCopies' business; the stored secret itself also moves
		// when the URL style or signing region changes, since virtual-host style signs for the bucket's own host.
		const endpoint = validS3Endpoint(values.mailboxS3Endpoint ?? config.mailboxS3.endpoint) ?? "";
		const bucket = normalizeS3Bucket(values.mailboxS3Bucket ?? config.mailboxS3.bucket);
		const pathStyleRaw = values.mailboxS3PathStyle ?? (config.mailboxS3.pathStyle ? "true" : "false");
		const pathStyle = pathStyleRaw !== "false" && pathStyleRaw !== "0";
		const region = values.mailboxS3Region?.trim();
		if (endpoint && bucket && (pathStyle !== config.mailboxS3.pathStyle || (!!region && region !== config.mailboxS3.region))) return true;
	}
	if (!config.outboundApiKey || values.outboundApiKey) return false;
	if (values.outboundProvider && values.outboundProvider !== config.outboundProvider) return true;
	return !!values.outboundOptions && changesKeyDestination(config, values.outboundOptions);
}

function changesKeyDestination(config: AppConfig, outboundOptions: string): boolean {
	const next = normalizeOutboundOptions(JSON.parse(outboundOptions));
	// Browsers send line breaks as CRLF, whatever was stored.
	const plain = (value: string | number) => String(value).replace(/\r\n?/g, "\n");
	return KEY_DESTINATION_OPTIONS.some((key) => plain(next[key]) !== plain(config.outboundOptions[key]));
}

/**
 * True when saving these values would put the mailbox's copies of every later message on another S3
 * server or in another bucket. Unlike a stored key, this is about the mail itself, so typing a new
 * S3 key along with the change does not make it safe. Clearing a field only turns S3 off.
 */
export function redirectsMailCopies(config: AppConfig, values: Partial<Record<StoredKey, string>>): boolean {
	const endpoint = values.mailboxS3Endpoint;
	const bucket = normalizeS3Bucket(values.mailboxS3Bucket ?? "");
	return (!!endpoint && endpoint !== config.mailboxS3.endpoint) || (!!bucket && bucket !== config.mailboxS3.bucket);
}

/** True when saving these values would send the assistant's conversations, and the mail read in them, to another service. */
export function redirectsAssistant(config: AppConfig, values: Partial<Record<StoredKey, string>>): boolean {
	const next = { provider: isAiProvider(values.aiProvider) ? values.aiProvider : config.ai.provider, baseUrl: values.aiBaseUrl ?? config.ai.baseUrl };
	return next.provider !== "cloudflare" && (next.provider !== config.ai.provider || effectiveBaseUrl(next) !== effectiveBaseUrl(config.ai));
}

/** True when saving these values would send the mail that is sorted into categories, and the key, to another service. */
export function redirectsDecisions(config: AppConfig, values: Partial<Record<StoredKey, string>>): boolean {
	const next = { provider: isDecisionProvider(values.decisionProvider) ? values.decisionProvider : config.decisions.provider, baseUrl: values.decisionBaseUrl ?? config.decisions.baseUrl };
	return next.provider !== "cloudflare" && (next.provider !== config.decisions.provider || decisionEndpoint(next) !== decisionEndpoint(config.decisions));
}

/**
 * Whether the links in forwarded mail would lead to another host (`own` is the one the dashboard is open on).
 * They carry signed tokens, and the owner trusts the pages behind them.
 */
export function redirectsLinks(config: AppConfig, values: Record<string, string>, own: string): boolean {
	return !!values.publicUrl && values.publicUrl !== config.publicUrl && values.publicUrl !== own;
}

/**
 * True when saving these values would hand the mail this Worker sends (forwarded mail included) to
 * another provider, server or account, or to another Mailflare. Whoever runs that reads it, so a key
 * typed along with the change does not make it safe either. Cloudflare's own binding is no one else.
 */
export function redirectsOutgoingMail(config: AppConfig, values: Partial<Record<StoredKey, string>>): boolean {
	if (values.mailflareUrl && values.mailflareUrl !== config.mailflareUrl) return true;
	const provider = values.outboundProvider ?? config.outboundProvider;
	if (provider === "cloudflare") return false;
	if (provider !== config.outboundProvider || (!!values.outboundApiKey && values.outboundApiKey !== config.outboundApiKey)) return true;
	return !!values.outboundOptions && changesKeyDestination(config, values.outboundOptions);
}

export { DOMAIN_PATTERN } from "./format";
export const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The https origin of a URL without credentials, or null. */
export function validOrigin(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password ? url.origin : null;
	} catch {
		return null;
	}
}

/** A setting from the environment that cannot be used. The Worker refuses to run with it. */
export class ConfigError extends Error {}

/**
 * Environment values get the same checks as values entered on the dashboard. A bad one
 * stops the Worker with a clear error instead of being ignored or sending secrets over http.
 */
function checkEnv(env: Env): void {
	const value = (name: keyof Env) => {
		const raw = env[name];
		return typeof raw === "string" ? raw.trim() : "";
	};
	const secret = value("SIGNING_SECRET");
	if (secret && secret.length < 32) throw new ConfigError("SIGNING_SECRET must be at least 32 characters long");
	for (const name of ["MAILFLARE_URL", "PUBLIC_URL"] as const) {
		if (value(name) && !validOrigin(value(name))) throw new ConfigError(`${name} must be an https:// URL without a user name or password`);
	}
	if (value("OUTBOUND_PROVIDER") && !isOutboundProvider(value("OUTBOUND_PROVIDER").toLowerCase())) {
		throw new ConfigError("OUTBOUND_PROVIDER must be cloudflare, resend, smtp2go, brevo, postmark, mailgun, ses, mailbaby, smtp or custom");
	}
	if (value("OUTBOUND_OPTIONS")) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value("OUTBOUND_OPTIONS"));
		} catch {
			throw new ConfigError("OUTBOUND_OPTIONS must be a JSON object");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ConfigError("OUTBOUND_OPTIONS must be a JSON object");
	}
	if (value("WORKERS_PLAN") && !isWorkersPlan(value("WORKERS_PLAN").toLowerCase())) throw new ConfigError("WORKERS_PLAN must be free or paid");
	// The setup code is all that stands between anyone and the first passkey.
	if (value("SETUP_CODE") && value("SETUP_CODE").length < 10) throw new ConfigError("SETUP_CODE must be at least 10 characters long");
	const worker = value("WORKER_NAME").toLowerCase();
	if (worker && !WORKER_NAME_PATTERN.test(worker)) throw new ConfigError("WORKER_NAME is not a valid Worker name");
	if (value("MAILBOX_S3_ENDPOINT") && validS3Endpoint(value("MAILBOX_S3_ENDPOINT")) === null) {
		throw new ConfigError("MAILBOX_S3_ENDPOINT must be a public https:// URL without a user name or password");
	}
}

/**
 * What is wrong with the AI_* environment values, if anything. The assistant is optional, so a bad one
 * stops only the assistant, not mail. It must not fall back to a default: the key could go to the wrong service.
 */
function aiEnvProblem(env: Env): string | undefined {
	const value = (name: "AI_PROVIDER" | "AI_BASE_URL" | "AI_MODEL" | "AI_GATEWAY" | "AI_EFFORT" | "AI_MAX_TOKENS" | "AI_TIMEOUT") => {
		const raw: unknown = env[name];
		return typeof raw === "string" ? raw.trim() : "";
	};
	if (value("AI_PROVIDER") && !isAiProvider(value("AI_PROVIDER").toLowerCase())) return "AI_PROVIDER must be cloudflare, openai or anthropic";
	if (value("AI_BASE_URL")) {
		const url = safeHttpsUrl(value("AI_BASE_URL"));
		if (!url || url.search || url.hash) return "AI_BASE_URL must be a public https:// URL without a query or fragment";
	}
	if (value("AI_MODEL") && !MODEL_PATTERN.test(value("AI_MODEL"))) return "AI_MODEL is not a valid model name";
	if (value("AI_GATEWAY") && !GATEWAY_PATTERN.test(value("AI_GATEWAY"))) return "AI_GATEWAY is not a valid AI Gateway name";
	if (value("AI_EFFORT") && !isAiEffort(value("AI_EFFORT").toLowerCase())) return `AI_EFFORT must be ${AI_EFFORTS.join(", ")}`;
	if (value("AI_MAX_TOKENS") && !parseWithin(value("AI_MAX_TOKENS"), AI_MAX_TOKENS_RANGE)) return `AI_MAX_TOKENS must be a number from ${AI_MAX_TOKENS_RANGE.min} to ${AI_MAX_TOKENS_RANGE.max}`;
	if (value("AI_TIMEOUT") && !parseWithin(value("AI_TIMEOUT"), AI_TIMEOUT_RANGE)) return `AI_TIMEOUT must be a number of seconds from ${AI_TIMEOUT_RANGE.min} to ${AI_TIMEOUT_RANGE.max}`;
	return undefined;
}

function parseJson(text: string): unknown {
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		return {};
	}
}

/** An unusable environment value stops the sorting: another service than the one meant must not get the mail instead. */
function decisionOptions(pick: (key: StoredKey) => string, fixed: Set<StoredKey>): DecisionOptions {
	const [wanted, model, baseUrl] = [pick("decisionProvider").toLowerCase(), pick("decisionModel"), pick("decisionBaseUrl")];
	const provider = isDecisionProvider(wanted) ? wanted : "cloudflare";
	const chosen = isDecisionModel(provider, model);
	const url = baseUrl ? safeHttpsUrl(baseUrl) : null;
	const problem =
		fixed.has("decisionProvider") && !isDecisionProvider(wanted)
			? "DECISION_PROVIDER is not a known service"
			: fixed.has("decisionBaseUrl") && (!url || url.search || url.hash)
				? "DECISION_BASE_URL must be a public https:// URL without a query or fragment"
				: fixed.has("decisionModel") && !chosen
					? "DECISION_MODEL is not a model of this service"
					: undefined;
	return { provider, baseUrl, apiKey: pick("decisionApiKey"), model: chosen ? model : DEFAULT_DECISION_MODELS[provider], ...(chosen ? {} : { defaultModel: true }), ...(problem ? { problem } : {}) };
}

/** The configuration; `rows` are the config table's rows when they were read already (in a batch). */
export async function loadConfig(env: Env, rows?: { key: string; value: string }[]): Promise<AppConfig> {
	checkEnv(env);
	const stored: Partial<Record<StoredKey | "siteOrigin", string>> = rows ? Object.fromEntries(rows.map((row) => [row.key, row.value])) : await readStored(env.DB);
	const pick = (key: StoredKey): string => {
		const fromEnv = env[ENV_OVERRIDES[key]];
		if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim();
		return stored[key]?.trim() ?? "";
	};
	let signingSecret = pick("signingSecret");
	if (signingSecret.length < 32) {
		// First run (no SIGNING_SECRET secret): create the key that signs sessions and links.
		// Strip all ASCII whitespace in SQLite (not only space) so JS .trim() and SQL trim() agree.
		await env.DB.prepare(
			"INSERT INTO config (key, value) VALUES ('signingSecret', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE length(trim(config.value, char(9, 10, 11, 12, 13, 32))) < 32",
		)
			.bind(randomToken(48))
			.run();
		signingSecret = (await readStored(env.DB)).signingSecret?.trim() ?? "";
		if (signingSecret.length < 32) throw new ConfigError("signingSecret could not be initialized");
	}
	const mailflareUrl = validOrigin(pick("mailflareUrl")) ?? "";
	const publicUrl = validOrigin(pick("publicUrl")) ?? "";
	const siteOrigin = publicUrl || (validOrigin(stored.siteOrigin ?? "") ?? "");
	const s3BlockedHosts = [publicUrl, siteOrigin, mailflareUrl].map(hostnameOf).filter((host): host is string => !!host);
	const rawS3Endpoint = pick("mailboxS3Endpoint");
	const s3PathStyleRaw = pick("mailboxS3PathStyle").toLowerCase();
	const mailboxS3: S3Options = {
		endpoint: validS3Endpoint(rawS3Endpoint, s3BlockedHosts) ?? "",
		bucket: normalizeS3Bucket(pick("mailboxS3Bucket")),
		region: pick("mailboxS3Region").replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40) || DEFAULT_S3_OPTIONS.region,
		accessKeyId: pick("mailboxS3AccessKeyId").replace(/[\u0000-\u001f]/g, "").slice(0, 128),
		secretAccessKey: pick("mailboxS3SecretAccessKey").replace(/[\u0000-\u001f]/g, "").slice(0, 256),
		pathStyle: s3PathStyleRaw ? s3PathStyleRaw !== "false" && s3PathStyleRaw !== "0" : DEFAULT_S3_OPTIONS.pathStyle,
		prefix: pick("mailboxS3Prefix") ? normalizeS3Prefix(pick("mailboxS3Prefix")) : DEFAULT_S3_OPTIONS.prefix,
	};
	const aiProvider = ((provider) => (isAiProvider(provider) ? provider : "cloudflare"))(pick("aiProvider").toLowerCase());
	const aiProblem = aiEnvProblem(env);
	const hasModel = MODEL_PATTERN.test(pick("aiModel"));
	const effort = pick("aiEffort").toLowerCase();
	const maxTokens = parseWithin(pick("aiMaxTokens"), AI_MAX_TOKENS_RANGE);
	const timeout = parseWithin(pick("aiTimeout"), AI_TIMEOUT_RANGE);
	const ai: AiOptions = {
		provider: aiProvider,
		baseUrl: pick("aiBaseUrl"),
		apiKey: pick("aiApiKey"),
		model: hasModel ? pick("aiModel") : aiProvider === "cloudflare" ? DEFAULT_CLOUDFLARE_MODEL : "",
		gateway: GATEWAY_PATTERN.test(pick("aiGateway")) ? pick("aiGateway") : DEFAULT_GATEWAY,
		...(hasModel ? {} : { defaultModel: true }),
		...(isAiEffort(effort) ? { effort } : {}),
		...(maxTokens ? { maxTokens } : {}),
		...(timeout ? { timeout } : {}),
		...(aiProblem ? { problem: aiProblem } : {}),
	};
	return {
		mailflareUrl,
		mailflareApiKey: pick("mailflareApiKey"),
		webhookSecret: pick("webhookSecret"),
		signingSecret,
		publicUrl,
		siteOrigin,
		// Only from the CLOUDFLARE_API_TOKEN secret: a token typed on the dashboard is never stored.
		cloudflareApiToken: env.CLOUDFLARE_API_TOKEN?.trim() ?? "",
		workerName: pick("workerName").toLowerCase() || "aliasflare",
		outboundProvider: ((provider) => (isOutboundProvider(provider) ? provider : "cloudflare"))(pick("outboundProvider").toLowerCase()),
		outboundApiKey: pick("outboundApiKey"),
		outboundOptions: normalizeOutboundOptions(parseJson(pick("outboundOptions"))),
		// Free unless told otherwise: the stricter limits work on both plans.
		workersPlan: pick("workersPlan").toLowerCase() === "paid" ? "paid" : "free",
		mailflareService: env.MAILFLARE_SERVICE,
		mailboxS3,
		ai,
		decisions: decisionOptions(pick, envOverrides(env)),
	};
}

/** True when the optional Mailflare backend is fully set up: its webhook and its send API. */
export function mailflareReady(config: AppConfig): boolean {
	return !!(config.mailflareUrl && config.mailflareApiKey && config.webhookSecret);
}

/** Settings still needed before mail can flow, as message keys for the interface. */
export function missingConnection(settings: { aliasDomains: string[]; defaultDestination: string }): MessageKey[] {
	const missing: MessageKey[] = [];
	if (!settings.aliasDomains.length) missing.push("missing.aliasDomains");
	if (!settings.defaultDestination) missing.push("missing.defaultDestination");
	return missing;
}
