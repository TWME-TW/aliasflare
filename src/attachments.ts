import PostalMime from "postal-mime";
import { base64ToBytes } from "./crypto";
import { isReverseDomainOf } from "./domains";
import { addressSpellings, cleanAttachment, cleanSubjectLine, domainOf, extractEmail, parseBareEmail, parseMessageIds, replaceAddresses, sanitizeDisplayName, type Replacement } from "./format";
import { buildMime } from "./mime";
import { siteOf } from "./unsubscribe";

export type AddressPart = "calendar" | "card" | "message" | "report";

/**
 * Attachments that name people by address in plain text: calendar invitations (ORGANIZER,
 * ATTENDEE), business cards (which some mail apps add to every message), attached messages (their
 * headers) and reports about a message (delivery status, read receipts, its headers alone). The rest of a message is rewritten so the owner's real address
 * never reaches a correspondent; these parts need the same.
 */
export function carriesAddresses(type: string, filename: string): AddressPart | null {
	if (type === "text/calendar" || type === "application/ics" || /\.(ics|ifb|vcs)$/i.test(filename)) return "calendar";
	if (/^text\/(?:x-)?vcard$/.test(type) || /\.(?:vcf|vcard)$/i.test(filename)) return "card";
	if (type === "message/rfc822" || type === "message/global" || /\.eml$/i.test(filename)) return "message";
	if (type.startsWith("message/") || type === "text/rfc822-headers") return "report";
	return null;
}

/** The media type of a message as a whole, from its parsed headers. */
export function topMediaType(headers: { key: string; value: string }[] | undefined): string {
	const value = headers?.find(({ key }) => key.toLowerCase() === "content-type")?.value ?? "";
	return value.split(";")[0]!.trim().toLowerCase();
}

/**
 * True when the whole message is one signed S/MIME part: the text and the signer's certificate, which
 * names the owner's address, are inside where nothing can be replaced.
 */
export function isOpaqueSigned(headers: { key: string; value: string }[] | undefined): boolean {
	if (!/^application\/(?:x-)?pkcs7-mime$/.test(topMediaType(headers))) return false;
	const value = headers!.find(({ key }) => key.toLowerCase() === "content-type")!.value;
	return !/;\s*smime-type\s*=\s*"?(?:auth)?enveloped-data\b/i.test(value);
}

const SIGNATURE_TYPE = /^application\/(?:pgp-signature|(?:x-)?pkcs7-signature)$/;
const KEY_BEGIN = "-----BEGIN PGP PUBLIC KEY BLOCK-----";
const KEY_END = "-----END PGP PUBLIC KEY BLOCK-----";
const MAX_KEY_BYTES = 1024 * 1024;

/** The PGP public keys in a file as bytes in a string: the file itself when it is a binary key, or its armored blocks. */
function publicKeys(file: string): string[] {
	const first = file.charCodeAt(0);
	// A public key packet (tag 6) in the old or the new packet format.
	if ((first & 0xfc) === 0x98 || first === 0xc6) return [file];
	const keys: string[] = [];
	for (let at = file.indexOf(KEY_BEGIN); at >= 0; at = file.indexOf(KEY_BEGIN, at)) {
		const end = file.indexOf(KEY_END, at);
		if (end < 0) break;
		const lines = file.slice(at + KEY_BEGIN.length, end).split(/\r?\n/).map((line) => line.trim());
		// Armor headers end at the first empty line; the line with the checksum starts with "=".
		const body = lines.slice(lines.indexOf("", 1) + 1).filter((line) => !line.startsWith("=")).join("").replace(/[^A-Za-z0-9+/]+/g, "");
		const bytes = base64ToBytes(body.slice(0, body.length - (body.length % 4)));
		if (bytes) keys.push(bytesToBinary(bytes));
		at = end;
	}
	return keys;
}

/**
 * Attachments of a reply that name the owner's real address in a form that cannot be rewritten:
 * - the signature of a signed message. An S/MIME one holds the signer's certificate and a PGP one can
 *   name its user ID, and neither fits the rewritten message any more. A signature file attached to a
 *   message that is not signed is the owner's to send.
 * - a PGP public key made for one of the owner's addresses, which Thunderbird adds by itself.
 */
export function namesOwner(attachment: { content: ArrayBuffer | Uint8Array | string }, type: string, filename: string, signed: boolean, owners: string[]): boolean {
	if (signed && SIGNATURE_TYPE.test(type)) return true;
	if (type !== "application/pgp-keys" && !/\.(?:asc|gpg|pgp)$/i.test(filename)) return false;
	const bytes = typeof attachment.content === "string" ? new TextEncoder().encode(attachment.content) : new Uint8Array(attachment.content);
	if (bytes.byteLength > MAX_KEY_BYTES) return false;
	const keys = publicKeys(bytesToBinary(bytes)).map((key) => key.toLowerCase());
	return owners.flatMap(addressSpellings).some((owner) => keys.some((key) => key.includes(owner.toLowerCase())));
}

/** Bytes as a string of one character per byte, so any charset survives the round trip unchanged. */
function bytesToBinary(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return out;
}

function binaryToBytes(text: string): ArrayBuffer {
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
	return bytes.buffer;
}

/** Calendar lines longer than 75 octets are folded (a line break and a space), which can split an address. */
export const unfoldCalendar = (text: string) => text.replace(/\r?\n[ \t]/g, "");

/** Unfolds only the RFC 5322 header section of a raw message so folded addresses/links stay whole. */
function unfoldHeaders(text: string): string {
	const split = text.search(/\r?\n\r?\n/);
	if (split < 0) return text;
	return `${text.slice(0, split).replace(/\r?\n[ \t]+/g, " ")}${text.slice(split)}`;
}

const ORGANIZER_LINE = /^ORGANIZER[;:][^\r\n]*/gim;
/** A property's parameters, whose values may be quoted and then hold colons and semicolons, and what comes after them. */
const ORGANIZER_PARTS = /^ORGANIZER((?:;(?:[^":;]|"[^"]*")*)*):(.*)$/i;
/** Parameters that name another address, which some calendar apps answer instead. */
const OTHER_ADDRESS = /^(?:SENT-BY|EMAIL)\s*=/i;

/** An ORGANIZER line's parameters and its address, null where they cannot be read. A mailto: query can name others (?cc=). */
function readOrganizer(line: string): { params: string[]; address: string | null; query: boolean } {
	const [, params, value] = ORGANIZER_PARTS.exec(line) ?? [];
	const mailto = /^\s*mailto:([^?]*)/i.exec(value ?? "")?.[1]?.trim() ?? "";
	let address: string | null;
	try {
		address = parseBareEmail(decodeURIComponent(mailto));
	} catch {
		address = null;
	}
	return { params: params?.match(/;(?:[^":;]|"[^"]*")*/g) ?? [], address, query: !!value?.includes("?") };
}

/** The ORGANIZER addresses of a calendar attachment. */
export function calendarOrganizers(content: ArrayBuffer): string[] {
	const text = unfoldCalendar(bytesToBinary(new Uint8Array(content)));
	const addresses = (text.match(ORGANIZER_LINE) ?? []).map((line) => readOrganizer(line).address);
	return [...new Set(addresses.filter((address): address is string => !!address))];
}

/** Whether a calendar attachment is an invitation or the like: someone would get the answer to it. */
export const hasOrganizer = (content: ArrayBuffer): boolean => unfoldCalendar(bytesToBinary(new Uint8Array(content))).search(ORGANIZER_LINE) >= 0;

/**
 * A calendar attachment whose answers come back through aliasflare. `answerTo` says where the answer
 * to an organizer goes (null: leave that organizer as it is); it is asked with null for a line without
 * an address that can be read, since a calendar app may still find one there.
 */
export function rewriteOrganizers(content: ArrayBuffer, answerTo: (organizer: string | null) => string | null): ArrayBuffer {
	const text = unfoldCalendar(bytesToBinary(new Uint8Array(content)));
	return binaryToBytes(
		text.replace(ORGANIZER_LINE, (line) => {
			const { params, address, query } = readOrganizer(line);
			const target = answerTo(address);
			const kept = params.filter((param) => !OTHER_ADDRESS.test(param.slice(1).trimStart()));
			if (target === null && kept.length === params.length && !query) return line;
			return `ORGANIZER${kept.join("")}:mailto:${target ?? address}`;
		}),
	);
}

/** Headers that name the servers a message went through, and so where the owner's mailbox is. */
const TRANSPORT_HEADER = /^(?:x-)?(?:received|received-spf|received-from-mta|reporting-mta|delivered-to|envelope-to|original-to|original-sender|originating-ip|forwarded-(?:for|to)|return-path|authentication-results|arc-[\w-]+|google-[\w-]+):[^\r\n]*(?:\r?\n|$)/gim;

/**
 * The attachment with each address replaced and optional signed links stripped. A calendar is
 * unfolded first, which calendar readers accept. In an attached message or a report headers are
 * unfolded before scanning so folded addresses and List-Unsubscribe links are caught.
 */
export function rewriteAttachment(
	content: ArrayBuffer,
	kind: AddressPart,
	replacements: Replacement[],
	options: { stripLinks?: (text: string) => string } = {},
): ArrayBuffer {
	if (!replacements.length && !options.stripLinks) return content;
	let text = bytesToBinary(new Uint8Array(content));
	// Business cards fold their lines as calendars do.
	if (kind === "calendar" || kind === "card") text = unfoldCalendar(text);
	else text = kind === "report" ? text.replace(/\r?\n[ \t]+/g, " ").replace(TRANSPORT_HEADER, "") : unfoldHeaders(text);
	let out = replacements.length ? replaceAddresses(text, replacements, { encodedPlus: true }) : text;
	if (options.stripLinks) out = options.stripLinks(out);
	// A card without any of these addresses stays as it was, folded lines and all.
	if (out === text && (kind === "message" || kind === "card")) return content;
	return binaryToBytes(out);
}

const MAX_EML_DEPTH = 5;
// Each attached message, at any depth, costs one parse. Above the 50 attachments a reply may
// carry, so a reply forwarding many messages keeps them all; only crafted nesting runs out.
export const MAX_NESTED_EML_PARSES = 64;
export const MAX_NESTED_ATTACHMENTS = 32;

export type EmlParseBudget = { remaining: number };

/**
 * Extracts searchable plain text from a calendar or message attachment so reverse aliases inside
 * folded `.ics` lines, RFC 2047 headers, filenames, or nested `.eml` parts are discovered before rewriting.
 */
export async function attachmentSearchText(
	content: ArrayBuffer,
	kind: AddressPart,
	depth = 0,
	budget: EmlParseBudget = { remaining: MAX_NESTED_EML_PARSES },
): Promise<string> {
	const raw = new TextDecoder("latin1").decode(content);
	if (kind !== "message") return unfoldCalendar(raw);
	const unfolded = unfoldHeaders(raw);
	if (depth >= MAX_EML_DEPTH || budget.remaining <= 0) return unfolded;
	budget.remaining -= 1;
	try {
		const parsed = await PostalMime.parse(content, { attachmentEncoding: "arraybuffer" });
		const headerParts = [
			parsed.subject ?? "",
			parsed.from?.name ?? "",
			parsed.from?.address ?? "",
			...(parsed.to ?? []).flatMap((a) => [a.name ?? "", a.address ?? ""]),
			...(parsed.cc ?? []).flatMap((a) => [a.name ?? "", a.address ?? ""]),
			...(parsed.replyTo ?? []).flatMap((a) => [a.name ?? "", a.address ?? ""]),
			parsed.messageId ?? "",
			parsed.inReplyTo ?? "",
			parsed.references ?? "",
		];
		const nested: string[] = [];
		for (const [index, attachment] of parsed.attachments.slice(0, MAX_NESTED_ATTACHMENTS).entries()) {
			const { filename, type, contentId } = cleanAttachment(attachment, index);
			const nestedKind = carriesAddresses(type, filename);
			const body = nestedKind ? await attachmentSearchText(attachment.content as ArrayBuffer, nestedKind, depth + 1, budget) : "";
			nested.push([filename, contentId ?? "", body].join("\n"));
		}
		return [unfolded, ...headerParts, parsed.html ?? "", parsed.text ?? "", ...nested].join("\n");
	} catch {
		return unfolded;
	}
}

type IdDomainScope = { reverseDomain?: string; aliasDomains?: string[] };

function isReverseDomain(domain: string, scope: IdDomainScope): boolean {
	const lower = domain.toLowerCase();
	if (scope.reverseDomain && lower === scope.reverseDomain.toLowerCase()) return true;
	return !!(scope.aliasDomains?.length && isReverseDomainOf(lower, scope.aliasDomains));
}

function safeMessageId(id: string | undefined, ownSites: Set<string>, scrub: (value: string) => string, scope: IdDomainScope = {}): string | null {
	if (!id) return null;
	const parsed = parseMessageIds(id)[0];
	if (!parsed) return null;
	const inner = parsed.slice(1, -1);
	// Drop any Message-ID referencing the owner's mail provider domain, reverse domain, or an address that needed scrubbing.
	if (scrub(inner) !== inner) return null;
	const domain = inner.split("@").pop() ?? "";
	if (isReverseDomain(domain, scope) || (domain.includes(".") && ownSites.has(siteOf(domain)))) return null;
	return parsed;
}

function safeDate(raw: string | undefined): Date {
	if (!raw) return new Date();
	const parsed = new Date(raw);
	return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function stubMessage(reason: string): ArrayBuffer {
	const rebuilt = buildMime(
		{ from: "unknown@invalid", to: "unknown@invalid", subject: "[attached message removed]", text: reason },
		`<${crypto.randomUUID()}@invalid>`,
		new Date(),
	);
	return new TextEncoder().encode(rebuilt).buffer as ArrayBuffer;
}

/** Rewrites cid:<old> references in HTML when an inline attachment's Content-ID was scrubbed. */
export function rewriteContentId(html: string, oldCid: string, newCid: string): string {
	if (!oldCid || oldCid === newCid) return html;
	const escaped = oldCid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("@", "(?:@|%40)");
	return html.replace(new RegExp(`cid:${escaped}`, "gi"), () => `cid:${newCid}`);
}

/** Replaces a Content-ID that carries the owner's mail domain, reverse-alias domain, address, or signed link. */
export function scrubContentId(contentId: string | undefined, ownSites: Set<string>, scrub: (value: string) => string, scope: IdDomainScope = {}): string | undefined {
	if (!contentId) return undefined;
	const scrubbed = scrub(contentId);
	const cidDomain = scrubbed.split("@").pop() ?? "";
	if (scrubbed !== contentId || isReverseDomain(cidDomain, scope) || (cidDomain.includes(".") && ownSites.has(siteOf(cidDomain)))) {
		return `${crypto.randomUUID()}@invalid`;
	}
	return scrubbed;
}

export type ScrubMessageOptions = {
	ownSites?: Set<string>;
	reverseDomain?: string;
	aliasDomains?: string[];
	removeBanner?: (html: string) => Promise<string>;
	/** The owner's addresses, for attachments that hold one where it cannot be replaced (see namesOwner). */
	owners?: string[];
	depth?: number;
	budget?: EmlParseBudget;
};

/**
 * Scrubs an attached `.eml` (`message/rfc822`) on an outbound reply: always parses and rebuilds
 * via `PostalMime` + `buildMime` so transport headers (`Received`, `Delivered-To`, `Return-Path`,
 * `Authentication-Results`, owner `Message-ID`), banners, signed links, and owner/reverse addresses
 * across plain and encoded inner parts cannot leak.
 */
export async function scrubAttachedMessage(
	content: ArrayBuffer,
	replacements: Replacement[],
	stripLinks: (text: string) => string,
	options: ScrubMessageOptions = {},
): Promise<ArrayBuffer> {
	const depth = options.depth ?? 0;
	const budget = options.budget ?? { remaining: MAX_NESTED_EML_PARSES };
	if (depth >= MAX_EML_DEPTH || budget.remaining <= 0) {
		return stubMessage("Nested attached message removed for privacy.");
	}
	budget.remaining -= 1;
	const ownSites = options.ownSites ?? new Set<string>();
	try {
		const parsed = await PostalMime.parse(content, { attachmentEncoding: "arraybuffer" });
		if (parsed.attachments.length > MAX_NESTED_ATTACHMENTS) {
			return stubMessage("Attached message has too many attachments and was removed for privacy.");
		}
		const scrub = (value: string) => {
			let out = stripLinks(value);
			if (replacements.length) out = replaceAddresses(out, replacements, { encodedPlus: true });
			return out;
		};
		const rawFrom = parsed.from?.address ? scrub(parsed.from.address) : "";
		const fromEmail = extractEmail(rawFrom) ?? "unknown@invalid";
		const fromName = parsed.from?.name ? sanitizeDisplayName(scrub(parsed.from.name)) : "";
		const rawTo = parsed.to?.[0]?.address ? scrub(parsed.to[0].address) : "";
		const toEmail = extractEmail(rawTo) ?? "unknown@invalid";
		const replyToRaw = parsed.replyTo?.[0]?.address ? scrub(parsed.replyTo[0].address) : undefined;
		const replyTo = replyToRaw ? (extractEmail(replyToRaw) ?? undefined) : undefined;
		const headers: Record<string, string> = {};
		const idScope: IdDomainScope = { reverseDomain: options.reverseDomain, aliasDomains: options.aliasDomains };
		const inReplyTo = safeMessageId(parsed.inReplyTo, ownSites, scrub, idScope);
		const references = parseMessageIds(parsed.references)
			.slice(-10)
			.map((id) => safeMessageId(id, ownSites, scrub, idScope))
			.filter((id): id is string => !!id);
		if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
		if (references.length) headers.References = references.join(" ");
		let html = parsed.html ? (options.removeBanner ? await options.removeBanner(parsed.html) : parsed.html) : undefined;
		const text = parsed.text ? scrub(parsed.text) : undefined;
		const attachments = [];
		const signed = topMediaType(parsed.headers) === "multipart/signed";
		for (const [index, attachment] of parsed.attachments.entries()) {
			const cleaned = cleanAttachment(attachment, index);
			if (namesOwner(attachment, cleaned.type, cleaned.filename, signed, options.owners ?? [])) continue;
			const nestedKind = carriesAddresses(cleaned.type, cleaned.filename);
			const scrubbedFilename = cleanAttachment({ filename: scrub(cleaned.filename), mimeType: cleaned.type }, index).filename;
			const scrubbedCid = scrubContentId(cleaned.contentId, ownSites, scrub, idScope);
			if (html && cleaned.contentId && scrubbedCid && scrubbedCid !== cleaned.contentId) {
				html = rewriteContentId(html, cleaned.contentId, scrubbedCid);
			}
			const data =
				nestedKind === "message"
					? await scrubAttachedMessage(attachment.content as ArrayBuffer, replacements, stripLinks, { ...options, depth: depth + 1, budget })
					: nestedKind
						? rewriteAttachment(attachment.content as ArrayBuffer, nestedKind, replacements, { stripLinks })
						: (attachment.content as ArrayBuffer);
			attachments.push({
				disposition: (attachment.disposition === "inline" || !!attachment.related) && scrubbedCid ? ("inline" as const) : ("attachment" as const),
				...(scrubbedCid ? { contentId: scrubbedCid } : {}),
				filename: scrubbedFilename,
				type: cleaned.type,
				content: data,
			});
		}
		if (html) html = scrub(html);
		const rebuilt = buildMime(
			{
				from: fromName ? { name: fromName, email: fromEmail } : fromEmail,
				to: toEmail,
				...(replyTo ? { replyTo } : {}),
				subject: cleanSubjectLine(scrub(parsed.subject ?? "")) || "(no subject)",
				...(html ? { html } : {}),
				...(text ? { text } : html ? {} : { text: "" }),
				headers,
				attachments,
			},
			safeMessageId(parsed.messageId, ownSites, scrub, idScope) ?? `<${crypto.randomUUID()}@invalid>`,
			safeDate(parsed.date),
		);
		return new TextEncoder().encode(rebuilt).buffer as ArrayBuffer;
	} catch {
		return stubMessage("Unreadable attached message removed for privacy.");
	}
}
