import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import messages from "../demo/messages.json";
import { writeSite } from "../demo/site";
import { LOCALE_LIST } from "../src/i18n";

/** The demo site: files only, so nothing in them may lead to a server. */
describe("the demo site", () => {
	let out: string;
	const read = (file: string) => readFileSync(join(out, file), "utf8");
	beforeAll(async () => {
		out = mkdtempSync(join(tmpdir(), "demo-"));
		await writeSite(out, ["en"]);
	});
	afterAll(() => rmSync(out, { recursive: true, force: true }));

	it("has every page of the menu, and every link in it leads to a file that is there", () => {
		const files = new Set(readdirSync(join(out, "en")));
		for (const page of ["index", "login", "mailbox", "activity", "stats", "stats-days-7", "stats-days-90", "rules", "labels", "blocklist", "contacts", "settings", "settings-ai", "connection", "api-keys", "encryption", "passkeys", "import"]) expect(files, page).toContain(`${page}.html`);
		for (const file of files) {
			if (!file.endsWith(".html")) continue;
			for (const [, link] of read(`en/${file}`).matchAll(/ (?:href|src|data-demo-go)="([^"]*)"/g)) {
				if (link === "#" || link!.startsWith("#") || link!.startsWith("../") || link!.startsWith("https://")) continue;
				expect(files, `${link} in ${file}`).toContain(link!.split("#")[0]);
			}
		}
	});

	it("sends no form anywhere, loads nothing from elsewhere, and says that it is a demo", () => {
		for (const file of ["en/index.html", "en/connection.html", "en/login.html"]) {
			const html = read(file);
			expect(html).toContain("form-action 'none'");
			expect(html).toContain('<script src="../demo.js"></script>');
			expect(html).toContain(messages.en.note);
			expect(html).toMatch(/<button [^>]*data-demo-close aria-label="Close"/);
			expect([...html.matchAll(/<form\b[^>]* action="([^"]*)"/g)].every(([, action]) => action === "#"), file).toBe(true);
			expect(html).not.toMatch(/<(?:script|img|iframe|link)[^>]* (?:src|href)="https?:/);
		}
	});

	it("has its own texts in every language", () => {
		for (const locale of LOCALE_LIST) {
			const said = (messages as Record<string, Record<string, string>>)[locale];
			expect(Object.keys(said ?? {}).sort(), locale).toEqual(["blocked", "note", "source"]);
		}
	});
});
