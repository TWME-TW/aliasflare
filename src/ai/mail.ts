/**
 * The built-in mailbox as the assistant gets it. Listing shows who, what and when. The text of a
 * message is read only for the owner's own look at it and for a proposal they approved, and both get
 * the same text from readMail.
 */
import PostalMime from "postal-mime";
import type { AppConfig } from "../config";
import { canResend, deleteMailboxMessagesInFolder, getMailboxMessage, isMailboxFolder, listMailboxMessages, MAILBOX_FOLDERS, moveMailboxMessages, readMailboxRaw, type MailboxFolder, type MailboxMessageRow } from "../mailbox";
import { htmlToPlainText } from "../pgp";

type Json = Record<string, unknown>;

export const MAX_MAIL_READ = 5;
export const MAX_MAIL_MOVE = 50;
/** Messages forwarded with one approval. Each takes about a dozen queries, and of the 50 of a Free plan request the approval itself takes 15. */
export const MAX_MAIL_RESEND = { free: 1, paid: 25 } as const;
const MAX_LISTED = 50;
/** Characters of one message's text that the assistant gets. */
const MAX_TEXT = 8_000;
/** What is looked at to get them: markup and padding take room. */
const MAX_SOURCE = 300_000;
/** Cap raw bytes passed into PostalMime so multi-MB attachments cannot OOM the Worker isolate. */
const MAX_PARSE_BYTES = 4 * 1024 * 1024;

/** A message on a card: enough for the owner to know it, and to notice that it moved since. */
export type MailRef = { id: string; folder: MailboxFolder; from: string; to: string; subject: string; alias: string | null; at: number };

export async function listMail(db: D1Database, args: Json): Promise<{ data: unknown } | { error: string }> {
	if (args.search !== undefined && typeof args.search !== "string") return { error: "search must be a string." };
	if (typeof args.search === "string" && args.search.length > 200) return { error: "search may have at most 200 characters." };
	if (args.folder !== undefined && !isMailboxFolder(args.folder)) return { error: `folder must be one of: ${MAILBOX_FOLDERS.join(", ")}.` };
	const limit = Number.isInteger(args.limit) ? Math.min(MAX_LISTED, Math.max(1, args.limit as number)) : 20;
	const page = Number.isInteger(args.page) ? Math.min(10_000, Math.max(1, args.page as number)) : 1;
	// Without the snippet: it is text of the message, and a search in it would tell what the text says.
	const { messages, total } = await listMailboxMessages(db, { folder: args.folder as MailboxFolder | undefined, search: args.search as string | undefined, withoutSnippet: true, limit, offset: (page - 1) * limit });
	return {
		data: {
			messages: messages.map((message) => {
				const fromName = message.from_name ? plainLine(message.from_name).slice(0, 120) : "";
				const fromAddress = plainLine(message.from_address).slice(0, 320);
				const toAddress = plainLine(message.to_address).slice(0, 320);
				const aliasAddress = message.alias_address ? plainLine(message.alias_address).slice(0, 320) : null;
				const reason = message.reason_detail ? plainLine(message.reason_detail).slice(0, 200) : "";
				return {
					id: message.id,
					folder: message.folder,
					from: fromName ? `${fromName} <${fromAddress}>` : fromAddress,
					to: toAddress,
					alias: aliasAddress,
					subject: plainLine(message.subject).slice(0, 200),
					at: new Date(message.created_at * 1000).toISOString(),
					unread: !message.flags.includes("\\Seen"),
					size_bytes: message.size_bytes,
					...(reason ? { reason } : {}),
					...(message.storage_kind === "headers_only" ? { text_kept: false } : {}),
				};
			}),
			total,
			page,
			pages: Math.max(1, Math.ceil(total / limit)),
		},
	};
}

/** The messages the model named, as the card shows them. `to` is what they have to be fit for beyond being moved. */
export async function mailRefs(db: D1Database, given: unknown, max: number, to?: "read" | "forward"): Promise<{ messages: MailRef[] } | { error: string }> {
	if (!Array.isArray(given) || !given.length || given.length > max || !given.every((id) => typeof id === "string" && id.length <= 100)) return { error: `ids must be a list of 1 to ${max} message ids from list_mail.` };
	const ids = [...new Set(given as string[])];
	const { results } = await db
		.prepare("SELECT id, folder, from_address AS \"from\", to_address AS \"to\", subject, alias_address AS alias, created_at AS at, storage_kind AS kind, reason FROM mailbox_messages WHERE id IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify(ids))
		.all<MailRef & { kind: MailboxMessageRow["storage_kind"]; reason: string | null }>();
	const found = new Map(results.map((message) => [message.id, message]));
	const missing = ids.filter((id) => !found.has(id));
	if (missing.length) return { error: `There is no such message: ${missing.join(", ").slice(0, 1000)}` };
	const bare = to === "read" ? ids.filter((id) => found.get(id)!.kind === "headers_only") : [];
	if (bare.length) return { error: `Only the headers were kept, there is no text to read: ${bare.join(", ")}` };
	const stuck = to === "forward" ? ids.filter((id) => {
		const { folder, reason, alias, from, to: recipient, kind } = found.get(id)!;
		return !canResend({ folder, reason, alias_address: alias, from_address: from, to_address: recipient, storage_kind: kind });
	}) : [];
	if (stuck.length) return { error: `Only mail that came in for an alias and was kept with its text can be forwarded: not ${stuck.join(", ")}` };
	return { messages: ids.map((id) => { const { kind: _kind, reason: _reason, ...message } = found.get(id)!; return message; }) };
}

/**
 * Text without the characters nobody sees (controls, zero-width and direction marks, tag characters,
 * variation selectors supplement, fillers): the owner has to see all that the model gets. Single
 * joiners and text/emoji presentation selectors stay, since scripts and emoji need them.
 */
export function plain(text: string): string {
	return text
		.replace(/\r\n?|[\u2028\u2029]/g, "\n")
		.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, (char) => (/[\n\t\u200c\u200d\ufe0e\ufe0f]/.test(char) ? char : ""))
		.replace(/[\u200c\u200d]{2,}|[\ufe0e\ufe0f]{2,}/g, "")
		// Newsletters pad their preview with spaces and joiners in turn.
		.replace(/[ \t\u00a0\u2007\u200c\u200d]{3,}/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** One line without invisible characters, for subjects, sender names, attachment names and memories. */
export function plainLine(text: string): string {
	return text
		.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, (char) => (/[\n\r\t\u200c\u200d\ufe0e\ufe0f]/.test(char) ? char : ""))
		.replace(/[\u200c\u200d]{2,}|[\ufe0e\ufe0f]{2,}/g, "")
		.replace(/[\s\u200c\u200d]{3,}|\s+/g, " ")
		.trim();
}

/** `text` is null when there is none to show. `cut` says that the message goes on after it. Attachments are only named. */
export type MailText = { text: string | null; cut: boolean; attachments: string[] };

/** The text of a message, the same for the owner's look before approving and for the model after it. Does not mark it as read. */
export async function readMail(env: Env, config: AppConfig, id: string): Promise<MailText | null> {
	const message = await getMailboxMessage(env.DB, id);
	if (!message) return null;
	const raw = await readMailboxRaw(env, config, message);
	const rawTruncated = !!raw && raw.byteLength > MAX_PARSE_BYTES;
	const slice = raw ? (rawTruncated ? raw.subarray(0, MAX_PARSE_BYTES) : raw) : null;
	const parsed = slice ? await PostalMime.parse(slice, { attachmentEncoding: "arraybuffer" }).catch(() => null) : null;
	if (!parsed) return { text: null, cut: rawTruncated, attachments: [] };
	const parsedText = parsed.text ? plain(parsed.text.slice(0, MAX_SOURCE)) : "";
	const source = parsedText ? parsed.text! : (parsed.html ?? "");
	const text = parsedText || plain(htmlToPlainText(source.slice(0, MAX_SOURCE)));
	return {
		text: text.slice(0, MAX_TEXT).replace(/[\ud800-\udbff]$/, "") || null,
		cut: rawTruncated || text.length > MAX_TEXT || source.length > MAX_SOURCE,
		attachments: parsed.attachments.slice(0, 20).map((attachment, index) => plainLine(attachment.filename ?? "").slice(0, 100) || `attachment-${index + 1}`),
	};
}

/** Moves messages to Trash. Only those still in the folder the card showed; returns them. */
export const trashMail = (db: D1Database, messages: MailRef[]): Promise<MailRef[]> => moveMailboxMessages(db, messages, "Trash");

/** Moves messages back to the inbox, in the same way. */
export const restoreMail = (db: D1Database, messages: MailRef[]): Promise<MailRef[]> => moveMailboxMessages(db, messages, "INBOX");

/** Deletes messages for good. Only those still in the folder the card showed; returns the ones that are gone. */
export async function deleteMail(env: Env, config: AppConfig, messages: MailRef[]): Promise<MailRef[]> {
	const { deletedIds } = await deleteMailboxMessagesInFolder(
		env,
		config,
		messages.map((message) => ({ id: message.id, folder: message.folder })),
	);
	const gone = new Set(deletedIds);
	return messages.filter((message) => gone.has(message.id));
}
