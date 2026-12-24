/**
 * Mail Gateway API (/mail-api/v1) for IMAP / POP3 / SMTP access.
 *
 * Cloudflare Workers cannot listen on raw TCP ports 143/993/110/995/465/587, so standard mail
 * clients connect to the stateless companion Bridge (`bridge/`), which authenticates each session
 * against this HTTPS API using scoped Mail App Passwords (`afm_...`).
 */
import { Hono, type Context } from "hono";
import PostalMime from "postal-mime";
import type { AppEnv } from "./auth";
import { AliasLimitError, CATCH_ALL_NOTE, ensureAlias, newId, now, SMTP_AUTO_SOURCE, type AliasRow } from "./db";
import { base64ToBytes, bytesToBase64 } from "./crypto";
import { domainRowStatement, type DomainRow } from "./domain-settings";
import { cleanAttachment, cleanDisplayName, cleanSubjectLine, domainOf, extractEmail, normalizeEmail, parseMessageIds } from "./format";
import {
	allFolderUidStates,
	claimAndDeleteGrouped,
	claimAndDeleteMailboxMessages,
	deleteMailboxMessage,
	folderStats,
	folderUidState,
	getMailboxMessage,
	isMailboxFolder,
	MAILBOX_FOLDERS,
	moveMailboxMessage,
	moveMailboxMessages,
	parseFlags,
	readMailboxRaw,
	readMailboxRawBody,
	storeMailboxMessage,
	updateMailboxFlags,
	validFlags,
	type MailboxFolder,
	type MailboxMessage,
} from "./mailbox";
import { mailflareReady } from "./config";
import { mailflareConfig, sendViaMailflare } from "./mailflare";
import { parseMailCredentials, verifyMailPassword, type MailPasswordRow, type MailProtocol } from "./mail-passwords";
import { OUTBOUND_ATTACHMENT_LIMITS, sendOutbound, unsendableAttachments, type OutboundAttachment } from "./outbound";
import { activeRules, evaluateRules, recordRuleApplications } from "./rules";
import { clientKey } from "./ratelimit";
import { loadSettings, type Settings } from "./settings";
import { headerBytes, readLimited, readTextLimited } from "./streams";

const MAX_GATEWAY_RAW_BYTES = 10 * 1024 * 1024;
const MAX_GATEWAY_JSON_BODY_BYTES = Math.ceil((MAX_GATEWAY_RAW_BYTES * 4) / 3) + 64 * 1024;
const MAX_GATEWAY_CONTROL_JSON_BYTES = 16 * 1024;
const MAX_SMTP_RECIPIENTS = 20;

const SPECIAL_USE: Record<MailboxFolder, string | null> = {
	INBOX: null,
	Skipped: "\\Junk",
	Failed: "\\Flagged",
	Sent: "\\Sent",
	Trash: "\\Trash",
};

type GatewayEnv = AppEnv & {
	Variables: AppEnv["Variables"] & {
		mailCred: MailPasswordRow;
		mailSettings: Settings;
	};
};

async function readGatewayJson<T>(
	c: Context<GatewayEnv>,
	maxBytes: number,
): Promise<{ ok: true; data: T } | { ok: false; status: 400 | 413; error: string }> {
	const text = await readTextLimited(c.req.raw, maxBytes);
	if (text === null) return { ok: false, status: 413, error: "Request body too large" };
	try {
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, status: 400, error: "Invalid JSON" };
		return { ok: true, data: parsed as T };
	} catch {
		return { ok: false, status: 400, error: "Invalid JSON" };
	}
}

const base64ToUint8Array = base64ToBytes;

const POP3_ARCHIVED_FLAG = "$Pop3Archived";

function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
}

function sanitizeHeaderAddress(value: string): string {
	const clean = extractEmail(value);
	return clean && !/[\r\n\u0000-\u001f\u007f]/.test(clean) ? clean : "unknown@invalid";
}

function synthesizeHeadersOnlyRaw(msg: {
	from_address: string;
	from_name: string | null;
	to_address: string;
	subject: string;
	snippet: string;
	raw_headers: string | null;
	created_at: number;
}): Uint8Array {
	const cleanedRawHeaders = msg.raw_headers
		?.trim()
		.replace(/\r?\n(?:\r?\n)+/g, "\r\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
	const safeFrom = sanitizeHeaderAddress(msg.from_address);
	const safeName = msg.from_name ? sanitizeHeaderValue(msg.from_name).replace(/["\\<>]/g, "") : "";
	const safeTo = sanitizeHeaderAddress(msg.to_address);
	const safeSubject = sanitizeHeaderValue(msg.subject) || "(no subject)";
	const headerBlock =
		cleanedRawHeaders ||
		[
			`From: ${safeName ? `"${safeName}" <${safeFrom}>` : safeFrom}`,
			`To: ${safeTo}`,
			`Subject: ${safeSubject}`,
			`Date: ${new Date(msg.created_at * 1000).toUTCString()}`,
			"Content-Type: text/plain; charset=utf-8",
		].join("\r\n");
	const body = msg.snippet || "[Message body was not stored — headers only]";
	return new TextEncoder().encode(`${headerBlock}\r\n\r\n${body}\r\n`);
}

function protocolForPath(path: string): MailProtocol | null {
	if (/^(?:\/mail-api\/v1)?\/imap(?:\/|$)/.test(path)) return "imap";
	if (/^(?:\/mail-api\/v1)?\/pop3(?:\/|$)/.test(path)) return "pop3";
	if (/^(?:\/mail-api\/v1)?\/smtp(?:\/|$)/.test(path)) return "smtp";
	return null;
}

function isStatusPath(path: string): boolean {
	return /^(?:\/mail-api\/v1)?\/status\/?$/.test(path);
}

function protocolDisabledError(protocol: MailProtocol, settings: Settings): string | null {
	if (protocol === "imap" && (!settings.mailboxEnabled || !settings.imapEnabled)) return "IMAP is disabled";
	if (protocol === "pop3" && (!settings.mailboxEnabled || !settings.pop3Enabled)) return "POP3 is disabled";
	if (protocol === "smtp" && !settings.smtpEnabled) return "SMTP is disabled";
	return null;
}

function protocolPermitted(protocol: MailProtocol, cred: MailPasswordRow): boolean {
	if (protocol === "imap") return !!cred.allow_imap;
	if (protocol === "pop3") return !!cred.allow_pop3;
	return !!cred.allow_smtp;
}

export const mailGateway = new Hono<GatewayEnv>();

// Authenticate every request using Mail App Passwords + check global & per-key protocol toggles.
mailGateway.use("*", async (c, next) => {
	// clientKey buckets IPv6 per /64: the bridge's egress hosts must not dodge the limit by
	// rotating addresses within their /64.
	const ip = clientKey(c.req.header("CF-Connecting-IP"));
	const creds = parseMailCredentials(c.req.raw.headers);
	if (!creds) {
		return c.json({ error: "Authentication required" }, 401, { "WWW-Authenticate": 'Basic realm="aliasflare-mail"' });
	}
	// Use Hono's decoded routing path (c.req.path), never the raw URL pathname, so percent-encoded
	// segments like /%69map/folders cannot bypass protocol checks while still matching Hono routes.
	const protocol = protocolForPath(c.req.path);
	if (!protocol && !isStatusPath(c.req.path)) {
		// Fail closed on unknown gateway paths rather than skipping protocol checks.
		return c.json({ error: "Not found" }, 404);
	}
	const settings = c.get("settings") ?? (await loadSettings(c.env.DB));

	// Authenticate credentials before checking global protocol toggles so unauthenticated callers
	// cannot probe which protocols are enabled.
	const country = ((c.req.raw as Request & { cf?: { country?: string } }).cf?.country ?? "").toUpperCase() || null;
	const row = await verifyMailPassword(c.env.DB, creds, "status", country);
	if (!row) {
		// Failures are limited per address and username, never by locking out the address: every
		// mail app behind one bridge shares its IP, so one wrong password must not lock out the rest.
		// (Mail App Passwords are long and random, so guessing one is not the threat this guards.)
		if (c.env.LOGIN_RATE_LIMIT) {
			const { success } = await c.env.LOGIN_RATE_LIMIT.limit({ key: `mailgw:${ip}:${creds.username ?? ""}` });
			if (!success) return c.json({ error: "Too many failed attempts" }, 429);
		}
		return c.json({ error: "Invalid credentials or protocol not permitted" }, 401);
	}
	const disabledError = protocol ? protocolDisabledError(protocol, settings) : null;
	if (disabledError) {
		return c.json({ error: disabledError }, 403);
	}
	if (protocol && !protocolPermitted(protocol, row)) {
		if (c.env.LOGIN_RATE_LIMIT) {
			const { success } = await c.env.LOGIN_RATE_LIMIT.limit({ key: `mailgw:${ip}:${creds.username ?? ""}` });
			if (!success) return c.json({ error: "Too many failed attempts" }, 429);
		}
		return c.json({ error: "Invalid credentials or protocol not permitted" }, 401);
	}
	// Also rate-limit authenticated requests per credential so a leaked password cannot rapidly
	// dump the mailbox across rotating IPs.
	if (c.env.API_RATE_LIMIT) {
		const { success } = await c.env.API_RATE_LIMIT.limit({ key: `mailgw:cred:${row.id}` });
		if (!success) return c.json({ error: "Rate limit exceeded" }, 429);
	}
	c.set("mailCred", row);
	c.set("mailSettings", settings);
	c.header("Cache-Control", "no-store");
	return next();
});

// Defense in depth: bind protocol enforcement directly to each route subtree so a future mount
// path change or router quirk can never reach a protocol handler without both checks passing.
for (const protocol of ["imap", "pop3", "smtp"] as const) {
	mailGateway.use(`/${protocol}/*`, async (c, next) => {
		const disabledError = protocolDisabledError(protocol, c.get("mailSettings"));
		if (disabledError) return c.json({ error: disabledError }, 403);
		if (!protocolPermitted(protocol, c.get("mailCred"))) {
			return c.json({ error: "Invalid credentials or protocol not permitted" }, 401);
		}
		return next();
	});
}

// Status & capability discovery for the Bridge (filtered to protocols permitted for this password).
mailGateway.get("/status", async (c) => {
	const cred = c.get("mailCred");
	const settings = c.get("mailSettings");
	const imap = settings.mailboxEnabled && settings.imapEnabled && !!cred.allow_imap;
	const pop3 = settings.mailboxEnabled && settings.pop3Enabled && !!cred.allow_pop3;
	const smtp = settings.smtpEnabled && !!cred.allow_smtp;
	return c.json({
		ok: true,
		username: cred.username,
		mailboxEnabled: settings.mailboxEnabled && (!!cred.allow_imap || !!cred.allow_pop3),
		protocols: { imap, pop3, smtp },
		...(pop3 ? { pop3Folders: settings.pop3Folders, pop3DeleteAction: settings.pop3DeleteAction } : {}),
		...(smtp ? { smtpFromPolicy: settings.smtpFromPolicy, smtpRateLimitPerHour: settings.smtpRateLimitPerHour } : {}),
	});
});

// ---------- IMAP Endpoints ----------

mailGateway.get("/imap/folders", async (c) => {
	const db = c.env.DB;
	// A LIST needs the names only, and mail apps ask for it often: counting reads every message's row.
	const counted = c.req.query("counts") !== "0";
	// STATUS is about one folder, and mail apps send it for each of them.
	const asked = c.req.query("folder");
	const only = isMailboxFolder(asked) ? asked : undefined;
	const [stats, uidStates] = await Promise.all([
		counted ? folderStats(db, only) : null,
		only
			? folderUidState(db, only).then((state) => ({ [only]: state }) as Record<MailboxFolder, { uidvalidity: number; uidnext: number }>)
			: allFolderUidStates(db),
	]);
	const folders = (only ? [only] : MAILBOX_FOLDERS).map((name) => ({
		name,
		specialUse: SPECIAL_USE[name],
		uidvalidity: uidStates[name].uidvalidity,
		uidnext: uidStates[name].uidnext,
		...(stats ? { exists: stats[name].total, unseen: stats[name].unread } : {}),
	}));
	return c.json({ folders });
});

/** What an idle mail app is woken for. Counting the folder for each look would read all of it. */
mailGateway.get("/imap/folders/:folder/state", async (c) => {
	const folder = c.req.param("folder");
	if (!isMailboxFolder(folder)) return c.json({ error: "Unknown folder" }, 404);
	return c.json({ folder, ...(await folderUidState(c.env.DB, folder)) });
});

mailGateway.get("/imap/folders/:folder/messages", async (c) => {
	const folder = c.req.param("folder");
	if (!isMailboxFolder(folder)) return c.json({ error: "Unknown folder" }, 404);
	const sinceUid = Math.max(0, Math.floor(Number(c.req.query("sinceUid") ?? 0)) || 0);
	const limit = Math.min(2000, Math.max(1, Math.floor(Number(c.req.query("limit") ?? 1000)) || 1000));
	const uidState = await folderUidState(c.env.DB, folder);
	const { results } = await c.env.DB.prepare(
		`SELECT id, uid, flags, size_bytes, LENGTH(snippet) AS snippet_len, COALESCE(LENGTH(raw_headers), 0) AS raw_headers_len,
		        created_at, subject, from_address, from_name, to_address, alias_address, snippet, reason, storage_kind
		 FROM mailbox_messages WHERE folder = ? AND uid > ? ORDER BY uid ASC LIMIT ?`,
	)
		.bind(folder, sinceUid, limit)
		.all<{
			id: string;
			uid: number;
			flags: string;
			size_bytes: number;
			snippet_len: number;
			raw_headers_len: number;
			created_at: number;
			subject: string;
			from_address: string;
			from_name: string | null;
			to_address: string;
			alias_address: string | null;
			snippet: string;
			reason: string | null;
			storage_kind: string;
		}>();
	return c.json({
		folder,
		uidvalidity: uidState.uidvalidity,
		uidnext: uidState.uidnext,
		messages: results.map((row) => ({
			id: row.id,
			uid: row.uid,
			flags: parseFlags(row.flags),
			size: row.size_bytes || row.snippet_len + row.raw_headers_len,
			internalDate: new Date(row.created_at * 1000).toISOString(),
			createdAt: row.created_at,
			subject: row.subject,
			from: row.from_address,
			fromName: row.from_name,
			to: row.to_address,
			alias: row.alias_address,
			snippet: row.snippet,
			reason: row.reason,
			storageKind: row.storage_kind,
		})),
	});
});

/**
 * A message as it came, or what there is of one kept with its headers only. Null when a whole message cannot be
 * read (its store refuses, or is no longer set up): a mail app that got the short form instead would keep it
 * for the message, and over POP3 then delete the only copy.
 */
async function rawOf(c: Context<GatewayEnv>, msg: MailboxMessage): Promise<ReadableStream<Uint8Array> | Uint8Array | null> {
	return msg.storage_kind === "headers_only" ? synthesizeHeadersOnlyRaw(msg) : readMailboxRawBody(c.env, c.get("config"), msg);
}
const unreadable = (c: Context<GatewayEnv>) => c.json({ error: "The message cannot be read right now" }, 503);

mailGateway.get("/imap/messages/:id/raw", async (c) => {
	const msg = await getMailboxMessage(c.env.DB, c.req.param("id"));
	if (!msg) return c.json({ error: "Message not found" }, 404);
	const raw = await rawOf(c, msg);
	if (!raw) return unreadable(c);
	// Mail apps read the headers of a whole folder first.
	const part = c.req.query("part") === "headers" ? await headerBytes(raw) : raw;
	return c.body(part as ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>, 200, { "Content-Type": "message/rfc822" });
});

mailGateway.patch("/imap/messages/flags", async (c) => {
	const parsed = await readGatewayJson<{ ids?: string[]; add?: string[]; remove?: string[]; set?: string[] }>(c, MAX_GATEWAY_CONTROL_JSON_BYTES);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
	const body = parsed.data;
	const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((id): id is string => typeof id === "string" && id.length <= 100))].slice(0, 100) : [];
	if (!ids.length) return c.json({ error: "No message ids provided" }, 400);
	const cleanList = (arr?: unknown) => (Array.isArray(arr) ? validFlags(arr).slice(0, 32) : undefined);
	const add = cleanList(body.add);
	const remove = cleanList(body.remove);
	const set = cleanList(body.set);
	const { results } = await c.env.DB.prepare(
		"SELECT id, flags FROM mailbox_messages WHERE id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify(ids))
		.all<{ id: string; flags: string }>();
	if (!results.length) return c.json({ updated: [] });
	const ts = now();
	const updated: { id: string; flags: string[] }[] = [];
	const stmts: D1PreparedStatement[] = [];
	for (const row of results) {
		const flagSet = new Set(set ? validFlags(set) : parseFlags(row.flags));
		for (const f of validFlags(add)) flagSet.add(f);
		for (const f of remove ?? []) flagSet.delete(f);
		const next = [...flagSet];
		updated.push({ id: row.id, flags: next });
		stmts.push(c.env.DB.prepare("UPDATE mailbox_messages SET flags = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(next), ts, row.id));
	}
	await c.env.DB.batch(stmts);
	return c.json({ updated });
});

mailGateway.post("/imap/messages/move", async (c) => {
	const parsed = await readGatewayJson<{ ids?: string[]; folder?: string }>(c, MAX_GATEWAY_CONTROL_JSON_BYTES);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
	const body = parsed.data;
	if (!isMailboxFolder(body.folder)) return c.json({ error: "Invalid folder" }, 400);
	const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((id): id is string => typeof id === "string" && id.length <= 100))].slice(0, 100) : [];
	if (!ids.length) return c.json({ error: "No message ids provided" }, 400);
	const { results } = await c.env.DB.prepare(
		"SELECT id, folder FROM mailbox_messages WHERE id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify(ids))
		.all<{ id: string; folder: MailboxFolder }>();
	// In the order asked for: the messages get their new UIDs in it.
	const order = new Map(ids.map((id, index) => [id, index]));
	const valid = results.filter((row) => isMailboxFolder(row.folder)).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
	const moved = await moveMailboxMessages(c.env.DB, valid, body.folder);
	return c.json({ moved: moved.map((row) => row.id) });
});

mailGateway.patch("/imap/messages/:id/flags", async (c) => {
	const parsed = await readGatewayJson<{ add?: string[]; remove?: string[]; set?: string[] }>(c, MAX_GATEWAY_CONTROL_JSON_BYTES);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
	const body = parsed.data;
	const cleanList = (arr?: unknown) =>
		Array.isArray(arr) ? validFlags(arr).slice(0, 32) : undefined;
	const updated = await updateMailboxFlags(c.env.DB, c.req.param("id"), {
		add: cleanList(body.add),
		remove: cleanList(body.remove),
		set: cleanList(body.set),
	});
	if (!updated) return c.json({ error: "Message not found" }, 404);
	return c.json({ id: updated.id, flags: updated.flags });
});

mailGateway.post("/imap/messages/:id/move", async (c) => {
	const parsed = await readGatewayJson<{ folder?: string }>(c, MAX_GATEWAY_CONTROL_JSON_BYTES);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
	const body = parsed.data;
	if (!isMailboxFolder(body.folder)) return c.json({ error: "Invalid folder" }, 400);
	const moved = await moveMailboxMessage(c.env.DB, c.req.param("id"), body.folder);
	if (!moved) return c.json({ error: "Message not found" }, 404);
	return c.json({ id: moved.id, folder: moved.folder, uid: moved.uid });
});

/** Takes back a copy or an upload of which only the headers could be kept, so the mail app keeps its own. */
async function notKept(c: Context<GatewayEnv>, id: string) {
	await deleteMailboxMessage(c.env, c.get("config"), id);
	return c.json({ error: "[OVERQUOTA] The message is too large for the mailbox, or there is no room left" }, 507);
}

mailGateway.post("/imap/messages/:id/copy", async (c) => {
	const parsed = await readGatewayJson<{ folder?: string }>(c, MAX_GATEWAY_CONTROL_JSON_BYTES);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
	const body = parsed.data;
	if (!isMailboxFolder(body.folder)) return c.json({ error: "Invalid folder" }, 400);
	const original = await getMailboxMessage(c.env.DB, c.req.param("id"));
	if (!original) return c.json({ error: "Message not found" }, 404);
	const raw = await readMailboxRaw(c.env, c.get("config"), original);
	// Mail apps move a message by copying it and deleting the original: a copy without the body would lose it.
	const whole = original.storage_kind !== "headers_only";
	if (whole && !raw) return unreadable(c);
	const copied = await storeMailboxMessage(c.env, c.get("config"), c.get("mailSettings"), {
		folder: body.folder,
		aliasAddress: original.alias_address,
		fromAddress: original.from_address,
		fromName: original.from_name,
		toAddress: original.to_address,
		subject: original.subject,
		snippet: original.snippet,
		reason: original.reason,
		reasonDetail: original.reason_detail,
		flags: original.flags,
		raw,
		// All there is of a message kept with its headers only.
		...(whole ? {} : { rawHeaders: original.raw_headers, sizeBytes: original.size_bytes }),
		skipParse: true,
	});
	if (!copied) return c.json({ error: "Failed to copy message" }, 500);
	if (whole && copied.storage_kind === "headers_only") return notKept(c, copied.id);
	return c.json({ id: copied.id, folder: copied.folder, uid: copied.uid });
});

mailGateway.post("/imap/folders/:folder/expunge", async (c) => {
	const folder = c.req.param("folder");
	if (!isMailboxFolder(folder)) return c.json({ error: "Unknown folder" }, 404);
	const { results } = await c.env.DB.prepare(
		"SELECT id, uid, storage_kind, storage_key FROM mailbox_messages WHERE folder = ? AND flags LIKE '%\"\\\\Deleted\"%' ORDER BY uid ASC LIMIT 500",
	)
		.bind(folder)
		.all<{ id: string; uid: number; storage_kind: string; storage_key: string | null }>();
	// Atomically verify folder and \Deleted flag in one grouped DELETE so concurrent MOVE or -FLAGS (\Deleted) cannot lose mail.
	const { claimed } = await claimAndDeleteGrouped<
		{ id: string; uid: number; storage_kind: string; storage_key: string | null },
		{ id: string; uid: number; storage_kind: string; storage_key: string | null }
	>(
		c.env,
		c.get("config"),
		results,
		(idsJson) =>
			c.env.DB
				.prepare("DELETE FROM mailbox_messages WHERE folder = ? AND flags LIKE '%\"\\\\Deleted\"%' AND id IN (SELECT value FROM json_each(?)) RETURNING id, uid, storage_kind, storage_key")
				.bind(folder, idsJson),
	);
	const expunged = claimed.map((row) => row.uid);
	// The next request goes on where this one stopped: more than fit in the list, or in the requests to S3.
	return c.json({ folder, expunged, more: results.length === 500 || expunged.length < results.length });
});

mailGateway.post("/imap/folders/:folder/append", async (c) => {
	const folder = c.req.param("folder");
	if (!isMailboxFolder(folder)) return c.json({ error: "Unknown folder" }, 404);
	const contentType = (c.req.header("Content-Type") ?? "").toLowerCase();
	let rawBytes: Uint8Array | null = null;
	let flags: string[] = [];

	if (contentType.includes("application/json")) {
		const parsed = await readGatewayJson<{ raw?: string; flags?: string[] }>(c, MAX_GATEWAY_JSON_BODY_BYTES);
		if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
		const body = parsed.data;
		if (!body.raw || typeof body.raw !== "string") return c.json({ error: "Missing raw message" }, 400);
		rawBytes = base64ToUint8Array(body.raw);
		if (!rawBytes || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_GATEWAY_RAW_BYTES) return c.json({ error: "Invalid or oversized message" }, 413);
		if (Array.isArray(body.flags)) flags = validFlags(body.flags).slice(0, 32);
	} else {
		rawBytes = await readLimited(c.req.raw.body, MAX_GATEWAY_RAW_BYTES);
		if (!rawBytes || rawBytes.byteLength === 0) return c.json({ error: "Empty or oversized message" }, 413);
		const flagsHeader = c.req.header("X-Mail-Flags");
		if (flagsHeader) flags = validFlags(flagsHeader.split(/\s+/)).slice(0, 32);
	}

	const stored = await storeMailboxMessage(c.env, c.get("config"), c.get("mailSettings"), {
		folder,
		flags,
		reason: "imap_append",
		raw: rawBytes,
	});
	if (!stored) return c.json({ error: "Mailbox storage disabled" }, 403);
	if (stored.storage_kind === "headers_only") return notKept(c, stored.id);
	return c.json({ id: stored.id, folder: stored.folder, uid: stored.uid }, 201);
});

// ---------- POP3 Endpoints ----------

mailGateway.get("/pop3/messages", async (c) => {
	const settings = c.get("mailSettings");
	const folders = settings.pop3Folders.length ? settings.pop3Folders : (["INBOX"] as MailboxFolder[]);
	const placeholders = folders.map(() => "?").join(", ");
	const { results } = await c.env.DB.prepare(
		`SELECT id, folder, uid, size_bytes, LENGTH(snippet) AS snippet_len, COALESCE(LENGTH(raw_headers), 0) AS raw_headers_len, created_at FROM mailbox_messages
		 WHERE folder IN (${placeholders}) AND flags NOT LIKE '%"\\\\Deleted"%' AND flags NOT LIKE '%"$Pop3Archived"%'
		 ORDER BY created_at DESC, uid DESC LIMIT 2000`,
	)
		.bind(...folders)
		.all<{ id: string; folder: string; uid: number; size_bytes: number; snippet_len: number; raw_headers_len: number; created_at: number }>();
	// The newest, oldest first: an app that leaves its mail here would otherwise never be shown any after the first 2,000.
	return c.json({
		messages: results.reverse().map((row) => ({
			id: row.id,
			uidl: row.id,
			folder: row.folder,
			size: row.size_bytes || row.snippet_len + row.raw_headers_len,
			createdAt: row.created_at,
		})),
	});
});

/** A message POP3 may see: only in the folders Settings expose to POP3 and not already deleted or POP3-archived. */
async function pop3Message(c: Context<GatewayEnv>, id: string) {
	const msg = await getMailboxMessage(c.env.DB, id);
	const settings = c.get("mailSettings");
	const folders: readonly string[] = settings.pop3Folders.length ? settings.pop3Folders : ["INBOX"];
	return msg && folders.includes(msg.folder) && !msg.flags.includes(POP3_ARCHIVED_FLAG) && !msg.flags.includes("\\Deleted") ? msg : null;
}

mailGateway.post("/pop3/messages/delete", async (c) => {
	const parsed = await readGatewayJson<{ ids?: string[] }>(c, MAX_GATEWAY_CONTROL_JSON_BYTES);
	if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
	const ids = Array.isArray(parsed.data.ids)
		? [...new Set(parsed.data.ids.filter((id): id is string => typeof id === "string" && id.length <= 100))].slice(0, 100)
		: [];
	if (!ids.length) return c.json({ ok: true, deleted: [] });
	const settings = c.get("mailSettings");
	const folders: readonly string[] = settings.pop3Folders.length ? settings.pop3Folders : ["INBOX"];
	const { results } = await c.env.DB.prepare(
		"SELECT id, folder, flags, storage_kind, storage_key FROM mailbox_messages WHERE id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify(ids))
		.all<{ id: string; folder: MailboxFolder; flags: string; storage_kind: string; storage_key: string | null }>();
	const visible = results.filter((row) => {
		const flags = parseFlags(row.flags);
		return isMailboxFolder(row.folder) && folders.includes(row.folder) && !flags.includes(POP3_ARCHIVED_FLAG) && !flags.includes("\\Deleted");
	});
	if (!visible.length) return c.json({ ok: true, deleted: [] });
	if (settings.pop3DeleteAction === "expunge") {
		const { deletedIds } = await claimAndDeleteMailboxMessages(
			c.env,
			c.get("config"),
			visible,
			(row) =>
				c.env.DB
					.prepare("DELETE FROM mailbox_messages WHERE id = ? AND folder = ? AND flags NOT LIKE '%\"\\\\Deleted\"%' AND flags NOT LIKE '%\"$Pop3Archived\"%' RETURNING id, storage_kind, storage_key")
					.bind(row.id, row.folder),
		);
		return c.json({ ok: true, deleted: deletedIds, action: settings.pop3DeleteAction });
	}
	if (settings.pop3DeleteAction === "archive") {
		const ts = now();
		await c.env.DB.batch(
			visible.map((row) => {
				const set = new Set(parseFlags(row.flags));
				set.add("\\Seen");
				set.add(POP3_ARCHIVED_FLAG);
				return c.env.DB.prepare("UPDATE mailbox_messages SET flags = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify([...set]), ts, row.id);
			}),
		);
		return c.json({ ok: true, deleted: visible.map((row) => row.id), action: settings.pop3DeleteAction });
	}
	const moved = await moveMailboxMessages(c.env.DB, visible, "Trash");
	return c.json({ ok: true, deleted: moved.map((row) => row.id), action: settings.pop3DeleteAction });
});

mailGateway.get("/pop3/messages/:id/raw", async (c) => {
	const msg = await pop3Message(c, c.req.param("id"));
	if (!msg) return c.json({ error: "Message not found" }, 404);
	const raw = await rawOf(c, msg);
	if (!raw) return unreadable(c);
	return c.body(raw as ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>, 200, { "Content-Type": "message/rfc822" });
});

mailGateway.delete("/pop3/messages/:id", async (c) => {
	const id = c.req.param("id");
	const settings = c.get("mailSettings");
	const msg = await pop3Message(c, id);
	if (!msg) return c.json({ error: "Message not found" }, 404);
	if (settings.pop3DeleteAction === "expunge") {
		await deleteMailboxMessage(c.env, c.get("config"), id);
	} else if (settings.pop3DeleteAction === "archive") {
		await updateMailboxFlags(c.env.DB, id, { add: ["\\Seen", POP3_ARCHIVED_FLAG] });
	} else {
		await moveMailboxMessage(c.env.DB, id, "Trash");
	}
	return c.json({ ok: true, id, action: settings.pop3DeleteAction });
});

// ---------- SMTP Submission Endpoint ----------

mailGateway.post("/smtp/send", async (c) => {
	const settings = c.get("mailSettings");
	const config = c.get("config");
	const cred = c.get("mailCred");
	const db = c.env.DB;

	const jsonRes = await readGatewayJson<{ mailFrom?: string; rcptTo?: string[]; raw?: string }>(c, MAX_GATEWAY_JSON_BODY_BYTES);
	if (!jsonRes.ok) return c.json({ error: jsonRes.error }, jsonRes.status);
	const body = jsonRes.data;
	if (typeof body.mailFrom !== "string" || !Array.isArray(body.rcptTo) || typeof body.raw !== "string") {
		return c.json({ error: "Expected { mailFrom, rcptTo, raw }" }, 400);
	}
	const mailFrom = extractEmail(body.mailFrom);
	if (!mailFrom) return c.json({ error: "Invalid mailFrom address" }, 400);
	// All or none: one left out here would get nothing, while the mail app shows the message as sent.
	const recipients: string[] = [];
	for (const written of body.rcptTo) {
		const address = typeof written === "string" ? extractEmail(written) : null;
		if (!address) return c.json({ error: `Unusable recipient address: ${String(written).slice(0, 100)}` }, 400);
		if (!recipients.includes(address)) recipients.push(address);
		if (recipients.length > MAX_SMTP_RECIPIENTS) return c.json({ error: `Too many recipients: at most ${MAX_SMTP_RECIPIENTS}` }, 400);
	}
	if (!recipients.length) return c.json({ error: "No valid recipients" }, 400);

	// Decode and size-check the raw body before hitting D1.
	const rawBytes = base64ToUint8Array(body.raw);
	if (!rawBytes || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_GATEWAY_RAW_BYTES) {
		return c.json({ error: "Invalid or oversized message body" }, 413);
	}

	// Batch pre-send D1 lookups (hourly quota check, alias, domain status, daily auto-create count) in one round trip.
	const hourAgo = now() - 3600;
	const credPrefix = `[${cred.id}] `;
	const fromDomain = domainOf(mailFrom);
	const [rateRes, aliasRes, domainRes, createdTodayRes] = await db.batch([
		db
			.prepare(
				"SELECT COUNT(*) AS total, SUM(CASE WHEN substr(detail, 1, ?) = ? THEN 1 ELSE 0 END) AS by_cred FROM events WHERE kind = 'smtp_send' AND created_at > ?",
			)
			.bind(credPrefix.length, credPrefix, hourAgo),
		db.prepare("SELECT * FROM aliases WHERE address = ?").bind(mailFrom),
		domainRowStatement(db, fromDomain),
		db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE auto_source = ? AND created_at > ?").bind(SMTP_AUTO_SOURCE, now() - 86400),
	]);
	const rateRow = rateRes?.results?.[0] as { total: number; by_cred: number | null } | undefined;
	const globalLimit = Math.max(settings.smtpRateLimitPerHour * 4, 200);
	if (Number(rateRow?.by_cred ?? 0) + recipients.length > settings.smtpRateLimitPerHour || Number(rateRow?.total ?? 0) + recipients.length > globalLimit) {
		return c.json({ error: "Hourly SMTP rate limit exceeded" }, 429);
	}

	// Verify that mailFrom belongs to an active alias and active domain before auto-creating anything.
	let alias = (aliasRes?.results?.[0] as AliasRow | undefined) ?? null;
	if (alias?.deleted_at) return c.json({ error: "Alias is deleted" }, 403);
	if (alias?.forward_mode === "none") return c.json({ error: "Alias is disabled" }, 403);
	// A deactivated domain neither receives nor sends, as for replies.
	const domainRow = (domainRes?.results?.[0] as DomainRow | undefined) ?? null;
	if (domainRow && domainRow.active === 0) return c.json({ error: "This domain is deactivated" }, 403);
	if (!alias) {
		if (settings.smtpFromPolicy !== "auto_create" || !settings.aliasDomains.includes(fromDomain)) {
			return c.json({ error: "Sender must be an existing alias" }, 403);
		}
		if (!settings.autoForwardNewAliases) return c.json({ error: "Alias is disabled" }, 403);
		const createdToday = createdTodayRes?.results?.[0] as { n: number } | undefined;
		if (settings.newAliasesPerDay > 0 && Number(createdToday?.n ?? 0) >= settings.newAliasesPerDay) {
			return c.json({ error: "Daily alias creation limit exceeded" }, 429);
		}
	}

	let parsed;
	try {
		parsed = await PostalMime.parse(rawBytes, { attachmentEncoding: "arraybuffer" });
	} catch {
		return c.json({ error: "Unreadable MIME message" }, 400);
	}

	const senderAddress = alias?.address ?? mailFrom;
	const subject = cleanSubjectLine(parsed.subject).slice(0, 500) || "(no subject)";
	// The name goes into a From header: control characters, quotes and brackets are cleaned out.
	const displayName = cleanDisplayName(parsed.from?.name || alias?.name || domainRow?.from_name || settings.defaultFromName) ?? "";
	const fromHeader = displayName ? { name: displayName, email: senderAddress } : senderAddress;

	// Apply rules configured for outgoing sends/replies across every recipient so secondary
	// recipients cannot bypass a block rule, recording rule usage once per message.
	let removeAttachments = false;
	let ruleSubject: string | null = null;
	const appliedRuleIds: string[] = [];
	const sendRules = await activeRules(db, "sends");
	for (const rcpt of recipients) {
		const rules = evaluateRules(sendRules, "sends", {
			// As for mail sent through a reverse alias: a rule about someone holds in both directions.
			sender: rcpt,
			senders: [rcpt, senderAddress],
			displayFrom: displayName || null,
			subject,
			alias: senderAddress,
			aliasDescription: alias ? alias.note : CATCH_ALL_NOTE,
			recipient: rcpt,
		});
		if (rules.block) {
			await recordRuleApplications(db, rules.applied);
			return c.json({ error: `Blocked by rule: ${sanitizeHeaderValue(rules.block)}` }, 403);
		}
		if (rules.removeAttachments) removeAttachments = true;
		if (ruleSubject === null && rules.subject) ruleSubject = rules.subject;
		appliedRuleIds.push(...rules.applied);
	}
	await recordRuleApplications(db, appliedRuleIds);
	const effectiveSubject = cleanSubjectLine(ruleSubject ?? subject).slice(0, 500) || "(no subject)";

	const viaMailflare = !!(alias?.mailbox_id && mailflareReady(config));
	const rawAttachments = removeAttachments ? [] : parsed.attachments;
	const maxAttachments = viaMailflare ? 10 : Math.min(50, OUTBOUND_ATTACHMENT_LIMITS[config.outboundProvider]);
	if (rawAttachments.length > maxAttachments) {
		return c.json({ error: `Too many attachments: at most ${maxAttachments} per message` }, 400);
	}
	const attachments: OutboundAttachment[] = rawAttachments.map((att, index) => {
		const cleaned = cleanAttachment(att, index);
		let content: ArrayBuffer;
		if (att.content instanceof ArrayBuffer) {
			content = att.content;
		} else if (typeof att.content === "string") {
			content = new TextEncoder().encode(att.content).buffer as ArrayBuffer;
		} else {
			const view = new Uint8Array(att.content);
			content = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength ? (view.buffer as ArrayBuffer) : (view.slice().buffer as ArrayBuffer);
		}
		return {
			disposition: att.disposition === "inline" && cleaned.contentId ? "inline" : "attachment",
			filename: cleaned.filename,
			type: cleaned.type,
			content,
			...(cleaned.contentId ? { contentId: cleaned.contentId } : {}),
		};
	});
	const refused = viaMailflare ? null : unsendableAttachments(config.outboundProvider, attachments.map((att) => att.filename));
	if (refused) return c.json({ error: refused }, 400);

	const inReplyTo = parseMessageIds(parsed.inReplyTo)[0];
	const references = parseMessageIds(parsed.references).slice(-10);
	const extraHeaders: Record<string, string> = {};
	if (inReplyTo) extraHeaders["In-Reply-To"] = inReplyTo;
	if (references.length) extraHeaders.References = references.join(" ");

	// Take the hourly quota for every recipient before anything goes out (and before auto-creating an alias).
	// Counting and taking are one statement, so messages sent at the same moment cannot pass the limit together.
	const sends = recipients.map((rcpt) => ({ id: newId("ev"), detail: `${credPrefix}SMTP sent to ${normalizeEmail(rcpt)}`.slice(0, 1000) }));
	const reserved = await db
		.prepare(
			`INSERT INTO events (id, kind, contact_id, alias_address, status, detail, created_at)
			 SELECT json_extract(send.value, '$.id'), 'smtp_send', NULL, ?1, 'ok', json_extract(send.value, '$.detail'), ?2
			 FROM json_each(?3) AS send, (
				SELECT COUNT(*) AS total, COALESCE(SUM(substr(detail, 1, ?5) = ?6), 0) AS by_cred FROM events WHERE kind = 'smtp_send' AND created_at > ?4
			 ) AS used
			 WHERE used.by_cred + ?7 <= ?8 AND used.total + ?7 <= ?9`,
		)
		.bind(senderAddress, now(), JSON.stringify(sends), hourAgo, credPrefix.length, credPrefix, sends.length, settings.smtpRateLimitPerHour, globalLimit)
		.run();
	if (!reserved.meta.changes) return c.json({ error: "Hourly SMTP rate limit exceeded" }, 429);
	// Only persist a new auto-created alias once domain, MIME, rules, attachments, and quota have all passed.
	if (!alias) {
		try {
			// Sending has the daily allowance as its own, so only what sending made counts.
			alias = await ensureAlias(db, mailFrom, "", { forwardEnabled: settings.autoForwardNewAliases, autoSource: SMTP_AUTO_SOURCE, limits: { perDay: 0, perSource: settings.newAliasesPerDay } });
		} catch (error) {
			// Nothing goes out: Activity must not call it sent, and it does not count toward the quota.
			await db.prepare("DELETE FROM events WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?))").bind(JSON.stringify(sends)).run().catch(() => undefined);
			if (error instanceof AliasLimitError) return c.json({ error: "Daily alias creation limit exceeded" }, 429);
			throw error;
		}
	}

	const sentIds: string[] = [];
	const notSent: string[] = [];
	const failures: D1PreparedStatement[] = [];
	// Pre-encode attachments once outside the recipient loop (up to MAX_SMTP_RECIPIENTS = 20).
	const mailflareAttachments =
		viaMailflare && attachments.length
			? attachments.map((att) => ({
					filename: att.filename,
					type: att.type,
					contentBase64: bytesToBase64(new Uint8Array(att.content as ArrayBuffer)),
				}))
			: undefined;
	for (const [index, to] of recipients.entries()) {
		const cleanTo = normalizeEmail(to);
		try {
			if (viaMailflare) {
				await sendViaMailflare(mailflareConfig(config), {
					mailboxId: alias.mailbox_id,
					from: displayName ? `"${displayName}" <${alias.address}>` : alias.address,
					to: [cleanTo],
					subject: effectiveSubject,
					text: parsed.text || undefined,
					html: parsed.html || undefined,
					...(inReplyTo ? { inReplyTo } : {}),
					...(references.length ? { references } : {}),
					...(mailflareAttachments ? { attachments: mailflareAttachments } : {}),
				});
				sentIds.push(newId("smtp"));
			} else {
				const res = await sendOutbound(c.env, config, {
					from: fromHeader,
					to: cleanTo,
					subject: effectiveSubject,
					text: parsed.text || undefined,
					html: parsed.html || undefined,
					headers: Object.keys(extraHeaders).length ? extraHeaders : undefined,
					attachments: attachments.length ? attachments : undefined,
				});
				sentIds.push(res.messageId || newId("smtp"));
			}
		} catch (error) {
			const problem = `${cleanTo}: ${sanitizeHeaderValue(error instanceof Error ? error.message : String(error))}`.slice(0, 300);
			notSent.push(problem);
			// It still counts toward the quota, but Activity must not call it sent.
			failures.push(db.prepare("UPDATE events SET status = 'failed', detail = ? WHERE id = ?").bind(`${credPrefix}SMTP not sent to ${problem}`, sends[index]!.id));
		}
	}
	if (notSent.length) {
		await db.batch(failures).catch(() => undefined);
		const detail = notSent.join("; ").slice(0, 1000);
		if (settings.mailboxEnabled && settings.storeFailed) {
			await storeMailboxMessage(c.env, config, settings, {
				folder: "Failed",
				aliasAddress: alias.address,
				fromAddress: alias.address,
				fromName: displayName || null,
				toAddress: recipients.join(", "),
				subject: effectiveSubject,
				reason: "smtp_failed",
				reasonDetail: detail,
				raw: rawBytes,
				parsed,
			}).catch(() => undefined);
		}
		// SMTP has no partial success after DATA: with nothing sent the client may try again, but
		// once a copy went out a retry would send it twice, so the rest is only recorded.
		if (!sentIds.length) return c.json({ error: `Failed to send: ${sanitizeHeaderValue(detail).slice(0, 200)}` }, 502);
	}
	await db.prepare("UPDATE aliases SET last_used_at = ? WHERE address = ?").bind(now(), alias.address).run().catch(() => undefined);

	if (settings.mailboxEnabled && settings.storeSentCopy) {
		await storeMailboxMessage(c.env, config, settings, {
			folder: "Sent",
			aliasAddress: alias.address,
			fromAddress: alias.address,
			fromName: displayName || null,
			toAddress: recipients.join(", "),
			subject: effectiveSubject,
			reason: "smtp_sent",
			flags: ["\\Seen"],
			raw: rawBytes,
			parsed,
		}).catch(() => undefined);
	}

	return c.json({ ok: true, messageIds: sentIds, recipients });
});
