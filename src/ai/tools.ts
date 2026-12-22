/**
 * What the assistant can do. Lookups run right away. A change never does: it becomes a proposal,
 * and only the owner's approval of that stored proposal runs it (see agent.ts).
 */
import { activityPageStmt } from "../activity";
import { cleanPrefix, ClientError, getAliasView } from "../compat/aliases";
import { isForwardMode, type ForwardMode } from "../db";
import { MAX_NOTE_LENGTH, normalizeEmail } from "../format";
import { translator, type MessageKey, type Translate } from "../i18n";
import { ALIAS_TOOLS, callAliasTool } from "../mcp";
import { saveSettingKeys, type Settings } from "../settings";
import type { ToolSpec } from "./provider";
import { applyChanges, describeSettings, isSettingKey, SETTING_SPECS, settingChanges, showSetting, type SettingChange } from "./settings-spec";

type Json = Record<string, unknown>;

const LOOKUPS = new Set(["list_domains", "list_aliases", "list_activity", "get_settings"]);
const CHANGES = ["create_alias", "set_alias_mode", "set_alias_note", "change_settings"] as const;
export type ChangeTool = (typeof CHANGES)[number];
export const isChangeTool = (name: string): name is ChangeTool => (CHANGES as readonly string[]).includes(name);

const ACTIVITY_LIMIT = 50;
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

/** Exactly what an approval runs, with the values the owner saw. */
export type Proposal =
	| { tool: "create_alias"; localPart: string | null; domain: string; note: string }
	| { tool: "set_alias_mode"; address: string; before: ForwardMode; after: ForwardMode }
	| { tool: "set_alias_note"; address: string; before: string; after: string }
	| { tool: "change_settings"; changes: SettingChange[] };

/** Checks a change the model asks for and turns it into a proposal, or says what is wrong with it. */
export async function propose(db: D1Database, settings: Settings, tool: ChangeTool, args: Json): Promise<{ proposal: Proposal } | { error: string }> {
	if (tool === "change_settings") {
		const values = args.changes;
		if (!values || typeof values !== "object" || Array.isArray(values)) return { error: "changes must be an object of setting keys and values." };
		const outcome = settingChanges(settings, values as Json);
		return "error" in outcome ? outcome : { proposal: { tool, changes: outcome.changes } };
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
	return rawFields(t, proposal).map((field) => ({ ...field, to: visible(field.to), ...(field.from === undefined ? {} : { from: visible(field.from) }) }));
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
		case "change_settings":
			return proposal.changes.map(({ key, before, after }) => ({ key, label: t(SETTING_SPECS[key].label), from: showSetting(t, key, before), to: showSetting(t, key, after), ...(SETTING_SPECS[key].sensitive ? { sensitive: true } : {}) }));
	}
}

/** Whether approving needs a fresh passkey confirmation, not just the session. */
export const needsPasskey = (proposal: Proposal) => proposal.tool === "change_settings" && proposal.changes.some((change) => SETTING_SPECS[change.key].sensitive);

/** Keeps only the settings the owner ticked. Other proposals are approved as a whole. */
export function selectChanges(proposal: Proposal, keys: unknown): Proposal | null {
	if (proposal.tool !== "change_settings" || keys === undefined) return proposal;
	if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string" && isSettingKey(key))) return null;
	const changes = proposal.changes.filter((change) => keys.includes(change.key));
	return changes.length ? { ...proposal, changes } : null;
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

/** One line for the activity log. */
export function describeProposal(proposal: Proposal): { alias: string | null; detail: string } {
	const t = translator("en");
	const fields = proposalFields(t, proposal).map((field) => `${field.label}: ${field.from === undefined ? "" : `${field.from} → `}${field.to}`);
	return { alias: "address" in proposal ? proposal.address : null, detail: `${t(`ai.act.${proposal.tool}`)}. ${fields.join("; ")}` };
}
