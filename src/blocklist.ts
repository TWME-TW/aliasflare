/** Senders whose mail is not passed on: what can be on the list, and adding to it. */
import { newId } from "./db";
import { DOMAIN_PATTERN, extractEmail } from "./format";

export type BlockEntry = { kind: "address" | "domain"; value: string };

/** Senders to block from what was typed: addresses and domains, separated by commas, spaces, semicolons or lines. */
export function parseBlockEntries(input: string): { entries: BlockEntry[]; bad: string[] } {
	const entries = new Map<string, "address" | "domain">();
	const bad: string[] = [];
	for (const piece of input.slice(0, 50_000).split(/[\s,;，、；،]+/).filter(Boolean).slice(0, 500)) {
		const raw = piece.trim().toLowerCase().replace(/^@/, "").replace(/^<(.*)>$/, "$1");
		const email = raw.includes("@") ? extractEmail(raw) : null;
		const domain = !raw.includes("@") && DOMAIN_PATTERN.test(raw) ? raw : null;
		if (email === raw || domain) entries.set(raw, domain ? "domain" : "address");
		else bad.push(piece.slice(0, 100));
	}
	return { entries: [...entries].map(([value, kind]) => ({ kind, value })), bad };
}

/** Adds an entry unless it is there already. */
export const blockStatement = (db: D1Database, entry: BlockEntry, at: number): D1PreparedStatement =>
	db.prepare("INSERT INTO blocklist (id, kind, value, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (value) DO NOTHING").bind(newId("bl"), entry.kind, entry.value, at);
