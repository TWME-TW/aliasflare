/** The activity list: what happened to mail, and other events. */
import { likePattern } from "./format";

/**
 * Forwards and other events, newest first. Without a search term, both halves read an index
 * in time order (forwards_updated_idx, events_created_idx), so a page never sorts the whole history.
 */
export function activityPageStmt(db: D1Database, limit: number, offset: number, query = ""): D1PreparedStatement {
	if (!query) {
		return db
			.prepare(
				`SELECT 'forward' AS kind, status, alias_address AS alias,
					CASE WHEN error IS NOT NULL THEN error
						WHEN trackers_removed > 0 THEN COALESCE(subject, '') || ' · ' || trackers_removed || ' tracker(s)'
						ELSE subject END AS detail,
					updated_at AS at, categories FROM forwards
				UNION ALL
				SELECT kind, status, alias_address AS alias, detail, created_at AS at, NULL AS categories FROM events
				ORDER BY at DESC LIMIT ? OFFSET ?`,
			)
			.bind(limit, offset);
	}
	const like = likePattern(query);
	return db
		.prepare(
			`SELECT 'forward' AS kind, status, alias_address AS alias,
				CASE WHEN error IS NOT NULL THEN error
					WHEN trackers_removed > 0 THEN COALESCE(subject, '') || ' · ' || trackers_removed || ' tracker(s)'
					ELSE subject END AS detail,
				updated_at AS at, categories FROM forwards
				WHERE 'forward' LIKE ? ESCAPE '!' OR status LIKE ? ESCAPE '!' OR alias_address LIKE ? ESCAPE '!' OR COALESCE(subject, '') LIKE ? ESCAPE '!' OR COALESCE(error, '') LIKE ? ESCAPE '!'
			UNION ALL
			SELECT kind, status, alias_address AS alias, detail, created_at AS at, NULL AS categories FROM events
				WHERE kind LIKE ? ESCAPE '!' OR status LIKE ? ESCAPE '!' OR COALESCE(alias_address, '') LIKE ? ESCAPE '!' OR COALESCE(detail, '') LIKE ? ESCAPE '!'
			ORDER BY at DESC LIMIT ? OFFSET ?`,
		)
		.bind(like, like, like, like, like, like, like, like, like, limit, offset);
}

export function activityTotalStmt(db: D1Database, query = ""): D1PreparedStatement {
	if (!query) {
		return db.prepare("SELECT (SELECT COUNT(*) FROM forwards) + (SELECT COUNT(*) FROM events) AS total");
	}
	const like = likePattern(query);
	return db
		.prepare(
			`SELECT
				(SELECT COUNT(*) FROM forwards WHERE 'forward' LIKE ? ESCAPE '!' OR status LIKE ? ESCAPE '!' OR alias_address LIKE ? ESCAPE '!' OR COALESCE(subject, '') LIKE ? ESCAPE '!' OR COALESCE(error, '') LIKE ? ESCAPE '!')
				+ (SELECT COUNT(*) FROM events WHERE kind LIKE ? ESCAPE '!' OR status LIKE ? ESCAPE '!' OR COALESCE(alias_address, '') LIKE ? ESCAPE '!' OR COALESCE(detail, '') LIKE ? ESCAPE '!') AS total`,
		)
		.bind(like, like, like, like, like, like, like, like, like);
}
