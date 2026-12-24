/**
 * Dashboard Webmail UI for aliasflare's built-in mailbox (and optional Mailflare view).
 * Uses strict <iframe sandbox=""> isolation for HTML email previews so scripts and external
 * tracking pixels never run inside the dashboard.
 */
import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { Email } from "postal-mime";
import type { Translate } from "./i18n";
import { canResend, MAILBOX_FOLDERS, RESENT_FLAG, type MailboxFolder, type MailboxFolderStats, type MailboxMessage } from "./mailbox";
import type { MailflareEmailSummary } from "./mailflare";
import { ALIAS_PAGE_SIZES, noticeBox, page, type Notice } from "./ui";

/** Messages per page in the mailbox list when the URL does not choose one. */
export const DEFAULT_MAILBOX_PAGE_SIZE = 50;

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

const shortDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function fmtTime(epoch: number, locale: string): string {
	if (!epoch) return "—";
	try {
		let fmt = shortDateTimeFormatters.get(locale);
		if (!fmt) {
			fmt = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
			shortDateTimeFormatters.set(locale, fmt);
		}
		return fmt.format(new Date(epoch * 1000));
	} catch {
		return new Date(epoch * 1000).toISOString().slice(0, 16).replace("T", " ");
	}
}

function fmtBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What can be picked to be sent on. Not what went out already: that is still offered on the message's own page. */
const pickable = (msg: MailboxMessage): boolean => canResend(msg) && !msg.flags.includes(RESENT_FLAG);

/** Forwards the messages picked in the list below it. The page's script asks for them one at a time and marks each that went out. */
function resendBar(t: Translate, back: string): Html {
	return html`<form id="bulk" class="toolbar bulk" method="post" action="/mailbox/resend" data-bulk data-each="/mailbox/{id}/resend"
 data-msg-done="${t("notice.mbResentCount", { count: "{count}", total: "{total}" })}" data-msg-failed="${t("link.error")}" data-none-selected="${t("notice.nothingSelected")}">
<input type="hidden" name="back" value="${back}" />
<span class="muted" data-selected-count data-template="${t("bulk.selected", { count: "{count}" })}">${t("bulk.selected", { count: "0" })}</span>
<button class="primary">${t("mb.resend")}</button>
</form>`;
}

/**
 * `back` offers to send on the messages one picks, and is where that returns to. `oneAlias` leaves out the
 * columns that would say the same in every row.
 */
function messageTable(t: Translate, messages: MailboxMessage[], { back, oneAlias }: { back?: string; oneAlias?: boolean }): Html {
	const pick = back !== undefined && messages.some(pickable);
	return html`${pick ? resendBar(t, back) : ""}
<div class="table-wrap"><table class="rt mailbox mt12"><thead><tr>${pick ? html`<th class="pick"><input type="checkbox" aria-label="${t("bulk.selectAll")}" data-select-all /></th>` : ""}<th class="mb-from">${t("mb.colFrom")}</th><th class="mb-subject">${t("mb.colSubject")}</th>${oneAlias ? "" : html`<th class="mb-alias">${t("mb.colAlias")}</th><th class="mb-folder">${t("mb.colFolder")}</th>`}<th class="mb-when">${t("dash.colWhen")}</th></tr></thead><tbody>
${messages.map((msg) => {
	const unread = !msg.flags.includes("\\Seen");
	const resent = msg.flags.includes(RESENT_FLAG);
	const offered = pick && pickable(msg);
	return html`<tr>
${pick ? html`<td class="pick">${offered ? html`<input type="checkbox" form="bulk" name="ids" value="${msg.id}" aria-label="${t("dash.select", { alias: msg.subject })}" data-pick />` : ""}</td>` : ""}
<td class="mb-from" data-label="${t("mb.colFrom")}">${unread ? html`<b>${msg.from_name || msg.from_address || "—"}</b>` : (msg.from_name || msg.from_address || "—")}</td>
<td class="mb-subject" data-label="${t("mb.colSubject")}"><div class="mb-subj"><div class="mb-subj-head"><a class="mb-subj-link" href="/mailbox/${encodeURIComponent(msg.id)}">${unread ? html`<b>${msg.subject}</b>` : msg.subject}</a>${msg.reason_detail ? html`<span class="pill mb-reason ${msg.folder === "Failed" ? "bad" : ""}" title="${msg.reason_detail}">${msg.reason_detail.slice(0, 80)}</span>` : ""}${resent || offered ? html`<span class="pill ok" data-done${resent ? "" : html` hidden`}>${t("mb.resent")}</span>` : ""}</div>${msg.snippet ? html`<div class="muted mb-snippet">${msg.snippet.slice(0, 120)}</div>` : ""}</div></td>
${oneAlias ? "" : html`<td class="mb-alias" data-label="${t("mb.colAlias")}">${msg.alias_address ? html`<code>${msg.alias_address}</code>` : "—"}</td>
<td class="mb-folder" data-label="${t("mb.colFolder")}"><span class="pill">${t(`mb.folder.${msg.folder}`)}</span></td>`}
<td class="mb-when" data-label="${t("dash.colWhen")}">${fmtTime(msg.created_at, t.locale)}</td>
</tr>`;
})}
</tbody></table></div>`;
}

/** What was held back from one alias, the latest first, to be sent on after all. Nothing when there is none. */
export function skippedSection(t: Translate, alias: string, { messages, total }: { messages: MailboxMessage[]; total: number }): Html | "" {
	if (!messages.length) return "";
	return html`<section id="skipped">
<h2>${t("mb.folder.Skipped")}</h2>
<p class="help">${t("mb.skippedHelp")}</p>
${messageTable(t, messages, { back: `/aliases/${encodeURIComponent(alias)}`, oneAlias: true })}
<p><a href="/mailbox?folder=Skipped&amp;q=${encodeURIComponent(`alias:${alias}`)}">${t("mb.title")} (${total}) <span class="arrow" aria-hidden="true">→</span></a></p>
</section>`;
}

export function mailboxListPage(
	t: Translate,
	input: {
		folder: MailboxFolder | "all";
		source: "local" | "mailflare";
		messages: MailboxMessage[];
		mailflareMessages?: MailflareEmailSummary[];
		mailflareError?: string;
		mailflareEnabled: boolean;
		stats: MailboxFolderStats;
		storageBackend: string;
		query: string;
		page: number;
		perPage?: number;
		lastPage: number;
		total: number;
		notice?: Notice;
	},
): Html {
	const { folder, source, messages, mailflareMessages, mailflareError, mailflareEnabled, stats, storageBackend, query, page: cur, lastPage, total, notice } = input;
	const perPage = input.perPage ?? DEFAULT_MAILBOX_PAGE_SIZE;
	const listHref = (f: MailboxFolder | "all", changes: { page?: number; query?: string } = {}) => {
		const q = changes.query ?? query;
		return `/mailbox?folder=${encodeURIComponent(f)}${q ? `&q=${encodeURIComponent(q)}` : ""}${perPage !== DEFAULT_MAILBOX_PAGE_SIZE ? `&per=${perPage}` : ""}${changes.page && changes.page > 1 ? `&page=${changes.page}` : ""}`;
	};
	const folderHref = (f: MailboxFolder | "all") => listHref(f);
	const totalNonTrash = stats.INBOX.total + stats.Skipped.total + stats.Failed.total + stats.Sent.total;
	const unreadNonTrash = stats.INBOX.unread + stats.Skipped.unread + stats.Failed.unread + stats.Sent.unread;

	return page(
		t("mb.title"),
		html`<main>
${noticeBox(notice)}
<section>
<div class="row">
<h2 class="m0">${t("mb.title")}</h2>
<span class="pill">${storageBackend.toUpperCase()}</span>
<span class="spacer"></span>
<a href="/mailbox/compose"><button type="button" class="primary">${t("mb.compose")}</button></a>
</div>
<p class="help">${t("mb.help")}</p>

<nav class="jump mt12" aria-label="${t("mb.folders")}">
<a href="${folderHref("all")}" ${source === "local" && folder === "all" ? html`aria-current="page"` : ""}>${t("mb.folder.all")} (${totalNonTrash}${unreadNonTrash ? ` · ${unreadNonTrash}` : ""})</a>
${MAILBOX_FOLDERS.map(
	(f) =>
		html`<a href="${folderHref(f)}" ${source === "local" && folder === f ? html`aria-current="page"` : ""}>${t(`mb.folder.${f}`)} (${stats[f].total}${stats[f].unread ? ` · ${stats[f].unread}` : ""})</a>`,
)}
${mailflareEnabled ? html`<a href="/mailbox?source=mailflare" ${source === "mailflare" ? html`aria-current="page"` : ""}>Mailflare</a>` : ""}
</nav>

${source === "mailflare"
	? html`${mailflareError ? html`<p class="notice bad">${mailflareError}</p>` : ""}
${!mailflareMessages?.length
	? html`<p class="muted mt12">${t("mb.empty")}</p>`
	: html`<div class="table-wrap"><table class="rt mailbox mailflare mt12"><thead><tr><th class="mb-from">${t("mb.colFrom")}</th><th class="mb-subject">${t("mb.colSubject")}</th><th class="mb-to">${t("mb.colTo")}</th><th class="mb-when">${t("dash.colWhen")}</th></tr></thead><tbody>
${mailflareMessages.map(
	(m) => html`<tr>
<td class="mb-from" data-label="${t("mb.colFrom")}">${m.from || "—"}</td>
<td class="mb-subject" data-label="${t("mb.colSubject")}"><div class="mb-subj"><div class="mb-subj-head"><b class="mb-subj-link">${m.subject}</b></div>${m.preview ? html`<div class="muted mb-snippet">${m.preview.slice(0, 160)}</div>` : ""}</div></td>
<td class="mb-to" data-label="${t("mb.colTo")}"><code>${m.to}</code></td>
<td class="mb-when" data-label="${t("dash.colWhen")}">${m.receivedAt.slice(0, 16).replace("T", " ")}</td>
</tr>`,
)}
</tbody></table></div>`}`
	: html`<form class="toolbar" method="get" action="/mailbox" role="search">
<input type="hidden" name="folder" value="${folder}" />
<input type="search" name="q" value="${query}" placeholder="${t("mb.searchPlaceholder")}" aria-label="${t("dash.search")}" />
<select name="per" aria-label="${t("dash.perPageLabel")}" data-autosubmit>
${ALIAS_PAGE_SIZES.map((size) => html`<option value="${size}" ${perPage === size ? "selected" : ""}>${t("dash.perPage", { count: String(size) })}</option>`)}
</select>
<button>${t("dash.searchButton")}</button>
${folder === "Trash" || folder === "Skipped"
	? html`<button type="submit" form="empty-folder-form" class="danger">${t("mb.emptyFolder")}</button>`
	: ""}
</form>
${folder === "Trash" || folder === "Skipped"
	? html`<form id="empty-folder-form" method="post" action="/mailbox/empty" data-confirm="${t("mb.confirmEmpty")}"><input type="hidden" name="folder" value="${folder}" /></form>`
	: ""}
<p class="muted">${t("activity.results", { count: String(total) })}${query ? html` · <a href="${listHref(folder, { query: "" })}">${t("dash.clear")}</a>` : ""}</p>

${messages.length === 0
	? html`<p class="muted mt12">${t("mb.empty")}</p>`
	: html`${messageTable(t, messages, { back: folder === "Skipped" || folder === "Failed" ? listHref(folder, { page: cur }) : undefined })}
${lastPage > 1
	? html`<nav class="pager" aria-label="${t("dash.pages")}">
${cur > 1 ? html`<a class="pg" href="${listHref(folder, { page: cur - 1 })}">← ${t("dash.prev")}</a>` : html`<span class="pg" aria-disabled="true">← ${t("dash.prev")}</span>`}
<span class="at">${cur} / ${lastPage}</span>
${cur < lastPage ? html`<a class="pg" href="${listHref(folder, { page: cur + 1 })}">${t("dash.next")} →</a>` : html`<span class="pg" aria-disabled="true">${t("dash.next")} →</span>`}
</nav>`
	: ""}`}`}
</section>
</main>`,
		{ t, nav: true, current: "/mailbox", path: `/mailbox?folder=${encodeURIComponent(folder)}` },
	);
}

export function mailboxDetailPage(
	t: Translate,
	input: {
		message: MailboxMessage;
		parsed: Email | null;
		hasRaw: boolean;
		notice?: Notice;
	},
): Html {
	const { message, parsed, hasRaw, notice } = input;
	const seen = message.flags.includes("\\Seen");
	const base = `/mailbox/${encodeURIComponent(message.id)}`;
	const attachments = parsed?.attachments ?? [];
	const replyHref =
		message.alias_address && message.from_address
			? `/mailbox/compose?from=${encodeURIComponent(message.alias_address)}&to=${encodeURIComponent(message.from_address)}&subject=${encodeURIComponent(message.subject.toLowerCase().startsWith("re:") ? message.subject : `Re: ${message.subject}`)}`
			: "/mailbox/compose";

	return page(
		message.subject,
		html`<main>
<p class="m0"><a href="/mailbox?folder=${encodeURIComponent(message.folder)}"><span class="arrow" aria-hidden="true">←</span> ${t("mb.title")}</a></p>
${noticeBox(notice)}
<section>
<h2 class="mb-detail-subject">${message.subject}</h2>
<p class="help mb-detail-meta">
<b>${t("mb.colFrom")}:</b> <code>${message.from_name ? `${message.from_name} <${message.from_address}>` : message.from_address || "—"}</code> ·
<b>${t("mb.colTo")}:</b> <code>${message.to_address || "—"}</code> ·
<b>${t("dash.colWhen")}:</b> ${fmtTime(message.created_at, t.locale)} ·
<b>${fmtBytes(message.size_bytes)}</b> (${message.storage_kind})
</p>
${message.reason_detail ? html`<p class="notice ${message.folder === "Failed" ? "bad" : ""}">${t(`mb.folder.${message.folder}`)}: ${message.reason_detail}</p>` : ""}
${message.flags.includes(RESENT_FLAG) ? html`<p><span class="pill ok">${t("mb.resent")}</span></p>` : ""}

<div class="row mt12">
${hasRaw && canResend(message) ? html`<form class="inline" method="post" action="${base}/resend"><button class="primary">${t("mb.resend")}</button></form>` : ""}
<a href="${replyHref}"><button type="button">${t("mb.reply")}</button></a>
<form class="inline" method="post" action="${base}/read"><input type="hidden" name="seen" value="${seen ? "0" : "1"}" /><button>${seen ? t("mb.markUnread") : t("mb.markRead")}</button></form>
${hasRaw ? html`<a href="${base}/raw"><button type="button">${t("mb.downloadEml")}</button></a>` : ""}
${message.folder !== "Trash"
	? html`<form class="inline" method="post" action="${base}/move"><input type="hidden" name="folder" value="Trash" /><button class="danger">${t("mb.moveTrash")}</button></form>`
	: html`<form class="inline" method="post" action="${base}/move"><input type="hidden" name="folder" value="INBOX" /><button>${t("mb.moveInbox")}</button></form>
<form class="inline" method="post" action="${base}/delete" data-confirm="${t("mb.confirmDelete")}"><button class="danger">${t("bulk.forget")}</button></form>`}
</div>
</section>

${attachments.length > 0
	? html`<section>
<h3>${t("mb.attachments")} (${attachments.length})</h3>
<ul class="results">
${attachments.map(
	(att, idx) =>
		html`<li><a href="${base}/attachment/${idx}">${att.filename || `attachment-${idx + 1}`}</a> <span class="muted">(${att.mimeType || "application/octet-stream"})</span></li>`,
)}
</ul>
</section>`
	: ""}

<section>
${parsed?.html
	? html`<iframe class="mb-frame" title="${message.subject}" src="${base}/html" sandbox="" referrerpolicy="no-referrer"></iframe>`
	: ""}
${parsed?.text
	? html`<details ${parsed?.html ? "" : "open"}><summary>${t("mb.plainText")}</summary><pre class="mono mb-pre">${parsed.text}</pre></details>`
	: !parsed?.html
		? html`<p class="muted mb-detail-snippet">${message.snippet || t("mb.headersOnly")}</p>${message.raw_headers ? html`<pre class="mono mb-pre">${message.raw_headers}</pre>` : ""}`
		: ""}
</section>
</main>`,
		{ t, nav: true, current: "/mailbox", path: base },
	);
}

export function mailboxComposePage(
	t: Translate,
	input: {
		aliases: string[];
		from: string;
		to: string;
		subject: string;
		text: string;
		notice?: Notice;
	},
): Html {
	const { aliases, from, to, subject, text, notice } = input;
	return page(
		t("mb.compose"),
		html`<main>
<p class="m0"><a href="/mailbox"><span class="arrow" aria-hidden="true">←</span> ${t("mb.title")}</a></p>
${noticeBox(notice)}
<section>
<h2>${t("mb.compose")}</h2>
<form class="compose" method="post" action="/mailbox/compose">
<div><label for="composeFrom">${t("mb.colFrom")}</label>
<input id="composeFrom" name="from" type="email" value="${from}" required list="composeFromList" autocomplete="off" spellcheck="false" data-recipient-search="/mailbox/senders" />
<datalist id="composeFromList">${aliases.map((addr) => html`<option value="${addr}"></option>`)}</datalist></div>
<div><label for="composeTo">${t("mb.colTo")}</label>
<input id="composeTo" name="to" type="email" value="${to}" required placeholder="recipient@example.com" list="composeToList" autocomplete="off" data-recipient-search="/mailbox/recipients" data-focus-search data-from-select="composeFrom" />
<datalist id="composeToList"></datalist></div>
<div class="wide"><label for="composeSubject">${t("mb.colSubject")}</label>
<input id="composeSubject" name="subject" type="text" value="${subject}" maxlength="500" required /></div>
<div class="wide"><label for="composeBody">${t("mb.body")}</label>
<textarea id="composeBody" name="text" rows="10" required>${text}</textarea></div>
<p class="mt12 wide"><button class="primary">${t("mb.send")}</button></p>
</form>
</section>
</main>`,
		{ t, nav: true, current: "/mailbox", path: "/mailbox/compose" },
	);
}
