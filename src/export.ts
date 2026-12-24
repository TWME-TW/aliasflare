import type { AliasRow } from "./db";

/**
 * The aliases as CSV, in the column names aliasflare's own import reads (and addy.io's export
 * uses where they overlap), so a file exported here can be imported again here or elsewhere.
 * Deleted aliases are included with their deletion date, so they come back deleted.
 */
export const EXPORT_COLUMNS = ["email", "description", "from_name", "active", "forward_mode", "pinned", "recipients", "attached_recipients_only", "labels", "created_at", "last_used_at", "deleted_at"] as const;

/** Separates label names in the labels column. */
const LABEL_SEPARATOR = ";";
/** Label names in one cell. One that has the separator in it gets a backslash before that, and stays one label. */
export const joinLabels = (names: string[]): string => names.map((name) => name.replace(/[\\;]/g, "\\$&")).join(LABEL_SEPARATOR);
export const splitLabels = (cell: string): string[] => (cell.match(/(?:\\[\\;]|[^;])+/g) ?? []).map((name) => name.replace(/\\([\\;])/g, "$1"));

type ExportRow = Pick<AliasRow, "address" | "note" | "name" | "forward_mode" | "pinned" | "destination" | "attached_recipients_only" | "created_at" | "last_used_at" | "deleted_at"> & { recipients?: string | null };

/** A time in UTC as 2026-12-24 09:30:00, which spreadsheets read as a date. */
export const csvDate = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ") : "");

/** What a spreadsheet takes for the start of a formula. Excel reads the full-width signs so too where Chinese, Japanese or Korean is written. */
const FORMULA_START = "[=+\\-@\\t\\r\\n＝＋－＠]";
const NEEDS_GUARD = new RegExp(`^'*${FORMULA_START}`);
const GUARDED = new RegExp(`^'+${FORMULA_START}`);
/** Semicolons separate cells where the comma is the decimal sign: there a cell is split at each one, whatever quotes are around it. */
const LATER_START = new RegExp(`(;["'\\s]*)(?=${FORMULA_START})`, "g");

/**
 * One CSV cell. A cell a spreadsheet would read as a formula gets a leading apostrophe, so a note
 * cannot run anything when the file is opened.
 */
export function csvCell(value: string): string {
	// An apostrophe that is there already is doubled, so values like "'=1+1" round-trip.
	const safe = NEEDS_GUARD.test(value) ? `'${value}` : value;
	return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** What a cell said before csvCell guarded it. */
export const csvValue = (cell: string): string => (GUARDED.test(cell) ? cell.slice(1) : cell);

/**
 * A cell with text strangers wrote, such as a subject, for a file nobody reads back. It is one line
 * without control characters, and a formula after a semicolon is guarded too.
 */
export const csvText = (value: string): string => csvCell(value.replace(/[\s\p{Cc}]+/gu, " ").trim().replace(LATER_START, "$1'"));

export function aliasesCsv(aliases: ExportRow[], labels: Map<string, string[]>): string {
	const lines = [EXPORT_COLUMNS.join(",")];
	for (const alias of aliases) {
		lines.push(
			[
				alias.address,
				alias.note ?? "",
				alias.name ?? "",
				alias.forward_mode === "none" ? "false" : "true",
				alias.forward_mode,
				alias.pinned ? "true" : "false",
				alias.recipients || (alias.destination ?? ""),
				alias.attached_recipients_only ? "true" : "false",
				joinLabels(labels.get(alias.address) ?? []),
				csvDate(alias.created_at),
				csvDate(alias.last_used_at),
				csvDate(alias.deleted_at),
			]
				.map(csvCell)
				.join(","),
		);
	}
	return `${lines.join("\r\n")}\r\n`;
}

/** Every alias, deleted ones too, with recipients and label names: one batch of three queries, whatever the number of aliases. */
export async function exportAliases(db: D1Database): Promise<string> {
	const [aliasesRes, recipientsRes, labelsRes] = await db.batch([
		db.prepare("SELECT address, note, name, forward_mode, pinned, destination, attached_recipients_only, created_at, last_used_at, deleted_at FROM aliases ORDER BY created_at, address"),
		db.prepare("SELECT alias_address AS address, recipient_email AS email FROM alias_recipients ORDER BY alias_address, position ASC"),
		db.prepare("SELECT al.alias_address AS address, l.name AS name FROM alias_labels al JOIN labels l ON l.id = al.label_id ORDER BY l.name"),
	]);
	const recipientsByAlias = new Map<string, string[]>();
	for (const row of (recipientsRes?.results ?? []) as { address: string; email: string }[]) {
		const list = recipientsByAlias.get(row.address);
		if (list) list.push(row.email);
		else recipientsByAlias.set(row.address, [row.email]);
	}
	const byAlias = new Map<string, string[]>();
	for (const row of (labelsRes?.results ?? []) as { address: string; name: string }[]) {
		const list = byAlias.get(row.address);
		if (list) list.push(row.name);
		else byAlias.set(row.address, [row.name]);
	}
	const aliases = ((aliasesRes?.results ?? []) as ExportRow[]).map((row) => ({
		...row,
		recipients: recipientsByAlias.get(row.address)?.join(",") ?? null,
	}));
	return aliasesCsv(aliases, byAlias);
}
