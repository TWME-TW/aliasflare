/** Labels: names with a colour that group aliases (addy.io's labels). An alias can have several. */
import { newId, now } from "./db";

export type LabelRow = { id: string; name: string; colour: string; created_at: number; updated_at: number };
export type LabelWithCount = LabelRow & { aliases: number };

export const MAX_LABEL_NAME = 40;
export const MAX_LABELS = 100;
/**
 * Colours offered in the dashboard (indigo, sky, teal, emerald, lime, amber, orange, rose, pink,
 * violet, slate); the apps may send any #rrggbb.
 */
export const LABEL_COLOURS = ["#6366f1", "#0ea5e9", "#14b8a6", "#10b981", "#84cc16", "#f59e0b", "#f97316", "#f43f5e", "#ec4899", "#8b5cf6", "#64748b"] as const;

/** The palette colour closest to any #rrggbb, so a label from elsewhere still gets a colour shown here. */
export function nearestColour(value: unknown): string {
	const hex = typeof value === "string" ? /^#?([0-9a-f]{6})$/i.exec(value.trim())?.[1] : undefined;
	if (!hex) return LABEL_COLOURS[0];
	const rgb = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
	const [r, g, b] = rgb(hex);
	let best: string = LABEL_COLOURS[0];
	let bestDistance = Infinity;
	for (const colour of LABEL_COLOURS) {
		const [cr, cg, cb] = rgb(colour.slice(1));
		const distance = (r! - cr!) ** 2 + (g! - cg!) ** 2 + (b! - cb!) ** 2;
		if (distance < bestDistance) (best = colour), (bestDistance = distance);
	}
	return best;
}

export class LabelError extends Error {
	constructor(readonly reason: "name" | "colour" | "taken" | "limit" | "missing") {
		super(reason);
	}
}

export function cleanLabelName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_NAME);
	return name || null;
}

export function cleanColour(value: unknown): string | null {
	if (value === undefined || value === null || value === "") return LABEL_COLOURS[0];
	return typeof value === "string" && /^#?[0-9a-f]{6}$/i.test(value.trim()) ? `#${value.trim().replace(/^#/, "").toLowerCase()}` : null;
}

export async function listLabels(db: D1Database): Promise<LabelWithCount[]> {
	const { results } = await db
		.prepare(
			`SELECT l.*, (SELECT COUNT(*) FROM alias_labels al JOIN aliases a ON a.address = al.alias_address WHERE al.label_id = l.id AND a.deleted_at IS NULL) AS aliases
			 FROM labels l ORDER BY l.name COLLATE NOCASE`,
		)
		.all<LabelWithCount>();
	return results.map((row) => ({ ...row, aliases: Number(row.aliases) }));
}

export async function getLabel(db: D1Database, id: string): Promise<LabelRow | null> {
	return db.prepare("SELECT * FROM labels WHERE id = ?").bind(id).first<LabelRow>();
}

export async function getLabelWithCount(db: D1Database, id: string): Promise<LabelWithCount | null> {
	const row = await db
		.prepare(
			`SELECT l.*, (SELECT COUNT(*) FROM alias_labels al JOIN aliases a ON a.address = al.alias_address WHERE al.label_id = l.id AND a.deleted_at IS NULL) AS aliases
			 FROM labels l WHERE l.id = ?`,
		)
		.bind(id)
		.first<LabelWithCount>();
	return row ? { ...row, aliases: Number(row.aliases) } : null;
}

export async function createLabel(db: D1Database, input: { name: unknown; colour?: unknown }): Promise<LabelRow> {
	const name = cleanLabelName(input.name);
	if (!name) throw new LabelError("name");
	const colour = cleanColour(input.colour);
	if (!colour) throw new LabelError("colour");
	const row: LabelRow = { id: newId("lb"), name, colour, created_at: now(), updated_at: now() };
	// Enforce MAX_LABELS atomically inside the INSERT so concurrent requests cannot exceed the cap.
	const result = await db
		.prepare(
			"INSERT INTO labels (id, name, colour, created_at, updated_at) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM labels) < ? ON CONFLICT (name) DO NOTHING",
		)
		.bind(row.id, row.name, row.colour, row.created_at, row.updated_at, MAX_LABELS)
		.run();
	if (!result.meta.changes) {
		const exists = await db.prepare("SELECT 1 FROM labels WHERE name = ?").bind(row.name).first();
		throw new LabelError(exists ? "taken" : "limit");
	}
	return row;
}

export async function updateLabel(db: D1Database, id: string, input: { name?: unknown; colour?: unknown }): Promise<LabelRow> {
	const label = await getLabel(db, id);
	if (!label) throw new LabelError("missing");
	const name = input.name === undefined ? label.name : cleanLabelName(input.name);
	if (!name) throw new LabelError("name");
	const colour = input.colour === undefined ? label.colour : cleanColour(input.colour);
	if (!colour) throw new LabelError("colour");
	const clash = await db.prepare("SELECT id FROM labels WHERE name = ? AND id != ?").bind(name, id).first();
	if (clash) throw new LabelError("taken");
	const updatedAt = now();
	try {
		await db.prepare("UPDATE labels SET name = ?, colour = ?, updated_at = ? WHERE id = ?").bind(name, colour, updatedAt, id).run();
	} catch (error) {
		if (error instanceof Error && /unique/i.test(error.message)) throw new LabelError("taken");
		throw error;
	}
	return { ...label, name, colour, updated_at: updatedAt };
}

export async function deleteLabel(db: D1Database, id: string): Promise<boolean> {
	const result = await db.prepare("DELETE FROM labels WHERE id = ?").bind(id).run();
	return (result.meta.changes ?? 0) > 0;
}

/** Only the ids of labels that exist, without repeats. */
async function knownLabelIds(db: D1Database, ids: unknown[]): Promise<string[]> {
	const wanted = [...new Set(ids.filter((id): id is string => typeof id === "string"))].slice(0, MAX_LABELS);
	if (!wanted.length) return [];
	const known = new Set<string>();
	for (let i = 0; i < wanted.length; i += 90) {
		const chunk = wanted.slice(i, i + 90);
		const { results } = await db.prepare(`SELECT id FROM labels WHERE id IN (${chunk.map(() => "?").join(", ")})`).bind(...chunk).all<{ id: string }>();
		for (const row of results) known.add(row.id);
	}
	return wanted.filter((id) => known.has(id));
}

/** Gives each alias exactly these labels (unknown ids are left out), keeping each alias atomic in one batch. */
export async function setAliasLabels(db: D1Database, addresses: string[], labelIds: unknown[]): Promise<void> {
	if (!addresses.length) return;
	const ids = await knownLabelIds(db, labelIds);
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += 90) chunks.push(ids.slice(i, i + 90));
	let batch: D1PreparedStatement[] = [];
	const flush = async () => {
		if (!batch.length) return;
		await db.batch(batch);
		batch = [];
	};
	for (const address of addresses) {
		const perAlias: D1PreparedStatement[] = [
			db.prepare("DELETE FROM alias_labels WHERE alias_address = ?").bind(address),
			...chunks.map((chunk) =>
				db
					.prepare(`INSERT OR IGNORE INTO alias_labels (alias_address, label_id) SELECT ?, id FROM labels WHERE id IN (${chunk.map(() => "?").join(", ")})`)
					.bind(address, ...chunk),
			),
		];
		if (batch.length + perAlias.length > 100) await flush();
		batch.push(...perAlias);
	}
	await flush();
}

/** Adds (or removes) one label on each alias, leaving their other labels. */
export async function toggleAliasLabel(db: D1Database, addresses: string[], labelId: string, add: boolean): Promise<number> {
	return toggleAliasLabels(db, addresses, [labelId], add);
}

/**
 * Adds (or removes) several labels on several aliases in minimal D1 batches (chunking 45 aliases ×
 * 45 labels = <=90 bound parameters per statement), returning the number of distinct aliases changed.
 */
export async function toggleAliasLabels(db: D1Database, addresses: string[], labelIds: string[], add: boolean): Promise<number> {
	const uniqueAddresses = [...new Set(addresses)];
	const uniqueLabels = [...new Set(labelIds)];
	if (!uniqueAddresses.length || !uniqueLabels.length) return 0;
	const statements: D1PreparedStatement[] = [];
	for (let a = 0; a < uniqueAddresses.length; a += 45) {
		const aChunk = uniqueAddresses.slice(a, a + 45);
		const aPlaceholders = aChunk.map(() => "?").join(", ");
		for (let l = 0; l < uniqueLabels.length; l += 45) {
			const lChunk = uniqueLabels.slice(l, l + 45);
			const lPlaceholders = lChunk.map(() => "?").join(", ");
			statements.push(
				add
					? db
							.prepare(
								`INSERT OR IGNORE INTO alias_labels (alias_address, label_id)
								 SELECT a.address, l.id FROM aliases a JOIN labels l ON l.id IN (${lPlaceholders})
								 WHERE a.deleted_at IS NULL AND a.address IN (${aPlaceholders})
								 RETURNING alias_address`,
							)
							.bind(...lChunk, ...aChunk)
					: db
							.prepare(
								`DELETE FROM alias_labels WHERE alias_address IN (${aPlaceholders}) AND label_id IN (${lPlaceholders})
								 RETURNING alias_address`,
							)
							.bind(...aChunk, ...lChunk),
			);
		}
	}
	const touched = new Set<string>();
	for (let i = 0; i < statements.length; i += 100) {
		const results = await db.batch(statements.slice(i, i + 100));
		for (const result of results) {
			for (const row of (result.results ?? []) as { alias_address?: string }[]) {
				if (row.alias_address) touched.add(row.alias_address);
			}
		}
	}
	return touched.size;
}

/** The labels of each alias, by address. */
export async function labelsOf(db: D1Database, addresses: string[]): Promise<Map<string, LabelRow[]>> {
	const out = new Map<string, LabelRow[]>();
	const unique = [...new Set(addresses)];
	if (!unique.length) return out;
	const queries: D1PreparedStatement[] = [];
	for (let i = 0; i < unique.length; i += 90) {
		const chunk = unique.slice(i, i + 90);
		queries.push(
			db
				.prepare(
					`SELECT al.alias_address, l.* FROM alias_labels al JOIN labels l ON l.id = al.label_id
					 WHERE al.alias_address IN (${chunk.map(() => "?").join(", ")}) ORDER BY l.name COLLATE NOCASE`,
				)
				.bind(...chunk),
		);
	}
	const batches = await db.batch<LabelRow & { alias_address: string }>(queries);
	for (const batch of batches) {
		for (const { alias_address, ...label } of batch.results ?? []) {
			const list = out.get(alias_address);
			if (list) list.push(label);
			else out.set(alias_address, [label]);
		}
	}
	return out;
}
