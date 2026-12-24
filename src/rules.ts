/**
 * Rules (addy.io's): conditions on sender, displayFrom, subject, alias, alias_description,
 * recipient or extension, and actions on mail that matches. Rules run in order; every matching
 * rule's actions apply, a later one overriding an earlier one's value. Regular expressions are
 * validated by isSafeRegex() to prevent ReDoS inside Workers' CPU budget.
 */
import { DEFAULT_SETTINGS } from "./settings";
import { isSafeRegex, matchesSafeRegex } from "./domain-settings";
import { extractEmail, MAX_NOTE_LENGTH, normalizeEmail, safeHttpsUrl } from "./format";
import { newId, now } from "./db";
import { hmacHex } from "./crypto";
import type { BannerLocation } from "./settings";

export const CONDITION_TYPES = ["sender", "displayFrom", "subject", "alias", "alias_description", "recipient", "extension"] as const;
export const MATCHES = [
	"is exactly",
	"is not",
	"contains",
	"does not contain",
	"starts with",
	"does not start with",
	"ends with",
	"does not end with",
	"matches regex",
	"does not match regex",
] as const;
export const ACTION_TYPES = [
	"block",
	"subject",
	"displayFrom",
	"forwardTo",
	"removeAttachments",
	"banner",
	"webhook",
	"encryption",
	"aliasDescription",
	"addLabel",
	"store",
	"quarantine",
] as const;
/** Actions that act on replies/sends too; the others only make sense for forwarded mail. */
export const REPLY_ACTIONS: readonly ActionType[] = ["block", "subject", "removeAttachments"];

export type ConditionType = (typeof CONDITION_TYPES)[number];
export type Match = (typeof MATCHES)[number];
export type ActionType = (typeof ACTION_TYPES)[number];
export type Condition = { type: ConditionType; match: Match; values: string[] };
export type Action = { type: ActionType; value: string };

export type RuleRow = {
	id: string;
	name: string;
	position: number;
	operator: "AND" | "OR";
	conditions: string;
	actions: string;
	forwards: number;
	replies: number;
	sends: number;
	active: number;
	applied: number;
	last_applied: number | null;
	created_at: number;
	updated_at: number;
};

export type Rule = Omit<RuleRow, "conditions" | "actions"> & { conditions: Condition[]; actions: Action[] };

export type RuleInput = {
	name: string;
	operator: "AND" | "OR";
	conditions: Condition[];
	actions: Action[];
	forwards: boolean;
	replies: boolean;
	sends: boolean;
	active: boolean;
};

export const MAX_RULES = 50;
export const MAX_CONDITIONS = 10;
const MAX_ACTIONS = 10;
export const MAX_VALUES = 20;
export const MAX_VALUE_LENGTH = 200;
export const MAX_RULE_NAME = 60;
export const MAX_WEBHOOK_URL = 500;
/** Webhooks one message can call, however many rules match. */
const MAX_WEBHOOKS = 3;

export class RuleError extends Error {
	constructor(readonly reason: "invalid" | "limit" | "missing" | "forwardTo" | "webhook" | "unsupported") {
		super(reason);
	}
}

const text = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");

const isRegexMatch = (match: Match): boolean => match === "matches regex" || match === "does not match regex";

/**
 * A condition as given, or null when it has no values. Anything aliasflare cannot test safely
 * (unsafe/ReDoS regular expressions, unknown types/matches, too many or too long values) refuses
 * the whole rule: leaving part of it out would make a rule match other mail than its author meant.
 */
function cleanCondition(raw: unknown): Condition | null {
	if (!raw || typeof raw !== "object") throw new RuleError("unsupported");
	const { type, match, values } = raw as Record<string, unknown>;
	// Several values: an array from the apps, one per line from the dashboard.
	const given = (Array.isArray(values) ? values : typeof values === "string" ? values.split(/\r?\n/) : [])
		.map((value) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : typeof value === "number" ? String(value) : ""))
		.filter(Boolean);
	if (!given.length) return null;
	if (!CONDITION_TYPES.includes(type as ConditionType) || !MATCHES.includes(match as Match)) throw new RuleError("unsupported");
	const regex = isRegexMatch(match as Match);
	const list = [...new Set(regex ? given : given.map((value) => value.toLowerCase()))];
	if (list.length > MAX_VALUES || list.some((value) => value.length > MAX_VALUE_LENGTH)) throw new RuleError("unsupported");
	if (regex && list.some((pattern) => !isSafeRegex(pattern))) throw new RuleError("unsupported");
	return { type: type as ConditionType, match: match as Match, values: list };
}

function cleanAction(raw: unknown, ownHosts: string[]): Action | null {
	if (!raw || typeof raw !== "object") throw new RuleError("unsupported");
	const { type, value } = raw as Record<string, unknown>;
	if (!ACTION_TYPES.includes(type as ActionType)) throw new RuleError("unsupported");
	const kind = type as ActionType;
	if (kind === "block" || kind === "removeAttachments" || kind === "store" || kind === "quarantine") return { type: kind, value: "true" };
	if (kind === "banner") {
		if (value === "off" || value === "top" || value === "bottom") return { type: kind, value };
		return null;
	}
	if (kind === "encryption") {
		if (value === true || value === 1 || value === "1" || value === "true") return { type: kind, value: "true" };
		if (value === false || value === 0 || value === "0" || value === "false") return { type: kind, value: "false" };
		return null;
	}
	if (kind === "webhook") {
		// A public https address: never a private network, a port, credentials in the URL, or this
		// deployment's own host — a webhook back into aliasflare would loop.
		const rawUrl = typeof value === "string" ? value.trim() : "";
		if (!rawUrl) return null;
		const url = rawUrl.length <= MAX_WEBHOOK_URL ? safeHttpsUrl(rawUrl, ownHosts) : null;
		if (!url) throw new RuleError("webhook");
		return { type: kind, value: url.href };
	}
	const maxLen = kind === "displayFrom" ? 100 : kind === "aliasDescription" ? MAX_NOTE_LENGTH : kind === "addLabel" ? 64 : MAX_VALUE_LENGTH;
	const cleaned = text(typeof value === "number" ? String(value) : value, maxLen);
	if (!cleaned) return null;
	if (kind === "forwardTo") {
		const email = extractEmail(cleaned);
		if (!email) throw new RuleError("forwardTo");
		return { type: kind, value: email };
	}
	return { type: kind, value: cleaned };
}

/** Checks a rule from a form or an app. A rule needs a name, a condition and an action. */
export function cleanRule(raw: Record<string, unknown>, ownHosts: string[] = []): RuleInput {
	const name = text(raw.name, MAX_RULE_NAME);
	const rawConditions = Array.isArray(raw.conditions) ? raw.conditions : [];
	const rawActions = Array.isArray(raw.actions) ? raw.actions : [];
	if (rawConditions.length > MAX_CONDITIONS || rawActions.length > MAX_ACTIONS) throw new RuleError("unsupported");
	const conditions = rawConditions.map(cleanCondition).filter((c): c is Condition => !!c);
	const actions = rawActions.map((action) => cleanAction(action, ownHosts)).filter((a): a is Action => !!a);
	if (!name || !conditions.length || !actions.length) throw new RuleError("invalid");
	if (raw.operator !== undefined && raw.operator !== null && typeof raw.operator !== "string") throw new RuleError("invalid");
	const rawOp = raw.operator === undefined || raw.operator === null || raw.operator === "" ? "AND" : raw.operator.trim().toUpperCase();
	if (rawOp !== "AND" && rawOp !== "OR") throw new RuleError("invalid");
	const flag = (value: unknown, fallback: boolean) => (value === undefined ? fallback : value === true || value === 1 || value === "1" || value === "true" || value === "on");
	return {
		name,
		operator: rawOp,
		conditions,
		actions,
		forwards: flag(raw.forwards, true),
		replies: flag(raw.replies, false),
		sends: flag(raw.sends, false),
		active: flag(raw.active, true),
	};
}

function parse(row: RuleRow): Rule {
	const json = <T>(value: string): T[] => {
		try {
			const parsed = JSON.parse(value);
			return Array.isArray(parsed) ? parsed : [];
		} catch {
			return [];
		}
	};
	return { ...row, conditions: json<Condition>(row.conditions), actions: json<Action>(row.actions) };
}

export async function listRules(db: D1Database): Promise<Rule[]> {
	const { results } = await db.prepare("SELECT * FROM rules ORDER BY position, created_at").all<RuleRow>();
	return results.map(parse);
}

export async function getRule(db: D1Database, id: string): Promise<Rule | null> {
	const row = await db.prepare("SELECT * FROM rules WHERE id = ?").bind(id).first<RuleRow>();
	return row ? parse(row) : null;
}

export async function createRule(db: D1Database, input: RuleInput): Promise<Rule> {
	const id = newId("rl");
	const timestamp = now();
	// Enforce MAX_RULES and compute the next position atomically inside the INSERT.
	const result = await db
		.prepare(
			`INSERT INTO rules (id, name, position, operator, conditions, actions, forwards, replies, sends, active, created_at, updated_at)
			 SELECT ?, ?, COALESCE(MAX(position), -1) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?
			 FROM rules
			 HAVING COUNT(*) < ?`,
		)
		.bind(
			id,
			input.name,
			input.operator,
			JSON.stringify(input.conditions),
			JSON.stringify(input.actions),
			+input.forwards,
			+input.replies,
			+input.sends,
			+input.active,
			timestamp,
			timestamp,
			MAX_RULES,
		)
		.run();
	if (!result.meta.changes) throw new RuleError("limit");
	return (await getRule(db, id))!;
}

/**
 * Adds rules after the existing ones, in two queries whatever their number (an import may run on
 * the Workers Free plan's 50). Stops at MAX_RULES; returns how many were added.
 */
export async function insertRules(db: D1Database, inputs: RuleInput[]): Promise<number> {
	if (!inputs.length) return 0;
	const count = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS top FROM rules").first<{ n: number; top: number }>();
	const room = Math.max(0, MAX_RULES - Number(count?.n ?? 0));
	const timestamp = now();
	const statements = inputs.slice(0, room).map((input, index) =>
		db
			.prepare(
				"INSERT INTO rules (id, name, position, operator, conditions, actions, forwards, replies, sends, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.bind(
				newId("rl"),
				input.name,
				Number(count?.top ?? -1) + 1 + index,
				input.operator,
				JSON.stringify(input.conditions),
				JSON.stringify(input.actions),
				+input.forwards,
				+input.replies,
				+input.sends,
				+input.active,
				timestamp,
				timestamp,
			),
	);
	if (statements.length) await db.batch(statements);
	return statements.length;
}

export async function updateRule(db: D1Database, id: string, input: RuleInput): Promise<Rule> {
	const result = await db
		.prepare("UPDATE rules SET name = ?, operator = ?, conditions = ?, actions = ?, forwards = ?, replies = ?, sends = ?, active = ?, updated_at = ? WHERE id = ?")
		.bind(input.name, input.operator, JSON.stringify(input.conditions), JSON.stringify(input.actions), +input.forwards, +input.replies, +input.sends, +input.active, now(), id)
		.run();
	if (!result.meta.changes) throw new RuleError("missing");
	return (await getRule(db, id))!;
}

export async function setRuleActive(db: D1Database, id: string, active: boolean): Promise<boolean> {
	const result = await db.prepare("UPDATE rules SET active = ?, updated_at = ? WHERE id = ?").bind(+active, now(), id).run();
	return (result.meta.changes ?? 0) > 0;
}

export async function deleteRule(db: D1Database, id: string): Promise<boolean> {
	const result = await db.prepare("DELETE FROM rules WHERE id = ?").bind(id).run();
	return (result.meta.changes ?? 0) > 0;
}

/** The ids of these rules in the order asked for; rules that are not named follow as they were. */
export function ruleOrder(rules: Rule[], ids: string[]): string[] {
	const known = new Set(rules.map((rule) => rule.id));
	const first = new Set(ids.filter((id) => known.has(id)));
	return [...first, ...rules.map((rule) => rule.id).filter((id) => !first.has(id))];
}

/** Puts the rules in this order; rules left out keep their place after them. */
export async function reorderRules(db: D1Database, ids: string[], current?: Rule[]): Promise<void> {
	const order = ruleOrder(current ?? (await listRules(db)), ids);
	if (order.length) await db.batch(order.map((id, position) => db.prepare("UPDATE rules SET position = ? WHERE id = ?").bind(position, id)));
}

/** Moves a rule one place up (-1) or down (+1). */
export async function moveRule(db: D1Database, id: string, step: -1 | 1): Promise<void> {
	const rules = await listRules(db);
	const ids = rules.map((rule) => rule.id);
	const at = ids.indexOf(id);
	const to = at + step;
	if (at < 0 || to < 0 || to >= ids.length) return;
	[ids[at], ids[to]] = [ids[to]!, ids[at]!];
	await reorderRules(db, ids, rules);
}

export const webhookUrls = (rule: Pick<Rule, "actions">): string[] => rule.actions.filter((action) => action.type === "webhook").map((action) => action.value);

function test(match: Match, subject: string, value: string): boolean {
	switch (match) {
		case "is exactly":
			return subject === value;
		case "is not":
			return subject !== value;
		case "contains":
			return subject.includes(value);
		case "does not contain":
			return !subject.includes(value);
		case "starts with":
			return subject.startsWith(value);
		case "does not start with":
			return !subject.startsWith(value);
		case "ends with":
			return subject.endsWith(value);
		case "does not end with":
			return !subject.endsWith(value);
		case "matches regex":
			return matchesSafeRegex(value, subject);
		case "does not match regex":
			return !matchesSafeRegex(value, subject);
	}
}

export type RuleMessage = {
	sender: string;
	senders?: string[];
	envelopeSender?: string | null;
	/** SPF passed for the envelope sender. Without that anyone can write any address there. */
	envelopeVerified?: boolean;
	displayFrom?: string | null;
	spoofed?: boolean;
	subject: string;
	alias: string;
	aliasDescription?: string | null;
	recipient?: string | null;
	extension?: string | null;
};

const MAX_RULE_SUBJECT_LENGTH = 8192;

type NormalizedMessage = {
	sender: string;
	displayFrom: string;
	alias: string;
	aliasDescription: string;
	recipient: string;
	extension: string;
	subject: string;
};

function normalizeField(value: string | null | undefined, max = MAX_RULE_SUBJECT_LENGTH): string {
	return (value ?? "").slice(0, max).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().toLowerCase();
}

function normalizeMessage(message: RuleMessage): NormalizedMessage {
	return {
		sender: normalizeEmail(message.sender),
		displayFrom: normalizeField(message.displayFrom, 256),
		alias: normalizeEmail(message.alias),
		aliasDescription: normalizeField(message.aliasDescription, MAX_NOTE_LENGTH),
		recipient: normalizeEmail(message.recipient ?? ""),
		extension: normalizeField(message.extension, 128),
		subject: normalizeField(message.subject),
	};
}

function fieldValue(type: ConditionType, message: NormalizedMessage): string {
	switch (type) {
		case "sender":
			return message.sender;
		case "displayFrom":
			return message.displayFrom;
		case "alias":
			return message.alias;
		case "alias_description":
			return message.aliasDescription;
		case "recipient":
			return message.recipient;
		case "extension":
			return message.extension;
		case "subject":
			return message.subject;
	}
}

/** Whether the message meets the condition: any of its values for a positive match, all of them for a negative one ("is not a or b"). */
function meets(condition: Condition, message: NormalizedMessage): boolean {
	const field = fieldValue(condition.type, message);
	const negative = condition.match.startsWith("is not") || condition.match.startsWith("does not");
	return negative ? condition.values.every((value) => test(condition.match, field, value)) : condition.values.some((value) => test(condition.match, field, value));
}

/**
 * A stored rule with a regular expression aliasflare cannot run (saved by a version that could, say).
 * Such a rule never applies: skipping only the pattern would make "does not match regex" hold for
 * all mail, and a Block rule would then block everything.
 */
export function hasUnusableRegex(rule: Pick<Rule, "conditions">): boolean {
	return rule.conditions.some((condition) => isRegexMatch(condition.match) && condition.values.some((value) => !isSafeRegex(value)));
}

/** The active rules that never apply because of such an expression, for the owner to be told about. */
export async function unusableRules(db: D1Database): Promise<Rule[]> {
	const { results } = await db.prepare("SELECT * FROM rules WHERE active = 1 AND conditions LIKE '%regex%' ORDER BY position, created_at").all<RuleRow>();
	return results.map(parse).filter(hasUnusableRegex);
}

/** What a rule does to keep mail from going out, or from going out readable. */
const PROTECTS: readonly ActionType[] = ["encryption", "block", "quarantine", "store"];

/** Whether another note on an alias changes if a rule that protects its mail, and looks at the note, matches. */
function noteDecides(rules: Rule[], before: string | null, after: string | null): boolean {
	const [old, next] = [before, after].map((aliasDescription) => normalizeMessage({ sender: "", subject: "", alias: "", aliasDescription, recipient: "" })) as [NormalizedMessage, NormalizedMessage];
	return rules.some(
		(rule) =>
			!!rule.active &&
			!hasUnusableRegex(rule) &&
			rule.actions.some((action) => PROTECTS.includes(action.type)) &&
			rule.conditions.some((condition) => condition.type === "alias_description" && meets(condition, old) !== meets(condition, next)),
	);
}

/** The first of these aliases for which this note, or the one worked out from the note it has, would decide so, or null. */
export async function decidingNote(db: D1Database, addresses: string[], note: string | null | ((address: string, current: string | null) => string | null)): Promise<string | null> {
	const [rules, { results }] = await Promise.all([
		listRules(db),
		db.prepare("SELECT address, note FROM aliases WHERE deleted_at IS NULL AND address IN (SELECT value FROM json_each(?))").bind(JSON.stringify(addresses)).all<{ address: string; note: string | null }>(),
	]);
	const after = (alias: { address: string; note: string | null }) => (typeof note === "function" ? note(alias.address, alias.note) : note)?.trim().slice(0, MAX_NOTE_LENGTH) || null;
	return results.find((alias) => noteDecides(rules, alias.note, after(alias)))?.address ?? null;
}

function ruleMatchesNormalized(rule: Rule, message: NormalizedMessage): boolean {
	if (!rule.conditions.length || hasUnusableRegex(rule)) return false;
	return rule.operator === "OR" ? rule.conditions.some((c) => meets(c, message)) : rule.conditions.every((c) => meets(c, message));
}

export function ruleMatches(rule: Rule, message: RuleMessage): boolean {
	return ruleMatchesNormalized(rule, normalizeMessage(message));
}

/** The addresses active rules forward to: the owner's mailboxes, so replies from them are the owner's too. */
export async function ruleForwardAddresses(db: D1Database): Promise<string[]> {
	const { results } = await db.prepare("SELECT * FROM rules WHERE active = 1 AND forwards = 1 AND actions LIKE '%forwardTo%'").all<RuleRow>();
	return [...new Set(results.flatMap((row) => parse(row).actions.filter((action) => action.type === "forwardTo").map((action) => action.value)))];
}

export type RuleOutcome = {
	block?: string;
	subject?: string;
	displayFrom?: string;
	forwardTo?: string;
	removeAttachments?: boolean;
	hideBanner?: boolean;
	bannerLocation?: BannerLocation;
	encryption?: boolean;
	aliasDescription?: string;
	addLabels?: string[];
	/** Store directly into built-in INBOX without external forwarding. */
	storeInMailbox?: boolean;
	/** Quarantine directly into built-in Skipped folder without external forwarding. */
	quarantineInMailbox?: boolean;
	/** Webhooks to call, with the name of the rule that asked. */
	webhooks?: { rule: string; url: string }[];
	applied: string[];
};

/**
 * Evaluates a rule that protects (see PROTECTIVE) condition by condition across candidate senders.
 * Positive sender conditions match if any candidate matches (envelope or From, so spoofing From
 * cannot evade a block). Negative sender conditions ("does not end with @work.test") must hold
 * for every sender that is not forged: a From that failed DMARC, or an envelope sender SPF did not
 * pass for, cannot exempt a message.
 */
function protectiveRuleMatches(
	rule: Rule,
	message: NormalizedMessage,
	candidates: string[],
	negativeCandidates: string[],
	spoofed: boolean,
): boolean {
	if (!rule.conditions.length || hasUnusableRegex(rule)) return false;
	const check = (condition: Condition) => {
		const negative = condition.match.startsWith("is not") || condition.match.startsWith("does not");
		if (condition.type === "displayFrom") {
			// A forged From display name must not exempt a spoofed message from a negative displayFrom condition.
			if (negative && spoofed) return true;
			return meets(condition, message);
		}
		if (condition.type !== "sender") return meets(condition, message);
		if (negative) {
			return negativeCandidates.length === 0 || negativeCandidates.every((sender) => meets(condition, { ...message, sender }));
		}
		return candidates.some((sender) => meets(condition, { ...message, sender }));
	};
	return rule.operator === "OR" ? rule.conditions.some(check) : rule.conditions.every(check);
}

/** Actions that keep something from the owner's inbox. A sender that failed DMARC must not get past them. */
const PROTECTIVE: readonly ActionType[] = ["block", "quarantine", "removeAttachments"];

type RuleKind = "forwards" | "replies" | "sends";

/** The active rules for forwarded mail, replies, or sends, in the order they run. */
export async function activeRules(db: D1Database, kind: RuleKind): Promise<Rule[]> {
	const column = kind === "forwards" ? "forwards = 1" : kind === "sends" ? "sends = 1" : "replies = 1";
	const { results } = await db.prepare(`SELECT * FROM rules WHERE active = 1 AND ${column} ORDER BY position, created_at`).all<RuleRow>();
	return results.map(parse);
}

/** Evaluates active rules without writing application counts back to D1. */
export function evaluateRules(rules: Rule[], kind: RuleKind, message: RuleMessage): RuleOutcome {
	const outcome: RuleOutcome = { applied: [] };
	const normalized = normalizeMessage(message);
	const candidates = [...new Set([message.sender, ...(message.senders ?? [])].filter(Boolean).map(normalizeEmail))];
	// Who may exempt a message from "does not end with ...": the From address unless it is spoofed (DMARC
	// fail / missing / multiple From), and the envelope sender only when SPF passed for it.
	const negativeCandidates = [...(message.spoofed ? [] : [message.sender]), ...(message.envelopeVerified && message.envelopeSender ? [message.envelopeSender] : [])].map(normalizeEmail);
	for (const rule of rules) {
		const actions = kind !== "forwards" ? rule.actions.filter((action) => REPLY_ACTIONS.includes(action.type)) : rule.actions;
		if (!actions.length) continue;
		const protectiveMatched = actions.some((action) => PROTECTIVE.includes(action.type)) && protectiveRuleMatches(rule, normalized, candidates, negativeCandidates, !!message.spoofed);
		// A spoofed From address must not trigger positive sender/displayFrom rules (forwardTo, displayFrom, subject, banner, encryption).
		const hasSenderCondition = rule.conditions.some((condition) => condition.type === "sender" || condition.type === "displayFrom");
		const normalMatched = !(message.spoofed && hasSenderCondition) && ruleMatchesNormalized(rule, normalized);
		if (!protectiveMatched && !normalMatched) continue;
		let applied = false;
		for (const action of actions) {
			if (action.type === "block") {
				if (protectiveMatched) {
					outcome.block ??= rule.name;
					applied = true;
				}
				continue;
			}
			// Protective actions (quarantine, removeAttachments) also match across envelope/secondary senders;
			// non-protective actions only run on normal From matches (and never on forged sender/displayFrom).
			if (!normalMatched && !(protectiveMatched && PROTECTIVE.includes(action.type))) continue;
			applied = true;
			if (action.type === "subject") outcome.subject = action.value;
			else if (action.type === "displayFrom") outcome.displayFrom = action.value;
			else if (action.type === "forwardTo") outcome.forwardTo = action.value;
			else if (action.type === "removeAttachments") outcome.removeAttachments = true;
			else if (action.type === "banner") {
				const loc = action.value === "top" || action.value === "bottom" ? action.value : "off";
				outcome.bannerLocation = loc;
				outcome.hideBanner = loc === "off";
			} else if (action.type === "encryption") outcome.encryption = action.value === "true";
			else if (action.type === "aliasDescription") outcome.aliasDescription = action.value;
			else if (action.type === "addLabel") (outcome.addLabels ??= []).push(action.value);
			else if (action.type === "store") outcome.storeInMailbox = true;
			else if (action.type === "quarantine") outcome.quarantineInMailbox = true;
			else if (action.type === "webhook" && (outcome.webhooks ??= []).length < MAX_WEBHOOKS) outcome.webhooks.push({ rule: rule.name, url: action.value });
		}
		if (applied) outcome.applied.push(rule.id);
		if (outcome.block || outcome.quarantineInMailbox) break;
	}
	return outcome;
}

/** The rules with these actions left out of them. */
export function withoutActions(rules: Rule[], types: ActionType[]): Rule[] {
	return rules.map((rule) => ({ ...rule, actions: rule.actions.filter((action) => !types.includes(action.type)) }));
}

/** Records rule usage counts for a set of applied rule IDs (deduplicated). */
export async function recordRuleApplications(db: D1Database, appliedIds: string[]): Promise<void> {
	const unique = [...new Set(appliedIds)];
	if (!unique.length) return;
	const timestamp = now();
	await db.batch(unique.map((id) => db.prepare("UPDATE rules SET applied = applied + 1, last_applied = ? WHERE id = ?").bind(timestamp, id)));
}

/** The combined actions of every active rule that matches. `rules` when they were read already, for a message to several recipients. */
export async function runRules(db: D1Database, kind: RuleKind, message: RuleMessage, rules?: Rule[]): Promise<RuleOutcome> {
	const outcome = evaluateRules(rules ?? (await activeRules(db, kind)), kind, message);
	await recordRuleApplications(db, outcome.applied);
	return outcome;
}

/** The key webhook requests are signed with, shown on the Rules page so the receiver can check them. */
export function webhookKey(signingSecret: string): Promise<string> {
	return hmacHex(signingSecret, "aliasflare rule webhook");
}

const MAX_WEBHOOKS_PER_MESSAGE = 5;
const WEBHOOK_RATE_WINDOW_MS = 60_000;
/** Recent calls by target, in this isolate only: the limit is a brake on bursts, not an exact count. */
const webhookWindow = new Map<string, number[]>();

function allowWebhookCall(targetKey: string, nowMs: number, perMinute: number): boolean {
	if (perMinute <= 0) return true;
	if (webhookWindow.size > 256) {
		for (const [k, stamps] of webhookWindow) {
			const recent = stamps.filter((t) => nowMs - t < WEBHOOK_RATE_WINDOW_MS);
			if (recent.length) webhookWindow.set(k, recent);
			else webhookWindow.delete(k);
		}
	}
	const recent = (webhookWindow.get(targetKey) ?? []).filter((t) => nowMs - t < WEBHOOK_RATE_WINDOW_MS);
	if (recent.length >= perMinute) {
		webhookWindow.set(targetKey, recent);
		return false;
	}
	recent.push(nowMs);
	webhookWindow.set(targetKey, recent);
	return true;
}

/**
 * Calls the webhooks of the rules that matched: a JSON POST about the message (never its body),
 * signed in X-Aliasflare-Signature (HMAC-SHA256 of the body with the key on the Rules page, hex).
 * A slow or failing receiver never holds up or fails the message: each call gets 5 seconds, and
 * the outcome is only logged. Makes each call (rule and URL) once per message and applies the per-target
 * minute cap from Settings so inbound mail bursts cannot flood third-party endpoints.
 */
export async function callWebhooks(
	signingSecret: string,
	webhooks: RuleOutcome["webhooks"],
	message: { alias: string; sender: string; subject: string },
	blockedHosts: string[] = [],
	perMinute = DEFAULT_SETTINGS.webhooksPerMinute,
): Promise<void> {
	if (!webhooks?.length) return;
	const key = await webhookKey(signingSecret);
	const seen = new Set<string>();
	const unique: NonNullable<RuleOutcome["webhooks"]> = [];
	for (const item of webhooks) {
		// Two rules may share a URL: the receiver tells them apart by the rule's name in the body.
		const call = JSON.stringify([item.rule, item.url]);
		if (seen.has(call)) continue;
		seen.add(call);
		unique.push(item);
		if (unique.length >= MAX_WEBHOOKS_PER_MESSAGE) break;
	}
	const nowMs = Date.now();
	await Promise.all(
		unique.map(async ({ rule, url }) => {
			const safe = safeHttpsUrl(url, blockedHosts);
			if (!safe) {
				console.warn(JSON.stringify({ event: "webhook", rule, error: "disallowed url" }));
				return;
			}
			if (!allowWebhookCall(`${safe.origin}${safe.pathname}`, nowMs, perMinute)) {
				console.warn(JSON.stringify({ event: "webhook", rule, error: "rate limited" }));
				return;
			}
			const body = JSON.stringify({ event: "rule.matched", rule, alias: message.alias, sender: message.sender, subject: message.subject, received_at: new Date().toISOString() });
			try {
				const response = await fetch(safe.href, {
					method: "POST",
					headers: { "Content-Type": "application/json", "User-Agent": "aliasflare", "X-Aliasflare-Signature": await hmacHex(key, body) },
					body,
					redirect: "manual",
					signal: AbortSignal.timeout(5000),
				});
				await response.body?.cancel();
				if (!response.ok) console.warn(JSON.stringify({ event: "webhook", rule, status: response.status }));
			} catch (error) {
				const errMsg = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").slice(0, 200);
				console.warn(JSON.stringify({ event: "webhook", rule, error: errMsg }));
			}
		}),
	);
}
