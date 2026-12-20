import { describe, expect, it } from "vitest";
import { isSafeRegex, matchesSafeRegex } from "../src/domain-settings";
import { compileLinearRegex, testLinearRegex } from "../src/linear-regex";

const run = (pattern: string, text: string) => testLinearRegex(compileLinearRegex(pattern)!, text);

describe("linear-time regular expressions", () => {
	it("answers like the built-in engine", () => {
		const patterns = [
			"", "a", "^a$", "a|b", "^(?:a|b)$", "^a|b$", "(a|)b", "a*", "^a*$", "^a+b?$", "^a{2}$", "^a{2,}$", "^a{1,3}$", "^a{0,2}b$", "a+?b", "a??b", "^(ab){2,3}$",
			".*a.*", "^.+@.+$", "[ab]", "[^ab]", "[a-c-]", "^[\\w.-]+$", "[\\]a]", "[]", "[^]", "\\d+", "\\D", "\\bab\\b", "\\Bb", "^\\s*$", "\\.", "\\x41", "\\u0061", "\\0", "\\cA", "\\-", "\\/",
			"(?<year>\\d{2})-", "^$", "(^a|b$)", "^(\\w+)-(\\w+)$", "\\(a\\)", "a.c", "é", "[à-ü]", "ſ", "K", "\\p", "\\x4", "\\u00",
		];
		const texts = ["", "a", "b", "A", "ab", "aab", "abab", "ababab", "a b", "a@b", "a-b", "a.c", "a\nc", "ABC", "12-x", "(a)", "]", "é", "É", "ü", "S", "k", "\u212a", "\u0000", "\u0001", "p", "x4", "u00", "  ", "日本", "😀", "/"];
		for (const pattern of patterns) {
			for (const text of texts) expect([pattern, text, run(pattern, text)]).toEqual([pattern, text, new RegExp(pattern, "i").test(text)]);
		}
	});

	it("answers like the built-in engine on generated patterns", () => {
		let seed = 57;
		const pick = <T>(from: readonly T[]): T => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return from[(seed >> 8) % from.length]!;
		};
		const atom = (depth: number): string => {
			const kind = pick(["a", "b", "-", ".", "[ab]", "[^a]", "\\w", "\\b", "^", "$", "(", "("]);
			if (kind !== "(") return kind;
			return depth > 2 ? "a" : `(${sequence(depth + 1)}${pick(["", `|${sequence(depth + 1)}`])})`;
		};
		const sequence = (depth: number): string =>
			Array.from({ length: pick([1, 2, 3]) }, () => {
				const item = atom(depth);
				return ["\\b", "^", "$"].includes(item) ? item : item + pick(["", "", "*", "+", "?", "{2}", "{0,2}", "{1,}", "+?"]);
			}).join("");
		for (let i = 0; i < 3000; i += 1) {
			const pattern = sequence(0);
			const text = Array.from({ length: pick([0, 1, 2, 4, 7]) }, () => pick(["a", "b", "-", "A", " "])).join("");
			expect([pattern, text, run(pattern, text)]).toEqual([pattern, text, new RegExp(pattern, "i").test(text)]);
		}
	});

	it("refuses what it cannot run", () => {
		for (const pattern of ["(", "a)", "[a", "*a", "(?=a)", "(?<!a)b", "(a)\\1", "(?i:a)", "\\c1", "(?:a{100}){100}"]) expect([pattern, compileLinearRegex(pattern)]).toEqual([pattern, null]);
	});

	it("takes linear time on patterns that make the built-in engine backtrack", () => {
		const cases: [string, string][] = [
			["(\\w)+a(\\w)+!", "a".repeat(1000)],
			["(.)*x(.)*y", "x".repeat(1000)],
			["(aa)*a(aa)*b", "a".repeat(1000)],
			["a*a*a*b", "a".repeat(1000)],
			[".*.*.*x", "a".repeat(1000)],
			["a?".repeat(40) + "a{40}b", "a".repeat(1000)],
			["a{0,50}a{0,50}b", "a".repeat(1000)],
		];
		const started = performance.now();
		for (const [pattern, text] of cases) {
			expect([pattern, isSafeRegex(pattern), matchesSafeRegex(pattern, text)]).toEqual([pattern, true, false]);
		}
		// The built-in engine needs about a second for the first one alone, and never finishes the sixth.
		expect(performance.now() - started).toBeLessThan(500);
	});

	it("accepts the patterns people write in rules", () => {
		const cases: [string, string, string][] = [
			[".*invoice.*", "Your Invoice 42", "Hello"],
			["^.*(invoice|receipt).*$", "A receipt", "Hello"],
			[".+@.+", "a@b", "@"],
			["^[a-z]+\\.[a-z]+\\.[a-z]+$", "a.b.c", "a.b"],
			["\\[.*\\] .*", "[list] hi", "list hi"],
			["order #?[0-9]+.*shipped", "Order #12 has shipped", "order shipped"],
		];
		for (const [pattern, yes, no] of cases) expect([pattern, matchesSafeRegex(pattern, yes), matchesSafeRegex(pattern, no)]).toEqual([pattern, true, false]);
	});
});
