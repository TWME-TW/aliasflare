/** The activity list: what happened to mail, and other events. */
import { csvDate, csvText } from "./export";
import { likePattern } from "./format";

/** What the list can be narrowed to, in menu order. */
export const ACTIVITY_KINDS = ["forward", "reply", "send", "unsubscribe", "action", "ai", "security"] as const;
export const ACTIVITY_STATUSES = ["sent", "skipped", "failed", "rejected", "done", "processing"] as const;

export type ActivityFilter = {
	/** Free text: kind, status, alias, subject or detail. */
	query?: string;
	kind?: (typeof ACTIVITY_KINDS)[number] | "";
	status?: (typeof ACTIVITY_STATUSES)[number] | "";
	/** One alias's address, in full. */
	alias?: string;
};

export type ActivityItem = { kind: string; status: string; alias: string | null; detail: string | null; at: number };

const FORWARDS = {
	select: `SELECT 'forward' AS kind, status, alias_address AS alias,
		CASE WHEN error IS NOT NULL THEN error
			WHEN trackers_removed > 0 THEN COALESCE(subject, '') || ' · ' || trackers_removed || ' tracker(s)'
			ELSE subject END AS detail,
		updated_at AS at FROM forwards`,
	from: "forwards",
	fields: ["'forward'", "status", "alias_address", "COALESCE(subject, '')", "COALESCE(error, '')"],
};
// Mail sent from a mail app has a kind and a status of its own, which count toward its hourly limit
// (see mail-gateway.ts). Here it is sent mail like any other.
const EVENTS = {
	select: `SELECT CASE kind WHEN 'smtp_send' THEN 'send' ELSE kind END AS kind, CASE status WHEN 'ok' THEN 'sent' ELSE status END AS status,
		alias_address AS alias, detail, created_at AS at FROM events`,
	from: "events",
	fields: ["kind", "status", "COALESCE(alias_address, '')", "COALESCE(detail, '')"],
};

type Half = { select: string; from: string; where: string; params: unknown[] };

/** The tables a filter reads, each with its conditions. Every forward is of one kind, which no event is. */
function halves({ query = "", kind = "", status = "", alias = "" }: ActivityFilter): Half[] {
	const tables = kind === "forward" ? [FORWARDS] : kind ? [EVENTS] : [FORWARDS, EVENTS];
	return tables.map(({ select, from, fields }) => {
		const conditions: string[] = [];
		const params: unknown[] = [];
		const add = (sql: string, ...values: unknown[]) => {
			conditions.push(sql);
			params.push(...values);
		};
		if (kind === "send") add("kind IN ('send', 'smtp_send')");
		else if (from === "events" && kind) add("kind = ?", kind);
		if (from === "events" && status === "sent") add("status IN ('sent', 'ok')");
		else if (status) add("status = ?", status);
		if (alias) add("alias_address = ?", alias);
		if (query) add(`(${fields.map((field) => `${field} LIKE ? ESCAPE '!'`).join(" OR ")})`, ...fields.map(() => likePattern(query)));
		return { select, from, where: conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "", params };
	});
}

/**
 * Forwards and other events, newest first. Without a search term, both halves read an index
 * in time order (forwards_updated_idx, events_created_idx), so a page never sorts the whole history.
 */
export function activityPageStmt(db: D1Database, limit: number, offset: number, filter: ActivityFilter = {}): D1PreparedStatement {
	const parts = halves(filter);
	return db
		.prepare(`${parts.map((half) => half.select + half.where).join("\nUNION ALL\n")}\nORDER BY at DESC LIMIT ? OFFSET ?`)
		.bind(...parts.flatMap((half) => half.params), limit, offset);
}

export function activityTotalStmt(db: D1Database, filter: ActivityFilter = {}): D1PreparedStatement {
	const parts = halves(filter);
	return db.prepare(`SELECT ${parts.map((half) => `(SELECT COUNT(*) FROM ${half.from}${half.where})`).join(" + ")} AS total`).bind(...parts.flatMap((half) => half.params));
}

/** Entries in one downloaded file. Writing them takes CPU time, of which the Workers Free plan has 10 ms. */
export const activityExportLimit = (plan: string): number => (plan === "free" ? 2000 : 20_000);

/** The newest entries a filter lets through as CSV, with the columns of the list. */
export async function exportActivity(db: D1Database, filter: ActivityFilter, limit: number): Promise<string> {
	const { results } = await activityPageStmt(db, limit, 0, filter).all<ActivityItem>();
	const lines = results.map((item) => [csvDate(item.at), item.kind, item.status, csvText(item.alias ?? ""), csvText(item.detail ?? "")].join(","));
	return `${["time_utc,kind,status,alias,detail", ...lines].join("\r\n")}\r\n`;
}
