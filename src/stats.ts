/** The statistics page: what happened to mail, counted by day, and the aliases with the most of it. */
import { ACTIVITY_RETENTION_SECONDS } from "./activity";
import { getAliasView, type AliasStats } from "./compat/aliases";
import { now } from "./db";

/** The periods the page offers, in days. */
export const STATS_DAYS = [7, 30, 90] as const;
export const DEFAULT_STATS_DAYS = 30;
/** Up to this many days are counted one by one, and a longer period by the week. */
const MAX_SINGLE_DAYS = 92;
/** How many of the busiest aliases are listed. */
const BUSIEST = 10;
const DAY = 86400;

export type MailCounts = { forwarded: number; skipped: number; failed: number; replied: number; sent: number; trackers: number };
/** Dates are midnight UTC in Unix seconds, whatever the time zone. */
export type Period = { /** The first day and the last one, which is in it. */ first: number; last: number };
export type DayCounts = MailCounts & { /** The day, or the first and the last one of a week. */ date: number; until: number };
export type BusyAlias = Pick<MailCounts, "forwarded" | "skipped" | "failed"> & { alias: string };
export type MailStats = { /** Days or weeks, oldest first. */ days: DayCounts[]; totals: MailCounts; busiest: BusyAlias[] };

const noMail = (): MailCounts => ({ forwarded: 0, skipped: 0, failed: 0, replied: 0, sent: 0, trackers: 0 });

const offsetFormat = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });

/** A time zone this runtime knows, or UTC. */
export function knownTimeZone(zone: unknown): string {
	if (typeof zone !== "string" || !zone) return "UTC";
	try {
		offsetFormat(zone);
		return zone;
	} catch {
		return "UTC";
	}
}

/** The time zone of whoever asks, as Cloudflare sees their connection, or UTC when it does not say. */
export const timeZoneOf = (request: Request): string => knownTimeZone((request as { cf?: { timezone?: unknown } }).cf?.timezone);

/** The days of a time zone: which one a time falls on, and when one begins. */
export function calendarOf(timeZone: string): { dateOf: (time: number) => number; startOf: (date: number) => number } {
	const format = offsetFormat(timeZone);
	/** How many seconds the clocks there are ahead of UTC at a time. */
	const ahead = (time: number): number => {
		const [, sign, hours, minutes] = /GMT([+-])(\d+):?(\d*)/.exec(format.format(time * 1000)) ?? [];
		return (sign === "-" ? -1 : 1) * (Number(hours ?? 0) * 3600 + Number(minutes || 0) * 60);
	};
	return {
		dateOf: (time) => Math.floor((time + ahead(time)) / DAY) * DAY,
		// Where the clocks change a day has 23 or 25 hours, so its beginning is looked up rather than counted.
		startOf(date) {
			// The offset at about the right time gives a time close to midnight, and the one then gives midnight itself.
			const close = date - ahead(date);
			const midnight = date - ahead(close);
			// Where the clocks go forward at midnight there is none: the day begins an hour later.
			return midnight + ahead(midnight) < date ? close : midnight;
		},
	};
}

/** A date as 2026-12-24, and back. Null for anything else, also for a day no month has. */
export const isoDate = (date: number): string => new Date(date * 1000).toISOString().slice(0, 10);
export function readDate(text: unknown): number | null {
	if (typeof text !== "string" || !/^\d{4}-\d\d-\d\d$/.test(text)) return null;
	const date = Date.parse(`${text}T00:00:00Z`) / 1000;
	return Number.isFinite(date) && isoDate(date) === text ? date : null;
}

/** The days there can be something on: activity is kept for a year. */
export function keptDays(timeZone: string, at = now()): Period {
	const { dateOf } = calendarOf(timeZone);
	return { first: dateOf(at - ACTIVITY_RETENTION_SECONDS), last: dateOf(at) };
}

/** The last days up to today. */
export const lastDays = (count: number, kept: Period): Period => ({ first: Math.max(kept.first, kept.last - (count - 1) * DAY), last: kept.last });

/** The days between two dates, whichever comes first, as far as there can be something on them. One that is missing leaves that side open. */
export function daysBetween(from: number | null, to: number | null, kept: Period): Period {
	const [first, last] = [from ?? kept.first, to ?? kept.last].sort((a, b) => a - b) as [number, number];
	const within = (date: number) => Math.min(kept.last, Math.max(kept.first, date));
	return { first: within(first), last: within(last) };
}

/** The days of a period one by one, or its weeks when it is long: seven days each, counted back from the last day. Oldest first. */
function split({ first, last }: Period): { date: number; until: number }[] {
	const size = (last - first) / DAY < MAX_SINGLE_DAYS ? DAY : 7 * DAY;
	const parts: { date: number; until: number }[] = [];
	for (let until = last; until >= first; until -= size) parts.unshift({ date: Math.max(first, until - size + DAY), until });
	return parts;
}

/**
 * Counts by day or week and the busiest aliases, in one D1 round trip, for all aliases or for one. A message
 * belongs to the day it arrived on. What is read is this period of an index only, however long the history is.
 */
export async function mailStats(db: D1Database, period: Period, timeZone: string, alias?: string): Promise<MailStats> {
	const { startOf } = calendarOf(timeZone);
	const parts = split(period);
	// Where each part begins, and after the last one the end of the period: part.key + 1 is where a part ends.
	const starts = [...parts.map((part) => startOf(part.date)), startOf(period.last + DAY)];
	const bounds = JSON.stringify(starts);
	const inPart = "created_at >= part.value AND created_at < json_extract(?1, '$[' || (part.key + 1) || ']')";
	const ofAlias = alias === undefined ? "" : " AND alias_address = ?2";
	const values = alias === undefined ? [bounds] : [bounds, alias];
	const [mail, events, busiest] = await db.batch<Record<string, unknown>>([
		db
			.prepare(
				`SELECT part.key AS part, status, COUNT(*) AS n, SUM(trackers_removed) AS trackers FROM json_each(?1) AS part CROSS JOIN forwards
				 WHERE ${inPart} AND status IN ('sent', 'skipped', 'failed')${ofAlias} GROUP BY part.key, status`,
			)
			.bind(...values),
		// Mail sent from a mail app is recorded with a kind and a status of its own (see mail-gateway.ts).
		db
			.prepare(
				`SELECT part.key AS part, kind, COUNT(*) AS n FROM json_each(?1) AS part CROSS JOIN events
				 WHERE kind IN ('reply', 'send', 'smtp_send') AND ${inPart} AND status IN ('sent', 'ok')${ofAlias} GROUP BY part.key, kind`,
			)
			.bind(...values),
		// Deleted aliases are left out: there is nothing to do about them. CROSS JOIN has the mail of the period read
		// first, not every alias there is.
		...(alias === undefined
			? [
					db
						.prepare(
							`SELECT f.alias_address AS alias, SUM(f.status = 'sent') AS forwarded, SUM(f.status = 'skipped') AS skipped, SUM(f.status = 'failed') AS failed
							 FROM forwards f CROSS JOIN aliases a ON a.address = f.alias_address AND a.deleted_at IS NULL
							 WHERE f.created_at >= ? AND f.created_at < ? AND f.status IN ('sent', 'skipped', 'failed') GROUP BY f.alias_address ORDER BY COUNT(*) DESC, f.alias_address LIMIT ?`,
						)
						.bind(starts[0], starts.at(-1), BUSIEST),
				]
			: []),
	]);
	const days: DayCounts[] = parts.map((part) => ({ ...part, ...noMail() }));
	const totals = noMail();
	const add = (part: unknown, name: keyof MailCounts, n: unknown) => {
		days[Number(part)]![name] += Number(n);
		totals[name] += Number(n);
	};
	for (const { part, status, n, trackers } of mail?.results ?? []) {
		add(part, status === "sent" ? "forwarded" : (status as "skipped" | "failed"), n);
		add(part, "trackers", trackers ?? 0);
	}
	for (const { part, kind, n } of events?.results ?? []) add(part, kind === "reply" ? "replied" : "sent", n);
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
