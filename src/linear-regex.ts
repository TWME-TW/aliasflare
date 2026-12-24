/**
 * Runs regular expressions in linear time. JavaScript's own engine backtracks, so a pattern with a
 * few overlapping quantifiers can take seconds on a short string. This one follows every possible
 * state at once (a Thompson NFA): the work is at most the pattern's states times the text's length,
 * whatever the pattern.
 *
 * It answers only whether a pattern matches somewhere in a text, ignoring case, like
 * `new RegExp(pattern, "i").test(text)`. Backreferences, lookarounds and inline flags are not supported.
 */
type Node =
	| { kind: "char"; atom: string }
	| { kind: "assert"; type: "^" | "$" | "b" | "B" }
	| { kind: "cat"; items: Node[] }
	| { kind: "alt"; items: Node[] }
	| { kind: "repeat"; item: Node; min: number; max: number };

type Inst =
	| { op: "char"; atom: Atom; next: number }
	| { op: "assert"; type: "^" | "$" | "b" | "B"; next: number }
	| { op: "split"; next: number; other: number }
	| { op: "match" };

export type LinearRegex = { insts: Inst[]; start: number };

/** Counted repeats are written out, so this bounds the work per character. */
const MAX_STATES = 2000;

/** One character matcher (a literal, escape, class or dot). The built-in engine decides each character, once. */
class Atom {
	private readonly regex: RegExp;
	private readonly seen = new Map<number, boolean>();
	constructor(source: string) {
		this.regex = new RegExp(`^(?:${source})$`, "i");
	}
	matches(code: number): boolean {
		let result = this.seen.get(code);
		if (result === undefined) {
			result = this.regex.test(String.fromCharCode(code));
			if (this.seen.size < 1024) this.seen.set(code, result);
		}
		return result;
	}
}

class Unsupported extends Error {}

function parse(pattern: string): Node {
	let i = 0;

	const alternatives = (): Node => {
		const items = [sequence()];
		while (pattern[i] === "|") {
			i += 1;
			items.push(sequence());
		}
		return items.length === 1 ? items[0]! : { kind: "alt", items };
	};

	const sequence = (): Node => {
		const items: Node[] = [];
		while (i < pattern.length && pattern[i] !== "|" && pattern[i] !== ")") items.push(quantified(single()));
		return { kind: "cat", items };
	};

	const quantified = (item: Node): Node => {
		const rest = pattern.slice(i);
		const match = rest.match(/^(?:[*+?]|\{(\d+)(?:(,)(\d*))?\})/);
		if (!match) return item;
		i += match[0].length;
		// A lazy quantifier finds another match first, never a different answer to "does it match".
		if (pattern[i] === "?") i += 1;
		if (match[0] === "*") return { kind: "repeat", item, min: 0, max: Infinity };
		if (match[0] === "+") return { kind: "repeat", item, min: 1, max: Infinity };
		if (match[0] === "?") return { kind: "repeat", item, min: 0, max: 1 };
		const min = Number(match[1]);
		const max = match[2] ? (match[3] ? Number(match[3]) : Infinity) : min;
		if (!Number.isSafeInteger(min) || min > MAX_STATES || (max !== Infinity && (!Number.isSafeInteger(max) || max > MAX_STATES || max < min))) {
			throw new Unsupported();
		}
		return { kind: "repeat", item, min, max };
	};

	const single = (): Node => {
		const ch = pattern[i]!;
		if (ch === "(") {
			const open = pattern.slice(i).match(/^\((?:\?:|\?<[^>=!]+>|(?!\?))/);
			if (!open) throw new Unsupported();
			i += open[0].length;
			const inner = alternatives();
			if (pattern[i] !== ")") throw new Unsupported();
			i += 1;
			return inner;
		}
		if (ch === "^" || ch === "$") {
			i += 1;
			return { kind: "assert", type: ch };
		}
		const start = i;
		if (ch === "[") {
			i += 1;
			while (i < pattern.length && pattern[i] !== "]") i += pattern[i] === "\\" ? 2 : 1;
			if (pattern[i] !== "]") throw new Unsupported();
			i += 1;
		} else if (ch === "\\") {
			const escape = pattern.slice(i).match(/^\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|c[a-z]|0[0-7]{0,2}|[^c1-9])/i);
			if (!escape) throw new Unsupported();
			i += escape[0].length;
			if (escape[0] === "\\b" || escape[0] === "\\B") return { kind: "assert", type: escape[0][1] as "b" | "B" };
		} else {
			i += 1;
		}
		return { kind: "char", atom: pattern.slice(start, i) };
	};

	const root = alternatives();
	if (i < pattern.length) throw new Unsupported();
	return root;
}

/** The pattern ready to run, or null when it is invalid, unsupported or too large. */
export function compileLinearRegex(pattern: string): LinearRegex | null {
	try {
		// The built-in engine has the last word on what is valid.
		new RegExp(pattern, "i");
		const insts: Inst[] = [{ op: "match" }];
		const atoms = new Map<string, Atom>();
		const add = (inst: Inst): number => {
			if (insts.length >= MAX_STATES) throw new Unsupported();
			return insts.push(inst) - 1;
		};
		// Built from the end backwards: each node is given the state that follows it.
		const emit = (node: Node, next: number): number => {
			switch (node.kind) {
				case "char": {
					let atom = atoms.get(node.atom);
					if (!atom) atoms.set(node.atom, (atom = new Atom(node.atom)));
					return add({ op: "char", atom, next });
				}
				case "assert":
					return add({ op: "assert", type: node.type, next });
				case "cat":
					return node.items.reduceRight((after, item) => emit(item, after), next);
				case "alt":
					return node.items.map((item) => emit(item, next)).reduceRight((other, start) => add({ op: "split", next: start, other }));
				case "repeat": {
					let start = next;
					if (node.max === Infinity) {
						const loop = { op: "split" as const, next: 0, other: next };
						start = add(loop);
						loop.next = emit(node.item, start);
					} else {
						for (let n = node.min; n < node.max; n += 1) start = add({ op: "split", next: emit(node.item, start), other: next });
					}
					for (let n = 0; n < node.min; n += 1) {
						const before = start;
						start = emit(node.item, before);
						// An empty item adds no state, so MAX_STATES would not end "(((){2000}){2000}){2000}".
						if (start === before) break;
					}
					return start;
				}
			}
		};
		const start = emit(parse(pattern), 0);
		return { insts, start };
	} catch {
		return null;
	}
}

const isWord = (code: number): boolean => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code === 95 || (code >= 97 && code <= 122);

/** Whether the pattern matches anywhere in the text. */
export function testLinearRegex({ insts, start }: LinearRegex, text: string): boolean {
	const reachedAt = new Int32Array(insts.length).fill(-1);
	const stack: number[] = [];

	/** Adds a state, and all it leads to without reading a character. True when that includes the end of the pattern. */
	const follow = (from: number, pos: number, waiting: number[]): boolean => {
		stack.push(from);
		while (stack.length) {
			const at = stack.pop()!;
			if (reachedAt[at] === pos) continue;
			reachedAt[at] = pos;
			const inst = insts[at]!;
			if (inst.op === "match") return true;
			if (inst.op === "char") waiting.push(at);
			else if (inst.op === "split") stack.push(inst.other, inst.next);
			else {
				let holds: boolean;
				if (inst.type === "^") holds = pos === 0;
				else if (inst.type === "$") holds = pos === text.length;
				else {
					const boundary = (pos > 0 && isWord(text.charCodeAt(pos - 1))) !== (pos < text.length && isWord(text.charCodeAt(pos)));
					holds = boundary === (inst.type === "b");
				}
				if (holds) stack.push(inst.next);
			}
		}
		return false;
	};

	let current: number[] = [];
	for (let pos = 0; pos <= text.length; pos += 1) {
		// A match can start at any position.
		if (follow(start, pos, current)) return true;
		if (pos === text.length) break;
		const code = text.charCodeAt(pos);
		const upcoming: number[] = [];
		for (const at of current) {
			const inst = insts[at]!;
			if (inst.op === "char" && inst.atom.matches(code) && follow(inst.next, pos + 1, upcoming)) return true;
		}
		current = upcoming;
	}
	return false;
}
