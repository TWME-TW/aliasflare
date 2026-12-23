/** Rules as the assistant sees and proposes them. Like any change, a rule is saved only on approval. */
import { listDestinations } from "../compat/aliases";
import { translator, type MessageKey, type Translate } from "../i18n";
import { actionText, conditionText, ruleNotice } from "../rule-text";
import { ACTION_TYPES, cleanRule, CONDITION_TYPES, createRule, deleteRule, hasUnusableRegex, listRules, MATCHES, MAX_CONDITIONS, MAX_RULE_NAME, MAX_VALUES, reorderRules, RuleError, updateRule, type Action, type Rule, type RuleInput } from "../rules";
import type { Settings } from "../settings";
import type { ToolSpec } from "./provider";
import type { ProposalField } from "./tools";

type Json = Record<string, unknown>;

export type RuleProposal =
	| { tool: "create_rule"; after: RuleInput }
	/** `place` is where it stands among the rules, from 1. `frees`: this block or quarantine rule would no longer stop mail that a later rule sends out. */
	| { tool: "change_rule"; id: string; before: RuleInput; after: RuleInput; place?: { from: number; to: number }; frees?: true }
	| { tool: "delete_rule"; id: string; before: RuleInput; frees?: true };
export const isRuleProposal = (proposal: { tool: string }): proposal is RuleProposal => proposal.tool === "create_rule" || proposal.tool === "change_rule" || proposal.tool === "delete_rule";

const RULE_PROPERTIES: Json = {
	name: { type: "string", maxLength: MAX_RULE_NAME },
	match: { type: "string", enum: ["all", "any"], description: "Whether mail must meet all conditions (default) or any." },
	conditions: {
		type: "array",
		minItems: 1,
		maxItems: MAX_CONDITIONS,
		items: {
			type: "object",
			properties: {
				type: { type: "string", enum: [...CONDITION_TYPES], description: "alias_description is the alias's note, extension the +tag." },
				match: { type: "string", enum: [...MATCHES] },
				values: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_VALUES, description: "Any of them can match; with \"not\", none may." },
			},
			required: ["type", "match", "values"],
			additionalProperties: false,
		},
	},
	actions: {
		type: "array",
		minItems: 1,
		maxItems: 10,
		items: {
			type: "object",
			properties: {
				type: { type: "string", enum: [...ACTION_TYPES], description: "store keeps the message in the built-in mailbox instead of forwarding it, quarantine puts it in Skipped." },
				value: { type: "string", description: "subject, displayFrom, aliasDescription, addLabel: the text. forwardTo: one of the owner's own forwarding addresses. webhook: a public https address. encryption: true or false. banner: off, top or bottom. The others need none." },
				host: { type: "string", description: "Instead of value, for a webhook the rule has already: its host as list_rules shows it. The address then stays." },
			},
			required: ["type"],
			additionalProperties: false,
		},
	},
	forwarded_mail: { type: "boolean", description: "Whether it acts on mail that arrives for an alias (default true)." },
	replies: { type: "boolean", description: "Whether it acts on replies and new messages the owner sends through an alias (default false)." },
	turned_on: { type: "boolean", description: "Default true." },
};
const APPROVAL = "The owner has to approve it, with their passkey if the rule forwards mail, calls a webhook or turns encryption off, or if a block is lifted from mail such a rule acts on.";

export const RULE_TOOLS: ToolSpec[] = [
	{
		name: "list_rules",
		description: "The owner's rules for mail, in the order they run: conditions, actions, how often each applied. Of a webhook only the host is shown. Long rules come in several pages.",
		parameters: { type: "object", properties: { page: { type: "integer", minimum: 1, description: "Page number, from 1." } }, additionalProperties: false },
	},
	{
		name: "create_rule",
		description: `Proposes a new rule, which runs after the others. To only block a sender, block_senders is simpler. ${APPROVAL}`,
		parameters: { type: "object", properties: RULE_PROPERTIES, required: ["name", "conditions", "actions"], additionalProperties: false },
	},
	{
		name: "change_rule",
		description: `Proposes changing a rule, turning it on or off, or moving it. Give only what changes; conditions and actions replace the whole list. ${APPROVAL}`,
		parameters: {
			type: "object",
			properties: { id: { type: "string", description: "From list_rules." }, ...RULE_PROPERTIES, position: { type: "integer", minimum: 1, description: "Its new place in the order, from 1." } },
			required: ["id"],
			additionalProperties: false,
		},
	},
	{
		name: "delete_rule",
		description: `Proposes deleting a rule, which cannot be undone. To only stop it, change_rule with turned_on false is enough. ${APPROVAL}`,
		parameters: { type: "object", properties: { id: { type: "string", description: "From list_rules." } }, required: ["id"], additionalProperties: false },
	},
];

const hostOf = (address: string) => (URL.canParse(address) ? new URL(address).host : "");
export const contents = ({ name, operator, conditions, actions, forwards, replies, sends, active }: Rule): RuleInput => ({ name, operator, conditions, actions, forwards: !!forwards, replies: !!replies, sends: !!sends, active: !!active });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The rules in the form the tools take them, as many on a page as fit in `maxLength` characters. A webhook's
 * address can hold a key, so only its host is told.
 */
export async function rulesForModel(db: D1Database, page: unknown, maxLength: number): Promise<Json> {
	const rules = await listRules(db);
	const pages: Json[][] = [[]];
	let length = 0;
	for (const [index, rule] of rules.entries()) {
		let shown: Json = {
			id: rule.id,
			position: index + 1,
			name: rule.name,
			turned_on: !!rule.active,
			match: rule.operator === "OR" ? "any" : "all",
			conditions: rule.conditions,
			actions: rule.actions.map(({ type, value }) => (type === "webhook" ? { type, host: hostOf(value) } : { type, value })),
			forwarded_mail: !!rule.forwards,
			replies: !!(rule.replies || rule.sends),
			times_applied: rule.applied,
			last_applied: rule.last_applied ? new Date(rule.last_applied * 1000).toISOString() : null,
			...(hasUnusableRegex(rule) ? { problem: "A regular expression in it cannot be used, so the rule never applies." } : {}),
		};
		if (JSON.stringify(shown).length > maxLength) {
			const { conditions: _conditions, actions: _actions, ...rest } = shown;
			shown = { ...rest, too_long: "Its conditions and actions are too long to show here. The owner sees them on the Rules page." };
		}
		const size = JSON.stringify(shown).length + 1;
		if (length && length + size > maxLength) {
			pages.push([]);
			length = 0;
		}
		pages.at(-1)!.push(shown);
		length += size;
	}
	const at = Number.isInteger(page) ? Math.min(pages.length, Math.max(1, page as number)) : 1;
	return { rules: pages[at - 1]!, ...(pages.length > 1 ? { page: at, pages: pages.length, total: rules.length } : {}) };
}

/** Mail goes only to the owner's own forwarding addresses, as on the dashboard. */
async function checkForwardTo(db: D1Database, settings: Settings, { actions }: RuleInput): Promise<void> {
	const addresses = actions.filter((action) => action.type === "forwardTo").map((action) => action.value);
	if (!addresses.length) return;
	const own = (await listDestinations(db, settings)).map((destination) => destination.email);
	if (addresses.some((address) => !own.includes(address))) throw new RuleError("forwardTo");
}

/** Puts back the addresses of webhooks that were named by their host. */
function withWebhooks(given: unknown, before: Action[]): unknown {
	if (!Array.isArray(given)) return given;
	const left = before.filter((action) => action.type === "webhook");
	return given.map((action: unknown) => {
		if (!action || typeof action !== "object") return action;
		const { type, value, host } = action as Json;
		if (type !== "webhook" || value) return action;
		if (typeof host !== "string" || !host) throw new RuleError("webhook");
		const at = left.findIndex((known) => hostOf(known.value) === host);
		if (at < 0) throw new RuleError("webhook");
		return left.splice(at, 1)[0];
	});
}

export async function proposeRule(db: D1Database, settings: Settings, tool: RuleProposal["tool"], args: Json, hosts: string[]): Promise<{ proposal: RuleProposal } | { error: string }> {
	for (const key of ["forwarded_mail", "replies", "turned_on"]) if (args[key] !== undefined && typeof args[key] !== "boolean") return { error: `${key} must be true or false.` };
	if (args.match !== undefined && args.match !== "all" && args.match !== "any") return { error: "match must be all or any." };
	const rules = tool === "create_rule" ? [] : await listRules(db);
	const at = rules.findIndex((rule) => rule.id === args.id);
	if (tool !== "create_rule" && at < 0) return { error: "There is no such rule. Use an id from list_rules." };
	const before = at < 0 ? null : contents(rules[at]!);
	if (tool === "delete_rule") return { proposal: { tool, id: rules[at]!.id, before: before!, ...(freesOthers(rules, at, null) ? { frees: true as const } : {}) } };
	try {
		const replies = args.replies === undefined || args.replies === (before && (before.replies || before.sends)) ? { replies: before?.replies ?? false, sends: before?.sends ?? false } : { replies: args.replies as boolean, sends: args.replies as boolean };
		const flags = { ...replies, forwards: (args.forwarded_mail as boolean | undefined) ?? before?.forwards ?? true, active: (args.turned_on as boolean | undefined) ?? before?.active ?? true };
		let after: RuleInput;
		// A rule that cannot be used as it is can still be turned off or moved.
		if (before && ["name", "match", "conditions", "actions"].every((key) => args[key] === undefined)) after = { ...before, ...flags };
		else {
			const raw = {
				name: args.name ?? before?.name,
				operator: args.match === undefined ? (before?.operator ?? "AND") : args.match === "any" ? "OR" : "AND",
				conditions: args.conditions ?? before?.conditions,
				actions: args.actions === undefined ? before?.actions : withWebhooks(args.actions, before?.actions ?? []),
			};
			after = cleanRule({ ...raw, ...flags }, hosts);
			// Incomplete rows are left out of a form; here they mean that the rule would do something else.
			if (after.conditions.length !== (raw.conditions as unknown[]).length || after.actions.length !== (raw.actions as unknown[]).length) return { error: "Every condition needs values, and every action the value its type takes." };
		}
		if (!after.forwards && !after.replies && !after.sends) return { error: "The rule would act on nothing: set forwarded_mail or replies." };
		if (!before || !same(before.actions, after.actions) || (after.active && !before.active)) await checkForwardTo(db, settings, after);
		if (!before) return { proposal: { tool: "create_rule", after } };
		if (args.position !== undefined && !(Number.isInteger(args.position) && (args.position as number) >= 1 && (args.position as number) <= rules.length)) return { error: `position must be from 1 to ${rules.length}.` };
		const to = (args.position as number | undefined) ?? at + 1;
		if (same(before, after) && to === at + 1) return { error: "The rule is like that already." };
		return { proposal: { tool: "change_rule", id: rules[at]!.id, before, after, ...(to === at + 1 ? {} : { place: { from: at + 1, to } }), ...(freesOthers(rules, at, after, to) ? { frees: true as const } : {}) } };
	} catch (error) {
		if (!(error instanceof RuleError)) throw error;
		const { key, params } = ruleNotice(error);
		return { error: translator("en")(key, params) };
	}
}

/** The rows of a card. A webhook that is new shows its whole address: the owner decides on that. */
function inWords(t: Translate, rule: RuleInput, known: Action[]): [MessageKey, string][] {
	const action = (item: Action) => (item.type === "webhook" && !known.some((old) => same(old, item)) ? `${t("rules.action.webhook")} “${item.value}”` : actionText(t, item));
	return [
		["rules.name", rule.name],
		["rules.conditions", rule.conditions.map((condition) => conditionText(t, condition)).join(` ${t(`rules.join.${rule.operator}`)} `)],
		["rules.actions", rule.actions.map(action).join(" · ")],
		["rules.applyTo", [rule.forwards ? t("rules.forwards") : "", rule.replies || rule.sends ? t("rules.replies") : ""].filter(Boolean).join(" · ") || "—"],
		["dash.colStatus", rule.active ? t("rules.active") : t("rules.off")],
	];
}

export function ruleFields(t: Translate, proposal: RuleProposal): ProposalField[] {
	if (proposal.tool !== "change_rule") {
		const rule = proposal.tool === "create_rule" ? proposal.after : proposal.before;
		return inWords(t, rule, proposal.tool === "create_rule" ? [] : rule.actions).map(([label, to]) => ({ label: t(label), to }));
	}
	const { before, after, place } = proposal;
	const old = inWords(t, before, before.actions);
	const rows = inWords(t, after, before.actions).map(([label, to], index): ProposalField => ({ label: t(label), to, ...(old[index]![1] === to ? {} : { from: old[index]![1] }) }));
	// The name says which rule it is; of the rest only what changes.
	return [...rows.filter((row, index) => index === 0 || row.from !== undefined), ...(place ? [{ label: t("ai.rulePlace"), from: String(place.from), to: String(place.to) }] : [])];
}

export const ruleName = (proposal: RuleProposal): string => (proposal.tool === "create_rule" ? proposal.after.name : proposal.before.name);

const sendsOut = (rule: RuleInput) => rule.actions.some((action) => action.type === "forwardTo" || action.type === "webhook" || (action.type === "encryption" && action.value === "false"));
const forcesEncryption = (rule: RuleInput) => rule.actions.some((action) => action.type === "encryption" && action.value === "true");
const keepsLocal = (rule: RuleInput) => rule.active && rule.forwards && rule.actions.some((action) => action.type === "store" || action.type === "quarantine");
const redirectsForwards = (rule: RuleInput) => rule.active && rule.forwards && rule.actions.some((action) => action.type === "forwardTo");
const weakensForwardRule = (before: RuleInput, after: RuleInput) => !same({ ...before, name: "", replies: false, sends: false }, { ...after, name: "", replies: false, sends: false });

const blocks = (rule: RuleInput) => rule.active && rule.actions.some((action) => action.type === "block");
/** Whether no later rule runs on what this one matches. Quarantine works on forwarded mail only. */
const stops = (rule: RuleInput) => blocks(rule) || (rule.active && rule.forwards && rule.actions.some((action) => action.type === "quarantine"));
/** Whether such a rule still stops all that it stopped before. */
const stopsAsBefore = (before: RuleInput, after: RuleInput) => stops(after) && (blocks(after) || !blocks(before)) && same({ ...before, name: "", actions: [] }, { ...after, name: "", actions: [] });

/**
 * Whether a block or quarantine rule stops holding mail back from an active rule after it that sends something out:
 * because it goes (`after` is null), blocks less, or moves down to `to` (from 1), past that rule.
 */
export function freesOthers(rules: Rule[], at: number, after: RuleInput | null, to = at + 1): boolean {
	const before = contents(rules[at]!);
	if (!stops(before)) return false;
	const passed = after && stopsAsBefore(before, after) ? rules.slice(at + 1, to) : rules.slice(at + 1);
	return passed.some((rule) => !!rule.active && sendsOut(contents(rule)));
}

const setsEncryption = (rule: RuleInput | null): string | undefined => (rule?.active ? rule.actions.filter((action) => action.type === "encryption").at(-1)?.value : undefined);

/** Whether mail that goes out encrypted now may go out readable once a rule is made, changed or (`after` is null) deleted. */
export function weakensEncryption(before: RuleInput | null, after: RuleInput | null): boolean {
	const unchanged = !!before && !!after && same({ ...before, name: "" }, { ...after, name: "" });
	return !unchanged && (setsEncryption(before) === "true" || setsEncryption(after) === "false");
}

/** Whether it may once these two active rules change places: the last one that matches decides. */
export const encryptionDependsOnOrder = (a: RuleInput, b: RuleInput): boolean => {
	const [first, second] = [setsEncryption(a), setsEncryption(b)];
	return first !== undefined && second !== undefined && first !== second;
};

/** Whether another order lets mail out: past a rule that stopped it, or unencrypted. `order` holds the ids of all `rules`. */
export function orderLetsOut(rules: Rule[], order: string[]): boolean {
	const place = new Map(order.map((id, index) => [id, index]));
	return rules.some((first, at) =>
		rules.slice(at + 1).some((second) => {
			if (place.get(first.id)! < place.get(second.id)!) return false;
			const [a, b] = [contents(first), contents(second)];
			return encryptionDependsOnOrder(a, b) || (stops(a) && b.active && sendsOut(b));
		}),
	);
}

/** Whether deleting, turning off, or weakening an active store/quarantine rule lets locally kept mail start forwarding externally. */
export function releasesKept(before: RuleInput | null, after: RuleInput | null): boolean {
	if (!before || !keepsLocal(before)) return false;
	return !after || weakensForwardRule(before, after);
}

/** Whether mail, or word of it, could reach someone it does not reach now, or go there unencrypted. */
export function ruleNeedsPasskey(proposal: RuleProposal): boolean {
	if (proposal.tool === "delete_rule") {
		const { before } = proposal;
		return !!proposal.frees || (before.active && forcesEncryption(before)) || releasesKept(before, null) || redirectsForwards(before);
	}
	const { after } = proposal;
	if (proposal.tool === "create_rule") return sendsOut(after);
	const { before, place } = proposal;
	// Moving an active rule changes which later rule overrides forwardTo/encryption and whether a webhook runs before a block rule.
	const weakensEncryption = before.active && forcesEncryption(before) && (!same({ ...before, name: "" }, { ...after, name: "" }) || !!place);
	// Deleting, disabling, or weakening an active store/quarantine rule lets locally kept mail start forwarding externally.
	const released = releasesKept(before, after);
	// Turning off or removing an active forwardTo rule redirects mail to an earlier rule or the default destination.
	const dropsForwardOverride = redirectsForwards(before) && (!after.active || !after.forwards || !after.actions.some((a) => a.type === "forwardTo"));
	// Another name, and turning it off (without weakening encryption/forwardTo), let nothing more out.
	const sendsMore = sendsOut(after) && (!same({ ...before, name: "", active: after.active && before.active }, { ...after, name: "" }) || (after.active && !!place));
	return weakensEncryption || released || dropsForwardOverride || sendsMore || !!proposal.frees;
}

/** Saves an approved rule, unless it changed since it was proposed. */
export async function runRule(db: D1Database, settings: Settings, proposal: RuleProposal): Promise<{ done: Json } | { stale: true } | { problem: { key: MessageKey; params: Record<string, string> } }> {
	try {
		if (proposal.tool === "create_rule") {
			await checkForwardTo(db, settings, proposal.after);
			const { id, name } = await createRule(db, proposal.after);
			return { done: { created: { id, name } } };
		}
		const { id, before } = proposal;
		const rules = await listRules(db);
		const at = rules.findIndex((item) => item.id === id);
		const rule = rules[at];
		if (!rule || !same(contents(rule), before)) return { stale: true };
		// The passkey was not asked for then, and would be now.
		if (!proposal.frees && (proposal.tool === "delete_rule" ? freesOthers(rules, at, null) : freesOthers(rules, at, proposal.after, proposal.place?.to))) return { stale: true };
		if (proposal.tool === "delete_rule") return (await deleteRule(db, id)) ? { done: { deleted: { id, name: rule.name } } } : { stale: true };
		const { after, place } = proposal;
		const ids = rules.map((item) => item.id);
		if (place && (ids[place.from - 1] !== id || place.to > ids.length)) return { stale: true };
		if (!same(before, after)) {
			if (!same(before.actions, after.actions) || after.active) await checkForwardTo(db, settings, after);
			await updateRule(db, id, after);
		}
		if (place) {
			ids.splice(place.to - 1, 0, ...ids.splice(place.from - 1, 1));
			await reorderRules(db, ids, rules);
		}
		return { done: { changed: { id, name: after.name, turned_on: after.active, ...(place ? { position: place.to } : {}) } } };
	} catch (error) {
		if (!(error instanceof RuleError)) throw error;
		return { problem: ruleNotice(error) };
	}
}
