/** The statistics page: what happened to mail, counted by day, and the aliases with the most of it. */
import { getAliasView, type AliasStats } from "./compat/aliases";
import { now } from "./db";

/** The periods the page offers, in days. Activity is kept for a year. */
export const STATS_DAYS = [7, 30, 90] as const;
export const DEFAULT_STATS_DAYS = 30;
/** How many of the busiest aliases are listed. */
const BUSIEST = 10;
const DAY = 86400;

export type MailCounts = { forwarded: number; skipped: number; failed: number; replied: number; sent: number; trackers: number };
export type DayCounts = MailCounts & { /** The day's date, as midnight UTC in Unix seconds. */ date: number };
export type BusyAlias = Pick<MailCounts, "forwarded" | "skipped" | "failed"> & { alias: string };
export type MailStats = { /** Oldest first. */ days: DayCounts[]; totals: MailCounts; busiest: BusyAlias[] };

const noMail = (): MailCounts => ({ forwarded: 0, skipped: 0, failed: 0, replied: 0, sent: 0, trackers: 0 });

const offsetFormat = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });

/** The time zone of whoever asks, as Cloudflare sees their connection, or UTC when it does not say. */
export function timeZoneOf(request: Request): string {
	const zone = (request as { cf?: { timezone?: unknown } }).cf?.timezone;
	if (typeof zone !== "string" || !zone) return "UTC";
	try {
		offsetFormat(zone);
		return zone;
	} catch {
		return "UTC";
	}
}

/**
 * The last `count` days in a time zone, oldest first: the date of each, and when it began there. Where the
 * clocks change a day has 23 or 25 hours, so each beginning is looked up rather than counted back from today.
 */
export function lastDays(count: number, timeZone: string, at = now()): { date: number; start: number }[] {
	const format = offsetFormat(timeZone);
	/** How many seconds the clocks there are ahead of UTC at a time. */
	const ahead = (time: number): number => {
		const [, sign, hours, minutes] = /GMT([+-])(\d+):?(\d*)/.exec(format.format(time * 1000)) ?? [];
		return (sign === "-" ? -1 : 1) * (Number(hours ?? 0) * 3600 + Number(minutes || 0) * 60);
	};
	const today = Math.floor((at + ahead(at)) / DAY) * DAY;
	return Array.from({ length: count }, (_, index) => {
		const date = today - (count - 1 - index) * DAY;
		// The offset at about the right time gives a time close to midnight, and the one then gives midnight itself.
		const close = date - ahead(date);
		const midnight = date - ahead(close);
		// Where the clocks go forward at midnight there is none: the day begins an hour later.
		return { date, start: midnight + ahead(midnight) < date ? close : midnight };
	});
}

/**
 * Counts by day and the busiest aliases, in one D1 round trip. A message belongs to the day it arrived on.
 * Every day is a range of an index, so what is read is this period only, however long the history is.
 */
export async function mailStats(db: D1Database, count: number, timeZone: string, at = now()): Promise<MailStats> {
	const calendar = lastDays(count, timeZone, at);
	// Where each day begins, and after the last one the end of the period: day.key + 1 is where a day ends.
	const bounds = JSON.stringify([...calendar.map((day) => day.start), at + 1]);
	const inDay = "created_at >= day.value AND created_at < json_extract(?1, '$[' || (day.key + 1) || ']')";
	const [mail, events, busiest] = await db.batch<Record<string, unknown>>([
		db
			.prepare(`SELECT day.key AS day, status, COUNT(*) AS n, SUM(trackers_removed) AS trackers FROM json_each(?1) AS day CROSS JOIN forwards WHERE ${inDay} GROUP BY day.key, status`)
			.bind(bounds),
		// Mail sent from a mail app is recorded with a kind and a status of its own (see mail-gateway.ts).
		db
			.prepare(
				`SELECT day.key AS day, kind, COUNT(*) AS n FROM json_each(?1) AS day CROSS JOIN events
				 WHERE kind IN ('reply', 'send', 'smtp_send') AND ${inDay} AND status IN ('sent', 'ok') GROUP BY day.key, kind`,
			)
			.bind(bounds),
		// Deleted aliases are left out: there is nothing to do about them.
		db
			.prepare(
				`SELECT f.alias_address AS alias, SUM(f.status = 'sent') AS forwarded, SUM(f.status = 'skipped') AS skipped, SUM(f.status = 'failed') AS failed
				 FROM forwards f JOIN aliases a ON a.address = f.alias_address AND a.deleted_at IS NULL
				 WHERE f.created_at >= ? AND f.status IN ('sent', 'skipped', 'failed') GROUP BY f.alias_address ORDER BY COUNT(*) DESC, f.alias_address LIMIT ?`,
			)
			.bind(calendar[0]!.start, BUSIEST),
	]);
	const days: DayCounts[] = calendar.map(({ date }) => ({ date, ...noMail() }));
	const totals = noMail();
	const add = (day: unknown, name: keyof MailCounts, n: unknown) => {
		days[Number(day)]![name] += Number(n);
		totals[name] += Number(n);
	};
	for (const { day, status, n, trackers } of mail?.results ?? []) {
		if (status === "sent") add(day, "forwarded", n);
		else if (status === "skipped" || status === "failed") add(day, status, n);
		add(day, "trackers", trackers ?? 0);
	}
	for (const { day, kind, n } of events?.results ?? []) add(day, kind === "reply" ? "replied" : "sent", n);
	return { days, totals, busiest: (busiest?.results ?? []) as BusyAlias[] };
}

/**
 * What the mail of one alias came to so far, with the counts an import brought, as the apps show it. Mail
 * sent from the dashboard or a mail app belongs to no contact: it is counted from the activity, kept for a year.
 */
export async function aliasTotals(db: D1Database, address: string): Promise<AliasStats | null> {
	const [stats, direct] = await Promise.all([
		getAliasView(db, { address }),
		db
			.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM events WHERE alias_address = ? AND contact_id IS NULL AND kind IN ('send', 'smtp_send') AND status IN ('sent', 'ok')")
			.bind(address)
			.first<{ n: number; last: number | null }>(),
	]);
	if (!stats || !direct?.n) return stats;
	return { ...stats, nb_sent: stats.nb_sent + direct.n, last_sent_at: Math.max(stats.last_sent_at ?? 0, direct.last ?? 0) };
}
