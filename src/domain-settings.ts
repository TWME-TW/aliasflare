/**
 * Per-domain configuration (addy.io's Custom Domains): stable UUIDs, active flag,
 * catch-all, description, default from_name, default_recipient, default_attached_recipients_only,
 * and ReDoS-safe auto_create_regex.
 */
import { now } from "./db";
import { clashingDomain, isOwnAddress } from "./domains";
import { cleanDisplayName, DOMAIN_PATTERN, MAX_NOTE_LENGTH, normalizeEmail } from "./format";
import { compileLinearRegex, testLinearRegex, type LinearRegex } from "./linear-regex";
import { createsAliasesFromMail, MAX_ALIAS_DOMAINS, type Settings } from "./settings";

export const MAX_REGEX_LENGTH = 200;

export type DomainRow = {
	domain: string;
	description: string | null;
	from_name: string | null;
	default_recipient: string | null;
	active: number;
	default_attached_recipients_only: number;
	auto_create_regex: string | null;
	created_at: number;
	updated_at: number;
};

export type DomainView = {
	id: string;
	domain: string;
	description: string | null;
	fromName: string | null;
	defaultRecipient: string | null;
	aliasesCount: number;
	active: boolean;
	catchAll: boolean;
	defaultAttachedRecipientsOnly: boolean;
	autoCreateRegex: string | null;
	createdAt: number;
	updatedAt: number;
};

export class DomainError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Deterministic UUIDv5-shaped ID from a domain name, stable even when aliasDomains is reordered. */
export async function domainUid(domain: string): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`domain:${domain.toLowerCase()}`)));
	const hex = [...bytes.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Rejects patterns that are too long, use backreferences / lookarounds, or contain nested
 * quantifiers (e.g. (a+)+, (a*)*, ([a-z]+)*, (a|aa)+).
 */
function hasSafeShape(pattern: string): boolean {
	if (!pattern || pattern.length > MAX_REGEX_LENGTH) return false;
	if (/[\u0000-\u001f\u007f]/.test(pattern)) return false;
	// Backreferences (\1..\9, \k<...>) and lookarounds can cause exponential backtracking.
	if (/\\(?:[1-9]|k<)/.test(pattern)) return false;
	if (/\(\?(?:<=|<!|=|!)/.test(pattern)) return false;
	// Track parenthesized group nesting and whether each group contains an inner quantifier or alternation.
	const stack: { hasQuantifier: boolean; hasAlternation: boolean }[] = [];
	let inClass = false;
	let groupCount = 0;
	let unboundedQuantifiers = 0;
	let lastWasQuantifier = false;
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i]!;
		if (ch === "\\") {
			i += 1;
			lastWasQuantifier = false;
			continue;
		}
		if (inClass) {
			if (ch === "]") inClass = false;
			lastWasQuantifier = false;
			continue;
		}
		if (ch === "[") {
			inClass = true;
			lastWasQuantifier = false;
			continue;
		}
		if (ch === "(") {
			groupCount += 1;
			if (groupCount > 15 || stack.length >= 6) return false;
			stack.push({ hasQuantifier: false, hasAlternation: false });
			lastWasQuantifier = false;
			continue;
		}
		if (ch === "|") {
			if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
			lastWasQuantifier = false;
			continue;
		}
		if (ch === ")") {
			const closed = stack.pop();
			if (!closed) return false;
			const next = pattern[i + 1];
			const followedByRepeat = next === "+" || next === "*" || next === "{";
			if (followedByRepeat && (closed.hasQuantifier || closed.hasAlternation)) return false;
			if (stack.length > 0) {
				if (closed.hasQuantifier || followedByRepeat) stack[stack.length - 1]!.hasQuantifier = true;
				if (closed.hasAlternation) stack[stack.length - 1]!.hasAlternation = true;
			}
			lastWasQuantifier = false;
			continue;
		}
		const isQuantifier = ch === "+" || ch === "*" || ch === "{";
		if (isQuantifier) {
			if (lastWasQuantifier) return false;
			let isUnbounded = ch === "+" || ch === "*";
			if (ch === "{") {
				const close = pattern.indexOf("}", i + 1);
				if (close < 0) return false;
				const inner = pattern.slice(i + 1, close);
				if (!/^\d{1,3}(?:,\d{0,3})?$/.test(inner)) return false;
				const [minStr, maxStr] = inner.split(",");
				const min = Number(minStr);
				const max = maxStr === undefined ? min : maxStr === "" ? 100 : Number(maxStr);
				if (min > 100 || max > 100 || max < min) return false;
				if (maxStr === "" || max - min > 20) isUnbounded = true;
				i = close;
			}
			if (isUnbounded) {
				unboundedQuantifiers += 1;
				if (unboundedQuantifiers > 4) return false;
			}
			if (stack.length > 0) stack[stack.length - 1]!.hasQuantifier = true;
			lastWasQuantifier = true;
			continue;
		}
		if (ch === "?") {
			lastWasQuantifier = false;
			continue;
		}
		lastWasQuantifier = false;
	}
	return !inClass && stack.length === 0;
}

const compiled = new Map<string, LinearRegex | null>();

/** The pattern ready to run, or null when it is not safe. Kept for the isolate's life: rules test the same few patterns on every message. */
function safeRegex(pattern: string): LinearRegex | null {
	let regex = compiled.get(pattern);
	if (regex === undefined) {
		regex = hasSafeShape(pattern) ? compileLinearRegex(pattern) : null;
		if (compiled.size >= 200) compiled.clear();
		compiled.set(pattern, regex);
	}
	return regex;
}

/**
 * Whether aliasflare can run the pattern. Matching takes linear time (see linear-regex.ts), so
 * patterns with several overlapping quantifiers, like ".*invoice.*", are fine.
 */
export function isSafeRegex(pattern: string): boolean {
	return safeRegex(pattern) !== null;
}

/**
 * Tests a string (capped at 8192 chars, matching MAX_RULE_SUBJECT_LENGTH) against a safe regex,
 * case-insensitively. Matching is guaranteed linear time (linear-regex.ts). False for a pattern
 * that is not safe: callers that negate the answer must check isSafeRegex() first.
 */
export function matchesSafeRegex(pattern: string, value: string): boolean {
	const regex = safeRegex(pattern);
	return regex !== null && testLinearRegex(regex, value.slice(0, 8192));
}

export const domainRowStatement = (db: D1Database, domain: string): D1PreparedStatement => db.prepare("SELECT * FROM domains WHERE domain = ?").bind(domain.toLowerCase());

export async function getDomainRow(db: D1Database, domain: string): Promise<DomainRow | null> {
	return domainRowStatement(db, domain).first<DomainRow>();
}

export async function ensureDomainRow(db: D1Database, domain: string): Promise<DomainRow> {
	const normalized = domain.toLowerCase();
	const existing = await getDomainRow(db, normalized);
	if (existing) return existing;
	const ts = now();
	await db
		.prepare("INSERT INTO domains (domain, active, default_attached_recipients_only, created_at, updated_at) VALUES (?, 1, 0, ?, ?) ON CONFLICT (domain) DO NOTHING")
		.bind(normalized, ts, ts)
		.run();
	return (await getDomainRow(db, normalized))!;
}

/** Lists every alias domain in settings merged with its `domains` table metadata and live alias count. */
export async function listDomainConfigs(db: D1Database, settings: Settings): Promise<DomainView[]> {
	if (!settings.aliasDomains.length) return [];
	const [domainRows, aliasCounts] = await db.batch([
		db.prepare("SELECT * FROM domains"),
		db.prepare("SELECT lower(substr(address, instr(address, '@') + 1)) AS domain, COUNT(*) AS n FROM aliases WHERE deleted_at IS NULL GROUP BY domain"),
	]);
	const byDomain = new Map<string, DomainRow>();
	for (const row of (domainRows?.results ?? []) as DomainRow[]) byDomain.set(row.domain.toLowerCase(), row);
	const counts = new Map<string, number>();
	for (const row of (aliasCounts?.results ?? []) as { domain: string; n: number }[]) counts.set(row.domain, Number(row.n));

	const uids = await Promise.all(settings.aliasDomains.map((domain) => domainUid(domain)));
	return settings.aliasDomains.map((domain, index) => {
		const row = byDomain.get(domain);
		return {
			id: uids[index]!,
			domain,
			description: row?.description ?? null,
			fromName: row?.from_name ?? null,
			defaultRecipient: row?.default_recipient ?? null,
			aliasesCount: counts.get(domain) ?? 0,
			active: row ? row.active === 1 : true,
			catchAll: createsAliasesFromMail(settings, domain),
			defaultAttachedRecipientsOnly: row ? row.default_attached_recipients_only === 1 : false,
			autoCreateRegex: row?.auto_create_regex ?? null,
			createdAt: row?.created_at ?? 946684800,
			updatedAt: row?.updated_at ?? 946684800,
		};
	});
}

/** Resolves a domain UUID to its configured domain name without hitting D1. */
export async function resolveDomainById(settings: Settings, id: string): Promise<string | null> {
	if (!settings.aliasDomains.length) return null;
	const uids = await Promise.all(settings.aliasDomains.map((domain) => domainUid(domain)));
	const index = uids.indexOf(id);
	return index >= 0 ? settings.aliasDomains[index]! : null;
}

function buildDomainView(id: string, domain: string, settings: Settings, row: DomainRow | null, aliasesCount: number): DomainView {
	return {
		id,
		domain,
		description: row?.description ?? null,
		fromName: row?.from_name ?? null,
		defaultRecipient: row?.default_recipient ?? null,
		aliasesCount,
		active: row ? row.active === 1 : true,
		catchAll: createsAliasesFromMail(settings, domain),
		defaultAttachedRecipientsOnly: row ? row.default_attached_recipients_only === 1 : false,
		autoCreateRegex: row?.auto_create_regex ?? null,
		createdAt: row?.created_at ?? 946684800,
		updatedAt: row?.updated_at ?? 946684800,
	};
}

export async function findDomainById(db: D1Database, settings: Settings, id: string): Promise<DomainView | null> {
	const domain = await resolveDomainById(settings, id);
	if (!domain) return null;
	const [rowRes, countRes] = await db.batch([
		domainRowStatement(db, domain),
		db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE deleted_at IS NULL AND lower(substr(address, instr(address, '@') + 1)) = ?").bind(domain),
	]);
	const row = ((rowRes?.results?.[0] as DomainRow | undefined) ?? null);
	const count = Number((countRes?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
	return buildDomainView(id, domain, settings, row, count);
}

export async function updateDomainConfig(
	db: D1Database,
	settings: Settings,
	id: string,
	input: { description?: string | null; fromName?: string | null; autoCreateRegex?: string | null; defaultRecipient?: string | null },
): Promise<DomainView> {
	const domain = await resolveDomainById(settings, id);
	if (!domain) throw new DomainError(404, "Not found");
	const sets: string[] = [];
	const params: unknown[] = [];
	if (input.description !== undefined) {
		const desc = input.description === null ? null : input.description.trim().slice(0, MAX_NOTE_LENGTH) || null;
		sets.push("description = ?");
		params.push(desc);
	}
	if (input.fromName !== undefined) {
		const name = input.fromName === null ? null : cleanDisplayName(input.fromName, 100);
		sets.push("from_name = ?");
		params.push(name);
	}
	if (input.autoCreateRegex !== undefined) {
		const raw = input.autoCreateRegex === null ? "" : input.autoCreateRegex.trim();
		if (raw && !isSafeRegex(raw)) {
			throw new DomainError(422, "The auto_create_regex is invalid or unsafe (avoid nested quantifiers, backreferences, lookarounds, or patterns over 200 characters).");
		}
		sets.push("auto_create_regex = ?");
		params.push(raw || null);
	}
	if (input.defaultRecipient !== undefined) {
		const raw = input.defaultRecipient === null ? "" : normalizeEmail(input.defaultRecipient);
		if (raw && isOwnAddress(raw, settings.aliasDomains)) {
			throw new DomainError(422, "This recipient address would loop.");
		}
		sets.push("default_recipient = ?");
		params.push(raw || null);
	}
	const ts = now();
	const stmts: D1PreparedStatement[] = [
		db
			.prepare("INSERT INTO domains (domain, active, default_attached_recipients_only, created_at, updated_at) VALUES (?, 1, 0, ?, ?) ON CONFLICT (domain) DO NOTHING")
			.bind(domain, ts, ts),
	];
	if (sets.length) {
		sets.push("updated_at = ?");
		params.push(ts);
		stmts.push(db.prepare(`UPDATE domains SET ${sets.join(", ")} WHERE domain = ?`).bind(...params, domain));
	}
	stmts.push(
		domainRowStatement(db, domain),
		db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE deleted_at IS NULL AND lower(substr(address, instr(address, '@') + 1)) = ?").bind(domain),
	);
	const results = await db.batch(stmts);
	const row = (results[results.length - 2]?.results?.[0] as DomainRow | undefined) ?? null;
	const count = Number((results[results.length - 1]?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
	return buildDomainView(id, domain, settings, row, count);
}

export async function setDomainFlag(
	db: D1Database,
	settings: Settings,
	id: string,
	flag: "active" | "default_attached_recipients_only",
	value: boolean,
): Promise<DomainView> {
	const domain = await resolveDomainById(settings, id);
	if (!domain) throw new DomainError(404, "Not found");
	const ts = now();
	const [, , rowRes, countRes] = await db.batch([
		db
			.prepare("INSERT INTO domains (domain, active, default_attached_recipients_only, created_at, updated_at) VALUES (?, 1, 0, ?, ?) ON CONFLICT (domain) DO NOTHING")
			.bind(domain, ts, ts),
		db.prepare(`UPDATE domains SET ${flag} = ?, updated_at = ? WHERE domain = ?`).bind(value ? 1 : 0, ts, domain),
		domainRowStatement(db, domain),
		db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE deleted_at IS NULL AND lower(substr(address, instr(address, '@') + 1)) = ?").bind(domain),
	]);
	const row = (rowRes?.results?.[0] as DomainRow | undefined) ?? null;
	const count = Number((countRes?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
	return buildDomainView(id, domain, settings, row, count);
}

export function validateNewDomain(domain: string, existingDomains: string[], defaultDestination?: string): string {
	const cleaned = domain.trim().toLowerCase().replace(/\.$/, "");
	if (!DOMAIN_PATTERN.test(cleaned)) throw new DomainError(422, "Enter a valid domain name.");
	if (existingDomains.includes(cleaned)) throw new DomainError(422, "This domain is already configured.");
	if (existingDomains.length >= MAX_ALIAS_DOMAINS) throw new DomainError(422, `At most ${MAX_ALIAS_DOMAINS} alias domains are allowed.`);
	const merged = [...existingDomains, cleaned];
	const clash = clashingDomain(merged);
	if (clash) throw new DomainError(422, `Domain ${cleaned} conflicts with another configured alias or reverse domain.`);
	if (defaultDestination && isOwnAddress(defaultDestination, merged)) {
		throw new DomainError(422, "This domain would loop with the default forwarding address.");
	}
	return cleaned;
}
