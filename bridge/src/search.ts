/** IMAP SEARCH (RFC 3501 6.4.4) over a folder listing. */
import type { ImapMessageSummary } from "./gateway.js";
import { matchSequenceSet } from "./sequence.js";

export type ListedMessage = ImapMessageSummary & { seq: number };
type Test = (message: ListedMessage) => boolean;

/** Nesting of NOT, OR and parentheses, and terms in all, that one search may have. */
const MAX_DEPTH = 32;
const MAX_TERMS = 512;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY = 86_400;

/** A search this server cannot answer. Leaving a condition out would answer another question. */
export class SearchError extends Error {}

/** The search is for a Message-ID, which the listing does not have: who has it must be looked up first. */
export class MessageIdNeeded extends Error {
	constructor(public readonly wanted: string) {
		super("Message-ID needed");
	}
}

type Token = { text: string; quoted: boolean };

function tokenize(input: string): Token[] {
	if (/\{\d+\+?\}$/.test(input)) throw new SearchError("Literals are not supported in SEARCH");
	const tokens: Token[] = [];
	const pattern = /\s*(?:"((?:[^"\\]|\\.)*)"|([()])|([^\s()"]+))/gy;
	let at = 0;
	const end = input.trimEnd().length;
	while (at < end) {
		pattern.lastIndex = at;
		const match = pattern.exec(input);
		if (!match) throw new SearchError("Cannot read the search");
		tokens.push(match[1] !== undefined ? { text: match[1].replace(/\\(.)/g, "$1"), quoted: true } : { text: (match[2] ?? match[3])!, quoted: false });
		if (tokens.length > MAX_TERMS) throw new SearchError("The search is too long");
		at = pattern.lastIndex;
	}
	return tokens;
}

/** The first second (UTC) of a date like 1-Feb-2026. */
function dayOf(text: string): number {
	const [, day, month, year] = /^(\d{1,2})-([a-z]{3})-(\d{4})$/i.exec(text) ?? [];
	const index = MONTHS.indexOf((month ?? "").toLowerCase());
	if (index < 0) throw new SearchError("Bad date");
	return Date.UTC(Number(year), index, Number(day)) / 1000;
}

const FLAGS: Record<string, string> = { ANSWERED: "\\Answered", DELETED: "\\Deleted", DRAFT: "\\Draft", FLAGGED: "\\Flagged", SEEN: "\\Seen" };

/** The messages that meet every condition of a SEARCH command. `byMessageId` has who carries each Message-ID looked up so far. */
export function searchMessages(args: string, messages: ListedMessage[], byMessageId: ReadonlyMap<string, string | null> = new Map()): ListedMessage[] {
	const tokens = tokenize(args);
	let at = 0;
	const next = (): Token => {
		const token = tokens[at++];
		if (!token) throw new SearchError("The search ends too early");
		return token;
	};
	const has = (flag: string): Test => {
		const wanted = flag.toLowerCase();
		return (message) => message.flags.some((entry) => entry.toLowerCase() === wanted);
	};
	const not = (test: Test): Test => (message) => !test(message);
	const contains = (read: (message: ListedMessage) => string): Test => {
		const wanted = next().text.toLowerCase();
		return (message) => read(message).toLowerCase().includes(wanted);
	};
	const inSet = (set: string, isUid: boolean): Test => {
		const found = new Set(matchSequenceSet(set, messages, isUid).map((message) => message.seq));
		return (message) => found.has(message.seq);
	};
	const sender = (message: ListedMessage) => `${message.fromName ?? ""} ${message.from}`;
	// Bodies are not in the listing: words are looked for in what is.
	const words = (message: ListedMessage) => `${message.subject}\n${sender(message)}\n${message.to}\n${message.snippet}`;

	const term = (depth: number): Test => {
		if (depth > MAX_DEPTH) throw new SearchError("The search is nested too deeply");
		const token = next();
		if (token.quoted) throw new SearchError("Unknown search term");
		if (token.text === "(") return group(depth + 1);
		const key = token.text.toUpperCase();
		if (/^[\d*][\d*:,]*$/.test(key)) return inSet(key, false);
		if (FLAGS[key]) return has(FLAGS[key]);
		if (key.startsWith("UN") && FLAGS[key.slice(2)]) return not(has(FLAGS[key.slice(2)]!));
		switch (key) {
			case "ALL":
			case "OLD":
				return () => true;
			// Nothing is reported as recent here.
			case "NEW":
			case "RECENT":
				return () => false;
			case "NOT":
				return not(term(depth + 1));
			case "OR": {
				const left = term(depth + 1);
				const right = term(depth + 1);
				return (message) => left(message) || right(message);
			}
			case "UID":
				return inSet(next().text, true);
			case "KEYWORD":
				return has(next().text);
			case "UNKEYWORD":
				return not(has(next().text));
			case "LARGER":
			case "SMALLER": {
				const size = Number(next().text);
				if (!Number.isSafeInteger(size)) throw new SearchError("Bad size");
				return (message) => (key === "LARGER" ? message.size > size : message.size < size);
			}
			case "BEFORE":
			case "SENTBEFORE": {
				const day = dayOf(next().text);
				return (message) => message.createdAt < day;
			}
			case "ON":
			case "SENTON": {
				const day = dayOf(next().text);
				return (message) => message.createdAt >= day && message.createdAt < day + DAY;
			}
			case "SINCE":
			case "SENTSINCE": {
				const day = dayOf(next().text);
				return (message) => message.createdAt >= day;
			}
			case "FROM":
				return contains(sender);
			case "TO":
				return contains((message) => message.to);
			case "SUBJECT":
				return contains((message) => message.subject);
			case "TEXT":
			case "BODY":
				return contains(words);
			case "HEADER": {
				const field = next().text.toLowerCase();
				if (field === "from") return contains(sender);
				if (field === "to") return contains((message) => message.to);
				if (field === "subject") return contains((message) => message.subject);
				if (field === "message-id") {
					const wanted = next().text.toLowerCase();
					if (!wanted) throw new SearchError("Expected a Message-ID");
					const found = byMessageId.get(wanted);
					if (found === undefined) throw new MessageIdNeeded(wanted);
					return (message) => message.id === found;
				}
				throw new SearchError("Only From, To, Subject and Message-ID can be searched");
			}
			default:
				throw new SearchError("Unknown search term");
		}
	};
	const group = (depth: number): Test => {
		const tests: Test[] = [];
		while (tokens[at] && (tokens[at]!.quoted || tokens[at]!.text !== ")")) tests.push(term(depth));
		if (!tokens[at] || !tests.length) throw new SearchError("Unbalanced parentheses");
		at += 1;
		return (message) => tests.every((test) => test(message));
	};

	if (tokens[0] && !tokens[0].quoted && tokens[0].text.toUpperCase() === "CHARSET") at = 2;
	const tests: Test[] = [];
	while (at < tokens.length) tests.push(term(0));
	if (!tests.length) throw new SearchError("Nothing to search for");
	return messages.filter((message) => tests.every((test) => test(message)));
}
