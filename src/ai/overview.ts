/** Lookups for the assistant about the account as a whole: numbers, activity, contacts and blocked senders. */
import { ACTIVITY_KINDS, ACTIVITY_STATUSES, activityPageStmt, activityTotalStmt, type ActivityFilter, type ActivityItem } from "../activity";
import { listContacts } from "../contacts";
import { now } from "../db";
import { normalizeEmail } from "../format";
import { isMailboxFolder, type MailboxFolderStats } from "../mailbox";
import type { Settings } from "../settings";
import { calendarOf, daysBetween, DEFAULT_STATS_DAYS, isoDate, keptDays, knownTimeZone, lastDays, mailStats, readDate, type MailCounts } from "../stats";
import { plainLine } from "./mail";

type Json = Record<string, unknown>;
type Found = { data: Json } | { error: string };
const iso = (at: number | null | undefined) => (at ? new Date(at * 1000).toISOString() : null);

const BLOCKED_LIMIT = 100;
export const ACTIVITY_LIMIT = 50;
export const CONTACTS_LIMIT = 50;
/** The longest period there are numbers for, in days. */
export const MAX_STATS_DAYS = 366;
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

const pageOf = (args: Json) => (Number.isInteger(args.page) ? Math.min(10_000, Math.max(1, args.page as number)) : 1);

/** The days the model asks about; null where it leaves that side open. */
function daysAsked(args: Json): { from: number | null; to: number | null } | { error: string } {
	const [from, to] = [args.from, args.to].map((day) => (day === undefined ? null : readDate(day)));
	if ((args.from !== undefined && from === null) || (args.to !== undefined && to === null)) return { error: "from and to must be days written like 2026-12-24." };
	return from != null && to != null && from > to ? { error: "from must not be after to." } : { from: from ?? null, to: to ?? null };
}

/** What happened to mail in a period, by day or week, in the days of the owner's time zone. */
export async function statistics(db: D1Database, args: Json, zone: unknown): Promise<Found> {
	const asked = daysAsked(args);
	if ("error" in asked) return asked;
	const count = args.days ?? DEFAULT_STATS_DAYS;
	if (!Number.isInteger(count) || (count as number) < 1 || (count as number) > MAX_STATS_DAYS) return { error: `days must be a whole number from 1 to ${MAX_STATS_DAYS}.` };
	let alias: string | undefined;
	if (args.alias !== undefined) {
		alias = typeof args.alias === "string" && args.alias.length <= 320 ? normalizeEmail(args.alias) : "";
		if (!alias || !(await db.prepare("SELECT 1 FROM aliases WHERE address = ?").bind(alias).first())) return { error: "There is no such alias." };
	}
	const timeZone = knownTimeZone(zone);
	const kept = keptDays(timeZone);
	// The nearest day there is would answer a question about another year with numbers nobody asked for.
	if ((asked.from ?? kept.first) > kept.last || (asked.to ?? kept.last) < kept.first) return { error: `There are numbers only for the days from ${isoDate(kept.first)} to ${isoDate(kept.last)}.` };
	const period = asked.from === null && asked.to === null ? lastDays(count as number, kept) : daysBetween(asked.from, asked.to, kept);
	const { days, totals, busiest } = await mailStats(db, period, timeZone, alias);
	const counts = ({ forwarded, skipped, failed, replied, sent, trackers }: MailCounts) => ({ forwarded, skipped, failed, replied, sent, trackers_removed: trackers });
	// Only what there is: most days of most aliases have no mail.
	const some = (day: MailCounts) => Object.fromEntries(Object.entries(counts(day)).filter(([, n]) => n > 0));
	const weekly = days.some((day) => day.date !== day.until);
	return {
		data: {
			...(alias === undefined ? {} : { alias }),
			from: isoDate(period.first),
			to: isoDate(period.last),
			time_zone: timeZone,
			totals: counts(totals),
			[weekly ? "weeks_with_mail" : "days_with_mail"]: days
				.map((day) => ({ ...(weekly ? { from: isoDate(day.date), to: isoDate(day.until) } : { day: isoDate(day.date) }), ...some(day) }))
				.filter((day) => Object.keys(day).length > (weekly ? 2 : 1)),
			...(alias === undefined ? { busiest_aliases: busiest } : {}),
		},
	};
}

/** The activity list, narrowed as on its page. */
export async function activity(db: D1Database, args: Json, zone: unknown): Promise<Found> {
	const asked = daysAsked(args);
	if ("error" in asked) return asked;
	for (const [name, values] of [["kind", ACTIVITY_KINDS], ["status", ACTIVITY_STATUSES]] as const) {
		if (args[name] !== undefined && !(values as readonly unknown[]).includes(args[name])) return { error: `${name} must be one of: ${values.join(", ")}.` };
	}
	if (args.alias !== undefined && (typeof args.alias !== "string" || !args.alias.trim() || args.alias.length > 320)) return { error: "alias must be the full address of an alias." };
	const { startOf } = calendarOf(knownTimeZone(zone));
	const filter: ActivityFilter = {
		query: typeof args.search === "string" ? args.search.trim() : "",
		kind: args.kind as ActivityFilter["kind"],
		status: args.status as ActivityFilter["status"],
		alias: args.alias === undefined ? "" : normalizeEmail(args.alias as string),
		...(asked.from === null ? {} : { since: startOf(asked.from) }),
		...(asked.to === null ? {} : { before: startOf(asked.to + 86_400) }),
	};
	const limit = Number.isInteger(args.limit) ? Math.min(ACTIVITY_LIMIT, Math.max(1, args.limit as number)) : 20;
	const page = pageOf(args);
	const [items, counted] = await db.batch<Json>([activityPageStmt(db, limit, (page - 1) * limit, filter), activityTotalStmt(db, filter)]);
	const total = Number(counted!.results[0]?.total ?? 0);
	return {
		data: {
			activity: (items!.results as unknown as ActivityItem[]).map((item) => ({ ...item, detail: item.detail ? plainLine(item.detail).slice(0, 300) : null, at: iso(item.at) })),
			total,
			page,
			pages: Math.max(1, Math.ceil(total / limit)),
		},
	};
}

/** Who the aliases have exchanged mail with, those with the latest first. */
export async function contacts(db: D1Database, args: Json): Promise<Found> {
	if (args.blocked !== undefined && typeof args.blocked !== "boolean") return { error: "blocked must be true or false." };
	const page = pageOf(args);
	const { contacts: found, total } = await listContacts(db, { query: typeof args.search === "string" ? args.search.trim() : "", blocked: args.blocked === true }, CONTACTS_LIMIT, (page - 1) * CONTACTS_LIMIT);
	return {
		data: {
			contacts: found.map((contact) => ({
				id: contact.id,
				alias: contact.alias_address,
				email: plainLine(contact.email).slice(0, 320),
				...(contact.name ? { name: plainLine(contact.name).slice(0, 80) } : {}),
				...(contact.blocked ? { blocked: true } : {}),
				forwarded: contact.forward_count,
				replied: contact.reply_count,
				sent: contact.sent_count ?? 0,
				last_mail: iso(contact.last_at),
			})),
			total,
			page,
			pages: Math.max(1, Math.ceil(total / CONTACTS_LIMIT)),
		},
	};
}
