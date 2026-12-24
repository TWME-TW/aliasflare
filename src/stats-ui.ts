/** The statistics page: headline numbers, a chart of mail by day with the same numbers as a table, and the busiest aliases. */
import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { Translate } from "./i18n";
import { DEFAULT_STATS_DAYS, STATS_DAYS, type DayCounts, type MailCounts, type MailStats } from "./stats";
import { activitySubnav, formatNumber, page, tiles } from "./ui";

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

/** What became of the mail that arrived, from the bottom of a column up. */
const ENDS = ["forwarded", "skipped", "failed"] as const;
/** The least of the chart's height a part gets, so that one failure among hundreds of messages still shows. */
const VISIBLE = 0.02;

const percent = (share: number): string => `${Math.round(share * 10_000) / 100}%`;
const pathOf = (days: number): string => (days === DEFAULT_STATS_DAYS ? "/stats" : `/stats?days=${days}`);
const received = (day: DayCounts): number => ENDS.reduce((sum, end) => sum + day[end], 0);

/** The distance between the chart's lines: 1, 2 or 5 times a power of ten, and whole messages. */
export function axisStep(max: number): number {
	const least = Math.max(1, max / 4);
	const size = 10 ** Math.floor(Math.log10(least));
	return size * [1, 2, 5, 10].find((step) => step * size >= least)!;
}

/** One day's column. Each part is drawn from its top down to below the chart, over the part above it, so only the top one shows its round corners. */
function column(day: DayCounts, top: number): Html | string {
	const parts = ENDS.filter((end) => day[end] > 0).map((end) => ({ end, share: Math.max(day[end] / top, VISIBLE) }));
	if (!parts.length) return "";
	const height = Math.max(received(day) / top, parts.length * VISIBLE);
	// What the smallest parts got on top comes off the largest, so the column is as high as its total.
	const largest = parts.reduce((a, b) => (b.share > a.share ? b : a));
	largest.share += height - parts.reduce((sum, part) => sum + part.share, 0);
	let above = 0;
	return html`<svg y="${percent(1 - height)}" height="${percent(height)}">${parts.reverse().map(({ end, share }, index) => {
		const y = percent(above / height);
		above += share;
		return index
			? html`<rect class="bar gap" y="${y}" height="200%"/><rect class="bar s-${end}" y="${y}" height="200%" transform="translate(0 2)"/>`
			: html`<rect class="bar end s-${end}" y="${y}" height="200%"/>`;
	})}</svg>`;
}

function chart(t: Translate, days: DayCounts[], names: Record<keyof MailCounts, string>, title: string): Html {
	const most = Math.max(...days.map(received));
	const step = axisStep(most);
	const lines = Math.ceil(most / step);
	const number = new Intl.NumberFormat(t.locale, most >= 10_000 ? { notation: "compact" } : {});
	const short = new Intl.DateTimeFormat(t.locale, { month: "numeric", day: "numeric", timeZone: "UTC" });
	// Every date has a label while there is room for that; then every fifth or fifteenth, counted back from today.
	const every = days.length <= 14 ? 1 : days.length <= 60 ? 5 : 15;
	return html`<ul class="legend">${ENDS.map((end) => html`<li><span class="key s-${end}"></span>${names[end]}</li>`)}</ul>
<div class="chart" data-chart="stats-days">
<div class="chart-y" aria-hidden="true">${Array.from({ length: lines + 1 }, (_, line) => html`<span>${number.format((lines - line) * step)}</span>`)}</div>
<svg class="chart-plot" role="img" aria-label="${title}">
${Array.from({ length: lines + 1 }, (_, line) => html`<line x2="100%" y1="${percent(line / lines)}" y2="${percent(line / lines)}"/>`)}
${days.map((day, index) => html`<svg class="day" x="${percent(index / days.length)}" width="${percent(1 / days.length)}"><rect width="100%" height="100%"/>${column(day, lines * step)}</svg>`)}
</svg>
<svg class="chart-x" aria-hidden="true">${days.map((day, index) => ((days.length - 1 - index) % every ? "" : html`<text x="${percent((index + 0.5) / days.length)}" y="18" text-anchor="middle">${short.format(day.date * 1000)}</text>`))}</svg>
<div class="chart-tip" role="status" data-chart-tip hidden></div>
</div>`;
}

export function statsPage(t: Translate, input: { stats: MailStats; days: number; timeZone: string }): Html {
	const { days, totals, busiest } = input.stats;
	const names: Record<keyof MailCounts, string> = {
		forwarded: t("hist.forwarded"),
		skipped: t("mb.folder.Skipped"),
		failed: t("mb.folder.Failed"),
		replied: t("hist.replied"),
		sent: t("hist.sent"),
		trackers: t("stats.trackers"),
	};
	const entries: Partial<Record<keyof MailCounts, string>> = { forwarded: "forward&status=sent", skipped: "forward&status=skipped", failed: "forward&status=failed", replied: "reply&status=sent", sent: "send&status=sent" };
	const counts = Object.keys(names) as (keyof MailCounts)[];
	const date = new Intl.DateTimeFormat(t.locale, { dateStyle: "medium", timeZone: "UTC" });
	const period = t("stats.lastDays", { count: String(input.days) });
	return page(
		t("nav.stats"),
		html`<main>
${activitySubnav(t, "/stats")}
<section>
<h2>${t("nav.stats")}</h2>
<nav class="subnav-secondary" aria-label="${t("stats.period")}">
${STATS_DAYS.map((count) => html`<a href="${pathOf(count)}" ${count === input.days ? html`aria-current="true"` : ""}>${t("stats.lastDays", { count: String(count) })}</a>`)}
</nav>
${tiles(t, counts.map((name) => ({ label: names[name], value: totals[name], ...(entries[name] ? { href: `/activity?kind=${entries[name]}` } : {}) })))}
</section>
<section>
<h2>${t("stats.perDay")}</h2>
${days.some(received) ? chart(t, days, names, `${t("stats.perDay")}, ${period}`) : html`<p class="muted">${t("stats.none")}</p>`}
<p class="help">${t("stats.timeZone", { zone: input.timeZone })}</p>
<details><summary>${t("stats.table")}</summary>
<div class="table-wrap"><table class="numbers mt12" id="stats-days"><thead><tr><th>${t("stats.day")}</th>${counts.map((name) => html`<th>${names[name]}</th>`)}</tr></thead><tbody>
${[...days].reverse().map((day) => html`<tr><th scope="row">${date.format(day.date * 1000)}</th>${counts.map((name) => html`<td>${formatNumber(day[name], t.locale)}</td>`)}</tr>`)}
</tbody></table></div>
</details>
</section>
<section>
<h2>${t("stats.busiest")}</h2>
${busiest.length
	? html`<div class="table-wrap"><table class="rt compact numbers busiest"><thead><tr><th>${t("dash.colAlias")}</th>${ENDS.map((end) => html`<th>${names[end]}</th>`)}</tr></thead><tbody>
${busiest.map((row) => html`<tr><td data-label="${t("dash.colAlias")}"><a href="/aliases/${encodeURIComponent(row.alias)}"><code>${row.alias}</code></a></td>${ENDS.map((end) => html`<td data-label="${names[end]}">${formatNumber(row[end], t.locale)}</td>`)}</tr>`)}
</tbody></table></div>`
	: html`<p class="muted">${t("stats.none")}</p>`}
</section>
</main>`,
		{ t, nav: true, current: "/stats", path: pathOf(input.days) },
	);
}
