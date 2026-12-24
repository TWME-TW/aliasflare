import PostalMime, { addressParser, type Email } from "postal-mime";
import type { AppConfig } from "./config";
import { bytesToBase64 } from "./crypto";
import { siteOf } from "./unsubscribe";
import { ensureAlias, ensureContact, type AliasRow, type ContactRow, getContactByReverseLocal, getContactsByReverseLocals, mapForwardedToOriginal, now, recordEvent } from "./db";
import {
	cleanSubjectLine,
	domainOf,
	extractEmail,
	findAddressesOnDomain,
	normalizeEmail,
	parseBareEmail,
	parseMessageIds,
	replaceAddresses,
	reverseAddress,
	reverseLocalOf,
	type Replacement,
	cleanAttachment,
} from "./format";
import { mailflareReady } from "./config";
import { aliasDomainOfReverse, isOwnAddress, isReverseDomainOf, reverseDomainFor } from "./domains";
import { mailflareConfig, sendViaMailflare } from "./mailflare";
import { loadSettings, type Settings } from "./settings";
import { MAX_MESSAGE_BYTES } from "./mailflare";
import { FREE_PLAN_REWRITE_BYTES, LOOP_HEADER } from "./forward";
import { headerSection, readLimited } from "./streams";
import { attachmentSearchText, carriesAddresses, isOpaqueSigned, MAX_NESTED_EML_PARSES, namesOwner, rewriteAttachment, rewriteContentId, scrubAttachedMessage, scrubContentId, topMediaType } from "./attachments";
import { listKnownDestinationEmails } from "./compat/aliases";
import { domainRowStatement, type DomainRow } from "./domain-settings";
import { effectiveAliasDestinations, recipientPolicy } from "./recipients";
import { ruleForwardAddresses, runRules } from "./rules";
import { OUTBOUND_ATTACHMENT_LIMITS, sendOutbound, unsendableAttachments } from "./outbound";
import { extractHeaderBlock, maxMailboxMessageBytes, storeMailboxMessage } from "./mailbox";

/** Mailflare's limit per message. */
const MAX_ATTACHMENTS = 10;
const MAX_SENDING_ATTACHMENTS = 50;
const MAX_REFERENCES = 10;

/**
 * Reads the first Authentication-Results header of a raw message. Cloudflare Email
 * Routing prepends its own, so the first one is the only one that can be trusted.
 */
export function firstAuthenticationResults(rawHeaders: string): string | null {
	const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ");
	for (const line of unfolded.split(/\r?\n/)) {
		const match = line.match(/^authentication-results:\s*(.*)$/i);
		if (match) return match[1] ?? "";
	}
	return null;
}

/**
 * Splits an Authentication-Results value (RFC 8601) into its clauses at top-level
 * semicolons. Comments are dropped and quoted strings kept whole, so a semicolon or a
 * "dmarc=pass" inside a quoted address or a comment cannot start a clause of its own.
 */
export function authResultClauses(value: string): string[] {
	const clauses: string[] = [];
	let current = "";
	let depth = 0;
	let quoted = false;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		if (quoted) {
			current += ch;
			if (ch === "\\") current += value[++i] ?? "";
			else if (ch === '"') quoted = false;
		} else if (depth > 0) {
			if (ch === "\\") i++;
			else if (ch === "(") depth++;
			else if (ch === ")") depth--;
		} else if (ch === '"') {
			quoted = true;
			current += ch;
		} else if (ch === "(") {
			depth = 1;
			current += " ";
		} else if (ch === ";") {
			clauses.push(current.trim());
			current = "";
		} else current += ch;
	}
	clauses.push(current.trim());
	return clauses;
}

/**
 * True when Cloudflare's own Authentication-Results has exactly one DMARC result, it is
 * a pass, and (when a domain is expected) it names that domain as the From domain.
 */
export function dmarcPassedByCloudflare(value: string | null, fromDomain?: string): boolean {
	if (!value) return false;
	const [authserv, ...results] = authResultClauses(value);
	if (authserv?.split(/\s+/)[0]?.toLowerCase() !== "mx.cloudflare.net") return false;
	const dmarc = results.filter((result) => /^dmarc\s*=/i.test(result));
	if (dmarc.length !== 1 || !/^dmarc\s*=\s*pass\b/i.test(dmarc[0]!)) return false;
	if (!fromDomain) return true;
	// Strip quoted strings before reading header.from so a quoted comment/value cannot forge it.
	const unquoted = dmarc[0]!.replace(/"(?:[^"\\]|\\.)*"/g, '""');
	const matches = [...unquoted.matchAll(/(?:^|\s)header\.from\s*=\s*([A-Za-z0-9.-]+)(?=\s|$)/gi)];
	if (matches.length !== 1) return false;
	return matches[0]![1]!.toLowerCase() === fromDomain.toLowerCase();
}

/**
 * Strips RFC 5322 comments `(…)` (including nested comments) while respecting double-quoted strings and escapes.
 * Null when one of them does not end: where the address is then depends on who reads it.
 */
function stripHeaderCommentsAndQuotes(raw: string): string | null {
	let out = "";
	let inQuote = false;
	let commentDepth = 0;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i]!;
		if (commentDepth > 0) {
			if (ch === "\\" && i + 1 < raw.length) i += 1;
			else if (ch === "(") commentDepth += 1;
			else if (ch === ")") commentDepth -= 1;
			continue;
		}
		if (inQuote) {
			if (ch === "\\" && i + 1 < raw.length) i += 1;
			else if (ch === '"') {
				inQuote = false;
				out += '""';
			}
			continue;
		}
		if (ch === "(") {
			commentDepth = 1;
			out += " ";
		} else if (ch === '"') {
			inQuote = true;
		} else {
			out += ch;
		}
	}
	return commentDepth > 0 || inQuote ? null : out;
}

function singleParsedMailbox(raw: string): string | null {
	const entries = addressParser(raw, { flatten: false });
	if (entries.length !== 1) return null;
	const entry = entries[0]!;
	if ("group" in entry && entry.group !== undefined) return null;
	return parseBareEmail(entry.address);
}

/**
 * The value of the sole From header when the raw header block has exactly one holding a single
 * address (no list or group), or null. Unlike singleSender, Sender headers may differ (e.g. lists).
 */
export function singleFromHeader(rawHeaders: string): string | null {
	if (/\r(?!\n)/.test(rawHeaders)) return null;
	const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
	const fromHeaders = unfolded.filter((line) => /^from\s*:/i.test(line));
	if (fromHeaders.length !== 1) return null;
	const raw = fromHeaders[0]!.replace(/^from\s*:/i, "");
	const stripped = stripHeaderCommentsAndQuotes(raw);
	if (stripped === null) return null;
	// A comma, semicolon or colon outside <...> means a list or a group.
	const outsideAngles = stripped.split(/<[^<>]*>/);
	if ((stripped.match(/@/g) ?? []).length !== 1 || outsideAngles.some((part) => /[,;:]/.test(part))) return null;
	// Also confirm via RFC 5322 addressParser that no hidden list or group survives comment/quote stripping.
	const entries = addressParser(raw, { flatten: false });
	if (entries.length !== 1 || ("group" in entries[0]! && entries[0]!.group !== undefined)) return null;
	return raw.trim();
}

/**
 * True when the raw header block has exactly one From header holding a single address
 * (no list or group). Unlike singleSender, Sender headers are allowed to differ (e.g. lists).
 */
export function hasSingleFromHeader(rawHeaders: string): boolean {
	return singleFromHeader(rawHeaders) !== null;
}

/**
 * The one sender address of a message, or null unless it has exactly one From header
 * holding exactly one plain mailbox (no group, no quoted local part) and any Sender
 * header names the same address.
 */
export function singleSender(rawHeaders: string, parsedFrom: string | undefined): string | null {
	// A carriage return on its own ends a line for some servers and not for others.
	if (/\r(?!\n)/.test(rawHeaders)) return null;
	const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
	const fromHeaders = unfolded.filter((line) => /^from\s*:/i.test(line));
	if (fromHeaders.length !== 1) return null;
	const rawFromVal = fromHeaders[0]!.replace(/^from\s*:/i, "");
	if (!singleFromHeader(rawHeaders)) return null;
	const rawFrom = singleParsedMailbox(rawFromVal);
	if (!rawFrom) return null;
	if (!parsedFrom || /["<>()\s,;:\\]/.test(parsedFrom) || !/^[^@]+@[^@]+\.[^@]+$/.test(parsedFrom)) return null;
	const from = parsedFrom.toLowerCase();
	if (rawFrom !== from) return null;
	// Every Sender header, not just the first, has to name the same single address.
	const senders = unfolded.filter((line) => /^sender\s*:/i.test(line));
	if (senders.length > 1) return null;
	if (senders.length === 1 && singleParsedMailbox(senders[0]!.replace(/^sender\s*:/i, "")) !== from) return null;
	return from;
}

/** Signed block, turn-off and unsubscribe links of this service, with any host in front. */
const SIGNED_PATH =
	/\/(?:action|unsubscribe)\/(?:(?:block|disable)(?:~|%7e|&#0*126;|&#x0*7e;|&tilde;))?fw(?:_|%5f)[0-9a-f]{32}(?:\.|%2e)\d+(?:\.|%2e)[A-Za-z0-9_-]+/gi;
const URL_CHAR = /[^\s"'<>]/;

/**
 * Replaces each URL that ends in a signed path. The path is found first and the URL's start
 * walked back to: a pattern starting at "https://" with an open-ended host retried at every
 * "http" of a large body and took seconds. The walk stops at the previous match.
 */
function stripSignedUrls(body: string): string {
	let out = "";
	let done = 0;
	let scanned = 0;
	for (const match of body.matchAll(SIGNED_PATH)) {
		const floor = Math.max(done, scanned);
		let start = match.index;
		while (start > floor && URL_CHAR.test(body[start - 1]!)) start -= 1;
		scanned = match.index + match[0].length;
		const scheme = body.slice(start, match.index).search(/https?:\/\/[^\s"'<>]/i);
		if (scheme < 0) continue;
		out += `${body.slice(done, start + scheme)}[link removed]`;
		done = scanned;
	}
	return out + body.slice(done);
}
/**
 * The token of such a link on its own, wherever it appears: with "~" written as %7E or an HTML
 * entity, or inside a link a mail filter wrapped (Safe Links and the like), the URL above does
 * not match, but the token still works, so it is removed too.
 */
const SIGNED_TOKEN =
	/(?:(?:block|disable)(?:~|%7e|&#0*126;|&#x0*7e;|&tilde;))?fw(?:_|%5f)[0-9a-f]{32}(?:\.|%2e)\d+(?:\.|%2e)[A-Za-z0-9_-]+/gi;

export function stripSignedLinks(body: string): string {
	return stripSignedUrls(body).replace(SIGNED_TOKEN, "[link removed]");
}

/** The ways a "+" or "@" is written in mail bodies: in mailto: links (%2B/%40) and as HTML entities. */
const ENCODED_PLUS_PATTERN = /%2b|&#0*43;|&#x0*2b;|&plus;/gi;
const ENCODED_AT_PATTERN = /%40|&#0*64;|&#x0*40;|&commat;/gi;

/**
 * Message-IDs to send on in In-Reply-To and References. A forwarded copy's ID becomes the
 * original's. An ID that maps to nothing and was made by the owner's own mail provider (the
 * owner's earlier replies), holds the owner's address or is one of a forwarded copy no longer known
 * is dropped: it would show the correspondent where the owner's real mailbox is.
 */
function threadIds(
	ids: string[],
	toOriginal: Map<string, string>,
	owners: string[],
	reverseDomain: string,
	options: { aliasDomains?: string[]; scrub?: (value: string) => string } = {},
): string[] {
	const ownSites = new Set(owners.map((owner) => siteOf(domainOf(owner))).filter(Boolean));
	const rev = reverseDomain.toLowerCase();
	const aliasDomains = options.aliasDomains ?? [];
	return ids.flatMap((id) => {
		const original = toOriginal.get(id);
		if (original) {
			const safe = parseMessageIds(original)[0];
			return safe ? [safe] : [];
		}
		const inner = id.slice(1, -1);
		if (options.scrub && options.scrub(inner) !== inner) return [];
		const domain = (inner.split("@").pop() ?? "").toLowerCase();
		const lower = id.toLowerCase();
		const telling =
			(domain.includes(".") && ownSites.has(siteOf(domain))) ||
			domain === rev ||
			(aliasDomains.length > 0 && isReverseDomainOf(domain, aliasDomains)) ||
			owners.some((owner) => lower.includes(owner));
		return telling ? [] : [id];
	});
}

/** Drops the forwarding banner from quoted HTML (where the mail client kept its attribute). */
async function removeBanner(html: string): Promise<string> {
	if (typeof HTMLRewriter === "undefined" || !html.includes("data-aliasflare-banner")) return html;
	return new HTMLRewriter()
		.on("[data-aliasflare-banner]", {
			element(element) {
				element.remove();
			},
		})
		.transform(new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
		.text();
}

/**
 * Why a message to a reverse alias is not sent on: one this Worker sent itself (a real loop, always
 * dropped), or an automatic reply (out of office, a delivery report) unless the owner lets those go
 * out. Null when it is sent.
 */
function automaticReason(headers: { key: string; value: string }[] | undefined, sendAutoReplies: boolean): string | null {
	if (!headers?.length) return null;
	if (headers.some(({ key }) => key.toLowerCase() === LOOP_HEADER.toLowerCase())) return "Not sent: a message aliasflare sent itself";
	return !sendAutoReplies && isAutoReply(headers) ? "Not sent: automatic reply" : null;
}

/** True for automatic replies (out of office, delivery reports), per RFC 3834 and common headers. */
function isAutoReply(headers: { key: string; value: string }[]): boolean {
	return headers.some(({ key, value }) => {
		const name = key.toLowerCase();
		const trimmed = value.trim().toLowerCase();
		if (name === "auto-submitted") return !!trimmed && trimmed !== "no";
		if (name === "precedence") return /^auto[-_]?reply$/i.test(trimmed);
		if (name === "x-autoreply") return /^(yes|true|1)$/i.test(trimmed);
		return false;
	});
}

/**
 * Whether the message says it is for this address. Anyone the owner once wrote to has a message signed
 * by the owner's server; sent again to an address that sends as the alias it would pass, go out, and
 * show whose alias it is. What it cannot do is name that address where it counts:
 * - A second To or Cc header, put in front of the signed one, leaves the signature intact. Mail has one of each.
 * - Not every server signs To and Cc (Microsoft 365 signs neither). One that is not signed counts only
 *   when the message came straight from the owner's server, which SPF shows and a repeated message does not have.
 * A message without anyone in To or Cc went to Bcc recipients only. No signature says who they are, and each of
 * them has the message, so it counts only when it came straight from the owner's server.
 */
export function addressedTo(rawHeaders: string, recipient: string, fromDomain: string): boolean {
	if (/\r(?!\n)/.test(rawHeaders)) return false;
	const lines = rawHeaders.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
	const valuesOf = (name: string) => lines.filter((line) => line.slice(0, Math.max(0, line.indexOf(":"))).trim().toLowerCase() === name).map((line) => line.slice(line.indexOf(":") + 1));
	const [to, cc] = [valuesOf("to"), valuesOf("cc")];
	if (to.length > 1 || cc.length > 1) return false;
	const site = siteOf(fromDomain);
	const signatures = valuesOf("dkim-signature")
		.map((value) => new Map(value.split(";").map((tag) => [tag.slice(0, Math.max(0, tag.indexOf("="))).trim().toLowerCase(), tag.slice(tag.indexOf("=") + 1).replace(/\s+/g, "").toLowerCase()] as const)))
		.filter((tags) => siteOf(tags.get("d") ?? "") === site);
	const authResults = firstAuthenticationResults(rawHeaders);
	const directFromSite = spfPassedForSite(authResults, site);
	// If Cloudflare passed DKIM for this site but no matching DKIM-Signature header could be parsed
	// (e.g. mangled tags), fail closed rather than vacuously trusting unsigned To/Cc headers.
	const vouchedFor = (name: string) =>
		directFromSite ||
		(signatures.length > 0
			? signatures.every((tags) => (tags.get("h") ?? "").split(":").includes(name))
			: !dkimPassedForSite(authResults, site));
	const named = (values: string[]) => values.flatMap((value) => addressParser(value, { flatten: true })).map((entry) => normalizeEmail(entry.address ?? "")).filter(Boolean);
	const wanted = normalizeEmail(recipient);
	const [toNames, ccNames] = [named(to), named(cc)];
	if (toNames.includes(wanted) && vouchedFor("to")) return true;
	if (ccNames.includes(wanted) && vouchedFor("cc")) return true;
	return !toNames.length && !ccNames.length && directFromSite;
}

/** Whether Cloudflare's DKIM check passed for a signing domain of this site. */
function dkimPassedForSite(authResults: string | null, site: string): boolean {
	const [authserv, ...results] = authResultClauses(authResults ?? "");
	if (authserv?.split(/\s+/)[0]?.toLowerCase() !== "mx.cloudflare.net") return false;
	return results.some((result) => {
		const domain = /^dkim\s*=\s*pass\b/i.test(result) ? result.match(/(?:^|\s)header\.d\s*=\s*"?([^\s";]+)/i)?.[1] : undefined;
		return !!domain && siteOf(domain) === site;
	});
}

/** Whether Cloudflare's SPF check passed for a sending address of this site. */
function spfPassedForSite(authResults: string | null, site: string): boolean {
	const [authserv, ...results] = authResultClauses(authResults ?? "");
	if (authserv?.split(/\s+/)[0]?.toLowerCase() !== "mx.cloudflare.net") return false;
	return results.some((result) => {
		const mailFrom = /^spf\s*=\s*pass\b/i.test(result) ? result.match(/(?:^|\s)smtp\.mailfrom\s*=\s*"?([^\s"]+)/i)?.[1] : undefined;
		return !!mailFrom && siteOf(mailFrom.slice(mailFrom.lastIndexOf("@") + 1)) === site;
	});
}

export const NOT_ADDRESSED = "this address is not in To or Cc, or your mail server did not sign those";

/** A send addressed inline (`alias+recipient=domain@alias-domain`): the alias it goes out from and who it goes to. */
export type InlineSend = { aliasAddress: string; recipient: string };

/**
 * Handles mail to a reverse alias: the user's reply (or new message) to a correspondent.
 * It must come from the alias's destination address with a DMARC pass, and is sent
 * as the alias (through Mailflare or Email Sending) so the correspondent never sees the real address.
 */
export async function handleReverseAliasMail(message: ForwardableEmailMessage, env: Env, config: AppConfig, preloaded?: Settings, inline?: InlineSend, body: () => ReadableStream<Uint8Array> = () => message.raw): Promise<void> {
	const db = env.DB;
	const recipient = normalizeEmail(message.to);
	const normalizedInline = inline
		? { aliasAddress: parseBareEmail(inline.aliasAddress), recipient: parseBareEmail(inline.recipient) }
		: null;
	if (inline && (!normalizedInline?.aliasAddress || !normalizedInline.recipient)) {
		message.setReject("This address does not exist");
		return;
	}
	const inlineTarget = normalizedInline ? { aliasAddress: normalizedInline.aliasAddress!, recipient: normalizedInline.recipient! } : undefined;
	const aliasDomain = inlineTarget ? domainOf(inlineTarget.aliasAddress) : aliasDomainOfReverse(domainOf(recipient));
	const reverseDomain = inlineTarget ? reverseDomainFor(domainOf(inlineTarget.aliasAddress)) : domainOf(recipient);
	if (!aliasDomain) {
		message.setReject("This address does not exist");
		return;
	}
	let contact: ContactRow | null;
	if (inlineTarget) {
		// An existing contact keeps its history. A new one is only written after the sender
		// is proven to be the alias owner and all checks pass, so a stranger cannot create contacts.
		contact =
			(await db.prepare("SELECT * FROM contacts WHERE alias_address = ? AND email = ?").bind(inlineTarget.aliasAddress, inlineTarget.recipient).first<ContactRow>()) ??
			({ id: "", alias_address: inlineTarget.aliasAddress, email: inlineTarget.recipient, name: null, reverse_local: "", blocked: 0, destination: null, forward_count: 0, reply_count: 0, last_forward_at: null, last_reply_at: null } as ContactRow);
	} else {
		const reverseLocal = reverseLocalOf(recipient);
		contact = reverseLocal ? await getContactByReverseLocal(db, reverseLocal) : null;
	}
	// A reverse alias only works on its own alias's domain, so one domain's reverse alias
	// cannot be used through another domain (and nothing ties the two domains together).
	if (!contact || domainOf(contact.alias_address) !== aliasDomain) {
		message.setReject("This address does not exist");
		return;
	}
	const [aliasRows, domainRows] = await db.batch<Record<string, unknown>>([db.prepare("SELECT * FROM aliases WHERE address = ?").bind(contact.alias_address), domainRowStatement(db, aliasDomain)]);
	let alias = (aliasRows!.results[0] as AliasRow | undefined) ?? null;
	if (alias?.deleted_at || (!alias && !inlineTarget)) {
		message.setReject("This address does not exist");
		return;
	}
	const settings = preloaded ?? (await loadSettings(db));
	if (!alias && !settings.aliasDomains.includes(aliasDomain)) {
		message.setReject("This address does not exist");
		return;
	}
	const domainRow = (domainRows!.results[0] as DomainRow | undefined) ?? null;
	// For existing reverse aliases (which carry an unguessable token), deactivated domains fail fast.
	// For inline sends, verify the owner + DMARC first so strangers neither learn domain status nor write events.
	if (!inlineTarget && domainRow && domainRow.active === 0) {
		await recordEvent(db, { kind: "reply", contactId: contact.id, aliasAddress: contact.alias_address, status: "rejected", detail: "Not sent: this domain is deactivated" });
		message.setReject("Not sent: this domain is deactivated");
		return;
	}
	// A reply always has to be rewritten (it goes out as the alias), so on the Free plan, with
	// 10 ms of CPU, a large one is refused with a clear reason rather than cut off midway.
	const sizeLimit = config.workersPlan === "free" ? FREE_PLAN_REWRITE_BYTES : MAX_MESSAGE_BYTES;
	let raw = message.rawSize > sizeLimit ? null : await readLimited(body(), sizeLimit);
	if (!raw) {
		// Nothing more to let go of when readLimited cancelled it.
		if (message.rawSize > sizeLimit) await body().cancel().catch(() => undefined);
		const why = config.workersPlan === "free" ? `at most ${sizeLimit / 1024} KB on the Workers Free plan` : `at most ${sizeLimit} bytes`;
		if (!inlineTarget || alias) {
			await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: `Too large: ${why}` });
		}
		message.setReject(`Message too large: ${why}`);
		return;
	}
	const headers = headerSection(raw);
	const authResults = headers === null ? null : firstAuthenticationResults(headers);
	// The sender is checked before the message is parsed, from its header block alone: a large
	// message from anyone else costs no parsing, and an unreadable/missing sender skips owner queries.
	const headerOnly = headers === null ? null : await PostalMime.parse(`${headers}\r\n\r\n`).catch(() => null);
	const headerFrom = headers === null ? null : singleSender(headers, headerOnly?.from?.address);
	if (!headerFrom) {
		if (!inlineTarget) {
			await recordEvent(db, {
				kind: "reply",
				contactId: contact.id || null,
				aliasAddress: contact.alias_address,
				status: "rejected",
				detail: "Not accepted from unknown sender (DMARC: not pass)",
			});
		}
		message.setReject("Only the owner of this alias can send through this address");
		return;
	}

	// The owner writes from one of the alias's destination addresses (or contact.destination / rule target unless attached_recipients_only).
	const attachedOnly = alias ? !!alias.attached_recipients_only : !!domainRow?.default_attached_recipients_only;
	const [knownDestinations, attachedTargets, ruleTargets] = await Promise.all([
		listKnownDestinationEmails(db, settings),
		effectiveAliasDestinations(db, alias ?? { address: contact.alias_address, destination: null }, settings, domainRow?.default_recipient),
		attachedOnly ? [] : ruleForwardAddresses(db),
	]);
	const ruleOwners = ruleTargets.filter((address) => knownDestinations.has(normalizeEmail(address)));
	const owners = [...new Set([...attachedTargets, ...(attachedOnly ? [] : [contact.destination]), ...ruleOwners].filter((value): value is string => !!value))];

	// Only the alias owner may write through a reverse alias, or anyone could send as the alias.
	const destination = owners.find((owner) => normalizeEmail(owner) === headerFrom) ?? owners[0] ?? "";
	const dmarcPass = !!destination && dmarcPassedByCloudflare(authResults, domainOf(destination));
	const namedHere = headers === null || addressedTo(headers, recipient, domainOf(destination));
	if (!destination || headerFrom !== normalizeEmail(destination) || !dmarcPass || !namedHere) {
		const claimedOwner = owners.some((owner) => normalizeEmail(owner) === headerFrom);
		// Inline sends carry no secret token, so skip D1 event writes for strangers and nonexistent aliases.
		if (!inlineTarget || (alias && claimedOwner)) {
			await recordEvent(db, {
				kind: "reply",
				contactId: contact.id || null,
				aliasAddress: contact.alias_address,
				status: "rejected",
				detail: `Not accepted from ${headerFrom} (DMARC: ${dmarcPass ? "pass" : "not pass"}${namedHere ? "" : `; ${NOT_ADDRESSED}`})`,
			});
		}
		message.setReject("Only the owner of this alias can send through this address");
		return;
	}
	if (inlineTarget && domainRow && domainRow.active === 0) {
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: "Not sent: this domain is deactivated" });
		message.setReject("Not sent: this domain is deactivated");
		return;
	}
	// Check recipient's can_reply_send and active permissions before creating any new alias or contact.
	const senderPolicy = await recipientPolicy(db, destination);
	if (!senderPolicy.active || !senderPolicy.canReplySend) {
		const why = !senderPolicy.active ? "the recipient is deactivated" : "this recipient is not allowed to reply or send";
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: `Not sent: ${why}` });
		message.setReject(`Not sent: ${why}`);
		return;
	}
	// Never allow inline sends to target an own alias or reverse-alias domain (loop + invalid contact).
	if (inlineTarget && isOwnAddress(contact.email, [...settings.aliasDomains, aliasDomain])) {
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: "Not sent: recipient address would loop" });
		message.setReject("Not sent: recipient address would loop");
		return;
	}
	// Drop automatic replies silently (no bounce, per RFC 3834) to prevent vacation/auto-responder loops.
	const incomingAutoReply = isAutoReply(headerOnly?.headers ?? []);
	// Never through an inline address, which anyone can make up: a stranger could write to the owner's
	// mailbox from one, and its out-of-office reply would be sent on to them, proving whose alias domain it is.
	const automatic = automaticReason(headerOnly?.headers, settings.sendAutoReplies && !inlineTarget);
	if (automatic) {
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: automatic });
		return;
	}
	// Even when sendAutoReplies is on, never auto-reply back to an own alias or owner mailbox (loop).
	const contactEmail = normalizeEmail(contact.email);
	if (
		incomingAutoReply &&
		(isOwnAddress(contact.email, [...settings.aliasDomains, aliasDomain]) ||
			knownDestinations.has(contactEmail) ||
			owners.some((owner) => normalizeEmail(owner) === contactEmail))
	) {
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: "Not sent: automatic reply loop" });
		return;
	}
	// The owner turned this alias or this correspondent off: an auto-reply or a stray reply
	// should not go out anyway.
	if ((alias && alias.forward_mode === "none") || contact.blocked) {
		const why = contact.blocked ? "the correspondent is blocked" : "the alias is turned off";
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: `Not sent: ${why}` });
		message.setReject(`Not sent: ${why}`);
		return;
	}
	// Distinguish a fresh outbound send from a reply: a reply either has In-Reply-To / References,
	// starts with "Re:", or answers a contact who has already emailed this alias.
	const isReply =
		!!headerOnly?.inReplyTo ||
		!!headerOnly?.references ||
		/^re\s*:/i.test((headerOnly?.subject ?? "").trim()) ||
		contact.forward_count > 0;
	const outboundKind: "replies" | "sends" = isReply ? "replies" : "sends";
	// Rules for replies/sends: the sender they test is the correspondent, the one the message goes to.
	const rules = await runRules(db, outboundKind, {
		sender: contact.email,
		subject: headerOnly?.subject ?? "",
		alias: contact.alias_address,
		aliasDescription: alias?.note ?? null,
		recipient: destination,
	});
	if (rules.block) {
		await recordEvent(db, { kind: isReply ? "reply" : "send", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: `Not sent: the rule ${rules.block}` });
		message.setReject(`Not sent: blocked by the rule ${rules.block}`);
		return;
	}

	// Parsing only reads it, so the message itself is kept rather than a second copy of up to 25 MB.
	// When the message exceeds the mailbox cap, keep only its 32 KiB header block so the raw buffer can be freed early.
	const keepFailed = settings.mailboxEnabled && settings.storeFailed;
	const failedFits = keepFailed && raw.byteLength <= maxMailboxMessageBytes(env, config, settings);
	let rawForFailed: Uint8Array | null = failedFits ? raw : null;
	const rawHeadersForFailed = keepFailed && !failedFits ? extractHeaderBlock(raw) : null;
	const rawSizeForFailed = keepFailed && !failedFits ? raw.byteLength : undefined;
	let email: Email;
	try {
		email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
	} catch (error) {
		const detail = `Unreadable message: ${error instanceof Error ? error.message : String(error)}`;
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail });
		message.setReject("This message could not be read");
		return;
	} finally {
		// Drop the raw buffer before transforms and MIME serialization so GC can reclaim it.
		raw = null;
	}
	if (isOpaqueSigned(email.headers)) {
		const why = "an S/MIME message signed as a whole names your real address. Turn signing off, or choose clear-text signing, and send it again";
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: `Not sent: ${why}` });
		message.setReject(`Not sent: ${why}`);
		return;
	}
	if (rules.removeAttachments) email.attachments = [];
	// An alias Mailflare receives also sends through Mailflare, so the reply is kept in its
	// mailbox there. Every other alias sends with the provider chosen on the Connection page.
	const viaMailflare = !!alias?.mailbox_id && mailflareReady(config);
	const ownerAddresses = [...new Set([...owners, ...knownDestinations].map(normalizeEmail))].filter((address) => address !== contactEmail);
	const signed = topMediaType(email.headers) === "multipart/signed";
	const leftOut: string[] = [];
	email.attachments = email.attachments.filter((attachment, index) => {
		const { filename, type } = cleanAttachment(attachment, index);
		if (!namesOwner(attachment, type, filename, signed, ownerAddresses)) return true;
		leftOut.push(filename);
		return false;
	});
	const limit = viaMailflare ? MAX_ATTACHMENTS : Math.min(MAX_SENDING_ATTACHMENTS, OUTBOUND_ATTACHMENT_LIMITS[config.outboundProvider]);
	if (email.attachments.length > limit) {
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: `${email.attachments.length} attachments; at most ${limit}` });
		message.setReject(`Too many attachments: at most ${limit} per message`);
		return;
	}
	// A quoted forward carries the banner with its block / turn-off links; they are the
	// owner's, so neither the banner nor any signed link may reach the correspondent.
	let html = email.html ? await removeBanner(stripSignedLinks(email.html)) : undefined;
	let text = email.text ? stripSignedLinks(email.text) : undefined;
	const replacements: Replacement[] = [];
	// Calendar answers and attached messages name addresses too; they are rewritten like the body.
	const addressParts = email.attachments.map((attachment, index) => {
		const { filename, type } = cleanAttachment(attachment, index);
		return carriesAddresses(type, filename);
	});
	if (settings.reverseAliasReplacement) {
		const searchBudget = { remaining: MAX_NESTED_EML_PARSES };
		const partTexts: string[] = [];
		for (const [index, attachment] of email.attachments.entries()) {
			partTexts.push(addressParts[index] ? await attachmentSearchText(attachment.content as ArrayBuffer, addressParts[index]!, 0, searchBudget) : "");
		}
		const attachmentMeta = email.attachments.map((attachment, index) => {
			const { filename, contentId } = cleanAttachment(attachment, index);
			return `${filename}\n${contentId ?? ""}`;
		});
		const body = [rules.subject ?? email.subject ?? "", html ?? "", text ?? "", ...attachmentMeta, ...partTexts].join("\n");
		// mailto: links and HTML bodies may encode "+" as %2B and "@" as %40 / &#64;.
		const normalizedBody = body.replace(ENCODED_PLUS_PATTERN, "+").replace(ENCODED_AT_PATTERN, "@");
		const reverseLocals = findAddressesOnDomain(normalizedBody, reverseDomain)
			.map(reverseLocalOf)
			.filter((local): local is string => !!local);
		// Only this alias's own correspondents: a reverse alias of another alias stays as it is.
		const contacts = await getContactsByReverseLocals(db, contact.alias_address, reverseLocals);
		for (const found of contacts) {
			replacements.push(
				{ from: reverseAddress(found.reverse_local, reverseDomain), to: found.email },
				{ from: `${found.reverse_local}@${reverseDomain}`, to: found.email },
			);
		}
	}
	// Always scrub the owner's own forwarding addresses from quoted replies, even when reverse-alias replacement is off.
	for (const owner of ownerAddresses) replacements.push({ from: owner, to: contact.alias_address });
	const scrubText = (value: string) => {
		let out = stripSignedLinks(value);
		if (replacements.length) out = replaceAddresses(out, replacements, { encodedPlus: true });
		return out;
	};
	const rawInReplyTo = parseMessageIds(email.inReplyTo);
	const rawReferences = parseMessageIds(email.references);
	// Map newest references before dropping own-site/reverse-domain IDs so surviving earlier IDs are never evicted by the 80-item lookup cap.
	const refLookupBudget = Math.max(0, 80 - rawInReplyTo.length);
	const recentReferences = refLookupBudget > 0 ? rawReferences.slice(-refLookupBudget) : [];
	const parentIds = [...rawInReplyTo, ...recentReferences];
	const toOriginal = await mapForwardedToOriginal(db, contact.alias_address, parentIds);
	const allAliasDomains = [...settings.aliasDomains, aliasDomain];
	const inReplyTo = threadIds(rawInReplyTo, toOriginal, ownerAddresses, reverseDomain, { aliasDomains: allAliasDomains, scrub: scrubText })[0];
	const references = threadIds(recentReferences, toOriginal, ownerAddresses, reverseDomain, { aliasDomains: allAliasDomains, scrub: scrubText }).slice(-MAX_REFERENCES);

	const ownSites = new Set(ownerAddresses.map((owner) => siteOf(domainOf(owner))).filter(Boolean));
	const scrubBudget = { remaining: MAX_NESTED_EML_PARSES };
	const files = [];
	// Rewrite inline Content-IDs before replaceAddresses(html, ...) so cid:<owner-or-reverse> links
	// still match their original Content-ID in HTML before address scrubbing runs.
	for (const [index, attachment] of email.attachments.entries()) {
		const cleaned = cleanAttachment(attachment, index);
		const scrubbedFilename = cleanAttachment({ filename: scrubText(cleaned.filename), mimeType: cleaned.type }, index).filename;
		const scrubbedCid = scrubContentId(cleaned.contentId, ownSites, scrubText, { reverseDomain, aliasDomains: allAliasDomains });
		if (html && cleaned.contentId && scrubbedCid && scrubbedCid !== cleaned.contentId) {
			html = rewriteContentId(html, cleaned.contentId, scrubbedCid);
		}
		files.push({
			...cleaned,
			filename: scrubbedFilename,
			contentId: scrubbedCid,
			inline: attachment.disposition === "inline" || !!attachment.related,
			content:
				addressParts[index] === "message"
					? await scrubAttachedMessage(attachment.content as ArrayBuffer, replacements, stripSignedLinks, {
							ownSites,
							reverseDomain,
							aliasDomains: allAliasDomains,
							removeBanner,
							owners: ownerAddresses,
							budget: scrubBudget,
						})
					: addressParts[index]
						? rewriteAttachment(attachment.content as ArrayBuffer, addressParts[index], replacements, { stripLinks: stripSignedLinks })
						: (attachment.content as ArrayBuffer),
		});
	}
	if (replacements.length) {
		if (html) html = replaceAddresses(html, replacements, { encodedPlus: true });
		if (text) text = replaceAddresses(text, replacements, { encodedPlus: true });
	}
	const refused = viaMailflare ? null : unsendableAttachments(config.outboundProvider, files.map((file) => file.filename));
	if (refused) {
		await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: refused });
		message.setReject(refused);
		return;
	}
	// Persist any new alias and contact only after every pre-send check has passed.
	if (!alias) {
		alias = await ensureAlias(db, contact.alias_address, "", {
			forwardEnabled: settings.autoForwardNewAliases,
			note: "Created from inline send",
			attachedRecipientsOnly: !!domainRow?.default_attached_recipients_only,
		});
		if (alias.deleted_at) {
			message.setReject("This address does not exist");
			return;
		}
		if (alias.forward_mode === "none" && settings.autoForwardNewAliases) {
			await recordEvent(db, { kind: "reply", contactId: contact.id || null, aliasAddress: contact.alias_address, status: "rejected", detail: "Not sent: the alias is turned off" });
			message.setReject("Not sent: the alias is turned off");
			return;
		}
	}
	if (inlineTarget && !contact.id) contact = await ensureContact(db, contact.alias_address, contact.email, null, settings.includeSenderInReverseAlias);
	const subject = cleanSubjectLine(scrubText(rules.subject ?? email.subject ?? "")) || "(no subject)";
	const rawName = alias.name || domainRow?.from_name || settings.defaultFromName || "";
	const name = rawName.replace(/[\u0000-\u001f\u007f"\\<>]/g, "").trim() || "";

	try {
		if (viaMailflare) {
			await sendViaMailflare(mailflareConfig(config), {
				mailboxId: alias.mailbox_id,
				from: name ? `"${name}" <${contact.alias_address}>` : contact.alias_address,
				to: [contact.email],
				subject,
				...(html ? { html } : {}),
				// A reply that was only the quoted banner is left with no body: send an empty text one.
				...(text ? { text } : html ? {} : { text: "" }),
				...(inReplyTo ? { inReplyTo } : {}),
				...(references.length ? { references } : {}),
				...(files.length
					? { attachments: files.map((file) => ({ filename: file.filename, type: file.type, contentBase64: bytesToBase64(new Uint8Array(file.content)) })) }
					: {}),
			});
		} else {
			const headers: Record<string, string> = {};
			if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
			if (references.length) headers.References = references.join(" ");
			if (incomingAutoReply) headers["Auto-Submitted"] = "auto-replied";
			await sendOutbound(env, config, {
				from: name ? { name, email: contact.alias_address } : contact.alias_address,
				to: contact.email,
				subject,
				headers,
				...(html ? { html } : {}),
				text: text ?? (html ? undefined : ""),
				attachments: files.map((file) => ({
					disposition: file.inline && file.contentId ? ("inline" as const) : ("attachment" as const),
					...(file.contentId ? { contentId: file.contentId } : {}),
					filename: file.filename,
					type: file.type,
					content: file.content,
				})),
			});
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.error("Reply failed", contact.id, detail);
		await recordEvent(db, { kind: isReply ? "reply" : "send", contactId: contact.id, aliasAddress: contact.alias_address, status: "failed", detail });
		if (settings.mailboxEnabled && settings.storeFailed) {
			await storeMailboxMessage(env, config, settings, {
				folder: "Failed",
				aliasAddress: contact.alias_address,
				fromAddress: contact.alias_address,
				toAddress: contact.email,
				subject,
				reason: "failed",
				reasonDetail: detail,
				raw: rawForFailed,
				parsed: email,
				...(rawForFailed === null && rawHeadersForFailed !== null ? { rawHeaders: rawHeadersForFailed, sizeBytes: rawSizeForFailed } : {}),
			}).catch(() => undefined);
		}
		// Rejecting bounces the message back to the user, who learns it was not delivered.
		message.setReject("This message could not be sent. Check the aliasflare activity log.");
		return;
	}
	rawForFailed = null;

	// The reply is out. A failure to record it must not throw: Email Routing would retry the
	// delivery and the correspondent would get the reply twice.
	try {
		const repliedAt = now();
		const contactUpdate = isReply
			? db.prepare("UPDATE contacts SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?").bind(repliedAt, contact.id)
			: db.prepare("UPDATE contacts SET sent_count = sent_count + 1, last_sent_at = ? WHERE id = ?").bind(repliedAt, contact.id);
		await db.batch([contactUpdate, db.prepare("UPDATE aliases SET last_used_at = ? WHERE address = ?").bind(repliedAt, contact.alias_address)]);
		await recordEvent(db, { kind: isReply ? "reply" : "send", contactId: contact.id, aliasAddress: contact.alias_address, status: "sent", detail: leftOut.length ? `Left out, because it names your real address: ${leftOut.join(", ")}` : undefined });
	} catch (error) {
		console.error("Reply sent, but recording it failed", contact.id, error instanceof Error ? error.message : error);
	}
}
