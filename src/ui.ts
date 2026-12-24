import { LABEL_COLOURS, MAX_LABEL_NAME, nearestColour, type LabelRow, type LabelWithCount } from "./labels";
import { actionText, conditionText } from "./rule-text";
import { ACTION_TYPES, CONDITION_TYPES, hasUnusableRegex, MATCHES, MAX_CONDITIONS, MAX_RULE_NAME, MAX_VALUE_LENGTH, MAX_VALUES, type Action, type Condition, type Rule } from "./rules";
import { ACTIVITY_KINDS, ACTIVITY_STATUSES, type ActivityFilter, type ActivityItem } from "./activity";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { AliasStats } from "./compat/aliases";
import { CONTACT_ACTIONS, type ContactAction, type ContactFilter, type ListedContact } from "./contacts";
import type { AliasRow, BlocklistRow, ContactRow } from "./db";
import { FORWARD_MODES } from "./db";
import { contactReverseAddress, reverseDomainFor } from "./domains";
import { MAX_NOTE_LENGTH, SENDER_FORMATS } from "./format";
import { LOCALE_LIST, LOCALE_NAMES, textDirection, THEMES, type MessageKey, type Theme, type Translate } from "./i18n";
import type { ApiKeyRow } from "./apikeys";
import type { DomainSetup } from "./cloudflare";
import type { ImportResult } from "./importer";
import { MAILBOX_FOLDERS } from "./mailbox";
import type { MailPasswordRow } from "./mail-passwords";
import type { PasskeyRow } from "./passkeys";
import type { RecoveryState } from "./recovery";
import type { SessionRow } from "./sessions";
import {
	MAX_AI_INSTRUCTIONS,
	ALIAS_SEPARATORS,
	BANNER_LOCATIONS,
	FORWARD_METHODS,
	POP3_DELETE_ACTIONS,
	QUOTA_POLICIES,
	RANDOM_ALIAS_FORMATS,
	SMTP_FROM_POLICIES,
	SPAM_WARNING_BEHAVIOURS,
	UNSUBSCRIBE_BEHAVIORS,
	UNSUBSCRIBE_FALLBACKS,
	MAX_NEW_ALIASES_SETTING,
	MAX_WEBHOOKS_PER_MINUTE_SETTING,
	type Settings,
} from "./settings";
import { isoDate, type Period } from "./stats";
import { STORAGE_BACKENDS, type S3Options } from "./storage";
import { ASSISTANT_SCRIPT } from "./ai/client-script";
import { MAX_CHAT_SEARCH_LENGTH, MAX_MESSAGE_LENGTH } from "./ai/agent";
import type { Memory } from "./ai/memory";
import { AI_EFFORTS, AI_MAX_TOKENS_RANGE, AI_PROVIDERS, AI_TIMEOUT_RANGE, DEFAULT_AI_TIMEOUT, DEFAULT_CLOUDFLARE_MODEL, DEFAULT_GATEWAY, type AiOptions } from "./ai/provider";
import { APP_SCRIPT, OPENPGP_BROWSER, PASSKEY_SCRIPT } from "./client";
import { OUTBOUND_PROVIDERS, type OutboundOptions, type OutboundProvider } from "./outbound";
import { WORKERS_PLANS, type WorkersPlan } from "./config";
import { formatFingerprint, type PgpKeyRow } from "./pgp";
import { MAX_RECIPIENTS_PER_ALIAS } from "./recipients";
import type { WkdKeyRow } from "./wkd";

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;
export type Notice = string | { text: string; bad?: boolean };

/*
 * Visual style follows Mailflare's (Gmail-like): a #f6f8fc canvas, white cards with large radii,
 * #0b57d0 as the accent, pill-shaped buttons and navigation, and Mailflare's dark palette.
 */
/** The layout of a page with little room: menu on top, tables as cards. */
const NARROW_PAGE = `	.topbar { padding:8px 14px; min-height:56px; }
	.brand { font-size:18px; }
	.shell { display:block; padding:0 10px 16px; }
	.sidebar { position:static; flex-direction:row; overflow-x:auto; overscroll-behavior-x:contain; gap:6px; padding:0 4px 10px; scrollbar-width:none; }
	.sidebar::-webkit-scrollbar { display:none; }
	.sidebar a { flex:none; height:38px; padding:0 14px; gap:8px; background:var(--card); font-size:14px; }
	.sidebar .lang, .sidebar .powered { display:none; }
	.mobile-only { display:flex !important; }
	section { padding:18px; border-radius:20px; }
	main.single, main.center { margin-top:3vh; }
	input[type=text], input[type=email], input[type=password], input[type=url], input[type=search], input[type=number], input[type=date], textarea, select { max-width:none; font-size:16px; }
	table.rt thead { display:none; }
	table.rt, table.rt tbody, table.rt tr, table.rt td { display:block; width:100%; }
	table.rt tr { border:1px solid var(--line); border-radius:16px; margin:10px 0; padding:4px 14px; }
	table.rt tbody tr:hover { background:none; }
	table.rt td, table.rt td:first-child, table.rt td:last-child { display:flex; gap:12px; align-items:center; justify-content:space-between; border:none; padding:8px 0; text-align:end; }
	table.rt td + td { border-top:1px solid var(--line); }
	table.rt td::before { content:attr(data-label); color:var(--muted); font-size:12px; text-align:start; flex:0 0 32%; }
	table.rt td:empty { display:none; }
	table.rt td > form.row, table.rt td > form.label-edit, table.rt td > .stack { flex:1; justify-content:flex-end; }
	td input[type=text], td input[type=email], td select { max-width:none; font-size:16px; }
	table.rt.compact tr { display:grid; gap:6px 10px; margin:6px 0; padding:10px 12px; border-radius:14px; }
	table.rt.compact td, table.rt.compact td:first-child, table.rt.compact td:last-child { display:block; padding:0; border:none; text-align:start; min-width:0; }
	table.rt.compact td::before { content:none; }
	table.rt.aliases tr { grid-template-columns:auto minmax(0,1fr) auto; align-items:center; }
	table.rt.aliases td.pick { grid-row:1; grid-column:1; width:auto; }
	table.rt.aliases td.c-alias { grid-row:1; grid-column:2; }
	table.rt.aliases .alias-cell { display:flex; flex-wrap:nowrap; min-width:0; }
	table.rt.aliases .alias-cell code { overflow-wrap:anywhere; white-space:normal; }
	table.rt.aliases td.c-used { grid-row:1; grid-column:3; color:var(--muted); font-size:12px; white-space:nowrap; }
	table.rt.aliases td.c-note { grid-row:2; grid-column:1 / -1; }
	table.rt.aliases td.c-mode { grid-row:3; grid-column:1 / -1; }
	table.rt.aliases td.c-mode select { flex:1; width:100%; }
	table.rt.aliases td.c-note input, table.rt.aliases td.c-mode select { min-height:40px; padding-top:6px; padding-bottom:6px; }
	table.rt.aliases td.c-dest, table.rt.aliases td.c-count, table.rt.aliases td.c-created { display:none; }
	table.rt.activity tr { grid-template-columns:5.25rem minmax(0,1fr) auto; align-items:center; gap:4px 8px; padding:8px 12px; }
	table.rt.activity td.a-what { grid-row:1; grid-column:1; font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	table.rt.activity td.a-alias { grid-row:1; grid-column:2; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	table.rt.activity td.a-alias code { display:inline; max-width:none; }
	table.rt.activity td.a-when { grid-row:1; grid-column:3; color:var(--muted); font-size:12px; white-space:nowrap; }
	table.rt.activity td.a-status { grid-row:2; grid-column:1; }
	table.rt.activity td.a-detail { grid-row:2; grid-column:2 / -1; font-size:13px; white-space:normal; overflow-wrap:anywhere; }
	table.rt.activity td.a-detail:empty { display:block; }
	table.rt.contacts tr { grid-template-columns:auto auto auto minmax(0,1fr); align-items:start; }
	table.rt.contacts td.pick { width:auto; }
	table.rt.contacts td.k-who, table.rt.contacts td.k-alias { grid-column:2 / -1; }
	table.rt.contacts td.k-count { grid-row:3; grid-column:3; font-size:12px; }
	table.rt.contacts td.k-alias + td.k-count { grid-column:2; }
	table.rt.contacts td.k-count::before { content:attr(data-label); padding-inline-end:5px; }
	table.rt.contacts td.k-last { grid-row:3; grid-column:4; color:var(--muted); font-size:12px; text-align:end; }
	table.rt.busiest tr { grid-template-columns:repeat(3, minmax(0,1fr)); }
	table.rt.busiest td:first-child { grid-column:1 / -1; }
	table.rt.busiest td + td::before { content:attr(data-label); display:block; }
	table.rt.mailbox { table-layout:auto; }
	table.rt.mailbox td { align-items:flex-start; }
	table.rt.mailbox td > * { min-width:0; }
	table.rt.mailbox td.mb-subject > .mb-subj { flex:1 1 0; min-width:0; text-align:start; }
	table.rt.mailbox tr { position:relative; }
	table.rt.mailbox td.pick { position:absolute; width:auto; }
	table.rt.mailbox td.pick::before { content:none; }
	table.rt.mailbox td.pick + td { border-top:none; }
	table.rt.mailbox td.pick:not(:empty) + td::before { padding-inline-start:30px; }`;

export const STYLE = raw(`
:root { color-scheme: light dark;
	--bg:#f6f8fc; --card:#fff; --text:#202124; --muted:#5f6368; --line:#dadce0; --soft:#eef3fb; --hover:#e9eef6;
	--primary:#0b57d0; --primary-text:#fff; --primary-hover:#0a4fbe; --nav-active:#d3e3fd; --nav-active-text:#041e49;
	--danger:#b3261e; --danger-soft:#fce8e6; --ok:#146c2e; --ok-soft:#e6f4ea; --warn-soft:#fef7e0; --focus:rgba(11,87,208,.25);
	--forwarded:#257de0; --skipped:#00b894; --failed:#f47230;
	--radius:24px; --font: Geist, "Google Sans", Roboto, system-ui, -apple-system, "Segoe UI", "Noto Sans", "Noto Sans TC", "Noto Sans SC", "Noto Sans JP", "Noto Sans KR", "Noto Sans Arabic", "Noto Sans Devanagari", sans-serif; }
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark;
	--bg:#202124; --card:#292a2d; --text:#e8eaed; --muted:#9aa0a6; --line:#3c4043; --soft:#303134; --hover:#35363a;
	--primary:#8ab4f8; --primary-text:#202124; --primary-hover:#aecbfa; --nav-active:#004a77; --nav-active-text:#c2e7ff;
	--danger:#f2b8b5; --danger-soft:#3c1f1e; --ok:#81c995; --ok-soft:#1e3324; --warn-soft:#3a3220; --focus:rgba(138,180,248,.3);
	--forwarded:#338ced; --skipped:#00a888; --failed:#e76624; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
	--bg:#202124; --card:#292a2d; --text:#e8eaed; --muted:#9aa0a6; --line:#3c4043; --soft:#303134; --hover:#35363a;
	--primary:#8ab4f8; --primary-text:#202124; --primary-hover:#aecbfa; --nav-active:#004a77; --nav-active-text:#c2e7ff;
	--danger:#f2b8b5; --danger-soft:#3c1f1e; --ok:#81c995; --ok-soft:#1e3324; --warn-soft:#3a3220; --focus:rgba(138,180,248,.3);
	--forwarded:#338ced; --skipped:#00a888; --failed:#e76624; } }
* { box-sizing:border-box; }
[hidden] { display:none !important; }
html { -webkit-text-size-adjust:100%; }
body { margin:0; font:15px/1.5 var(--font); background:var(--bg); color:var(--text); min-height:100vh; }
a { color:var(--primary); text-decoration:none; } a:hover { text-decoration:underline; }
svg.i { width:20px; height:20px; flex:none; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }

/* App shell: top bar, sidebar, content */
.topbar { display:flex; align-items:center; gap:12px; padding:12px 20px; min-height:64px; }
.brand { display:flex; align-items:center; gap:10px; font-size:20px; font-weight:600; color:var(--text); letter-spacing:-.01em; }
.brand:hover { text-decoration:none; } .brand svg { width:32px; height:32px; flex:none; }
.topbar .spacer { flex:1; }
.shell { display:grid; grid-template-columns:248px minmax(0,1fr); gap:8px; padding-block:0 16px; padding-inline:8px 16px; align-items:start; }
.sidebar { position:sticky; top:8px; display:flex; flex-direction:column; gap:2px; padding:4px 0; }
.sidebar a { display:flex; align-items:center; gap:14px; height:44px; padding:0 18px; border-radius:999px; color:var(--text); font-weight:500; transition:background-color .15s, color .15s; }
.sidebar a:hover { background:var(--hover); text-decoration:none; }
.sidebar a[aria-current] { background:var(--nav-active); color:var(--nav-active-text); font-weight:600; }
.content { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; min-width:0; }
.content > main, form.sections { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; min-width:0; }
main.single, main.center { max-width:520px; margin:6vh auto 0; padding:0 16px; display:grid; gap:12px; }

section { background:var(--card); border-radius:var(--radius); padding:22px 26px; min-width:0; }
h1 { font-size:22px; font-weight:500; margin:0 0 8px; }
h2 { font-size:17px; font-weight:600; margin:0 0 12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
h2 code { font-size:.9em; }
p { margin:8px 0; }
p.help, .muted { color:var(--muted); font-size:13px; margin:4px 0 0; }
span.help { display:block; color:var(--muted); font-size:13px; margin:4px 0 0; font-weight:400; }
code { font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; background:var(--soft); padding:1px 6px; border-radius:6px; word-break:break-all; direction:ltr; unicode-bidi:isolate; }

/* Tables */
.table-wrap { overflow-x:auto; max-width:100%; }
table { width:100%; border-collapse:collapse; font-size:14px; }
th, td { text-align:start; padding:12px 10px; border-bottom:1px solid var(--line); vertical-align:middle; }
tbody tr:last-child td { border-bottom:none; }
tbody tr:hover { background:var(--soft); }
th { color:var(--muted); font-weight:500; font-size:13px; }

/* Forms */
label { display:block; font-weight:500; margin:18px 0 6px; }
input[type=text], input[type=email], input[type=password], input[type=url], input[type=search], input[type=number], input[type=date], textarea, select {
	width:100%; max-width:480px; min-height:44px; padding:10px 14px; border:1px solid var(--line); border-radius:12px;
	background:var(--card); color:inherit; font:inherit; transition:border-color .15s, box-shadow .15s, opacity .15s; }
textarea { resize:vertical; line-height:1.45; }
input[type=email], input[type=url] { direction:ltr; unicode-bidi:isolate; text-align:start; }
input[type=file] { width:100%; max-width:480px; padding:8px 12px; border:1px solid var(--line); border-radius:12px; background:var(--card); color:inherit; font:inherit; cursor:pointer; }
input[type=file]::file-selector-button { margin-inline-end:12px; min-height:32px; padding:0 14px; border-radius:999px; border:1px solid var(--line); background:var(--soft); color:var(--primary); font:inherit; font-weight:500; cursor:pointer; }
input:focus, textarea:focus, select:focus, button:focus-visible, a:focus-visible, summary:focus-visible { outline:none; border-color:var(--primary); box-shadow:0 0 0 3px var(--focus); }
td input[type=text], td input[type=email], td select { max-width:240px; min-height:36px; padding:6px 12px; border-radius:10px; }
.check { display:flex; gap:12px; align-items:flex-start; margin-top:18px; font-weight:500; }
.check input { margin-top:3px; width:18px; height:18px; flex:none; accent-color:var(--primary); }
fieldset { border:0; padding:0; margin:18px 0 0; min-width:0; }
legend { font-weight:600; padding:0; }
button { display:inline-flex; align-items:center; justify-content:center; gap:8px; min-height:40px; padding:0 20px; border-radius:999px;
	border:1px solid var(--line); background:var(--card); color:var(--primary); font:inherit; font-weight:500; cursor:pointer; white-space:nowrap;
	transition:background-color .15s, border-color .15s, color .15s, box-shadow .15s, opacity .15s; }
button:hover:not(:disabled) { background:var(--soft); }
button.primary { background:var(--primary); border-color:var(--primary); color:var(--primary-text); }
button.primary:hover:not(:disabled) { background:var(--primary-hover); border-color:var(--primary-hover); }
button.danger { color:var(--danger); } button.danger:hover:not(:disabled) { background:var(--danger-soft); }
button.ghost { border-color:transparent; color:var(--muted); } button.ghost:hover:not(:disabled) { background:var(--hover); color:var(--text); }
button:disabled { opacity:.55; cursor:not-allowed; }
button[aria-busy="true"] { cursor:wait; }
@media (prefers-reduced-motion: no-preference) {
	button:active:not(:disabled), .pager a.pg:active { transform:scale(.98); }
}
td button { min-height:34px; padding:0 14px; font-size:14px; }
form.inline { display:inline; margin:0; }
.row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.row input, .row select, .row textarea { flex:1 1 180px; }
form.row textarea { flex:1 1 240px; width:auto; }

/* Chips and messages */
.pill { display:inline-flex; align-items:center; padding:2px 10px; border-radius:999px; font-size:12px; font-weight:500; white-space:nowrap; background:var(--soft); color:var(--muted); }
/* Label chips: a soft tint of the label's colour, its text a deeper (or, when dark, lighter) shade of it. */
:root { --lab-ink:#111827; --lab-ink-amount:45%; --lab-tint:14%; --lab-edge:30%; }
:root[data-theme="dark"] { --lab-ink:#ffffff; --lab-ink-amount:55%; --lab-tint:24%; --lab-edge:40%; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --lab-ink:#ffffff; --lab-ink-amount:55%; --lab-tint:24%; --lab-edge:40%; } }
.label-chip { --lc:#64748b; display:inline-flex; align-items:center; gap:6px; padding:1px 10px 1px 8px; border-radius:999px; font-size:12px; font-weight:600; line-height:20px; letter-spacing:.01em; text-decoration:none; white-space:nowrap;
	color:color-mix(in oklab, var(--lc), var(--lab-ink) var(--lab-ink-amount));
	background:color-mix(in oklab, var(--lc) var(--lab-tint), var(--card));
	border:1px solid color-mix(in oklab, var(--lc) var(--lab-edge), transparent); }
.label-chip::before { content:""; width:7px; height:7px; border-radius:50%; background:var(--lc); flex:none; }
a.label-chip:hover { background:color-mix(in oklab, var(--lc) calc(var(--lab-tint) + 8%), var(--card)); }
${LABEL_COLOURS.map((colour) => `[data-colour="${colour}"] { --lc:${colour}; }`).join("\n")}
.swatches { display:flex; flex-wrap:wrap; gap:2px; border:none; margin:0; padding:0; }
/* The colour button sits in its row like the inputs beside it; the palette opens over the page below it. */
.colour-pick { position:relative; display:inline-flex; margin:0; }
.colour-pick > summary { display:inline-flex; align-items:center; gap:6px; min-height:40px; padding:0 10px; border:1px solid var(--line); border-radius:999px; background:var(--card); color:var(--text); font-weight:400; cursor:pointer; list-style:none; }
.colour-pick > summary::-webkit-details-marker { display:none; }
.colour-pick > summary::after { content:"▾"; color:var(--muted); font-size:12px; }
.colour-pick > summary:hover { background:var(--hover); }
.colour-pick .dot { width:20px; height:20px; border-radius:50%; background:var(--lc, #64748b); box-shadow:inset 0 0 0 1px rgb(0 0 0 / .08); }
.colour-pick > .swatches { position:absolute; z-index:20; inset-inline-start:0; top:calc(100% + 6px); display:grid; grid-template-columns:repeat(6, auto); gap:2px; width:max-content; padding:6px; border:1px solid var(--line); border-radius:12px; background:var(--card); box-shadow:0 12px 32px rgb(0 0 0 / .18); }
.colour-pick[open] > summary::after { content:"▴"; }
/* With script, the palette is placed against the window (see client.ts), so no scroll box cuts it off. */
.colour-pick > .swatches.floating { position:fixed; inset:auto; }
.swatch { position:relative; display:inline-flex; margin:0; padding:3px; cursor:pointer; }
.swatch input { position:absolute; opacity:0; width:1px; height:1px; }
.swatch span { width:24px; height:24px; border-radius:50%; background:var(--lc, #64748b); box-shadow:inset 0 0 0 1px rgb(0 0 0 / .08); transition:transform .1s; }
.swatch:hover span { transform:scale(1.12); }
.swatch input:checked + span { box-shadow:0 0 0 2px var(--card), 0 0 0 4px var(--lc, #64748b); }
.swatch input:focus-visible + span { outline:2px solid var(--primary); outline-offset:4px; }
.label-new { display:flex; flex-wrap:wrap; gap:10px 12px; align-items:center; }
.label-new input[type=text] { flex:1 1 14rem; }
.label-edit { display:flex; flex-wrap:wrap; gap:8px 12px; align-items:center; }
.label-edit input[type=text] { flex:0 1 13rem; min-width:9rem; }
.labels-row { display:inline-flex; flex-wrap:wrap; gap:4px; margin-inline-start:6px; vertical-align:middle; }
.label-picks { display:flex; flex-wrap:wrap; gap:8px 18px; margin:8px 0; }
/* The batch bar's label picker: a drop-down list of every label that scrolls, however many there are. */
.label-menu { position:relative; margin:0; }
.label-menu > summary { display:flex; align-items:center; gap:8px; min-height:44px; padding:0 14px; border:1px solid var(--line); border-radius:12px; background:var(--card); color:var(--text); font-weight:400; cursor:pointer; list-style:none; white-space:nowrap; }
.label-menu > summary::-webkit-details-marker { display:none; }
.label-menu > summary::after { content:"▾"; color:var(--muted); }
.label-menu-list { position:absolute; z-index:20; inset-inline-start:0; top:calc(100% + 6px); display:grid; gap:2px; width:max-content; min-width:240px; max-width:min(360px, 90vw); max-height:300px; overflow:auto; padding:8px; border:1px solid var(--line); border-radius:12px; background:var(--card); box-shadow:0 12px 32px rgb(0 0 0 / .18); }
.label-menu-list input[type=search] { position:sticky; top:-8px; margin:-8px -8px 6px; width:calc(100% + 16px); max-width:none; border-radius:12px 12px 0 0; }
.label-menu-list label { display:flex; align-items:center; gap:10px; min-height:40px; margin:0; padding:0 8px; border-radius:8px; font-weight:400; cursor:pointer; }
.label-menu-list label[hidden] { display:none; }
.label-menu-list label:hover { background:var(--hover); }
.label-menu-list label.all { font-weight:500; border-bottom:1px solid var(--line); border-radius:8px 8px 0 0; margin-bottom:2px; }
@media (max-width: 720px) { .colour-pick > .swatches { inset-inline-start:auto; inset-inline-end:0; } .label-menu { flex:1 1 100%; } .label-menu-list { position:static; width:auto; max-width:none; margin-top:6px; box-shadow:none; } }
.label-picks label { display:inline-flex; align-items:center; gap:6px; font-weight:400; }
.rule-rows { display:grid; gap:10px; margin:10px 0; counter-reset:rule-row; }
/* Each condition or action is one card: what to look at and how, side by side, then the values. */
.rule-row { display:grid; grid-template-columns:auto minmax(0,1fr) minmax(0,1fr) minmax(0,1.6fr); gap:8px; align-items:start; padding:10px 12px; border:1px solid var(--line); border-radius:16px; background:var(--bg); transition:opacity .15s; }
.rule-row.act { grid-template-columns:auto minmax(0,1fr) minmax(0,1.6fr); }
.rule-row::before { counter-increment:rule-row; content:counter(rule-row); display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; margin-top:9px; border-radius:50%; background:var(--soft); color:var(--muted); font-size:12px; font-weight:600; }
.rule-row select, .rule-row input, .rule-row textarea { max-width:none; width:100%; }
.rule-row textarea { min-height:44px; resize:vertical; }
.rule-row:has(textarea:placeholder-shown), .rule-row.act:has(select[data-act-type] option[value=""]:checked) { opacity:.6; }
.rule-row:focus-within { opacity:1; border-color:var(--primary); }
@media (max-width: 720px) {
	.rule-row { grid-template-columns:auto minmax(0,1fr) minmax(0,1fr); }
	.rule-row > textarea { grid-column:2 / -1; }
	.rule-row.act { grid-template-columns:auto minmax(0,1fr); }
	.rule-row.act > input { grid-column:2; }
}
.pill.ok { background:var(--ok-soft); color:var(--ok); } .device { display:inline-flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:4px 8px; white-space:nowrap; } .pill.bad { background:var(--danger-soft); color:var(--danger); }
.alias-cell { display:inline-flex; align-items:center; gap:2px; flex-wrap:wrap; }
button.copy { min-height:28px; min-width:28px; padding:0 6px; }
button.copy .check-i { display:none; }
button.copy[data-copied] { color:var(--ok); }
button.copy[data-copied] .copy-i { display:none; }
button.copy[data-copied] .check-i { display:block; }
.perms { list-style:none; padding:0; margin:10px 0 0; display:grid; gap:6px; }
.perms li { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:14px; }
.pill.scope { background:var(--nav-active); color:var(--nav-active-text); }
.pill.scope.account { background:var(--warn-soft); color:var(--text); }
.perm-name { font-weight:600; color:var(--text); }
.perm-level { font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; padding:1px 8px; border-radius:6px; background:var(--ok-soft); color:var(--ok); }
.notice { padding:12px 18px; border-radius:16px; margin:0; background:var(--nav-active); color:var(--nav-active-text); overflow-wrap:anywhere; }
.notice.bad { background:#fce8e6; color:#b3261e; }
:root[data-theme="dark"] .notice.bad { background:#601410; color:#f2b8b5; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .notice.bad { background:#601410; color:#f2b8b5; } }
.error { color:var(--danger); margin:10px 0 0; }
ol.steps { padding-inline-start:20px; margin:8px 0 0; } ol.steps li { margin:6px 0; }
ul.results { list-style:none; padding:0; margin:12px 0; display:grid; gap:8px; } ul.results li { min-width:0; overflow-wrap:anywhere; } ul.results .muted { word-break:break-word; }
details { margin-top:16px; } summary { cursor:pointer; color:var(--primary); font-weight:500; }
.mb-frame { width:100%; min-height:420px; border:1px solid var(--line); border-radius:12px; background:#fff; }
.compose { display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); column-gap:16px; }
.compose > div, .compose > .wide { min-width:0; }
.compose .wide { grid-column:1 / -1; }
.compose input, .compose select, .compose textarea { max-width:none; }
.compose textarea { min-height:max(240px, 45vh); }
@media (max-width: 720px) { .compose { grid-template-columns:minmax(0, 1fr); } }
.mb-pre { white-space:pre-wrap; overflow-wrap:anywhere; }
/* Activity: a long detail (a URL, say) breaks, so that it does not take the room of the time and the alias. */
table.activity td.a-when, table.activity td.a-what, table.activity th { white-space:nowrap; }
table.activity td.a-alias code { display:inline-block; max-width:min(22rem, 24vw); word-break:normal; overflow-wrap:break-word; }
table.activity td.a-detail { overflow-wrap:anywhere; }
table.contacts td.k-last { white-space:nowrap; }
table.contacts .alias-cell { align-items:center; }
/* Statistics: headline numbers, and a chart whose sizes are SVG attributes, as the page allows no inline style. */
.tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(128px, 1fr)); gap:10px; margin:12px 0 0; }
.tile { position:relative; padding:12px 16px; border-radius:16px; background:var(--bg); }
.tile dt { color:var(--muted); font-size:13px; }
.tile dd { margin:0; font-size:26px; font-weight:600; line-height:1.3; }
.tile dd.muted { font-size:12px; font-weight:400; }
.tile a { color:inherit; } .tile a:hover, .tile a:focus-visible { text-decoration:none; box-shadow:none; }
.tile a::after { content:""; position:absolute; inset:0; border-radius:16px; }
.tile:has(a:hover) { background:var(--hover); } .tile a:focus-visible::after { box-shadow:0 0 0 3px var(--focus); }
.legend { display:flex; flex-wrap:wrap; gap:4px 18px; margin:0 0 18px; padding:0; list-style:none; font-size:13px; }
.legend li { display:flex; align-items:center; gap:8px; }
.key { flex:none; width:12px; height:12px; border-radius:4px; background:var(--series); forced-color-adjust:none; }
.s-forwarded { --series:var(--forwarded); } .s-skipped { --series:var(--skipped); } .s-failed { --series:var(--failed); }
.chart { position:relative; display:grid; grid-template-columns:auto minmax(0,1fr); gap:0 10px; margin:0 0 8px; direction:ltr; color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; }
.chart-y { display:flex; flex-direction:column; justify-content:space-between; height:220px; } .chart-y span { display:flex; align-items:center; justify-content:flex-end; height:0; }
.chart-plot { display:block; width:100%; height:220px; overflow:visible; border-radius:4px; forced-color-adjust:none; } .chart-plot:focus-visible { outline:2px solid var(--primary); outline-offset:4px; }
.chart-plot line { stroke:var(--line); shape-rendering:crispEdges; }
.chart-plot .day { fill:transparent; } .chart-plot .day[data-on] { fill:var(--soft); }
.chart-plot .bar { x:max(15%, 50% - 12px); width:min(70%, 24px); fill:var(--series); } .chart-plot .end { rx:min(4px, 25%); } .chart-plot .gap { fill:var(--card); } .chart-plot [data-on] .gap { fill:var(--soft); }
.chart-x { grid-column:2; display:block; width:100%; height:24px; overflow:visible; fill:currentColor; }
[dir=rtl] :is(.chart-x text, .chart-tip) { direction:rtl; }
.chart-tip { position:absolute; z-index:5; top:0; padding:8px 12px; border:1px solid var(--line); border-radius:12px; background:var(--card); box-shadow:0 4px 16px rgb(0 0 0 / .18); color:var(--text); font-size:13px; white-space:nowrap; pointer-events:none; }
.chart-tip p { display:flex; align-items:center; gap:8px; margin:2px 0; } .chart-tip p:first-child { color:var(--muted); font-size:12px; } .chart-tip .key { width:12px; height:3px; border-radius:2px; }
table.numbers { font-variant-numeric:tabular-nums; } table.numbers th[scope=row] { white-space:nowrap; } table.numbers tr > * + * { text-align:end; }
/* Mailbox list: fixed column widths keep long unbroken URLs in subjects or snippets from stretching the table. */
table.mailbox { table-layout:fixed; width:100%; }
table.mailbox th.mb-from { width:16%; }
table.mailbox th.mb-alias { width:18%; }
table.mailbox th.mb-folder { width:7.25rem; }
table.mailbox th.mb-when { width:7.5rem; }
table.mailbox.mailflare th.mb-from { width:18%; }
table.mailbox.mailflare th.mb-to { width:20%; }
table.mailbox td { overflow-wrap:anywhere; min-width:0; }
table.mailbox td.mb-alias code, table.mailbox td.mb-to code { display:inline-block; max-width:100%; overflow-wrap:anywhere; }
table.mailbox td.mb-folder .pill { display:inline-block; max-width:100%; overflow:hidden; text-overflow:ellipsis; vertical-align:middle; }
.mb-subj { min-width:0; max-width:100%; }
.mb-subj-head { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 6px; min-width:0; }
.mb-subj-link { min-width:0; max-width:100%; overflow-wrap:anywhere; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
.mb-reason { display:inline-block; max-width:100%; overflow:hidden; text-overflow:ellipsis; vertical-align:middle; }
.mb-snippet { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:100%; }
.mb-detail-subject, .mb-detail-meta, .mb-detail-snippet { overflow-wrap:anywhere; }

/* Language menu and footer */
.lang { display:flex; align-items:center; gap:8px; color:var(--muted); font-size:13px; }
.lang svg.i { width:18px; height:18px; }
.lang select { min-height:36px; width:auto; max-width:200px; padding:4px 10px; border-radius:999px; font-size:14px; }
.lang button { min-height:36px; padding:0 14px; }
.sidebar .lang { margin:16px 18px 0; }
.sidebar .lang select { flex:1; max-width:none; }
footer.page { display:flex; justify-content:center; padding:24px 16px; }
.powered { color:var(--muted); font-size:12px; margin:12px 18px 0; }
.sidebar .powered a { display:inline; height:auto; padding:0; border-radius:0; color:inherit; font-weight:400; text-decoration:underline; }
.sidebar .powered a:hover { background:none; }

@media (max-width: 900px) {
${NARROW_PAGE}
}
/* The same beside a wide assistant panel, whose script sets the class. */
body.page-narrow {
${NARROW_PAGE}
}
.mobile-only { display:none; }
.toolbar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:12px 0; }
.toolbar input[type=search], .toolbar input[type=text] { flex:1 1 240px; width:auto; max-width:none; min-height:44px; }
.toolbar select { width:auto; min-height:44px; }
.toolbar button { min-height:44px; }
.dates { display:flex; flex-wrap:wrap; gap:8px 12px; }
.dates label { display:flex; align-items:center; gap:8px; margin:0; font-weight:400; }
.dates input { width:auto; }
.bulk { padding:10px 12px; border-radius:16px; background:var(--bg); }
.bulk[data-empty] button.primary { opacity:.6; }
.create { margin:12px 0; padding:14px 16px; border-radius:16px; background:var(--bg); }
.create h2 { margin:0; }
/* An address breaks before its @ when it must, not in the middle of a word. */
code.addr { word-break:normal; overflow-wrap:anywhere; }
.alias-cell.keep { flex-wrap:nowrap; align-items:flex-start; } .alias-cell.keep code { min-width:0; }
.stack time { white-space:nowrap; font-size:12px; }
.create-random { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.create-extra { display:grid; gap:12px; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); align-items:end; }
.create-extra label { display:flex; flex-direction:column; gap:6px; margin:0; }
.create-extra input { max-width:none; }
.create-form { display:grid; gap:10px; margin-top:10px; }
.create-address { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.create-address input { flex:1 1 200px; width:auto; }
.create-address select { width:auto; }
.create-form .check { margin-top:0; }
.create-address button { flex:none; }
th.pick, td.pick { width:36px; }
td.pick input, th.pick input { width:18px; height:18px; accent-color:var(--primary); }
/* Pagers above and below a list: big buttons that keep their place, so they can be clicked again and again. */
.pager { display:flex; gap:12px; justify-content:center; align-items:center; margin:12px 0; }
.pager .pg { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-width:8.5rem; min-height:44px; padding:0 20px; border:1px solid var(--line); border-radius:999px; background:var(--card); color:var(--primary); font-weight:600; text-decoration:none; user-select:none; touch-action:manipulation; transition:background-color .15s, border-color .15s; }
.pager a.pg:hover { background:var(--hover); text-decoration:none; }
.pager .pg[aria-disabled] { color:var(--muted); opacity:.45; }
.pager .at { min-width:5.5rem; text-align:center; font-variant-numeric:tabular-nums; color:var(--muted); }
@media (max-width: 720px) { .pager { gap:8px; } .pager .pg { min-width:0; flex:1; padding:0 12px; } }
form.note input { width:100%; min-width:12ch; }
form.inline-save { display:flex; gap:6px; align-items:center; }
form.inline-save input, form.inline-save select { width:100%; min-width:12ch; }
/* How many addresses there are besides the first, which is all the column has room for. */
form.inline-save[data-more]:not([data-more=""])::after { content:attr(data-more); color:var(--muted); font-size:12px; }
form[data-saving] input, form[data-saving] select { border-color:var(--primary); opacity:.75; }
table.aliases tbody tr:has(input[data-pick]:checked), table.mailbox tbody tr:has(input[data-pick]:checked), table.contacts tbody tr:has(input[data-pick]:checked) { background:var(--soft); }
table.aliases tbody tr[data-mode="none"] td.c-alias code { opacity:.65; }
table.aliases tbody tr[data-deleted] { opacity:.78; }
table.aliases td.c-alias code { white-space:nowrap; }
table.aliases .alias-cell { flex-wrap:nowrap; }
table.aliases td.c-used, table.aliases td.c-created { white-space:nowrap; }
@media (min-width: 901px) and (max-width: 1400px) { table.aliases .c-created { display:none; } }
table.aliases td.c-mode select { width:auto; min-width:0; }
.toast { position:fixed; inset-inline:0; bottom:24px; margin:0 auto; width:max-content; max-width:calc(100vw - 32px); z-index:10;
	padding:12px 20px; border-radius:12px; background:#323232; color:#fff; font-size:14px; box-shadow:0 4px 16px rgba(0,0,0,.25); }
@media (prefers-reduced-motion: no-preference) {
	@keyframes toast-in { from { opacity:0; transform:translateY(6px); } to { opacity:1; transform:none; } }
	.toast:not([hidden]) { animation:toast-in .18s ease-out; }
}
.toast.bad { background:var(--danger); color:#fff; }
:root[data-theme="dark"] .toast { background:#e8eaed; color:#202124; }
:root[data-theme="dark"] .toast.bad { background:#f2b8b5; color:#601410; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .toast { background:#e8eaed; color:#202124; } :root:not([data-theme="light"]) .toast.bad { background:#f2b8b5; color:#601410; } }
.theme-btn { padding:0 12px; }
@media (max-width: 600px) { .theme-btn .theme-text { display:none; } }
[dir="rtl"] .arrow { display:inline-block; transform:scaleX(-1); }

/* Moving between pages: the menu marks the page at once (see the page script). Only when the next
   page has not arrived after a moment does a thin bar sweep along the top; it shows activity, not
   a share done, so it never seems to stop part way. */
html[data-navigating] body::before { content:""; position:fixed; top:0; left:0; width:30%; height:3px; z-index:50; border-radius:0 3px 3px 0; background:color-mix(in oklab, var(--primary) 35%, var(--bg)); opacity:0; animation:nav-sweep 1.1s ease-in-out .3s infinite, nav-show 0s .3s forwards; }
@keyframes nav-sweep { from { transform:translateX(-100%); } to { transform:translateX(340%); } }
@keyframes nav-show { to { opacity:1; } }
@media (prefers-reduced-motion: reduce) { html[data-navigating] body::before { width:100%; animation:nav-show 0s .3s forwards; } }

.lang-label { margin:0; display:flex; }
.sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
.mt12 { margin-top:12px; }
/* The settings page's sections, one tap away; it stays at the top while the page scrolls. */
.jump { position:sticky; top:0; z-index:5; display:flex; gap:8px; overflow-x:auto; scrollbar-width:none; padding:8px 0; background:var(--bg); }
.jump::-webkit-scrollbar { display:none; }
.jump a { flex:none; display:inline-flex; align-items:center; min-height:36px; padding:0 14px; border-radius:999px; background:var(--card); border:1px solid var(--line); color:var(--text); font-size:14px; font-weight:500; white-space:nowrap; }
.jump a:hover { background:var(--hover); text-decoration:none; }
.jump a[aria-current] { background:var(--nav-active); border-color:transparent; color:var(--nav-active-text); }
/* Top sub-tabs for consolidated navigation sections (Filters & Settings). */
.subnav { display:flex; gap:6px; overflow-x:auto; scrollbar-width:none; padding:4px 0 6px; border-bottom:1px solid var(--line); margin-bottom:2px; }
.subnav::-webkit-scrollbar { display:none; }
.subnav a { flex:none; display:inline-flex; align-items:center; gap:8px; min-height:38px; padding:0 16px; border-radius:999px; color:var(--muted); font-size:14px; font-weight:500; white-space:nowrap; transition:background-color .15s, color .15s; }
.subnav a:hover { background:var(--hover); color:var(--text); text-decoration:none; }
.subnav a[aria-current] { background:var(--nav-active); color:var(--nav-active-text); font-weight:600; }
/* These rows scroll sideways without a scroll bar, which a finger can do and a mouse cannot: what is past the
   edge, in a small or zoomed window, could not be reached. For a mouse the menus go on in another line. The row
   that stays at the top keeps its height, which the sections below count on, and shows a scroll bar. */
@media (hover: hover) and (pointer: fine) {
	.sidebar, .subnav { flex-wrap:wrap; }
	.jump { scrollbar-width:thin; } .jump::-webkit-scrollbar { display:block; height:6px; }
}
.subnav a svg.i { width:17px; height:17px; }
.subnav-secondary { display:flex; gap:8px; flex-wrap:wrap; padding:2px 0; }
.subnav-secondary a { display:inline-flex; align-items:center; gap:6px; min-height:34px; padding:0 14px; border-radius:999px; border:1px solid var(--line); background:var(--card); color:var(--text); font-size:13px; font-weight:500; }
.subnav-secondary a:hover { background:var(--hover); text-decoration:none; }
.subnav-secondary a[aria-current] { background:var(--nav-active); border-color:transparent; color:var(--nav-active-text); font-weight:600; }
/* Onboarding quick-setup stepper. */
.stepper { display:flex; gap:8px; flex-wrap:wrap; list-style:none; padding:0; margin:0; }
.stepper li { flex:1 1 140px; }
.stepper a, .stepper span { display:flex; align-items:center; justify-content:center; gap:8px; min-height:40px; padding:0 16px; border-radius:999px; border:1px solid var(--line); background:var(--card); color:var(--muted); font-size:14px; font-weight:500; text-decoration:none; }
.stepper a:hover { background:var(--hover); color:var(--text); text-decoration:none; }
.stepper [aria-current="step"] { background:var(--nav-active); border-color:transparent; color:var(--nav-active-text); font-weight:600; }
.stepper .done { border-color:color-mix(in oklab, var(--ok) 40%, var(--line)); color:var(--ok); }
.wizard-actions { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-top:16px; }
.wizard-actions a.btn-link { display:inline-flex; align-items:center; justify-content:center; gap:8px; min-height:40px; padding:0 20px; border-radius:999px; border:1px solid var(--line); background:var(--card); color:var(--primary); font-weight:500; text-decoration:none; }
.wizard-actions a.btn-link:hover { background:var(--hover); text-decoration:none; }
.wizard-actions a.btn-link.primary { background:var(--primary); border-color:var(--primary); color:var(--primary-text); }
.wizard-actions a.btn-link.primary:hover { background:var(--primary-hover); border-color:var(--primary-hover); }
.check-list { list-style:none; padding:0; margin:12px 0; display:grid; gap:10px; }
.check-list li { display:flex; align-items:center; gap:10px; flex-wrap:wrap; padding:12px 16px; border:1px solid var(--line); border-radius:16px; background:var(--bg); }
.cf-box { margin-top:18px; padding:16px 18px; border:1px solid var(--line); border-radius:18px; background:var(--bg); }
.cf-box h3 { margin:0 0 6px; font-size:15px; }
section[id] { scroll-margin-top:64px; }
.m0 { margin:0; }
.mono { font-family:ui-monospace,monospace; direction:ltr; unicode-bidi:isolate; }

fieldset.plain { border:0; margin:0; padding:0; min-width:0; }
/* The AI assistant's panel */
:root { --assistant-size:clamp(320px, var(--assistant-width, 400px), 100vw - 40px); }
@media (max-width: 600px) { :root { --assistant-size:min(400px, 100vw); } .assistant-resize { display:none; } }
@media (min-width: 1200px) { :root { --assistant-size:clamp(320px, var(--assistant-width, 400px), 100vw - 640px); } }
.assistant { position:fixed; z-index:9; inset-block:0; inset-inline-end:0; width:var(--assistant-size); display:flex; flex-direction:column; background:var(--card); border-inline-start:1px solid var(--line); box-shadow:0 0 24px rgba(0,0,0,.12); }
.assistant-resize { position:absolute; z-index:1; inset-block:0; inset-inline-start:-6px; width:12px; cursor:col-resize; touch-action:none; outline:none; }
.assistant-resize::before { content:""; position:absolute; inset-block:0; inset-inline-start:5px; width:3px; } .assistant-resize::after { content:""; position:absolute; top:50%; inset-inline-start:4px; width:5px; height:40px; margin-top:-20px; border-radius:3px; background:var(--muted); opacity:.5; }
.assistant-resize:hover::before, .assistant-resize:focus-visible::before, .assistant-resizing .assistant-resize::before { background:var(--primary); } .assistant-resizing { cursor:col-resize; user-select:none; }
.assistant-head { display:flex; align-items:center; gap:4px; padding:12px 16px; border-bottom:1px solid var(--line); }
.assistant-head h2 { flex:1 0 auto; margin:0; } .assistant-head button { flex:none; padding:0 12px; } .assistant-head [data-assistant-new] { flex:0 1 auto; display:block; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.assistant-log { flex:1; overflow-y:auto; overscroll-behavior:contain; padding:16px; display:flex; flex-direction:column; gap:10px; }
.assistant-log .msg { margin:0; padding:10px 14px; border-radius:16px; max-width:92%; white-space:pre-wrap; overflow-wrap:anywhere; }
.assistant-log .said { display:flex; align-items:center; gap:2px; max-width:100%; white-space:normal; } .assistant-log .said .msg { max-width:none; min-width:0; }
.assistant-log .said.mine-row { align-self:flex-end; flex-direction:row-reverse; } .assistant-log .said.theirs-row { align-self:flex-start; }
.msg-fork { flex:none; padding:0 8px; min-width:36px; } .msg-fork .i { width:16px; height:16px; }
@media (hover: hover) { .msg-fork, .msg-fork:disabled { opacity:0; } .said:hover .msg-fork, .msg-fork:focus-visible { opacity:1; } }
.assistant-log .said.hit .msg { outline:2px solid var(--primary); outline-offset:2px; }
.assistant-history { flex:1; overflow-y:auto; overscroll-behavior:contain; padding:16px; } .assistant-history h3 { margin:0 0 10px; } .assistant-history input { width:100%; }
.assistant-history ul { list-style:none; margin:12px 0 0; padding:0; } .assistant-history li { display:flex; align-items:center; gap:4px; border-top:1px solid var(--line); }
.assistant-history li > button { flex:none; padding:0 10px; } .assistant-history li > .chat-open { flex:1; min-width:0; display:block; height:auto; padding:10px 8px; border:0; border-radius:8px; background:none; color:var(--text); text-align:start; white-space:normal; font-weight:400; }
.assistant-history li > .chat-open:hover { background:var(--hover); } .chat-open[aria-current] b { color:var(--primary); }
.chat-open > * { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; unicode-bidi:plaintext; } .chat-open .found { white-space:normal; overflow-wrap:anywhere; } .chat-open .help { margin:2px 0 0; }
.assistant-log .mine { align-self:flex-end; background:var(--nav-active); color:var(--nav-active-text); }
.assistant-log .theirs { align-self:flex-start; background:var(--soft); }
.assistant-log .error { align-self:flex-start; background:var(--danger-soft); color:var(--danger); }
.assistant-log .failed { align-self:stretch; max-width:none; display:grid; gap:4px; background:var(--danger-soft); border:1px solid var(--danger); border-inline-start-width:4px; } .assistant-log .failed b { color:var(--danger); }
.assistant-log .step, .assistant-log .stats, .assistant-log .stopped { margin:0; overflow-wrap:anywhere; } .assistant-log .step.bad { color:var(--danger); } .assistant-log .stopped { font-weight:600; }
.assistant-log .again { height:auto; min-height:0; padding:2px 8px; font-size:inherit; }
.assistant-log .thought { align-self:stretch; max-width:none; max-height:6.5em; overflow:hidden; padding:0 0 0 12px; border-inline-start:3px solid var(--line); border-radius:0; color:var(--muted); font-size:13px; }
.assistant-status { display:flex; align-items:baseline; gap:8px; padding:8px 16px; border-top:1px solid var(--line); } .assistant-status:not([hidden]) + form { border-top:0; padding-top:0; } .assistant-status .help { margin:0; font-variant-numeric:tabular-nums; } .assistant-status b { min-width:0; overflow-wrap:anywhere; }
.pulse { flex:none; width:10px; height:10px; border-radius:50%; background:var(--primary); }
@media (prefers-reduced-motion: no-preference) { .pulse { animation:pulse 1.2s ease-in-out infinite; } @keyframes pulse { 50% { opacity:.25; transform:scale(.7); } } }
.assistant-log .options { display:grid; gap:6px; } [data-intro] .options { margin-top:10px; } .assistant-log .question { margin:0 0 8px; font-weight:600; white-space:pre-wrap; }
.assistant-log .option { display:flex; justify-content:flex-start; align-items:flex-start; gap:10px; width:100%; height:auto; min-height:44px; margin:0; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:none; color:var(--text); font-weight:400; text-align:start; white-space:normal; overflow-wrap:anywhere; }
.assistant-log button.option:not(:disabled):hover, .assistant-log label.option:hover { background:var(--hover); } .assistant-log .option > span { flex:1; min-width:0; } .assistant-log .option .help { display:block; margin:2px 0 0; } .assistant-log .option input { flex:none; margin:3px 0 0; }
.assistant-log .option.chosen { border-color:var(--primary); } .assistant-log [data-status="done"] .option:not(.chosen), .assistant-log [data-status="expired"] .option { opacity:.6; }
.assistant-log .md { white-space:normal; } .md > * { margin:0 0 8px; } .md > :last-child { margin-bottom:0; }
.md h4, .md h5 { font-size:1em; font-weight:700; } .md h4 { font-size:1.1em; } .md ul, .md ol { padding-inline-start:22px; } .md li { margin:2px 0; } .md li > ul, .md li > ol { margin:2px 0; }
.md hr { border:0; border-top:1px solid var(--line); } .md blockquote { margin-inline:0; padding-inline-start:10px; border-inline-start:3px solid var(--line); color:var(--muted); }
.md code { background:var(--card); } .md pre { position:relative; padding:10px 12px; border-radius:10px; background:var(--card); overflow-x:auto; } .md pre code { padding:0; background:none; white-space:pre; word-break:normal; } .md pre .msg-fork { position:absolute; inset-block-start:2px; inset-inline-end:2px; }
.md-table { overflow-x:auto; padding-bottom:1px; } .md-table table { width:auto; min-width:100%; font-size:13px; } .md-table th, .md-table td { padding:6px 8px; border:1px solid var(--line); text-align:start; vertical-align:top; } .md-table code { word-break:normal; }
.assistant-log .action { align-self:stretch; max-width:none; border:1px solid var(--line); white-space:normal; }
.action-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; margin:0 0 8px; }
.action-field { display:flex; gap:10px; align-items:flex-start; margin:0; padding:8px 0; border-top:1px solid var(--line); font-weight:400; }
.action-field input { margin-top:3px; width:18px; height:18px; flex:none; accent-color:var(--primary); }
.action-value { min-width:0; } .action-label { display:block; color:var(--muted); font-size:13px; }
.action-change { overflow-wrap:anywhere; } .action-change > * { unicode-bidi:isolate; white-space:pre-wrap; } .action-change del { color:var(--muted); } .action-change ins { text-decoration:none; font-weight:600; }
.mail-peek { margin:0 0 8px; } .mail-peek button { height:auto; min-height:0; padding:4px 10px; font-size:13px; } .mail-text { margin:6px 0 0; padding:10px 12px; border-radius:10px; background:var(--soft); } .mail-text pre { margin:0; max-height:300px; overflow:auto; overscroll-behavior:contain; white-space:pre-wrap; overflow-wrap:anywhere; font:inherit; font-size:13px; unicode-bidi:plaintext; } .mail-text .help { margin:6px 0 0; } .mail-text > .help:first-child { margin:0; }
.action-buttons { display:flex; gap:8px; margin:8px 0 0; }
.assistant-editing { display:flex; align-items:center; justify-content:space-between; gap:8px; flex:1 0 100%; margin:0; } .assistant-editing button { flex:none; }
.assistant form { display:flex; flex-wrap:wrap; gap:8px; align-items:flex-end; padding:12px 16px; border-top:1px solid var(--line); }
.assistant textarea { flex:1; min-width:0; max-height:40vh; resize:none; field-sizing:content; }
@media (min-width: 1200px) { body.assistant-open { padding-inline-end:var(--assistant-size); } .assistant { box-shadow:none; } }
@media (max-width: 600px) { .topbar .assistant-text, [data-assistant-open] ~ form span { display:none; } }
`);
/** A short hash of a file's content: its URL changes whenever the file does. */
function contentVersion(text: string): string {
	let hash = 0;
	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;
	return (hash >>> 0).toString(36);
}

/**
 * Versions in the asset URLs. A versioned URL never changes content, so browsers may keep it
 * for a year and fetch nothing on later page loads; a deploy that changes a file changes its URL.
 */
export const STYLE_VERSION = contentVersion(String(STYLE));
export const APP_SCRIPT_VERSION = contentVersion(APP_SCRIPT);
export const PASSKEY_SCRIPT_VERSION = contentVersion(PASSKEY_SCRIPT);
export const ASSISTANT_SCRIPT_VERSION = contentVersion(ASSISTANT_SCRIPT);


/** Lucide icons (ISC license), inlined so the page needs no extra requests. */
const ICONS = {
	aliases: `<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>`,
	mailbox: `<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>`,
	blocklist: `<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>`,
	labels: `<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>`,
	rules: `<path d="M3 4h18l-7 8v6l-4 2v-8z"/>`,
	encryption: `<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>`,
	settings: `<path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4"/>`,
	connection: `<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>`,
	passkeys: `<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5"/>`,
	history: `<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M12 7v5l4 2"/>`,
	fork: `<path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>`,
	edit: `<path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/>`,
	copy: `<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>`,
	trash: `<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>`,
	assistant: `<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8M8 13h5"/>`,
	apiKeys: `<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>`,
	stats: `<path d="M3 3v16a2 2 0 0 0 2 2h16M8 17v-3M13 17V5M18 17V9"/>`,
	contacts: `<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>`,
	activity: `<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>`,
	import: `<path d="M12 3v12"/><path d="m8 11 4 4 4-4"/><path d="M8 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4"/>`,
	signOut: `<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>`,
	globe: `<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20"/>`,
	sun: `<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2m-7.07-15.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>`,
	moon: `<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>`,
	monitor: `<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8M12 17v4"/>`,
} as const;

function icon(name: keyof typeof ICONS): Html {
	return html`<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${raw(ICONS[name])}</svg>`;
}

/** The app mark: an envelope with a return arrow, in Mailflare's blue. */
const LOGO = raw(`<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="lg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6aa5ff"/><stop offset="1" stop-color="#1a63e0"/></linearGradient></defs><rect x="3" y="7" width="26" height="19" rx="4" fill="url(#lg)"/><path d="M4.5 9.5 16 18l11.5-8.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity=".95"/><circle cx="25" cy="23" r="6" fill="#fff"/><path d="M27.5 23h-5m2-2.2L22.3 23l2.2 2.2" fill="none" stroke="#1a63e0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`);

const COPY_ICON = raw('<svg class="copy-i" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg><svg class="check-i" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>');

/** An address in code type that may break before its @ but not inside a word. */
function addressCode(address: string): Html {
	const at = address.lastIndexOf("@");
	return at > 0 ? html`<code class="addr">${address.slice(0, at)}<wbr />${address.slice(at)}</code>` : html`<code class="addr">${address}</code>`;
}

/** Copies the value to the clipboard. Hidden until the page script shows it, since it needs script. */
function copyButton(t: Translate, value: string): Html {
	return html`<button type="button" class="ghost copy" data-copy="${value}" data-msg-copied="${t("common.copied", { value })}" title="${t("common.copy")}" aria-label="${t("common.copy")}: ${value}" hidden>${COPY_ICON}</button>`;
}

export type PageOptions = { t: Translate; nav?: boolean; script?: boolean; current?: string; path?: string };

function languageMenu(t: Translate, path = "/", extraClass = ""): Html {
	return html`<form class="lang ${extraClass}" method="post" action="/lang">
<label for="lang-${extraClass || "main"}" class="lang-label">${icon("globe")}<span class="sr">${t("nav.language")}</span></label>
<input type="hidden" name="next" value="${path}" />
<select id="lang-${extraClass || "main"}" name="locale" data-autosubmit>
${LOCALE_LIST.map((locale) => html`<option value="${locale}" lang="${locale}" ${locale === t.locale ? "selected" : ""}>${LOCALE_NAMES[locale]}</option>`)}
</select>
<noscript><button type="submit">${t("lang.apply")}</button></noscript>
</form>`;
}

function themeToggle(t: Translate, path = "/"): Html {
	const current: Theme = t.theme ?? "system";
	const next: Theme = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length]!;
	const iconName = current === "dark" ? "moon" : current === "light" ? "sun" : "monitor";
	const label = t(`theme.${current}`);
	const full = `${t("theme.label")}: ${label}`;
	return html`<form class="inline" method="post" action="/theme" data-theme-toggle>
<input type="hidden" name="theme" value="${next}" />
<input type="hidden" name="next" value="${path}" />
<button class="ghost theme-btn" title="${full}" aria-label="${full}" data-label-prefix="${t("theme.label")}" data-label-system="${t("theme.system")}" data-label-light="${t("theme.light")}" data-label-dark="${t("theme.dark")}">${icon(iconName)}<span class="theme-text">${label}</span></button>
</form>`;
}

const ACTIVITY_PATHS = new Set(["/activity", "/stats"]);
const ORGANIZE_PATHS = new Set(["/rules", "/labels", "/blocklist", "/contacts"]);
const SETTINGS_PATHS = new Set(["/settings", "/settings/mailbox", "/settings/ai", "/connection", "/api-keys", "/encryption", "/passkeys", "/import", "/onboarding"]);

/** The tabs of pages that share one entry in the menu. */
function subnav(t: Translate, label: MessageKey, current: string, tabs: [href: string, key: MessageKey, name: keyof typeof ICONS][]): Html {
	return html`<nav class="subnav" aria-label="${t(label)}">
${tabs.map(([href, key, name]) => html`<a href="${href}" ${current === href ? html`aria-current="page"` : ""}>${icon(name)}<span>${t(key)}</span></a>`)}
</nav>`;
}

export const activitySubnav = (t: Translate, current: string): Html =>
	subnav(t, "nav.activity", current, [
		["/activity", "nav.activity", "activity"],
		["/stats", "nav.stats", "stats"],
	]);

const organizeSubnav = (t: Translate, current: string): Html =>
	subnav(t, "nav.organize", current, [
		["/rules", "nav.rules", "rules"],
		["/labels", "nav.labels", "labels"],
		["/blocklist", "nav.blocklist", "blocklist"],
		["/contacts", "alias.contacts", "contacts"],
	]);

function settingsSubnav(t: Translate, current: string): Html {
	const tab = (href: string, key: MessageKey, name: keyof typeof ICONS, active = current === href) =>
		html`<a href="${href}" ${active ? html`aria-current="page"` : ""}>${icon(name)}<span>${t(key)}</span></a>`;
	return html`<nav class="subnav" aria-label="${t("nav.settings")}">
${tab("/settings", "nav.tab.general", "settings")}${tab("/connection", "nav.tab.connection", "connection")}${tab("/settings/mailbox", "nav.tab.mailbox", "mailbox")}${tab("/settings/ai", "nav.tab.ai", "assistant")}${tab("/api-keys", "nav.tab.keys", "apiKeys")}${tab("/encryption", "nav.tab.security", "encryption", current === "/encryption" || current === "/passkeys")}${tab("/import", "nav.tab.import", "import")}
</nav>`;
}

function securitySubnav(t: Translate, current: "/encryption" | "/passkeys"): Html {
	return html`<nav class="subnav-secondary" aria-label="${t("nav.tab.security")}">
<a href="/encryption" ${current === "/encryption" ? html`aria-current="page"` : ""}>${t("pgp.title")}</a>
<a href="/passkeys" ${current === "/passkeys" ? html`aria-current="page"` : ""}>${t("pk.title")}</a>
</nav>`;
}

/** The chat panel. Hidden until opened; the button that opens it needs script too. */
function assistantPanel(t: Translate): Html {
	return html`<aside class="assistant" id="assistant" aria-label="${t("ai.title")}" hidden data-msg-approve="${t("ai.approve")}" data-msg-decline="${t("ai.decline")}" data-msg-passkey="${t("ai.needsPasskey")}" data-msg-expired="${t("ai.status.expired")}" data-msg-sensitive="${t("ai.sensitive")}" data-msg-failed="${t("ai.failed")}" data-msg-cancelled="${t("passkey.cancelled")}" data-msg-reply-failed="${t("ai.replyFailed")}" data-msg-retry="${t("ai.retry")}" data-msg-edit="${t("ai.edit")}" data-msg-confirm-delete="${t("ai.confirmDeleteChat")}" data-msg-working="${t("ai.working")}" data-msg-thinking="${t("ai.thinking")}" data-msg-writing="${t("ai.writing")}" data-msg-tokens-out="${t("ai.tokensOut")}" data-msg-tokens-in="${t("ai.tokensIn")}" data-msg-stopped="${t("ai.stopped")}" data-msg-mail-show="${t("ai.mail.show")}" data-msg-mail-hide="${t("ai.mail.hide")}" data-msg-mail-cut="${t("ai.mail.cut")}" data-msg-mail-gone="${t("ai.mail.gone")}" data-msg-mail-attachments="${t("ai.mail.attachments")}">
<div class="assistant-resize" data-resize role="separator" tabindex="0" aria-orientation="vertical" aria-controls="assistant" aria-valuemin="320" aria-valuenow="400" aria-label="${t("ai.width")}" title="${t("ai.width")}"></div>
<div class="assistant-head"><h2>${t("ai.title")}</h2><button type="button" class="ghost" data-assistant-history aria-expanded="false" aria-controls="assistant-history" aria-label="${t("ai.history")}" title="${t("ai.history")}">${icon("history")}</button><button type="button" class="ghost" data-assistant-new>${t("ai.new")}</button><button type="button" class="ghost" data-assistant-close aria-label="${t("ai.close")}" title="${t("ai.close")}">✕</button></div>
<div class="assistant-history" id="assistant-history" data-history hidden><h3>${t("ai.history")}</h3>
<input type="search" maxlength="${String(MAX_CHAT_SEARCH_LENGTH)}" aria-label="${t("ai.search")}" placeholder="${t("ai.search")}" />
<p class="help" role="status" data-none data-msg-none="${t("ai.historyNone")}" data-msg-not-found="${t("ai.searchNone")}"></p><ul></ul></div>
<template data-fork><button type="button" class="ghost msg-fork" aria-label="${t("ai.fork")}" title="${t("ai.fork")}">${icon("fork")}</button></template>
<template data-edit><button type="button" class="ghost msg-fork" aria-label="${t("ai.edit")}" title="${t("ai.edit")}">${icon("edit")}</button></template>
<template data-copying><button type="button" class="ghost msg-fork" aria-label="${t("common.copy")}" title="${t("common.copy")}">${icon("copy")}</button></template>
<template data-delete><button type="button" class="ghost" aria-label="${t("ai.deleteChat")}" title="${t("ai.deleteChat")}">${icon("trash")}</button></template>
<div class="assistant-log" data-log role="log" aria-live="polite"><div data-intro><p class="help">${t("ai.intro")}</p><div class="options">${(["ai.starterUnused", "ai.starterActivity", "ai.starterCreate"] as const).map((key) => html`<button type="button" class="option">${t(key)}</button>`)}</div></div></div>
<div class="assistant-status" data-working hidden><span class="pulse" aria-hidden="true"></span><b role="status" data-stage></b><span class="help" data-meter></span></div>
<form data-chat><p class="help assistant-editing" role="status" data-editing hidden><span>${t("ai.editing")}</span> <button type="button" class="ghost">${t("ai.cancelEdit")}</button></p><textarea rows="1" maxlength="${String(MAX_MESSAGE_LENGTH)}" aria-label="${t("ai.message")}" placeholder="${t("ai.message")}" required></textarea><button class="primary">${t("ai.send")}</button><button type="button" data-stop hidden>${t("ai.stop")}</button></form>
</aside>`;
}

export function page(title: string, body: Html, options: PageOptions): Html {
	const { t } = options;
	const theme: Theme = t.theme ?? "system";
	const cur = options.current ?? "";
	const assistant = !!options.nav && !!t.assistant;
	const link = (href: string, key: MessageKey, name: keyof typeof ICONS, active = cur === href) =>
		html`<a href="${href}" ${active ? html`aria-current="page"` : ""}>${icon(name)}<span>${t(key)}</span></a>`;
	const brand = html`<a class="brand" href="/">${LOGO}<span>aliasflare</span></a>`;
	const themeMeta =
		theme === "light"
			? html`<meta name="theme-color" content="#f6f8fc" />`
			: theme === "dark"
				? html`<meta name="theme-color" content="#202124" />`
				: html`<meta name="theme-color" content="#f6f8fc" media="(prefers-color-scheme: light)" />
<meta name="theme-color" content="#202124" media="(prefers-color-scheme: dark)" />`;
	return html`<!doctype html>
<html lang="${t.locale}" dir="${textDirection(t.locale)}"${theme !== "system" ? html` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex" />
${themeMeta}
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="manifest" href="/manifest.webmanifest" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>${title} · aliasflare</title>
<link rel="stylesheet" href="/assets/app.css?v=${STYLE_VERSION}" />
<link rel="expect" href="#page-end" blocking="render" />
</head>
<body>
${options.nav
	? html`<header class="topbar">${brand}<span class="spacer"></span>
${assistant ? html`<button type="button" class="ghost" data-assistant-open aria-expanded="false" aria-controls="assistant" title="${t("ai.title")}" hidden>${icon("assistant")}<span class="assistant-text">${t("ai.title")}</span></button>` : ""}
${themeToggle(t, options.path)}
<form class="inline" method="post" action="/logout"><button class="ghost" title="${t("nav.signOut")}">${icon("signOut")}<span>${t("nav.signOut")}</span></button></form></header>
<div class="shell">
<nav class="sidebar" aria-label="aliasflare">
${link("/", "nav.aliases", "aliases")}${link("/mailbox", "nav.mailbox", "mailbox")}${link("/activity", "nav.activity", "activity", ACTIVITY_PATHS.has(cur))}${link("/rules", "nav.organize", "rules", ORGANIZE_PATHS.has(cur))}${link("/settings", "nav.settings", "settings", SETTINGS_PATHS.has(cur))}
<p class="powered">aliasflare · <a href="https://github.com/TWME-TW/aliasflare">GitHub</a></p>
</nav>
<div class="content">${body}</div>
<div class="toast" role="status" aria-live="polite" data-toast hidden></div>
</div>${assistant ? assistantPanel(t) : ""}`
	: html`<header class="topbar">${brand}<span class="spacer"></span>${themeToggle(t, options.path)}</header>${body}<footer class="page">${languageMenu(t, options.path)}</footer>`}
<script src="/assets/app.js?v=${APP_SCRIPT_VERSION}"></script>
${options.script || options.nav ? html`<script src="/assets/passkey.js?v=${PASSKEY_SCRIPT_VERSION}"></script>` : ""}
${assistant ? html`<script src="/assets/assistant.js?v=${ASSISTANT_SCRIPT_VERSION}"></script>` : ""}
<!-- The first paint waits for this mark (rel=expect above), so the page script has already put the
     page in place (a pager where it was, local times, copy buttons): nothing jumps once shown. -->
<span id="page-end" hidden></span>
</body>
</html>`;
}

/** Served at /favicon.svg. */
export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="lg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6aa5ff"/><stop offset="1" stop-color="#1a63e0"/></linearGradient></defs><rect x="3" y="7" width="26" height="19" rx="4" fill="url(#lg)"/><path d="M4.5 9.5 16 18l11.5-8.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="25" cy="23" r="6" fill="#fff"/><path d="M27.5 23h-5m2-2.2L22.3 23l2.2 2.2" fill="none" stroke="#1a63e0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;


function errorBox(t: Translate): Html {
	return html`<p class="error" role="alert" data-error hidden></p><span hidden data-msg-unsupported="${t("passkey.unsupported")}" data-msg-cancelled="${t("passkey.cancelled")}"></span>`;
}

export function loginPage(t: Translate, input: { recovery: boolean }): Html {
	return page(
		t("login.title"),
		html`<main class="center"><section>
<h1>aliasflare</h1>
<form data-passkey="login">
<p class="help">${t("login.help")}</p>
<p><button class="primary">${t("login.button")}</button></p>
${errorBox(t)}
</form>
${input.recovery ? html`<p><a href="/recover">${t("rec.link")}</a></p>` : ""}
</section></main>`,
		{ t, script: true, path: "/login" },
	);
}

/** Registering a new passkey with the recovery code. */
export function recoverPage(t: Translate): Html {
	return page(
		t("rec.title"),
		html`<main class="center"><section>
<h1>${t("rec.title")}</h1>
<p>${t("rec.intro")}</p>
<form data-passkey="recover" data-next="/passkeys?notice=notice.recovered">
<label for="code">${t("rec.code")}</label>
<input id="code" name="code" type="text" class="mono" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="80" required autofocus />
<label for="name">${t("setup.passkeyName")}</label>
<input id="name" name="name" type="text" value="${t("setup.defaultName")}" maxlength="60" />
${checkbox("revoke", false, t("pk.revokeKeys"), t("pk.revokeKeysHelp"))}
<p><button class="primary">${t("setup.button")}</button></p>
${errorBox(t)}
</form>
<p><a href="/login">${t("rec.back")}</a></p>
</section></main>`,
		{ t, script: true, path: "/recover" },
	);
}

/** Renders text with `code` spans, for strings that mention commands. */
function withCode(text: string): Html {
	const parts = text.split("`");
	return html`${parts.map((part, index) => (index % 2 ? html`<code>${part}</code>` : part))}`;
}

export function setupPage(t: Translate, input: { codeInLogs: boolean; notice?: Notice }): Html {
	return page(
		t("setup.title"),
		html`<main class="center"><section>
<h1>${t("setup.welcome")}</h1>
${noticeBox(input.notice)}
<p>${t("setup.intro")}</p>
<form data-passkey="setup" data-next="/onboarding">
<label for="code">${t("setup.code")}</label>
<input id="code" name="code" type="text" autocomplete="one-time-code" autocapitalize="characters" required autofocus />
<p class="help">${withCode(input.codeInLogs ? t("setup.codeFromLogs") : t("setup.codeFromSecret"))}</p>
<label for="name">${t("setup.passkeyName")}</label>
<input id="name" name="name" type="text" value="${t("setup.defaultName")}" maxlength="60" />
<p><button class="primary">${t("setup.button")}</button></p>
${errorBox(t)}
</form>
${input.codeInLogs ? html`<form method="post" action="/setup/code"><button>${t("setup.newCode")}</button></form>` : ""}
</section></main>`,
		{ t, script: true, path: "/setup" },
	);
}

function checkbox(name: string, checked: boolean, label: string, help: string): Html {
	return html`<label class="check"><input type="checkbox" name="${name}" value="1" ${checked ? "checked" : ""} /><span>${label}${help ? html`<span class="help">${help}</span>` : ""}</span></label>`;
}

export function noticeBox(notice?: Notice): Html | string {
	if (!notice) return "";
	const text = typeof notice === "string" ? notice : notice.text;
	const bad = typeof notice === "object" && !!notice.bad;
	return text ? html`<p class="${bad ? "notice bad" : "notice"}" role="${bad ? "alert" : "status"}">${text}</p>` : "";
}

/** How long ago, like "3 hours ago", in the page's language. */
/** Whether a stored timestamp can be shown as a date (a broken import could store anything). */
const showable = (timestamp: number | null | undefined): timestamp is number =>
	typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0 && timestamp < 8.64e12;

function isoTime(timestamp: number | null | undefined): string {
	return showable(timestamp) ? new Date(timestamp * 1000).toISOString() : "";
}

// Pure stateless ICU formatters cached per locale so rendering 100-200 rows does not construct
// hundreds of Intl instances on every request (critical for Workers Free plan's 10 ms CPU limit).
const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
	let fmt = relativeTimeFormatters.get(locale);
	if (!fmt) {
		fmt = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
		relativeTimeFormatters.set(locale, fmt);
	}
	return fmt;
}

function getDateTimeFormatter(locale: string): Intl.DateTimeFormat {
	let fmt = dateTimeFormatters.get(locale);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
		dateTimeFormatters.set(locale, fmt);
	}
	return fmt;
}

const numberFormatters = new Map<string, Intl.NumberFormat>();

export function formatNumber(value: number, locale: string): string {
	let fmt = numberFormatters.get(locale);
	if (!fmt) {
		fmt = new Intl.NumberFormat(locale);
		numberFormatters.set(locale, fmt);
	}
	return fmt.format(value);
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	["year", 365 * 86400],
	["month", 30 * 86400],
	["week", 7 * 86400],
	["day", 86400],
	["hour", 3600],
	["minute", 60],
];

function ago(timestamp: number, locale: string, now = Date.now() / 1000): string {
	if (!showable(timestamp)) return "—";
	const seconds = Math.round(timestamp - now);
	const format = getRelativeTimeFormatter(locale);
	for (const [unit, size] of RELATIVE_UNITS) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
	return format.format(0, "second");
}

function when(timestamp: number | null, locale: string): string {
	if (!showable(timestamp)) return "—";
	return getDateTimeFormatter(locale).format(new Date(timestamp * 1000)) + " UTC";
}

function timeTag(timestamp: number | null, locale: string): Html | string {
	if (!showable(timestamp)) return "—";
	return html`<time datetime="${isoTime(timestamp)}">${when(timestamp, locale)}</time>`;
}

function translated(t: Translate, key: string, fallback: string): string {
	const value = t(key as MessageKey);
	return value === key ? fallback : value;
}

function statusPill(t: Translate, status: string): Html {
	const tone = status === "sent" || status === "done" ? "ok" : status === "failed" || status === "rejected" ? "bad" : "";
	return html`<span class="pill ${tone}">${translated(t, `status.${status}`, status)}</span>`;
}

/** Headline numbers. The label of one that has more to see behind it is a link there. */
export function tiles(t: Translate, items: { label: string; value: number; href?: string; note?: Html | string }[]): Html {
	return html`<dl class="tiles">
${items.map(({ label, value, href, note }) => html`<div class="tile"><dt>${href ? html`<a href="${href}">${label}</a>` : label}</dt><dd>${formatNumber(value, t.locale)}</dd>${note ? html`<dd class="muted">${note}</dd>` : ""}</div>`)}
</dl>`;
}

/** Rows per page the alias and activity lists offer. */
export const ALIAS_PAGE_SIZES = [25, 50, 100, 200] as const;
export const DEFAULT_ALIAS_PAGE_SIZE = 100;
export const DEFAULT_ACTIVITY_PAGE_SIZE = 50;

export type AliasListState = { query: string; filter: "all" | "active" | "disabled" | "pinned" | "deleted"; label: string; page: number; perPage: number; total: number };

/** The "New alias" form above the alias list. */
function newAliasForm(t: Translate, settings: Settings): Html | string {
	if (settings.aliasDomains.length === 0) {
		return html`<p class="notice">${t("new.noDomains")} <a href="/onboarding">${t("dash.startWizard")} <span class="arrow" aria-hidden="true">→</span></a></p>`;
	}
	// One form: the first button (the one Enter presses) creates the named alias; each random
	// button skips the name and creates an alias of its kind on the chosen domain in one click.
	return html`<section class="create" aria-labelledby="new-title">
<h2 id="new-title">${t("new.title")}</h2>
<form method="post" action="/aliases/new" class="create-form">
<div class="create-address">
<input type="text" name="prefix" required maxlength="50" autocomplete="off" spellcheck="false" placeholder="${t("new.namePlaceholder")}" aria-label="${t("new.prefix")}" />
<span aria-hidden="true">@</span>
<select name="domain" aria-label="${t("new.domain")}">
${settings.aliasDomains.map((domain) => html`<option value="${domain}">${domain}</option>`)}
</select>
<button class="primary" name="kind" value="custom">${t("new.create")}</button>
</div>
<div class="create-random" role="group" aria-labelledby="new-random">
<span id="new-random" class="muted">${t("new.randomLabel")}</span>
${RANDOM_ALIAS_FORMATS.map((format) => html`<button name="kind" value="${format}" formnovalidate>${t(`new.random.${format}`)}</button>`)}
</div>
<div class="create-extra">
<label><span>${t("new.note")}</span><input type="text" name="note" maxlength="500" /></label>
<label><span>${t("new.destination")}</span><input type="email" multiple name="destination" placeholder="${settings.defaultDestination || ""}" title="${t("alias.forwardToHelp", { count: String(MAX_RECIPIENTS_PER_ALIAS) })}" /></label>
</div>
</form>
</section>`;
}

/** The alias's own forwarding addresses, separated by commas. Empty: it uses the default address. */
const forwardsTo = (alias: Pick<AliasRow, "destination"> & { recipients?: string | null }): string => (alias.recipients || alias.destination || "").replaceAll(",", ", ");

export function dashboardPage(
	t: Translate,
	input: {
		settings: Settings;
		aliases: (AliasRow & { contacts: number; recipients?: string | null; used_at?: number | null; labels?: LabelRow[] })[];
		labels?: LabelRow[];
		list: AliasListState;
		activity: ActivityItem[];
		missing: MessageKey[];
		/** Names of active rules that never apply, as their regular expression cannot be run. */
		unusableRules?: string[];
		notice?: Notice;
	},
): Html {
	const { settings, aliases, list, activity, missing, unusableRules = [], notice } = input;
	const labels = input.labels ?? [];
	const listUrl = (changes: Partial<AliasListState>) => {
		const next = { ...list, ...changes };
		const params = new URLSearchParams();
		if (next.query) params.set("q", next.query);
		if (next.filter !== "all") params.set("filter", next.filter);
		if (next.label) params.set("label", next.label);
		if (next.perPage !== DEFAULT_ALIAS_PAGE_SIZE) params.set("per", String(next.perPage));
		if (next.page > 1) params.set("page", String(next.page));
		const search = params.toString();
		return search ? `/?${search}` : "/";
	};
	const lastPage = Math.max(1, Math.ceil(list.total / list.perPage));
	const deletedView = list.filter === "deleted";
	const actions: [string, string][] = deletedView
		? [
				["restore", t("bulk.restore")],
				["forget", t("bulk.forget")],
			]
		: [
				["all", t("mode.all")],
				["no_promotions", t("mode.no_promotions")],
				["none", t("mode.none")],
				["pin", t("bulk.pin")],
				["unpin", t("bulk.unpin")],
				["note", t("bulk.note")],
				["destination", t("bulk.destination")],
				["delete", t("bulk.delete")],
			];
	return page(
		t("dash.title"),
		html`<main>
${noticeBox(notice)}
${missing.length
	? html`<p class="notice">${t("dash.notConnected", { missing: missing.map((key) => t(key)).join(", ") })} <a href="/onboarding">${t("dash.startWizard")} <span class="arrow" aria-hidden="true">→</span></a></p>`
	: ""}
${unusableRules.length ? html`<p class="notice bad">${t("dash.unusableRules", { names: unusableRules.join(", ") })} <a href="/rules">${t("rules.title")} <span class="arrow" aria-hidden="true">→</span></a></p>` : ""}
${!settings.defaultDestination && !missing.length ? html`<p class="notice">${t("dash.setDestination")} <a href="/settings">${t("dash.goToSettings")}</a></p>` : ""}
<section>
<h2>${t("dash.title")}</h2>
<p class="help">${t("dash.aliasesHelp")}</p>
${newAliasForm(t, settings)}
<form class="toolbar" method="get" action="/" role="search">
<input type="search" name="q" value="${list.query}" placeholder="${t("dash.searchPlaceholder")}" aria-label="${t("dash.search")}" />
<select name="filter" aria-label="${t("dash.filter")}" data-autosubmit>
${(["all", "active", "disabled", "pinned", "deleted"] as const).map((filter) => html`<option value="${filter}" ${list.filter === filter ? "selected" : ""}>${t(`dash.filter.${filter}`)}</option>`)}
</select>
${labels.length
	? html`<select name="label" aria-label="${t("nav.labels")}" data-autosubmit>
<option value="">${t("dash.allLabels")}</option>
${labels.map((label) => html`<option value="${label.id}" ${list.label === label.id ? "selected" : ""}>${label.name}</option>`)}
</select>`
	: ""}
<select name="per" aria-label="${t("dash.perPageLabel")}" data-autosubmit>
${ALIAS_PAGE_SIZES.map((size) => html`<option value="${size}" ${list.perPage === size ? "selected" : ""}>${t("dash.perPage", { count: String(size) })}</option>`)}
</select>
<button>${t("dash.searchButton")}</button>
</form>
<p class="muted">${t("dash.results", { count: String(list.total) })}${list.query || list.filter !== "all" || list.label ? html` · <a href="/">${t("dash.clear")}</a>` : ""}</p>
${aliases.length === 0
	? html`<p class="muted">${list.query || list.filter !== "all" || list.label ? t("dash.noResults") : t("dash.noAliases")}</p>
${list.page > 1 ? pager(t, list.page, Math.max(list.page, lastPage), (page) => listUrl({ page: page >= list.page ? list.page : Math.max(1, Math.min(page, lastPage)) })) : ""}`
	: html`${pager(t, list.page, lastPage, (page) => listUrl({ page }))}
<form id="bulk" class="toolbar bulk" method="post" action="/aliases/bulk" data-bulk
 data-confirm-none="${t("alias.confirmOff")}" data-confirm-delete="${t("bulk.confirmDelete")}" data-confirm-forget="${t("bulk.confirmForget")}" data-none-selected="${t("bulk.noneSelected")}" data-no-labels="${t("bulk.noLabels")}">
<input type="hidden" name="back" value="${listUrl({})}" />
<span class="muted" data-selected-count data-template="${t("bulk.selected", { count: "{count}" })}">${t("bulk.selected", { count: "0" })}</span>
<select name="action" aria-label="${t("bulk.action")}" required>
<option value="">${t("bulk.choose")}</option>
${actions.map(([value, label]) => html`<option value="${value}" ${value === "note" || value === "destination" ? html`data-needs-value` : ""}>${label}</option>`)}
${labels.length && !deletedView
	? html`<optgroup label="${t("nav.labels")}">
<option value="label" data-needs-labels>${t("bulk.addLabels")}</option>
<option value="unlabel" data-needs-labels>${t("bulk.removeLabels")}</option>
</optgroup>`
	: ""}
</select>
<input type="text" name="value" placeholder="${t("bulk.value")}" aria-label="${t("bulk.value")}" data-bulk-value />
${labels.length && !deletedView
	? html`<details class="label-menu" data-bulk-labels>
<summary data-template="${t("bulk.labelsChosen", { count: "{count}" })}" data-empty="${t("bulk.chooseLabels")}">${t("bulk.chooseLabels")}</summary>
<div class="label-menu-list">
<input type="search" placeholder="${t("bulk.findLabel")}" aria-label="${t("bulk.findLabel")}" data-label-filter />
<label class="all"><input type="checkbox" data-label-all /><span>${t("bulk.allLabels")}</span></label>
${labels.map((label) => html`<label data-name="${label.name.toLowerCase()}"><input type="checkbox" name="labels" value="${label.id}" /><span class="label-chip" data-colour="${nearestColour(label.colour)}">${label.name}</span></label>`)}
</div>
</details>`
	: ""}
<button class="primary">${t("bulk.apply")}</button>
</form>
<div class="table-wrap"><table class="rt compact aliases" data-confirm-none="${t("alias.confirmOff")}">
<thead><tr><th class="pick"><input type="checkbox" aria-label="${t("dash.selectAll")}" data-select-all /></th><th>${t("dash.colAlias")}</th><th>${t("dash.colNote")}</th><th>${t("dash.colForwardTo")}</th><th>${t("dash.colMode")}</th><th>${t("dash.colContacts")}</th><th>${t("dash.colLastUsed")}</th><th class="c-created">${t("keys.colCreated")}</th></tr></thead>
<tbody>
${aliases.map((alias) => {
	const base = `/aliases/${encodeURIComponent(alias.address)}`;
	const isDeleted = !!alias.deleted_at;
	// What the default address is, or all of several, which the column is too narrow for.
	const more = forwardsTo(alias).split(",").length - 1;
	const fieldTitle = more ? forwardsTo(alias) : settings.defaultDestination;
	return html`<tr data-mode="${alias.forward_mode}"${isDeleted ? html` data-deleted="1"` : ""}>
<td class="pick"><input type="checkbox" form="bulk" name="ids" value="${alias.address}" aria-label="${t("dash.select", { alias: alias.address })}" data-pick /></td>
<td class="c-alias" data-label="${t("dash.colAlias")}"><span class="alias-cell"><a href="${base}"><code>${alias.address}</code></a>${copyButton(t, alias.address)}</span>${alias.pinned ? html` <span class="pill">${t("dash.filter.pinned")}</span>` : ""}${alias.labels?.length ? labelChips(alias.labels) : ""}${isDeleted ? html` <span class="pill bad">${t("dash.filter.deleted")}</span>` : ""}</td>
<td class="c-note" data-label="${t("dash.colNote")}">${isDeleted
		? html`<span class="muted">${alias.note || "—"}</span>`
		: html`<form class="note" method="post" action="${base}/note" data-autosave data-msg-failed="${t("link.error")}">
<input type="hidden" name="back" value="list" />
<input type="text" name="note" value="${alias.note ?? ""}" maxlength="${MAX_NOTE_LENGTH}" placeholder="${t("alias.notePlaceholder")}" aria-label="${t("dash.colNote")}: ${alias.address}" />
<noscript><button>${t("common.save")}</button></noscript></form>`}</td>
<td class="c-dest" data-label="${t("dash.colForwardTo")}">${isDeleted
		? html`<span class="muted">${forwardsTo(alias) || settings.defaultDestination || t("dash.default")}</span>`
		: html`<form class="inline-save" data-more="${more ? `+${more}` : ""}" method="post" action="${base}/destination" data-autosave data-msg-failed="${t("link.error")}">
<input type="hidden" name="back" value="list" />
<input type="email" multiple name="destination" value="${forwardsTo(alias)}" placeholder="${t("dash.default")}"${fieldTitle ? html` title="${fieldTitle}"` : ""} aria-label="${t("dash.colForwardTo")}: ${alias.address}" />
<noscript><button>${t("common.save")}</button></noscript></form>`}</td>
<td class="c-mode" data-label="${t("dash.colMode")}">${isDeleted
		? html`<span class="muted">${t(`mode.${alias.forward_mode}`)}</span>`
		: html`<form class="inline-save" method="post" action="${base}/mode" data-autosave data-msg-failed="${t("link.error")}">
<input type="hidden" name="back" value="list" />
<select name="mode" aria-label="${t("dash.colMode")}: ${alias.address}">${FORWARD_MODES.map((mode) => html`<option value="${mode.value}" ${alias.forward_mode === mode.value ? "selected" : ""}>${t(`mode.${mode.value}`)}</option>`)}</select>
<noscript><button>${t("common.set")}</button></noscript></form>`}</td>
<td class="c-count" data-label="${t("dash.colContacts")}">${alias.contacts}</td>
<td class="c-used" data-label="${t("dash.colLastUsed")}">${alias.used_at ? html`<time datetime="${isoTime(alias.used_at)}" title="${when(alias.used_at, t.locale)}">${ago(alias.used_at, t.locale)}</time>` : html`<span class="muted">${t("dash.neverUsed")}</span>`}</td>
<td class="c-created" data-label="${t("keys.colCreated")}"><time datetime="${isoTime(alias.created_at)}" title="${when(alias.created_at, t.locale)}">${ago(alias.created_at, t.locale)}</time></td>
</tr>`;
})}
</tbody></table></div>
${pager(t, list.page, lastPage, (page) => listUrl({ page }))}`}
<p class="help">${t("dash.modesHelp")}</p>
</section>

<section>
<h2>${t("dash.activity")}</h2>
${activityTable(t, activity)}
${activity.length ? html`<p><a href="/activity">${t("dash.allActivity")} <span class="arrow" aria-hidden="true">→</span></a></p>` : ""}
</section>
</main>`,
		{ t, nav: true, current: "/", path: "/" },
	);
}

function activityTable(t: Translate, items: ActivityItem[]): Html {
	if (items.length === 0) return html`<p class="muted">${t("dash.nothingYet")}</p>`;
	return html`<div class="table-wrap"><table class="rt compact activity"><thead><tr><th>${t("dash.colWhen")}</th><th>${t("dash.colWhat")}</th><th>${t("dash.colAlias")}</th><th>${t("dash.colStatus")}</th><th>${t("dash.colDetail")}</th></tr></thead><tbody>
${items.map(
	(item) => html`<tr><td class="a-when" data-label="${t("dash.colWhen")}"><time datetime="${isoTime(item.at)}" title="${when(item.at, t.locale)}">${ago(item.at, t.locale)}</time></td><td class="a-what" data-label="${t("dash.colWhat")}">${translated(t, `kind.${item.kind}`, item.kind)}</td>
<td class="a-alias" data-label="${t("dash.colAlias")}">${item.alias ? html`<a href="/aliases/${encodeURIComponent(item.alias)}"><code>${item.alias}</code></a>` : ""}</td><td class="a-status" data-label="${t("dash.colStatus")}">${statusPill(t, item.status)}</td>
<td class="a-detail muted" data-label="${t("dash.colDetail")}">${item.detail ?? ""}</td></tr>`,
)}
</tbody></table></div>`;
}

/** The activity list, or its download, narrowed as given. */
export function activityUrl(path: string, filter: ActivityFilter, extra: Record<string, number | false> = {}): string {
	const params = new URLSearchParams();
	const { query, kind, status, alias, from, to } = filter;
	for (const [name, value] of Object.entries({ q: query, kind, status, alias, from, to, ...extra })) if (value) params.set(name, String(value));
	const search = params.toString();
	return search ? `${path}?${search}` : path;
}

/**
 * The first and the last day of a period. The browser offers those there can be something on; the form goes out with
 * any (novalidate), so a day that is too old by now, from a bookmark say, does not hold it up.
 */
export const dateRange = (t: Translate, { from = "", to = "" }: { from?: string; to?: string }, kept: Period): Html =>
	html`<span class="dates">${([["from", from], ["to", to]] as const).map(
		([name, value]) => html`<label>${t(`stats.${name}`)} <input type="date" name="${name}" value="${value}" min="${isoDate(kept.first)}" max="${isoDate(kept.last)}" /></label>`,
	)}</span>`;

/** Every forward and event, newest first, searchable and paged. */
export function activityListPage(
	t: Translate,
	input: { items: ActivityItem[]; page: number; lastPage: number; filter: ActivityFilter; kept: Period; perPage: number; total: number; /** Entries one download may have. */ exportLimit: number },
): Html {
	const { items, page: current, lastPage, filter, perPage, total, exportLimit } = input;
	const at = (page: number, narrowed = filter) => activityUrl("/activity", narrowed, { per: perPage !== DEFAULT_ACTIVITY_PAGE_SIZE && perPage, page: page > 1 && page });
	const filtered = !!(filter.query || filter.kind || filter.status || filter.alias || filter.from || filter.to);
	return page(
		t("nav.activity"),
		html`<main>
${activitySubnav(t, "/activity")}
<section>
<h2>${t("nav.activity")}</h2>
<form class="toolbar" method="get" action="/activity" role="search" novalidate>
${filter.alias ? html`<input type="hidden" name="alias" value="${filter.alias}" />` : ""}
<input type="search" name="q" value="${filter.query ?? ""}" placeholder="${t("activity.searchPlaceholder")}" aria-label="${t("dash.search")}" />
<select name="kind" aria-label="${t("dash.colWhat")}" data-autosubmit>
<option value="">${t("activity.allKinds")}</option>
${ACTIVITY_KINDS.map((kind) => html`<option value="${kind}" ${filter.kind === kind ? "selected" : ""}>${t(`kind.${kind}`)}</option>`)}
</select>
<select name="status" aria-label="${t("dash.colStatus")}" data-autosubmit>
<option value="">${t("activity.allStatuses")}</option>
${ACTIVITY_STATUSES.map((status) => html`<option value="${status}" ${filter.status === status ? "selected" : ""}>${t(`status.${status}`)}</option>`)}
</select>
${dateRange(t, filter, input.kept)}
<select name="per" aria-label="${t("dash.perPageLabel")}" data-autosubmit>
${ALIAS_PAGE_SIZES.map((size) => html`<option value="${size}" ${perPage === size ? "selected" : ""}>${t("dash.perPage", { count: String(size) })}</option>`)}
</select>
<button>${t("dash.searchButton")}</button>
</form>
<p class="muted">${filter.alias ? html`<a href="/aliases/${encodeURIComponent(filter.alias)}"><code>${filter.alias}</code></a> · ` : ""}${t("activity.results", { count: String(total) })}${filtered ? html` · <a href="${at(1, {})}">${t("dash.clear")}</a>` : ""}${items.length
	? html` · <a href="${activityUrl("/export/activity.csv", filter)}" download>${t("exp.button")}</a>${total > exportLimit ? ` (${t("activity.exportLimit", { count: formatNumber(exportLimit, t.locale) })})` : ""}`
	: ""}</p>
${items.length === 0
	? html`<p class="muted">${filtered ? t("activity.noResults") : t("dash.nothingYet")}</p>
${current > 1 ? pager(t, current, Math.max(current, lastPage), (page) => at(page >= current ? current : Math.max(1, Math.min(page, lastPage)))) : ""}`
	: html`${pager(t, current, lastPage, at)}
${activityTable(t, items)}
${pager(t, current, lastPage, at)}`}
</section></main>`,
		{ t, nav: true, current: "/activity", path: at(current) },
	);
}

export function settingsPage(t: Translate, input: { settings: Settings; origin: string; notice?: Notice }): Html {
	const { settings, notice, origin } = input;
	return page(
		t("settings.title"),
		html`<main>
${settingsSubnav(t, "/settings")}
${noticeBox(notice)}
<nav class="jump" aria-label="${t("settings.title")}">
<a href="#domains">${t("settings.domainsSection")}</a><a href="#forwarding">${t("settings.section")}</a><a href="#unsubscribe">${t("settings.unsubscribe")}</a><a href="#clients">${t("set.clients")}</a><a href="#language-settings">${t("settings.display")}</a>
</nav>
<form class="sections" method="post" action="/settings" data-autosave data-msg-failed="${t("link.error")}">
<section id="domains">
<h2>${t("settings.domainsSection")}</h2>
<label for="aliasDomains">${t("set.aliasDomains")}</label>
<input id="aliasDomains" name="aliasDomains" type="text" value="${settings.aliasDomains.join(", ")}" placeholder="mail.example.com" autocapitalize="none" spellcheck="false" />
<p class="help">${t("set.aliasDomainsHelp")} <a href="/connection#cloudflare">${t("settings.setupCloudflareLink")} <span class="arrow" aria-hidden="true">→</span></a></p>

<label for="defaultDestination">${t("settings.destination")}</label>
<input id="defaultDestination" name="defaultDestination" type="email" value="${settings.defaultDestination}" placeholder="you@gmail.com" />
<p class="help">${t("settings.destinationHelp")}</p>

<label for="forwardMethod">${t("settings.forwardMethod")}</label>
<select id="forwardMethod" name="forwardMethod">
${FORWARD_METHODS.map((method) => html`<option value="${method}" ${settings.forwardMethod === method ? "selected" : ""}>${t(`forwardMethod.${method}`)}</option>`)}
</select>
<p class="help">${t("settings.forwardMethodHelp")}</p>
<p class="notice" data-direct-note${settings.forwardMethod === "direct" ? "" : html` hidden`}>${t("settings.forwardMethodDirectNote")}</p>

${checkbox("createAliasesFromMail", settings.createAliasesFromMail, t("settings.createFromMail"), t("settings.createFromMailHelp"))}
${settings.aliasDomains.length > 1
	? html`<fieldset class="domain-list"><legend class="help">${t("settings.createFromMailDomains")}</legend>
${settings.aliasDomains.map((domain) => html`<label class="check"><input type="hidden" name="fromMailShown:${domain}" value="1" /><input type="checkbox" name="fromMail:${domain}" value="1" ${settings.aliasesFromMailOff.includes(domain) ? "" : "checked"} /><span><code>${domain}</code></span></label>`)}
</fieldset>`
	: ""}
<label for="newAliasesPerDay">${t("settings.newAliasesPerDay")}</label>
<input id="newAliasesPerDay" name="newAliasesPerDay" type="number" min="0" max="${MAX_NEW_ALIASES_SETTING}" value="${String(settings.newAliasesPerDay)}" />
<label for="newAliasesPerSender">${t("settings.newAliasesPerSender")}</label>
<input id="newAliasesPerSender" name="newAliasesPerSender" type="number" min="0" max="${MAX_NEW_ALIASES_SETTING}" value="${String(settings.newAliasesPerSender)}" />
<p class="help">${t("settings.newAliasesHelp")}</p>
${checkbox("autoForwardNewAliases", settings.autoForwardNewAliases, t("settings.autoForward"), t("settings.autoForwardHelp"))}
<p class="help mt12"><a href="/onboarding">${t("onb.rerunLink")} <span class="arrow" aria-hidden="true">→</span></a></p>
</section>

<section id="forwarding">
<h2>${t("settings.section")}</h2>
<label for="senderFormat">${t("settings.senderFormat")}</label>
<select id="senderFormat" name="senderFormat">
${SENDER_FORMATS.map(
	(format) => html`<option value="${format.value}" ${settings.senderFormat === format.value ? "selected" : ""}>${format.value === "NO_NAME" ? t("settings.noName") : format.label}</option>`,
)}
</select>
<p class="help">${t("settings.senderFormatHelp")}</p>

<label for="defaultFromName">${t("settings.defaultFromName")}</label>
<input id="defaultFromName" name="defaultFromName" type="text" maxlength="100" value="${settings.defaultFromName}" />
<p class="help">${t("settings.defaultFromNameHelp")}</p>

<label for="defaultEmailSubject">${t("settings.defaultEmailSubject")}</label>
<input id="defaultEmailSubject" name="defaultEmailSubject" type="text" maxlength="200" value="${settings.defaultEmailSubject}" />
<p class="help">${t("settings.defaultEmailSubjectHelp")}</p>

${checkbox("reverseAliasReplacement", settings.reverseAliasReplacement, t("settings.replacement"), t("settings.replacementHelp"))}
${checkbox("includeSenderInReverseAlias", settings.includeSenderInReverseAlias, t("settings.includeSender"), t("settings.includeSenderHelp"))}
${checkbox("sendAutoReplies", settings.sendAutoReplies, t("settings.autoReplies"), t("settings.autoRepliesHelp"))}
${checkbox("removeTrackers", settings.removeTrackers, t("settings.trackers"), t("settings.trackersHelp"))}
<label for="webhooksPerMinute">${t("settings.webhooksPerMinute")}</label>
<input id="webhooksPerMinute" name="webhooksPerMinute" type="number" min="0" max="${MAX_WEBHOOKS_PER_MINUTE_SETTING}" value="${String(settings.webhooksPerMinute)}" />
<p class="help">${t("settings.webhooksPerMinuteHelp")}</p>
<label for="bannerLocation">${t("settings.bannerLocation")}</label>
<select id="bannerLocation" name="bannerLocation">
${BANNER_LOCATIONS.map((loc) => html`<option value="${loc}" ${settings.bannerLocation === loc ? "selected" : ""}>${t(`bannerLoc.${loc}`)}</option>`)}
</select>
<p class="help">${t("settings.bannerHelp")}</p>

<label for="spamWarningBehaviour">${t("settings.spamWarning")}</label>
<select id="spamWarningBehaviour" name="spamWarningBehaviour">
${SPAM_WARNING_BEHAVIOURS.map((mode) => html`<option value="${mode}" ${settings.spamWarningBehaviour === mode ? "selected" : ""}>${t(`spamWarn.${mode}`)}</option>`)}
</select>

<label for="randomAliasFormat">${t("set.randomFormat")}</label>
<select id="randomAliasFormat" name="randomAliasFormat">
${RANDOM_ALIAS_FORMATS.map((format) => html`<option value="${format}" ${settings.randomAliasFormat === format ? "selected" : ""}>${t(`set.format.${format}`)}</option>`)}
</select>

<label for="aliasSeparator">${t("settings.aliasSeparator")}</label>
<select id="aliasSeparator" name="aliasSeparator">
${ALIAS_SEPARATORS.map((sep) => html`<option value="${sep}" ${settings.aliasSeparator === sep ? "selected" : ""}><code>${sep}</code></option>`)}
</select>
</section>

<section id="unsubscribe">
<h2>${t("settings.unsubscribe")}</h2>
<label for="unsubscribeBehavior" class="sr">${t("settings.unsubscribe")}</label>
<select id="unsubscribeBehavior" name="unsubscribeBehavior">
${UNSUBSCRIBE_BEHAVIORS.map((behavior) => html`<option value="${behavior}" ${settings.unsubscribeBehavior === behavior ? "selected" : ""}>${t(`unsub.${behavior}`)}</option>`)}
</select>
<p class="help">${t("settings.unsubscribeHelp")}<br />
${UNSUBSCRIBE_BEHAVIORS.map((behavior) => html`<b>${t(`unsub.${behavior}`)}:</b> ${t(`unsub.${behavior}.help`)}<br />`)}</p>

<label for="unsubscribeFallback">${t("settings.unsubFallback")}</label>
<select id="unsubscribeFallback" name="unsubscribeFallback">
${UNSUBSCRIBE_FALLBACKS.map((fallback) => html`<option value="${fallback}" ${settings.unsubscribeFallback === fallback ? "selected" : ""}>${t(`unsubFallback.${fallback}`)}</option>`)}
</select>
<p class="help">${t("settings.unsubFallbackHelp")}</p>

<label for="unsubscribeRedirect">${t("settings.unsubRedirect")}</label>
<input id="unsubscribeRedirect" name="unsubscribeRedirect" type="email" value="${settings.unsubscribeRedirect}" placeholder="newsletters@example.com" autocapitalize="none" spellcheck="false" />
<p class="help">${t("settings.unsubRedirectHelp")}</p>

${settings.aliasDomains.length
	? html`<h3>${t("settings.unsubDomains")}</h3>
<p class="help">${t("settings.unsubDomainsHelp")}</p>
<div class="table-wrap"><table class="rt"><thead><tr><th>${t("settings.unsubColDomain")}</th><th>${t("settings.unsubscribe")}</th><th>${t("settings.unsubFallback")}</th><th>${t("settings.unsubRedirect")}</th></tr></thead><tbody>
${settings.aliasDomains.map((domain) => {
	const rule = Object.hasOwn(settings.unsubscribeDomains, domain) ? settings.unsubscribeDomains[domain] : undefined;
	return html`<tr>
<td data-label="${t("settings.unsubColDomain")}"><code>${domain}</code></td>
<td data-label="${t("settings.unsubscribe")}"><select name="unsubscribeBehavior:${domain}" aria-label="${t("settings.unsubscribe")} (${domain})"><option value="">${t("settings.unsubUseGeneral")}</option>
${UNSUBSCRIBE_BEHAVIORS.map((behavior) => html`<option value="${behavior}" ${rule?.behavior === behavior ? "selected" : ""}>${t(`unsub.${behavior}`)}</option>`)}</select></td>
<td data-label="${t("settings.unsubFallback")}"><select name="unsubscribeFallback:${domain}" aria-label="${t("settings.unsubFallback")} (${domain})"><option value="">${t("settings.unsubUseGeneral")}</option>
${UNSUBSCRIBE_FALLBACKS.map((fallback) => html`<option value="${fallback}" ${rule?.fallback === fallback ? "selected" : ""}>${t(`unsubFallback.${fallback}`)}</option>`)}</select></td>
<td data-label="${t("settings.unsubRedirect")}"><input name="unsubscribeRedirect:${domain}" type="email" value="${rule?.redirect ?? ""}" placeholder="${settings.unsubscribeRedirect || t("settings.unsubUseGeneral")}" aria-label="${t("settings.unsubRedirect")} (${domain})" autocapitalize="none" spellcheck="false" /></td>
</tr>`;
})}
</tbody></table></div>`
	: ""}
</section>

<section id="clients">
<h2>${t("set.clients")}</h2>
<p class="help">${t("set.clientsHelp")} <a href="/api-keys">${t("nav.apiKeys")} <span class="arrow" aria-hidden="true">→</span></a></p>
${checkbox("simpleloginApi", settings.simpleloginApi, t("set.simpleloginApi"), t("set.simpleloginApiHelp", { url: origin }))}
${checkbox("addyApi", settings.addyApi, t("set.addyApi"), t("set.addyApiHelp", { url: origin }))}
${checkbox("mcpServer", settings.mcpServer, t("set.mcpServer"), t("set.mcpServerHelp", { url: `${origin}/mcp` }))}
${checkbox("appSettings", settings.appSettings, t("set.appSettings"), t("set.appSettingsHelp"))}
${checkbox("appSensitive", settings.appSensitive, t("set.appSensitive"), t("set.appSensitiveHelp"))}
</section>

<section id="language-settings">
<h2>${t("settings.display")}</h2>
<label for="uiTheme">${t("theme.label")}</label>
<select id="uiTheme" name="uiTheme">
${THEMES.map((mode) => html`<option value="${mode}" ${(t.theme ?? "system") === mode ? "selected" : ""}>${t(`theme.${mode}`)}</option>`)}
</select>
<p class="help">${t("theme.help")}</p>

<label for="uiLocale">${t("set.uiLanguage")}</label>
<select id="uiLocale" name="uiLocale">
${LOCALE_LIST.map((locale) => html`<option value="${locale}" lang="${locale}" ${t.locale === locale ? "selected" : ""}>${LOCALE_NAMES[locale]}</option>`)}
</select>
<p class="help">${t("set.uiLanguageHelp")}</p>

<label for="language">${t("settings.mailLanguage")}</label>
<select id="language" name="language">
${LOCALE_LIST.map((locale) => html`<option value="${locale}" lang="${locale}" ${settings.language === locale ? "selected" : ""}>${LOCALE_NAMES[locale]}</option>`)}
</select>

<noscript><p><button class="primary">${t("settings.saveButton")}</button></p></noscript>
</section>
</form>
</main>`,
		{ t, nav: true, current: "/settings", path: "/settings" },
	);
}

export function mailboxSettingsPage(t: Translate, input: { settings: Settings; notice?: Notice }): Html {
	const { settings, notice } = input;
	return page(
		t("nav.tab.mailbox"),
		html`<main>
${settingsSubnav(t, "/settings/mailbox")}
${noticeBox(notice)}
<nav class="jump" aria-label="${t("nav.tab.mailbox")}">
<a href="#mailbox-settings">${t("mb.title")}</a><a href="#mailbox-storage">${t("mb.storageTitle")}</a><a href="#mail-protocols">${t("proto.title")}</a>
</nav>
<form class="sections" method="post" action="/settings/mailbox" data-autosave data-msg-failed="${t("link.error")}">
<section id="mailbox-settings">
<h2>${t("mb.title")}</h2>
<p class="help">${t("mb.settingsHelp")}</p>
<input type="hidden" name="mailboxSettingsShown" value="1" />
${checkbox("mailboxEnabled", settings.mailboxEnabled, t("mb.enable"), t("mb.enableHelp"))}
${checkbox("storeFailed", settings.storeFailed, t("mb.storeFailed"), t("mb.storeFailedHelp"))}
${checkbox("storeSkippedAliasOff", settings.storeSkippedAliasOff, t("mb.storeSkippedAliasOff"), "")}
${checkbox("storeSkippedPromotions", settings.storeSkippedPromotions, t("mb.storeSkippedPromotions"), "")}
${checkbox("storeSkippedRuleBlock", settings.storeSkippedRuleBlock, t("mb.storeSkippedRuleBlock"), "")}
${checkbox("storeSkippedBlockedSender", settings.storeSkippedBlockedSender, t("mb.storeSkippedBlockedSender"), "")}
${checkbox("storeSkippedUnknownAlias", settings.storeSkippedUnknownAlias, t("mb.storeSkippedUnknownAlias"), t("mb.storeSkippedUnknownAliasHelp"))}
${checkbox("storeForwardedCopy", settings.storeForwardedCopy, t("mb.storeForwardedCopy"), t("mb.storeForwardedCopyHelp"))}
${checkbox("storeSentCopy", settings.storeSentCopy, t("mb.storeSentCopy"), "")}
${checkbox("mailboxMailflareIntegration", settings.mailboxMailflareIntegration, t("mb.mailflareIntegration"), "")}
</section>

<section id="mailbox-storage">
<h2>${t("mb.storageTitle")}</h2>
<p class="help"><a href="/connection#storage">${t("mb.storageConnLink")} <span class="arrow" aria-hidden="true">→</span></a></p>
<label for="mailboxStorageBackend">${t("mb.storageBackend")}</label>
<select id="mailboxStorageBackend" name="mailboxStorageBackend">
${STORAGE_BACKENDS.map((b) => html`<option value="${b}" ${settings.mailboxStorageBackend === b ? "selected" : ""}>${t(`mb.backend.${b}`)}</option>`)}
</select>

<label for="mailboxRetentionDays">${t("mb.retentionDays")}</label>
<input id="mailboxRetentionDays" name="mailboxRetentionDays" type="number" min="0" max="3650" value="${String(settings.mailboxRetentionDays)}" />
<p class="help">${t("mb.retentionHelp")}</p>

<label for="mailboxMaxMessageKb">${t("mb.maxMessageKb")}</label>
<input id="mailboxMaxMessageKb" name="mailboxMaxMessageKb" type="number" min="64" max="25600" value="${String(settings.mailboxMaxMessageKb)}" />

<label for="mailboxQuotaMb">${t("mb.quotaMb")}</label>
<input id="mailboxQuotaMb" name="mailboxQuotaMb" type="number" min="10" max="102400" value="${String(settings.mailboxQuotaMb)}" />

<label for="mailboxQuotaPolicy">${t("mb.quotaPolicy")}</label>
<select id="mailboxQuotaPolicy" name="mailboxQuotaPolicy">
${QUOTA_POLICIES.map((p) => html`<option value="${p}" ${settings.mailboxQuotaPolicy === p ? "selected" : ""}>${t(`mb.quota.${p}`)}</option>`)}
</select>
</section>

<section id="mail-protocols">
<h2>${t("proto.title")}</h2>
<p class="help">${t("proto.help")} <a href="/api-keys#mail-passwords">${t("proto.managePasswords")} <span class="arrow" aria-hidden="true">→</span></a></p>
${checkbox("imapEnabled", settings.imapEnabled, t("proto.imapEnable"), t("proto.imapHelp"))}
${checkbox("pop3Enabled", settings.pop3Enabled, t("proto.pop3Enable"), t("proto.pop3Help"))}
<fieldset class="domain-list"><legend class="help">${t("proto.pop3Folders")}</legend>
${MAILBOX_FOLDERS.map((f) => html`<label class="check"><input type="checkbox" name="pop3Folder:${f}" value="1" ${settings.pop3Folders.includes(f) ? "checked" : ""} /><span>${t(`mb.folder.${f}`)}</span></label>`)}
</fieldset>
<label for="pop3DeleteAction">${t("proto.pop3Delete")}</label>
<select id="pop3DeleteAction" name="pop3DeleteAction">
${POP3_DELETE_ACTIONS.map((a) => html`<option value="${a}" ${settings.pop3DeleteAction === a ? "selected" : ""}>${t(`proto.pop3Del.${a}`)}</option>`)}
</select>
${checkbox("smtpEnabled", settings.smtpEnabled, t("proto.smtpEnable"), t("proto.smtpHelp"))}
<label for="smtpFromPolicy">${t("proto.smtpFromPolicy")}</label>
<select id="smtpFromPolicy" name="smtpFromPolicy">
${SMTP_FROM_POLICIES.map((p) => html`<option value="${p}" ${settings.smtpFromPolicy === p ? "selected" : ""}>${t(`proto.smtpFrom.${p}`)}</option>`)}
</select>
<label for="smtpRateLimitPerHour">${t("proto.smtpRateLimit")}</label>
<input id="smtpRateLimitPerHour" name="smtpRateLimitPerHour" type="number" min="1" max="1000" value="${String(settings.smtpRateLimitPerHour)}" />
<noscript><p><button class="primary">${t("settings.saveButton")}</button></p></noscript>
</section>
</form>
</main>`,
		{ t, nav: true, current: "/settings/mailbox", path: "/settings/mailbox" },
	);
}

/** What the Cloudflare token needs, as the token form names it, with the scope each one is granted on. */
export function aiSettingsPage(t: Translate, input: { enabled: boolean; keepDays: number; instructions: string; memory: boolean; memories: Memory[]; options: AiOptions; fixed: Set<string>; notice?: Notice }): Html {
	const { enabled, keepDays, instructions, memory, memories, options, fixed, notice } = input;
	const off = (key: string) => (fixed.has(key) ? "disabled" : "");
	const fixedNote = (key: string) => (fixed.has(key) ? html`<p class="help">${t("conn.fixed")}</p>` : "");
	const group = (providers: string, body: Html) => html`<fieldset class="plain" data-ai-for="${providers}"${providers.split(" ").includes(options.provider) ? "" : html` hidden disabled`}>${body}</fieldset>`;
	return page(
		t("ai.title"),
		html`<main>
${settingsSubnav(t, "/settings/ai")}
${noticeBox(notice)}
<section>
<h2>${t("ai.title")}</h2>
${noticeBox({ text: options.problem ?? "", bad: true })}
<form method="post" action="/settings/ai"${options.apiKey ? html` data-reauth` : html` data-reauth="aiProvider aiBaseUrl"`}>
${checkbox("aiAssistant", enabled, t("ai.enable"), t("ai.enableHelp"))}
<p class="notice">${t("ai.privacy")}</p>
<label for="aiProvider">${t("ai.provider")}</label>
<select id="aiProvider" name="aiProvider" ${off("aiProvider")}>
${AI_PROVIDERS.map((provider) => html`<option value="${provider}" ${options.provider === provider ? "selected" : ""}>${t(`ai.provider.${provider}`)}</option>`)}
</select>${fixedNote("aiProvider")}
${group("cloudflare", html`<label for="aiGateway">${t("ai.gateway")}</label>
<input id="aiGateway" name="aiGateway" type="text" value="${options.gateway}" placeholder="${DEFAULT_GATEWAY}" maxlength="64" autocapitalize="none" spellcheck="false" ${off("aiGateway")} />
<p class="help">${t("ai.gatewayHelp")}</p>${fixedNote("aiGateway")}`)}
${group("openai anthropic", html`<label for="aiBaseUrl">${t("ai.baseUrl")}</label>
<input id="aiBaseUrl" name="aiBaseUrl" type="url" value="${options.baseUrl}" placeholder="https://api.example.com/v1" autocapitalize="none" spellcheck="false" ${off("aiBaseUrl")} />
<p class="help">${t("ai.baseUrlHelp")}</p>${fixedNote("aiBaseUrl")}
<label for="aiApiKey">${t("ai.apiKey")} ${options.apiKey ? html`<span class="pill ok">${t("conn.isSet")}</span>` : html`<span class="pill bad">${t("conn.notSet")}</span>`}</label>
<input id="aiApiKey" name="aiApiKey" type="password" autocomplete="off"${options.apiKey ? html` data-stored="1"` : ""} placeholder="${options.apiKey ? t("conn.keepCurrent") : ""}" ${off("aiApiKey")} />
<p class="help">${t("ai.apiKeyHelp")}</p>${fixedNote("aiApiKey")}`)}
<label for="aiModel">${t("ai.model")}</label>
<div class="row"><input id="aiModel" name="aiModel" type="text" value="${options.defaultModel ? "" : options.model}" placeholder="${options.provider === "cloudflare" ? DEFAULT_CLOUDFLARE_MODEL : ""}" maxlength="200" list="aiModels" autocomplete="off" autocapitalize="none" spellcheck="false" ${off("aiModel")} />
<button type="button" data-find-models hidden ${off("aiModel")}>${t("ai.find")}</button></div>
<datalist id="aiModels"></datalist>
<p class="help" role="status" data-models data-default="${DEFAULT_CLOUDFLARE_MODEL}" data-msg-busy="${t("ai.working")}" data-msg-found="${t("ai.found")}" data-msg-none="${t("ai.foundNone")}" data-msg-failed="${t("ai.foundNone")}" data-msg-context="${t("ai.infoContext")}" data-msg-price="${t("ai.infoPrice")}" data-msg-effort="${t("ai.infoEffort")}" data-msg-no-tools="${t("ai.infoNoTools")}" hidden></p>
<p class="help" data-model-info hidden></p>
<p class="help">${t("ai.modelHelp", { model: DEFAULT_CLOUDFLARE_MODEL })}</p>${fixedNote("aiModel")}
<label for="aiEffort">${t("ai.effort")}</label>
<select id="aiEffort" name="aiEffort" ${off("aiEffort")}>
<option value="">${t("ai.effort.default")}</option>
${AI_EFFORTS.map((effort) => html`<option value="${effort}" ${options.effort === effort ? "selected" : ""}>${t(`ai.effort.${effort}`)}</option>`)}
</select>
<p class="help">${t("ai.effortHelp")}</p>${fixedNote("aiEffort")}
<label for="aiMaxTokens">${t("ai.maxTokens")}</label>
<input id="aiMaxTokens" name="aiMaxTokens" type="number" min="${String(AI_MAX_TOKENS_RANGE.min)}" max="${String(AI_MAX_TOKENS_RANGE.max)}" value="${String(options.maxTokens ?? "")}" ${off("aiMaxTokens")} />
<p class="help">${t("ai.maxTokensHelp")}</p>${fixedNote("aiMaxTokens")}
<label for="aiTimeout">${t("ai.timeout")}</label>
<input id="aiTimeout" name="aiTimeout" type="number" min="${String(AI_TIMEOUT_RANGE.min)}" max="${String(AI_TIMEOUT_RANGE.max)}" value="${String(options.timeout ?? "")}" placeholder="${String(DEFAULT_AI_TIMEOUT)}" ${off("aiTimeout")} />
<p class="help">${t("ai.timeoutHelp", { seconds: String(DEFAULT_AI_TIMEOUT) })}</p>${fixedNote("aiTimeout")}
<label for="aiInstructions">${t("ai.instructions")}</label>
<textarea id="aiInstructions" name="aiInstructions" rows="5" maxlength="${String(MAX_AI_INSTRUCTIONS)}" placeholder="${t("ai.instructionsExample")}">${instructions}</textarea>
<p class="help">${t("ai.instructionsHelp")}</p>
${checkbox("aiMemory", memory, t("ai.memory"), t("ai.memoryHelp"))}
<label for="aiChatRetentionDays">${t("ai.keepDays")}</label>
<input id="aiChatRetentionDays" name="aiChatRetentionDays" type="number" min="0" max="3650" value="${String(keepDays)}" required />
<p class="help">${t("ai.keepDaysHelp")}</p>
<p><button class="primary">${t("settings.saveButton")}</button></p>
${errorBox(t)}
</form>
<form method="post" action="/settings/ai/test"><button>${t("ai.test")}</button></form>
</section>
${memory || memories.length ? html`<section>
<h2>${t("ai.memories")}</h2>
${memory ? "" : html`<p class="notice">${t("ai.memoriesOff")}</p>`}
${memories.length === 0
	? html`<p class="muted">${t("ai.memoriesEmpty")}</p>`
	: html`<div class="table-wrap"><table class="rt"><thead><tr><th>${t("dash.colNote")}</th><th>${t("bl.colAdded")}</th><th></th></tr></thead><tbody>
${memories.map(
	({ id, content, created_at }) => html`<tr><td data-label="${t("dash.colNote")}" dir="auto">${content}</td><td data-label="${t("bl.colAdded")}">${timeTag(created_at, t.locale)}</td>
<td data-label=""><form class="inline" method="post" action="/settings/ai/memory/${String(id)}/delete"><button class="danger" aria-label="${t("bulk.delete")}: ${content}">${t("bulk.delete")}</button></form></td></tr>`,
)}
</tbody></table></div>
${memories.length > 1 ? html`<form method="post" action="/settings/ai/memory/clear" data-confirm="${t("ai.memoryConfirmAll")}"><button class="danger">${t("ai.memoryForgetAll")}</button></form>` : ""}`}
</section>` : ""}
</main>`,
		{ t, nav: true, script: true, current: "/settings/ai", path: "/settings/ai" },
	);
}

const TOKEN_PERMISSIONS: ["zone" | "account", string, string, MessageKey?][] = [
	["zone", "Zone", "Read"],
	["zone", "Zone Settings", "Edit"],
	["zone", "DNS", "Edit"],
	["zone", "Email Routing Rules", "Edit"],
	["account", "Email Sending", "Edit"],
	// Only for the optional openpgpkey.<domain> host (WKD).
	["account", "Workers Scripts", "Edit", "cf.forWkd"],
];

export { OPENPGP_BROWSER };

/**
 * Makes a key pair in the browser for the form it sits in: the public key goes into its key field,
 * the private key is saved as a file and is never sent. Shown only once the page script runs.
 */
function keyGenerator(t: Translate, email?: string): Html {
	return html`<div class="mt12" data-pgp-gen hidden>
<label for="pgpPassphrase">${t("pgp.genPassphrase")}</label>
<input id="pgpPassphrase" type="password" autocomplete="new-password" data-pgp-passphrase />
<p class="help">${t("pgp.genHelp")}</p>
<button type="button" data-pgp-generate="${OPENPGP_BROWSER}" data-email="${email ?? ""}" data-msg-done="${t("pgp.genDone")}" data-msg-failed="${t("pgp.genFailed")}">${t("pgp.generate")}</button>
</div>`;
}

/** The fields of each provider that needs more than a key; the chosen one's are shown. */
function providerFields(t: Translate, options: OutboundOptions, provider: OutboundProvider, fixed: boolean): Html {
	const group = (name: OutboundProvider, body: (off: string) => Html) => {
		const active = provider === name;
		const off = fixed || !active ? "disabled" : "";
		return html`<div class="provider-fields" data-provider="${name}"${fixed ? html` data-fixed="1"` : ""}${active ? "" : html` hidden`}>${body(off)}</div>`;
	};
	const input = (name: keyof OutboundOptions, label: string, help: string, off: string, attrs = "") => html`
<label for="${name}">${label}</label>
<input id="${name}" name="${name}" type="text" value="${String(options[name])}" autocapitalize="none" spellcheck="false" ${raw(attrs)} ${off} />
${help ? html`<p class="help">${help}</p>` : ""}`;
	return html`${group(
	"smtp",
	(off) => html`${input("smtpHost", t("conn.smtpHost"), "", off, 'placeholder="smtp.example.com"')}
<label for="smtpPortField">${t("conn.smtpPort")}</label>
<div class="row"><input id="smtpPortField" name="smtpPort" type="number" min="1" max="65535" value="${String(options.smtpPort)}" ${off} />
<select name="smtpSecurity" aria-label="${t("conn.smtpSecurity")}" ${off}>
<option value="starttls" ${options.smtpSecurity === "starttls" ? "selected" : ""}>STARTTLS (587)</option>
<option value="tls" ${options.smtpSecurity === "tls" ? "selected" : ""}>TLS (465)</option></select></div>
<p class="help">${t("conn.smtpPortHelp")}</p>
${input("smtpUsername", t("conn.smtpUsername"), t("conn.smtpUsernameHelp"), off, 'autocomplete="off"')}`,
)}
${group(
	"mailgun",
	(off) => html`<label for="mailgunRegion">${t("conn.mailgunRegion")}</label>
<select id="mailgunRegion" name="mailgunRegion" ${off}><option value="us" ${options.mailgunRegion === "us" ? "selected" : ""}>US</option><option value="eu" ${options.mailgunRegion === "eu" ? "selected" : ""}>EU</option></select>
<p class="help">${t("conn.mailgunHelp")}</p>`,
)}
${group("mailbaby", (off) => input("mailbabyOrderId", t("conn.mailbabyOrder"), t("conn.mailbabyOrderHelp"), off, 'inputmode="numeric" pattern="[1-9][0-9]{0,14}" maxlength="15" placeholder="12345"'))}
${group("ses", (off) => html`${input("sesRegion", t("conn.sesRegion"), "", off, 'placeholder="us-east-1"')}${input("sesAccessKeyId", t("conn.sesAccessKey"), t("conn.sesHelp"), off, 'autocomplete="off"')}`)}
${group(
	"custom",
	(off) => html`${input("customUrl", t("conn.customUrl"), "", off, 'placeholder="https://api.example.com/send"')}
<label for="customHeaders">${t("conn.customHeaders")}</label>
<textarea id="customHeaders" name="customHeaders" rows="3" spellcheck="false" class="mono" ${off}>${options.customHeaders}</textarea>
<label for="customBody">${t("conn.customBody")}</label>
<textarea id="customBody" name="customBody" rows="6" spellcheck="false" class="mono" ${off}>${options.customBody}</textarea>
<p class="help">${t("conn.customHelp")}<br /><code>{{from}} {{from_name}} {{from_header}} {{to}} {{reply_to}} {{subject}} {{text}} {{html}} {{headers}} {{attachments}} {{raw}} {{message_id}} {{api_key}}</code></p>
${input("customIdPath", t("conn.customIdPath"), t("conn.customIdPathHelp"), off, 'placeholder="id"')}`,
)}`;
}

export function connectionPage(
	t: Translate,
	input: {
		values: { mailflareUrl: string; publicUrl: string; outboundProvider: OutboundProvider; workersPlan: WorkersPlan; outboundOptions: OutboundOptions; mailboxS3?: S3Options };
		hasOutboundKey: boolean;
		hasApiKey: boolean;
		hasWebhookSecret: boolean;
		hasS3Secret?: boolean;
		hasR2?: boolean;
		mailflare: boolean;
		fixed: Set<string>;
		webhookUrl: string;
		missing: MessageKey[];
		cloudflare: { hasToken: boolean; workerName: string; domains: string[]; setup?: DomainSetup[] };
		notice?: Notice;
	},
): Html {
	const { values, hasOutboundKey, hasApiKey, hasWebhookSecret, hasS3Secret = false, hasR2 = false, mailflare, fixed, webhookUrl, missing, cloudflare, notice } = input;
	const s3 = values.mailboxS3 ?? { endpoint: "", bucket: "", region: "auto", accessKeyId: "", secretAccessKey: "", pathStyle: true, prefix: "aliasflare/" };
	const fixedNote = (key: string) => (fixed.has(key) ? html`<p class="help">${t("conn.fixed")}</p>` : "");
	const disabled = (key: string) => (fixed.has(key) ? "disabled" : "");
	const secretField = (key: string, label: string, isSet: boolean, help: string | Html) => html`
<label for="${key}">${label} ${isSet ? html`<span class="pill ok">${t("conn.isSet")}</span>` : html`<span class="pill bad">${t("conn.notSet")}</span>`}</label>
<input id="${key}" name="${key}" type="password" autocomplete="off" placeholder="${isSet ? t("conn.keepCurrent") : ""}" ${disabled(key)} />
<p class="help">${help}</p>${fixedNote(key)}`;
	const example = cloudflare.domains[0] ?? "example.com";
	return page(
		t("conn.title"),
		html`<main>
${settingsSubnav(t, "/connection")}
${noticeBox(notice)}
<nav class="jump" aria-label="${t("conn.title")}">
<a href="#cloudflare">${t("cf.title")}</a><a href="#sending">${t("conn.sendingTitle")}</a><a href="#mailflare">${t("conn.mailflareTitle")}</a><a href="#storage">${t("conn.storageTitle")}</a><a href="#public-url">${t("conn.publicUrl")}</a>
</nav>
<section id="cloudflare">
<h2>${t("cf.title")} ${missing.length ? html`<span class="pill bad">${t("conn.incomplete")}</span>` : html`<span class="pill ok">${t("conn.ready")}</span>`}</h2>
<p class="help">${t("cf.help")}</p>
<p class="notice">${t("cf.warnMx")}</p>
${cloudflare.setup
	? cloudflare.setup.map(
			(result) => html`<h3><code>${result.domain}</code></h3><ul class="results">${result.steps.map(
				(step) => html`<li><span class="pill ${step.ok ? "ok" : "bad"}">${step.ok ? "✓" : "✕"}</span> <b>${t(`cf.step.${step.step}`)}</b> <span class="muted">${step.detail}</span></li>`,
			)}</ul>`,
		)
	: ""}
<form method="post" action="/connection/cloudflare" data-busy${cloudflare.hasToken ? html` data-reauth` : ""}>
${errorBox(t)}
${cloudflare.domains.length
	? html`<fieldset><legend>${t("cf.domains")}</legend>
${cloudflare.domains.map(
			(domain) => html`<label class="check"><input type="checkbox" name="domains" value="${domain}" checked /> <code>${domain}</code> <span class="muted"><span class="arrow" aria-hidden="true">→</span> ${t("cf.reverseIs", { reverse: reverseDomainFor(domain) })}</span></label>`,
		)}
</fieldset>
<label for="cfAddDomains">${t("cf.domainsInput")}</label>
<input id="cfAddDomains" name="aliasDomains" type="text" placeholder="another.example.com" autocapitalize="none" spellcheck="false" />
<p class="help">${t("cf.domainsInputHelp")}</p>`
	: html`<label for="cfAddDomains">${t("cf.domainsInput")}</label>
<input id="cfAddDomains" name="aliasDomains" type="text" placeholder="a.com, b.net" autocapitalize="none" spellcheck="false" required />
<p class="help">${t("cf.domainsInputHelp")}</p>`}
${secretField("cloudflareApiToken", t("cf.token"), cloudflare.hasToken, t("cf.tokenHelp"))}
<ul class="perms">${TOKEN_PERMISSIONS.map(
	([scope, name, level, note]) => html`<li><span class="pill scope ${scope}">${t(scope === "zone" ? "cf.scopeZone" : "cf.scopeAccount")}</span><span class="perm-name">${name}${note ? html` <span class="muted">${t(note)}</span>` : ""}</span><span class="perm-level">${level}</span></li>`,
)}</ul>
<p class="help">${t("cf.tokenScope")}</p>
${checkbox("replaceCatchAll", false, t("cf.replaceCatchAll"), t("cf.replaceCatchAllHelp"))}
${checkbox("wkdHost", false, t("cf.wkdHost"), t("cf.wkdHostHelp"))}
<label for="workerName">${t("cf.workerName")}</label>
<input id="workerName" name="workerName" type="text" value="${cloudflare.workerName}" autocapitalize="none" spellcheck="false" ${disabled("workerName")} />
<p class="help">${t("cf.workerNameHelp")}</p>${fixedNote("workerName")}
<p><button class="primary">${t("cf.run")}</button></p>
</form>
<details><summary>${t("conn.checklist")}</summary>
<ol class="steps">
<li>${t("conn.step1", { domain: example, worker: cloudflare.workerName })}</li>
<li>${t("conn.step2", { reverse: reverseDomainFor(example), worker: cloudflare.workerName })}</li>
<li>${t("conn.step3", { domain: example, reverse: reverseDomainFor(example) })}</li>
<li>${t("conn.step4")}</li>
</ol>
</details>
</section>
<form method="post" action="/connection" class="sections"${hasOutboundKey || hasApiKey || hasWebhookSecret || hasS3Secret ? html` data-reauth` : html` data-reauth="publicUrl mailflareUrl outboundProvider outboundApiKey smtpHost smtpPort smtpSecurity smtpUsername mailgunRegion sesRegion sesAccessKeyId mailbabyOrderId customUrl customHeaders customBody mailboxS3Endpoint mailboxS3Bucket"`}>
${errorBox(t)}
<section id="sending">
<h2>${t("conn.sendingTitle")}</h2>
<p class="help">${t("conn.sendingHelp")}</p>
<label for="workersPlan">${t("conn.plan")}</label>
<select id="workersPlan" name="workersPlan" ${disabled("workersPlan")}>
${WORKERS_PLANS.map((plan) => html`<option value="${plan}" ${values.workersPlan === plan ? "selected" : ""}>${t(`conn.plan.${plan}`)}</option>`)}
</select>
<p class="help">${t("conn.planHelp")}</p>${fixedNote("workersPlan")}
<p class="notice" data-free-notice${values.workersPlan === "free" && values.outboundProvider === "cloudflare" ? "" : html` hidden`}>${t("conn.freeNeedsProvider")}</p>
<label for="outboundProvider">${t("conn.provider")}</label>
<select id="outboundProvider" name="outboundProvider" ${disabled("outboundProvider")}>
${OUTBOUND_PROVIDERS.map((provider) => html`<option value="${provider}" ${values.outboundProvider === provider ? "selected" : ""}>${t(`conn.provider.${provider}`)}</option>`)}
</select>
<p class="help">${t("conn.providerHelp")}</p>${fixedNote("outboundProvider")}
<p class="notice" data-brevo-notice${values.outboundProvider === "brevo" ? "" : html` hidden`}>${t("conn.brevoLimits")}</p>
${providerFields(t, values.outboundOptions, values.outboundProvider, fixed.has("outboundOptions"))}
<div data-provider-key${values.outboundProvider === "cloudflare" ? html` hidden` : ""}>${secretField("outboundApiKey", t("conn.providerKey"), hasOutboundKey, t("conn.providerKeyHelp"))}</div>
<p><button class="primary">${t("conn.saveButton")}</button></p>
</section>
<section id="mailflare">
<h2>${t("conn.mailflareTitle")} ${mailflare ? html`<span class="pill ok">${t("conn.isSet")}</span>` : html`<span class="pill">${t("conn.notSet")}</span>`}</h2>
<p class="help">${t("conn.mailflareHelp")}</p>
<label for="mailflareUrl">${t("conn.mailflareUrl")}</label>
<input id="mailflareUrl" name="mailflareUrl" type="url" value="${values.mailflareUrl}" placeholder="https://mail.example.com" ${disabled("mailflareUrl")} />
<p class="help">${t("conn.mailflareUrlHelp")}</p>${fixedNote("mailflareUrl")}
${secretField("mailflareApiKey", t("conn.apiKey"), hasApiKey, t("conn.apiKeyHelp"))}
${secretField("webhookSecret", t("conn.webhookSecret"), hasWebhookSecret, html`${t("conn.webhookSecretHelp", { url: webhookUrl })} ${copyButton(t, webhookUrl)}`)}
<p><button class="primary">${t("conn.saveButton")}</button></p>
</section>
<section id="storage">
<h2>${t("conn.storageTitle")} ${hasR2 ? html`<span class="pill ok">R2</span>` : s3.endpoint && s3.bucket && hasS3Secret ? html`<span class="pill ok">S3</span>` : html`<span class="pill">D1</span>`}</h2>
<p class="help">${t("conn.storageHelp")}</p>
<label for="mailboxS3Endpoint">${t("conn.s3Endpoint")}</label>
<input id="mailboxS3Endpoint" name="mailboxS3Endpoint" type="url" value="${s3.endpoint}" placeholder="https://s3.us-west-004.backblazeb2.com" ${disabled("mailboxS3Endpoint")} />
${fixedNote("mailboxS3Endpoint")}
<label for="mailboxS3Bucket">${t("conn.s3Bucket")}</label>
<input id="mailboxS3Bucket" name="mailboxS3Bucket" type="text" value="${s3.bucket}" placeholder="aliasflare-mailbox" ${disabled("mailboxS3Bucket")} />
${fixedNote("mailboxS3Bucket")}
<label for="mailboxS3Region">${t("conn.s3Region")}</label>
<input id="mailboxS3Region" name="mailboxS3Region" type="text" value="${s3.region}" placeholder="auto" ${disabled("mailboxS3Region")} />
${fixedNote("mailboxS3Region")}
<label for="mailboxS3AccessKeyId">${t("conn.s3AccessKey")}</label>
<input id="mailboxS3AccessKeyId" name="mailboxS3AccessKeyId" type="text" value="${s3.accessKeyId}" autocomplete="off" ${disabled("mailboxS3AccessKeyId")} />
${fixedNote("mailboxS3AccessKeyId")}
${secretField("mailboxS3SecretAccessKey", t("conn.s3SecretKey"), hasS3Secret, "")}
<label for="mailboxS3Prefix">${t("conn.s3Prefix")}</label>
<input id="mailboxS3Prefix" name="mailboxS3Prefix" type="text" value="${s3.prefix}" placeholder="aliasflare/" ${disabled("mailboxS3Prefix")} />
${fixedNote("mailboxS3Prefix")}
<input type="hidden" name="mailboxS3PathStyleShown" value="1" />
${checkbox("mailboxS3PathStyle", s3.pathStyle, t("conn.s3PathStyle"), t("conn.s3PathStyleHelp"))}
<p class="row"><button class="primary">${t("conn.saveButton")}</button></p>
</section>
<section id="public-url">
<h2>${t("conn.publicUrl")}</h2>
<input id="publicUrl" name="publicUrl" type="url" value="${values.publicUrl}" placeholder="https://alias.example.com" aria-label="${t("conn.publicUrl")}" ${disabled("publicUrl")} />
<p class="help">${t("conn.publicUrlHelp")}</p>${fixedNote("publicUrl")}
<p><button class="primary">${t("conn.saveButton")}</button></p>
</section>
</form>
</main>`,
		{ t, nav: true, script: true, current: "/connection", path: "/connection" },
	);
}

export type DeviceView = SessionRow & { handle: string; current: boolean; label: string | null };

/** A country code as the reader's language names it ("TW" → "Taiwan"), or the code itself. */
function regionName(code: string, locale: string): string {
	try {
		return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
	} catch {
		return code;
	}
}

export function passkeysPage(t: Translate, input: { passkeys: PasskeyRow[]; devices: DeviceView[]; host: string; recovery: RecoveryState; newRecoveryCode?: string; notice?: Notice }): Html {
	const { passkeys, devices, host, recovery, newRecoveryCode, notice } = input;
	return page(
		t("pk.title"),
		html`<main>
${settingsSubnav(t, "/passkeys")}
${securitySubnav(t, "/passkeys")}
${noticeBox(notice)}
${newRecoveryCode
	? html`<section><h2>${t("pk.recCreatedTitle")}</h2><p class="notice" role="status">${t("pk.recCreated")}</p>
<div class="row mt12"><input type="text" readonly value="${newRecoveryCode}" aria-label="${t("rec.code")}" data-select spellcheck="false" class="mono" />${copyButton(t, newRecoveryCode)}<button type="button" data-download="${`aliasflare · ${host}\n${newRecoveryCode}\n`}" data-filename="aliasflare-recovery-code.txt" hidden>${t("pk.recDownload")}</button></div></section>`
	: ""}
<section>
<h2>${t("pk.title")}</h2>
${passkeys.length === 1 ? html`<p class="notice">${t("pk.onlyOne")} <a href="#add">${t("pk.add")} <span class="arrow" aria-hidden="true">→</span></a></p>` : ""}
<p class="help">${t("pk.hostHelp", { host })}</p>
<div class="table-wrap"><table class="rt"><thead><tr><th>${t("pk.colName")}</th><th>${t("pk.colAdded")}</th><th>${t("pk.colLastUsed")}</th><th></th></tr></thead><tbody>
${passkeys.map(
	(passkey) => html`<tr><td data-label="${t("pk.colName")}"><form class="label-edit" method="post" action="/passkeys/${encodeURIComponent(passkey.id)}/rename">
<input name="name" type="text" value="${passkey.name}" maxlength="60" required aria-label="${t("pk.colName")}: ${passkey.name}" />
<button>${t("common.save")}</button>
</form></td><td data-label="${t("pk.colAdded")}">${timeTag(passkey.created_at, t.locale)}</td>
<td data-label="${t("pk.colLastUsed")}">${timeTag(passkey.last_used_at, t.locale)}</td>
<td data-label="">${passkeys.length > 1
		? html`<form class="inline" method="post" action="/passkeys/${encodeURIComponent(passkey.id)}/delete" data-reauth data-confirm="${t("pk.confirmRemove", { name: passkey.name })}"><button class="danger" aria-label="${t("pk.remove")}: ${passkey.name}">${t("pk.remove")}</button>${errorBox(t)}</form>`
		: html`<span class="muted">${t("pk.last")}</span>`}</td></tr>`,
)}
</tbody></table></div>
</section>
<section id="devices">
<h2>${t("pk.devices")}</h2>
<p class="help">${t("pk.devicesHelp")}</p>
<div class="table-wrap"><table class="rt"><thead><tr><th>${t("pk.colDevice")}</th><th>${t("pk.colWhere")}</th><th>${t("pk.colSignedIn")}</th><th>${t("pk.colActive")}</th><th>${t("pk.colPasskey")}</th><th></th></tr></thead><tbody>
${devices.map(
	(device) => html`<tr><td data-label="${t("pk.colDevice")}"><span class="device">${device.label ?? t("pk.unknownDevice")}${device.current ? html` <span class="pill ok">${t("pk.thisDevice")}</span>` : ""}</span></td>
<td data-label="${t("pk.colWhere")}">${device.country ? regionName(device.country, t.locale) : html`<span class="muted">—</span>`}</td>
<td data-label="${t("pk.colSignedIn")}">${timeTag(device.created_at, t.locale)}</td>
<td data-label="${t("pk.colActive")}">${timeTag(device.last_seen_at, t.locale)}</td>
<td data-label="${t("pk.colPasskey")}">${device.passkey_name}</td>
<td data-label=""><form class="inline" method="post" action="/sessions/${device.handle}/delete"><button class="danger" aria-label="${t("pk.signOut")}: ${device.label ?? t("pk.unknownDevice")}">${t("pk.signOut")}</button></form></td></tr>`,
)}
</tbody></table></div>
${devices.length > 1
	? html`<form method="post" action="/sessions/others/delete" class="mt12"><button class="danger">${t("pk.signOutOthers")}</button></form>`
	: ""}
</section>
<section id="add">
<h2>${t("pk.add")}</h2>
<form data-passkey="add" data-next="/passkeys?notice=notice.passkeyAdded">
<label for="name">${t("pk.name")}</label>
<div class="row"><input id="name" name="name" type="text" value="${t("pk.defaultName")}" maxlength="60" /><button class="primary">${t("setup.button")}</button></div>
<p class="help">${t("pk.addHelp")} ${t("pk.reauthHelp")}</p>
${errorBox(t)}
</form>
</section>
<section id="recovery">
<h2>${t("rec.code")} <span class="pill ${recovery.on ? "ok" : ""}">${t(recovery.on ? "pk.recOn" : "pk.recOff")}</span></h2>
<p class="help">${t("pk.recHelp")}</p>
${recovery.on && !recovery.ready ? html`<p class="notice">${t("pk.recNone")}</p>` : ""}
${recovery.createdAt ? html`<p>${t("pk.colAdded")}: ${timeTag(recovery.createdAt, t.locale)}</p>` : ""}
<div class="row mt12">
<form method="post" action="/recovery-code" data-reauth${recovery.ready ? html` data-confirm="${t("pk.recConfirmNew")}"` : ""}><button class="${recovery.ready ? "" : "primary"}">${t(recovery.on ? "pk.recNew" : "pk.recTurnOn")}</button>${errorBox(t)}</form>
${recovery.on ? html`<form method="post" action="/recovery-code/off" data-reauth data-confirm="${t("pk.recConfirmOff")}"><button class="danger">${t("pk.recTurnOff")}</button>${errorBox(t)}</form>` : ""}
</div>
</section>
<section id="replace">
<h2>${t("pk.replaceTitle")}</h2>
<p class="help">${t("pk.replaceHelp")}</p>
<form data-passkey="replace" data-next="/passkeys?notice=notice.passkeysReplaced" data-confirm="${t("pk.confirmReplace")}">
<label for="replace-name">${t("pk.name")}</label>
<input id="replace-name" name="name" type="text" value="${t("setup.defaultName")}" maxlength="60" />
${checkbox("revoke", false, t("pk.revokeKeys"), t("pk.revokeKeysHelp"))}
<p><button class="danger">${t("pk.replaceTitle")}</button></p>
${errorBox(t)}
</form>
</section>
</main>`,
		{ t, nav: true, script: true, current: "/passkeys", path: "/passkeys" },
	);
}

export function blocklistPage(t: Translate, input: { entries: BlocklistRow[]; notice?: Notice }): Html {
	const { entries, notice } = input;
	return page(
		t("bl.title"),
		html`<main>
${organizeSubnav(t, "/blocklist")}
${noticeBox(notice)}
<section>
<h2>${t("bl.title")}</h2>
<p class="help">${t("bl.help")} ${t("bl.helpMany")}</p>
<form class="row mt12" method="post" action="/blocklist">
<textarea name="value" rows="2" placeholder="${t("bl.placeholder")}" autocapitalize="none" spellcheck="false" required aria-label="${t("bl.colSender")}"></textarea>
<button class="primary">${t("bl.block")}</button>
</form>
${entries.length === 0
	? html`<p class="muted">${t("bl.empty")}</p>`
	: html`<div class="table-wrap"><table class="rt mt12"><thead><tr><th>${t("bl.colSender")}</th><th>${t("bl.colType")}</th><th>${t("bl.colHits")}</th><th>${t("bl.colAdded")}</th><th></th></tr></thead><tbody>
${entries.map(
	(entry) => html`<tr><td data-label="${t("bl.colSender")}"><code>${entry.value}</code></td><td data-label="${t("bl.colType")}">${t(entry.kind === "domain" ? "bl.domain" : "bl.address")}</td>
<td data-label="${t("bl.colHits")}">${entry.hits}</td><td data-label="${t("bl.colAdded")}">${timeTag(entry.created_at, t.locale)}</td>
<td data-label=""><form class="inline" method="post" action="/blocklist/${encodeURIComponent(entry.id)}/delete"><button aria-label="${t("bl.unblock")}: ${entry.value}">${t("bl.unblock")}</button></form></td></tr>`,
)}
</tbody></table></div>`}
</section>
</main>`,
		{ t, nav: true, current: "/blocklist", path: "/blocklist" },
	);
}

export type ContactListState = ContactFilter & { page: number; perPage: number; total: number };

/** The contacts of every alias, to find one or to block, unblock or delete several. */
export function contactsPage(t: Translate, input: { contacts: ListedContact[]; list: ContactListState; notice?: Notice }): Html {
	const { contacts, list, notice } = input;
	const at = (page: number) => {
		const params = new URLSearchParams();
		if (list.query) params.set("q", list.query);
		if (list.blocked) params.set("filter", "blocked");
		if (list.perPage !== DEFAULT_ALIAS_PAGE_SIZE) params.set("per", String(list.perPage));
		if (page > 1) params.set("page", String(page));
		const search = params.toString();
		return search ? `/contacts?${search}` : "/contacts";
	};
	const lastPage = Math.max(1, Math.ceil(list.total / list.perPage));
	const filtered = !!list.query || list.blocked;
	const actions: Record<ContactAction, MessageKey> = { block: "alias.block", unblock: "alias.unblock", delete: "bulk.delete" };
	return page(
		t("alias.contacts"),
		html`<main>
${organizeSubnav(t, "/contacts")}
${noticeBox(notice)}
<section>
<h2>${t("alias.contacts")}</h2>
<p class="help">${t("contacts.help")}</p>
<form class="toolbar" method="get" action="/contacts" role="search">
<input type="search" name="q" value="${list.query}" placeholder="${t("contacts.search")}" aria-label="${t("contacts.search")}" />
<select name="filter" aria-label="${t("dash.filter")}" data-autosubmit>
<option value="">${t("contacts.all")}</option>
<option value="blocked" ${list.blocked ? "selected" : ""}>${t("contacts.blocked")}</option>
</select>
<select name="per" aria-label="${t("dash.perPageLabel")}" data-autosubmit>
${ALIAS_PAGE_SIZES.map((size) => html`<option value="${size}" ${list.perPage === size ? "selected" : ""}>${t("dash.perPage", { count: String(size) })}</option>`)}
</select>
<button>${t("dash.searchButton")}</button>
</form>
<p class="muted">${t("activity.results", { count: String(list.total) })}${filtered ? html` · <a href="/contacts">${t("dash.clear")}</a>` : ""}</p>
${contacts.length === 0
	? html`<p class="muted">${filtered ? t("contacts.noResults") : t("alias.noContacts")}</p>
${list.page > 1 ? pager(t, list.page, Math.max(list.page, lastPage), (page) => at(page >= list.page ? list.page : Math.max(1, Math.min(page, lastPage)))) : ""}`
	: html`${pager(t, list.page, lastPage, at)}
<form id="bulk" class="toolbar bulk" method="post" action="/contacts/bulk" data-bulk data-confirm-delete="${t("contacts.confirmDelete")}" data-none-selected="${t("notice.nothingSelected")}">
<input type="hidden" name="back" value="${at(list.page)}" />
<span class="muted" data-selected-count data-template="${t("bulk.selected", { count: "{count}" })}">${t("bulk.selected", { count: "0" })}</span>
<select name="action" aria-label="${t("bulk.choose")}" required>
<option value="">${t("bulk.choose")}</option>
${CONTACT_ACTIONS.map((action) => html`<option value="${action}">${t(actions[action])}</option>`)}
</select>
<button class="primary">${t("bulk.apply")}</button>
</form>
<div class="table-wrap"><table class="rt compact contacts"><thead><tr><th class="pick"><input type="checkbox" aria-label="${t("bulk.selectAll")}" data-select-all /></th><th>${t("alias.colContact")}</th><th>${t("dash.colAlias")} / ${t("alias.colReverse")}</th><th>${t("alias.colForwarded")}</th><th>${t("alias.colReplied")}</th><th>${t("hist.colLast")}</th></tr></thead><tbody>
${contacts.map((contact) => {
	const reverse = contactReverseAddress(contact);
	return html`<tr>
<td class="pick"><input type="checkbox" form="bulk" name="ids" value="${contact.id}" aria-label="${t("dash.select", { alias: contact.email })}" data-pick /></td>
<td class="k-who">${contact.name ? html`${contact.name}<br />` : ""}${addressCode(contact.email)}${contact.blocked ? html` <span class="pill bad">${t("contacts.blocked")}</span>` : ""}</td>
<td class="k-alias" data-label="${t("dash.colAlias")} / ${t("alias.colReverse")}"><a href="/aliases/${encodeURIComponent(contact.alias_address)}">${addressCode(contact.alias_address)}</a><br /><span class="alias-cell keep">${addressCode(reverse)}${copyButton(t, reverse)}</span></td>
<td class="k-count" data-label="${t("alias.colForwarded")}">${formatNumber(contact.forward_count, t.locale)}</td>
<td class="k-count" data-label="${t("alias.colReplied")}">${formatNumber(contact.reply_count, t.locale)}</td>
<td class="k-last"><time datetime="${isoTime(contact.last_at)}" title="${when(contact.last_at, t.locale)}">${ago(contact.last_at, t.locale)}</time></td>
</tr>`;
})}
</tbody></table></div>
${pager(t, list.page, lastPage, at)}`}
</section>
</main>`,
		{ t, nav: true, current: "/contacts", path: at(list.page) },
	);
}

export function aliasPage(
	t: Translate,
	input: { alias: AliasRow & { recipients?: string | null }; totals: AliasStats; contacts: ContactRow[]; defaultDestination: string; labels?: LabelRow[]; aliasLabels?: string[]; wkd?: Pick<WkdKeyRow, "fingerprint"> | null; /** Mail held back from it (skippedSection). */ skipped?: Html | ""; notice?: Notice },
): Html {
	const { alias, totals, contacts, defaultDestination, notice } = input;
	const wkd = input.wkd ?? null;
	const aliasDomain = alias.address.slice(alias.address.lastIndexOf("@") + 1);
	const labels = input.labels ?? [];
	const chosen = new Set(input.aliasLabels ?? []);
	const base = `/aliases/${encodeURIComponent(alias.address)}`;
	const isDeleted = !!alias.deleted_at;
	const chosenLabels = labels.filter((label) => chosen.has(label.id));
	return page(
		alias.address,
		html`<main>
<p class="m0"><a href="${isDeleted ? "/?filter=deleted" : "/"}">${t("alias.back")}</a></p>
${noticeBox(notice)}
<section>
<h2 class="alias-cell"><code>${alias.address}</code>${copyButton(t, alias.address)}${isDeleted ? html` <span class="pill bad">${t("dash.filter.deleted")}</span>` : ""}</h2>
<p class="help">${alias.mailbox_id ? html`${t("alias.mailbox")} <code>${alias.mailbox_id}</code> · ` : ""}${t(`mode.${alias.forward_mode}`)} · ${t("keys.colCreated")} ${timeTag(alias.created_at, t.locale)}</p>
${isDeleted
	? html`${alias.note ? html`<p><b>${t("alias.note")}:</b> ${alias.note}</p>` : ""}
<div class="row mt12">
<form class="inline" method="post" action="/aliases/bulk"><input type="hidden" name="action" value="restore" /><input type="hidden" name="ids" value="${alias.address}" /><input type="hidden" name="back" value="/" /><button class="primary">${t("bulk.restore")}</button></form>
<form class="inline" method="post" action="/aliases/bulk" data-confirm="${t("bulk.confirmForget")}"><input type="hidden" name="action" value="forget" /><input type="hidden" name="ids" value="${alias.address}" /><input type="hidden" name="back" value="/?filter=deleted" /><button class="danger">${t("bulk.forget")}</button></form>
</div>`
	: html`<form method="post" action="${base}/note" data-autosave data-msg-failed="${t("link.error")}">
<label for="note">${t("alias.note")}</label>
<div class="row"><input id="note" name="note" type="text" value="${alias.note ?? ""}" maxlength="${MAX_NOTE_LENGTH}" placeholder="${t("alias.notePlaceholder")}" /><noscript><button>${t("common.save")}</button></noscript></div>
</form>
<form method="post" action="${base}/contacts">
<label for="email">${t("alias.writeNew")}</label>
<div class="row"><input id="email" name="email" type="email" placeholder="someone@example.com" required /><button class="primary">${t("alias.create")}</button></div>
<p class="help">${t("alias.writeNewHelp", { alias: alias.address })}</p>
</form>`}
</section>
${isDeleted
	? ""
	: html`<section>
<h2>${t("alias.forwarding")}</h2>
<form method="post" action="${base}/destination" data-autosave data-msg-failed="${t("link.error")}">
<input type="hidden" name="back" value="alias" />
<label for="destination">${t("dash.colForwardTo")}</label>
<div class="row"><input id="destination" name="destination" type="email" multiple value="${forwardsTo(alias)}" placeholder="${defaultDestination || t("dash.default")}" aria-describedby="destination-help" /><noscript><button>${t("common.save")}</button></noscript></div>
<p class="help" id="destination-help">${t("alias.forwardToHelp", { count: String(MAX_RECIPIENTS_PER_ALIAS) })}</p>
</form>
<form method="post" action="${base}/mode" data-autosave data-confirm-none="${t("alias.confirmOff")}" data-msg-failed="${t("link.error")}">
<input type="hidden" name="back" value="alias" />
<label for="mode">${t("dash.colMode")}</label>
<div class="row"><select id="mode" name="mode">${FORWARD_MODES.map((mode) => html`<option value="${mode.value}" ${alias.forward_mode === mode.value ? "selected" : ""}>${t(`mode.${mode.value}`)}</option>`)}</select><noscript><button>${t("common.set")}</button></noscript></div>
</form>
</section>`}
<section>
<h2>${t("nav.labels")}</h2>
${isDeleted
	? chosenLabels.length
		? html`<p>${labelChips(chosenLabels)}</p>`
		: html`<p class="muted">${t("labels.empty")}</p>`
	: labels.length
		? html`<form method="post" action="${base}/labels">
<div class="label-picks">${labels.map(
			(label) => html`<label><input type="checkbox" name="labels" value="${label.id}" ${chosen.has(label.id) ? "checked" : ""} /><span class="label-chip" data-colour="${nearestColour(label.colour)}">${label.name}</span></label>`,
		)}</div>
<button>${t("common.save")}</button> <a href="/labels">${t("labels.manage")} <span class="arrow" aria-hidden="true">→</span></a>
</form>`
		: html`<p class="muted">${t("labels.empty")} <a href="/labels">${t("labels.manage")} <span class="arrow" aria-hidden="true">→</span></a></p>`}
</section>
<section>
<h2>${t("nav.stats")}</h2>
${tiles(t, [
	{ label: t("hist.forwarded"), value: totals.nb_forward, note: timeTag(totals.last_forward_at, t.locale), href: activityUrl("/activity", { alias: alias.address, kind: "forward", status: "sent" }) },
	{ label: t("mb.folder.Skipped"), value: totals.nb_block, note: timeTag(totals.last_block_at, t.locale), href: activityUrl("/activity", { alias: alias.address, kind: "forward", status: "skipped" }) },
	{ label: t("hist.replied"), value: totals.nb_reply, note: timeTag(totals.last_reply_at, t.locale), href: activityUrl("/activity", { alias: alias.address, kind: "reply", status: "sent" }) },
	{ label: t("hist.sent"), value: totals.nb_sent, note: timeTag(totals.last_sent_at, t.locale), href: activityUrl("/activity", { alias: alias.address, kind: "send", status: "sent" }) },
])}
<p><a href="${activityUrl("/activity", { alias: alias.address })}">${t("nav.activity")} <span class="arrow" aria-hidden="true">→</span></a></p>
</section>
${input.skipped ?? ""}
${importedHistory(t, alias)}
<section>
<h2>${t("alias.contacts")}</h2>
${contacts.length === 0
	? html`<p class="muted">${t("alias.noContacts")}</p>`
	: html`<div class="table-wrap"><table class="rt"><thead><tr><th>${t("alias.colContact")}</th><th>${t("alias.colReverse")}</th><th>${t("alias.colForwarded")}</th><th>${t("alias.colReplied")}</th>${isDeleted ? "" : html`<th></th>`}</tr></thead><tbody>
${contacts.map((contact) => {
	const reverse = contactReverseAddress(contact);
	return html`<tr>
<td data-label="${t("alias.colContact")}"><div class="stack">${contact.name ? html`${contact.name}<br />` : ""}${addressCode(contact.email)}
${isDeleted
		? ""
		: html`<form class="inline row" method="post" action="${base}/contacts/${contact.id}/destination"><input name="destination" type="email" value="${contact.destination ?? ""}" placeholder="${forwardsTo(alias) || defaultDestination || t("alias.contactDestinationDefault")}" aria-label="${t("alias.contactDestination", { email: contact.email })}" autocapitalize="none" spellcheck="false" /><button>${t("common.set")}</button></form>`}</div></td>
<td data-label="${t("alias.colReverse")}"><span class="alias-cell keep">${addressCode(reverse)}${copyButton(t, reverse)}</span></td>
<td data-label="${t("alias.colForwarded")}"><div class="stack">${contact.forward_count}<br /><span class="muted">${timeTag(contact.last_forward_at, t.locale)}</span></div></td>
<td data-label="${t("alias.colReplied")}"><div class="stack">${contact.reply_count}<br /><span class="muted">${timeTag(contact.last_reply_at, t.locale)}</span></div></td>
${isDeleted
		? ""
		: html`<td data-label=""><div class="row"><form class="inline" method="post" action="${base}/contacts/${contact.id}/block">
<button class="${contact.blocked ? "" : "danger"}">${contact.blocked ? t("alias.unblock") : t("alias.block")}</button></form>
<form class="inline" method="post" action="${base}/contacts/${contact.id}/delete" data-confirm="${t("alias.confirmDeleteContact", { email: contact.email })}">
<button class="danger">${t("bulk.delete")}</button></form></div></td>`}
</tr>`;
})}
</tbody></table></div>`}
<p><a href="/contacts">${t("contacts.all")} <span class="arrow" aria-hidden="true">→</span></a></p>
</section>
${isDeleted
	? ""
	: html`<section>
<h2>${t("wkd.title")} ${wkd ? html`<span class="pill ok">${t("pgp.on")}</span>` : html`<span class="pill">${t("pgp.off")}</span>`}</h2>
<p class="help">${t("wkd.help")}</p>
${wkd
	? html`<p>${t("pgp.colFingerprint")} <code>${formatFingerprint(wkd.fingerprint)}</code></p>
<form class="inline" method="post" action="${base}/wkd/delete"><button>${t("wkd.remove")}</button></form>`
	: ""}
<form class="mt12" method="post" action="${base}/wkd">
<label for="wkdKey">${t(wkd ? "wkd.replace" : "pgp.key")}</label>
<textarea id="wkdKey" name="key" rows="5" required spellcheck="false" autocapitalize="none" placeholder="${t("pgp.keyPlaceholder")}"></textarea>
${keyGenerator(t, alias.address)}
<button class="primary mt12">${t("wkd.publish")}</button>
</form>
<details class="mt12"><summary>${t("wkd.setupTitle")}</summary>
<p class="help">${t("wkd.setupAuto", { host: `openpgpkey.${aliasDomain}` })} <a href="/connection#cloudflare">${t("nav.connection")} <span class="arrow" aria-hidden="true">→</span></a></p>
<p class="help">${t("wkd.setup", { host: `openpgpkey.${aliasDomain}` })}</p>
<ol class="help"><li>${t("wkd.setupDns", { host: `openpgpkey.${aliasDomain}` })}</li><li>${t("wkd.setupRoute", { route: `openpgpkey.${aliasDomain}/*` })}</li></ol>
</details>
</section>`}
</main>`,
		{ t, nav: true, current: "/", path: base },
	);
}

export function messagePage(t: Translate, title: string, body: Html, path = "/"): Html {
	return page(title, html`<main class="center"><section><h1>${title}</h1>${body}</section></main>`, { t, path });
}

/** Asks for the passkey before a change that sends mail to a new place, then sends the same form again. */
export function confirmPage(t: Translate, input: { path: string; fields: [string, string][]; places: string[] }): Html {
	return page(
		t("ai.approve"),
		html`<main class="center"><section>
<h1>${t("ai.approve")}</h1>
<ul>${input.places.map((place) => html`<li><code>${place}</code></li>`)}</ul>
<p>${t("ai.needsPasskey")}</p>
<form method="post" action="${input.path}" data-reauth>
${input.fields.map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}" />`)}
<p><button class="primary">${t("ai.approve")}</button></p>
${errorBox(t)}
</form>
</section></main>`,
		{ t, script: true, path: "/" },
	);
}

export function apiKeysPage(
	t: Translate,
	input: {
		keys: ApiKeyRow[];
		mailPasswords?: MailPasswordRow[];
		enabled: { simplelogin: boolean; addy: boolean; mcp: boolean };
		mailProtocols?: { imap: boolean; pop3: boolean; smtp: boolean };
		origin: string;
		newKey?: string;
		newMailPassword?: { username: string; password: string };
		notice?: Notice;
	},
): Html {
	const { keys, mailPasswords = [], enabled, mailProtocols = { imap: false, pop3: false, smtp: false }, origin, newKey, newMailPassword, notice } = input;
	const anyMailProto = mailProtocols.imap || mailProtocols.pop3 || mailProtocols.smtp;
	return page(
		t("keys.title"),
		html`<main>
${settingsSubnav(t, "/api-keys")}
${noticeBox(notice)}
${newKey
	? html`<section><h2>${t("keys.createdTitle")}</h2><p class="notice" role="status">${t("keys.created")}</p>
<div class="row mt12"><input type="text" readonly value="${newKey}" aria-label="${t("keys.colKey")}" data-select spellcheck="false" class="mono" />${copyButton(t, newKey)}</div></section>`
	: ""}
${newMailPassword
	? html`<section><h2>${t("proto.pwCreatedTitle")}</h2><p class="notice" role="status">${t("proto.pwCreated")}</p>
<p>${t("proto.colUser")}: <span class="alias-cell"><code>${newMailPassword.username}</code>${copyButton(t, newMailPassword.username)}</span></p>
<div class="row mt12"><input type="text" readonly value="${newMailPassword.password}" aria-label="${t("proto.pwTitle")}" data-select spellcheck="false" class="mono" />${copyButton(t, newMailPassword.password)}</div></section>`
	: ""}
<section>
<h2>${t("keys.title")}</h2>
<p class="help">${t("keys.help")}</p>
${enabled.simplelogin || enabled.addy || enabled.mcp
	? html`${enabled.simplelogin || enabled.addy ? html`<p>${t("keys.serverUrl")}: <span class="alias-cell"><code>${origin}</code>${copyButton(t, origin)}</span></p>` : ""}
${enabled.mcp ? html`<p>${t("keys.mcpUrl")}: <span class="alias-cell"><code>${origin}/mcp</code>${copyButton(t, `${origin}/mcp`)}</span></p>` : ""}
<p class="muted">${enabled.simplelogin ? html`<span class="pill ok">SimpleLogin</span> ` : ""}${enabled.addy ? html`<span class="pill ok">addy.io</span> ` : ""}${enabled.mcp ? html`<span class="pill ok">MCP</span>` : ""}</p>`
	: html`<p class="notice">${t("keys.off")} <a href="/settings#clients">${t("nav.settings")} <span class="arrow" aria-hidden="true">→</span></a></p>`}
${keys.length
	? html`<div class="table-wrap"><table class="rt"><thead><tr><th>${t("keys.colName")}</th><th>${t("keys.colScope")}</th><th>${t("keys.colKey")}</th><th>${t("keys.colCreated")}</th><th>${t("keys.colUsed")}</th><th>${t("pk.colWhere")}</th><th></th></tr></thead><tbody>
${keys.map(
	(key) => html`<tr><td data-label="${t("keys.colName")}">${key.name}</td><td data-label="${t("keys.colScope")}">${t(key.scope === "mcp" ? "keys.scopeMcp" : "keys.scopeApps")}</td><td data-label="${t("keys.colKey")}"><code>${key.prefix}…</code></td>
<td data-label="${t("keys.colCreated")}">${timeTag(key.created_at, t.locale)}</td><td data-label="${t("keys.colUsed")}">${timeTag(key.last_used_at, t.locale)}</td>
<td data-label="${t("pk.colWhere")}">${key.last_used_country ? regionName(key.last_used_country, t.locale) : html`<span class="muted">—</span>`}</td>
<td><form class="inline" method="post" action="/api-keys/${key.id}/delete"><button class="danger" aria-label="${t("keys.revoke")}: ${key.name}">${t("keys.revoke")}</button></form></td></tr>`,
)}
</tbody></table></div>`
	: html`<p class="muted">${t("keys.none")}</p>`}
</section>
<section>
<h2>${t("keys.add")}</h2>
<p class="help">${t("keys.reauthHelp")}</p>
<form method="post" action="/api-keys" data-reauth>
<div class="row">
<input name="name" type="text" maxlength="60" placeholder="${t("keys.namePlaceholder")}" aria-label="${t("keys.name")}" required />
<select name="scope" aria-label="${t("keys.colScope")}"><option value="apps">${t("keys.scopeApps")}</option><option value="mcp">${t("keys.scopeMcp")}</option></select>
<button class="primary">${t("keys.create")}</button>
</div>
${errorBox(t)}
</form>
</section>
<section id="mail-passwords">
<h2>${t("proto.pwTitle")}</h2>
<p class="help">${t("proto.pwHelp")}</p>
${anyMailProto
	? html`<p>${t("proto.gatewayUrl")}: <span class="alias-cell"><code>${origin}/mail-api/v1</code>${copyButton(t, `${origin}/mail-api/v1`)}</span></p>
<p class="muted">${mailProtocols.imap ? html`<span class="pill ok">IMAP</span> ` : ""}${mailProtocols.pop3 ? html`<span class="pill ok">POP3</span> ` : ""}${mailProtocols.smtp ? html`<span class="pill ok">SMTP</span>` : ""}</p>`
	: html`<p class="notice">${t("proto.allOff")} <a href="/settings/mailbox#mail-protocols">${t("nav.tab.mailbox")} <span class="arrow" aria-hidden="true">→</span></a></p>`}
${mailPasswords.length
	? html`<div class="table-wrap"><table class="rt"><thead><tr><th>${t("keys.colName")}</th><th>${t("proto.colUser")}</th><th>${t("proto.colProtocols")}</th><th>${t("keys.colKey")}</th><th>${t("keys.colUsed")}</th><th></th></tr></thead><tbody>
${mailPasswords.map(
	(pw) => html`<tr>
<td data-label="${t("keys.colName")}">${pw.name}</td>
<td data-label="${t("proto.colUser")}"><code>${pw.username}</code></td>
<td data-label="${t("proto.colProtocols")}">${pw.allow_imap ? html`<span class="pill ok">IMAP</span> ` : ""}${pw.allow_pop3 ? html`<span class="pill ok">POP3</span> ` : ""}${pw.allow_smtp ? html`<span class="pill ok">SMTP</span>` : ""}</td>
<td data-label="${t("keys.colKey")}"><code>${pw.prefix}…</code></td>
<td data-label="${t("keys.colUsed")}">${timeTag(pw.last_used_at, t.locale)}</td>
<td><form class="inline" method="post" action="/mail-passwords/${pw.id}/delete"><button class="danger" aria-label="${t("keys.revoke")}: ${pw.name}">${t("keys.revoke")}</button></form></td>
</tr>`,
)}
</tbody></table></div>`
	: html`<p class="muted">${t("proto.pwNone")}</p>`}
<form class="mt12" method="post" action="/mail-passwords" data-reauth>
<div class="row">
<input name="name" type="text" maxlength="60" placeholder="${t("proto.pwNamePlaceholder")}" aria-label="${t("keys.name")}" required />
<input name="username" type="text" maxlength="120" value="aliasflare" placeholder="aliasflare" aria-label="${t("proto.colUser")}" required />
</div>
<div class="row mt12">
<label class="check"><input type="checkbox" name="allowImap" value="1" checked /> <span>IMAP</span></label>
<label class="check"><input type="checkbox" name="allowPop3" value="1" /> <span>POP3</span></label>
<label class="check"><input type="checkbox" name="allowSmtp" value="1" checked /> <span>SMTP</span></label>
<button class="primary">${t("proto.pwCreate")}</button>
</div>
${errorBox(t)}
</form>
<details class="mt12"><summary>${t("proto.bridgeGuide")}</summary>
<p class="help">${t("proto.bridgeGuideHelp")}</p>
<pre class="mono mb-pre">ALIASFLARE_URL=${origin}
ENABLE_IMAP=${mailProtocols.imap ? "true" : "false"}
ENABLE_POP3=${mailProtocols.pop3 ? "true" : "false"}
ENABLE_SMTP=${mailProtocols.smtp ? "true" : "false"}</pre>
</details>
</section>
</main>`,
		{ t, nav: true, script: true, current: "/api-keys", path: "/api-keys" },
	);
}

export function importPage(
	t: Translate,
	input: { domains: string[]; result?: ImportResult; addedDomains?: string[]; addDomainsDefault?: boolean; error?: string; source?: string },
): Html {
	const { domains, result, addedDomains = [], addDomainsDefault = false, error, source } = input;
	const keyField = (id: string, help: MessageKey) => html`<label for="${id}-key">${t("imp.apiKey")}</label>
<input id="${id}-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" required />
<p class="help">${t(help)}</p>`;
	const serverField = (id: string, value: string) => html`<details><summary>${t("imp.server")}</summary>
<input name="server" type="url" value="${value}" aria-label="${t("imp.server")}" />
<p class="help">${t("imp.serverHelp")}</p></details>`;
	const domainsField = html`<input type="hidden" name="domains" value="${domains.join(" ")}" data-domains />
${checkbox("addDomains", addDomainsDefault, t("imp.addDomains"), t("imp.addDomainsHelp"))}
${checkbox("destinations", false, t("imp.destinations"), t("imp.destinationsHelp"))}`;
	return page(
		t("imp.title"),
		html`<main>
${settingsSubnav(t, "/import")}
${error ? html`<p class="notice bad" role="alert">${error}</p>` : ""}
${result
	? html`<section><h2>${t("imp.resultTitle", { source: source ?? "" })}</h2>
<p class="notice" role="status">${t("imp.done", { found: String(result.found), created: String(result.created), updated: String(result.updated) })}${result.deleted ? html` ${t("imp.doneDeleted", { count: String(result.deleted) })}` : ""}${result.contacts ? html` ${t("imp.doneContacts", { count: String(result.contacts) })}` : ""}${result.labels ? html` ${t("imp.doneLabels", { count: String(result.labels) })}` : ""}${result.rules ? html` ${t("imp.doneRules", { count: String(result.rules) })}` : ""}${result.blocked ? html` ${t("imp.doneBlocked", { count: String(result.blocked) })}` : ""}</p>
${addedDomains.length ? html`<p>${t("imp.addedDomains")} ${addedDomains.map((d) => html`<code>${d}</code> `)} <a href="/connection#cloudflare">${t("settings.setupCloudflareLink")} <span class="arrow" aria-hidden="true">→</span></a></p>` : ""}
${result.unread?.length ? html`<p class="notice bad" role="alert">${t("imp.unread", { parts: result.unread.join(", ") })}</p>` : ""}
${result.rulesSkipped?.length
	? html`<p>${t("imp.rulesSkipped")}</p><ul class="results">${result.rulesSkipped.map((name) => html`<li>${name}</li>`)}</ul>`
	: ""}
${result.skippedDomains.length
	? html`<p>${t("imp.skipped")}</p><ul class="results">${result.skippedDomains.map(
			(item) => html`<li><code>${item.domain}</code> <span class="muted">${t("imp.count", { count: String(item.count) })}</span></li>`,
		)}</ul><p class="help">${t("imp.skippedHelp")}</p>`
	: ""}
${result.newDestinations.length
	? html`<p>${t("imp.newDestinations")}</p><ul class="results">${result.newDestinations.map((email) => html`<li><code>${email}</code></li>`)}</ul>`
	: ""}
<p><a href="/">${t("imp.viewAliases")} <span class="arrow" aria-hidden="true">→</span></a></p></section>`
	: ""}
<section>
<h2>${t("imp.title")}</h2>
<p class="help">${t("imp.help")}</p>
<label for="imp-domains">${t("imp.domains")}</label>
<textarea id="imp-domains" rows="3" spellcheck="false" data-domains-source>${domains.join("\n")}</textarea>
<p class="help">${t("imp.domainsHelp")}</p>
</section>
<section>
<h2>${t("imp.fromSimplelogin")}</h2>
<form method="post" action="/import/simplelogin" data-import data-reauth>${errorBox(t)}
${keyField("sl", "imp.slKeyHelp")}
${checkbox("contacts", true, t("imp.contacts"), t("imp.contactsHelp"))}
${serverField("sl", "https://app.simplelogin.io")}${domainsField}
<p><button class="primary">${t("imp.button")}</button></p>
</form>
</section>
<section>
<h2>${t("imp.fromAddy")}</h2>
<form method="post" action="/import/addy" data-import data-reauth>${errorBox(t)}
${keyField("addy", "imp.addyKeyHelp")}${serverField("addy", "https://app.addy.io")}${domainsField}
<p><button class="primary">${t("imp.button")}</button></p>
</form>
</section>
<section>
<h2>${t("imp.fromCsv")}</h2>
<form method="post" action="/import/csv" enctype="multipart/form-data" data-import data-reauth>${errorBox(t)}
<label for="imp-file">${t("imp.file")}</label>
<input id="imp-file" name="file" type="file" accept=".csv,text/csv" required />
<p class="help">${t("imp.csvHelp")}</p>${domainsField}
<p><button class="primary">${t("imp.button")}</button></p>
</form>
</section>
<section id="export">
<h2>${t("exp.title")}</h2>
<p class="help">${t("exp.help")}</p>
<form method="get" action="/export/aliases.csv"><p><button>${t("exp.button")}</button></p></form>
</section>
</main>`,
		{ t, nav: true, current: "/import", path: "/import" },
	);
}

const IMPORT_SOURCE_NAMES: Record<string, string> = { simplelogin: "SimpleLogin", addy: "addy.io", csv: "CSV" };

/** What an imported alias brought from SimpleLogin or addy.io: counts, dates and other details. */
function importedHistory(t: Translate, alias: AliasRow): Html | string {
	if (!alias.imported_from) return "";
	let details: Record<string, unknown> = {};
	try {
		const parsed: unknown = alias.imported_details ? JSON.parse(alias.imported_details) : {};
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed as Record<string, unknown>;
	} catch {
		// Shown without details.
	}
	const list = (value: unknown) => (Array.isArray(value) ? value.map(String).join(", ") : "");
	const latest = details.latest_activity as { action?: string; at?: number; contact?: string; contact_name?: string } | undefined;
	const rows: [MessageKey, number, number | null][] = [
		["hist.forwarded", alias.imported_forwarded, alias.imported_last_forward_at],
		["hist.blocked", alias.imported_blocked, alias.imported_last_block_at],
		["hist.replied", alias.imported_replied, alias.imported_last_reply_at],
		["hist.sent", alias.imported_sent, alias.imported_last_sent_at],
	];
	const extra: [MessageKey, string][] = [
		["hist.mailboxes", list(details.mailboxes ?? details.recipients)],
		["hist.labels", list(details.labels)],
		["hist.pgp", typeof details.pgp === "string" ? details.pgp : ""],
		["hist.sourceId", details.id == null ? "" : String(details.id)],
	];
	const source = IMPORT_SOURCE_NAMES[alias.imported_from] ?? alias.imported_from;
	return html`<section>
<h2>${t("hist.title")}</h2>
<p class="help">${t("hist.from", { source, date: when(alias.imported_at, t.locale) })}${alias.imported_from === "csv" ? "" : html` ${t("hist.help", { source })}`}</p>
<p>${t("hist.created")}: ${timeTag(alias.created_at, t.locale)}</p>
<div class="table-wrap"><table class="rt"><thead><tr><th></th><th>${t("hist.colCount")}</th><th>${t("hist.colLast")}</th></tr></thead><tbody>
${rows.map(([key, total, last]) => html`<tr><th scope="row">${t(key)}</th><td data-label="${t("hist.colCount")}">${total}</td><td data-label="${t("hist.colLast")}">${timeTag(last, t.locale)}</td></tr>`)}
</tbody></table></div>
${latest?.action
	? html`<p>${t("hist.latest")}: ${latest.action}${latest.contact ? html` · ${latest.contact_name ? `${latest.contact_name} ` : ""}<code>${latest.contact}</code>` : ""} · ${timeTag(latest.at ?? null, t.locale)}</p>`
	: ""}
${extra.filter(([, value]) => value).map(([key, value]) => html`<p>${t(key)}: <code>${value}</code></p>`)}
</section>`;
}

// ---------- labels ----------

/** The colours to pick from; a label's own colour from an app is offered too. */
function swatches(t: Translate, current: string, id: string): Html {
	const colours: string[] = [...LABEL_COLOURS];
	if (!colours.includes(current)) colours.push(current);
	// One dot shows the colour; the palette opens under it when it is pressed.
	return html`<details class="colour-pick"><summary title="${t("labels.colour")}"><span class="sr">${t("labels.colour")}</span><span class="dot" data-colour="${nearestColour(current)}"></span></summary>
<fieldset class="swatches"><legend class="sr">${t("labels.colour")}</legend>${colours.map(
		(colour) => html`<label class="swatch" title="${colour}"><input type="radio" name="colour" value="${colour}" id="c-${id}-${colour.slice(1)}" ${colour === current ? "checked" : ""} /><span data-colour="${nearestColour(colour)}"></span></label>`,
	)}</fieldset></details>`;
}

/**
 * Previous and next as big buttons with the page between them. Both buttons are always there (an
 * unavailable one greyed out), so they stay in place for clicking again and again. Nothing for a
 * single page.
 */
function pager(t: Translate, page: number, lastPage: number, href: (page: number) => string): Html {
	if (lastPage <= 1) return html``;
	const button = (to: number, enabled: boolean, label: Html) =>
		enabled ? html`<a class="pg" href="${href(to)}">${label}</a>` : html`<span class="pg" aria-disabled="true">${label}</span>`;
	return html`<nav class="pager" aria-label="${t("dash.pages")}">
${button(page - 1, page > 1, html`<span class="arrow" aria-hidden="true">←</span> ${t("dash.prev")}`)}
<span class="at">${page} / ${lastPage}</span>
${button(page + 1, page < lastPage, html`${t("dash.next")} <span class="arrow" aria-hidden="true">→</span>`)}
</nav>`;
}

function labelChips(labels: LabelRow[]): Html {
	return html`<span class="labels-row">${labels.map((label) => html`<a class="label-chip" href="/?label=${encodeURIComponent(label.id)}" data-colour="${nearestColour(label.colour)}">${label.name}</a>`)}</span>`;
}

export function labelsPage(t: Translate, input: { labels: LabelWithCount[]; notice?: Notice }): Html {
	const { labels, notice } = input;
	const next = LABEL_COLOURS[labels.length % LABEL_COLOURS.length]!;
	return page(
		t("labels.title"),
		html`<main>
${organizeSubnav(t, "/labels")}
${noticeBox(notice)}
<section>
<h2>${t("labels.title")}</h2>
<p class="help">${t("labels.help")}</p>
<form class="label-new mt12" method="post" action="/labels">
<input name="name" type="text" maxlength="${MAX_LABEL_NAME}" required placeholder="${t("labels.name")}" aria-label="${t("labels.name")}" />
${swatches(t, next, "new")}
<button class="primary">${t("labels.add")}</button>
</form>
${labels.length === 0
	? html`<p class="muted">${t("labels.empty")}</p>`
	: html`<div class="table-wrap"><table class="rt mt12"><thead><tr><th>${t("labels.name")}</th><th>${t("labels.colAliases")}</th><th></th></tr></thead><tbody>
${labels.map(
	(label) => html`<tr>
<td data-label="${t("labels.name")}"><form class="label-edit" method="post" action="/labels/${encodeURIComponent(label.id)}">
<input name="name" type="text" value="${label.name}" maxlength="${MAX_LABEL_NAME}" required aria-label="${t("labels.name")}: ${label.name}" />
${swatches(t, label.colour, label.id)}
<button>${t("common.save")}</button>
</form></td>
<td data-label="${t("labels.colAliases")}"><a href="/?label=${encodeURIComponent(label.id)}">${label.aliases}</a></td>
<td data-label=""><form class="inline" method="post" action="/labels/${encodeURIComponent(label.id)}/delete" data-confirm="${t("labels.confirmDelete", { name: label.name })}"><button class="danger" aria-label="${t("bulk.delete")}: ${label.name}">${t("bulk.delete")}</button></form></td>
</tr>`,
)}
</tbody></table></div>`}
</section>
</main>`,
		{ t, nav: true, current: "/labels", path: "/labels" },
	);
}

// ---------- rules ----------



export function rulesPage(t: Translate, input: { rules: Rule[]; notice?: Notice; webhookKey?: string }): Html {
	const { rules, notice, webhookKey } = input;
	const hasWebhook = rules.some((rule) => rule.actions.some((action) => action.type === "webhook"));
	return page(
		t("rules.title"),
		html`<main>
${organizeSubnav(t, "/rules")}
${noticeBox(notice)}
<section>
<h2>${t("rules.title")}</h2>
<p class="help">${t("rules.help")}</p>
<form method="get" action="/rules/new"><button class="primary">${t("rules.new")}</button></form>
${hasWebhook && webhookKey
	? html`<details class="mt12"><summary>${t("rules.webhookKey")}</summary>
<p class="help">${t("rules.webhookKeyHelp")}</p>
<input type="text" readonly value="${webhookKey}" aria-label="${t("rules.webhookKey")}" spellcheck="false" /></details>`
	: ""}
${rules.length === 0
	? html`<p class="muted">${t("rules.empty")}</p>`
	: html`<div class="table-wrap"><table class="rt mt12"><thead><tr><th>${t("rules.name")}</th><th>${t("rules.conditions")}</th><th>${t("rules.actions")}</th><th>${t("rules.colApplied")}</th><th></th></tr></thead><tbody>
${rules.map((rule, index) => {
	const base = `/rules/${encodeURIComponent(rule.id)}`;
	return html`<tr>
<td data-label="${t("rules.name")}"><a href="${base}">${rule.name}</a>${rule.active ? "" : html` <span class="pill">${t("rules.off")}</span>`}</td>
<td data-label="${t("rules.conditions")}">${rule.conditions.map((condition) => conditionText(t, condition)).join(` ${t(`rules.join.${rule.operator}`)} `)}${hasUnusableRegex(rule) ? html`<p class="error">${t("notice.ruleUnsupported", { conditions: MAX_CONDITIONS, values: MAX_VALUES, length: MAX_VALUE_LENGTH })}</p>` : ""}</td>
<td data-label="${t("rules.actions")}">${rule.actions.map((action) => actionText(t, action)).join(" · ")}</td>
<td data-label="${t("rules.colApplied")}">${rule.applied}</td>
<td data-label=""><div class="row">
<form class="inline" method="post" action="${base}/active"><input type="hidden" name="active" value="${rule.active ? "0" : "1"}" /><button>${rule.active ? t("rules.turnOff") : t("rules.turnOn")}</button></form>
${index > 0 ? html`<form class="inline" method="post" action="${base}/move"><input type="hidden" name="step" value="-1" /><button title="${t("rules.moveUp")}" aria-label="${t("rules.moveUp")}: ${rule.name}">↑</button></form>` : ""}
${index < rules.length - 1 ? html`<form class="inline" method="post" action="${base}/move"><input type="hidden" name="step" value="1" /><button title="${t("rules.moveDown")}" aria-label="${t("rules.moveDown")}: ${rule.name}">↓</button></form>` : ""}
<form class="inline" method="post" action="${base}/delete" data-confirm="${t("rules.confirmDelete", { name: rule.name })}"><button class="danger" aria-label="${t("bulk.delete")}: ${rule.name}">${t("bulk.delete")}</button></form>
</div></td>
</tr>`;
})}
</tbody></table></div>`}
</section>
</main>`,
		{ t, nav: true, current: "/rules", path: "/rules" },
	);
}

export function ruleEditPage(t: Translate, input: { rule: Rule | null; destinations: string[]; notice?: Notice }): Html {
	const { rule, destinations, notice } = input;
	const conditions: (Condition | null)[] = [...(rule?.conditions ?? [])];
	while (conditions.length < Math.max(3, (rule?.conditions.length ?? 0) + 1)) conditions.push(null);
	const actions: (Action | null)[] = [...(rule?.actions ?? [])];
	while (actions.length < Math.max(3, (rule?.actions.length ?? 0) + 1)) actions.push(null);
	const action = rule ? `/rules/${encodeURIComponent(rule.id)}` : "/rules";
	const title = rule ? t("rules.edit") : t("rules.new");
	return page(
		title,
		html`<main>
${organizeSubnav(t, "/rules")}
<p class="m0"><a href="/rules"><span class="arrow" aria-hidden="true">←</span> ${t("rules.title")}</a></p>
${noticeBox(notice)}
<section>
<h2>${title}</h2>
<form method="post" action="${action}">
<label for="rule-name">${t("rules.name")}</label>
<input id="rule-name" name="name" type="text" value="${rule?.name ?? ""}" maxlength="${MAX_RULE_NAME}" required />
<h3>${t("rules.conditions")}</h3>
<p class="help">${t("rules.conditionsHelp")}</p>
<label for="rule-operator">${t("rules.operator")}</label>
<select id="rule-operator" name="operator">${(["AND", "OR"] as const).map((op) => html`<option value="${op}" ${(rule?.operator ?? "AND") === op ? "selected" : ""}>${t(`rules.operator.${op}`)}</option>`)}</select>
<div class="rule-rows">${conditions.map(
	(condition, i) => html`<div class="rule-row">
<select name="cond_type_${i}" aria-label="${t("rules.conditions")} ${i + 1}">${CONDITION_TYPES.map((type) => html`<option value="${type}" ${condition?.type === type ? "selected" : ""}>${t(`rules.type.${type}`)}</option>`)}</select>
<select name="cond_match_${i}" aria-label="${t("rules.matchLabel")} ${i + 1}">${MATCHES.map((match) => html`<option value="${match}" ${(condition?.match ?? "contains") === match ? "selected" : ""}>${t(`rules.match.${match}`)}</option>`)}</select>
<textarea name="cond_values_${i}" rows="${Math.min(5, Math.max(1, condition?.values.length ?? 1))}" placeholder="${t("rules.valuesPlaceholder")}" aria-label="${t("rules.values")} ${i + 1}">${condition?.values.join("\n") ?? ""}</textarea>
</div>`,
)}</div>
<h3>${t("rules.actions")}</h3>
<p class="help">${t("rules.actionsHelp")}</p>
<div class="rule-rows">${actions.map((act, i) => {
	const needsValue = !!act && act.type !== "block" && act.type !== "removeAttachments" && act.type !== "banner";
	return html`<div class="rule-row act">
<select name="act_type_${i}" data-act-type aria-label="${t("rules.actions")} ${i + 1}"><option value="">—</option>${ACTION_TYPES.map((type) => html`<option value="${type}" ${act?.type === type ? "selected" : ""}>${t(`rules.action.${type}`)}</option>`)}</select>
<input type="text" name="act_value_${i}" data-act-value value="${needsValue ? act.value : ""}" aria-label="${t("rules.value")} ${i + 1}"${act?.type === "forwardTo" ? html` list="rule-destinations"` : ""}${needsValue ? "" : html` hidden disabled`} />
</div>`;
})}</div>
<datalist id="rule-destinations">${destinations.map((email) => html`<option value="${email}"></option>`)}</datalist>
<h3>${t("rules.applyTo")}</h3>
${checkbox("forwards", rule ? !!rule.forwards : true, t("rules.forwards"), t("rules.forwardsHelp"))}
${checkbox("replies", rule ? !!(rule.replies || rule.sends) : false, t("rules.replies"), t("rules.repliesHelp"))}
${checkbox("active", rule ? !!rule.active : true, t("rules.active"), "")}
<p><button class="primary">${t("rules.save")}</button></p>
</form>
</section>
</main>`,
		{ t, nav: true, current: "/rules", path: action },
	);
}

export function encryptionPage(t: Translate, input: { keys: PgpKeyRow[]; freePlan: boolean; notice?: Notice }): Html {
	const { keys, freePlan, notice } = input;
	const toggle = (key: PgpKeyRow, field: "encrypt" | "subject", on: boolean, label: MessageKey) =>
		html`<form class="inline" method="post" action="/encryption/${encodeURIComponent(key.email)}/${field}"><input type="hidden" name="on" value="${on ? "1" : "0"}" /><button${field === "encrypt" && on ? html` class="primary"` : ""}>${t(label)}</button></form>`;
	return page(
		t("pgp.title"),
		html`<main>
${settingsSubnav(t, "/encryption")}
${securitySubnav(t, "/encryption")}
${noticeBox(notice)}
<section>
<h2>${t("pgp.title")}</h2>
${freePlan ? html`<p class="notice bad" role="alert">${t("pgp.freeWarning")}</p>` : ""}
<p class="help">${t("pgp.help")}</p>
<p class="help">${t("pgp.limits")}</p>
<form class="mt12" method="post" action="/encryption">
<label for="pgpEmail">${t("pgp.email")}</label>
<input id="pgpEmail" name="email" type="email" required autocapitalize="none" spellcheck="false" />
<label for="pgpKey">${t("pgp.key")}</label>
<textarea id="pgpKey" name="key" rows="6" required spellcheck="false" autocapitalize="none" placeholder="${t("pgp.keyPlaceholder")}"></textarea>
${keyGenerator(t)}
<button class="primary mt12">${t("pgp.save")}</button>
</form>
${keys.length === 0
	? html`<p class="muted">${t("pgp.empty")}</p>`
	: html`<div class="table-wrap"><table class="rt mt12"><thead><tr><th>${t("pgp.colEmail")}</th><th>${t("pgp.colFingerprint")}</th><th>${t("pgp.colEncrypt")}</th><th></th></tr></thead><tbody>
${keys.map(
	(key) => html`<tr><td data-label="${t("pgp.colEmail")}"><code>${key.email}</code></td><td data-label="${t("pgp.colFingerprint")}"><code>${formatFingerprint(key.fingerprint)}</code></td>
<td data-label="${t("pgp.colEncrypt")}"><span class="pill${key.encrypt ? " ok" : ""}">${t(key.encrypt ? "pgp.on" : "pgp.off")}</span>${key.hide_subject ? html` · ${t("pgp.hideSubject")}` : ""}</td>
<td data-label="">${key.encrypt ? toggle(key, "encrypt", false, "pgp.turnOff") : toggle(key, "encrypt", true, "pgp.turnOn")} ${key.hide_subject ? toggle(key, "subject", false, "pgp.showSubject") : toggle(key, "subject", true, "pgp.hideSubject")}
<form class="inline" method="post" action="/encryption/${encodeURIComponent(key.email)}/delete"><button aria-label="${t("pgp.delete")}: ${key.email}">${t("pgp.delete")}</button></form></td></tr>`,
)}
</tbody></table></div>
<p class="help">${t("pgp.hideSubjectHelp")}</p>`}
</section>
</main>`,
		{ t, nav: true, current: "/encryption", path: "/encryption" },
	);
}

/** Guided initial setup wizard: domains + optional Cloudflare auto-setup → optional migration → ready. */
export function onboardingPage(
	t: Translate,
	input: {
		step: 1 | 2 | 3;
		settings: Settings;
		cloudflare: { hasToken: boolean; workerName: string; workersPlan: WorkersPlan; setup?: DomainSetup[] };
		fixed: Set<string>;
		importDomains?: string[];
		importResult?: ImportResult;
		addedDomains?: string[];
		importError?: string;
		importSource?: string;
		notice?: Notice;
	},
): Html {
	const { step, settings, cloudflare, fixed, importDomains = settings.aliasDomains, importResult, addedDomains = [], importError, importSource, notice } = input;
	const disabled = (key: string) => (fixed.has(key) ? "disabled" : "");
	const step1Done = settings.aliasDomains.length > 0;
	const stepper = html`<ol class="stepper" aria-label="${t("onb.title")}">
<li><a href="/onboarding?step=1" class="${step !== 1 && step1Done ? "done" : ""}" ${step === 1 ? html`aria-current="step"` : ""}>${step1Done && step !== 1 ? "✓ " : ""}${t("onb.step1")}</a></li>
<li><a href="/onboarding?step=2" class="${step !== 2 && importResult ? "done" : ""}" ${step === 2 ? html`aria-current="step"` : ""}>${importResult && step !== 2 ? "✓ " : ""}${t("onb.step2")}</a></li>
<li><a href="/onboarding?step=3" ${step === 3 ? html`aria-current="step"` : ""}>${t("onb.step3")}</a></li>
</ol>`;

	const step1Body = html`<section>
<h1>${t("onb.s1Title")}</h1>
<p class="help">${t("onb.s1Help")}</p>
<p class="help"><a href="/onboarding?step=2">${t("onb.importFirstLink")} <span class="arrow" aria-hidden="true">→</span></a></p>
${cloudflare.setup
	? cloudflare.setup.map(
			(result) => html`<h3><code>${result.domain}</code></h3><ul class="results">${result.steps.map(
				(s) => html`<li><span class="pill ${s.ok ? "ok" : "bad"}">${s.ok ? "✓" : "✕"}</span> <b>${t(`cf.step.${s.step}`)}</b> <span class="muted">${s.detail}</span></li>`,
			)}</ul>`,
		)
	: ""}
${cloudflare.setup
	? html`<div class="wizard-actions">
<a class="btn-link primary" href="/onboarding?step=2">${t("onb.continueMigrate")} <span class="arrow" aria-hidden="true">→</span></a>
<a class="btn-link" href="/onboarding?step=3">${t("onb.finish")}</a>
</div>`
	: ""}
<form method="post" action="/onboarding/domains" data-busy${cloudflare.hasToken ? html` data-reauth` : html` data-reauth="defaultDestination"`}>
${errorBox(t)}
<label for="onb-domains">${t("set.aliasDomains")}</label>
<input id="onb-domains" name="aliasDomains" type="text" value="${settings.aliasDomains.join(", ")}" placeholder="a.com, b.net" autocapitalize="none" spellcheck="false" required />
<p class="help">${t("set.aliasDomainsHelp")}</p>

<label for="onb-dest">${t("settings.destination")}</label>
<input id="onb-dest" name="defaultDestination" type="email" value="${settings.defaultDestination}" placeholder="you@gmail.com" />
<p class="help">${t("settings.destinationHelp")}</p>

<label for="onb-plan">${t("conn.plan")}</label>
<select id="onb-plan" name="workersPlan" ${disabled("workersPlan")}>
${WORKERS_PLANS.map((plan) => html`<option value="${plan}" ${cloudflare.workersPlan === plan ? "selected" : ""}>${t(`conn.plan.${plan}`)}</option>`)}
</select>
<p class="help">${t("conn.planHelp")}</p>

<div class="cf-box">
<h3>${t("onb.cfOptional")}</h3>
<p class="help">${t("onb.cfOptionalHelp")}</p>
<p class="notice">${t("cf.warnMx")}</p>
<label for="onb-cf-token">${t("cf.token")} ${cloudflare.hasToken ? html`<span class="pill ok">${t("conn.isSet")}</span>` : ""}</label>
<input id="onb-cf-token" name="cloudflareApiToken" type="password" autocomplete="off" placeholder="${cloudflare.hasToken ? t("conn.keepCurrent") : ""}" ${disabled("cloudflareApiToken")} />
<details><summary>${t("cf.tokenScope")}</summary>
<p class="help">${t("cf.tokenHelp")}</p>
<ul class="perms">${TOKEN_PERMISSIONS.map(
	([scope, name, level, note]) => html`<li><span class="pill scope ${scope}">${t(scope === "zone" ? "cf.scopeZone" : "cf.scopeAccount")}</span><span class="perm-name">${name}${note ? html` <span class="muted">${t(note)}</span>` : ""}</span><span class="perm-level">${level}</span></li>`,
)}</ul>
</details>
${checkbox("replaceCatchAll", false, t("cf.replaceCatchAll"), t("cf.replaceCatchAllHelp"))}
${checkbox("wkdHost", false, t("cf.wkdHost"), t("cf.wkdHostHelp"))}
<label for="onb-worker">${t("cf.workerName")}</label>
<input id="onb-worker" name="workerName" type="text" value="${cloudflare.workerName}" autocapitalize="none" spellcheck="false" ${disabled("workerName")} />
</div>

<div class="wizard-actions">
<button class="primary" name="intent" value="cloudflare">${t("onb.saveAndSetup")}</button>
<button name="intent" value="save" data-reauth-fields="defaultDestination">${t("onb.saveContinue")}</button>
<a class="btn-link" href="/onboarding?step=2">${t("onb.skipMigrate")}</a>
</div>
</form>
</section>`;

	const keyField = (id: string, help: MessageKey) => html`<label for="onb-${id}-key">${t("imp.apiKey")}</label>
<input id="onb-${id}-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" required />
<p class="help">${t(help)}</p>`;
	const serverField = (value: string) => html`<details><summary>${t("imp.server")}</summary>
<input name="server" type="url" value="${value}" aria-label="${t("imp.server")}" />
<p class="help">${t("imp.serverHelp")}</p></details>`;
	const domainsHidden = html`<input type="hidden" name="domains" value="${importDomains.join(" ")}" data-domains />
${checkbox("addDomains", true, t("imp.addDomains"), t("imp.addDomainsHelp"))}
${checkbox("destinations", false, t("imp.destinations"), t("imp.destinationsHelp"))}`;

	const step2Body = html`${importError ? html`<p class="notice bad" role="alert">${importError}</p>` : ""}
${importResult
	? html`<section>
<h2>${t("imp.resultTitle", { source: importSource ?? "" })}</h2>
<p class="notice" role="status">${t("imp.done", { found: String(importResult.found), created: String(importResult.created), updated: String(importResult.updated) })}${importResult.deleted ? html` ${t("imp.doneDeleted", { count: String(importResult.deleted) })}` : ""}${importResult.contacts ? html` ${t("imp.doneContacts", { count: String(importResult.contacts) })}` : ""}${importResult.labels ? html` ${t("imp.doneLabels", { count: String(importResult.labels) })}` : ""}${importResult.rules ? html` ${t("imp.doneRules", { count: String(importResult.rules) })}` : ""}${importResult.blocked ? html` ${t("imp.doneBlocked", { count: String(importResult.blocked) })}` : ""}</p>
${addedDomains.length ? html`<p>${t("imp.addedDomains")} ${addedDomains.map((d) => html`<code>${d}</code> `)}</p>` : ""}
${importResult.skippedDomains.length
	? html`<p>${t("imp.skipped")}</p><ul class="results">${importResult.skippedDomains.map(
			(item) => html`<li><code>${item.domain}</code> <span class="muted">${t("imp.count", { count: String(item.count) })}</span></li>`,
		)}</ul>`
	: ""}
<div class="wizard-actions">
<a class="btn-link primary" href="/onboarding?step=3">${t("onb.finish")} <span class="arrow" aria-hidden="true">→</span></a>
<a class="btn-link" href="/onboarding?step=1">${t("onb.backToDomains")}</a>
</div>
</section>`
	: ""}
<section>
<h1>${t("onb.s2Title")}</h1>
<p class="help">${t("onb.s2Help")}</p>
<label for="onb-imp-domains">${t("imp.domains")}</label>
<textarea id="onb-imp-domains" rows="2" spellcheck="false" data-domains-source placeholder="a.com">${importDomains.join("\n")}</textarea>
<p class="help">${t("imp.autoDetectHelp")}</p>
<div class="wizard-actions">
<a class="btn-link" href="/onboarding?step=3">${t("onb.skipMigrate")} <span class="arrow" aria-hidden="true">→</span></a>
<a class="btn-link" href="/onboarding?step=1"><span class="arrow" aria-hidden="true">←</span> ${t("onb.step1")}</a>
</div>
</section>
<section>
<h2>${t("imp.fromSimplelogin")}</h2>
<form method="post" action="/onboarding/import/simplelogin" data-import data-reauth>${errorBox(t)}
${keyField("sl", "imp.slKeyHelp")}
${checkbox("contacts", true, t("imp.contacts"), t("imp.contactsHelp"))}
${serverField("https://app.simplelogin.io")}${domainsHidden}
<p><button class="primary">${t("imp.button")}</button></p>
</form>
</section>
<section>
<h2>${t("imp.fromAddy")}</h2>
<form method="post" action="/onboarding/import/addy" data-import data-reauth>${errorBox(t)}
${keyField("addy", "imp.addyKeyHelp")}${serverField("https://app.addy.io")}${domainsHidden}
<p><button class="primary">${t("imp.button")}</button></p>
</form>
</section>
<section>
<h2>${t("imp.fromCsv")}</h2>
<form method="post" action="/onboarding/import/csv" enctype="multipart/form-data" data-import data-reauth>${errorBox(t)}
<label for="onb-imp-file">${t("imp.file")}</label>
<input id="onb-imp-file" name="file" type="file" accept=".csv,text/csv" required />
<p class="help">${t("imp.csvHelp")}</p>${domainsHidden}
<p><button class="primary">${t("imp.button")}</button></p>
</form>
</section>`;

	const step3Body = html`<section>
<h1>${t("onb.s3Title")}</h1>
<p class="help">${t("onb.s3Help")}</p>
<ul class="check-list">
<li><span class="pill ${settings.aliasDomains.length ? "ok" : "bad"}">${settings.aliasDomains.length ? "✓" : "!"}</span> <b>${t("onb.checkDomains")}</b> ${settings.aliasDomains.length ? settings.aliasDomains.map((d) => html`<code>${d}</code> `) : html`<a href="/onboarding?step=1">${t("dash.finishConnection")}</a>`}</li>
<li><span class="pill ${settings.defaultDestination ? "ok" : "bad"}">${settings.defaultDestination ? "✓" : "!"}</span> <b>${t("onb.checkDestination")}</b> ${settings.defaultDestination ? html`<code>${settings.defaultDestination}</code>` : html`<a href="/onboarding?step=1">${t("dash.goToSettings")}</a>`}</li>
<li><span class="pill ${settings.mailboxEnabled ? "ok" : ""}">${settings.mailboxEnabled ? "✓" : "—"}</span> <b>${t("onb.checkMailbox")}</b> ${settings.mailboxEnabled ? html`<span class="muted">${t("onb.checkMailboxDetail")}</span>` : html`<a href="/settings/mailbox">${t("nav.tab.mailbox")}</a>`}</li>
</ul>
<div class="wizard-actions">
<a class="btn-link primary" href="/">${t("onb.goDashboard")} <span class="arrow" aria-hidden="true">→</span></a>
<a class="btn-link" href="/connection#sending">${t("onb.nextSending")}</a>
<a class="btn-link" href="/api-keys">${t("onb.nextKeys")}</a>
</div>
</section>`;

	return page(
		t("onb.title"),
		html`<main>
${stepper}
${noticeBox(notice)}
${step === 1 ? step1Body : step === 2 ? step2Body : step3Body}
</main>`,
		{ t, nav: true, script: true, current: "/onboarding", path: `/onboarding?step=${step}` },
	);
}
