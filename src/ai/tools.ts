/**
 * What the assistant can do. Lookups run right away. A change never does: it becomes a proposal,
 * and only the owner's approval of that stored proposal runs it (see agent.ts).
 */
import { activityPageStmt } from "../activity";
import { cleanPrefix, ClientError, getAliasView } from "../compat/aliases";
import { deleteAliasStatement, isForwardMode, now, type ForwardMode } from "../db";
import { MAX_NOTE_LENGTH, normalizeEmail } from "../format";
import { translator, type MessageKey, type Translate } from "../i18n";
import { ALIAS_TOOLS, callAliasTool } from "../mcp";
import { saveSettingKeys, type Settings } from "../settings";
import type { ToolSpec } from "./provider";
import { applyChanges, describeSettings, SETTING_SPECS, settingChanges, showSetting, type SettingChange } from "./settings-spec";

type Json = Record<string, unknown>;

/** The lookups, and what the owner sees they look at. */
const LOOKUPS = new Map<string, MessageKey>([["list_domains", "set.aliasDomains"], ["list_aliases", "nav.aliases"], ["list_activity", "nav.activity"], ["get_settings", "nav.settings"]]);
const CHANGES = ["create_alias", "set_alias_mode", "set_alias_note", "delete_aliases", "change_settings"] as const;
export type ChangeTool = (typeof CHANGES)[number];
export const isChangeTool = (name: string): name is ChangeTool => (CHANGES as readonly string[]).includes(name);

/** Asks the owner something. Like a change it waits for them, but it changes nothing. */
export const ASK_TOOL = "ask_owner";
const OPTIONS = { min: 2, max: 8 } as const;

const ACTIVITY_LIMIT = 50;
const MAX_DELETE = 50;
const MAX_SEARCH_BYTES = 48;
/** What one lookup may add to the conversation. */
const MAX_RESULT_LENGTH = 24_000;

export const AI_TOOLS: ToolSpec[] = [
	...ALIAS_TOOLS.map((tool) => ({
		name: tool.name,
		description: `${tool.description}${isChangeTool(tool.name) ? " The owner is asked to approve it first." : ""}`,
		parameters: tool.inputSchema as Json,
	})),
	{
		name: "delete_aliases",
		description: `Proposes deleting aliases, at most ${MAX_DELETE} per call. They stop forwarding; the owner can restore them on the dashboard. The owner sees the list, can take aliases off it and has to approve it. To only stop mail, set_alias_mode "none" is enough.`,
		parameters: {
			type: "object",
			properties: { addresses: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_DELETE, description: "Full addresses of the aliases, all in one call." } },
			required: ["addresses"],
			additionalProperties: false,
		},
	},
	{
		name: "list_activity",
		description: `Recent activity, newest first: mail forwarded, skipped or failed, replies and security events. At most ${ACTIVITY_LIMIT} per call. Details include mail subjects, which strangers wrote.`,
		parameters: {
			type: "object",
			properties: {
				search: { type: "string", description: "Text to look for in the alias, subject, status or error." },
				limit: { type: "integer", minimum: 1, maximum: ACTIVITY_LIMIT, description: "How many (default 20)." },
			},
			additionalProperties: false,
		},
	},
	{
		name: "get_settings",
		description: "The aliasflare settings that can be changed here: key, meaning, current value and allowed values.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: ASK_TOOL,
		description: "Asks the owner a question with options to click. Use it when a request is unclear, when there are a few sensible ways to go on, or to offer next steps. They can also answer in their own words, so add no option such as \"Other\". Their answer is the result.",
		parameters: {
			type: "object",
			properties: {
				question: { type: "string", description: "One short question." },
				options: {
					type: "array",
					minItems: OPTIONS.min,
					maxItems: OPTIONS.max,
					items: {
						type: "object",
						properties: { label: { type: "string", description: "A few words." }, description: { type: "string", description: "What it means, if the label does not say it." } },
						required: ["label"],
						additionalProperties: false,
					},
				},
				multiple: { type: "boolean", description: "Whether several options can be chosen (default false)." },
			},
			required: ["question", "options"],
			additionalProperties: false,
		},
	},
	{
		name: "change_settings",
		description:
			"Proposes new values for one or more settings. The owner sees each as current value → new value and picks which to approve. Call get_settings first, use its keys, and put related changes in one call. A list replaces the whole list.",
		parameters: {
			type: "object",
			properties: { changes: { type: "object", description: 'Setting key → new value, for example {"mailboxRetentionDays": 60}.', additionalProperties: true } },
			required: ["changes"],
			additionalProperties: false,
		},
	},
];

const failure = (error: unknown): { error: string } => {
	if (error instanceof ClientError) return { error: error.message };
	throw error;
};

/** What a lookup looks at, in the owner's words; null for anything else the model calls. */
export function lookupLabel(t: Translate, name: string, args: Json): string | null {
	const key = LOOKUPS.get(name);
	if (!key) return null;
	const search = typeof args.search === "string" ? visible(args.search.trim()).slice(0, 60) : "";
	return search ? `${t(key)} “${search}”` : t(key);
}

/** Runs a lookup. Its text goes to the model only. */
export async function runLookup(db: D1Database, settings: Settings, name: string, args: Json): Promise<{ content: string; error?: boolean }> {
	let data: unknown;
	// D1 refuses longer LIKE patterns; % on both ends, lowercasing (e.g. İ -> i̇) and escapes count too.
	if (typeof args.search === "string" && new TextEncoder().encode(args.search.trim().toLowerCase().replace(/[!%_\\]/g, "!$&")).length > MAX_SEARCH_BYTES) return { content: `search may have at most ${MAX_SEARCH_BYTES} bytes.`, error: true };
	if (!LOOKUPS.has(name)) return { content: `Unknown tool: ${name.slice(0, 60)}`, error: true };
	if (name === "get_settings") data = { settings: describeSettings(translator("en"), settings) };
	else if (name === "list_activity") {
		const limit = Number.isInteger(args.limit) ? Math.min(ACTIVITY_LIMIT, Math.max(1, args.limit as number)) : 20;
		const search = typeof args.search === "string" ? args.search.trim() : "";
		const { results } = await activityPageStmt(db, limit, 0, search).all<{ kind: string; status: string; alias: string | null; detail: string | null; at: number }>();
		data = { activity: results.map((item) => ({ ...item, detail: item.detail?.slice(0, 300) ?? null, at: new Date(item.at * 1000).toISOString() })) };
	} else {
		const outcome = await callAliasTool(db, settings, name, args).catch(failure);
		if ("error" in outcome) return { content: outcome.error, error: true };
		data = outcome.data;
	}
	const content = JSON.stringify(data);
	return content.length <= MAX_RESULT_LENGTH ? { content } : { content: "Too much to show at once. Narrow the search or ask for fewer.", error: true };
}

export type Question = { question: string; options: { label: string; description?: string }[]; multiple: boolean; /** What the owner chose. */ chosen?: number[] };

/** Checks a question the model wants to ask. */
export function readQuestion(args: Json): { question: Question } | { error: string } {
	const text = (value: unknown, max: number) => (typeof value === "string" ? visible(value.trim()).slice(0, max) : "");
	const question = text(args.question, 1000);
	if (!question) return { error: "question must be a text." };
	const options = (Array.isArray(args.options) ? args.options : []).map((option: unknown) => {
		// Some models send plain texts.
		const { label, description } = typeof option === "string" ? { label: option, description: "" } : ((option ?? {}) as Json);
		return { label: text(label, 200), ...(text(description, 400) ? { description: text(description, 400) } : {}) };
	});
	const labels = new Set(options.map((option) => option.label));
	if (labels.size !== options.length || labels.has("") || options.length < OPTIONS.min || options.length > OPTIONS.max) return { error: `options must be ${OPTIONS.min} to ${OPTIONS.max} objects with different labels.` };
	return { question: { question, options, multiple: args.multiple === true } };
}

/** The owner's answer to a question: the numbers of the options they chose. Null when it does not fit the question. */
export function answerQuestion(question: Question, choice: unknown): { question: Question; content: string } | null {
	if (!Array.isArray(choice) || !choice.length || (choice.length > 1 && !question.multiple)) return null;
	const chosen = [...new Set(choice as unknown[])].sort() as number[];
	if (!chosen.every((index) => Number.isInteger(index) && index >= 0 && index < question.options.length)) return null;
	return { question: { ...question, chosen }, content: JSON.stringify({ chosen: chosen.map((index) => question.options[index]!.label) }) };
}

/** Exactly what an approval runs, with the values the owner saw. */
export type Proposal =
	| { tool: "create_alias"; localPart: string | null; domain: string; note: string }
	| { tool: "set_alias_mode"; address: string; before: ForwardMode; after: ForwardMode }
	| { tool: "set_alias_note"; address: string; before: string; after: string }
	| { tool: "delete_aliases"; aliases: { address: string; note: string }[] }
	| { tool: "change_settings"; changes: SettingChange[] };

/** Checks a change the model asks for and turns it into a proposal, or says what is wrong with it. */
export async function propose(db: D1Database, settings: Settings, tool: ChangeTool, args: Json): Promise<{ proposal: Proposal } | { error: string }> {
	if (tool === "change_settings") {
		const values = args.changes;
		if (!values || typeof values !== "object" || Array.isArray(values)) return { error: "changes must be an object of setting keys and values." };
		const outcome = settingChanges(settings, values as Json);
		return "error" in outcome ? outcome : { proposal: { tool, changes: outcome.changes } };
	}
	if (tool === "delete_aliases") {
		const given = args.addresses;
		if (!Array.isArray(given) || !given.length || given.length > MAX_DELETE || !given.every((address) => typeof address === "string" && address.length <= 320)) return { error: `addresses must be a list of 1 to ${MAX_DELETE} addresses.` };
		const addresses = [...new Set((given as string[]).map(normalizeEmail))];
		const { results } = await db.prepare("SELECT address, COALESCE(note, '') AS note FROM aliases WHERE deleted_at IS NULL AND address IN (SELECT value FROM json_each(?))").bind(JSON.stringify(addresses)).all<{ address: string; note: string }>();
		const found = new Map(results.map((alias) => [alias.address, alias]));
		const missing = addresses.filter((address) => !found.has(address));
		if (missing.length) return { error: `There is no such alias: ${missing.join(", ").slice(0, 1000)}` };
		return { proposal: { tool, aliases: addresses.map((address) => found.get(address)!) } };
	}
	if (args.note !== undefined && typeof args.note !== "string") return { error: "note must be a string." };
	const note = ((args.note as string | undefined) ?? "").trim().slice(0, MAX_NOTE_LENGTH);
	if (tool === "create_alias") {
		const domain = (typeof args.domain === "string" ? args.domain.trim().toLowerCase() : "") || settings.aliasDomains[0] || "";
		if (!settings.aliasDomains.includes(domain)) return { error: `domain must be one of: ${settings.aliasDomains.join(", ") || "(none is set up yet)"}.` };
		// Cleaned now, so the address the owner approves is the address that is made.
		const localPart = typeof args.local_part === "string" && args.local_part.trim() ? cleanPrefix(args.local_part) : null;
		if (localPart === "") return { error: "local_part needs letters or digits." };
		if (localPart && (await db.prepare("SELECT 1 FROM aliases WHERE address = ?").bind(normalizeEmail(`${localPart}@${domain}`)).first())) return { error: "This alias already exists." };
		return { proposal: { tool, localPart, domain, note } };
	}
	const address = typeof args.address === "string" && args.address.length <= 320 ? normalizeEmail(args.address) : "";
	const alias = address ? await getAliasView(db, { address }) : null;
	if (!alias || alias.deleted_at) return { error: "There is no such alias." };
	if (tool === "set_alias_note") {
		if (typeof args.note !== "string") return { error: "note must be a string." };
		return (alias.note ?? "") === note ? { error: "The note already says that." } : { proposal: { tool, address: alias.address, before: alias.note ?? "", after: note } };
	}
	if (!isForwardMode(args.mode)) return { error: "mode must be one of: all, no_promotions, none." };
	return alias.forward_mode === args.mode ? { error: "The alias is already in that mode." } : { proposal: { tool, address: alias.address, before: alias.forward_mode, after: args.mode } };
}

export type ProposalField = { label: string; from?: string; to: string; key?: string; sensitive?: true };

/**
 * Shows characters that are invisible or turn text around (bidirectional controls) as their code, so
 * a value cannot look like another one. Line breaks show as such; the two joiners belong to scripts.
 */
const visible = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, (char) => (/[\n\t\u200c\u200d]/.test(char) ? char : `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`));

/** What the owner sees on the approval card. Made from the stored proposal, never from the model's words. */
export function proposalFields(t: Translate, proposal: Proposal): ProposalField[] {
	return rawFields(t, proposal).map((field) => ({ ...field, label: visible(field.label), to: visible(field.to), ...(field.from === undefined ? {} : { from: visible(field.from) }) }));
}

function rawFields(t: Translate, proposal: Proposal): ProposalField[] {
	switch (proposal.tool) {
		case "create_alias":
			return [{ label: t("dash.colAlias"), to: `${proposal.localPart ?? "*"}@${proposal.domain}` }, ...(proposal.note ? [{ label: t("dash.colNote"), to: proposal.note }] : [])];
		case "set_alias_mode":
			return [
				{ label: t("dash.colAlias"), to: proposal.address },
				{ label: t("dash.colMode"), from: t(`mode.${proposal.before}` as MessageKey), to: t(`mode.${proposal.after}` as MessageKey) },
			];
		case "set_alias_note":
			return [{ label: t("dash.colAlias"), to: proposal.address }, { label: t("dash.colNote"), from: proposal.before || "—", to: proposal.after || "—" }];
		case "delete_aliases":
			return proposal.aliases.map(({ address, note }) => ({ key: address, label: note ? `${t("dash.colAlias")} · ${note.slice(0, 100)}` : t("dash.colAlias"), to: address }));
		case "change_settings":
			return proposal.changes.map(({ key, before, after }) => ({ key, label: t(SETTING_SPECS[key].label), from: showSetting(t, key, before), to: showSetting(t, key, after), ...(SETTING_SPECS[key].sensitive ? { sensitive: true } : {}) }));
	}
}

/** Whether approving needs a fresh passkey confirmation, not just the session. */
export const needsPasskey = (proposal: Proposal) => proposal.tool === "change_settings" && proposal.changes.some((change) => SETTING_SPECS[change.key].sensitive);

/** What approving means beyond the values on the card, if they do not say it. */
export const proposalNote = (t: Translate, proposal: Proposal): string | undefined => (proposal.tool === "delete_aliases" ? t("bulk.confirmDelete") : undefined);

/** The parts of a proposal that the owner can leave out: settings, or aliases to delete. */
export const proposalKeys = (proposal: Proposal): string[] =>
	proposal.tool === "change_settings" ? proposal.changes.map((change) => change.key) : proposal.tool === "delete_aliases" ? proposal.aliases.map((alias) => alias.address) : [];

/** Keeps only the parts the owner ticked. Other proposals are approved as a whole. */
export function selectChanges(proposal: Proposal, keys: unknown): Proposal | null {
	const all = proposalKeys(proposal);
	if (!all.length || keys === undefined) return proposal;
	// Anything not on the card means the answer belongs to something else.
	if (!Array.isArray(keys) || !keys.length || !keys.every((key) => all.includes(key as string))) return null;
	if (proposal.tool === "delete_aliases") return { ...proposal, aliases: proposal.aliases.filter((alias) => keys.includes(alias.address)) };
	return proposal.tool === "change_settings" ? { ...proposal, changes: proposal.changes.filter((change) => keys.includes(change.key)) } : proposal;
}

/** Runs an approved proposal. `message` is for the owner, `content` for the model. */
export async function runProposal(db: D1Database, settings: Settings, proposal: Proposal): Promise<{ ok: true; content: string } | { ok: false; content: string; message?: { key: MessageKey; params?: Record<string, string> } }> {
	const stale = { ok: false, content: "Not done: the value changed since this was proposed. Look it up again.", message: { key: "ai.err.stale" } } as const;
	if (proposal.tool === "change_settings") {
		const outcome = applyChanges(settings, proposal.changes);
		if ("stale" in outcome) return stale;
		if ("problem" in outcome) return { ok: false, content: `Not done: ${translator("en")(outcome.problem.key, outcome.problem.params)}`, message: outcome.problem };
		await saveSettingKeys(db, outcome.values);
		return { ok: true, content: JSON.stringify({ changed: outcome.values }) };
	}
	if (proposal.tool === "delete_aliases") {
		const at = now();
		const results = await db.batch(proposal.aliases.map(({ address }) => deleteAliasStatement(db, address, at)));
		const deleted = proposal.aliases.filter((_, index) => results[index]!.meta.changes > 0).map((alias) => alias.address);
		return deleted.length ? { ok: true, content: JSON.stringify({ deleted, restorable: true }) } : stale;
	}
	let args: Json;
	if (proposal.tool === "create_alias") {
		args = { domain: proposal.domain, note: proposal.note, ...(proposal.localPart ? { local_part: proposal.localPart } : {}) };
	} else {
		const alias = await getAliasView(db, { address: proposal.address });
		if (!alias || alias.deleted_at || (proposal.tool === "set_alias_mode" ? alias.forward_mode : (alias.note ?? "")) !== proposal.before) return stale;
		args = { address: proposal.address, ...(proposal.tool === "set_alias_mode" ? { mode: proposal.after } : { note: proposal.after }) };
	}
	const outcome = await callAliasTool(db, settings, proposal.tool, args).catch(failure);
	return "error" in outcome ? { ok: false, content: `Not done: ${outcome.error}` } : { ok: true, content: JSON.stringify(outcome.data) };
}

/** Lines for the activity log: one per alias that is deleted, otherwise one. */
export function describeProposal(proposal: Proposal): { alias: string | null; detail: string }[] {
	const t = translator("en");
	if (proposal.tool === "delete_aliases") return proposal.aliases.map(({ address }) => ({ alias: address, detail: t("ai.act.delete_aliases") }));
	const fields = proposalFields(t, proposal).map((field) => `${field.label}: ${field.from === undefined ? "" : `${field.from} → `}${field.to}`);
	return [{ alias: "address" in proposal ? proposal.address : null, detail: `${t(`ai.act.${proposal.tool}`)}. ${fields.join("; ")}` }];
}
