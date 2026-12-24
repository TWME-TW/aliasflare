import { beforeEach, describe, expect, it } from "vitest";
import { activityExportLimit, activityPageStmt, activityTotalStmt, exportActivity, type ActivityFilter } from "../src/activity";
import { app } from "../src/index";
import { saveSettings, loadSettings } from "../src/settings";
import { aliasTotals, calendarOf, daysBetween, isoDate, keptDays, lastDays, mailStats, readDate, timeZoneOf, type Period } from "../src/stats";
import { axisStep } from "../src/stats-ui";
import { testDb } from "./helpers/d1";
import { noticeOf, signIn, TEST_SECRET } from "./helpers/session";

const ORIGIN = "https://alias.test";
let db: D1Database;
let env: Env;
let cookie: string;
let sent: { to: string }[];
let sendFails: string | null;

beforeEach(async () => {
	db = testDb();
	sent = [];
	sendFails = null;
	env = {
		DB: db,
		SIGNING_SECRET: TEST_SECRET,
		EMAIL: {
			send: async (message: { to: string }) => {
				if (sendFails) throw new Error(sendFails);
				sent.push(message);
				return { messageId: "<sent@test>" };
			},
		},
	} as unknown as Env;
	cookie = await signIn(db);
});

const get = async (path: string, cf?: Record<string, unknown>) => {
	const request = new Request(ORIGIN + path, { headers: { cookie } });
	if (cf) Object.defineProperty(request, "cf", { value: cf });
	const response = await app.fetch(request, env);
	return { response, status: response.status, body: await response.text() };
};
const post = (path: string, fields: Record<string, string>) =>
	app.fetch(new Request(ORIGIN + path, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) }), env);

const utc = (text: string) => Date.parse(`${text}Z`) / 1000;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 16);
let rows = 0;
const addAlias = (address: string, deletedAt: number | null = null) =>
	db.prepare("INSERT INTO aliases (address, num_id, uid, created_at, updated_at, deleted_at) VALUES (?, ?, ?, 1, 1, ?)").bind(address, (rows += 1), `u${rows}`, deletedAt).run();
const addForward = (alias: string, status: string, at: number, extra: { subject?: string; error?: string; trackers?: number } = {}) =>
	db
		.prepare("INSERT INTO forwards (id, inbound_id, alias_address, subject, status, error, trackers_removed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.bind(`f${(rows += 1)}`, `i${rows}`, alias, extra.subject ?? "Hello", status, extra.error ?? null, extra.trackers ?? 0, at, at)
		.run();
const addEvent = (kind: string, status: string, alias: string, at: number, detail = "", contact: string | null = null) =>
	db.prepare("INSERT INTO events (id, kind, contact_id, alias_address, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(`e${(rows += 1)}`, kind, contact, alias, status, detail, at).run();

describe("the days statistics are counted by", () => {
	it("begin at midnight where the reader is, also when the clocks change", () => {
		const days = (zone: string, at: string, count = 3) => {
			const { startOf } = calendarOf(zone);
			const { first, last } = lastDays(count, keptDays(zone, utc(at)));
			expect((last - first) / 86400).toBe(count - 1);
			return Array.from({ length: count }, (_, index) => first + index * 86400).map((date) => `${isoDate(date)} from ${iso(startOf(date))}`);
		};
		expect(days("UTC", "2026-12-24T09:00", 2)).toEqual(["2026-12-23 from 2026-12-23T00:00", "2026-12-24 from 2026-12-24T00:00"]);
		// Already the 24th in Taipei, while it is still the 23rd in UTC.
		expect(days("Asia/Taipei", "2026-12-23T17:00", 2)).toEqual(["2026-12-23 from 2026-12-22T16:00", "2026-12-24 from 2026-12-23T16:00"]);
		expect(days("Europe/Berlin", "2026-03-30T10:00")).toEqual(["2026-03-28 from 2026-03-27T23:00", "2026-03-29 from 2026-03-28T23:00", "2026-03-30 from 2026-03-29T22:00"]);
		expect(days("America/New_York", "2026-11-02T12:00")).toEqual(["2026-10-31 from 2026-10-31T04:00", "2026-11-01 from 2026-11-01T04:00", "2026-11-02 from 2026-11-02T05:00"]);
		// The clocks go forward at midnight itself: that day begins at one o'clock.
		expect(days("America/Havana", "2026-03-09T12:00")).toEqual(["2026-03-07 from 2026-03-07T05:00", "2026-03-08 from 2026-03-08T05:00", "2026-03-09 from 2026-03-09T04:00"]);
		expect(days("Pacific/Kiritimati", "2026-12-23T11:00", 1)).toEqual(["2026-12-24 from 2026-12-23T10:00"]);
		expect(days("Asia/Kolkata", "2026-12-24T00:00", 1)).toEqual(["2026-12-24 from 2026-12-23T18:30"]);
	});

	it("are read strictly, and a period stays within the year activity is kept", () => {
		for (const text of ["", "2026-2-3", "2026-02-30", "2026-13-01", "24.12.2026", "2026-12-24T00:00", " 2026-12-24", undefined, null, 20261224, ["2026-12-24"]]) expect(readDate(text), String(text)).toBeNull();
		expect(readDate("2028-02-29")).toBe(utc("2028-02-29T00:00"));
		const kept = keptDays("Asia/Taipei", utc("2026-12-23T17:00"));
		const between = (from: string | null, to: string | null) => {
			const { first, last } = daysBetween(readDate(from), readDate(to), kept);
			return `${isoDate(first)} to ${isoDate(last)}`;
		};
		expect(between("2026-11-01", "2026-11-30")).toBe("2026-11-01 to 2026-11-30");
		expect(between("2026-11-30", "2026-11-01")).toBe("2026-11-01 to 2026-11-30");
		expect(between("2026-11-05", null)).toBe("2026-11-05 to 2026-12-24");
		expect(between(null, "2026-11-05")).toBe("2025-12-24 to 2026-11-05");
		expect(between("0001-01-01", "9999-12-31")).toBe("2025-12-24 to 2026-12-24");
		expect(between("2030-01-01", "2031-01-01")).toBe("2026-12-24 to 2026-12-24");
	});

	it("take the time zone Cloudflare gives, and UTC when there is none or an unknown one", () => {
		const request = (cf?: unknown) => Object.assign(new Request(ORIGIN), cf === undefined ? {} : { cf });
		expect(timeZoneOf(request({ timezone: "Asia/Taipei" }))).toBe("Asia/Taipei");
		for (const cf of [undefined, {}, { timezone: "" }, { timezone: "Mars/Olympus" }, { timezone: 8 }]) expect(timeZoneOf(request(cf))).toBe("UTC");
	});
});

describe("mail statistics", () => {
	const at = utc("2026-12-24T03:00");
	const midnight = utc("2026-12-23T16:00");
	const last = (count: number, zone: string) => lastDays(count, keptDays(zone, at));
	const period = (first: string, until: string): Period => ({ first: readDate(first)!, last: readDate(until)! });

	it("count each message on the day it arrived or was sent", async () => {
		await addAlias("shop@a.test");
		await addForward("shop@a.test", "sent", midnight, { trackers: 3 });
		await addForward("shop@a.test", "sent", midnight - 1, { trackers: 1 });
		await addForward("shop@a.test", "skipped", at);
		await addForward("shop@a.test", "failed", at - 60);
		await addForward("shop@a.test", "processing", at - 60);
		await addForward("shop@a.test", "sent", utc("2026-12-17T15:59"));
		await addEvent("reply", "sent", "shop@a.test", at);
		await addEvent("reply", "rejected", "shop@a.test", at);
		await addEvent("send", "sent", "shop@a.test", at);
		await addEvent("smtp_send", "ok", "shop@a.test", midnight - 1);
		await addEvent("smtp_send", "failed", "shop@a.test", at);
		await addEvent("unsubscribe", "done", "shop@a.test", at);
		const { days, totals } = await mailStats(db, last(7, "Asia/Taipei"), "Asia/Taipei");
		expect(days).toHaveLength(7);
		expect(days.at(-1)).toEqual({ date: utc("2026-12-24T00:00"), until: utc("2026-12-24T00:00"), forwarded: 1, skipped: 1, failed: 1, replied: 1, sent: 1, trackers: 3 });
		expect(days.at(-2)).toEqual({ date: utc("2026-12-23T00:00"), until: utc("2026-12-23T00:00"), forwarded: 1, skipped: 0, failed: 0, replied: 0, sent: 1, trackers: 1 });
		// The one of the 17th arrived a minute before the period began.
		expect(totals).toEqual({ forwarded: 2, skipped: 1, failed: 1, replied: 1, sent: 2, trackers: 4 });
	});

	it("list the aliases with the most mail, without deleted ones", async () => {
		for (const [alias, messages, deleted] of [["a@a.test", 2, null], ["b@a.test", 3, null], ["gone@a.test", 9, at]] as const) {
			await addAlias(alias, deleted);
			for (let n = 0; n < messages; n += 1) await addForward(alias, n ? "skipped" : "sent", at - n);
		}
		expect((await mailStats(db, last(7, "UTC"), "UTC")).busiest).toEqual([
			{ alias: "b@a.test", forwarded: 1, skipped: 2, failed: 0 },
			{ alias: "a@a.test", forwarded: 1, skipped: 1, failed: 0 },
		]);
	});

	it("cover a period in the past from its first midnight to its last one, for all aliases or one", async () => {
		await addAlias("shop@a.test");
		await addAlias("news@a.test");
		// From the 1st to the 3rd in Taipei: 16:00 UTC on the day before is midnight there.
		for (const [alias, time] of [["shop@a.test", "2026-10-31T15:59"], ["shop@a.test", "2026-10-31T16:00"], ["news@a.test", "2026-11-02T01:00"], ["shop@a.test", "2026-11-03T15:59"], ["shop@a.test", "2026-11-03T16:00"]] as const) {
			await addForward(alias, "sent", utc(time));
			await addEvent("reply", "sent", alias, utc(time));
		}
		const chosen = period("2026-11-01", "2026-11-03");
		const all = await mailStats(db, chosen, "Asia/Taipei");
		expect(all.days.map((day) => [isoDate(day.date), day.forwarded, day.replied])).toEqual([["2026-11-01", 1, 1], ["2026-11-02", 1, 1], ["2026-11-03", 1, 1]]);
		expect(all.busiest).toEqual([{ alias: "shop@a.test", forwarded: 2, skipped: 0, failed: 0 }, { alias: "news@a.test", forwarded: 1, skipped: 0, failed: 0 }]);
		const one = await mailStats(db, chosen, "Asia/Taipei", "shop@a.test");
		expect(one.totals).toMatchObject({ forwarded: 2, replied: 2 });
		expect(one.busiest).toEqual([]);
	});

	it("are counted by the week when the period is long, with every day in one of them", async () => {
		expect((await mailStats(db, period("2026-09-24", "2026-12-24"), "UTC")).days).toHaveLength(92);
		await addForward("shop@a.test", "sent", utc("2026-09-23T00:00"));
		await addForward("shop@a.test", "sent", utc("2026-09-24T23:59"));
		await addForward("shop@a.test", "failed", utc("2026-12-18T00:00"));
		const { days, totals } = await mailStats(db, period("2026-09-23", "2026-12-24"), "UTC");
		expect(days).toHaveLength(14);
		expect([days[0]!, days.at(-1)!].map((week) => `${isoDate(week.date)} to ${isoDate(week.until)}`)).toEqual(["2026-09-23 to 2026-09-24", "2026-12-18 to 2026-12-24"]);
		for (const [index, week] of days.slice(1).entries()) expect(week.date).toBe(days[index]!.until + 86400);
		expect([days[0]!.forwarded, days.at(-1)!.failed]).toEqual([2, 1]);
		expect(totals).toMatchObject({ forwarded: 2, failed: 1 });
	});

	it("read no more of the history than the period, whatever is asked", async () => {
		const plans: string[] = [];
		// Hands the statements of a page to the database as questions about how it would run them.
		const asking = {
			prepare: (sql: string) => ({ bind: (...values: unknown[]) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...values) }),
			batch: async (statements: D1PreparedStatement[]) => {
				for (const statement of statements) plans.push((await statement.all<{ detail: string }>()).results.map((row) => row.detail).join(" | "));
				return [];
			},
		} as unknown as D1Database;
		await mailStats(asking, last(30, "UTC"), "UTC");
		await mailStats(asking, last(30, "UTC"), "UTC", "shop@a.test");
		expect(plans).toHaveLength(5);
		for (const plan of plans) expect(plan).not.toMatch(/SCAN (?!part\b)/);
		for (const index of [0, 2]) expect(plans[index]).toMatch(/forwards_created_idx \(created_at>\? AND created_at<\?\)/);
		for (const index of [1, 4]) expect(plans[index]).toMatch(/events_kind_created_idx|events_alias_idx/);
		expect(plans[3]).toContain("forwards_alias_status_created_idx (alias_address=? AND status=? AND created_at>? AND created_at<?)");

		const plan = async (filter: ActivityFilter) => (await (activityPageStmt(asking, 50, 0, filter) as D1PreparedStatement).all<{ detail: string }>()).results.map((row) => row.detail).join(" | ");
		expect(await plan({})).toMatch(/forwards_updated_idx.*events_created_idx/);
		expect(await plan({})).not.toContain("TEMP B-TREE");
		expect(await plan({ kind: "forward", status: "failed" })).toMatch(/forwards_updated_idx/);
		expect(await plan({ kind: "reply" })).toMatch(/events_kind_created_idx/);
		expect(await plan({ alias: "shop@a.test" })).not.toContain("SCAN");
		expect(await plan({ since: 5, before: 9 })).toMatch(/forwards_updated_idx \(updated_at>\? AND updated_at<\?\).*events_created_idx \(created_at>\? AND created_at<\?\)/);
	});

	it("have an axis of whole messages with a handful of lines", () => {
		for (const [most, step] of [[1, 1], [4, 1], [5, 2], [13, 5], [20, 5], [21, 10], [99, 50], [400, 100], [401, 200], [12_345, 5000]] as const) expect([most, axisStep(most)]).toEqual([most, step]);
	});
});

describe("the statistics page", () => {
	it("shows the numbers as a chart and as a table with the same days", async () => {
		const now = Math.floor(Date.now() / 1000);
		await addAlias("shop@a.test");
		for (let n = 0; n < 12; n += 1) await addForward("shop@a.test", n < 9 ? "sent" : n < 11 ? "skipped" : "failed", now - n * 1000, { trackers: 200 });
		const { status, body } = await get("/stats?days=7", { timezone: "Asia/Taipei" });
		expect(status).toBe(200);
		expect(body.match(/<svg class="day"/g)).toHaveLength(7);
		const table = body.slice(body.indexOf('id="stats-days"'), body.indexOf("</table>"));
		expect(table.match(/<th scope="row">/g)).toHaveLength(7);
		// The script reads the numbers of the chart from the first columns, in the order of the legend.
		const names = [...body.slice(body.indexOf('class="legend"'), body.indexOf('class="chart"')).matchAll(/<\/span>([^<]+)<\/li>/g)].map((match) => match[1]);
		expect(names).toEqual(["Forwarded", "Skipped", "Failed"]);
		expect([...table.matchAll(/<th>([^<]+)<\/th>/g)].map((match) => match[1]).slice(1, 4)).toEqual(names);
		expect(body).toContain("<dd>2,400</dd>");
		// The list shows the same days.
		expect(body).toMatch(/<a href="\/activity\?kind=forward&amp;status=skipped&amp;from=\d{4}-\d\d-\d\d&amp;to=\d{4}-\d\d-\d\d">Skipped<\/a>/);
		expect(body).toContain('<a href="/aliases/shop%40a.test"><code>shop@a.test</code></a>');
		expect(body).toContain("Each day begins at midnight in the time zone Asia/Taipei.");
		expect(body).toContain('<a href="/stats?days=7" aria-current="true">Last 7 days</a>');
		// The page's policy allows no inline style, so nothing may depend on one.
		expect(body).not.toMatch(/ style="/);
		expect(body).toMatch(/<a href="\/activity" aria-current="page">/);
	});

	it("shows the days the owner chooses, and offers no others than those that are kept", async () => {
		const today = Math.floor(Date.now() / 86_400_000) * 86400;
		const day = (ago: number) => isoDate(today - ago * 86400);
		await addForward("shop@a.test", "sent", today - 40 * 86400);
		const { status, body } = await get(`/stats?from=${day(41)}&to=${day(39)}`);
		expect(status).toBe(200);
		expect(body.match(/<svg class="day"/g)).toHaveLength(3);
		expect(body).toContain(`<input type="date" name="from" value="${day(41)}" min="${day(365)}" max="${day(0)}" />`);
		expect(body).toContain(`<input type="date" name="to" value="${day(39)}" min="${day(365)}" max="${day(0)}" />`);
		expect(body).toContain(`href="/activity?kind=forward&amp;status=sent&amp;from=${day(41)}&amp;to=${day(39)}"`);
		// None of the offered periods is the one shown. After a change of language or colours the page is the same.
		expect(body).not.toContain('aria-current="true">Last');
		expect(body).toContain(`value="/stats?from=${day(41)}&amp;to=${day(39)}"`);
		expect(body).toContain("Mail per day");
		// Days that make no sense are no error, and nothing from the address gets into the page.
		const odd = await get(`/stats?from=%22%3E%3Cb%3E&to=9999-12-31`);
		expect(odd.status).toBe(200);
		expect(odd.body).toContain(`name="to" value="${day(0)}"`);
		expect(odd.body).not.toContain('"><b>');
		expect((await get("/stats?from=nonsense")).body).toContain('<a href="/stats" aria-current="true">Last 30 days</a>');
	});

	it("shows a long period by the week, each named by its first and last day", async () => {
		const today = Math.floor(Date.now() / 86_400_000) * 86400;
		await addForward("shop@a.test", "sent", today);
		const { body } = await get(`/stats?from=${isoDate(today - 364 * 86400)}`);
		expect(body).toContain("<h2>Mail per week</h2>");
		expect(body.match(/<svg class="day"/g)).toHaveLength(53);
		const name = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).formatRange((today - 6 * 86400) * 1000, today * 1000);
		expect(body).toContain(`<tr><th scope="row">${name}</th><td>1</td>`);
		expect(body).toContain("<th>Period</th>");
	});

	it("says so when there was no mail, and falls back to 30 days", async () => {
		const { body } = await get("/stats?days=100000");
		expect(body).toContain('<a href="/stats" aria-current="true">Last 30 days</a>');
		expect(body.match(/No mail in this period\./g)).toHaveLength(2);
		expect(body).not.toContain("data-chart=");
	});

	it("keeps a single failure among many messages visible, and the column as high as its total", async () => {
		const now = Math.floor(Date.now() / 1000);
		await addAlias("shop@a.test");
		await db.batch(Array.from({ length: 400 }, (_, n) => db.prepare("INSERT INTO forwards (id, inbound_id, alias_address, status, created_at, updated_at) VALUES (?1, ?1, 'shop@a.test', ?2, ?3, ?3)").bind(`x${n}`, n ? "sent" : "failed", now)));
		const { body } = await get("/stats?days=7");
		const [column] = body.match(/<svg y="0%" height="100%">.*?<\/svg>/s) ?? [];
		expect(column).toContain('<rect class="bar end s-failed" y="0%"');
		expect(column).toContain('<rect class="bar s-forwarded" y="2%"');
	});

	it("needs a session", async () => {
		const response = await app.fetch(new Request(`${ORIGIN}/stats`), env);
		expect(response.status).toBe(302);
		expect((await app.fetch(new Request(`${ORIGIN}/export/activity.csv`), env)).status).toBe(302);
	});
});

describe("the activity list", () => {
	beforeEach(async () => {
		await addForward("shop@a.test", "sent", 100, { subject: "First order" });
		await addForward("shop@a.test", "skipped", 101, { error: "sender is blocked" });
		await addForward("news@a.test", "failed", 102, { error: "mailbox full" });
		await addEvent("reply", "sent", "shop@a.test", 103, "answered");
		await addEvent("send", "sent", "news@a.test", 104, "written through a reverse alias");
		await addEvent("smtp_send", "ok", "shop@a.test", 105, "[cred1] SMTP sent to bob@store.test");
		await addEvent("security", "done", "", 106, "Signed in");
	});
	const details = async (filter: ActivityFilter) => (await activityPageStmt(db, 50, 0, filter).all<{ detail: string }>()).results.map((row) => row.detail);
	const total = async (filter: ActivityFilter) => (await activityTotalStmt(db, filter).first<{ total: number }>())!.total;

	it("can be narrowed by type, status and alias, together with a search", async () => {
		const cases: [ActivityFilter, string[]][] = [
			[{ kind: "forward" }, ["mailbox full", "sender is blocked", "First order"]],
			[{ kind: "send" }, ["[cred1] SMTP sent to bob@store.test", "written through a reverse alias"]],
			[{ kind: "security" }, ["Signed in"]],
			[{ status: "sent" }, ["[cred1] SMTP sent to bob@store.test", "written through a reverse alias", "answered", "First order"]],
			[{ status: "sent", alias: "shop@a.test" }, ["[cred1] SMTP sent to bob@store.test", "answered", "First order"]],
			[{ kind: "forward", status: "skipped", alias: "shop@a.test" }, ["sender is blocked"]],
			[{ kind: "reply", status: "failed" }, []],
			[{ alias: "shop" }, []],
			[{ query: "order", kind: "forward" }, ["First order"]],
			[{ query: "order", kind: "reply" }, []],
			[{ since: 102, before: 104 }, ["answered", "mailbox full"]],
			[{ since: 105 }, ["Signed in", "[cred1] SMTP sent to bob@store.test"]],
			[{ before: 101, kind: "forward" }, ["First order"]],
			[{ since: 0, before: 0 }, []],
		];
		for (const [filter, expected] of cases) {
			expect(await details(filter), JSON.stringify(filter)).toEqual(expected);
			expect(await total(filter), JSON.stringify(filter)).toBe(expected.length);
		}
	});

	it("shows mail sent from a mail app as sent mail, and keeps the filter from page to page", async () => {
		const { body } = await get("/activity?kind=send&status=sent&q=sent");
		expect(body).toContain("SMTP sent to bob@store.test");
		expect(body).not.toContain("smtp_send");
		expect(body).toMatch(/<option value="send" selected>Send<\/option>/);
		expect(body).toMatch(/<option value="sent" selected>sent<\/option>/);
		expect(body).toContain('<a href="/export/activity.csv?q=sent&amp;kind=send&amp;status=sent" download>Download CSV</a>');
		for (let n = 0; n < 60; n += 1) await addForward("shop@a.test", "skipped", 200 + n);
		const filtered = (await get("/activity?kind=forward&status=skipped&alias=Shop%40a.test")).body;
		expect(filtered).toContain("61 entries");
		expect(filtered).toContain('href="/activity?kind=forward&amp;status=skipped&amp;alias=shop%40a.test&amp;page=2"');
		expect(filtered).toContain('<input type="hidden" name="alias" value="shop@a.test" />');
		// The way out keeps the page size, and nothing else.
		expect((await get("/activity?kind=forward&per=25")).body).toContain('<a href="/activity?per=25">Clear search</a>');
	});

	it("ignores a type or status there is not", async () => {
		const { body } = await get("/activity?kind=nonsense&status=ok");
		expect(body).toContain("7 entries");
		expect(body).not.toContain("Clear search");
	});

	it("can be narrowed to days, in the list, from page to page and in the file", async () => {
		const midnight = utc("2026-12-01T16:00");
		await addForward("shop@a.test", "sent", midnight - 1, { subject: "The day before" });
		await addForward("shop@a.test", "sent", midnight, { subject: "At midnight" });
		await addEvent("reply", "sent", "shop@a.test", midnight + 86399, "At the end");
		await addForward("shop@a.test", "sent", midnight + 86400, { subject: "The day after" });
		const zone = { timezone: "Asia/Taipei" };
		const { body } = await get("/activity?from=2026-12-02&to=2026-12-02", zone);
		expect(body).toContain("2 entries");
		for (const text of ["At midnight", "At the end"]) expect(body).toContain(text);
		expect(body).not.toContain("The day");
		expect(body).toContain('href="/export/activity.csv?from=2026-12-02&amp;to=2026-12-02"');
		expect(body).toContain('name="from" value="2026-12-02"');
		expect(body).toContain("Clear search");
		expect((await get("/export/activity.csv?from=2026-12-02&to=2026-12-02", zone)).body.trim().split("\r\n")).toHaveLength(3);
		// Either side can be open, the order does not matter, and what is not a day is left out.
		expect((await get("/activity?from=2026-12-02", zone)).body).toContain("3 entries");
		expect((await get("/activity?to=2026-12-01", zone)).body).toContain("8 entries");
		expect((await get("/activity?from=2026-12-03&to=2026-12-02", zone)).body).toContain("3 entries");
		expect((await get("/activity?from=2026-02-31", zone)).body).toContain("11 entries");
	});

	it("runs nothing in a spreadsheet that splits cells at semicolons or reads full-width signs", async () => {
		const subjects: [string, string][] = [
			['Hi;=HYPERLINK("https://evil.test")', `"Hi;'=HYPERLINK(""https://evil.test"")"`],
			["Hi; \"@SUM(1)", `"Hi; ""'@SUM(1)"`],
			["Hi;;+1;-2", "Hi;;'+1;'-2"],
			["\uff1d1+1", "'\uff1d1+1"],
			["\n=1+1", "'=1+1"],
			["Hi\r\n=1+1", "Hi =1+1"],
			["\u0000=1+1", "'=1+1"],
			["Hi;\u0001=1+1", "Hi; '=1+1"],
			["Order 5; ready = yes", "Order 5; ready = yes"],
		];
		for (const [index, [subject]] of subjects.entries()) await addForward("shop@a.test", "sent", 9000 - index, { subject });
		const lines = (await get("/export/activity.csv?kind=forward&status=sent")).body.split("\r\n").slice(1, subjects.length + 1);
		expect(lines.map((line) => line.split(",sent,shop@a.test,")[1])).toEqual(subjects.map(([, cell]) => cell));
	});

	it("can be downloaded as it is filtered, without running anything in a spreadsheet", async () => {
		await addForward("shop@a.test", "sent", utc("2026-12-24T09:30"), { subject: '=HYPERLINK("https://evil.test","Click")' });
		const { response, body } = await get("/export/activity.csv?kind=forward&alias=shop%40a.test");
		expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
		expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="aliasflare-activity-\d{4}-\d\d-\d\d\.csv"$/);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(body).toBe(
			[
				"time_utc,kind,status,alias,detail",
				`2026-12-24 09:30:00,forward,sent,shop@a.test,"'=HYPERLINK(""https://evil.test"",""Click"")"`,
				"1970-01-01 00:01:41,forward,skipped,shop@a.test,sender is blocked",
				"1970-01-01 00:01:40,forward,sent,shop@a.test,First order",
				"",
			].join("\r\n"),
		);
	});

	it("gives the newest entries when there are more than one file may have", async () => {
		expect(activityExportLimit("free")).toBeLessThan(activityExportLimit("paid"));
		expect((await exportActivity(db, {}, 2)).split("\r\n").slice(1, -1)).toEqual(["1970-01-01 00:01:46,security,done,,Signed in", expect.stringContaining(",send,sent,shop@a.test,")]);
		const limit = activityExportLimit("free");
		await db.prepare("INSERT INTO events (id, kind, status, detail, created_at) SELECT 'many' || value, 'reply', 'sent', 'x', 1 FROM json_each(?)").bind(JSON.stringify(Array.from({ length: limit }, (_, n) => n))).run();
		env = { ...env, WORKERS_PLAN: "free" } as unknown as Env;
		expect((await get("/activity")).body).toContain("Download CSV</a> (the newest 2,000 entries)");
		expect((await get("/export/activity.csv")).body.split("\r\n")).toHaveLength(limit + 2);
	});
});

describe("mail sent from the dashboard", () => {
	beforeEach(async () => {
		await addAlias("shop@a.test");
		await saveSettings(db, { ...(await loadSettings(db)), aliasDomains: ["a.test"], defaultDestination: "me@home.test" });
	});
	const compose = () => post("/mailbox/compose", { from: "shop@a.test", to: "bob@store.test", subject: "Hi", text: "Hello" });

	it("is in the activity and counts for its alias, like mail from a mail app", async () => {
		await addEvent("smtp_send", "ok", "shop@a.test", 50);
		await addEvent("smtp_send", "failed", "shop@a.test", 51);
		// Sent through a reverse alias: the contact's own count has it already.
		await db.prepare("INSERT INTO contacts (id, alias_address, email, reverse_local, sent_count, last_sent_at, created_at) VALUES ('c1', 'shop@a.test', 'bob@store.test', 'r1', 1, 40, 1)").run();
		await addEvent("send", "sent", "shop@a.test", 40, "", "c1");
		expect(noticeOf((await compose()).headers.get("location"))).toContain("sent");
		expect(sent).toHaveLength(1);
		const event = await db.prepare("SELECT kind, status, alias_address, detail FROM events ORDER BY created_at DESC").first();
		expect(event).toEqual({ kind: "send", status: "sent", alias_address: "shop@a.test", detail: "Sent to bob@store.test from the dashboard" });
		const totals = (await aliasTotals(db, "shop@a.test"))!;
		expect(totals.nb_sent).toBe(3);
		expect(totals.last_sent_at).toBeGreaterThan(1000);
		expect((await db.prepare("SELECT last_used_at FROM aliases").first<{ last_used_at: number }>())!.last_used_at).toBeGreaterThan(1000);
		const { body } = await get("/aliases/shop%40a.test");
		expect(body).toMatch(/<a href="\/activity\?kind=send&amp;status=sent&amp;alias=shop%40a\.test">Sent<\/a><\/dt><dd>3<\/dd>/);
		expect(await aliasTotals(db, "nobody@a.test")).toBeNull();
	});

	it("is recorded with the reason when it could not be sent", async () => {
		sendFails = "recipient is suppressed";
		expect(noticeOf((await compose()).headers.get("location"))).not.toContain("sent.");
		expect(await db.prepare("SELECT kind, status, detail FROM events").first()).toEqual({ kind: "send", status: "failed", detail: "Not sent to bob@store.test: recipient is suppressed" });
		expect((await aliasTotals(db, "shop@a.test"))!.nb_sent).toBe(0);
	});
});
