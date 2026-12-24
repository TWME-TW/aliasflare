/** The contacts of all aliases in one list: found, paged, and blocked or deleted several at once. */
import type { ContactRow } from "./db";
import { aliasDomainOfReverse } from "./domains";
import { domainOf, likePattern, reverseLocalOf } from "./format";

export type ContactFilter = { query: string; blocked: boolean };
export type ListedContact = ContactRow & {
	/** When mail last went either way, or when the contact was made if none has yet. */
	last_at: number;
};

/** What can be done to several contacts at once. */
export const CONTACT_ACTIONS = ["block", "unblock", "delete"] as const;
export type ContactAction = (typeof CONTACT_ACTIONS)[number];

/** Not those of deleted aliases, which keep theirs for when they are restored. */
const LISTED = "alias_address IN (SELECT address FROM aliases WHERE deleted_at IS NULL)";

/** The contacts that match, those with the latest mail first. */
export async function listContacts(db: D1Database, { query, blocked }: ContactFilter, limit: number, offset: number): Promise<{ contacts: ListedContact[]; total: number }> {
	const where = [LISTED];
	const params: string[] = [];
	if (blocked) where.push("blocked = 1");
	if (query) {
		where.push("(email LIKE ? ESCAPE '!' OR name LIKE ? ESCAPE '!' OR alias_address LIKE ? ESCAPE '!' OR reverse_local = ?)");
		const like = likePattern(query);
		// A reverse alias, as forwarded mail has it in From, finds whom it stands for.
		const reverse = aliasDomainOfReverse(domainOf(query)) ? reverseLocalOf(query) : null;
		params.push(like, like, like, reverse ?? "");
	}
	const clause = `FROM contacts WHERE ${where.join(" AND ")}`;
	const [page, counted] = await db.batch<Record<string, unknown>>([
		db
			.prepare(
				`SELECT *, MAX(COALESCE(last_forward_at, 0), COALESCE(last_reply_at, 0), COALESCE(last_sent_at, 0), created_at) AS last_at ${clause}
				 ORDER BY last_at DESC, num_id DESC LIMIT ? OFFSET ?`,
			)
			.bind(...params, limit, offset),
		db.prepare(`SELECT COUNT(*) AS total ${clause}`).bind(...params),
	]);
	return { contacts: (page?.results ?? []) as ListedContact[], total: Number(counted?.results[0]?.total ?? 0) };
}

export type ContactRef = { id: string; alias: string; email: string };

/** The contacts with these ids, as far as they are there. */
export async function findContacts(db: D1Database, ids: string[]): Promise<(ContactRef & { blocked: number })[]> {
	const { results } = await db
		.prepare(`SELECT id, alias_address AS alias, email, blocked FROM contacts WHERE id IN (SELECT value FROM json_each(?)) AND ${LISTED}`)
		.bind(JSON.stringify(ids))
		.all<ContactRef & { blocked: number }>();
	return results;
}

/** Does this to the contacts with these ids, and returns the ids of those that were there. */
export async function changeContacts(db: D1Database, ids: string[], action: ContactAction): Promise<string[]> {
	const change = action === "delete" ? "DELETE FROM contacts" : `UPDATE contacts SET blocked = ${action === "block" ? 1 : 0}`;
	const { results } = await db
		.prepare(`${change} WHERE id IN (SELECT value FROM json_each(?)) AND ${LISTED} RETURNING id`)
		.bind(JSON.stringify(ids))
		.all<{ id: string }>();
	return results.map((row) => row.id);
}
