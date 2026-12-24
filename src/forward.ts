import PostalMime, { addressParser, type Email } from "postal-mime";
import { ownHosts, type AppConfig } from "./config";
import { signToken } from "./crypto";
import { AliasLimitError, bestBlocklistMatch, blocklistStatements, CATCH_ALL_NOTE, countBlocked, ensureAlias, ensureContact, mapOriginalToForwarded, matchBlockedSenders, matchBlocklist, newId, now, SMTP_AUTO_SOURCE, type AliasRow, type BlocklistRow, type ContactRow, type ForwardRow } from "./db";
import { cleanAttachment, domainOf, ensureAngle, extractEmail, cleanSubjectLine, formatSenderName, parseBareEmail, normalizeEmail, parseMessageIds, reverseAddress as reverseAddressOf, sanitizeDisplayName } from "./format";
import { loadLocale, translator } from "./i18n";
import { getStoredMessage, mailflareConfig, MailflareError, MAX_MESSAGE_BYTES, type StoredMessage } from "./mailflare";
import { sha256Hex } from "./apikeys";
import { isOwnAddress, isReverseDomainOf, reverseDomainFor } from "./domains";
import { LINK_TTL_SECONDS } from "./unsubscribe";
import { authResultClauses, dmarcPassedByCloudflare, firstAuthenticationResults, hasSingleFromHeader, singleFromHeader } from "./reply";
import { createsAliasesFromMail, settingsFromRows } from "./settings";
import { headerSection, rawMessage, readLimited, type RawMessage } from "./streams";
import { calendarOrganizers, carriesAddresses, hasOrganizer, rewriteAttachment, rewriteOrganizers } from "./attachments";
import type { Replacement } from "./format";
import { activeRules, callWebhooks, runRules, withoutActions } from "./rules";
import { anyPgpKeyFor, isPgpKeyAttachment, isPgpSignatureAttachment, sendEncrypted, sendInlineEncrypted, sendKept } from "./pgp";
import { pgpKind, topEntity, type Entity } from "./mime";
import { domainRowStatement, matchesSafeRegex, type DomainRow } from "./domain-settings";
import { attachedRecipientsStatement, effectiveAliasDestinations, recipientPolicies, type AttachedRecipient, type RecipientPolicy } from "./recipients";
import { listLabels, toggleAliasLabels } from "./labels";
import { listKnownDestinationEmails } from "./compat/aliases";
import type { Settings } from "./settings";
import { transformForward, type BannerInfo } from "./transform";
import {
	extractHeaderBlock,
	getMailboxMessage,
	getMailboxMessageByForwardId,
	isOwnMail,
	LOCAL_MAILBOX_ADDRESS,
	maxMailboxMessageBytes,
	readMailboxRaw,
	RESENT_FLAG,
	shouldStoreSkipped,
	storeMailboxMessage,
	updateMailboxFlags,
	type MailboxFolder,
	type MailboxMessage,
	type SkipReasonKind,
} from "./mailbox";

/**
 * RFC 4880 ASCII-armored OpenPGP message: optional standard armor headers, a blank line, strictly
 * Base64 lines, an optional CRC24 checksum line, and the matching END marker. Its first decoded
 * byte must also be a valid OpenPGP encrypted-message packet header (PKESK/SKESK/SED/SEIPD), so
 * neither plain words nor two blocks sandwiching readable text can switch the owner's encryption off.
 */
const INLINE_PGP_ARMOR =
	/^-----BEGIN PGP MESSAGE-----\r?\n(?:(?:Version|Comment|Charset|MessageID|Hash):[ \t][^\r\n]{0,200}\r?\n){0,8}\r?\n((?:[A-Za-z0-9+/]+[ \t]*\r?\n)*[A-Za-z0-9+/]+={0,2}[ \t]*\r?\n)(?:=[A-Za-z0-9+/]{4}[ \t]*\r?\n)?-----END PGP MESSAGE-----$/;

/** OpenPGP leading packet header bytes for encrypted messages (tags 1, 3, 9, 18; old and new formats). */
const ENCRYPTED_PACKET_TAGS = new Set([1, 3, 9, 18]);

export function isInlinePgpArmor(text: string): boolean {
	const match = INLINE_PGP_ARMOR.exec(text.trim());
	if (!match) return false;
	const b64 = match[1]!.replace(/\s+/g, "");
	if (b64.length < 4) return false;
	let firstByte: number;
	try {
		firstByte = atob(b64.slice(0, 4)).charCodeAt(0);
	} catch {
		return false;
	}
	if ((firstByte & 0x80) === 0) return false;
	const tag = (firstByte & 0x40) !== 0 ? firstByte & 0x3f : (firstByte >> 2) & 0x0f;
	return ENCRYPTED_PACKET_TAGS.has(tag);
}

/**
 * True only when a parsed `multipart/encrypted` message actually holds an RFC 3156 PGP/MIME
 * payload: no readable text/HTML parts, and strictly the version identification part plus an
 * armored PGP message part. Prevents a spoofed `Content-Type: multipart/encrypted` header around
 * plaintext from turning the owner's encryption off.
 */
function isValidPgpMimeEncrypted(email: Email): boolean {
	if (email.html || email.text || email.attachments.length !== 2) return false;
	const version = email.attachments.find((part) => part.mimeType?.trim().toLowerCase() === "application/pgp-encrypted");
	const payload = email.attachments.find((part) => part !== version && part.mimeType?.trim().toLowerCase() === "application/octet-stream");
	if (!version || !payload) return false;
	const decode = (content: ArrayBuffer | string) =>
		typeof content === "string" ? content : new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(new Uint8Array(content));
	if (!/^version:\s*1$/i.test(decode(version.content as ArrayBuffer | string).trim())) return false;
	return isInlinePgpArmor(decode(payload.content as ArrayBuffer | string));
}

/**
 * Whether a message that calls itself PGP/MIME has to be sent on as it came. Anyone can write that
 * header, and a message kept whole gets no banner, no tracker removal and no answers through the
 * alias, so the parts must bear it out: a signed one has a signature, an encrypted one no text to read.
 * An invitation is never kept: its answer would go from the owner's real mailbox to the organizer.
 */
function mustKeep(email: Email, kind: "encrypted" | "signed", entity: Entity | null): boolean {
	if (kind === "encrypted") {
		if (isValidPgpMimeEncrypted(email)) return true;
		// When PostalMime parsed no parts (e.g. raw armor directly inside multipart/encrypted), only keep it
		// if the raw entity body is strictly valid OpenPGP armor, never an empty or arbitrary preamble.
		return (
			!email.html?.trim() &&
			!email.text?.trim() &&
			email.attachments.length === 0 &&
			!!entity &&
			isInlinePgpArmor(new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(entity.body))
		);
	}
	const text = (content: ArrayBuffer | string) => (typeof content === "string" ? content : new TextDecoder("latin1").decode(content));
	return (
		email.attachments.some((part) => part.mimeType?.trim().toLowerCase() === "application/pgp-signature" && text(part.content as ArrayBuffer | string).includes("-----BEGIN PGP SIGNATURE-----")) &&
		!email.attachments.some((part, index) => {
			const { filename, type } = cleanAttachment(part, index);
			return carriesAddresses(type, filename) === "calendar" && hasOrganizer(part.content as ArrayBuffer);
		})
	);
}

export const LOOP_HEADER = "X-Aliasflare";
/** Through more deployments than this in a row, a message is going in circles. */
const MAX_DEPLOYMENTS = 3;

/** The aliases a message was already forwarded for: every aliasflare it goes through adds its own to the header. */
const forwardedFor = (header: string | null | undefined): string[] => [...new Set((header ?? "").split(",").map((alias) => alias.trim().toLowerCase()).filter(Boolean))];

/** Whether forwarding it again would go in circles: one of those aliases is ours or cannot be read, or there are too many. */
const goesInCircles = (header: string | null | undefined, ownDomains: string[]): boolean => {
	const passed = forwardedFor(header);
	return passed.length > MAX_DEPLOYMENTS || passed.some((alias) => !parseBareEmail(alias) || isOwnAddress(alias, ownDomains));
};
const STALE_PROCESSING_SECONDS = 120;
const MAX_REFERENCES = 10;
/** A message that failed this many times is given up on, so Mailflare stops retrying it. */
const MAX_ATTEMPTS = 5;
/** The outcome's status then. Mail delivered directly is refused, so its sender learns that it did not arrive. */
export const GAVE_UP = 410;
/** Forwards go out with Cloudflare Email Sending, which takes at most 32 attachments. */
const MAX_ATTACHMENTS = 32;
const MAX_UNSUBSCRIBE_LENGTH = 4096;
const MAX_NAME_LENGTH = 120;
/** Calendar organizers of one message that become contacts, each with a reverse alias. */
const MAX_ORGANIZERS = 5;

export type InboundEvent = {
	messageId: string;
	from?: string;
	to?: string;
	subject?: string;
};

export type ForwardOutcome = {
	status: number;
	result: string;
	/** Why it was not forwarded, in the words Activity shows. */
	reason?: string;
};

/**
 * Claims a delivery so that retries and concurrent deliveries forward a message once, and reads
 * the alias again, with its recipients, in the same round trip. The alias is read at the start of the
 * message too, but the owner may have turned it off, deleted it or changed its address since, and mail
 * has to follow that: what comes back here is what the rest of the forwarding uses.
 */
async function claim(
	db: D1Database,
	messageId: string,
	aliasAddress: string,
): Promise<{ id: string; alias: AliasRow | null; recipients: AttachedRecipient[]; /** The copy an earlier attempt kept. */ copyId?: string | null } | ForwardOutcome> {
	const timestamp = now();
	const id = newId("fw");
	const [inserted, current, attached] = await db.batch([
		db
			.prepare("INSERT INTO forwards (id, inbound_id, alias_address, status, attempts, created_at, updated_at) VALUES (?, ?, ?, 'processing', 1, ?, ?) ON CONFLICT (inbound_id) DO NOTHING")
			.bind(id, messageId, aliasAddress, timestamp, timestamp),
		db.prepare("SELECT * FROM aliases WHERE address = ?").bind(aliasAddress),
		attachedRecipientsStatement(db, aliasAddress),
	]);
	const alias = (current?.results?.[0] as AliasRow | undefined) ?? null;
	const recipients = (attached?.results ?? []) as AttachedRecipient[];
	if ((inserted?.meta.changes ?? 0) > 0) return { id, alias, recipients };

	const existing = await db.prepare("SELECT * FROM forwards WHERE inbound_id = ?").bind(messageId).first<ForwardRow>();
	if (!existing) return { status: 409, result: "busy" };
	if (existing.status === "sent" || existing.status === "skipped") return { status: 200, result: `duplicate (${existing.status})` };
	if ((existing.status === "failed" || (existing.status === "processing" && existing.updated_at < timestamp - STALE_PROCESSING_SECONDS)) && (existing.attempts ?? 0) >= MAX_ATTEMPTS) {
		return { status: GAVE_UP, result: `gave up after ${MAX_ATTEMPTS} attempts` };
	}
	const reclaimed = await db
		.prepare(
			"UPDATE forwards SET status = 'processing', error = NULL, attempts = attempts + 1, updated_at = ? WHERE id = ? AND (status = 'failed' OR (status = 'processing' AND updated_at < ?))",
		)
		.bind(timestamp, existing.id, timestamp - STALE_PROCESSING_SECONDS)
		.run();
	if (reclaimed.meta.changes > 0) return { id: existing.id, alias, recipients, copyId: existing.mailbox_message_id };
	// Another delivery is working on it; Mailflare retries later and finds it sent.
	return { status: 409, result: "in progress" };
}

async function finish(db: D1Database, id: string, fields: Partial<ForwardRow>): Promise<void> {
	const entries = Object.entries({ ...fields, updated_at: now() });
	await db
		.prepare(`UPDATE forwards SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`)
		.bind(...entries.map(([, value]) => value ?? null), id)
		.run();
}

/** How many addresses a From header may name. */
const MAX_FROM_ADDRESSES = 20;

/**
 * Every address in these From headers, for blocking. Also one written in a way that is not trusted as
 * the sender (in a group, or with a dot after the domain): the owner's app may still show it. The parser
 * gives no address at all for an entry with more in it than one ("blocked@spam.example x"), only its text,
 * so whatever looks like an address in there counts.
 */
export function namedSenders(headers: string[]): string[] {
	const written = headers
		.flatMap((value) => addressParser(value, { flatten: true }))
		.flatMap((entry) => (entry.address ? [entry.address] : (entry.name ?? "").split(/[\s<>()[\],;:"\\]+/)));
	return [...new Set(written.map((address) => parseBareEmail(address.trim().replace(/\.$/, ""))).filter((value): value is string => !!value))];
}

function headerValue(email: Email, name: string): string | null {
	const lower = name.toLowerCase();
	return email.headers.find((header) => header.key.toLowerCase() === lower)?.value ?? null;
}

/** Keeps only https and mailto entries of a List-Unsubscribe header. */
export function usableUnsubscribe(value: string | null): string | null {
	if (!value) return null;
	const uris = (value.match(/<[^<>]+>/g) ?? []).filter((uri) => /^<(https:|mailto:)/i.test(uri));
	return uris.length ? uris.join(", ") : null;
}

/**
 * Bulk mail, as Firefox Relay's "block promotions" sees it: anything sent to a list.
 * Receipts and other one-to-one mail rarely carry these headers.
 */
export function isPromotional(headers: { key: string; value: string }[]): boolean {
	return headers.some(({ key, value }) => {
		const name = key.toLowerCase();
		if (name === "list-unsubscribe" || name === "list-id") return true;
		return name === "precedence" && value.split(",").some((part) => /^(bulk|list|junk)$/i.test(part.trim()));
	});
}

/**
 * An Authentication-Results value up to its first top-level comma. Callers pass the first header
 * field of the raw message, never `Headers.get()`, which joins Cloudflare's field with any the
 * sender wrote (or returns only the sender's). RFC 8601 allows no unquoted comma outside comments,
 * so whatever follows one is not Cloudflare's either.
 */
function firstHeaderValue(value: string | null): string | null {
	if (!value) return null;
	let depth = 0;
	let quoted = false;
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i]!;
		if (quoted) {
			if (ch === "\\") i += 1;
			else if (ch === '"') quoted = false;
		} else if (depth > 0) {
			if (ch === "\\") i += 1;
			else if (ch === "(") depth += 1;
			else if (ch === ")") depth -= 1;
		} else if (ch === '"') {
			quoted = true;
		} else if (ch === "(") {
			depth = 1;
		} else if (ch === ",") {
			return value.slice(0, i);
		}
	}
	return value;
}

/**
 * True only when Cloudflare checked the message and DMARC explicitly failed. The header is
 * split like the reply check splits it, so quoted text, comments and look-alike hosts
 * (mx.cloudflare.net.example) are not read as Cloudflare's verdict.
 */
export function dmarcFailedAtCloudflare(authResults: string | null): boolean {
	const first = firstHeaderValue(authResults);
	if (!first) return false;
	const [authserv, ...results] = authResultClauses(first);
	if (authserv?.split(/\s+/)[0]?.toLowerCase() !== "mx.cloudflare.net") return false;
	return results.some((result) => /^dmarc\s*=\s*(?:fail|permerror)\b/i.test(result));
}

/**
 * The one From address of a message whose DMARC check passed at Cloudflare, or null. Read from the
 * raw header section alone, so it can decide where a message goes before its body is read.
 */
export function dmarcVerifiedSender(head: string | null): string | null {
	const fromHeader = head === null ? null : singleFromHeader(head);
	if (fromHeader === null) return null;
	const from = addressParser(fromHeader, { flatten: true });
	const address = from.length === 1 ? parseBareEmail(from[0]!.address) : null;
	return address && dmarcPassedByCloudflare(firstHeaderValue(firstAuthenticationResults(head!)), domainOf(address)) ? address : null;
}

/** The header block, or null when it does not end within 64 KiB (then nothing in it is trusted). */
function rawHeaderSection(raw: ArrayBuffer): string | null {
	return headerSection(new Uint8Array(raw));
}

/**
 * The message's full header section, for deciding whether mail is PGP/MIME. Unlike rawHeaderSection
 * this looks through the whole header section, however long it is, because the answer decides
 * whether the body may be rebuilt at all — and passing the whole header block lets pgpKind reject
 * duplicate Content-Type headers instead of looking only at the first.
 */
function fullHeaderSection(raw: ArrayBuffer): string | null {
	const bytes = new Uint8Array(raw);
	// Only the search for the blank line costs anything, and it stops at the header section's end.
	let end = -1;
	for (let i = 0; i < bytes.length - 1; i++) {
		if (bytes[i] !== 10) continue;
		if (bytes[i + 1] === 10 || (bytes[i + 1] === 13 && bytes[i + 2] === 10)) {
			end = i > 0 && bytes[i - 1] === 13 ? i - 1 : i;
			break;
		}
	}
	if (end < 0) return null;
	return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes.subarray(0, end));
}

/** Forwards one message Mailflare received (its message.inbound webhook) to the alias's destination. */
export async function handleInbound(env: Env, config: AppConfig, event: InboundEvent, origin: string): Promise<ForwardOutcome> {
	const aliasAddress = event.to ? extractEmail(event.to) : null;
	if (!event.messageId || !aliasAddress) return { status: 400, result: "missing messageId or recipient" };
	const outcome = await forwardMessage(env, config, {
		key: event.messageId,
		aliasAddress,
		envelopeFrom: event.from,
		origin,
		load: () => getStoredMessage(mailflareConfig(config), event.messageId),
		// A signed webhook could be replayed later, after the alias exists: record the delivery
		// even when there is no such alias, so a replay is a duplicate.
		claimUnknown: true,
		// Mailflare already stores the message remotely; never download it just to archive a skipped message.
		avoidExternalLoad: true,
	});
	// Mailflare has already accepted the message; there is nothing to refuse, and nothing to retry.
	if (outcome.status === 404) return { status: 200, result: "skipped: no such alias" };
	return outcome.status === 413 || outcome.status === GAVE_UP ? { status: 200, result: outcome.result } : outcome;
}

/** Reads a message stream up to MAX_MESSAGE_BYTES. */
async function readRaw(stream: ReadableStream<Uint8Array>, declared: number): Promise<ArrayBuffer> {
	if (declared > MAX_MESSAGE_BYTES) {
		await stream.cancel().catch(() => undefined);
		throw new MailflareError(`The message is ${declared} bytes; at most ${MAX_MESSAGE_BYTES} are forwarded`, 413);
	}
	const bytes = await readLimited(stream, MAX_MESSAGE_BYTES);
	if (!bytes) throw new MailflareError(`The message is larger than ${MAX_MESSAGE_BYTES} bytes`, 413);
	return bytes.buffer as ArrayBuffer;
}

/**
 * Forwards a message Cloudflare Email Routing delivered to this Worker (the catch-all of an
 * alias domain). Email Routing does not redeliver an accepted message, so the key only has to
 * tell retries of a failed delivery apart: the Message-ID with the recipient.
 */
export async function handleDirectInbound(message: ForwardableEmailMessage, env: Env, config: AppConfig, preloaded?: Preloaded, source?: RawMessage): Promise<ForwardOutcome> {
	const ownedSource = !source;
	const raw = source ?? rawMessage(message);
	const aliasAddress = normalizeEmail(message.to);
	const messageId = message.headers.get("Message-ID")?.trim();
	const date = message.headers.get("Date")?.trim() ?? "";
	// A retry of the same delivery has the same Message-ID, recipient, envelope sender, Date
	// and size. Someone else reusing a Message-ID they saw cannot match all of them, so they
	// cannot get a real message dropped as a duplicate. Without a Message-ID, Date+Subject+size
	// still caps retries of a failing delivery at MAX_ATTEMPTS.
	const parts = messageId
		? [messageId, aliasAddress, normalizeEmail(message.from ?? ""), date, String(message.rawSize)]
		: date
			? ["no-mid", aliasAddress, normalizeEmail(message.from ?? ""), date, message.headers.get("Subject")?.trim() ?? "", String(message.rawSize)]
			: [crypto.randomUUID()];
	const key = `cf:${await sha256Hex(parts.join("\n"))}`;
	try {
		return await forwardMessage(env, config, {
			key,
			aliasAddress,
			envelopeFrom: message.from,
			origin: config.siteOrigin,
			load: async () => ({ mailboxId: "", raw: await readRaw(raw.body(), message.rawSize) }),
			size: message.rawSize,
			preloaded,
			headers: message.headers,
			head: () => raw.head(),
			// Email Routing's own forward: no parsing, so no CPU, but the message goes as it is.
			passThrough: async (destination) => {
				await message.forward(destination, new Headers({ [LOOP_HEADER]: [...forwardedFor(message.headers.get(LOOP_HEADER)), aliasAddress].join(", ") }));
			},
		});
	} finally {
		if (ownedSource) await raw.cancel();
	}
}

/**
 * On the Workers Free plan a request has 10 ms of CPU. Reading a message and rewriting it
 * takes about 1 ms per 70 KB, so a larger message is passed through unchanged instead.
 */
export const FREE_PLAN_REWRITE_BYTES = 512 * 1024;

/** The settings, the alias and the settings of its domain, when the caller has read them already. */
type Preloaded = { settings: Settings; known: AliasRow | null; domainRow: DomainRow | null };

type ForwardInput = {
	/** Identifies the delivery, so the same message is forwarded once. */
	key: string;
	aliasAddress: string;
	envelopeFrom?: string;
	/** Origin of the links in the banner and the unsubscribe header. */
	origin: string;
	load: () => Promise<StoredMessage>;
	/** Declared size of the message, when known before it is read. */
	size?: number;
	/** Record a delivery to an address that is not an alias (and will not become one). */
	claimUnknown?: boolean;
	/** The message's headers, when they are known before it is read. */
	headers?: Headers;
	/** The raw header section, read before the rest of the message: the only place Cloudflare's verdict is taken from. */
	head?: () => Promise<string | null>;
	/** Delivers the message unchanged, when it is too large to rewrite on the Free plan. */
	passThrough?: (destination: string) => Promise<void>;
	/** When true (Mailflare webhooks), archiving a skipped message will not trigger an external download. */
	avoidExternalLoad?: boolean;
	preloaded?: Preloaded;
	/**
	 * The message in the built-in mailbox this is, when the owner sends it on from there. What held it back (the
	 * alias being off, a blocked sender, a rule) does not hold it back again, and it is not stored a second time.
	 */
	resend?: Pick<MailboxMessage, "id" | "folder">;
};

/**
 * Who a new alias counts against: the envelope sender's domain, when Cloudflare's SPF check passed
 * for it. Anyone can write another domain there, so mail that did not pass is counted together
 * under "?", and cannot use up the allowance of the domain it names. When Cloudflare is expected to
 * have checked the mail (direct Email Routing), a missing or unreadable verdict also falls into "?"
 * so oversized headers cannot split unverified mail across forged envelope domains. Without a
 * verdict from Cloudflare (mail from Mailflare) the domain is counted apart from verified mail, as "?domain".
 */
export function aliasSourceOf(envelopeFrom: string | null | undefined, authResults: string | null, expectCloudflare = false): string {
	const address = parseBareEmail(envelopeFrom);
	const domain = address ? domainOf(address) : "";
	const passed = spfPassedAtCloudflare(domain, authResults);
	if (passed === null) return expectCloudflare ? "?" : `?${domain}`;
	return passed ? domain : "?";
}

/** Whether Cloudflare's SPF check passed for this envelope sender domain. Null: Cloudflare gave no verdict. */
function spfPassedAtCloudflare(domain: string, authResults: string | null): boolean | null {
	const [authserv, ...results] = authResultClauses(firstHeaderValue(authResults) ?? "");
	if (authserv?.split(/\s+/)[0]?.toLowerCase() !== "mx.cloudflare.net") return null;
	return (
		!!domain &&
		results.some((result) => {
			if (!/^spf\s*=\s*pass\b/i.test(result)) return false;
			const mailFrom = result.match(/(?:^|\s)smtp\.mailfrom\s*=\s*"?([^\s"]+)/i)?.[1]?.toLowerCase();
			return !!mailFrom && mailFrom.slice(mailFrom.lastIndexOf("@") + 1) === domain;
		})
	);
}

/** Whether mail has created as many aliases in 24 hours as Settings allow, in all or for this source. */
async function catchAllBudgetExhausted(db: D1Database, settings: Settings, source: string): Promise<boolean> {
	const { newAliasesPerDay, newAliasesPerSender } = settings;
	if (!newAliasesPerDay && !newAliasesPerSender) return false;
	const cutoff = now() - 86400;
	const queries: { kind: "day" | "sender"; stmt: D1PreparedStatement }[] = [];
	if (newAliasesPerDay > 0) {
		queries.push({
			kind: "day",
			stmt: db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE note = ? AND created_at > ? AND auto_source IS NOT ?").bind(CATCH_ALL_NOTE, cutoff, SMTP_AUTO_SOURCE),
		});
	}
	if (newAliasesPerSender > 0) {
		queries.push({
			kind: "sender",
			stmt: db.prepare("SELECT COUNT(*) AS n FROM aliases WHERE auto_source = ? AND created_at > ?").bind(source, cutoff),
		});
	}
	const results = await db.batch<{ n: number }>(queries.map((q) => q.stmt));
	return queries.some((q, index) => {
		const count = Number(results[index]?.results[0]?.n ?? 0);
		return q.kind === "day" ? count >= newAliasesPerDay : count >= newAliasesPerSender;
	});
}

/** All of these in one D1 round trip. */
async function loadSettingsAndAlias(db: D1Database, aliasAddress: string): Promise<Preloaded> {
	const [settings, alias, domains] = await db.batch<Record<string, unknown>>([
		db.prepare("SELECT key, value FROM settings"),
		db.prepare("SELECT * FROM aliases WHERE address = ?").bind(aliasAddress),
		domainRowStatement(db, domainOf(aliasAddress)),
	]);
	return {
		settings: settingsFromRows(settings!.results as { key: string; value: string }[]),
		known: (alias!.results[0] as AliasRow | undefined) ?? null,
		domainRow: (domains!.results[0] as DomainRow | undefined) ?? null,
	};
}

async function forwardMessage(env: Env, config: AppConfig, input: ForwardInput): Promise<ForwardOutcome> {
	const db = env.DB;
	const { origin, resend } = input;
	let aliasAddress = input.aliasAddress;
	const event = { messageId: input.key, from: input.envelopeFrom };
	const aliasDomain = domainOf(aliasAddress);
	const reverseDomain = reverseDomainFor(aliasDomain);

	// Mail to an address that is not an alias yet creates one only when that is turned on.
	// Also resolve addy.io-style +extension subaddressing to an existing base alias when present.
	const loaded = input.preloaded ?? (await loadSettingsAndAlias(db, aliasAddress));
	const settings = loaded.settings;
	let known = loaded.known;
	let extension: string | null = null;
	if (!known) {
		const local = aliasAddress.slice(0, aliasAddress.lastIndexOf("@"));
		const plus = local.indexOf("+");
		if (plus > 0 && plus < local.length - 1) {
			const baseAddress = `${local.slice(0, plus)}@${aliasDomain}`;
			const baseAlias = await db.prepare("SELECT * FROM aliases WHERE address = ?").bind(baseAddress).first<AliasRow>();
			if (baseAlias && !baseAlias.deleted_at) {
				known = baseAlias;
				aliasAddress = baseAddress;
				extension = local.slice(plus + 1);
			}
		}
	}
	const { domainRow } = loaded;
	if (domainRow && domainRow.active === 0) {
		const claimedInactive = await claim(db, input.key, aliasAddress);
		if (!("id" in claimedInactive)) return claimedInactive;
		await finish(db, claimedInactive.id, { status: "skipped", error: "this domain is deactivated" });
		return { status: 200, result: "skipped: this domain is deactivated" };
	}
	const localPart = aliasAddress.slice(0, aliasAddress.lastIndexOf("@"));
	// As on addy.io: with catch-all on every address makes an alias; with it off, an address the
	// domain's auto-create pattern matches still does. Only on an alias domain (Mailflare may receive
	// for others), and not without end: mail to thousands of made-up addresses would otherwise make
	// thousands of aliases.
	const createsHere =
		createsAliasesFromMail(settings, aliasDomain) ||
		(settings.aliasDomains.includes(aliasDomain) && !!domainRow?.auto_create_regex && matchesSafeRegex(domainRow.auto_create_regex, localPart));
	// Only a new alias is counted, so only mail that would make one has its headers read for it here.
	// A copy this Worker sent itself makes none and is not read at all.
	const ownDomains = [...settings.aliasDomains, aliasDomain];
	const sourceHead = !known && createsHere && !goesInCircles(input.headers?.get(LOOP_HEADER), ownDomains) ? ((await input.head?.()) ?? null) : null;
	const aliasSource = aliasSourceOf(event.from, sourceHead === null ? null : firstAuthenticationResults(sourceHead), !!input.head);
	const unknown = !known && (!createsHere || (await catchAllBudgetExhausted(db, settings, aliasSource)));
	if (unknown && !input.claimUnknown) {
		if (!resend && shouldStoreSkipped(settings, "unknown_alias")) {
			try {
				const loadedRaw = await input.load();
				await storeMailboxMessage(env, config, settings, {
					folder: "Skipped",
					aliasAddress,
					fromAddress: event.from ?? "",
					toAddress: aliasAddress,
					reason: "unknown_alias",
					reasonDetail: "no such alias",
					raw: loadedRaw.raw,
				});
			} catch {
				// Best-effort storage must never change the 404 rejection outcome.
			}
		}
		return { status: 404, result: "no such alias" };
	}

	const claimed = await claim(db, input.key, aliasAddress);
	if (!("id" in claimed)) return claimed;
	const forwardId = claimed.id;
	// What the alias is now, not what it was when the message arrived: the owner may have turned it
	// off, deleted it or changed where it forwards in between, and the message follows the row.
	const current = claimed.alias;

	// Lazy single-read cache of raw bytes so skipped/failed/local-mailbox storage never double-reads the stream.
	let cachedStored: StoredMessage | null = null;
	let cachedHeaders: string | null = null;
	let cachedSize: number | undefined;
	let loadedOnce = false;
	const loadOnce = async (): Promise<StoredMessage> => {
		if (!loadedOnce) {
			loadedOnce = true;
			cachedStored = await input.load();
		}
		return cachedStored!;
	};
	let parsedEmail: Email | null = null;
	let lastRecipientEmail: string | null = null;
	// Accumulated forward metadata flushed in one final D1 write (instead of intermediate UPDATEs).
	const pendingMeta: Partial<ForwardRow> = {};
	// A try of the owner's that fails is not one more entry on the apps' list of failed deliveries: they hear of it
	// right away, and the message is still where it was.
	const failedAgain: Partial<ForwardRow> = resend ? { dismissed: 1 } : {};

	const store = (folder: MailboxFolder, reason: string, reasonDetail: string, raw: ArrayBuffer | Uint8Array | null) =>
		storeMailboxMessage(env, config, settings, {
			folder,
			aliasAddress,
			forwardId,
			fromAddress: parsedEmail?.from?.address ?? event.from ?? "",
			fromName: parsedEmail?.from?.name ?? null,
			toAddress: aliasAddress,
			subject: parsedEmail?.subject ?? input.headers?.get("Subject") ?? undefined,
			reason,
			reasonDetail,
			raw,
			...(raw === null && cachedHeaders !== null ? { rawHeaders: cachedHeaders, sizeBytes: cachedSize } : {}),
			parsed: parsedEmail,
		});
	/**
	 * Keeps a message whose place is the built-in mailbox. There is no other copy, so when it cannot be
	 * kept this throws, and the sending server tries again.
	 */
	const keepLocally = async (): Promise<{ id: string; note: string | null }> => {
		if (!settings.mailboxEnabled) throw new Error("not stored: the built-in mailbox is turned off");
		// Too large to keep whole, it was let go with only its headers left. Otherwise there has to be a message here.
		const raw = cachedHeaders === null ? (await loadOnce())?.raw : null;
		if (raw === undefined) throw new Error("not stored: the message could not be read");
		const stored = await store("INBOX", "local_mailbox", "stored in built-in mailbox", raw);
		if (!stored) throw new Error("not stored: the built-in mailbox is turned off");
		return { id: stored.id, note: stored.storage_kind === "headers_only" ? "stored in the built-in mailbox with its headers only: too large, or no room left" : null };
	};
	/** Whether the message itself, not just its headers, was kept by archive(). */
	let archivedWhole = false;
	const archive = async (
		folder: MailboxFolder,
		reason: string,
		reasonDetail: string,
		overrideRaw?: ArrayBuffer | Uint8Array | null,
		deferForwardLink = false,
	): Promise<string | null> => {
		// It is there already, and the inbox is the only folder it can still come to.
		if (resend && (folder !== "INBOX" || resend.folder === "INBOX")) return resend.id;
		if (!settings.mailboxEnabled) return null;
		try {
			// The sending server tries a failed message again, and one copy of it is enough.
			if (folder === "Failed" && claimed.copyId) {
				const kept = await db.prepare("SELECT id FROM mailbox_messages WHERE id = ? AND folder = 'Failed' AND storage_kind != 'headers_only'").bind(claimed.copyId).first<string>("id");
				if (kept) return kept;
			}
			let rawData: ArrayBuffer | Uint8Array | null = overrideRaw ?? cachedStored?.raw ?? null;
			if (!rawData && !loadedOnce && !input.avoidExternalLoad) {
				try {
					rawData = (await loadOnce()).raw;
				} catch {
					rawData = null;
				}
			}
			const storedMsg = await store(folder, reason, reasonDetail, rawData);
			if (storedMsg) {
				archivedWhole = storedMsg.storage_kind !== "headers_only";
				if (!deferForwardLink) {
					await db.prepare("UPDATE forwards SET mailbox_message_id = ? WHERE id = ?").bind(storedMsg.id, forwardId).run();
				}
				return storedMsg.id;
			}
		} catch (err) {
			console.warn("Mailbox archive error:", forwardId, err instanceof Error ? err.message : err);
		}
		return null;
	};

	const skip = async (reason: string, kind: SkipReasonKind = "other"): Promise<ForwardOutcome> => {
		const archivedId = shouldStoreSkipped(settings, kind) ? await archive("Skipped", kind, reason, undefined, true) : null;
		await finish(db, forwardId, { ...pendingMeta, ...(archivedId ? { mailbox_message_id: archivedId } : {}), status: "skipped", error: reason });
		return { status: 200, result: `skipped: ${reason}`, reason };
	};
	const refuseUnknown = async (): Promise<ForwardOutcome> => {
		const archivedId = shouldStoreSkipped(settings, "unknown_alias") ? await archive("Skipped", "unknown_alias", "no such alias", undefined, true) : null;
		await finish(db, forwardId, { ...(archivedId ? { mailbox_message_id: archivedId } : {}), status: "skipped", error: "no such alias" });
		return { status: 404, result: "no such alias" };
	};
	if (unknown) return await refuseUnknown();

	try {
		if (isReverseDomainOf(aliasDomain, settings.aliasDomains)) return await skip("the recipient is a reverse alias", "other");
		// It was there when the message arrived and has been removed for good since (Forget): the
		// owner wants it gone, so it is not made again from this message.
		if (known && !current) return await skip("the alias was deleted", "alias_off");
		// A known alias that is deleted or off needs nothing from Mailflare: skip before downloading.
		if (current?.deleted_at) return await skip("the alias was deleted", "alias_off");
		if (current?.forward_mode === "none" && !resend) return await skip("forwarding is off for this alias", "alias_off");
		// A copy this Worker sent itself is recognised from its headers, before it is read.
		if (goesInCircles(input.headers?.get(LOOP_HEADER), ownDomains)) return await skip("already forwarded by this Worker", "other");
		// Mail is passed through unchanged in receive-only mode, and on the Free plan when it is too
		// large to rewrite in 10 ms of CPU. Only mail from Email Routing can be: Mailflare's is not ours to pass on.
		const direct = settings.forwardMethod === "direct";
		const tooLarge = config.workersPlan === "free" && (input.size ?? 0) > FREE_PLAN_REWRITE_BYTES;
		const passThrough = input.passThrough && (direct || tooLarge) ? input.passThrough : null;
		let stored: StoredMessage | null = passThrough ? null : await loadOnce();
		// No address of its own: the alias follows its domain's default, or the account default.
		const limits = { perDay: settings.newAliasesPerDay, perSource: settings.newAliasesPerSender };
		const alias = await ensureAlias(db, aliasAddress, stored?.mailboxId ?? "", { forwardEnabled: settings.autoForwardNewAliases, autoSource: aliasSource, limits }, current).catch((error) => {
			if (error instanceof AliasLimitError) return null;
			throw error;
		});
		// Other messages took the last places while this one was read: the same answer as when it had come after them.
		if (!alias) return await refuseUnknown();
		const aliasTargets = (await effectiveAliasDestinations(db, alias, settings, domainRow?.default_recipient, claimed.recipients)).filter(
			(addr) => addr === LOCAL_MAILBOX_ADDRESS || !isOwnAddress(addr, [...settings.aliasDomains, aliasDomain]),
		);
		const destination = aliasTargets[0] ?? "";
		if (alias.deleted_at) return await skip("the alias was deleted", "alias_off");
		if (alias.forward_mode === "none" && !resend) return await skip("forwarding is off for this alias", "alias_off");
		if (!destination) {
			const rawDest = alias.destination || domainRow?.default_recipient || settings.defaultDestination;
			if (rawDest && isOwnAddress(rawDest, [...settings.aliasDomains, aliasDomain])) return await skip("destination would loop", "other");
			return await skip("no forwarding address", "alias_off");
		}

		if (passThrough) {
			// The body is not read, but the headers are: the same filters run on the envelope
			// sender and every address in the From header as on a rewritten message.
			const headers = input.headers ?? new Headers();
			const envelopeSender = parseBareEmail(event.from);
			const rawFromEntries = addressParser(headers.get("From") ?? "", { flatten: true });
			const parsedFrom = rawFromEntries
				.map((entry) => parseBareEmail(entry.address))
				.filter((value): value is string => !!value);
			const named = namedSenders([headers.get("From") ?? ""]);
			if (named.length > MAX_FROM_ADDRESSES) return await skip("too many From addresses");
			const senders = [...new Set([envelopeSender, ...parsedFrom, ...named].filter((value): value is string => !!value))];
			if (!senders.length || senders.some((sender) => isReverseDomainOf(domainOf(sender), [...settings.aliasDomains, aliasDomain]))) return await skip("no usable sender");
			const blStatements = blocklistStatements(db, senders);
			const contactStmt = db
				.prepare(`SELECT email, blocked, destination FROM contacts WHERE alias_address = ? AND email IN (${senders.map(() => "?").join(", ")})`)
				.bind(aliasAddress, ...senders);
			const [knownRes, ...blRes] = await db.batch<Record<string, unknown>>([contactStmt, ...blStatements]);
			const blocked = bestBlocklistMatch(blRes.map((res) => res.results[0] as BlocklistRow | undefined));
			if (blocked) {
				await countBlocked(db, blocked);
				return await skip(`blocklist: ${blocked.value}`, "blocked_sender");
			}
			const known = (knownRes?.results ?? []) as { email: string; blocked: number; destination: string | null }[];
			if (known.some((contact) => contact.blocked)) return await skip("sender is blocked", "blocked_sender");
			// The From header's contact first: that is the sender the user sees.
			const primarySender = parsedFrom[0] ?? envelopeSender!;
			const redirect = (known.find((contact) => contact.email === primarySender) ?? known[0])?.destination;
			if (alias.forward_mode === "no_promotions" && isPromotional([...headers].map(([key, value]) => ({ key, value })))) {
				return await skip("promotional mail is blocked for this alias", "promotions");
			}
			// The message is passed on unchanged, so of a rule's actions only Block, Store, Quarantine and Forward to act on it.
			const head = (await input.head?.()) ?? null;
			const passSpoofed =
				rawFromEntries.length !== 1 || parsedFrom.length !== 1 || head === null || !hasSingleFromHeader(head) || dmarcFailedAtCloudflare(firstAuthenticationResults(head));
			const ruleSubject = await decodedSubject(headers.get("Subject"));
			const rules = await runRules(db, "forwards", {
				sender: primarySender,
				senders,
				envelopeSender,
				envelopeVerified: !!envelopeSender && spfPassedAtCloudflare(domainOf(envelopeSender), head === null ? null : firstAuthenticationResults(head)) === true,
				displayFrom: rawFromEntries[0]?.name ?? null,
				spoofed: passSpoofed,
				subject: ruleSubject,
				alias: aliasAddress,
				aliasDescription: alias.note,
				recipient: destination,
				extension,
			});
			await callWebhooks(config.signingSecret, rules.webhooks, { alias: aliasAddress, sender: primarySender, subject: ruleSubject }, ownHosts(config), settings.webhooksPerMinute);
			if (rules.block) return await skip(`blocked by the rule ${rules.block}`, "rule_block");
			if (rules.quarantineInMailbox) return await skip("quarantined by rule", "rule_block");
			if (rules.aliasDescription) {
				await db.prepare("UPDATE aliases SET note = ?, updated_at = ? WHERE address = ?").bind(rules.aliasDescription, now(), aliasAddress).run();
			}
			if (rules.addLabels?.length) {
				await attachRuleLabels(db, aliasAddress, rules.addLabels);
			}
			const ruleTarget = await ruleTargetOf(db, settings, rules.forwardTo, aliasDomain);
			const targets = ruleTarget ? [ruleTarget] : redirect && !isOwnAddress(redirect, [...settings.aliasDomains, aliasDomain]) ? [redirect] : aliasTargets;
			const externalTargets = targets.filter((address) => address !== LOCAL_MAILBOX_ADDRESS);
			const alsoStoreLocal = externalTargets.length < targets.length;
			lastRecipientEmail = externalTargets[0] ?? LOCAL_MAILBOX_ADDRESS;
			const policies = rules.storeInMailbox ? new Map<string, RecipientPolicy>() : await recipientPolicies(db, externalTargets);
			const activeTargets = externalTargets.filter((address) => policies.get(normalizeEmail(address))?.active);
			if (rules.storeInMailbox || (alsoStoreLocal && !activeTargets.length)) {
				const contact = await ensureContact(db, aliasAddress, primarySender, null, settings.includeSenderInReverseAlias);
				const kept = await keepLocally();
				const sentAt = now();
				await db.batch([
					db
						.prepare("UPDATE forwards SET status = 'sent', error = ?, contact_id = ?, recipient_email = ?, mailbox_message_id = ?, updated_at = ? WHERE id = ?")
						.bind(kept.note, contact.id, LOCAL_MAILBOX_ADDRESS, kept.id, sentAt, forwardId),
					db.prepare("UPDATE aliases SET last_used_at = ? WHERE address = ?").bind(sentAt, aliasAddress),
					db.prepare("UPDATE contacts SET forward_count = forward_count + 1, last_forward_at = ? WHERE id = ?").bind(sentAt, contact.id),
				]);
				return { status: 200, result: "stored in mailbox" };
			}
			if (!activeTargets.length) return await skip("recipient is deactivated", "alias_off");
			lastRecipientEmail = activeTargets[0]!;
			// The sender is kept as a contact, so it can be blocked or redirected like any other.
			// Mail to an address with encryption on is never passed on in the clear.
			// Mail that is PGP encrypted already can go as it is only once the body itself is
			// verified to be RFC 3156 PGP/MIME — never on an unverified Content-Type header alone.
			const wantsEncryption = (address: string) =>
				rules.encryption !== undefined ? rules.encryption : !!policies.get(normalizeEmail(address))?.shouldEncrypt || settings.pgpRecipients.includes(normalizeEmail(address));
			const partialFailures: string[] = [];
			let sendTo = activeTargets;
			if (activeTargets.some(wantsEncryption)) {
				let verifiedEncrypted = false;
				if (!tooLarge && pgpKind(`Content-Type: ${headers.get("Content-Type") ?? ""}`) === "encrypted") {
					try {
						const rawLoaded = await loadOnce();
						const rawPgp = pgpKind(fullHeaderSection(rawLoaded.raw));
						const rawKept = rawPgp === "encrypted" ? topEntity(rawLoaded.raw) : null;
						if (rawKept) {
							const parsed = await PostalMime.parse(rawLoaded.raw, { attachmentEncoding: "arraybuffer" });
							verifiedEncrypted = isValidPgpMimeEncrypted(parsed);
						}
					} catch {
						verifiedEncrypted = false;
					}
				}
				if (!verifiedEncrypted) {
					const why = direct
						? "this forwarding address has PGP encryption on, and receive-only mode cannot encrypt"
						: `this forwarding address has PGP encryption on, and a message larger than ${FREE_PLAN_REWRITE_BYTES / 1024} KB cannot be encrypted on the Workers Free plan`;
					sendTo = activeTargets.filter((address) => !wantsEncryption(address));
					partialFailures.push(...activeTargets.filter(wantsEncryption).map((address) => `${address}: ${why}`));
					const errMsg = `not sent: ${why}`;
					if (!sendTo.length && !alsoStoreLocal) {
						const archivedId = settings.storeFailed ? await archive("Failed", "failed", errMsg, undefined, true) : null;
						await finish(db, forwardId, {
							status: "failed",
							error: errMsg,
							recipient_email: lastRecipientEmail,
							...(archivedId ? { mailbox_message_id: archivedId } : {}),
						});
						return { status: 200, result: "not sent: cannot encrypt" };
					}
				}
			}
			const contact = await ensureContact(db, aliasAddress, primarySender, null, settings.includeSenderInReverseAlias);
			const { reached, failures } = await sendToEach(sendTo, (target) => target, passThrough, alsoStoreLocal);
			partialFailures.push(...failures);
			const passedOn = reached.length > 0;
			let keptId: string | null = null;
			if (alsoStoreLocal) {
				keptId = passedOn ? await archive("INBOX", "local_mailbox", "stored in built-in mailbox", undefined, true) : (await keepLocally()).id;
				if (!keptId) partialFailures.push("the built-in mailbox");
			}
			if (partialFailures.length) console.error("Passed on to some recipients only", event.messageId, partialFailures.join("; "));
			const sentAt = now();
			const why = direct
				? "forwarded unchanged (receive-only mode): replies go from your own address"
				: `passed through unchanged: larger than ${FREE_PLAN_REWRITE_BYTES / 1024} KB on the Workers Free plan, so replies to it do not go through the alias`;
			try {
				await db.batch([
					db
						.prepare("UPDATE forwards SET status = 'sent', error = ?, contact_id = ?, recipient_email = ?, mailbox_message_id = ?, updated_at = ? WHERE id = ?")
						.bind([why, ...(partialFailures.length ? [`not sent to ${partialFailures.join("; ")}`] : [])].join("; ").slice(0, 1000), contact.id, reached[0] ?? LOCAL_MAILBOX_ADDRESS, keptId, sentAt, forwardId),
					db.prepare("UPDATE aliases SET last_used_at = ? WHERE address = ?").bind(sentAt, aliasAddress),
					db.prepare("UPDATE contacts SET forward_count = forward_count + 1, last_forward_at = ? WHERE id = ?").bind(sentAt, contact.id),
				]);
			} catch (error) {
				console.error("Passed through, but recording it failed", event.messageId, error instanceof Error ? error.message : error);
			}
			return { status: 200, result: "passed through" };
		}

		const headerBlock = rawHeaderSection(stored!.raw);
		// PGP/MIME mail, encrypted or signed, keeps its own body: rebuilt from its parts it would
		// no longer decrypt in the owner's app, or its signature would fail. When the header section
		// already ended within 64 KiB (headerBlock !== null), reuse it instead of scanning raw twice;
		// otherwise fall back to fullHeaderSection so oversized headers cannot disguise PGP/MIME.
		const pgp = pgpKind(headerBlock ?? fullHeaderSection(stored!.raw));
		let kept = pgp ? topEntity(stored!.raw) : null;
		// Without the entity there is nothing to keep, and rebuilding PGP/MIME would hand the owner
		// something their app cannot open. Refuse instead of sending a broken message.
		if (pgp && !kept) return await skip("unreadable PGP/MIME message");
		let email: Email;
		try {
			email = await PostalMime.parse(stored!.raw, { attachmentEncoding: "arraybuffer" });
			parsedEmail = email;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return await skip(`unreadable message: ${detail.slice(0, 200)}`, "other");
		} finally {
			// Drop local ref; drop cachedStored immediately if mailbox storage is off or the message exceeds
			// the mailbox cap (keep only its 32 KiB header block so up to 25 MiB can be reclaimed before rebuild/PGP).
			if (settings.mailboxEnabled && stored && stored.raw.byteLength > maxMailboxMessageBytes(env, config, settings)) {
				cachedHeaders = extractHeaderBlock(new Uint8Array(stored.raw));
				cachedSize = stored.raw.byteLength;
				cachedStored = null;
			}
			stored = null;
			if (!settings.mailboxEnabled) cachedStored = null;
		}
		const passed = email.headers.filter((header) => header.key.toLowerCase() === LOOP_HEADER.toLowerCase()).map((header) => header.value).join(",");
		if (goesInCircles(passed, ownDomains)) return await skip("already forwarded by this Worker", "other");
		if (pgp && !mustKeep(email, pgp, kept)) kept = null;

		// The parsed From address must itself be one plain address. One that is not (a quoted
		// local part hiding another address, or multiple From addresses/headers) is not trusted:
		// the envelope sender stands in when needed, and the message is marked as unverified.
		const headerSender = parseBareEmail(email.from?.address);
		const missingOrMalformedFrom = !headerSender;
		const senderEmail = headerSender ?? parseBareEmail(event.from);
		if (!senderEmail || isReverseDomainOf(domainOf(senderEmail), [...settings.aliasDomains, aliasDomain])) return await skip("no usable sender", "other");
		const multiFrom = headerBlock !== null && !!headerSender && !hasSingleFromHeader(headerBlock);
		const spoofed = missingOrMalformedFrom || multiFrom || headerBlock === null || dmarcFailedAtCloudflare(firstAuthenticationResults(headerBlock));
		pendingMeta.original_message_id = ensureAngle(email.messageId);
		// The unsubscribe of a sender that failed DMARC is not trusted: unsubscribing blocks it instead.
		pendingMeta.original_unsubscribe = spoofed ? null : (usableUnsubscribe(headerValue(email, "List-Unsubscribe"))?.slice(0, MAX_UNSUBSCRIBE_LENGTH) ?? null);
		pendingMeta.original_unsubscribe_post = /^\s*List-Unsubscribe=One-Click\s*$/i.test(headerValue(email, "List-Unsubscribe-Post") ?? "") ? 1 : 0;
		pendingMeta.subject = email.subject?.slice(0, 500) ?? null;
		// Filters run before a contact is made, so a blocked sender gets no reverse alias. The
		// envelope sender is checked too: the From header alone is the sender's to choose. So is every
		// other address in From, or a blocked sender would get through by naming someone else first.
		const envelopeSender = parseBareEmail(event.from);
		const named = namedSenders(email.headers.filter((header) => header.key === "from").map((header) => header.value));
		if (named.length > MAX_FROM_ADDRESSES) return await skip("too many From addresses", "other");
		const otherSenders = [...named, ...(envelopeSender ? [envelopeSender] : [])];
		if (!resend) {
			const blocked = await matchBlockedSenders(db, aliasAddress, senderEmail, otherSenders);
			if (blocked.blocklist) return await skip(`blocklist: ${blocked.blocklist.value}`, "blocked_sender");
			if (blocked.contact) return await skip("sender is blocked", "blocked_sender");
			if (alias.forward_mode === "no_promotions" && isPromotional(email.headers)) return await skip("promotional mail is blocked for this alias", "promotions");
		}
		if (email.attachments.length > MAX_ATTACHMENTS) {
			const skipped = await skip(`${email.attachments.length} attachments (at most ${MAX_ATTACHMENTS})`, "other");
			// With no copy in the built-in mailbox either, the sender has to learn that it did not arrive.
			return archivedWhole ? skipped : { ...skipped, status: 413 };
		}

		// A display name from a message that failed DMARC is not trusted to rename a contact, but rules see it.
		const writtenName = email.from?.name?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_NAME_LENGTH) || null;
		const senderName = spoofed ? null : writtenName;
		const contact = await ensureContact(db, aliasAddress, senderEmail, senderName, settings.includeSenderInReverseAlias);
		pendingMeta.contact_id = contact.id;
		if (contact.blocked && !resend) return await skip("sender is blocked", "blocked_sender");
		// A block ends the list of rules. For a message sent on in spite of it that action is taken out beforehand, so
		// that a rule further down, one that encrypts say, still has its turn.
		const remaining = resend && withoutActions(await activeRules(db, "forwards"), resend.folder === "INBOX" ? ["block", "quarantine", "store"] : ["block", "quarantine"]);
		// A sender can have an address of its own (set by an unsubscribe, say).
		const ruleSenders = [...new Set([senderEmail, ...otherSenders])];
		const rules = await runRules(db, "forwards", {
			sender: senderEmail,
			senders: ruleSenders,
			envelopeSender,
			// Only the header Email Routing put there says so; mail from Mailflare has no such verdict here.
			envelopeVerified: !!input.head && !!envelopeSender && headerBlock !== null && spfPassedAtCloudflare(domainOf(envelopeSender), firstAuthenticationResults(headerBlock)) === true,
			displayFrom: writtenName,
			spoofed,
			subject: email.subject ?? "",
			alias: aliasAddress,
			aliasDescription: alias.note,
			recipient: destination,
			extension,
		}, remaining);
		await callWebhooks(config.signingSecret, rules.webhooks, { alias: aliasAddress, sender: senderEmail, subject: email.subject ?? "" }, ownHosts(config), settings.webhooksPerMinute);
		if (rules.block) return await skip(`blocked by the rule ${rules.block}`, "rule_block");
		if (rules.quarantineInMailbox) return await skip("quarantined by rule", "rule_block");
		if (rules.aliasDescription) {
			await db.prepare("UPDATE aliases SET note = ?, updated_at = ? WHERE address = ?").bind(rules.aliasDescription, now(), aliasAddress).run();
		}
		if (rules.addLabels?.length) {
			await attachRuleLabels(db, aliasAddress, rules.addLabels);
		}
		// A rule's Forward to comes first, then the sender's own address, then the alias's target(s).
		const ruleRecipient = await ruleTargetOf(db, settings, rules.forwardTo, aliasDomain);
		const targetList = ruleRecipient
			? [ruleRecipient]
			: contact.destination && (contact.destination === LOCAL_MAILBOX_ADDRESS || !isOwnAddress(contact.destination, [...settings.aliasDomains, aliasDomain]))
				? [contact.destination]
				: aliasTargets;
		if (rules.storeInMailbox || (targetList.length === 1 && targetList[0] === LOCAL_MAILBOX_ADDRESS)) {
			if (resend?.folder === "INBOX") return await skip("this mail is only kept in the built-in mailbox, where it already is", "other");
			const local = await keepLocally();
			const sentAt = now();
			await db.batch([
				db
					.prepare(
						`UPDATE forwards
						 SET status = 'sent', error = ?, original_message_id = ?, original_unsubscribe = ?, original_unsubscribe_post = ?,
						     subject = ?, contact_id = ?, recipient_email = ?, mailbox_message_id = ?, updated_at = ?
						 WHERE id = ?`,
					)
					.bind(
						local.note,
						pendingMeta.original_message_id ?? null,
						pendingMeta.original_unsubscribe ?? null,
						pendingMeta.original_unsubscribe_post ?? 0,
						pendingMeta.subject ?? null,
						contact.id,
						LOCAL_MAILBOX_ADDRESS,
						local.id,
						sentAt,
						forwardId,
					),
				db.prepare("UPDATE contacts SET forward_count = forward_count + 1, last_forward_at = ? WHERE id = ?").bind(sentAt, contact.id),
				db.prepare("UPDATE aliases SET last_used_at = ? WHERE address = ?").bind(sentAt, aliasAddress),
			]);
			return { status: 200, result: "stored in mailbox" };
		}
		const externalTargets = targetList.filter((addr) => addr !== LOCAL_MAILBOX_ADDRESS);
		// Sent on from the inbox it is there already, which does not make up for an address that did not get it.
		const alsoStoreLocal = targetList.includes(LOCAL_MAILBOX_ADDRESS) && resend?.folder !== "INBOX";
		const policyMap = await recipientPolicies(db, externalTargets);
		const policies = externalTargets.map((addr) => ({ email: addr, policy: policyMap.get(normalizeEmail(addr))! }));
		const activeTargets = policies.filter((item) => item.policy.active);
		if (!activeTargets.length && !alsoStoreLocal) return await skip("recipient is deactivated", "alias_off");
		// Free up to 25 MiB before the message is rebuilt or encrypted, when nothing after this stores it (no
		// more skips from here). It is kept whole or not at all: a cut one would be stored as if it were complete.
		if (!settings.storeFailed && !settings.storeForwardedCopy && !alsoStoreLocal) cachedStored = null;
		lastRecipientEmail = activeTargets[0]?.email ?? LOCAL_MAILBOX_ADDRESS;

		// Thread forwarded copies together: point at the copies the user's client already has.
		const parentIds = [...parseMessageIds(email.inReplyTo), ...parseMessageIds(email.references).slice(-MAX_REFERENCES)];
		const toForwarded = await mapOriginalToForwarded(db, aliasAddress, parentIds);
		const inReplyTo = parseMessageIds(email.inReplyTo).map((id) => toForwarded.get(id) ?? id)[0];
		const references = parseMessageIds(email.references)
			.map((id) => toForwarded.get(id) ?? id)
			.slice(-MAX_REFERENCES);

		// The banner and the spoof warning are in the language set for forwarded mail.
		await loadLocale(settings.language);
		const sign = (purpose: string, payload: string) => signToken(config.signingSecret, purpose, payload, LINK_TTL_SECONDS);
		const warnInBanner = spoofed && (settings.spamWarningBehaviour === "both" || settings.spamWarningBehaviour === "banner");
		const effectiveBannerLocation =
			rules.bannerLocation === "off" && warnInBanner
				? settings.bannerLocation === "off"
					? "off"
					: settings.bannerLocation
				: (rules.bannerLocation ?? settings.bannerLocation);
		const inlinePgp = !email.html && !email.attachments.length && isInlinePgpArmor(email.text ?? "");
		const encryptedAlready = (kept !== null && pgp === "encrypted" && isValidPgpMimeEncrypted(email)) || inlinePgp;
		// Never prepend a plaintext banner onto an unencrypted inline-PGP message when a recipient requires encryption.
		const suppressInlineBanner =
			inlinePgp &&
			activeTargets.some(
				({ email: recipient, policy }) =>
					rules.encryption === true || (rules.encryption === undefined && (policy.shouldEncrypt || settings.pgpRecipients.includes(normalizeEmail(recipient)))),
			);
		// Without a known origin there is nowhere for the banner's links to point.
		const banner: BannerInfo | null =
			effectiveBannerLocation !== "off" && origin && !suppressInlineBanner
				? {
						alias: aliasAddress,
						sender: contact.name ? `${sanitizeDisplayName(contact.name)} <${contact.email}>` : contact.email,
						blockUrl: `${origin}/action/${await sign("action", `block~${forwardId}`)}`,
						disableUrl: `${origin}/action/${await sign("action", `disable~${forwardId}`)}`,
						spoofWarning: warnInBanner,
					}
				: null;
		// The owner wants the attachments gone, and they are part of what is signed. An encrypted message is
		// nothing but its two parts: without them the owner would get an empty one.
		if (rules.removeAttachments && pgp === "signed") kept = null;
		// Where the banner cannot go (it is off, or the message is kept as it came), its warning is in the subject.
		const warnInSubject = spoofed && (settings.spamWarningBehaviour === "both" || settings.spamWarningBehaviour === "subject" || (warnInBanner && (!banner || !!kept)));
		// A kept body is sent as it came: no banner and no tracker removal can go into it.
		const hasPgpKey = email.attachments.some(isPgpKeyAttachment);
		const needsRebuilt = !kept || (pgp === "signed" && activeTargets.some((t) => t.policy.removePgpSignatures || (t.policy.removePgpKeys && hasPgpKey)));
		const body: { html?: string; text?: string; trackersRemoved: number } = needsRebuilt
			? await transformForward(
					{ html: email.html ?? undefined, text: email.text ?? undefined },
					{ removeTrackers: settings.removeTrackers, banner, bannerLocation: effectiveBannerLocation === "bottom" ? "bottom" : "top", t: translator(settings.language) },
				)
			: { trackersRemoved: 0 };

		const reverseAddress = reverseAddressOf(contact.reverse_local, reverseDomain);
		// A calendar client answers an invitation straight to its ORGANIZER, from the owner's real
		// mailbox. Each organizer becomes a reverse alias, so the answer comes back through here
		// like a reply (which puts the alias in place of the owner's address).
		// Only the first few get one of their own, and none that is blocked: the answer to any other goes
		// to the sender of the message.
		const calendarReplacements: Replacement[] = [];
		const ownOrganizer = (organizer: string) =>
			organizer === normalizeEmail(destination) ||
			activeTargets.some((t) => organizer === normalizeEmail(t.email)) ||
			isOwnAddress(organizer, [...settings.aliasDomains, aliasDomain]) ||
			isReverseDomainOf(domainOf(organizer), settings.aliasDomains);
		if (needsRebuilt) {
			const organizers = email.attachments.flatMap((attachment, index) => {
				const { filename, type } = cleanAttachment(attachment, index);
				return carriesAddresses(type, filename) === "calendar" ? calendarOrganizers(attachment.content as ArrayBuffer) : [];
			});
			const candidates = [...new Set(organizers)].filter((address) => !ownOrganizer(address)).slice(0, MAX_ORGANIZERS);
			if (candidates.length) {
				const orgBlStatements = blocklistStatements(db, candidates);
				const existingStmt = db
					.prepare(`SELECT * FROM contacts WHERE alias_address = ? AND email IN (${candidates.map(() => "?").join(", ")})`)
					.bind(aliasAddress, ...candidates);
				const [existingRes, ...orgBlRes] = await db.batch<Record<string, unknown>>([existingStmt, ...orgBlStatements]);
				const anyBlocked = orgBlRes.some((res) => res.results.length > 0);
				const existingByEmail = new Map(((existingRes?.results ?? []) as ContactRow[]).map((row) => [row.email, row]));
				for (const organizer of candidates) {
					if (anyBlocked && (await matchBlocklist(db, organizer))) continue;
					const existingContact = organizer === contact.email ? contact : existingByEmail.get(organizer);
					if (existingContact?.blocked) continue;
					const organizerContact = existingContact ?? (await ensureContact(db, aliasAddress, organizer, null, settings.includeSenderInReverseAlias));
					calendarReplacements.push({ from: organizer, to: reverseAddressOf(organizerContact.reverse_local, reverseDomain) });
				}
			}
		}
		const answerTo = (organizer: string | null) =>
			organizer && ownOrganizer(organizer) ? null : (calendarReplacements.find((replacement) => replacement.from === organizer)?.to ?? reverseAddress);
		const displayName = rules.displayFrom ? sanitizeDisplayName(rules.displayFrom) : formatSenderName(settings.senderFormat, contact.name, contact.email);
		const headers: Record<string, string> = {
			[LOOP_HEADER]: [...forwardedFor(passed), aliasAddress].join(", "),
			"X-Original-To": aliasAddress,
		};
		// A relative unsubscribe link would be useless; leave the header out until the origin is known.
		if (origin) {
			headers["List-Unsubscribe"] = `<${origin}/unsubscribe/${await sign("unsubscribe", forwardId)}>`;
			headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
		}
		if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
		if (references.length) headers.References = references.join(" ");

		// The banner can be hidden by the message's own CSS; a subject prefix cannot.
		const rawSubject = cleanSubjectLine(rules.subject ?? (settings.defaultEmailSubject || email.subject)) || "(no subject)";
		const finalSubject = warnInSubject ? cleanSubjectLine(`${translator(settings.language)("banner.spoofSubject")} ${rawSubject}`) : rawSubject;

		// Every key is looked up before anything goes out: a missing key found at the second
		// recipient would otherwise fail the message after the first had it already.
		// recipientPolicies() already loaded pgp_keys for every external target above.
		const plans: { recipient: string; policy: (typeof activeTargets)[number]["policy"]; pgpKey: Awaited<ReturnType<typeof anyPgpKeyFor>> }[] = [];
		const withoutKey: string[] = [];
		for (const { email: recipient, policy } of activeTargets) {
			const wantsEncryption =
				!encryptedAlready &&
				(rules.encryption !== undefined ? rules.encryption : policy.shouldEncrypt || settings.pgpRecipients.includes(normalizeEmail(recipient)));
			const pgpKey = wantsEncryption ? policy.pgpKey : null;
			if (wantsEncryption && !pgpKey) withoutKey.push(recipient);
			else plans.push({ recipient, policy, pgpKey });
		}
		const missingKey = "this forwarding address has PGP encryption on, but its key is missing";
		// The other addresses still get theirs. When there are none, that is all there is to record.
		if (withoutKey.length && !plans.length && !alsoStoreLocal) {
			const errMsg = `not sent: ${missingKey}`;
			const archivedId = settings.storeFailed ? await archive("Failed", "failed", errMsg, undefined, true) : null;
			await finish(db, forwardId, {
				...pendingMeta,
				...failedAgain,
				status: "failed",
				error: errMsg,
				recipient_email: withoutKey[0],
				...(archivedId ? { mailbox_message_id: archivedId } : {}),
			});
			return { status: 200, result: "not sent: cannot encrypt", reason: missingKey };
		}

		let firstResult: { messageId?: string } | undefined;
		// Rewritten once, however many addresses get it.
		const rewrittenCalendars = new Map<Email["attachments"][number], ArrayBuffer>();
		const { reached, failures } = await sendToEach(plans, (plan) => plan.recipient, async ({ recipient, policy, pgpKey }) => {
			const stripKeys = policy.removePgpKeys;
			const stripSigs = policy.removePgpSignatures;
			const targetKept = kept && !(pgp === "signed" && (stripSigs || (stripKeys && hasPgpKey))) ? kept : null;
			const filteredAttachments = (rules.removeAttachments ? [] : email.attachments).filter(
				(attachment) => !(stripKeys && isPgpKeyAttachment(attachment)) && !(stripSigs && isPgpSignatureAttachment(attachment)),
			);
			const outgoing = {
				from: displayName ? { name: displayName, email: reverseAddress } : reverseAddress,
				to: { name: aliasAddress, email: recipient },
				replyTo: reverseAddress,
				subject: finalSubject,
				headers,
				...(body.html ? { html: body.html } : {}),
				text: body.text ?? (body.html ? undefined : ""),
				attachments: filteredAttachments.map((attachment, index) => {
					const { filename, type, contentId } = cleanAttachment(attachment, index);
					let content: ArrayBuffer;
					if (carriesAddresses(type, filename) === "calendar") {
						let rewritten = rewrittenCalendars.get(attachment);
						if (!rewritten) {
							rewritten = rewriteOrganizers(rewriteAttachment(attachment.content as ArrayBuffer, "calendar", calendarReplacements), answerTo);
							rewrittenCalendars.set(attachment, rewritten);
						}
						content = rewritten;
					} else {
						content = attachment.content as ArrayBuffer;
					}
					return (attachment.disposition === "inline" || attachment.related) && contentId
						? { disposition: "inline" as const, contentId, filename, type, content }
						: { disposition: "attachment" as const, filename, type, content };
				}),
			};
			// Inline PGP carries one text part only: with attachments, PGP/MIME keeps them. Nor can it hide a
			// subject, which would go out in the clear for an address set to hide it.
			const inline = !!pgpKey && policy.inlineEncryption && !policy.protectedHeaders && !pgpKey.hide_subject && !targetKept && outgoing.attachments.length === 0;
			const result: { messageId?: string } = pgpKey
				? inline
					? await sendInlineEncrypted(env, outgoing, pgpKey)
					: await sendEncrypted(env, outgoing, { ...pgpKey, hide_subject: policy.protectedHeaders ? 1 : pgpKey.hide_subject }, targetKept ?? undefined)
				: targetKept
					? await sendKept(env, outgoing, targetKept)
					: ((await env.EMAIL.send(outgoing)) as { messageId?: string } | undefined) ?? {};
			firstResult ??= result;
		}, alsoStoreLocal);
		const partialFailures = [...withoutKey.map((address) => `${address}: ${missingKey}`), ...failures];
		const archivedId =
			alsoStoreLocal || settings.storeForwardedCopy
				? await archive(
						"INBOX",
						alsoStoreLocal ? "local_mailbox" : "forwarded_copy",
						alsoStoreLocal ? "stored in built-in mailbox" : "copy of forwarded mail",
						undefined,
						true,
					)
				: null;
		// Nobody else got it, so this was the only copy: failed, so the sending server tries again.
		if (!reached.length && !archivedId) throw new Error(["not stored in the built-in mailbox", ...partialFailures].join("; "));
		if (alsoStoreLocal && !archivedId) partialFailures.push("the built-in mailbox");
		const result = firstResult ?? {};
		if (partialFailures.length) console.error("Forwarded to some recipients only", event.messageId, partialFailures.join("; "));

		// The message is out. Record all metadata and stats in one batch (2 forwards writes total per email),
		// and never report a failure from here on: a retry would send it a second time.
		const sentAt = now();
		try {
			await db.batch([
				db
					.prepare(
						`UPDATE forwards
						 SET status = 'sent', original_message_id = ?, original_unsubscribe = ?, original_unsubscribe_post = ?,
						     subject = ?, contact_id = ?, forwarded_message_id = ?, trackers_removed = ?, recipient_email = ?,
						     error = ?, mailbox_message_id = COALESCE(?, mailbox_message_id), updated_at = ?
						 WHERE id = ?`,
					)
					.bind(
						pendingMeta.original_message_id ?? null,
						pendingMeta.original_unsubscribe ?? null,
						pendingMeta.original_unsubscribe_post ?? 0,
						pendingMeta.subject ?? null,
						contact.id,
						ensureAngle(result.messageId) ?? null,
						body.trackersRemoved,
						reached[0] ?? LOCAL_MAILBOX_ADDRESS,
						partialFailures.length ? `not sent to ${partialFailures.join("; ")}`.slice(0, 1000) : null,
						archivedId,
						sentAt,
						forwardId,
					),
				db.prepare("UPDATE contacts SET forward_count = forward_count + 1, last_forward_at = ? WHERE id = ?").bind(sentAt, contact.id),
				db.prepare("UPDATE aliases SET last_used_at = ? WHERE address = ?").bind(sentAt, aliasAddress),
			]);
		} catch (error) {
			console.error("Forwarded, but recording it failed", event.messageId, error instanceof Error ? error.message : error);
		}
		return { status: 200, result: "forwarded" };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// A message Mailflare no longer has, or one too large to send, will never succeed. Too
		// large is reported as such, so mail delivered directly can be refused with a bounce.
		if (error instanceof MailflareError && (error.status === 404 || error.status === 413)) {
			await finish(db, forwardId, {
				...pendingMeta,
				...(lastRecipientEmail ? { recipient_email: lastRecipientEmail } : {}),
				status: "skipped",
				error: message.slice(0, 1000),
			});
			return { status: error.status === 413 ? 413 : 200, result: `skipped: ${message.slice(0, 200)}` };
		}
		const archivedId = settings.storeFailed ? await archive("Failed", "failed", message.slice(0, 1000), undefined, true) : null;
		await finish(db, forwardId, {
			...pendingMeta,
			...failedAgain,
			...(lastRecipientEmail ? { recipient_email: lastRecipientEmail } : {}),
			...(archivedId ? { mailbox_message_id: archivedId } : {}),
			status: "failed",
			error: message.slice(0, 1000),
		});
		console.error("Forward failed", event.messageId, message);
		return { status: 500, result: "failed", reason: message };
	}
}

/**
 * Sends a message to each recipient, one after another. One address that does not work (not verified any more,
 * say) must not keep the message from the others, whatever their order. Throws only when nobody got it: Email
 * Routing then tries the whole message again. Once a copy is out that would send it twice, so an address that
 * failed gets its second try here, and what still fails is only noted. With `alsoKept` the built-in mailbox is
 * one of the others: it gets the message next, whoever else did not.
 */
async function sendToEach<T>(targets: T[], addressOf: (target: T) => string, send: (target: T) => Promise<void>, alsoKept: boolean): Promise<{ reached: string[]; failures: string[] }> {
	const reached: string[] = [];
	const failures: string[] = [];
	const failed: T[] = [];
	let firstError: unknown;
	for (const target of targets) {
		try {
			await send(target);
			reached.push(addressOf(target));
		} catch (error) {
			if (!failed.length) firstError = error;
			failed.push(target);
		}
	}
	if (failed.length && !reached.length && !alsoKept) throw firstError;
	for (const target of failed) {
		try {
			await send(target);
			reached.push(addressOf(target));
		} catch (error) {
			failures.push(`${addressOf(target)}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
		}
	}
	return { reached, failures };
}

/**
 * Forwards a message from the built-in mailbox (Failed or Skipped, say) because the owner asks for it: it goes
 * out even when its alias is off or its sender blocked.
 */
export async function resendMailboxMessage(env: Env, config: AppConfig, messageId: string): Promise<{ ok: boolean; detail: string }> {
	const msg = await getMailboxMessage(env.DB, messageId);
	if (!msg || !msg.alias_address) return { ok: false, detail: "Message not found or has no target alias." };
	if (isOwnMail(msg)) return { ok: false, detail: "An outbound message cannot be resent through inbound forwarding." };
	const raw = await readMailboxRaw(env, config, msg);
	if (!raw) return { ok: false, detail: "No raw message copy is stored for this entry." };
	// Copied only when it is a part of a larger buffer: it can be 25 MB.
	const rawBuffer = (raw.byteLength === raw.buffer.byteLength ? raw.buffer : raw.slice().buffer) as ArrayBuffer;
	const outcome = await forwardMessage(env, config, {
		key: `resend:${msg.id}:${now()}:${crypto.randomUUID().slice(0, 8)}`,
		aliasAddress: msg.alias_address,
		envelopeFrom: msg.from_address || undefined,
		origin: config.siteOrigin,
		load: async () => ({ mailboxId: "", raw: rawBuffer }),
		size: raw.byteLength,
		resend: { id: msg.id, folder: msg.folder },
	});
	if (outcome.status === 200 && (outcome.result === "forwarded" || outcome.result === "stored in mailbox")) {
		// It is out: an error in marking it must not make the owner send it again.
		await Promise.all([
			updateMailboxFlags(env.DB, msg.id, { add: [RESENT_FLAG] }, msg),
			...(msg.forward_id ? [env.DB.prepare("UPDATE forwards SET resent_at = ?, updated_at = ? WHERE id = ?").bind(now(), now(), msg.forward_id).run()] : []),
		]).catch((error) => console.error("Resent, but marking it failed", msg.id, error instanceof Error ? error.message : error));
		return { ok: true, detail: outcome.result };
	}
	return { ok: false, detail: outcome.reason ?? outcome.result };
}

/** Re-sends a failed delivery by its forwards.id (addy.io POST /v1/failed-deliveries/:id/resend). */
export async function resendStoredForward(env: Env, config: AppConfig, forwardId: string): Promise<{ ok: boolean; detail: string }> {
	const msg = await getMailboxMessageByForwardId(env.DB, forwardId);
	if (!msg) return { ok: false, detail: "No stored copy of this failed delivery was found." };
	return resendMailboxMessage(env, config, msg.id);
}

/**
 * Where a rule's Forward to may send: one of the owner's forwarding addresses (an alias's or the
 * default one). A rule saved before that was required, or whose address no alias uses any more,
 * falls back to the usual destination.
 */
async function ruleTargetOf(db: D1Database, settings: Settings, address: string | undefined, aliasDomain: string): Promise<string | null> {
	if (!address || isOwnAddress(address, [...settings.aliasDomains, aliasDomain])) return null;
	const known = await listKnownDestinationEmails(db, settings);
	return known.has(address.toLowerCase()) ? address : null;
}

async function attachRuleLabels(db: D1Database, aliasAddress: string, targets: string[]): Promise<void> {
	const existing = await listLabels(db);
	const matchedIds: string[] = [];
	for (const raw of targets) {
		const lower = raw.trim().toLowerCase();
		const found = existing.find((l) => l.id === raw || l.name.toLowerCase() === lower);
		if (found) matchedIds.push(found.id);
	}
	if (matchedIds.length) await toggleAliasLabels(db, [aliasAddress], matchedIds, true);
}

/** A Subject header's value with its RFC 2047 encoded words decoded, as a rule should see it. */
async function decodedSubject(value: string | null): Promise<string> {
	const subject = (value ?? "").replace(/[\r\n]+/g, " ");
	if (!subject.includes("=?")) return subject;
	try {
		return (await PostalMime.parse(`Subject: ${subject}\r\n\r\n`)).subject ?? subject;
	} catch {
		return subject;
	}
}
