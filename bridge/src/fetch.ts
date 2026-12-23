/** Which parts of a message an IMAP FETCH asks for (RFC 3501 6.4.5), and how they are cut out of it. */

/** One BODY[...] or RFC822 item: what it is called in the answer, and what goes into it. */
export type BodyItem = {
	label: string;
	part: "all" | "header" | "text" | "fields" | "fields.not";
	fields: string[];
	/** The first byte and the most bytes asked for: BODY[]<0.65536>. */
	partial?: { from: number; length: number };
	marksSeen: boolean;
};

export type FetchItems = { flags: boolean; uid: boolean; size: boolean; internalDate: boolean; envelope: boolean; bodies: BodyItem[] };

const HEADER_FIELD = /^[A-Za-z0-9-]+$/;
const MAX_BODY_ITEMS = 16;
/** No "[" inside a section either: with one allowed, "BODY[BODY[BODY[…" takes time by the square of its length. */
const BODY = /\bBODY(\.PEEK)?\[([^[\]]*)\](?:<(\d{1,10})(?:\.(\d{1,10}))?>)?/gi;

export function parseFetchItems(raw: string): FetchItems {
	const bodies: BodyItem[] = [];
	const rest = raw.replace(BODY, (_whole, peek: string | undefined, section: string, from: string | undefined, length: string | undefined) => {
		const listed = /^HEADER\.FIELDS(\.NOT)?\s*\(([^)]*)\)$/i.exec(section.trim());
		const name = section.trim().toUpperCase();
		const part = listed ? (listed[1] ? "fields.not" : "fields") : name === "" ? "all" : name === "HEADER" ? "header" : name === "TEXT" ? "text" : null;
		if (part && bodies.length < MAX_BODY_ITEMS) {
			const fields = listed ? listed[2]!.replace(/"/g, "").trim().split(/\s+/).filter((field) => HEADER_FIELD.test(field)).slice(0, 64) : [];
			const label = `BODY[${listed ? `HEADER.FIELDS${listed[1] ? ".NOT" : ""} (${fields.join(" ")})` : name}]`;
			bodies.push({
				label: from === undefined ? label : `${label}<${Number(from)}>`,
				part,
				fields,
				...(from === undefined ? {} : { partial: { from: Number(from), length: length === undefined ? Infinity : Number(length) } }),
				marksSeen: !peek,
			});
		}
		return " ";
	});
	const words = new Set(rest.toUpperCase().split(/[\s()]+/).filter(Boolean));
	if (words.has("RFC822")) bodies.push({ label: "RFC822", part: "all", fields: [], marksSeen: true });
	if (words.has("RFC822.HEADER")) bodies.push({ label: "RFC822.HEADER", part: "header", fields: [], marksSeen: false });
	if (words.has("RFC822.TEXT")) bodies.push({ label: "RFC822.TEXT", part: "text", fields: [], marksSeen: true });
	const full = words.has("FULL");
	const all = full || words.has("ALL");
	const fast = all || words.has("FAST");
	return {
		flags: fast || words.has("FLAGS"),
		uid: words.has("UID"),
		size: fast || words.has("RFC822.SIZE"),
		internalDate: fast || words.has("INTERNALDATE"),
		envelope: all || words.has("ENVELOPE"),
		bodies,
	};
}

export function splitHeadersAndBody(raw: Buffer): { headers: Buffer; body: Buffer } {
	const crlfIdx = raw.indexOf("\r\n\r\n");
	if (crlfIdx >= 0) {
		return { headers: raw.subarray(0, crlfIdx + 4), body: raw.subarray(crlfIdx + 4) };
	}
	const lfIdx = raw.indexOf("\n\n");
	if (lfIdx >= 0) {
		return { headers: raw.subarray(0, lfIdx + 2), body: raw.subarray(lfIdx + 2) };
	}
	return { headers: raw, body: Buffer.alloc(0) };
}

/** The named header fields, or with `not` all the others. */
function filterHeaderFields(headersBuf: Buffer, wanted: string[], not: boolean): Buffer {
	const set = new Set(wanted.map((h) => h.toLowerCase()));
	const lines = headersBuf.toString("latin1").split(/\r?\n/);
	const out: string[] = [];
	let keep = false;
	for (const line of lines) {
		if (line === "") break;
		if (!/^[ \t]/.test(line)) {
			const colon = line.indexOf(":");
			keep = colon > 0 && set.has(line.slice(0, colon).trim().toLowerCase()) !== not;
		}
		if (keep) out.push(line);
	}
	return Buffer.from(`${out.map((line) => `${line}\r\n`).join("")}\r\n`, "latin1");
}

/** One item of the answer: its name with its length, and its bytes. */
export function bodyItem(item: BodyItem, raw: Buffer): [string, Buffer] {
	const { headers, body } = splitHeadersAndBody(raw);
	let bytes = item.part === "all" ? raw : item.part === "header" ? headers : item.part === "text" ? body : filterHeaderFields(headers, item.fields, item.part === "fields.not");
	if (item.partial) bytes = bytes.subarray(item.partial.from, item.partial.from + item.partial.length);
	return [`${item.label} {${bytes.byteLength}}\r\n`, bytes];
}
