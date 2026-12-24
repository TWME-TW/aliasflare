/**
 * Imports aliases from SimpleLogin or addy.io, through their APIs or a CSV export, with as much of
 * their history as the source offers: note, display name, on/off state, pin, forwarding addresses,
 * creation date, forward/block/reply/send counts and the dates of the latest of each, and deleted
 * aliases as deleted. From SimpleLogin's API it can also bring the contacts of each alias (they get
 * new reverse aliases here); from addy.io's, its labels, rules and blocklist. Anything else the
 * source knows (PGP, ids) is kept as details.
 *
 * Only aliases on the chosen domains are imported. An alias on SimpleLogin's or addy.io's own
 * domains keeps receiving mail there, so importing it would do nothing; an alias on your own
 * domain works here once that domain's mail reaches Mailflare.
 */
import { isForwardMode, newId, now, type ForwardMode } from "./db";
import { splitLabels } from "./export";
import { cleanDisplayName, domainOf, extractEmail, makeReverseLocal, normalizeEmail } from "./format";
import { aliasDomainOfReverse, isOwnAddress } from "./domains";
import { listKnownDestinationEmails } from "./compat/aliases";
import { MAX_RECIPIENTS_PER_ALIAS } from "./recipients";
import type { Settings } from "./settings";
import { discard, readTextLimited } from "./streams";
import { DOMAIN_PATTERN } from "./format";
import { LABEL_COLOURS, MAX_LABELS, cleanLabelName, listLabels, nearestColour } from "./labels";
import { cleanRule, insertRules, RuleError, type RuleInput } from "./rules";

export type ImportSource = "simplelogin" | "addy" | "csv";

export type ImportedContact = {
	email: string;
	name: string | null;
	createdAt: number | null;
	lastSentAt: number | null;
	blocked: boolean;
};

export type ImportedAlias = {
	email: string;
	note: string | null;
	name: string | null;
	enabled: boolean;
	pinned: boolean;
	/** Where it forwards to, the first one first. */
	destinations: string[];
	/** Only mail from its own addresses counts as the owner's reply. */
	attachedOnly?: boolean;
	createdAt: number | null;
	forwarded: number;
	blocked: number;
	replied: number;
	sent: number;
	lastForwardAt: number | null;
	lastBlockAt: number | null;
	lastReplyAt: number | null;
	lastSentAt: number | null;
	/** Everything else worth keeping, shown on the alias page. */
	details: Record<string, unknown>;
	/** When the alias was deleted at the source: it is imported deleted, and can be restored. */
	deletedAt?: number | null;
	/** Its labels at the source, by name. */
	labels?: string[];
	/** How it forwards when it is on, when the source says (aliasflare's own export does). */
	forwardMode?: ForwardMode;
	/** The alias's id at the source, for fetching its contacts. */
	sourceId?: number;
	contacts?: ImportedContact[];
};

export type ImportResult = {
	found: number;
	created: number;
	updated: number;
	contacts: number;
	/** Aliases left out because their domain was not chosen, by domain. */
	skippedDomains: { domain: string; count: number }[];
	/** Forwarding addresses the import added that were not in use here before. */
	newDestinations: string[];
	/** Of those added, how many were deleted at the source (and are deleted here). */
	deleted: number;
	/** addy.io only: labels, rules and blocklist entries added, and rules that could not be. */
	labels?: number;
	rules?: number;
	rulesSkipped?: string[];
	blocked?: number;
	/** Parts of the account that could not be read (for example "rules"); the rest was imported. */
	unread?: string[];
};

/** addy.io's labels, rules and blocklist: everything about the account besides the aliases. */
export type AddyExtras = {
	labels: { name: string; colour: string }[];
	rules: Record<string, unknown>[];
	blocklist: { kind: "address" | "domain"; value: string; hits: number; createdAt: number | null }[];
	unread: string[];
};

export class ImportError extends Error {
	constructor(
		readonly reason: "auth" | "fetch" | "format" | "empty",
		detail = "",
	) {
		super(detail || reason);
	}
}

const MAX_ALIASES = 10_000;
/** Pages fetched from one service, whatever the pages hold, so a bad server cannot loop forever. */
const MAX_PAGES = 1_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_DETAILS_BYTES = 8 * 1024;
/**
 * Requests to the other service in one import, retries included. Workers allow 1,000
 * subrequests per request on the Paid plan; this leaves room for the rest of the import.
 */
const MAX_FETCHES = 900;

/** Counts the requests of one import against MAX_FETCHES. */
export type FetchBudget = { left: number };
/**
 * On the Workers Free plan a request may make 50 subrequests, fetches and D1 queries together;
 * 25 fetches leave room for the queries of the import itself.
 */
const MAX_FETCHES_FREE = 25;
export const newFetchBudget = (plan: "free" | "paid" = "paid"): FetchBudget => ({ left: plan === "free" ? MAX_FETCHES_FREE : MAX_FETCHES });

const text = (value: unknown, max = 500): string | null => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
const count = (value: unknown): number => {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};

/** Timestamps outside 1990–2200 are taken as wrong and dropped. */
const MIN_TIMESTAMP = 631152000;
const MAX_TIMESTAMP = 7258118400;

/**
 * Unix seconds from a Unix timestamp (seconds, milliseconds, microseconds or nanoseconds) or
 * a date string; UTC when no zone is given. Null for anything outside 1990–2200, so a wrong
 * value never reaches the dashboard's date formatting.
 */
export function toTimestamp(value: unknown): number | null {
	if (value === null || value === undefined || value === "") return null;
	let seconds: number;
	if (typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()))) {
		seconds = Number(value);
		if (!Number.isFinite(seconds) || seconds <= 0) return null;
		while (seconds > MAX_TIMESTAMP) seconds /= 1000;
	} else {
		if (typeof value !== "string") return null;
		let source = value.trim();
		if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(source)) source = `${source.replace(" ", "T")}Z`;
		seconds = Date.parse(source) / 1000;
	}
	return Number.isFinite(seconds) && seconds >= MIN_TIMESTAMP && seconds <= MAX_TIMESTAMP ? Math.floor(seconds) : null;
}

const empty = (email: string): ImportedAlias => ({
	email,
	note: null,
	name: null,
	enabled: true,
	pinned: false,
	destinations: [],
	createdAt: null,
	forwarded: 0,
	blocked: 0,
	replied: 0,
	sent: 0,
	lastForwardAt: null,
	lastBlockAt: null,
	lastReplyAt: null,
	lastSentAt: null,
	details: {},
});

function clean(object: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ""));
}

async function getJson(url: string, headers: Record<string, string>, budget: FetchBudget): Promise<unknown> {
	for (let attempt = 0; ; attempt += 1) {
		if (budget.left <= 0) throw new ImportError("fetch", "this import needs more requests than one run may make; on the Workers Free plan, export a CSV file from the service and import that instead");
		budget.left -= 1;
		let response: Response;
		try {
			// No redirects: the key travels in a custom header that fetch would carry to any host.
			response = await fetch(url, {
				headers: { Accept: "application/json", "User-Agent": "aliasflare-import", ...headers },
				redirect: "manual",
				signal: AbortSignal.timeout(20_000),
			});
		} catch (error) {
			throw new ImportError("fetch", error instanceof Error ? error.message : String(error));
		}
		// Workers cannot refuse redirects outright: they come back as a 3xx and are not followed.
		if (!response.ok) await discard(response);
		if (response.status >= 300 && response.status < 400) throw new ImportError("fetch", `HTTP ${response.status} redirect, not followed`);
		if (response.status === 429 && attempt < 4) {
			// Rate limited: wait as asked (capped at 10 s), then try again.
			const retryAfter = Number(response.headers.get("Retry-After"));
			const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) : Math.min(2 ** attempt, 10);
			await new Promise((resolve) => setTimeout(resolve, wait * 1000));
			continue;
		}
		if (response.status === 401 || response.status === 403) throw new ImportError("auth");
		if (!response.ok) throw new ImportError("fetch", `HTTP ${response.status}`);
		const text = await readTextLimited(response, MAX_RESPONSE_BYTES);
		if (text === null) throw new ImportError("format", "response too large");
		try {
			return JSON.parse(text);
		} catch {
			throw new ImportError("format");
		}
	}
}

/** An object from a JSON array: null, numbers and nested arrays in a list are skipped. */
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** SimpleLogin: GET /api/v2/aliases?page_id=N, 20 per page, until a page comes back empty. */
export async function fetchSimpleLogin(base: string, apiKey: string, budget: FetchBudget = newFetchBudget()): Promise<ImportedAlias[]> {
	const out: ImportedAlias[] = [];
	for (let page = 0; out.length < MAX_ALIASES && page < MAX_PAGES; page += 1) {
		const body = (await getJson(`${base}/api/v2/aliases?page_id=${page}`, { Authentication: apiKey }, budget)) as { aliases?: unknown[] };
		if (!Array.isArray(body?.aliases)) throw new ImportError("format");
		if (body.aliases.length === 0) break;
		for (const raw of body.aliases.filter(isRecord)) {
			const email = extractEmail(text(raw.email));
			if (!email) continue;
			const mailboxes = (Array.isArray(raw.mailboxes) ? (raw.mailboxes as { email?: unknown }[]).slice(0, 50) : [])
				.map((mailbox) => extractEmail(text(mailbox?.email)))
				.filter((value): value is string => !!value);
			const fallback = extractEmail(text((raw.mailbox as { email?: unknown } | undefined)?.email));
			const latest = raw.latest_activity as { action?: unknown; timestamp?: unknown; contact?: { email?: unknown; name?: unknown } } | null | undefined;
			const latestAt = toTimestamp(latest?.timestamp);
			const action = text(latest?.action);
			const safeId = typeof raw.id === "number" && Number.isFinite(raw.id) ? raw.id : typeof raw.id === "string" ? raw.id.slice(0, 64) : undefined;
			out.push({
				...empty(email),
				note: text(raw.note),
				name: text(raw.name, 100),
				enabled: raw.enabled !== false,
				pinned: raw.pinned === true,
				destinations: mailboxes.length ? mailboxes : fallback ? [fallback] : [],
				createdAt: toTimestamp(raw.creation_timestamp) ?? toTimestamp(raw.creation_date),
				forwarded: count(raw.nb_forward),
				blocked: count(raw.nb_block),
				replied: count(raw.nb_reply),
				// SimpleLogin reports only the latest activity, so only that one date is known.
				lastForwardAt: action === "forward" ? latestAt : null,
				lastBlockAt: action === "block" ? latestAt : null,
				lastReplyAt: action === "reply" ? latestAt : null,
				sourceId: typeof raw.id === "number" && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : undefined,
				details: clean({
					id: safeId,
					mailboxes: mailboxes.length > 1 ? mailboxes : undefined,
					pgp: raw.support_pgp === true ? (raw.disable_pgp === true ? "off" : "on") : undefined,
					latest_activity:
						latest && action
							? clean({ action, at: latestAt, contact: extractEmail(text(latest.contact?.email)), contact_name: text(latest.contact?.name, 100) })
							: undefined,
				}),
			});
		}
	}
	return out;
}

/** SimpleLogin: GET /api/aliases/:id/contacts?page_id=N for each alias that has had any activity. */
export async function addSimpleLoginContacts(base: string, apiKey: string, aliases: ImportedAlias[], budget: FetchBudget = newFetchBudget()): Promise<void> {
	for (const alias of aliases) {
		const active = alias.forwarded + alias.blocked + alias.replied > 0 || alias.details.latest_activity !== undefined;
		if (alias.sourceId === undefined || !active) continue;
		const contacts: ImportedContact[] = [];
		// Contacts are extra: when the budget runs low they stop, and the aliases still import.
		// One alias whose list cannot be read keeps the contacts read so far and the others go on.
		for (let page = 0; budget.left > 5 && page < MAX_PAGES; page += 1) {
			let body: { contacts?: unknown[] };
			try {
				body = (await getJson(`${base}/api/aliases/${alias.sourceId}/contacts?page_id=${page}`, { Authentication: apiKey }, budget)) as { contacts?: unknown[] };
			} catch (error) {
				if (!(error instanceof ImportError)) throw error;
				break;
			}
			if (!Array.isArray(body?.contacts) || body.contacts.length === 0) break;
			for (const raw of body.contacts.filter(isRecord)) {
				const display = text(raw.contact, 1000);
				const email = extractEmail(display);
				if (!email) continue;
				const lt = display ? display.indexOf("<") : -1;
				const rawName = lt > 0 ? display!.slice(0, lt).trim().replace(/^"(.*)"$/, "$1").trim() : null;
				const name = cleanDisplayName(rawName);
				contacts.push({
					email,
					name: name && name.toLowerCase() !== email ? name : null,
					createdAt: toTimestamp(raw.creation_timestamp),
					lastSentAt: toTimestamp(raw.last_email_sent_timestamp),
					blocked: raw.block_forward === true,
				});
			}
			if (body.contacts.length < 20) break;
		}
		alias.contacts = contacts;
	}
}

/**
 * addy.io: GET /api/v1/aliases?page[size]=100&page[number]=N until meta.last_page, deleted aliases
 * included (they are imported deleted), with their recipients and labels.
 */
export async function fetchAddy(base: string, apiKey: string, budget: FetchBudget = newFetchBudget()): Promise<ImportedAlias[]> {
	const out: ImportedAlias[] = [];
	for (let page = 1; out.length < MAX_ALIASES && page <= MAX_PAGES; page += 1) {
		const body = (await getJson(`${base}/api/v1/aliases?page%5Bsize%5D=100&page%5Bnumber%5D=${page}&filter%5Bdeleted%5D=with&with=recipients%2Clabels`, {
			Authorization: `Bearer ${apiKey}`,
			"X-Requested-With": "XMLHttpRequest",
		}, budget)) as { data?: unknown[]; meta?: { last_page?: number } };
		if (!Array.isArray(body?.data)) throw new ImportError("format");
		for (const raw of body.data.filter(isRecord)) {
			const email = extractEmail(text(raw.email));
			if (!email) continue;
			const recipients = (Array.isArray(raw.recipients) ? (raw.recipients as { email?: unknown }[]).slice(0, 50) : [])
				.map((recipient) => extractEmail(text(recipient?.email)))
				.filter((value): value is string => !!value);
			const labels = (Array.isArray(raw.labels) ? (raw.labels as { name?: unknown }[]).slice(0, 50) : [])
				.map((label) => cleanLabelName(label?.name))
				.filter((name): name is string => !!name);
			const safeId = typeof raw.id === "number" && Number.isFinite(raw.id) ? raw.id : typeof raw.id === "string" ? raw.id.slice(0, 64) : undefined;
			out.push({
				...empty(email),
				note: text(raw.description),
				name: text(raw.from_name, 100),
				enabled: raw.active !== false,
				pinned: raw.pinned === true,
				destinations: recipients,
				attachedOnly: raw.attached_recipients_only === true,
				createdAt: toTimestamp(raw.created_at),
				forwarded: count(raw.emails_forwarded),
				blocked: count(raw.emails_blocked),
				replied: count(raw.emails_replied),
				sent: count(raw.emails_sent),
				lastForwardAt: toTimestamp(raw.last_forwarded),
				lastBlockAt: toTimestamp(raw.last_blocked),
				lastReplyAt: toTimestamp(raw.last_replied),
				lastSentAt: toTimestamp(raw.last_sent),
				deletedAt: raw.deleted_at ? (toTimestamp(raw.deleted_at) ?? now()) : null,
				labels,
				details: clean({
					id: safeId,
					recipients: recipients.length > 1 ? recipients : undefined,
					extension: text(raw.extension, 64),
					attached_recipients_only: raw.attached_recipients_only === true ? true : undefined,
				}),
			});
		}
		const last = Number(body.meta?.last_page ?? page);
		if (body.data.length === 0 || !(page < last)) break;
	}
	return out;
}

/** A list from addy.io that may or may not be paged: pages of 100 until a short one or `maxItems`. */
async function addyList(base: string, path: string, apiKey: string, budget: FetchBudget, paged: boolean, maxItems = MAX_ALIASES): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for (let page = 1; page <= MAX_PAGES && out.length < maxItems; page += 1) {
		const url = paged ? `${base}${path}?page%5Bsize%5D=100&page%5Bnumber%5D=${page}` : `${base}${path}`;
		const body = (await getJson(url, { Authorization: `Bearer ${apiKey}`, "X-Requested-With": "XMLHttpRequest" }, budget)) as { data?: unknown[]; meta?: { last_page?: number } };
		if (!Array.isArray(body?.data)) throw new ImportError("format");
		out.push(...body.data.filter(isRecord).slice(0, maxItems - out.length));
		const last = Number(body.meta?.last_page ?? NaN);
		if (!paged || body.data.length < 100 || (Number.isFinite(last) && page >= last)) break;
	}
	return out;
}

const MAX_IMPORT_BLOCKLIST = 5_000;

/**
 * addy.io's labels, rules and blocklist. Each is read on its own: one that cannot be read (an older
 * self-hosted server, or the request budget used up) is named in unread and the rest still come.
 */
export async function fetchAddyExtras(base: string, apiKey: string, budget: FetchBudget = newFetchBudget()): Promise<AddyExtras> {
	const extras: AddyExtras = { labels: [], rules: [], blocklist: [], unread: [] };
	const read = async (part: string, run: () => Promise<void>) => {
		try {
			await run();
		} catch (error) {
			if (!(error instanceof ImportError) || error.reason === "auth") throw error;
			extras.unread.push(part);
		}
	};
	await read("labels", async () => {
		for (const raw of await addyList(base, "/api/v1/labels", apiKey, budget, false, MAX_LABELS * 2)) {
			const name = cleanLabelName(raw.name);
			if (name) extras.labels.push({ name, colour: nearestColour(raw.colour) });
		}
	});
	// Best-effort map of addy.io recipient UUIDs -> email addresses so forwardTo rules resolve cleanly.
	const recipientsById = new Map<string, string>();
	try {
		for (const raw of await addyList(base, "/api/v1/recipients", apiKey, budget, false, 500)) {
			const id = typeof raw.id === "string" || typeof raw.id === "number" ? String(raw.id) : "";
			const email = extractEmail(text(raw.email));
			if (id && email) recipientsById.set(id, email);
		}
	} catch (error) {
		if (!(error instanceof ImportError) || error.reason === "auth") throw error;
	}
	await read("rules", async () => {
		const rules = await addyList(base, "/api/v1/rules", apiKey, budget, false, 500);
		const numOrder = (value: unknown) => {
			const n = Number(value ?? 0);
			return Number.isFinite(n) ? n : 0;
		};
		extras.rules = rules
			.map((rule) => {
				if (!Array.isArray(rule.actions) || !recipientsById.size) return rule;
				const mapped = rule.actions.map((action) => {
					if (!action || typeof action !== "object" || (action as { type?: unknown }).type !== "forwardTo") return action;
					const val = (action as { value?: unknown }).value;
					const resolved = typeof val === "string" || typeof val === "number" ? recipientsById.get(String(val)) : undefined;
					return resolved ? { ...(action as Record<string, unknown>), value: resolved } : action;
				});
				return { ...rule, actions: mapped };
			})
			.sort((a, b) => numOrder(a.order) - numOrder(b.order));
	});
	await read("blocklist", async () => {
		for (const raw of await addyList(base, "/api/v1/blocklist", apiKey, budget, true, MAX_IMPORT_BLOCKLIST)) {
			const value = (typeof raw.value === "string" ? raw.value : "").trim().toLowerCase().replace(/^@/, "");
			const email = raw.type === "email" ? extractEmail(value) : null;
			const domain = raw.type === "domain" && DOMAIN_PATTERN.test(value) ? value : null;
			if (email === value || domain) {
				extras.blocklist.push({ kind: domain ? "domain" : "address", value, hits: count(raw.blocked), createdAt: toTimestamp(raw.created_at) });
			}
		}
	});
	return extras;
}

/**
 * Saves addy.io's labels (with those named on imported aliases), rules and blocklist; run before
 * importAliases, which labels the aliases. Labels and blocklist entries already here stay as they
 * are; a rule whose name is already here is taken as imported before. A rule aliasflare cannot
 * run as written (regular expressions, webhooks, encryption, or disallowed forwardTo targets) is
 * left out, by name.
 */
export async function importAddyExtras(
	db: D1Database,
	extras: AddyExtras,
	aliases: ImportedAlias[],
	options: { batchSize?: number; allowedDestinations?: Set<string>; ownDomains?: string[]; ownHosts?: string[] } = {},
): Promise<Pick<ImportResult, "labels" | "rules" | "rulesSkipped" | "blocked" | "unread">> {
	const timestamp = now();
	// Labels: those of the account, then any only named on an alias.
	const { results: existingLabels } = await db.prepare("SELECT name FROM labels").all<{ name: string }>();
	const known = new Set(existingLabels.map((row) => row.name.toLowerCase()));
	const wanted = new Map<string, { name: string; colour: string }>();
	for (const label of extras.labels) if (!known.has(label.name.toLowerCase())) wanted.set(label.name.toLowerCase(), label);
	for (const alias of aliases) {
		for (const name of alias.labels ?? []) {
			const key = name.toLowerCase();
			if (!known.has(key) && !wanted.has(key)) wanted.set(key, { name, colour: LABEL_COLOURS[(known.size + wanted.size) % LABEL_COLOURS.length]! });
		}
	}
	const newLabels = [...wanted.values()].slice(0, Math.max(0, MAX_LABELS - known.size));
	const statements: D1PreparedStatement[] = newLabels.map((label) =>
		db.prepare("INSERT INTO labels (id, name, colour, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING").bind(newId("lb"), label.name, label.colour, timestamp, timestamp),
	);
	// The blocklist: capped and batched cleanly to stay inside Workers' subrequest budget.
	for (const entry of extras.blocklist.slice(0, MAX_IMPORT_BLOCKLIST)) {
		statements.push(
			db
				.prepare("INSERT INTO blocklist (id, kind, value, hits, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (value) DO NOTHING")
				.bind(newId("bl"), entry.kind, entry.value, entry.hits, entry.createdAt ?? timestamp),
		);
	}
	const batchSize = Math.max(options.batchSize ?? 100, Math.ceil(statements.length / 20));
	let labels = 0;
	let blocked = 0;
	for (let i = 0; i < statements.length; i += batchSize) {
		const results = await db.batch(statements.slice(i, i + batchSize));
		results.forEach((result, offset) => {
			if (!(result.meta.changes ?? 0)) return;
			if (i + offset < newLabels.length) labels += 1;
			else blocked += 1;
		});
	}

	// Rules, in addy.io's order, after those already here.
	const { results: existingRules } = await db.prepare("SELECT name FROM rules").all<{ name: string }>();
	const ruleNames = new Set(existingRules.map((row) => row.name.toLowerCase()));
	const inputs: RuleInput[] = [];
	const rulesSkipped: string[] = [];
	const ownDomains = options.ownDomains ?? [];
	const blockedWebhookHosts = options.ownHosts ?? [];
	const allowed = options.allowedDestinations;
	for (const raw of extras.rules) {
		let input: RuleInput;
		try {
			input = cleanRule(raw, blockedWebhookHosts);
		} catch (error) {
			if (!(error instanceof RuleError)) throw error;
			const name = text(raw.name, 60);
			if (name) rulesSkipped.push(name);
			continue;
		}
		// Never import forwardTo rules targeting own/loop domains or unknown destinations.
		const badForwardTo = input.actions.some(
			(action) =>
				action.type === "forwardTo" &&
				((ownDomains.length > 0 && isOwnAddress(action.value, ownDomains)) || (allowed !== undefined && !allowed.has(action.value.toLowerCase()))),
		);
		if (badForwardTo) {
			rulesSkipped.push(input.name);
			continue;
		}
		if (ruleNames.has(input.name.toLowerCase())) continue;
		ruleNames.add(input.name.toLowerCase());
		inputs.push(input);
	}
	const rules = await insertRules(db, inputs);
	rulesSkipped.push(...inputs.slice(rules).map((input) => input.name));
	return { labels, rules, rulesSkipped, blocked, unread: extras.unread };
}

const MAX_CSV_COLS = 128;

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(input: string, maxRows = Infinity): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;
	const source = input.replace(/^﻿/, "");
	for (let i = 0; i < source.length; i += 1) {
		const char = source[i]!;
		if (quoted) {
			if (char === '"' && source[i + 1] === '"') (field += '"'), (i += 1);
			else if (char === '"') quoted = false;
			else field += char;
		} else if (char === '"' && field === "") quoted = true;
		else if (char === ",") {
			if (row.length < MAX_CSV_COLS) row.push(field);
			field = "";
		} else if (char === "\n" || char === "\r") {
			if (char === "\r" && source[i + 1] === "\n") i += 1;
			if (row.length < MAX_CSV_COLS) row.push(field);
			if (row.some((cell) => cell.trim() !== "")) rows.push(row);
			row = [];
			field = "";
			// Enough rows read: the rest of a long file is not parsed at all.
			if (rows.length >= maxRows) return rows;
		} else if (row.length < MAX_CSV_COLS) field += char;
	}
	if (field !== "" || row.length) {
		if (row.length < MAX_CSV_COLS) row.push(field);
		if (row.some((cell) => cell.trim() !== "")) rows.push(row);
	}
	return rows;
}

const COLUMNS = {
	email: ["alias", "email", "address"],
	note: ["note", "description"],
	name: ["name", "from_name"],
	enabled: ["enabled", "active"],
	pinned: ["pinned"],
	destination: ["mailboxes", "mailbox", "recipients", "recipient", "recipient_emails"],
	attachedOnly: ["attached_recipients_only"],
	createdAt: ["created_at", "creation_date", "creation_timestamp", "created"],
	forwarded: ["emails_forwarded", "nb_forward", "forwarded"],
	blocked: ["emails_blocked", "nb_block", "blocked"],
	replied: ["emails_replied", "nb_reply", "replied"],
	sent: ["emails_sent", "nb_sent", "sent"],
	lastForwardAt: ["last_forwarded"],
	lastBlockAt: ["last_blocked"],
	lastReplyAt: ["last_replied"],
	lastSentAt: ["last_sent"],
	deletedAt: ["deleted_at"],
	labels: ["labels"],
	forwardMode: ["forward_mode"],
};

/** A cell aliasflare's export guarded against spreadsheet formulas, without the guard. */
const unguard = (value: string | undefined) => (value && /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value);

const truthy = (value: string | undefined) => !value || !/^(false|0|no|off|disabled|inactive)$/i.test(value.trim());

/** Reads SimpleLogin's or addy.io's alias export, or any CSV with an "alias" or "email" column. */
export function parseAliasCsv(input: string): ImportedAlias[] {
	// The header, the aliases taken, and a few blank lines to spare.
	const [header, ...rows] = parseCsv(input, MAX_ALIASES + 100);
	if (!header) throw new ImportError("empty");
	const names = header.map((cell) => cell.trim().toLowerCase().replace(/\s+/g, "_"));
	const index = Object.fromEntries(
		Object.entries(COLUMNS).map(([key, candidates]) => [key, names.findIndex((name) => candidates.includes(name))]),
	) as Record<keyof typeof COLUMNS, number>;
	if (index.email < 0) throw new ImportError("format");
	const cell = (row: string[], key: keyof typeof COLUMNS) => (index[key] >= 0 ? row[index[key]] : undefined);
	const out: ImportedAlias[] = [];
	for (const row of rows) {
		if (out.length >= MAX_ALIASES) break;
		const email = extractEmail(unguard(cell(row, "email")));
		if (!email) continue;
		const deleted = (cell(row, "deletedAt") ?? "").trim();
		const isDeletedSentinel = !deleted || /^(null|none|false|0|-|n\/a)$/i.test(deleted);
		const destinations = (unguard(cell(row, "destination")) ?? "")
			.split(/[\s,;]+/)
			.map((value) => extractEmail(unguard(value)))
			.filter((value): value is string => !!value);
		out.push({
			...empty(email),
			note: text(unguard(cell(row, "note"))),
			name: text(unguard(cell(row, "name")), 100),
			labels: splitLabels(unguard(cell(row, "labels")) ?? "").map((name) => cleanLabelName(name)).filter((name): name is string => !!name).slice(0, 50),
			forwardMode: isForwardMode(cell(row, "forwardMode")?.trim()) ? (cell(row, "forwardMode")!.trim() as ForwardMode) : undefined,
			enabled: truthy(cell(row, "enabled")),
			pinned: (cell(row, "pinned") ?? "").trim() !== "" && truthy(cell(row, "pinned")),
			destinations,
			attachedOnly: (cell(row, "attachedOnly") ?? "").trim() !== "" && truthy(cell(row, "attachedOnly")),
			createdAt: toTimestamp(cell(row, "createdAt")),
			forwarded: count(cell(row, "forwarded")),
			blocked: count(cell(row, "blocked")),
			replied: count(cell(row, "replied")),
			sent: count(cell(row, "sent")),
			lastForwardAt: toTimestamp(cell(row, "lastForwardAt")),
			lastBlockAt: toTimestamp(cell(row, "lastBlockAt")),
			lastReplyAt: toTimestamp(cell(row, "lastReplyAt")),
			lastSentAt: toTimestamp(cell(row, "lastSentAt")),
			deletedAt: isDeletedSentinel ? null : (toTimestamp(deleted) ?? now()),
			details: clean({ mailboxes: destinations.length > 1 ? destinations : undefined }),
		});
	}
	return out;
}

/** Domains offered by default: alias domains and the domains of aliases already known here. */
export async function defaultImportDomains(db: D1Database, settings: Settings): Promise<string[]> {
	const { results } = await db.prepare("SELECT DISTINCT substr(address, instr(address, '@') + 1) AS domain FROM aliases").all<{ domain: string }>();
	return [...new Set([...settings.aliasDomains, ...results.map((row) => row.domain)])].sort();
}

export type Selection = { chosen: ImportedAlias[]; skippedDomains: ImportResult["skippedDomains"] };

/**
 * Shared domains owned by SimpleLogin and addy.io. Aliases on these domains keep receiving mail
 * at the original service and cannot be pointed at aliasflare, so auto-detection skips them.
 */
const SHARED_PROVIDER_DOMAINS = [
	"simplelogin.com",
	"simplelogin.co",
	"simplelogin.fr",
	"simplelogin.io",
	"aleeas.com",
	"8alias.com",
	"8shield.net",
	"dralias.com",
	"passinbox.com",
	"passmail.com",
	"passmail.net",
	"passfwd.com",
	"slmail.me",
	"slmails.com",
	"silomails.com",
	"anonaddy.me",
	"anonaddy.com",
	"addy.io",
	"mailer.me",
	"dmail.ai",
];

/** True when a domain belongs to SimpleLogin's or addy.io's shared pool (including subdomains). */
export function isSharedProviderDomain(domain: string): boolean {
	const lower = domain.trim().toLowerCase().replace(/\.$/, "");
	return SHARED_PROVIDER_DOMAINS.some((shared) => lower === shared || lower.endsWith(`.${shared}`));
}

/**
 * Custom domains present in a list of imported aliases, excluding shared SimpleLogin/addy.io
 * domains and any reverse-alias domain of another domain in the set.
 */
export function detectCustomDomains(aliases: ImportedAlias[], existingAliasDomains: string[] = []): string[] {
	const candidates = new Set<string>();
	for (const alias of aliases) {
		const domain = domainOf(normalizeEmail(alias.email));
		if (!domain || !DOMAIN_PATTERN.test(domain) || isSharedProviderDomain(domain)) continue;
		candidates.add(domain);
	}
	const known = new Set([...candidates, ...existingAliasDomains.map((d) => d.toLowerCase())]);
	return [...candidates].filter((domain) => !known.has(aliasDomainOfReverse(domain) ?? "")).sort();
}

/** Splits aliases into those on the chosen domains (deduplicated) and counts of the rest by domain. */
export function selectByDomain(aliases: ImportedAlias[], domains: string[], existingAliasDomains: string[] = []): Selection {
	const wanted = new Set(domains.map((domain) => domain.toLowerCase()));
	const known = new Set([...wanted, ...existingAliasDomains.map((domain) => domain.toLowerCase())]);
	const skipped = new Map<string, number>();
	const unique = new Map<string, ImportedAlias>();
	for (const alias of aliases) {
		const email = normalizeEmail(alias.email);
		const domain = domainOf(email);
		if (!wanted.has(domain) || known.has(aliasDomainOfReverse(domain) ?? "")) skipped.set(domain, (skipped.get(domain) ?? 0) + 1);
		else unique.set(email, { ...alias, email });
	}
	return {
		chosen: [...unique.values()],
		skippedDomains: [...skipped].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count),
	};
}

/** Imported details as JSON, or a short note when they are too large to keep. */
function detailsJson(details: Record<string, unknown>): string | null {
	if (!Object.keys(details).length) return null;
	const json = JSON.stringify(details);
	return json.length <= MAX_DETAILS_BYTES ? json : JSON.stringify({ note: "details too large to keep" });
}

/**
 * Saves the chosen aliases. New aliases take every imported setting. Aliases that already exist
 * keep their own settings, gain a note or name they did not have, keep the earlier creation date,
 * and get the imported history replaced by this import's. Contacts are added, or merged by address.
 */
export async function importAliases(
	db: D1Database,
	settings: Settings,
	source: ImportSource,
	selection: Selection,
	found: number,
	options: { keepDestinations?: boolean; batchSize?: number } = {},
): Promise<ImportResult> {
	const list = selection.chosen;
	// Forwarding addresses already in use here. Others from the import are only taken when asked:
	// every forwarding address can write through reverse aliases and appears in the apps.
	// In use is what the passkey check means by it too: also an address that is only the second of an alias.
	const known = await listKnownDestinationEmails(db, settings);
	const existing = new Set<string>();
	// One query for every address, not one per chunk: on the Workers Free plan a request may
	// make only 50 D1 queries in all.
	const { results: storedAliases } = await db.prepare("SELECT address FROM aliases").all<{ address: string }>();
	const wanted = new Set(list.map((alias) => alias.email));
	for (const row of storedAliases) if (wanted.has(row.address)) existing.add(row.address);
	const allOwnDomains = [
		...new Set([
			...settings.aliasDomains,
			...storedAliases.map((row) => domainOf(row.address)),
			...list.map((alias) => domainOf(alias.email)),
		]),
	];
	const newDestinations = new Set<string>();
	const defaultDestination = settings.defaultDestination.toLowerCase();
	/** Where an alias will forward to. None: the default address, also when that is the only one. */
	const destinationsFor = (alias: ImportedAlias): string[] => {
		// All domains in this import batch and existing aliases count too, so an import cannot set up a loop.
		const usable = [...new Set(alias.destinations.map((email) => email.toLowerCase()))].filter(
			(email) => email !== alias.email && !isOwnAddress(email, allOwnDomains) && (known.has(email) || !!options.keepDestinations),
		).slice(0, MAX_RECIPIENTS_PER_ALIAS);
		for (const email of usable) if (!known.has(email)) newDestinations.add(email);
		return usable.length === 1 && usable[0] === defaultDestination ? [] : usable;
	};
	/** [alias, address, position] of the aliases that forward to several. */
	const recipients: [string, string, number][] = [];

	// Replies need a Mailflare mailbox; borrow the one of another alias on the same domain until
	// the alias receives its first message (the webhook corrects it then).
	// One query for all domains: the newest mailbox per domain.
	const mailboxByDomain = new Map<string, string>();
	const { results: mailboxes } = await db
		.prepare("SELECT address, mailbox_id FROM aliases WHERE mailbox_id != '' ORDER BY updated_at DESC")
		.all<{ address: string; mailbox_id: string }>();
	for (const row of mailboxes) {
		const domain = domainOf(row.address);
		if (!mailboxByDomain.has(domain)) mailboxByDomain.set(domain, row.mailbox_id);
	}

	const timestamp = now();
	const history = (alias: ImportedAlias) => [
		source,
		timestamp,
		alias.forwarded,
		alias.blocked,
		alias.replied,
		alias.sent,
		alias.lastForwardAt,
		alias.lastBlockAt,
		alias.lastReplyAt,
		alias.lastSentAt,
		detailsJson(alias.details),
	];
	const statements: D1PreparedStatement[] = list.map((alias) => {
		const name = cleanDisplayName(alias.name);
		if (existing.has(alias.email)) {
			return db
				.prepare(
					`UPDATE aliases SET note = COALESCE(NULLIF(note, ''), ?), name = COALESCE(NULLIF(name, ''), ?), created_at = MIN(created_at, COALESCE(?, created_at)),
					 imported_from = ?, imported_at = ?, imported_forwarded = ?, imported_blocked = ?, imported_replied = ?, imported_sent = ?,
					 imported_last_forward_at = ?, imported_last_block_at = ?, imported_last_reply_at = ?, imported_last_sent_at = ?, imported_details = ?,
					 updated_at = ? WHERE address = ?`,
				)
				.bind(alias.note, name, alias.createdAt, ...history(alias), timestamp, alias.email);
		}
		const destinations = destinationsFor(alias);
		if (destinations.length > 1) destinations.forEach((email, position) => recipients.push([alias.email, email, position]));
		// A deleted alias comes in as one deleted here: off and unpinned, and it can be restored.
		const deletedAt = alias.deletedAt ?? null;
		const enabled = alias.enabled && deletedAt === null;
		return db
			.prepare(
				`INSERT INTO aliases (address, mailbox_id, forward_enabled, forward_mode, destination, note, name, pinned, attached_recipients_only, deleted_at, num_id, uid, created_at, updated_at,
				 imported_from, imported_at, imported_forwarded, imported_blocked, imported_replied, imported_sent,
				 imported_last_forward_at, imported_last_block_at, imported_last_reply_at, imported_last_sent_at, imported_details)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT MAX(COALESCE(MAX(num_id), 0), COALESCE((SELECT value FROM num_id_floor WHERE tbl = 'aliases'), 0)) + 1 FROM aliases), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (address) DO NOTHING`,
			)
			.bind(
				alias.email,
				mailboxByDomain.get(domainOf(alias.email)) ?? "",
				enabled ? 1 : 0,
				enabled ? (alias.forwardMode === "no_promotions" ? "no_promotions" : "all") : "none",
				destinations[0] ?? null,
				alias.note,
				name,
				alias.pinned && deletedAt === null ? 1 : 0,
				alias.attachedOnly ? 1 : 0,
				deletedAt,
				crypto.randomUUID(),
				alias.createdAt ?? timestamp,
				timestamp,
				...history(alias),
			);
	});

	// Only for aliases this import made. Few statements, as the Free plan allows 50 queries in a request.
	for (let i = 0; i < recipients.length; i += 5_000) {
		statements.push(
			db
				.prepare(
					`INSERT INTO alias_recipients (alias_address, recipient_email, position)
					 SELECT json_extract(item.value, '$[0]'), json_extract(item.value, '$[1]'), json_extract(item.value, '$[2]') FROM json_each(?1) AS item
					 WHERE EXISTS (SELECT 1 FROM aliases WHERE address = json_extract(item.value, '$[0]') AND imported_at = ?2) ON CONFLICT DO NOTHING`,
				)
				.bind(JSON.stringify(recipients.slice(i, i + 5_000)), timestamp),
		);
	}

	let contacts = 0;
	for (const alias of list) {
		const seenContacts = new Set<string>();
		for (const contact of alias.contacts ?? []) {
			const email = normalizeEmail(contact.email);
			if (isOwnAddress(email, allOwnDomains) || seenContacts.has(email)) continue;
			seenContacts.add(email);
			contacts += 1;
			statements.push(
				db
					.prepare(
						`INSERT INTO contacts (id, alias_address, email, name, reverse_local, blocked, last_reply_at, num_id, created_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT MAX(COALESCE(MAX(num_id), 0), COALESCE((SELECT value FROM num_id_floor WHERE tbl = 'contacts'), 0)) + 1 FROM contacts), ?)
						 ON CONFLICT (alias_address, email) DO UPDATE SET
						   name = COALESCE(NULLIF(contacts.name, ''), excluded.name),
						   blocked = MAX(contacts.blocked, excluded.blocked),
						   last_reply_at = NULLIF(MAX(COALESCE(contacts.last_reply_at, 0), COALESCE(excluded.last_reply_at, 0)), 0),
						   created_at = MIN(contacts.created_at, excluded.created_at)`,
					)
					.bind(
						newId("ct"),
						alias.email,
						email,
						cleanDisplayName(contact.name),
						makeReverseLocal(email, settings.includeSenderInReverseAlias),
						contact.blocked ? 1 : 0,
						contact.lastSentAt,
						contact.createdAt ?? timestamp,
					),
			);
		}
	}
	// Labels by name (importAddyExtras made them); an alias keeps any labels it already had.
	// Matched here: SQLite's NOCASE knows A to Z only, and would not find "Éditeurs" by "éditeurs".
	const labelIds = new Map(list.some((alias) => alias.labels?.length) ? (await listLabels(db)).map((label) => [label.name.toLowerCase(), label.id]) : []);
	for (const alias of list) {
		for (const label of new Set((alias.labels ?? []).flatMap((name) => labelIds.get(name.toLowerCase()) ?? []))) {
			statements.push(
				db.prepare("INSERT OR IGNORE INTO alias_labels (alias_address, label_id) VALUES (?, ?)").bind(alias.email, label),
			);
		}
	}
	// A batch is one query; scale up dynamically so large imports with many contacts stay well below Workers' subrequest limit.
	const batchSize = Math.max(options.batchSize ?? 100, Math.ceil(statements.length / 400));
	let created = 0;
	let updated = 0;
	let deleted = 0;
	for (let i = 0; i < statements.length; i += batchSize) {
		const results = await db.batch(statements.slice(i, i + batchSize));
		results.forEach((result, offset) => {
			const idx = i + offset;
			if (idx >= list.length) return;
			const changes = result.meta.changes ?? 0;
			if (existing.has(list[idx]!.email)) updated += changes > 0 ? 1 : 0;
			else if (changes > 0) {
				created += 1;
				if (list[idx]!.deletedAt) deleted += 1;
			}
		});
	}
	// The imported history (the other service's last forward, reply or send, and the contacts'
	// own) counts toward when each alias was last used.
	await db
		.prepare(
			`UPDATE aliases SET last_used_at = NULLIF(MAX(COALESCE(last_used_at, 0), COALESCE(imported_last_forward_at, 0), COALESCE(imported_last_reply_at, 0), COALESCE(imported_last_sent_at, 0),
			   COALESCE((SELECT MAX(MAX(COALESCE(c.last_forward_at, 0), COALESCE(c.last_reply_at, 0))) FROM contacts c WHERE c.alias_address = aliases.address), 0)), 0)
			 WHERE imported_at = ?`,
		)
		.bind(timestamp)
		.run();

	return {
		found,
		created,
		updated,
		contacts,
		skippedDomains: selection.skippedDomains,
		newDestinations: [...newDestinations].sort(),
		deleted,
	};
}
