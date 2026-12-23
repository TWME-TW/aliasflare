/** Lookups for the assistant about the account as a whole: numbers and blocked senders. */
import { now } from "../db";
import { isMailboxFolder, type MailboxFolderStats } from "../mailbox";
import type { Settings } from "../settings";

type Json = Record<string, unknown>;
const iso = (at: number | null | undefined) => (at ? new Date(at * 1000).toISOString() : null);

const BLOCKED_LIMIT = 100;
const DAYS = 7;

/** How many there are of everything, and what happened to mail lately. */
export async function overview(db: D1Database, settings: Settings): Promise<Json> {
	const at = now();
	const [labelsRes, foldersRes, aliases, mail, storage, rules, blocked] = await db.batch<Json>([
		db.prepare(
			`SELECT l.name, (SELECT COUNT(*) FROM alias_labels al JOIN aliases a ON a.address = al.alias_address WHERE al.label_id = l.id AND a.deleted_at IS NULL) AS aliases
			 FROM labels l ORDER BY l.name COLLATE NOCASE`,
		),
		db.prepare("SELECT folder, COUNT(*) AS total, SUM(CASE WHEN flags NOT LIKE '%\"\\\\Seen\"%' THEN 1 ELSE 0 END) AS unread FROM mailbox_messages GROUP BY folder"),
		db.prepare("SELECT CASE WHEN deleted_at IS NOT NULL THEN 'deleted' ELSE forward_mode END AS state, COUNT(*) AS count FROM aliases GROUP BY 1"),
		db.prepare("SELECT status, COUNT(*) AS count FROM forwards WHERE updated_at >= ? GROUP BY status").bind(at - DAYS * 86_400),
		db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM mailbox_messages WHERE storage_kind != 'headers_only'"),
		db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(active), 0) AS active FROM rules"),
		db.prepare("SELECT COUNT(*) AS count FROM blocklist"),
	]);
	const folders: MailboxFolderStats = {
		INBOX: { total: 0, unread: 0 },
		Skipped: { total: 0, unread: 0 },
		Failed: { total: 0, unread: 0 },
		Sent: { total: 0, unread: 0 },
		Trash: { total: 0, unread: 0 },
	};
	for (const row of foldersRes!.results) {
		if (isMailboxFolder(row.folder)) {
			folders[row.folder] = { total: Number(row.total ?? 0), unread: Number(row.unread ?? 0) };
		}
	}
	const counts = (rows: Json[], key: string) => Object.fromEntries(rows.map((row) => [String(row[key]), Number(row.count)]));
	return {
		now: iso(at),
		aliases_by_mode: counts(aliases!.results, "state"),
		alias_domains: settings.aliasDomains.length,
		labels: labelsRes!.results.map((row) => ({ name: String(row.name), aliases: Number(row.aliases ?? 0) })),
		[`mail_to_aliases_last_${DAYS}_days`]: counts(mail!.results, "status"),
		mailbox: { folders, bytes_used: Number(storage!.results[0]?.bytes ?? 0), limit_megabytes: settings.mailboxQuotaMb || null },
		rules: { total: Number(rules!.results[0]?.count ?? 0), turned_on: Number(rules!.results[0]?.active ?? 0) },
		blocked_senders: Number(blocked!.results[0]?.count ?? 0),
	};
}

export async function blockedSenders(db: D1Database, args: Json): Promise<Json> {
	const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
	const page = Number.isInteger(args.page) ? Math.min(10_000, Math.max(1, args.page as number)) : 1;
	const [rows, total] = await db.batch<Json>([
		db.prepare("SELECT value, kind, hits, last_blocked_at, created_at FROM blocklist WHERE ?1 = '' OR instr(value, ?1) > 0 ORDER BY created_at DESC, value LIMIT ?2 OFFSET ?3").bind(search, BLOCKED_LIMIT, (page - 1) * BLOCKED_LIMIT),
		db.prepare("SELECT COUNT(*) AS count FROM blocklist WHERE ?1 = '' OR instr(value, ?1) > 0").bind(search),
	]);
	const count = Number(total!.results[0]?.count ?? 0);
	return {
		blocked: rows!.results.map((row) => ({ value: row.value, kind: row.kind, messages_blocked: row.hits, last_blocked: iso(row.last_blocked_at as number | null), added: iso(row.created_at as number) })),
		total: count,
		page,
		pages: Math.max(1, Math.ceil(count / BLOCKED_LIMIT)),
	};
}
