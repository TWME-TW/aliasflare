import { domainOf, makeReverseLocal, normalizeEmail } from "./format";

export type ForwardMode = "all" | "no_promotions" | "none";

export const FORWARD_MODES: { value: ForwardMode; label: string }[] = [
	{ value: "all", label: "Forward everything" },
	{ value: "no_promotions", label: "Block promotions" },
	{ value: "none", label: "Forward nothing" },
];

export function isForwardMode(value: unknown): value is ForwardMode {
	return FORWARD_MODES.some((mode) => mode.value === value);
}

export type AliasRow = {
	address: string;
	mailbox_id: string;
	/** Legacy flag kept in sync with forward_mode; forward_mode is authoritative. */
	forward_enabled: number;
	forward_mode: ForwardMode;
	destination: string | null;
	note: string | null;
	/** Integer id for SimpleLogin clients. */
	num_id: number;
	/** UUID for addy.io clients. */
	uid: string;
	/** Display name on replies sent from the alias. */
	name: string | null;
	pinned: number;
	/** When 1, only recipients attached to this alias (or its default) may reply/send through it. */
	attached_recipients_only?: number;
	/** Set when a client deleted the alias: it stops forwarding and is hidden. */
	deleted_at: number | null;
	created_at: number;
	updated_at: number;
	/** What created the alias, when nobody did by hand (migration 0021). */
	auto_source?: string | null;
	/** When mail last went through the alias, either way. */
	last_used_at?: number | null;
	/** History from SimpleLogin or addy.io when the alias was imported (migration 0005). */
	imported_from: string | null;
	imported_at: number | null;
	imported_forwarded: number;
	imported_blocked: number;
	imported_replied: number;
	imported_sent: number;
	imported_last_forward_at: number | null;
	imported_last_block_at: number | null;
	imported_last_reply_at: number | null;
	imported_last_sent_at: number | null;
	imported_details: string | null;
};

export type ContactRow = {
	id: string;
	alias_address: string;
	email: string;
	name: string | null;
	reverse_local: string;
	blocked: number;
	/** Where this sender's mail goes instead of the alias's address (after an unsubscribe, say). */
	destination: string | null;
	forward_count: number;
	reply_count: number;
	sent_count?: number;
	last_forward_at: number | null;
	last_reply_at: number | null;
	last_sent_at?: number | null;
	/** Integer id for SimpleLogin clients. */
	num_id: number;
	created_at: number;
};

export type ForwardRow = {
	id: string;
	inbound_id: string;
	alias_address: string;
	contact_id: string | null;
	original_message_id: string | null;
	forwarded_message_id: string | null;
	original_unsubscribe: string | null;
	original_unsubscribe_post: number;
	subject: string | null;
	trackers_removed: number;
	status: "processing" | "sent" | "skipped" | "failed";
	error: string | null;
	attempts?: number;
	recipient_email?: string | null;
	mailbox_message_id?: string | null;
	/** 1 keeps a failed one off the apps' list of failed deliveries. */
	dismissed?: number;
	created_at: number;
	updated_at: number;
};

export function now(): number {
	return Math.floor(Date.now() / 1000);
}

export function newId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

export async function getAlias(db: D1Database, address: string): Promise<AliasRow | null> {
	return db.prepare("SELECT * FROM aliases WHERE address = ?").bind(address).first<AliasRow>();
}

/** Note on an alias that appeared because mail arrived for it (Mailflare catch-all), as SimpleLogin words it. */
export const CATCH_ALL_NOTE = "Created by catchall option";

/** The auto_source of an alias made by sending from it over SMTP. */
export const SMTP_AUTO_SOURCE = "smtp";

/** How many aliases may be made in 24 hours: by mail in all, and for one auto_source. 0 is no limit. */
export type AliasLimits = { perDay: number; perSource: number };

/** The limit was reached between looking at it and making the alias. */
export class AliasLimitError extends Error {}

/**
 * Returns the alias, creating it on its first message: an address nothing here manages yet.
 * `existing` is a fresh read of the row by this same request, which says it is there already.
 */
export async function ensureAlias(
	db: D1Database,
	address: string,
	mailboxId: string,
	defaults: { forwardEnabled: boolean; note?: string; attachedRecipientsOnly?: boolean; autoSource?: string; limits?: AliasLimits },
	existing: AliasRow | null = null,
): Promise<AliasRow> {
	const timestamp = now();
	// The number is taken inside the INSERT, and D1 runs one statement at a time, so two
	// deliveries do not get the same one. Any conflict (the address, or should it ever happen
	// the number or uid) does nothing, and the next attempt reads the row or tries again.
	let row: AliasRow | null = existing;
	// Counted in the INSERT itself: many messages at the same moment would each find room, and all get in.
	const { perDay = 0, perSource = 0 } = defaults.limits ?? {};
	const conditions: string[] = [];
	const counted: unknown[] = [];
	if (perDay > 0) {
		conditions.push("(SELECT COUNT(*) FROM aliases WHERE note = ? AND created_at > ? AND auto_source IS NOT ?) < ?");
		counted.push(CATCH_ALL_NOTE, timestamp - 86400, SMTP_AUTO_SOURCE, perDay);
	}
	if (perSource > 0) {
		conditions.push("(SELECT COUNT(*) FROM aliases WHERE auto_source = ? AND created_at > ?) < ?");
		counted.push(defaults.autoSource ?? null, timestamp - 86400, perSource);
	}
	for (let attempt = 0; attempt < 3 && !row; attempt += 1) {
		await db
			.prepare(
				`INSERT INTO aliases (address, mailbox_id, forward_enabled, forward_mode, destination, note, attached_recipients_only, auto_source, num_id, uid, created_at, updated_at)
				 SELECT ?, ?, ?, ?, ?, ?, ?, ?, (SELECT MAX(COALESCE(MAX(num_id), 0), COALESCE((SELECT value FROM num_id_floor WHERE tbl = 'aliases'), 0)) + 1 FROM aliases), ?, ?, ?
				 WHERE ${conditions.join(" AND ") || "true"} ON CONFLICT DO NOTHING`,
			)
			.bind(
				address,
				mailboxId,
				defaults.forwardEnabled ? 1 : 0,
				defaults.forwardEnabled ? "all" : "none",
				null,
				defaults.note ?? CATCH_ALL_NOTE,
				defaults.attachedRecipientsOnly ? 1 : 0,
				defaults.autoSource ?? null,
				crypto.randomUUID(),
				timestamp,
				timestamp,
				...counted,
			)
			.run();
		row = await getAlias(db, address);
		if (!row && conditions.length) throw new AliasLimitError("too many new aliases");
	}
	if (!row) throw new Error(`Alias ${address} could not be created`);
	if (mailboxId && row.mailbox_id !== mailboxId) {
		// The address moved to another Mailflare mailbox; replies must be sent from the new one.
		await db.prepare("UPDATE aliases SET mailbox_id = ?, updated_at = ? WHERE address = ?").bind(mailboxId, timestamp, address).run();
		row.mailbox_id = mailboxId;
	}
	return row;
}

export async function getContactByReverseLocal(db: D1Database, reverseLocal: string): Promise<ContactRow | null> {
	return db.prepare("SELECT * FROM contacts WHERE reverse_local = ?").bind(reverseLocal.toLowerCase()).first<ContactRow>();
}

/**
 * De-duplicates values for an IN (...) list and keeps at most `limit` of them: D1 allows
 * 100 bound parameters per statement, and mail can carry any number of addresses or IDs.
 */
export function boundedList(values: string[], limit = 80): string[] {
	return [...new Set(values)].slice(0, Math.max(0, Math.min(limit, 90)));
}

/**
 * The alias's contacts among these reverse aliases. Looked up in chunks (one batch, so one
 * query), so a message quoting many made-up reverse aliases cannot push a real one past the
 * limit of one statement and leave it unreplaced.
 */
export async function getContactsByReverseLocals(db: D1Database, aliasAddress: string, locals: string[]): Promise<ContactRow[]> {
	const unique = [...new Set(locals.map((local) => local.toLowerCase()))].slice(0, 2000);
	if (unique.length === 0) return [];
	const chunks: string[][] = [];
	for (let i = 0; i < unique.length; i += 80) chunks.push(unique.slice(i, i + 80));
	const answers = await db.batch(
		chunks.map((chunk) => db.prepare(`SELECT * FROM contacts WHERE alias_address = ? AND reverse_local IN (${chunk.map(() => "?").join(", ")})`).bind(aliasAddress, ...chunk)),
	);
	return answers.flatMap((answer) => answer.results as ContactRow[]);
}

/** Returns the contact for (alias, sender), creating it with a fresh reverse alias the first time. */
export async function ensureContact(
	db: D1Database,
	aliasAddress: string,
	email: string,
	name: string | null,
	includeSenderInReverseAlias: boolean,
): Promise<ContactRow> {
	const existing = await db
		.prepare("SELECT * FROM contacts WHERE alias_address = ? AND email = ?")
		.bind(aliasAddress, email)
		.first<ContactRow>();
	if (existing) {
		if (name && name !== existing.name) {
			await db.prepare("UPDATE contacts SET name = ? WHERE id = ?").bind(name, existing.id).run();
			existing.name = name;
		}
		return existing;
	}
	for (let attempt = 0; attempt < 5; attempt += 1) {
		const id = newId("ct");
		const reverseLocal = makeReverseLocal(email, includeSenderInReverseAlias);
		const result = await db
			.prepare(
				`INSERT INTO contacts (id, alias_address, email, name, reverse_local, num_id, created_at)
				 VALUES (?, ?, ?, ?, ?, (SELECT MAX(COALESCE(MAX(num_id), 0), COALESCE((SELECT value FROM num_id_floor WHERE tbl = 'contacts'), 0)) + 1 FROM contacts), ?) ON CONFLICT DO NOTHING`,
			)
			.bind(id, aliasAddress, email, name, reverseLocal, now())
			.run();
		if (result.meta.changes > 0) {
			const created = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(id).first<ContactRow>();
			if (created) return created;
		}
		// Either a concurrent delivery created the same contact, or the reverse alias collided.
		const raced = await db
			.prepare("SELECT * FROM contacts WHERE alias_address = ? AND email = ?")
			.bind(aliasAddress, email)
			.first<ContactRow>();
		if (raced) {
			if (name && name !== raced.name) {
				await db.prepare("UPDATE contacts SET name = ? WHERE id = ?").bind(name, raced.id).run();
				raced.name = name;
			}
			return raced;
		}
	}
	throw new Error("Could not allocate a unique reverse alias");
}

type EventInput = { kind: string; contactId?: string | null; aliasAddress?: string | null; status: string; detail?: string | null };

/** For recording several events in one batch. */
export const eventStatement = (db: D1Database, event: EventInput): D1PreparedStatement =>
	db
		.prepare("INSERT INTO events (id, kind, contact_id, alias_address, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
		.bind(newId("ev"), event.kind, event.contactId ?? null, event.aliasAddress ?? null, event.status, event.detail?.slice(0, 1000) ?? null, now());

export async function recordEvent(db: D1Database, event: EventInput): Promise<void> {
	await eventStatement(db, event).run();
}

/** Maps Message-IDs the user's mail client saw (forwarded copies) back to the originals. */
export async function mapForwardedToOriginal(db: D1Database, aliasAddress: string, allIds: string[]): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	const ids = boundedList(allIds);
	if (ids.length === 0) return map;
	const placeholders = ids.map(() => "?").join(", ");
	// Only this alias's own forwards, so one alias's threads never reveal another's.
	const { results } = await db
		.prepare(
			`SELECT forwarded_message_id, original_message_id FROM forwards WHERE alias_address = ? AND forwarded_message_id IN (${placeholders}) AND original_message_id IS NOT NULL ORDER BY created_at ASC`,
		)
		.bind(aliasAddress, ...ids)
		.all<{ forwarded_message_id: string; original_message_id: string }>();
	for (const row of results) map.set(row.forwarded_message_id, row.original_message_id);
	return map;
}

/** The reverse of mapForwardedToOriginal, so forwarded copies thread together in the user's client. */
export async function mapOriginalToForwarded(db: D1Database, aliasAddress: string, allIds: string[]): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	const ids = boundedList(allIds);
	if (ids.length === 0) return map;
	const placeholders = ids.map(() => "?").join(", ");
	const { results } = await db
		.prepare(
			`SELECT original_message_id, forwarded_message_id FROM forwards WHERE alias_address = ? AND original_message_id IN (${placeholders}) AND forwarded_message_id IS NOT NULL ORDER BY created_at ASC`,
		)
		.bind(aliasAddress, ...ids)
		.all<{ forwarded_message_id: string; original_message_id: string }>();
	for (const row of results) map.set(row.original_message_id, row.forwarded_message_id);
	return map;
}

/**
 * Points an alias at one forwarding address, or at the default one (null). Recipients attached to it
 * before (the addy.io API's list) come first when mail is forwarded, so they go: otherwise the
 * dashboard would show the new address while mail still went to the old one. They stay when the list
 * begins with this address already. The last statement says whether the alias changed.
 */
export function setDestinationStatements(db: D1Database, address: string, destination: string | null, at: number): D1PreparedStatement[] {
	return [
		db
			.prepare(
				`DELETE FROM alias_recipients WHERE alias_address = ?1 AND EXISTS (SELECT 1 FROM aliases WHERE address = ?1 AND deleted_at IS NULL)
				 AND (SELECT lower(recipient_email) FROM alias_recipients WHERE alias_address = ?1 ORDER BY position LIMIT 1) IS NOT lower(?2)`,
			)
			.bind(address, destination),
		db.prepare("UPDATE aliases SET destination = ?, updated_at = ? WHERE address = ? AND deleted_at IS NULL").bind(destination, at, address),
	];
}

/** Sets an alias's forwarding mode. False when there is no such alias (or it is deleted). */
export async function setForwardMode(db: D1Database, address: string, mode: ForwardMode): Promise<boolean> {
	const result = await db
		.prepare("UPDATE aliases SET forward_mode = ?, forward_enabled = ?, updated_at = ? WHERE address = ? AND deleted_at IS NULL")
		.bind(mode, mode === "none" ? 0 : 1, now(), address)
		.run();
	return (result.meta.changes ?? 0) > 0;
}

/** Deletes an alias so that it can be restored: it stops forwarding, and mail to it does not create it again. */
export const deleteAliasStatement = (db: D1Database, address: string, at: number): D1PreparedStatement =>
	db.prepare("UPDATE aliases SET deleted_at = ?, forward_mode = 'none', forward_enabled = 0, pinned = 0, updated_at = ? WHERE address = ? AND deleted_at IS NULL").bind(at, at, address);

/** Brings a deleted alias back. Deleting turned forwarding off; this turns it on again, as the API's restore does. */
export const restoreAliasStatement = (db: D1Database, address: string, at: number): D1PreparedStatement =>
	db
		.prepare("UPDATE aliases SET deleted_at = NULL, forward_mode = CASE WHEN forward_mode = 'none' THEN 'all' ELSE forward_mode END, forward_enabled = 1, updated_at = ? WHERE address = ? AND deleted_at IS NOT NULL")
		.bind(at, address);

export type BlocklistRow = { id: string; kind: "address" | "domain"; value: string; hits: number; last_blocked_at?: number | null; created_at: number };

/** Candidate blocklist values for a sender: the address, its domain and every parent domain. */
export function blocklistCandidates(email: string): string[] {
	const normalized = normalizeEmail(email);
	// A real domain has at most 127 labels; the cap keeps a crafted one inside D1's limits.
	const labels = domainOf(normalized).split(".").slice(-60);
	const domains: string[] = [];
	for (let index = 0; index < labels.length - 1; index += 1) domains.push(labels.slice(index).join("."));
	return [normalized, ...domains];
}

const BLOCKLIST_CHUNK = 90;

/**
 * Chunked blocklist lookup statements covering every candidate for every sender without
 * silently truncating past D1's 100-parameter limit. Exact addresses and apex domains come first.
 */
export function blocklistStatements(db: D1Database, emails: string[]): D1PreparedStatement[] {
	const seen = new Set<string>();
	const ordered: string[] = [];
	const perSender = emails.map((email) => blocklistCandidates(email));
	const push = (value: string) => {
		if (!value || seen.has(value)) return;
		seen.add(value);
		ordered.push(value);
	};
	// Breadth-first: every exact address first, then apex domains, then deeper subdomains.
	for (const list of perSender) if (list[0]) push(list[0]);
	for (const list of perSender) if (list.length > 1) push(list[list.length - 1]!);
	for (const list of perSender) for (const item of list) push(item);
	const statements: D1PreparedStatement[] = [];
	for (let i = 0; i < ordered.length; i += BLOCKLIST_CHUNK) {
		const chunk = ordered.slice(i, i + BLOCKLIST_CHUNK);
		const placeholders = chunk.map(() => "?").join(", ");
		statements.push(
			db
				.prepare(`SELECT * FROM blocklist WHERE value IN (${placeholders}) ORDER BY kind = 'address' DESC, length(value) DESC LIMIT 1`)
				.bind(...chunk),
		);
	}
	return statements;
}

/** Picks the highest-precedence blocklist match (exact address before domain, then longest value). */
export function bestBlocklistMatch(rows: (BlocklistRow | undefined | null)[]): BlocklistRow | null {
	let best: BlocklistRow | null = null;
	for (const row of rows) {
		if (!row) continue;
		if (
			!best ||
			(row.kind === "address" && best.kind !== "address") ||
			(row.kind === best.kind && row.value.length > best.value.length)
		) {
			best = row;
		}
	}
	return best;
}

export const countBlocked = (db: D1Database, row: BlocklistRow) =>
	db.prepare("UPDATE blocklist SET hits = hits + 1, last_blocked_at = ? WHERE id = ?").bind(now(), row.id).run();

/** Returns the matching blocklist entry for one or more sender addresses, counting the hit. */
export async function matchBlocklistAny(db: D1Database, emails: string[]): Promise<BlocklistRow | null> {
	const statements = blocklistStatements(db, emails);
	if (!statements.length) return null;
	let row: BlocklistRow | null;
	if (statements.length === 1) {
		row = (await statements[0]!.first<BlocklistRow>()) ?? null;
	} else {
		const results = await db.batch<BlocklistRow>(statements);
		row = bestBlocklistMatch(results.map((res) => res.results[0]));
	}
	if (row) await countBlocked(db, row);
	return row;
}

/**
 * The same for everyone a message names as its sender (the From address it is taken to be from, any
 * others, and the envelope sender), and whether one of the others is a blocked contact of the alias:
 * one round trip for both.
 */
export async function matchBlockedSenders(db: D1Database, aliasAddress: string, from: string, others: string[]): Promise<{ blocklist: BlocklistRow | null; contact: boolean }> {
	const rest = [...new Set(others)].filter((email) => email !== from);
	if (!rest.length) return { blocklist: await matchBlocklistAny(db, [from]), contact: false };
	const contact = db.prepare("SELECT 1 FROM contacts WHERE alias_address = ? AND email IN (SELECT value FROM json_each(?)) AND blocked = 1 LIMIT 1").bind(aliasAddress, JSON.stringify(rest));
	const listed = blocklistStatements(db, [from, ...rest]);
	const [contacts, ...entries] = await db.batch<Record<string, unknown>>([contact, ...listed]);
	const row = bestBlocklistMatch(entries.map((res) => res.results[0] as BlocklistRow | undefined));
	if (row) await countBlocked(db, row);
	return { blocklist: row, contact: contacts!.results.length > 0 };
}

/** Returns the matching blocklist entry, counting the hit. */
export async function matchBlocklist(db: D1Database, email: string): Promise<BlocklistRow | null> {
	return matchBlocklistAny(db, [email]);
}
