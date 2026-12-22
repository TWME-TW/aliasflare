import { describe, expect, it } from "vitest";
import { MARKDOWN_SCRIPT } from "../src/ai/markdown-script";

/** Just enough of an element to see what the script would put on the page. */
class Node {
	childNodes: (Node | string)[] = [];
	href?: string;
	start?: number;
	constructor(
		readonly tag: string,
		readonly className = "",
	) {}
	get tagName() {
		return this.tag.toUpperCase();
	}
	append(...nodes: (Node | string)[]) {
		this.childNodes.push(...nodes);
	}
	toString(): string {
		const attributes = `${this.className ? ` class=${this.className}` : ""}${this.href ? ` href=${this.href}` : ""}${this.start ? ` start=${this.start}` : ""}`;
		return this.tag === "br" || this.tag === "hr" ? `<${this.tag}>` : `<${this.tag}${attributes}>${this.childNodes.map((node) => (typeof node === "string" ? `‹${node}›` : node)).join("")}</${this.tag}>`;
	}
}
const el = (tag: string, className?: string, text?: string) => {
	const node = new Node(tag, className);
	if (text !== undefined) node.append(text);
	return node;
};
const markdown = new Function("el", `${MARKDOWN_SCRIPT}; return markdown;`)(el) as (source: string) => Node[];
/** Text stands in ‹›, so markup in it cannot be taken for an element. */
const show = (source: string) => markdown(source).join("");

describe("Markdown in answers", () => {
	it("shows paragraphs, bold, italics, code and line breaks", () => {
		expect(show("Hi **there**, *you* and `a*b*c`.\nNext ~~line~~\n\nEnd")).toBe("<p>‹Hi ›<strong>‹there›</strong>‹, ›<em>‹you›</em>‹ and ›<code>‹a*b*c›</code>‹.›<br>‹Next ›<del>‹line›</del></p><p>‹End›</p>");
		expect(show("**bold with *both* in it**")).toBe("<p><strong>‹bold with ›<em>‹both›</em>‹ in it›</strong></p>");
	});

	it("leaves ordinary text alone", () => {
		for (const text of ["2 * 3 * 4 = 24", "some_name_here@a.test", "a ** b", "5 < 6 & 7", "**", "unfinished **bold", "~5 items", "[x] done", "a [b] (c)"]) expect(show(text)).toBe(`<p>‹${text}›</p>`);
		expect(show("\\*not\\* \\`code\\`")).toBe("<p>‹*not* `code`›</p>");
	});

	it("shows lists, also inside each other", () => {
		expect(show("- a\n- b\n  - c\n  - d\n- e")).toBe("<ul><li>‹a›</li><li>‹b›<ul><li>‹c›</li><li>‹d›</li></ul></li><li>‹e›</li></ul>");
		expect(show("1. a\n\n2. b\n   more\n\nend")).toBe("<ol><li>‹a›</li><li>‹b›<br>‹more›</li></ol><p>‹end›</p>");
		expect(show("3. c\n  - x\n4. d")).toBe("<ol start=3><li>‹c›<ul><li>‹x›</li></ul></li><li>‹d›</li></ol>");
		expect(show("Text:\n- a\n* **b**")).toBe("<p>‹Text:›</p><ul><li>‹a›</li><li><strong>‹b›</strong></li></ul>");
	});

	it("shows headings, quotes, rules, code blocks and tables", () => {
		expect(show("# One #\n### Three\n> said\n> **so**\n\n---\n```js\nif (a) {\n  **b**\n```\nafter")).toBe("<h4>‹One›</h4><h5>‹Three›</h5><blockquote><p>‹said›<br><strong>‹so›</strong></p></blockquote><hr><pre><code>‹if (a) {\n  **b**›</code></pre><p>‹after›</p>");
		expect(show("| Alias | Mode |\n|---|:-:|\n| `a@b.c` | x \\| y |\n| only |\n\nend")).toBe(
			"<div class=md-table><table><thead><tr><th>‹Alias›</th><th>‹Mode›</th></tr></thead><tbody><tr><td><code>‹a@b.c›</code></td><td>‹x | y›</td></tr><tr><td>‹only›</td><td></td></tr></tbody></table></div><p>‹end›</p>",
		);
		// While it is still being written.
		expect(show("```\nhalf")).toBe("<pre><code>‹half›</code></pre>");
	});

	it("links only to the dashboard's pages, and never loads an image", () => {
		expect(show("See [Settings](/settings) or [it](/aliases/gym@a.test).")).toBe("<p>‹See ›<a href=/settings>‹Settings›</a>‹ or ›<a href=/aliases/gym@a.test>‹it›</a>‹.›</p>");
		for (const target of ["https://evil.test/?q=1", "//evil.test", "/\\evil.test", "javascript:alert(1)", "/export/aliases.csv", "/aliases/../logout", "/aliases/.", "/aliases/..", "/aliases/%2e%2e", "/aliases/%2E.", "/aliases/a\x00b", "/settings?x=1", "data:text/html,x"]) {
			expect(show(`[Click](${target})`), target).not.toContain("<a");
			expect(show(`![Pic](${target})`), target).not.toMatch(/<(a|img)/);
		}
		expect(show("[Click](https://evil.test/a)")).toBe("<p>‹Click (https://evil.test/a)›</p>");
		expect(show("![x](/settings)")).toBe("<p>‹x (/settings)›</p>");
	});

	it("keeps markup as text", () => {
		expect(show('<img src=x onerror="alert(1)"> **<b>x</b>**')).toBe('<p>‹<img src=x onerror="alert(1)"> ›<strong>‹<b>x</b>›</strong></p>');
	});

	it("stays quick with awkward input and bounds table expansion", () => {
		const started = performance.now();
		for (const piece of ["*a ", "**", "_a", "`", "[", "](", "> ", "- ", "| ", "~~a", "# ", "1. a\n", "  - a\n", "\\"]) markdown(piece.repeat(20_000));
		markdown(Array.from({ length: 300 }, (_, depth) => `${" ".repeat(depth)}- a`).join("\n"));
		markdown(`a|b\n|${"-".repeat(25_000)}x`);
		markdown(`${"[".repeat(20_000)}${"a".repeat(20_000)}](x)`);
		markdown(`# ${"#".repeat(25_000)}`);
		expect(performance.now() - started).toBeLessThan(3000);
		// Wide or tall tables cannot amplify a tiny string into huge DOM trees.
		expect(show(`${"|".repeat(40)}\n|-|\n${"|\n".repeat(50)}`)).not.toContain("<table");
		const tall = markdown(`${"| a ".repeat(20)}|\n${"|---".repeat(20)}|\n${"|\n".repeat(300)}`);
		let nodes = 0;
		const count = (node: Node | string) => {
			if (typeof node === "string") return;
			nodes += 1;
			for (const child of node.childNodes) count(child);
		};
		for (const node of tall) count(node);
		expect(nodes).toBeLessThan(5000);
	});
});
