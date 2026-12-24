/**
 * Built-in mailbox: stores skipped/rejected, failed, local-mailbox, sent, and optional forwarded
 * email copies with standard IMAP-compatible folders, UIDVALIDITY/UIDNEXT tracking, flags,
 * quota enforcement, retention cleanup, and R2/S3/D1 storage abstraction.
 */
import PostalMime, { type Email } from "postal-mime";
import type { AppConfig } from "./config";
import { newId, now } from "./db";
import { cleanSubjectLine, likePattern } from "./format";
import type { Settings } from "./settings";
import { deleteRawBlob, getRawBlob, getRawBlobBody, prepareD1BlobPut, putRawBlob, resolveStorageBackend } from "./storage";

export const MAILBOX_FOLDERS = ["INBOX", "Skipped", "Failed", "Sent", "Trash"] as const;
export type MailboxFolder = (typeof MAILBOX_FOLDERS)[number];

export function isMailboxFolder(value: unknown): value is MailboxFolder {
	return MAILBOX_FOLDERS.includes(value as MailboxFolder);
}

/** Special destination address meaning "store directly in aliasflare's built-in INBOX without forwarding". */
export const LOCAL_MAILBOX_ADDRESS = "mailbox@local.aliasflare";

export type SkipReasonKind =
	| "alias_off"
	| "promotions"
	| "rule_block"
	| "blocked_sender"
	| "unknown_alias"
	| "other";

export type MailboxMessageRow = {
	id: string;
	folder: MailboxFolder;
	uid: number;
	alias_address: string | null;
	forward_id: string | null;
	from_address: string;
	from_name: string | null;
	to_address: string;
	subject: string;
	snippet: string;
	reason: string | null;
	reason_detail: string | null;
	flags: string;
	size_bytes: number;
	storage_kind: "r2" | "s3" | "d1" | "headers_only";
	storage_key: string | null;
	raw_headers: string | null;
	created_at: number;
	updated_at: number;
};

export type MailboxMessage = Omit<MailboxMessageRow, "flags"> & { flags: string[] };

/** An IMAP flag (RFC 9051): an atom, with a backslash in front for a system flag (at most 64 chars). */
const IMAP_FLAG = /^\\?[!#$&'+,\-./0-9:;<=>?@A-Z[^_`a-z|}~]+$/;

/**
 * The entries that are IMAP flags. The bridge writes flags into its responses as they are, so one
 * with a space, a parenthesis or a line break in it would read as more than a flag.
 */
export function validFlags(flags: unknown): string[] {
	return Array.isArray(flags) ? flags.filter((flag): flag is string => typeof flag === "string" && flag.length <= 64 && IMAP_FLAG.test(flag)) : [];
}

export function parseFlags(raw: string): string[] {
	try {
		return validFlags(JSON.parse(raw));
	} catch {
		return [];
	}
}

function hydrate(row: MailboxMessageRow): MailboxMessage {
	return { ...row, flags: parseFlags(row.flags) };
}

/** Whether a skipped message with this reason should be saved into the Skipped folder. */
export function shouldStoreSkipped(settings: Settings, kind: SkipReasonKind): boolean {
	if (!settings.mailboxEnabled) return false;
	switch (kind) {
		case "alias_off":
			return settings.storeSkippedAliasOff;
		case "promotions":
			return settings.storeSkippedPromotions;
		case "rule_block":
			return settings.storeSkippedRuleBlock;
		case "blocked_sender":
			return settings.storeSkippedBlockedSender;
		case "unknown_alias":
			return settings.storeSkippedUnknownAlias;
		case "other":
			return settings.storeSkippedAliasOff;
	}
}

/** Allocates the next monotonic IMAP UID for a folder (initializes UIDVALIDITY on first use). */
export async function nextFolderUid(db: D1Database, folder: MailboxFolder): Promise<{ uid: number; uidvalidity: number }> {
	const existing = await db
		.prepare("UPDATE mailbox_uid_state SET uidnext = uidnext + 1 WHERE folder = ? RETURNING uidnext - 1 AS uid, uidvalidity")
		.bind(folder)
		.first<{ uid: number; uidvalidity: number }>();
	if (existing) return { uid: Number(existing.uid), uidvalidity: Number(existing.uidvalidity) };
	const ts = now();
	await db
		.prepare("INSERT INTO mailbox_uid_state (folder, uidvalidity, uidnext) VALUES (?, ?, 1) ON CONFLICT (folder) DO NOTHING")
		.bind(folder, ts)
		.run();
	const row = await db
		.prepare("UPDATE mailbox_uid_state SET uidnext = uidnext + 1 WHERE folder = ? RETURNING uidnext - 1 AS uid, uidvalidity")
		.bind(folder)
		.first<{ uid: number; uidvalidity: number }>();
	return { uid: Number(row?.uid ?? 1), uidvalidity: Number(row?.uidvalidity ?? ts) };
}

/** Returns UIDVALIDITY and UIDNEXT for a folder without writing unless the folder is uninitialized. */
export async function folderUidState(db: D1Database, folder: MailboxFolder): Promise<{ uidvalidity: number; uidnext: number }> {
	const existing = await db
		.prepare("SELECT uidvalidity, uidnext FROM mailbox_uid_state WHERE folder = ?")
		.bind(folder)
		.first<{ uidvalidity: number; uidnext: number }>();
	if (existing) return { uidvalidity: Number(existing.uidvalidity), uidnext: Number(existing.uidnext) };
	const ts = now();
	await db
		.prepare("INSERT INTO mailbox_uid_state (folder, uidvalidity, uidnext) VALUES (?, ?, 1) ON CONFLICT (folder) DO NOTHING")
		.bind(folder, ts)
		.run();
	const row = await db
		.prepare("SELECT uidvalidity, uidnext FROM mailbox_uid_state WHERE folder = ?")
		.bind(folder)
		.first<{ uidvalidity: number; uidnext: number }>();
	return { uidvalidity: Number(row?.uidvalidity ?? ts), uidnext: Number(row?.uidnext ?? 1) };
}

/** Returns UIDVALIDITY and UIDNEXT for every folder in one read (initializing missing rows in one batch). */
export async function allFolderUidStates(db: D1Database): Promise<Record<MailboxFolder, { uidvalidity: number; uidnext: number }>> {
	const { results } = await db
		.prepare("SELECT folder, uidvalidity, uidnext FROM mailbox_uid_state")
		.all<{ folder: string; uidvalidity: number; uidnext: number }>();
	const byFolder = new Map<MailboxFolder, { uidvalidity: number; uidnext: number }>();
	for (const row of results) {
		if (isMailboxFolder(row.folder)) byFolder.set(row.folder, { uidvalidity: Number(row.uidvalidity), uidnext: Number(row.uidnext) });
	}
	const missing = MAILBOX_FOLDERS.filter((folder) => !byFolder.has(folder));
	if (missing.length) {
		const ts = now();
		await db.batch([
			...missing.map((folder) =>
				db.prepare("INSERT INTO mailbox_uid_state (folder, uidvalidity, uidnext) VALUES (?, ?, 1) ON CONFLICT (folder) DO NOTHING").bind(folder, ts),
			),
		]);
		const refreshed = await db
			.prepare("SELECT folder, uidvalidity, uidnext FROM mailbox_uid_state")
			.all<{ folder: string; uidvalidity: number; uidnext: number }>();
		for (const row of refreshed.results) {
			if (isMailboxFolder(row.folder)) byFolder.set(row.folder, { uidvalidity: Number(row.uidvalidity), uidnext: Number(row.uidnext) });
		}
	}
	const ts = now();
	return Object.fromEntries(MAILBOX_FOLDERS.map((folder) => [folder, byFolder.get(folder) ?? { uidvalidity: ts, uidnext: 1 }])) as Record<
		MailboxFolder,
		{ uidvalidity: number; uidnext: number }
	>;
}

export function extractHeaderBlock(raw: Uint8Array): string {
	const slice = raw.subarray(0, Math.min(raw.byteLength, 32 * 1024));
	const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(slice);
	const sep = text.search(/\r?\n\r?\n/);
	return sep >= 0 ? text.slice(0, sep) : text;
}

const MAX_SNIPPET_LENGTH = 300;
const MAX_SNIPPET_SCAN_CHARS = 64 * 1024;

function isAsciiWhitespace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;
}

function isTagNameBoundary(code: number): boolean {
	return Number.isNaN(code) || isAsciiWhitespace(code) || code === 62 /* > */ || code === 47 /* / */;
}

function isTagStartChar(code: number): boolean {
	return (
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 47 || // /
		code === 33 || // !
		code === 63 // ?
	);
}

function matchAsciiLower(input: string, offset: number, target: string): boolean {
	if (offset + target.length > input.length) return false;
	for (let j = 0; j < target.length; j += 1) {
		if ((input.charCodeAt(offset + j) | 32) !== target.charCodeAt(j)) return false;
	}
	return true;
}

function findClosingTagEnd(slice: string, closeRe: RegExp, fromIndex: number): number {
	closeRe.lastIndex = fromIndex;
	const match = closeRe.exec(slice);
	if (!match) return -1;
	const gt = slice.indexOf(">", match.index + match[0].length);
	return gt === -1 ? -1 : gt + 1;
}

function collapseSnippetText(input: string): string {
	const limit = Math.min(input.length, MAX_SNIPPET_SCAN_CHARS);
	let out = "";
	let pendingSpace = false;
	for (let i = 0; i < limit && out.length < MAX_SNIPPET_LENGTH; i += 1) {
		const code = input.charCodeAt(i);
		const ch = input[i]!;
		if (isAsciiWhitespace(code) || (code >= 0x80 && /\s/.test(ch))) {
			if (out.length > 0) pendingSpace = true;
			continue;
		}
		if (pendingSpace) {
			if (out.length + 1 >= MAX_SNIPPET_LENGTH) break;
			out += " ";
			pendingSpace = false;
		}
		out += ch;
	}
	return out;
}

/**
 * Extracts a short plain-text snippet from HTML in strictly linear, bounded time.
 * Avoids regexes like `/<style\b[\s\S]*?<\/style[^>]*>/gi` and `/<[^>]+>/g`, which degrade to
 * O(n^2) on inputs with many unclosed `<style`, `<script`, or `<` sequences.
 */
function htmlToSnippet(html: string): string {
	const truncated = html.length > MAX_SNIPPET_SCAN_CHARS;
	const slice = truncated ? html.slice(0, MAX_SNIPPET_SCAN_CHARS) : html;
	const closeStyleRe = /<\/style(?=[\t\n\f\r />])/gi;
	const closeScriptRe = /<\/script(?=[\t\n\f\r />])/gi;
	let out = "";
	let pendingSpace = false;
	let noMoreGt = false;
	let i = 0;

	while (i < slice.length && out.length < MAX_SNIPPET_LENGTH) {
		const code = slice.charCodeAt(i);
		if (code === 60 /* < */) {
			if (i + 1 === slice.length && truncated) break;
			const next = slice.charCodeAt(i + 1);
			if (next === 33 /* ! */ && slice.charCodeAt(i + 2) === 45 /* - */ && slice.charCodeAt(i + 3) === 45 /* - */) {
				const end = slice.indexOf("-->", i + 4);
				if (end === -1) break;
				i = end + 3;
				if (out.length > 0) pendingSpace = true;
				continue;
			}
			if ((next | 32) === 115 /* s */) {
				if (matchAsciiLower(slice, i + 1, "style") && isTagNameBoundary(slice.charCodeAt(i + 6))) {
					const end = findClosingTagEnd(slice, closeStyleRe, i + 6);
					if (end === -1) break;
					i = end;
					if (out.length > 0) pendingSpace = true;
					continue;
				}
				if (matchAsciiLower(slice, i + 1, "script") && isTagNameBoundary(slice.charCodeAt(i + 7))) {
					const end = findClosingTagEnd(slice, closeScriptRe, i + 7);
					if (end === -1) break;
					i = end;
					if (out.length > 0) pendingSpace = true;
					continue;
				}
			}
			if (!noMoreGt && isTagStartChar(next)) {
				const end = slice.indexOf(">", i + 2);
				if (end === -1) {
					noMoreGt = true;
				} else {
					i = end + 1;
					if (out.length > 0) pendingSpace = true;
					continue;
				}
			}
		}

		const ch = slice[i]!;
		i += 1;
		if (isAsciiWhitespace(code) || (code >= 0x80 && /\s/.test(ch))) {
			if (out.length > 0) pendingSpace = true;
			continue;
		}
		if (pendingSpace) {
			if (out.length + 1 >= MAX_SNIPPET_LENGTH) break;
			out += " ";
			pendingSpace = false;
		}
		out += ch;
	}
	return out;
}

export function makeSnippet(text?: string | null, html?: string | null): string {
	if (text) {
		const plain = collapseSnippetText(text);
		if (plain) return plain;
	}
	return html ? htmlToSnippet(html) : "";
}

/** Runs S3 blob deletions with bounded concurrency instead of serializing every HTTP RTT. */
async function deleteS3BlobsConcurrent(
	env: Env,
	config: AppConfig,
	items: { id: string; storage_kind: string; storage_key: string | null }[],
	concurrency = 6,
): Promise<void> {
	for (let i = 0; i < items.length; i += concurrency) {
		await Promise.all(items.slice(i, i + concurrency).map((item) => deleteRawBlob(env, config, item)));
	}
}

/**
 * Deletes a batch of mailbox messages and their stored blobs (R2 in one delete call, S3 within
 * subrequest budget with bounded concurrency, and D1 blobs + metadata in grouped IN (...) batches).
 */
export async function deleteMailboxMessages(
	env: Env,
	config: AppConfig,
	items: { id: string; storage_kind: string; storage_key: string | null }[],
	s3Budget = config.workersPlan === "free" ? 25 : 400,
): Promise<{ deletedIds: string[]; s3Remaining: number }> {
	if (!items.length) return { deletedIds: [], s3Remaining: s3Budget };
	const deletedIds: string[] = [];
	const deletedSet = new Set<string>();
	const s3Items: { id: string; storage_kind: string; storage_key: string | null }[] = [];
	let remainingS3 = s3Budget;
	for (const item of items) {
		if (item.storage_kind === "s3" && item.storage_key) {
			// The others cost no request each: they do not wait for tomorrow behind this one.
			if (remainingS3 <= 0) continue;
			remainingS3 -= 1;
			s3Items.push(item);
		}
		deletedIds.push(item.id);
		deletedSet.add(item.id);
	}
	if (!deletedIds.length) return { deletedIds, s3Remaining: remainingS3 };
	if (s3Items.length) await deleteS3BlobsConcurrent(env, config, s3Items);
	const r2Keys = items
		.filter((item) => deletedSet.has(item.id) && item.storage_kind === "r2" && item.storage_key)
		.map((item) => item.storage_key!);
	if (r2Keys.length && env.MAILBOX_BUCKET) {
		await env.MAILBOX_BUCKET.delete(r2Keys.length === 1 ? r2Keys[0]! : r2Keys).catch(() => console.warn("Left behind in R2, could not be deleted:", r2Keys.join(" ")));
	}
	for (let k = 0; k < deletedIds.length; k += 500) {
		const ids = JSON.stringify(deletedIds.slice(k, k + 500));
		await env.DB.batch([
			env.DB.prepare("DELETE FROM mailbox_blobs WHERE message_id IN (SELECT value FROM json_each(?))").bind(ids),
			env.DB.prepare("DELETE FROM mailbox_messages WHERE id IN (SELECT value FROM json_each(?))").bind(ids),
		]);
	}
	return { deletedIds, s3Remaining: remainingS3 };
}

/** Deletes S3, R2, and D1 blobs for rows already atomically removed from `mailbox_messages`. */
async function deleteClaimedBlobs(
	env: Env,
	config: AppConfig,
	claimed: { id: string; storage_kind: string; storage_key: string | null }[],
	s3Budget: number,
): Promise<{ deletedIds: string[]; s3Remaining: number }> {
	if (!claimed.length) return { deletedIds: [], s3Remaining: s3Budget };
	const s3Items = claimed.filter((row) => row.storage_kind === "s3" && row.storage_key);
	if (s3Items.length) await deleteS3BlobsConcurrent(env, config, s3Items);
	const r2Keys = claimed.filter((row) => row.storage_kind === "r2" && row.storage_key).map((row) => row.storage_key!);
	if (r2Keys.length && env.MAILBOX_BUCKET) {
		await env.MAILBOX_BUCKET.delete(r2Keys.length === 1 ? r2Keys[0]! : r2Keys).catch(() => console.warn("Left behind in R2, could not be deleted:", r2Keys.join(" ")));
	}
	const deletedIds = claimed.map((row) => row.id);
	for (let k = 0; k < deletedIds.length; k += 500) {
		await env.DB.prepare("DELETE FROM mailbox_blobs WHERE message_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(deletedIds.slice(k, k + 500))).run();
	}
	return { deletedIds, s3Remaining: Math.max(0, s3Budget - s3Items.length) };
}

/**
 * Atomically claims candidate rows in grouped batches (500 IDs per `DELETE ... WHERE ... RETURNING`
 * statement) so folder/flag/expiry predicates are enforced atomically without per-row D1 overhead,
 * then removes their S3/R2/D1 blobs.
 */
export async function claimAndDeleteGrouped<
	C extends { id: string; storage_kind: string; storage_key: string | null },
	R extends { id: string; storage_kind: string; storage_key: string | null } = { id: string; storage_kind: string; storage_key: string | null },
>(
	env: Env,
	config: AppConfig,
	candidates: C[],
	makeGroupedDelete: (idsJson: string) => D1PreparedStatement,
	s3Budget = config.workersPlan === "free" ? 25 : 400,
): Promise<{ claimed: R[]; deletedIds: string[]; s3Remaining: number }> {
	if (!candidates.length) return { claimed: [], deletedIds: [], s3Remaining: s3Budget };
	const claimableIds: string[] = [];
	let remainingS3 = s3Budget;
	for (const item of candidates) {
		if (item.storage_kind === "s3" && item.storage_key) {
			if (remainingS3 <= 0) continue;
			remainingS3 -= 1;
		}
		claimableIds.push(item.id);
	}
	if (!claimableIds.length) return { claimed: [], deletedIds: [], s3Remaining: remainingS3 };
	const claimed: R[] = [];
	for (let k = 0; k < claimableIds.length; k += 500) {
		const res = await makeGroupedDelete(JSON.stringify(claimableIds.slice(k, k + 500))).all<R>();
		for (const row of res.results) claimed.push(row);
	}
	const { deletedIds, s3Remaining } = await deleteClaimedBlobs(env, config, claimed, s3Budget);
	return { claimed, deletedIds, s3Remaining };
}

/**
 * Atomically claims rows in D1 via caller-supplied `DELETE ... RETURNING` statements (closing
 * folder/flag/expiry TOCTOU), respecting the S3 subrequest budget before claiming S3 rows, then
 * removes their S3/R2/D1 blobs.
 */
export async function claimAndDeleteMailboxMessages<
	C extends { storage_kind: string; storage_key: string | null },
	R extends { id: string; storage_kind: string; storage_key: string | null } = { id: string; storage_kind: string; storage_key: string | null },
>(
	env: Env,
	config: AppConfig,
	candidates: C[],
	makeDelete: (candidate: C) => D1PreparedStatement,
	s3Budget = config.workersPlan === "free" ? 25 : 400,
): Promise<{ claimed: R[]; deletedIds: string[]; s3Remaining: number }> {
	if (!candidates.length) return { claimed: [], deletedIds: [], s3Remaining: s3Budget };
	const claimable: C[] = [];
	let remainingS3 = s3Budget;
	for (const item of candidates) {
		if (item.storage_kind === "s3" && item.storage_key) {
			if (remainingS3 <= 0) continue;
			remainingS3 -= 1;
		}
		claimable.push(item);
	}
	if (!claimable.length) return { claimed: [], deletedIds: [], s3Remaining: remainingS3 };
	const claimed: R[] = [];
	for (let i = 0; i < claimable.length; i += 100) {
		const chunk = claimable.slice(i, i + 100);
		const results = await env.DB.batch<R>(chunk.map(makeDelete));
		for (const res of results) {
			const row = res.results[0];
			if (row) claimed.push(row);
		}
	}
	const { deletedIds, s3Remaining } = await deleteClaimedBlobs(env, config, claimed, s3Budget);
	return { claimed, deletedIds, s3Remaining };
}

/**
 * Atomically deletes only messages that are still in their expected folder (closing folder TOCTOU),
 * then removes their D1/R2/S3 blobs. Respects the S3 subrequest budget before claiming S3 rows.
 */
export async function deleteMailboxMessagesInFolder(
	env: Env,
	config: AppConfig,
	items: { id: string; folder: MailboxFolder }[],
	s3Budget = config.workersPlan === "free" ? 25 : 400,
): Promise<{ deletedIds: string[]; s3Remaining: number }> {
	if (!items.length) return { deletedIds: [], s3Remaining: s3Budget };
	const { results: meta } = await env.DB.prepare(
		"SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify(items.map((item) => item.id)))
		.all<{ id: string; storage_kind: string; storage_key: string | null }>();
	const byId = new Map(meta.map((row) => [row.id, row]));
	const candidates = items.flatMap((item) => {
		const row = byId.get(item.id);
		return row ? [{ ...row, folder: item.folder }] : [];
	});
	const { deletedIds, s3Remaining } = await claimAndDeleteMailboxMessages(
		env,
		config,
		candidates,
		(item) =>
			env.DB
				.prepare("DELETE FROM mailbox_messages WHERE id = ? AND folder = ? RETURNING id, storage_kind, storage_key")
				.bind(item.id, item.folder),
		s3Budget,
	);
	return { deletedIds, s3Remaining };
}

/**
 * Deletes the stored mail of aliases that were deleted for good. With them gone nothing leads back to it, so
 * all of it first goes to Trash as long overdue: what one request cannot delete, the daily cleanup does.
 */
export async function deleteAliasMailboxMessages(env: Env, config: AppConfig, addresses: string[]): Promise<number> {
	if (!addresses.length) return 0;
	const db = env.DB;
	const list = JSON.stringify(addresses);
	await db.batch([
		db.prepare("INSERT INTO mailbox_uid_state (folder, uidvalidity, uidnext) VALUES ('Trash', ?, 1) ON CONFLICT (folder) DO NOTHING").bind(now()),
		db
			.prepare(
				`UPDATE mailbox_messages SET folder = 'Trash', updated_at = 0, uid = moved.uid
				 FROM (SELECT m.id, s.uidnext - 1 + ROW_NUMBER() OVER (ORDER BY m.created_at, m.id) AS uid
				       FROM mailbox_messages m JOIN mailbox_uid_state s ON s.folder = 'Trash'
				       WHERE m.alias_address IN (SELECT value FROM json_each(?))) AS moved
				 WHERE mailbox_messages.id = moved.id`,
			)
			.bind(list),
		db.prepare("UPDATE mailbox_uid_state SET uidnext = MAX(uidnext, (SELECT COALESCE(MAX(uid), 0) + 1 FROM mailbox_messages WHERE folder = 'Trash')) WHERE folder = 'Trash'"),
	]);
	const BATCH = 500;
	const free = config.workersPlan === "free";
	let s3Budget = free ? 25 : 400;
	let deleted = 0;
	try {
		for (let batch = 0; batch < (free ? 3 : 20); batch += 1) {
			const { results } = await db
				.prepare("SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE alias_address IN (SELECT value FROM json_each(?)) LIMIT ?")
				.bind(list, BATCH)
				.all<{ id: string; storage_kind: string; storage_key: string | null }>();
			const res = await deleteMailboxMessages(env, config, results, s3Budget);
			s3Budget = res.s3Remaining;
			deleted += res.deletedIds.length;
			if (res.deletedIds.length < results.length || results.length < BATCH) break;
		}
	} catch (error) {
		// The aliases are gone already, and the cleanup sees to the rest: not a failure of what was asked for.
		console.warn("Stored mail of deleted aliases is left to the daily cleanup:", error instanceof Error ? error.message : error);
	}
	return deleted;
}

/** The most messages deleted to make room for one. */
const MAX_EVICTED = 500;

/**
 * Enforces mailboxQuotaMb before inserting a new blob: either evicts the oldest messages (Trash
 * first, then Skipped, then Failed, then the rest) or refuses blob storage. A message for Skipped,
 * Failed or Trash only evicts from Trash and Skipped, so mail that was refused or could not be
 * delivered (which a stranger can bring about) cannot push out mail the owner kept.
 */
async function enforceQuota(env: Env, config: AppConfig, settings: Settings, folder: MailboxFolder, incomingBytes: number): Promise<boolean> {
	const quotaBytes = settings.mailboxQuotaMb * 1024 * 1024;
	if (quotaBytes <= 0) return true;
	const totalRow = await env.DB.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM mailbox_messages WHERE storage_kind != 'headers_only'").first<{ total: number }>();
	const total = Number(totalRow?.total ?? 0);
	let current = total;
	if (current + incomingBytes <= quotaBytes) return true;
	if (settings.mailboxQuotaPolicy === "stop_storing") return false;
	// It would not fit in an empty mailbox either: evict nothing for it.
	if (incomingBytes > quotaBytes) return false;

	// Query eviction folders in priority order so SQLite streams straight from mailbox_messages_evict_idx
	// instead of sorting the entire mailbox with ORDER BY CASE folder ...
	const disposableOnly = folder === "Skipped" || folder === "Failed" || folder === "Trash";
	const foldersToScan: MailboxFolder[] = disposableOnly ? ["Trash", "Skipped"] : ["Trash", "Skipped", "Failed", "INBOX", "Sent"];
	type Candidate = { id: string; size_bytes: number; storage_kind: string; storage_key: string | null; created_at: number };
	const batchResults = await env.DB.batch<Candidate>(
		foldersToScan.map((f) =>
			env.DB
				.prepare(
					"SELECT id, size_bytes, storage_kind, storage_key, created_at FROM mailbox_messages WHERE storage_kind != 'headers_only' AND folder = ? ORDER BY created_at ASC LIMIT ?",
				)
				.bind(f, MAX_EVICTED),
		),
	);
	// Trash, Skipped, Failed, then INBOX + Sent merged oldest-first by created_at ASC.
	const [trash = [], skipped = [], failed = [], inbox = [], sent = []] = batchResults.map((res) => res.results);
	const candidates = [...trash, ...skipped, ...failed, ...[...inbox, ...sent].sort((a, b) => a.created_at - b.created_at)];
	// Each one on S3 is a request of its own.
	const s3Budget = config.workersPlan === "free" ? 10 : 50;
	let onS3 = 0;
	const toEvict: Candidate[] = [];
	for (const candidate of candidates) {
		if (current + incomingBytes <= quotaBytes || toEvict.length >= MAX_EVICTED) break;
		if (candidate.storage_kind === "s3" && candidate.storage_key && ++onS3 > s3Budget) continue;
		toEvict.push(candidate);
		current -= Number(candidate.size_bytes ?? 0);
	}
	const fits = current + incomingBytes <= quotaBytes;
	// Not enough even so: the message is kept with its headers only, and nothing is deleted for that. Unless
	// the mailbox is over its quota already (it was lowered): then it gets there bit by bit.
	if (fits || total > quotaBytes) await deleteMailboxMessages(env, config, toEvict, s3Budget);
	return fits;
}

export type StoreMessageInput = {
	folder: MailboxFolder;
	aliasAddress?: string | null;
	forwardId?: string | null;
	fromAddress?: string;
	fromName?: string | null;
	toAddress?: string;
	subject?: string;
	snippet?: string;
	reason?: string | null;
	reasonDetail?: string | null;
	flags?: string[];
	raw?: Uint8Array | ArrayBuffer | null;
	/** The header section and size of a message of which no more is kept (for a copy of it, without `raw`). */
	rawHeaders?: string | null;
	sizeBytes?: number;
	parsed?: Email | null;
	/** Skip PostalMime parsing when metadata fields are already supplied (e.g. IMAP COPY). */
	skipParse?: boolean;
};

/** Maximum raw message size this storage backend and setting can keep whole (larger messages keep headers only). */
export function maxMailboxMessageBytes(env: Env, config: AppConfig, settings: Settings): number {
	const backend = resolveStorageBackend(env, config, settings.mailboxStorageBackend);
	// On D1 fallback the blob is stored as base64 (4/3 the size, before any gzip gain), and D1 takes
	// at most 2,000,000 bytes per value: 1,400 KiB of raw mail always fits.
	return Math.min(settings.mailboxMaxMessageKb * 1024, backend === "d1" ? 1400 * 1024 : 25 * 1024 * 1024);
}

/** Stores a message in the built-in mailbox (raw blob in R2/S3/D1 if within size & quota limits, else headers_only). */
export async function storeMailboxMessage(
	env: Env,
	config: AppConfig,
	settings: Settings,
	input: StoreMessageInput,
): Promise<MailboxMessage | null> {
	if (!settings.mailboxEnabled) return null;
	const rawBytes = input.raw instanceof Uint8Array ? input.raw : input.raw ? new Uint8Array(input.raw) : null;
	const sizeBytes = rawBytes?.byteLength ?? input.sizeBytes ?? 0;

	let parsed = input.parsed ?? null;
	if (!input.skipParse && !parsed && rawBytes && sizeBytes <= 2 * 1024 * 1024) {
		try {
			parsed = await PostalMime.parse(rawBytes, { attachmentEncoding: "arraybuffer" });
		} catch {
			parsed = null;
		}
	}

	const fromAddress = (input.fromAddress || parsed?.from?.address || "").trim().toLowerCase().slice(0, 320);
	const fromName = (input.fromName ?? parsed?.from?.name ?? null)?.slice(0, 120) || null;
	const toAddress = (input.toAddress || input.aliasAddress || "").trim().toLowerCase().slice(0, 320);
	const subject = cleanSubjectLine(input.subject ?? parsed?.subject ?? "").slice(0, 500) || "(no subject)";
	const snippet = input.snippet ?? makeSnippet(parsed?.text, parsed?.html);
	const flags = validFlags(input.flags);
	const reasonDetail = input.reasonDetail?.slice(0, 1000) ?? null;

	const id = newId("mb");
	const ts = now();

	const backend = resolveStorageBackend(env, config, settings.mailboxStorageBackend);
	const maxBytes = maxMailboxMessageBytes(env, config, settings);
	let storageKind: "r2" | "s3" | "d1" | "headers_only" = "headers_only";
	let storageKey: string | null = null;
	let rawHeaders: string | null = rawBytes ? extractHeaderBlock(rawBytes) : (input.rawHeaders ?? null);
	let d1BlobStmt: D1PreparedStatement | null = null;

	if (rawBytes && sizeBytes > 0 && sizeBytes <= maxBytes) {
		try {
			const hasRoom = await enforceQuota(env, config, settings, input.folder, sizeBytes);
			if (hasRoom) {
				if (backend === "d1") {
					d1BlobStmt = (await prepareD1BlobPut(env.DB, id, rawBytes)).statement;
					storageKind = "d1";
					storageKey = null;
					rawHeaders = null;
				} else {
					const stored = await putRawBlob(env, config, settings.mailboxStorageBackend, id, rawBytes);
					storageKind = stored.storageKind;
					storageKey = stored.storageKey;
					rawHeaders = null;
				}
			}
		} catch (error) {
			const msg = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").slice(0, 200);
			console.warn("Mailbox raw blob storage failed, kept headers_only:", id, msg);
			storageKind = "headers_only";
			storageKey = null;
			d1BlobStmt = null;
		}
	}

	// Only now: storing the message can take seconds, and one that came later would be listed first. A mail app
	// that has seen its UID never asks for a lower one again.
	const { uid } = await nextFolderUid(env.DB, input.folder).catch(async (error) => {
		if (storageKey) await deleteRawBlob(env, config, { id, storage_kind: storageKind, storage_key: storageKey }).catch(() => undefined);
		throw error;
	});

	const insertMsg = (kind: typeof storageKind, key: string | null, headers: string | null) =>
		env.DB
			.prepare(
				`INSERT INTO mailbox_messages (id, folder, uid, alias_address, forward_id, from_address, from_name, to_address, subject, snippet, reason, reason_detail, flags, size_bytes, storage_kind, storage_key, raw_headers, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				id,
				input.folder,
				uid,
				input.aliasAddress ?? null,
				input.forwardId ?? null,
				fromAddress,
				fromName,
				toAddress,
				subject,
				snippet,
				input.reason ?? null,
				reasonDetail,
				JSON.stringify(flags),
				sizeBytes,
				kind,
				key,
				headers,
				ts,
				ts,
			);

	if (d1BlobStmt) {
		try {
			// Insert metadata and D1 blob together in one round trip (metadata first so FK passes).
			await env.DB.batch([insertMsg("d1", null, null), d1BlobStmt]);
		} catch (error) {
			const msg = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").slice(0, 200);
			console.warn("Mailbox D1 blob storage failed, kept headers_only:", id, msg);
			storageKind = "headers_only";
			storageKey = null;
			rawHeaders = rawBytes ? extractHeaderBlock(rawBytes) : null;
			await insertMsg("headers_only", null, rawHeaders).run();
		}
	} else {
		try {
			await insertMsg(storageKind, storageKey, rawHeaders).run();
		} catch (error) {
			if (storageKey && (storageKind === "r2" || storageKind === "s3")) {
				await deleteRawBlob(env, config, { id, storage_kind: storageKind, storage_key: storageKey }).catch(() => undefined);
			}
			throw error;
		}
	}

	return {
		id,
		folder: input.folder,
		uid,
		alias_address: input.aliasAddress ?? null,
		forward_id: input.forwardId ?? null,
		from_address: fromAddress,
		from_name: fromName,
		to_address: toAddress,
		subject,
		snippet,
		reason: input.reason ?? null,
		reason_detail: reasonDetail,
		flags,
		size_bytes: sizeBytes,
		storage_kind: storageKind,
		storage_key: storageKey,
		raw_headers: rawHeaders,
		created_at: ts,
		updated_at: ts,
	};
}

export async function getMailboxMessage(db: D1Database, id: string): Promise<MailboxMessage | null> {
	const row = await db.prepare("SELECT * FROM mailbox_messages WHERE id = ?").bind(id).first<MailboxMessageRow>();
	return row ? hydrate(row) : null;
}

export async function getMailboxMessageByForwardId(db: D1Database, forwardId: string): Promise<MailboxMessage | null> {
	const row = await db
		.prepare("SELECT * FROM mailbox_messages WHERE forward_id = ? ORDER BY created_at DESC LIMIT 1")
		.bind(forwardId)
		.first<MailboxMessageRow>();
	return row ? hydrate(row) : null;
}

export async function readMailboxRaw(env: Env, config: AppConfig, msg: Pick<MailboxMessageRow, "id" | "storage_kind" | "storage_key">): Promise<Uint8Array | null> {
	return getRawBlob(env, config, msg);
}

/** Streaming read for raw `.eml` downloads (avoids buffering multi-MB blobs in Worker memory). */
export async function readMailboxRawBody(
	env: Env,
	config: AppConfig,
	msg: Pick<MailboxMessageRow, "id" | "storage_kind" | "storage_key">,
): Promise<ReadableStream<Uint8Array> | Uint8Array | null> {
	return getRawBlobBody(env, config, msg);
}

export type MailboxFolderStats = Record<MailboxFolder, { total: number; unread: number }>;

/** With `only`, the other folders stay at 0 and their messages are not read. */
export async function folderStats(db: D1Database, only?: MailboxFolder): Promise<MailboxFolderStats> {
	const { results } = await db
		.prepare(`SELECT folder, COUNT(*) AS total, SUM(CASE WHEN flags NOT LIKE '%"\\\\Seen"%' THEN 1 ELSE 0 END) AS unread FROM mailbox_messages ${only ? "WHERE folder = ?" : ""} GROUP BY folder`)
		.bind(...(only ? [only] : []))
		.all<{ folder: string; total: number; unread: number }>();
	const stats: MailboxFolderStats = {
		INBOX: { total: 0, unread: 0 },
		Skipped: { total: 0, unread: 0 },
		Failed: { total: 0, unread: 0 },
		Sent: { total: 0, unread: 0 },
		Trash: { total: 0, unread: 0 },
	};
	for (const row of results) {
		if (isMailboxFolder(row.folder)) {
			stats[row.folder] = { total: Number(row.total ?? 0), unread: Number(row.unread ?? 0) };
		}
	}
	return stats;
}

export async function listMailboxMessages(
	db: D1Database,
	/** `withoutSnippet` keeps the search out of the messages' text. */
	query: { folder?: MailboxFolder | "all"; search?: string; unreadOnly?: boolean; withoutSnippet?: boolean; limit: number; offset: number },
): Promise<{ messages: MailboxMessage[]; total: number }> {
	const where: string[] = [];
	const params: unknown[] = [];
	if (query.folder && query.folder !== "all") {
		where.push("folder = ?");
		params.push(query.folder);
	} else {
		where.push("folder != 'Trash'");
	}
	if (query.unreadOnly) where.push("flags NOT LIKE '%\"\\\\Seen\"%'");
	// Mailflare-inspired structured search: from:, to:, subject:, reason:, is:unread, is:read, is:starred, plus free-text terms.
	if (query.search?.trim()) {
		const tokens = query.search.trim().slice(0, 200).match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
		for (const rawToken of tokens.slice(0, 10)) {
			// Also inside a term: subject:"two words".
			const token = rawToken.replace(/"/g, "");
			if (!token) continue;
			const lower = token.toLowerCase();
			if (lower === "is:unread") {
				where.push("flags NOT LIKE '%\"\\\\Seen\"%'");
				continue;
			}
			if (lower === "is:read") {
				where.push("flags LIKE '%\"\\\\Seen\"%'");
				continue;
			}
			if (lower === "is:starred" || lower === "is:flagged") {
				where.push("flags LIKE '%\"\\\\Flagged\"%'");
				continue;
			}
			const colon = lower.indexOf(":");
			if (colon > 0) {
				const key = lower.slice(0, colon);
				const val = lower.slice(colon + 1);
				if (val && (key === "from" || key === "to" || key === "subject" || key === "reason" || key === "alias")) {
					const like = likePattern(val);
					const col =
						key === "from"
							? "lower(from_address)"
							: key === "to"
								? "lower(to_address)"
								: key === "alias"
									? "lower(COALESCE(alias_address, ''))"
									: key === "reason"
										? "lower(COALESCE(reason, '') || ' ' || COALESCE(reason_detail, ''))"
										: "lower(subject)";
					where.push(`${col} LIKE ? ESCAPE '!'`);
					params.push(like);
					continue;
				}
			}
			const like = likePattern(token);
			where.push(
				`(lower(subject) LIKE ? ESCAPE '!' OR lower(from_address) LIKE ? ESCAPE '!' OR lower(COALESCE(alias_address, '')) LIKE ? ESCAPE '!' OR lower(COALESCE(reason_detail, '')) LIKE ? ESCAPE '!'${query.withoutSnippet ? "" : " OR lower(snippet) LIKE ? ESCAPE '!'"})`,
			);
			params.push(like, like, like, like);
			if (!query.withoutSnippet) params.push(like);
		}
	}
	const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
	const snippetCol = query.withoutSnippet ? "'' AS snippet" : "snippet";
	const [rowsRes, countRes] = await db.batch([
		db
			.prepare(
				`SELECT id, folder, uid, alias_address, forward_id, from_address, from_name, to_address, subject, ${snippetCol}, reason, reason_detail, flags, size_bytes, storage_kind, storage_key, NULL AS raw_headers, created_at, updated_at
				 FROM mailbox_messages ${clause} ORDER BY created_at DESC, uid DESC LIMIT ? OFFSET ?`,
			)
			.bind(...params, query.limit, query.offset),
		db.prepare(`SELECT COUNT(*) AS total FROM mailbox_messages ${clause}`).bind(...params),
	]);
	return {
		messages: ((rowsRes?.results ?? []) as MailboxMessageRow[]).map(hydrate),
		total: Number((countRes?.results?.[0] as { total?: number } | undefined)?.total ?? 0),
	};
}

/** Permanently deletes all messages in a folder (e.g. Trash or Skipped), cleaning up blobs. */
export async function emptyMailboxFolder(env: Env, config: AppConfig, folder: MailboxFolder): Promise<number> {
	// Batched so a large folder is emptied completely, within one request's limits: R2 objects go in
	// one delete call per batch, D1 rows in grouped statements (at most 100 bound values each), and
	// S3 objects (one request each) up to a budget. Whatever is left is emptied by the next press.
	const BATCH = 500;
	const free = config.workersPlan === "free";
	const maxBatches = free ? 2 : 20;
	let s3Budget = free ? 30 : 800;
	let deleted = 0;
	for (let batch = 0; batch < maxBatches; batch += 1) {
		const { results } = await env.DB.prepare("SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE folder = ? LIMIT ?")
			.bind(folder, BATCH)
			.all<{ id: string; storage_kind: string; storage_key: string | null }>();
		if (!results.length) break;
		// Atomically require messages to still be in `folder` in one grouped DELETE so concurrent moves are safe.
		const res = await claimAndDeleteGrouped(
			env,
			config,
			results,
			(idsJson) =>
				env.DB
					.prepare("DELETE FROM mailbox_messages WHERE folder = ? AND id IN (SELECT value FROM json_each(?)) RETURNING id, storage_kind, storage_key")
					.bind(folder, idsJson),
			s3Budget,
		);
		s3Budget = res.s3Remaining;
		deleted += res.deletedIds.length;
		if (res.deletedIds.length < results.length || results.length < BATCH) break;
	}
	return deleted;
}

export async function updateMailboxFlags(
	db: D1Database,
	id: string,
	opts: { add?: string[]; remove?: string[]; set?: string[] },
	existingMsg?: MailboxMessage | null,
): Promise<MailboxMessage | null> {
	const existing = existingMsg ?? (await getMailboxMessage(db, id));
	if (!existing) return null;
	const flagSet = new Set(opts.set ? validFlags(opts.set) : existing.flags);
	for (const f of validFlags(opts.add)) flagSet.add(f);
	for (const f of opts.remove ?? []) flagSet.delete(f);
	const next = [...flagSet];
	await db.prepare("UPDATE mailbox_messages SET flags = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(next), now(), id).run();
	return { ...existing, flags: next };
}

/** Moves a message to another folder and assigns a fresh UID in the target folder (RFC 3501 compliant). */
export async function moveMailboxMessage(db: D1Database, id: string, targetFolder: MailboxFolder): Promise<MailboxMessage | null> {
	const existing = await getMailboxMessage(db, id);
	if (!existing) return null;
	if (existing.folder === targetFolder) return existing;
	const { uid } = await nextFolderUid(db, targetFolder);
	const ts = now();
	await db.prepare("UPDATE mailbox_messages SET folder = ?, uid = ?, updated_at = ? WHERE id = ?").bind(targetFolder, uid, ts, id).run();
	return { ...existing, folder: targetFolder, uid, updated_at: ts };
}

/** Moves several messages at once, each only if it is still in the folder given with it. Returns those that moved. */
export async function moveMailboxMessages<T extends { id: string; folder: MailboxFolder }>(db: D1Database, messages: T[], targetFolder: MailboxFolder): Promise<T[]> {
	const moving = messages.filter((message) => message.folder !== targetFolder);
	if (!moving.length) return [];
	// Makes the folder's counter on first use. UIDs left over by messages that did not move stay unused.
	await folderUidState(db, targetFolder);
	const first = await db.prepare("UPDATE mailbox_uid_state SET uidnext = uidnext + ?1 WHERE folder = ?2 RETURNING uidnext - ?1 AS uid").bind(moving.length, targetFolder).first<{ uid: number }>();
	if (!first) throw new Error("The folder has no UID state.");
	const ts = now();
	const results = await db.batch(moving.map((message, index) => db.prepare("UPDATE mailbox_messages SET folder = ?, uid = ?, updated_at = ? WHERE id = ? AND folder = ?").bind(targetFolder, Number(first.uid) + index, ts, message.id, message.folder)));
	return moving.filter((_, index) => results[index]!.meta.changes > 0);
}

export async function deleteMailboxMessage(env: Env, config: AppConfig, id: string): Promise<boolean> {
	const existing = await env.DB.prepare("SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE id = ?")
		.bind(id)
		.first<{ id: string; storage_kind: string; storage_key: string | null }>();
	if (!existing) return false;
	if (existing.storage_kind === "d1") {
		const [, deleted] = await env.DB.batch([
			env.DB.prepare("DELETE FROM mailbox_blobs WHERE message_id = ?").bind(id),
			env.DB.prepare("DELETE FROM mailbox_messages WHERE id = ?").bind(id),
		]);
		return (deleted?.meta.changes ?? 0) > 0;
	}
	await deleteRawBlob(env, config, existing);
	const result = await env.DB.prepare("DELETE FROM mailbox_messages WHERE id = ?").bind(id).run();
	return (result.meta.changes ?? 0) > 0;
}

/** Expired messages looked up at a time, and how often a run does so: on the Free plan a Worker may ask D1 only so much. */
const CLEANUP_BATCH = 200;
const CLEANUP_ROUNDS = { free: 2, paid: 25 };

/** Daily cleanup of expired mailbox messages and old Trash items, the oldest first. */
export async function cleanupMailbox(env: Env, config: AppConfig, settings: Settings, at = now()): Promise<number> {
	type Expired = { id: string; storage_kind: string; storage_key: string | null };
	// Trash is always purged after 30 days (or retentionDays if shorter).
	const trashDays = settings.mailboxRetentionDays > 0 ? Math.min(settings.mailboxRetentionDays, 30) : 30;
	const trashCutoff = at - trashDays * 86400;
	const free = config.workersPlan === "free";
	let s3Budget = free ? 25 : 200;
	let removed = 0;
	const retentionCutoff = settings.mailboxRetentionDays > 0 ? at - settings.mailboxRetentionDays * 86400 : null;
	for (let round = 0; round < CLEANUP_ROUNDS[free ? "free" : "paid"]; round += 1) {
		const queries = [
			env.DB.prepare("SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE folder = 'Trash' AND updated_at < ? ORDER BY updated_at LIMIT ?").bind(trashCutoff, CLEANUP_BATCH),
		];
		if (retentionCutoff !== null) {
			queries.push(env.DB.prepare("SELECT id, storage_kind, storage_key FROM mailbox_messages WHERE created_at < ? ORDER BY created_at LIMIT ?").bind(retentionCutoff, CLEANUP_BATCH));
		}
		const found = await env.DB.batch<Expired>(queries);
		const retentionRows = found[1]?.results ?? [];
		const retentionIds = new Set(retentionRows.map((row) => row.id));
		const trashRows = (found[0]?.results ?? []).filter((row) => !retentionIds.has(row.id));
		let roundDeleted = 0;
		if (trashRows.length) {
			const res = await claimAndDeleteGrouped(
				env,
				config,
				trashRows,
				(idsJson) =>
					env.DB
						.prepare("DELETE FROM mailbox_messages WHERE folder = 'Trash' AND updated_at < ? AND id IN (SELECT value FROM json_each(?)) RETURNING id, storage_kind, storage_key")
						.bind(trashCutoff, idsJson),
				s3Budget,
			);
			s3Budget = res.s3Remaining;
			roundDeleted += res.deletedIds.length;
		}
		if (retentionRows.length && retentionCutoff !== null) {
			const res = await claimAndDeleteGrouped(
				env,
				config,
				retentionRows,
				(idsJson) =>
					env.DB
						.prepare("DELETE FROM mailbox_messages WHERE created_at < ? AND id IN (SELECT value FROM json_each(?)) RETURNING id, storage_kind, storage_key")
						.bind(retentionCutoff, idsJson),
				s3Budget,
			);
			s3Budget = res.s3Remaining;
			roundDeleted += res.deletedIds.length;
		}
		removed += roundDeleted;
		// The next round would find the same again when nothing went, and nothing when no list was full.
		if (!roundDeleted || found.every(({ results }) => results.length < CLEANUP_BATCH)) break;
	}
	return removed;
}
