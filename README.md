# aliasflare

SimpleLogin-style **email aliases with reverse aliases**, on one Cloudflare Worker with Cloudflare Email Routing and Email Sending.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/TWME-TW/aliasflare)

Give every site its own address on your domains. aliasflare forwards their mail to the inbox you already use, like Gmail. When you reply there, the reply goes out from the alias, so the other side never sees your real address.

## Screenshots

<p align="center"><img src="docs/screenshots/dashboard.png" width="720" alt="The alias list"></p>

<details>
<summary>More screenshots</summary>

<table>
<tr>
<td width="50%"><img src="docs/screenshots/assistant.png" alt="The AI assistant proposes a rule and waits for approval"><br><sub>The AI assistant proposes a rule and waits for approval</sub></td>
<td width="50%"><img src="docs/screenshots/mailbox.png" alt="The built-in mailbox"><br><sub>The built-in mailbox</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/alias.png" alt="An alias and its contacts"><br><sub>An alias and its contacts</sub></td>
<td width="50%"><img src="docs/screenshots/activity.png" alt="Activity"><br><sub>Activity</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/rules.png" alt="A rule"><br><sub>A rule</sub></td>
<td width="50%"><img src="docs/screenshots/labels.png" alt="Labels"><br><sub>Labels</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/settings.png" alt="Settings"><br><sub>Settings</sub></td>
<td width="50%"><img src="docs/screenshots/dashboard-dark.png" alt="Dark mode"><br><sub>Dark mode</sub></td>
</tr>
</table>

</details>

## Features

**Aliases and replies**
- **Any number of alias domains.** Mail to any address on them arrives (an Email Routing catch-all), and you can create aliases ahead of time on the alias page or from the apps. Mail creates at most 1,000 new aliases a day, 200 of them from one sender domain, so mail to thousands of made-up addresses does not fill the list; both limits can be changed or removed in Settings. Sending from new addresses over SMTP has the same daily allowance of its own. You can also turn this off for all alias domains or for some (addy.io's catch-all setting).
- **Forward to your real inbox.** Every alias forwards to a default address, or to its own.
- **Reply through reverse aliases.** Each correspondent gets a private address. Mail you send to it goes out from the alias. Your real address is also replaced in calendar answers, in delivery and read reports and in the headers of attached messages (not inside their encoded parts). The answer to an invitation goes back through a reverse alias too, not straight to its organizer, unless the message was passed on unchanged (receive-only mode, encrypted mail).
- **One reverse-alias domain per alias domain.** Correspondents of `shop@a.com` write to `reply+…@r.a.com`, those of `me@b.net` to `reply+…@r.b.net`. Nothing a correspondent sees ties your domains together, and a reverse alias only works on its own domain.
- **Write to someone new.** Create a reverse alias for any address and start the conversation from your real inbox.
- **Inline send addresses (addy.io style).** From your own mailbox, write to `alias+recipient=domain.com@alias-domain` and the message goes out from `alias@alias-domain` to `recipient@domain.com`, with no reverse alias created first. If `alias@alias-domain` does not exist yet on an active alias domain, it is created automatically after proving the sender is the owner (a destination address that passes DMARC); deleted aliases are not resurrected. Mail from anyone else, or without a DMARC pass, is handled as ordinary mail to that address, and automatic replies are never sent on this way.
- **Threading.** Message-IDs are mapped both ways, so conversations stay threaded on both sides.

**SimpleLogin-style settings**
- **Sender address format.** How the original sender appears on forwarded mail: `John Wick - john at wick.com`, `John Wick - john(a)wick.com`, `John Wick`, `john at wick.com`, or no name.
- **Reverse alias replacement.** In your replies, reverse aliases in the body become the real address, and your real address becomes the alias.
- **Include sender address in reverse alias.** New reverse aliases can read `john_at_wick_com_x7k2p9@…` instead of a random string.
- **One-click unsubscribe** (RFC 8058). Your mail client's Unsubscribe button disables the alias, blocks that sender, sends that sender's mail to another address (a mailbox for newsletters, say), or runs the sender's own unsubscribe on your behalf, with a fallback of your choice when that fails. Each alias domain can have its own setting, and any contact can be given its own forwarding address on the alias page.

**Privacy and control** (ideas from addy.io, Firefox Relay, DuckDuckGo Email Protection and SimpleLogin)
- **Tracker removal.** Drops tracking pixels and strips tracking parameters (`utm_*`, `fbclid`, `mc_eid`, …) from links.
- **Forwarding banner** with the alias, the sender, how many trackers were removed, one-click **Block sender** and **Disable alias**, and a warning (also in the subject) when the sender failed DMARC. Where the banner cannot go, because it is off or the message is signed, a warning meant for the banner is in the subject.
- **Forwarding modes per alias.** *Forward everything*, *Block promotions* (list mail) or *Forward nothing*.
- **Blocklist** of addresses, or domains with their subdomains, across all aliases.
- **Search and batch editing** of the alias list, and **notes** edited in place.
- **PGP encryption** (off by default, as in addy.io): add the public key of a forwarding address on the Encryption page and turn it on, and mail forwarded there goes out as PGP/MIME, optionally with the subject hidden inside. An app can choose inline PGP instead, which is used for text without attachments and only while the subject is not to be hidden. Mail is never sent in the clear to such an address: in receive-only mode it is not delivered. Mail that is PGP encrypted or signed already (PGP/MIME) keeps its body exactly as it came, so it still decrypts and its signature still holds; it gets no banner, and is not encrypted a second time. A signed message is rebuilt after all, without its signature, when it is an invitation (your answer would otherwise go out from your real address) or when a rule removes its attachments. Needs the **Workers Paid** plan, since encrypting takes more than the Free plan's 10 ms of CPU. Uses [OpenPGP.js](https://github.com/openpgpjs/openpgpjs) (LGPL-3.0).
- **Web Key Directory (WKD) per alias**, off by default: publish a public key made for one alias, and senders' apps find it and encrypt mail to that alias, which is then forwarded untouched. **Generate a key pair** makes one in your browser: the public key is filled in, the private key is saved as a file for your mail app and never sent to the Worker. Keys are served on `openpgpkey.<alias domain>` (WKD's advanced method), so the domain's own website is not touched: tick the WKD option in the Cloudflare setup on **Connection** (it attaches that host to the Worker as a Custom Domain), or add a proxied DNS record for that host and the Worker route `openpgpkey.<alias domain>/*` yourself. Only key lookups answer on that host. A key that names any other address, or is used for another alias or a forwarding address, is refused, so it cannot tie aliases together.
- **Labels** to group aliases: filter the list by one, or add one to many aliases at once.
- **Rules** (as in addy.io): when the sender, subject or alias is, contains, starts or ends with (or is not, …) the values you give, block the message, replace its subject or sender name, forward it to another of your forwarding addresses, remove its attachments, hide the banner (not on mail that failed DMARC) or call a webhook (on mail that failed DMARC, a rule about the sender only blocks, quarantines or removes attachments): a signed JSON POST with the alias, sender and subject, never the message itself, at most 300 a minute to one address unless you change that in Settings. They can act on replies too, in the order you choose. A rule from an app that uses something aliasflare cannot do, such as a regular expression with a backreference, is refused rather than saved in part.

**Apps and browser extensions**
- **SimpleLogin and addy.io clients.** Turn on either API in Settings, create an API key, and point the official SimpleLogin or addy.io app or browser extension at your Worker. Bitwarden's alias generator works too.
- **MCP server** for AI assistants: list, create and switch aliases and edit their notes. It never sees mail, senders or activity.
- **Import from SimpleLogin or addy.io**, with their API key or alias export (CSV), including SimpleLogin contacts and addy.io labels, rules and blocklist. Deleted aliases come in deleted, so they can be restored.
- **Export your aliases** as CSV, labels and deleted aliases included. The import reads the file back, so it doubles as a backup.

**Dashboard**
- **Passkey sign-in**, with no password, and an optional recovery code (off by default).
- **Mail categories** (off by default): a decision model ([Clef 2](https://developers.cloudflare.com/workers-ai/models/clef-2/) on Cloudflare Workers AI, or one of another service) marks forwarded mail as spam, marketing or one of your own categories, which you describe in a few words. The marks show in Mailbox and Activity, and in the subject if you like. Mail that is almost certainly spam can be kept in Skipped instead of being forwarded. The model never deletes or refuses mail. See [Mail categories](#12-optional-mail-categories).
- **AI assistant** (off by default): a chat panel that looks up your aliases, mail, activity, rules, blocklist and settings and proposes changes, shown as old value → new value. Nothing changes, and no message is opened, until you approve it. Uses Cloudflare AI Gateway, or any service with an OpenAI- or Anthropic-format API.
- **Cloudflare set up from the dashboard.** With an API token, one button sets up every alias domain: catch-all, reverse-alias domain, routing rule and Email Sending.
- **35 languages**, right to left where needed, in light and dark mode, on phones and desktops.
- **Installs as an app** from the browser (Chrome, Edge, Safari's Add to Home Screen or Dock), with its own window and icon.

**Optional: Mailflare.** If you run [Mailflare](https://github.com/hieunc229/mailflare), it can receive some domains instead and keep a copy of every message; aliasflare then forwards from its webhook and sends replies through Mailflare, so they appear in its Sent folder.

## How it works

```
                        ┌───────────────── aliasflare Worker ─────────────────┐
 sender ──▶ shop@a.com ─┤ Email Routing catch-all of a.com                     │
                        │ removes trackers, adds the banner                    │
                        │ sends it from reply+x7k2…@r.a.com (Email Sending)    ├──▶ you@gmail.com
                        └──────────────────────────────────────────────────────┘
 you@gmail.com ──reply to reply+x7k2…@r.a.com (Email Routing rule reply@r.a.com)
                        │ checks: sender is you, and Cloudflare's DMARC verdict is pass
                        ▼
                 Email Sending ──from shop@a.com──▶ sender
```

## Requirements

- A Cloudflare account. The **Workers Free** plan works: forwards to your own mailbox use Cloudflare Email Sending, which delivers to verified destination addresses on any plan. Mail to other people (replies through reverse aliases, senders' mailto unsubscribe) needs either **Workers Paid** for Email Sending or another sending service (Resend, SMTP2GO, Brevo, Postmark, Mailgun, Amazon SES, Mail.baby, any SMTP server or a custom HTTP request), with each alias domain verified there. Most have a free plan. If you only want to receive, none is needed: choose receive-only forwarding (step 8).
- One or more **alias domains** on Cloudflare. Each one must be a **zone apex** (`a.com`, not `mail.a.com`), because Email Routing has catch-all rules only on the apex, and it should receive no other mail: Email Routing takes over its MX records.

## Setup

### 1. Deploy

**One click:** press **Deploy to Cloudflare** above. Cloudflare copies this repository to your GitHub or GitLab account, creates the D1 database, applies the migrations and deploys the Worker. Later updates: pull this repository into your copy, and each push redeploys.

**By hand:**

```bash
git clone https://github.com/TWME-TW/aliasflare.git
cd aliasflare
npm install
npx wrangler d1 create aliasflare      # copy the database_id into wrangler.jsonc (or a git-ignored wrangler.local.jsonc)
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
```

### 2. Register your passkey & Quick Setup

1. Open `https://aliasflare.<you>.workers.dev/`. You land on the setup page.
2. Get the **one-time setup code**: run `npx wrangler tail aliasflare` and press *Write a new code to the logs* on the setup page; the code appears in the terminal. (It is also in the Worker's logs in the Cloudflare dashboard, under the Worker's *Observability* tab.) To use your own code instead, set a `SETUP_CODE` secret.
3. Enter the code and register a passkey. You are taken straight to the **Quick setup** wizard (`/onboarding`):
   - **Step 1 — Domains & forwarding:** enter your alias domains (e.g. `a.com, b.net`) and default forwarding address, and optionally paste a Cloudflare API token right there to run automatic Email Routing / Email Sending setup in one click (or save and configure DNS / Mailflare later).
   - **Step 2 — Migrate (optional):** import aliases, notes, contacts, labels, rules and blocklist from SimpleLogin, addy.io or CSV. Leaving domains blank automatically detects your custom domains (skipping shared provider domains) and registers them as your alias domains.
   - **Step 3 — Ready:** review the readiness checklist and jump straight into the dashboard.

### 3. Cloudflare (automatic or by hand)

You can run Cloudflare setup right inside the **Quick setup** wizard, or anytime later under **Settings → Domains & connection**. Create a token under *My Profile → API Tokens* with these permissions for the zones:
- Zone → Zone → Read
- Zone → Zone Settings → Edit
- Zone → DNS → Edit
- Zone → Email Routing Rules → Edit
- **Account** → Email Sending → Edit
- **Account** → Workers Scripts → Edit (only for the optional WKD host)

The first four are **zone** permissions: under *Zone Resources*, choose *Include → Specific zone* and add each alias domain's zone, so the token can change no other domain. Email Sending is an **account** permission: under *Account Resources*, include your account.

For each domain this enables Email Routing and points the catch-all at the Worker, enables Email Routing on `r.<domain>` with subaddressing and a rule for `reply@r.<domain>`, and onboards both for Email Sending. With the WKD option ticked it also attaches `openpgpkey.<domain>` to the Worker as a Custom Domain (Cloudflare creates its DNS record and certificate). If your own Wrangler configuration lists custom domains, a deploy replaces this one, so list it there too. A catch-all that already sends mail somewhere else is left unchanged. Running it again is safe. The token is used once and not stored.

**By hand**, for each alias domain `a.com`:
1. Email Routing on `a.com`: enable it; set the catch-all to *Send to a Worker* → `aliasflare`.
2. Email Routing on `r.a.com`: enable it, turn on **subaddressing**, and add the custom address `reply@r.a.com` with *Send to a Worker* → `aliasflare`.
3. Email Sending: onboard `r.a.com` and `a.com`.

A subdomain allows at most 200 routing rules, which is why one rule for `reply@` with subaddressing covers every reverse alias.

### 5. Optional: SimpleLogin and addy.io apps

1. In **Settings → Apps and browser extensions**, turn on *Support SimpleLogin clients*, *Support addy.io clients*, or both.
2. On **API keys**, create one key per app or extension.
3. In the app or extension, choose the self-hosted option and enter the URL shown on the API keys page and the key (SimpleLogin: *API URL*; addy.io: *Instance URL*).

In the addy.io apps, aliases, recipients (your forwarding addresses), domains, labels, rules, the blocklist, failed deliveries and actions on several aliases at once work. aliasflare has no usernames (alias domains take their place), so that screen stays empty; a rule with a regular expression that cannot be matched in linear time (one with a backreference or a lookaround, say) is refused, and a failed delivery can be sent again only while the built-in mailbox keeps a copy (deleting one hides it from the list). Recipient, domain and account settings are changed in aliasflare, not in the app.

**Bitwarden** (and Vaultwarden, which uses the same apps) can create an alias for each new login with its *Forwarded email alias* generator. It is available in the browser extension and the desktop app.

1. Turn on SimpleLogin or addy.io support and create an API key for Bitwarden, as above.
2. In Bitwarden, open **Generator → Username**, choose **Forwarded email alias**, then a service:
   - **SimpleLogin**: *API key* is the key; *Self-host server URL* is your Worker's URL, for example `https://alias.example.com`. The alias prefix comes from the site's name.
   - **Addy.io**: *API access token* is the key; *Domain name* is one of your alias domains; *Self-host server URL* is your Worker's URL. The site's name is saved as the alias's note.
3. Enter the URL **without** `/api` and with `https://`: Bitwarden adds the API path itself.

If a WAF is in front of the Worker, keep `/api/` free of challenges (see step 9).

### 6. Optional: import from SimpleLogin or addy.io

On **Import**, list the domains to bring over, then paste a SimpleLogin or addy.io API key or upload their alias export (CSV). Aliases on SimpleLogin's or addy.io's own domains keep receiving mail there, so leave those out; for your own domains, move them to Cloudflare and add them as alias domains.

### 7. Optional: Mailflare

On **Connection → Mailflare**, enter the Mailflare URL, a **personal** API key (*Settings → API keys*, with `send` and `jmap`, for every mailbox to forward) and the signing secret of a `message.inbound` webhook to the URL shown there (*Admin → Webhooks*, as the primary admin). Domains Mailflare receives need no catch-all in Email Routing, but their reverse-alias domain does need step 4's routing rule. If Mailflare runs on the same account, the `MAILFLARE_SERVICE` service binding keeps requests inside Cloudflare.

### 8. Workers plan and sending provider

On **Connection → Sending mail**, choose your Workers plan (Free is assumed) and what sends replies, with its key:

| Service | What it needs |
| --- | --- |
| Cloudflare Email Sending | Workers Paid to send to other people |
| Resend, SMTP2GO, Brevo, Postmark | an API key |
| Mailgun | an API key and the region (US or EU); each alias domain is a Mailgun sending domain |
| Amazon SES | an IAM access key ID and secret allowed `ses:SendRawEmail`, and the region |
| Mail.baby | your InterServer API key, and optionally the mail order that sends (the first active one otherwise) |
| SMTP server | host, port (587 STARTTLS or 465 TLS; port 25 is closed to Workers), user name and password: works with almost any provider or your own server |
| Custom HTTP request | an https URL, header lines and a JSON body with placeholders such as `{{to}}`, `{{subject}}`, `{{html}}`, `{{attachments}}` or `{{raw}}` (the whole message in base64); the key is `{{api_key}}` |

How much you can send is set by your plan with that service, not by aliasflare.

**Receive only.** If you never want to reply through aliases, set **Settings → How mail is forwarded** to *Unchanged (receive only)*. Email Routing then passes each message on as it is: nothing is sent from your account and no sending service is needed, but tracker removal and the banner are off, and replying writes to the sender from your real address. Blocking, the blocklist, the promotions filter and redirecting a sender keep working. Mail received through Mailflare is always rewritten.

On the Free plan, with 10 ms of CPU and 50 subrequests per request:

- messages larger than 512 KB are forwarded unchanged with Email Routing's own forward (no tracker removal, and replies to them do not go through the alias);
- replies larger than 512 KB are refused with a bounce that says why;
- an API import may make at most 25 requests, so import a large account from a CSV export;
- Cloudflare setup handles at most 2 domains per run.

### 9. Optional: Cloudflare WAF

The Worker already rate limits sign-in and the app APIs, checks origins and signs its links, so a WAF is extra protection, not a requirement. What it adds is stopping unwanted traffic at Cloudflare's edge, before it costs Worker requests (100,000 a day on the Free plan). Mail is not affected either way: Email Routing hands messages to the Worker directly, without passing through the WAF.

**WAF rules only apply to a Custom Domain in your own zone, not to `*.workers.dev`.** Serve aliasflare on a Custom Domain (for example `alias.example.com`), set it as the public URL, then turn the other URLs off in your Wrangler configuration so nobody can go around the rules:

```jsonc
"workers_dev": false,
"preview_urls": false,
```

Who calls which paths decides what may be challenged:

| Path | Called by | Challenge it? |
| --- | --- | --- |
| `/`, `/settings`, `/login`, `/setup`, … | you, in a browser | yes |
| `/unsubscribe/…` | mail providers' servers (one-click unsubscribe POST) and people | **no** |
| `/action/…` | people clicking the banner in a forwarded message | no |
| `/api/…` | the SimpleLogin and addy.io apps and extensions | **no** |
| `/mcp` | AI assistants (MCP clients) | **no** |
| `/webhook` | Mailflare | **no** |
| `/assets/…`, `/favicon.svg` | every page above | no |
| `/manifest.webmanifest`, `/icon-*.png`, `/apple-touch-icon.png` | the browser, installing the dashboard as an app | no |

The files of the last row come from `public/`. The Worker hands them out without reading the database, so that the host for encryption keys (`openpgpkey.…`) shows nothing but keys. Leave them unchallenged like the assets.

Suggested rules (all fit the Free plan: 5 custom rules, 1 rate limiting rule):

1. **Custom rule, Managed Challenge: the sign-in pages.** A browser passes unnoticed; scripts hammering sign-in do not.
   ```
   http.request.method eq "GET" and http.request.uri.path in {"/login" "/setup"}
   ```
2. **Rate limiting rule: sign-in.** On the Free plan the period and the block are 10 seconds, counted per IP, and the expression may only use the path. For example 20 requests per 10 seconds, then block:
   ```
   starts_with(http.request.uri.path, "/login") or starts_with(http.request.uri.path, "/setup")
   ```
3. **Custom rule, Block: the app APIs, if you do not use the apps.** Saves Worker requests on a URL nobody should call.
   ```
   starts_with(http.request.uri.path, "/api/")
   ```
4. **Optional custom rule, Block: the dashboard outside your country.** Replace `TW` with your countries; this also blocks you while travelling or on a VPN elsewhere. The public paths stay open everywhere:
   ```
   not ip.src.country in {"TW"}
   and not starts_with(http.request.uri.path, "/unsubscribe/")
   and not starts_with(http.request.uri.path, "/action/")
   and not starts_with(http.request.uri.path, "/api/")
   and not http.request.uri.path eq "/mcp"
   and not starts_with(http.request.uri.path, "/assets/")
   and not http.request.uri.path in {"/webhook" "/favicon.svg"}
   ```

Keep the Cloudflare Free Managed Ruleset (on by default), **Always Use HTTPS** and a minimum TLS version of 1.2.

**Do not turn on Bot Fight Mode or "I'm Under Attack" mode** for this zone. Bot Fight Mode cannot be skipped by any rule and may challenge non-browser traffic, which here means the apps, mail providers' one-click unsubscribe and the Mailflare webhook. Likewise, never put a challenge on `/unsubscribe/`, `/api/` or `/webhook`: those callers cannot solve one.

### 10. Optional: MCP server for AI assistants

An assistant that speaks MCP (Model Context Protocol) can manage aliases for you: "make me an alias for this shop", "turn off the alias I gave the airline".

1. In **Settings → Apps and browser extensions**, turn on *MCP server for AI assistants*.
2. On **API keys**, create a key with **For: MCP (AI assistants)**. App keys do not work for MCP, and an MCP key does not work for the apps, so you can revoke either alone.
3. Add the server to your assistant as a remote (Streamable HTTP) server at `https://<your domain>/mcp`, sending the key as `Authorization: Bearer <key>`. For Claude Code:
   ```sh
   claude mcp add --transport http aliasflare https://alias.example.com/mcp --header "Authorization: Bearer af_…"
   ```
   Any client that lets you set a request header works the same way. Clients that only sign in with OAuth are not supported.

Tools: `list_domains`, `list_aliases` (search, enabled or disabled, by page), `create_alias` (random or named, with a note), `set_alias_mode` (all, no promotions, none) and `set_alias_note`.

What it cannot do, on purpose: read mail, senders, contacts or activity (text written by strangers, which could steer an assistant), delete anything, or change any setting. If a WAF is in front of the Worker, keep `/mcp` free of challenges like `/api/`.

### 11. Optional: the AI assistant in the dashboard

A chat panel beside every dashboard page: "why did nothing arrive from the shop yesterday?", "what does the gym's last message say?", "keep stored mail for 60 days", "make an alias for the gym". Drag its edge to make it wider or narrower, or double-click the edge for the usual width; each browser remembers its own.

1. Open **Settings → AI assistant** and turn it on.
2. Choose a provider:
   - **Cloudflare AI Gateway** needs no key. It goes through the Worker's `AI` binding (in `wrangler.jsonc`) and your gateway `default`, which Cloudflare creates on first use, or the one you name. Cloudflare bills your account. The default model, DeepSeek V4.1 Flash (`@cf/deepseek-ai/deepseek-v4.1-flash-1214`), needs Workers Paid or prepaid AI Gateway credits. Requests ask the gateway not to log their content.
   - **OpenAI format** or **Anthropic format** needs a model name and usually an API key. Leave the base URL empty for OpenAI or Anthropic itself, or enter another service's. It must be a public https address.
3. Pick a model. The page asks the provider for its models (`/v1/models`) and adds context size, prices and tool support from [models.dev](https://models.dev/), a public catalog that is told only which provider you use. For Cloudflare AI Gateway the catalog is the list. You can always type a name.
   **Thinking effort**, **Longest answer** and the **time limit** for one answer (240 seconds unless you set 10 to 900) are optional. The page shows the levels the model has; other levels may be refused.
   **Your own instructions** are optional too, up to 4,000 characters that go along with every message: how to answer, what your aliases are for. (The assistant answers in the language you write in. It is also told the language of your dashboard, your time zone and the page you have open, so "today" and "this message" work.) They cannot lift the need for your approval, which the Worker enforces, and the assistant cannot change them.
4. Press **Test the saved provider**: it makes one small request and tells you whether the model can call tools, which the assistant needs.

While it works, the panel shows what it is doing (thinking, looking something up, writing), for how long and how many tokens it has written, and **Stop** ends it and keeps what is there. On Workers Paid the answer appears as it is written; on Free it comes in one piece, because reading a stream takes more CPU time than a Free request has. So set your plan under **Domains & connection**. Answers may use Markdown, and the assistant can ask you a question with options to click; you can always answer in your own words instead. If an answer fails, the panel says so and offers to try again.

How it is kept in check:

- **Every change waits for you.** The assistant only proposes. The card you approve is made by the Worker from what it stored, not from what the model says about it, and only that runs, once. A proposal lapses after 15 minutes, and is refused if the value changed in the meantime. You can untick single settings, aliases, messages or senders. Aliases it deletes can be restored, by it or on the dashboard under Deleted, and messages it deletes go to Trash. It can also propose adding a label to aliases or taking one off, blocking and unblocking senders, moving messages back to the inbox, and creating, changing, moving, turning off or deleting rules.
- **It can remember things between conversations**, such as which domain you use for shops. Because it also reads mail written by strangers, it keeps a note only after you approve it, and you see every note on **Settings → AI assistant**, where you can delete them or turn memory off. It keeps at most 50 short notes and sends them to the provider with every message. They stay when conversations are deleted.
- **Some approvals ask for your passkey**: settings that decide where mail goes or who gets in, permanent deletion, and changes to rules that could let mail out: rules that forward mail, call a webhook or turn encryption off, weakening a rule that encrypts, and moving a block rule below one that sends mail out. As on the dashboard, a rule can forward only to your own forwarding addresses. Of a webhook you have already, the assistant sees only the host.
- **It opens no message without asking.** It can list the messages in the built-in mailbox (sender, recipient, subject, date, folder) and search in those. To get the text of messages, at most five at a time, it shows a card like that for a change. **Show the text** on the card lets you look first, at exactly what the assistant would get: plain text without invisible characters, up to 8,000 characters, and the names of attachments but not the files. The cards for moving messages to Trash and deleting them have the same button.
- **Permanent deletion** of messages, or of aliases that are deleted already, is a card of its own, asks for your passkey and cannot be undone. Activity then only says how many there were.
- **Settings that decide where mail goes, who gets in, or what is kept and deleted** are marked on the card and also ask for your passkey: forwarding addresses and method, reverse alias replacement, unsubscribe handling, the DMARC failure warning, alias domains, the app APIs, MCP, IMAP, POP3 and its folders, SMTP and who it may send as, keeping mail to unknown aliases, where stored mail is kept, retention and quota.
- **It cannot** open attachments, send mail, bring back what was deleted for good, or touch passkeys, API keys, encryption keys, the connection to Cloudflare or its own settings. Per-domain unsubscribe choices are not available to it yet.
- **Answers cannot reach out.** Images are not loaded, and only links to pages of this dashboard can be clicked; other addresses are shown as text.
- Approved changes appear in **Activity**.

What leaves the Worker: your messages and whatever the assistant looks up, which includes alias addresses, notes, labels, rules, blocked senders, forwarding addresses and the senders and subjects of mail, go to the provider you chose, with your time zone and the path of the page you have open, and so does the text of messages you let it read. Mail is written by strangers, so a message could try to steer the assistant; that is why nothing happens without your approval. Read the card, not just the chat. Conversations are kept in D1, where only this Worker reads them. The text of a message it read is part of the conversation: deleting the message does not remove it there, deleting the conversation does. The clock button in the panel lists and searches them, and deletes single ones. They are deleted 30 days after their last message; the AI settings page changes that, and 0 keeps them for good. The branch button beside a message starts a new conversation from that point and leaves the old one as it is; the pencil beside one of yours changes it and sends it again, in place of all that followed.

### 12. Optional: mail categories

1. Open **Filters & labels → Categories**, turn on **Sort mail with AI**, and add your own categories if you like. A good description says what belongs in it: "payment requests, receipts and invoices".
2. Look at the marks in **Activity** for a while. Each one shows how sure the model was; from 70% on a message is marked. Clef 2's documentation does not say how well it does with spam or with which languages, so judge it by your own mail.
3. When you trust it, you can put the category in the subject, or have mail that is at least 90% certain to be spam kept in **Skipped** instead of forwarded. It can be sent on from there. When it cannot be kept (the built-in mailbox is off or full), it is forwarded.

**The model.** Cloudflare's Clef 2 is the default and needs no key. Other services can be chosen on the same page; setting one, its address or its account asks for the passkey, because it reads your mail:

| Service | Model when the field is empty | Request |
| --- | --- | --- |
| Cloudflare Workers AI | `@cf/cloudflare/clef-2` (only Clef models) | `AI` binding |
| TypeSafe | `jev-latest` | System One |
| OpenRouter (Jev, Clef, Liquid and others) | `~typesafe/jev-latest` | System One |
| OpenAI | `gpt-6-luna` | Decisions API |
| Baseten | `decision-models/baseten-bison-latest` | System One |
| Another service | none | System One, at the address you give (`…/systemone` or `…/decisions`; otherwise `/systemone` is added) |

The last one is for Microsoft Foundry (`https://<resource>/providers/microsoft/v1/systemone`, with an API key and your deployment's name as the model) and for a model on your own server, such as one served by SGLang. **Try the model** asks the saved one about a made-up scam. Models differ in how sure they say they are, so look at the marks again after a change.

What to know:

- The sender, the subject and about the first 2,000 characters of the text go to the service you chose. Cloudflare lists Clef 2 with zero data retention; for another service, read its terms. Attachments and PGP-encrypted mail are not sent. Mail that aliasflare encrypts for you is read before it is encrypted.
- The service bills you. Clef 2 costs $0.24 per million input tokens in December 2026. A message takes roughly 500 to 3,000 tokens, more with many categories, so 1,000 messages cost well under a dollar. At most 1,000 messages a day are looked at, so a flood of mail cannot run up the bill.
- Your blocklist, blocked senders and rules come first. Mail they stop is not looked at.
- Mail passed on unchanged (receive-only mode, or a large message on the Workers Free plan) is not sorted.
- The model reads what strangers wrote, and a message may try to mislead it. That is why it only marks mail or keeps it in Skipped. Without an answer within five seconds, the message is forwarded as usual.

### Environment overrides

These variables or secrets win over the dashboard: `PUBLIC_URL`, `SIGNING_SECRET`, `SETUP_CODE`, `CLOUDFLARE_API_TOKEN`, `WORKER_NAME`, `MAILFLARE_URL`, `MAILFLARE_API_KEY`, `WEBHOOK_SECRET`, `OUTBOUND_PROVIDER` (`cloudflare`, `resend`, `smtp2go`, `brevo`, `postmark`, `mailgun`, `ses`, `mailbaby`, `smtp` or `custom`), `OUTBOUND_API_KEY`, `OUTBOUND_OPTIONS` (a JSON object with the provider's other fields, such as the SMTP server or the Mailgun region), `WORKERS_PLAN` (`free` or `paid`), `AI_PROVIDER` (`cloudflare`, `openai` or `anthropic`), `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, `AI_GATEWAY`, `AI_EFFORT` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`), `AI_MAX_TOKENS`, `AI_TIMEOUT` (seconds), `DECISION_PROVIDER` (`cloudflare`, `typesafe`, `openrouter`, `openai`, `baseten` or `systemone`), `DECISION_BASE_URL`, `DECISION_API_KEY`, `DECISION_MODEL`.

A value that cannot be used stops the Worker with a clear error. A bad `AI_*` value stops only the assistant; **Settings → AI assistant** says which one.

## Security model

Found a vulnerability? Please report it privately as described in [SECURITY.md](SECURITY.md).

- **Stored mail** in the built-in mailbox is removed by the daily cleanup after the retention you set (30 days by default, 0 keeps it forever). Trash is emptied after 30 days at most, whatever the retention. Both go on while the mailbox is turned off, so download what you want to keep or set the retention to 0.
- **Activity** (forwards and other events, with subjects) is kept for a year and then removed by a daily cleanup; deleting an alias for good removes its activity at once, and its mail in the built-in mailbox too. What is too much mail for one request goes to Trash and is removed by the next daily cleanup.

- **Dashboard.** Passkey (WebAuthn) sign-in with user verification. The first passkey needs the one-time setup code. Sessions are stored server-side, end on sign-out or when their passkey is removed, and use `__Host-` cookies; every change checks the origin, and sign-in is rate limited. Adding or removing a passkey, adding an API key, forwarding mail to an address it did not go to before, turning on a rule that calls a new webhook, sending mail through another provider, server or account, connecting the assistant or the sorting of mail to another service, sending a stored key to a new address, moving the mailbox copies to another S3 server or bucket, putting another host in the links of forwarded mail, replacing the webhook secret or the Mailflare API key, adding an encryption key for a forwarding address, stopping a rule from holding mail back from a later one that sends it on, or anything that could let mail out unencrypted (replacing, turning off or deleting an encryption key, publishing, replacing or deleting the key of an alias, or a rule that turns encryption off or no longer turns it on) asks for the passkey again (a confirmation lasts five minutes), so a stolen session cookie cannot gain access that outlives the session or lock you out. **Passkeys** lists the signed-in browsers (browser, system, country, last active) and signs out any one of them, or all but the current one.
- **Reverse aliases** accept mail only from the alias's forwarding address with Cloudflare's own `dmarc=pass`, and only on the alias's own reverse-alias domain. The message must name the reverse alias in To or Cc (or have only Bcc recipients), and your mail server must have signed that or sent it straight here, so an old message of yours that someone sends to it again does not go out. They contain at least 8 random characters.
- **Links in forwarded mail** (unsubscribe, block, disable) are signed, work once and expire after 90 days. `GET` only shows a confirmation. Replies never carry the banner or these links to the correspondent.
- **App API keys** are random 238-bit values; only their SHA-256 hash is stored. Both client APIs are off by default and rate limited. As in SimpleLogin and addy.io, an app can add a forwarding address, have a rule call a new webhook, change a rule that blocks mail, add or replace an encryption key, or turn encryption off, with its key alone. If you do not need that, turn off **Let apps send mail to new places** in Settings, so a leaked app key cannot do it either (turning it on again asks for the passkey).
- **Secrets.** The Cloudflare token is never stored. The optional Mailflare API key and webhook secret are stored in D1 unless set as secrets.
- **Recovery code** (optional, off by default). Turned on under **Passkeys**, it registers a new passkey when all others are lost. It is a random 140-bit code, shown once; only its SHA-256 hash is stored. It cannot sign in by itself: using it registers a new passkey, removes all earlier ones, signs out every device and ends the code, in one step. The use is recorded in Activity and mailed to the default forwarding address, without any link. Making, replacing or turning off the code asks for the passkey again. Anyone who has the code can take over the dashboard, so keep it offline, away from the password manager that holds your passkeys.
- **Replace all passkeys**, under **Passkeys**, does the same from a signed-in session after confirming a current passkey. API keys and mail passwords keep working after either one unless you tick the box to revoke them.
- **Passkeys belong to an address.** A passkey works only on the hostname it was added on. To move the dashboard to another domain, keep the old address working (it still takes your passkeys), use the recovery code on the new address, or reset the passkeys as below.
- **Lost all your passkeys, and no recovery code?** In the Cloudflare dashboard, open **Storage & databases → D1 → aliasflare → Console** and run `DELETE FROM passkeys`, or run `npx wrangler d1 execute aliasflare --remote --command "DELETE FROM passkeys"`. Then open the dashboard and register again with a new setup code. A session needs its passkey to exist, so this also ends every session those passkeys had.

## Limitations

- Alias domains must be zone apexes for Email Routing. A subdomain can still be received by Mailflare.
- Mail that is skipped (blocked, forwarding off) is dropped, since Email Routing keeps no copy. With Mailflare, it stays in Mailflare.
- Through the apps, PGP, labels, usernames and account settings are not available.

## Development

```bash
npm install
npm run check
cp .dev.vars.example .dev.vars && npm run db:migrate:local && npm run dev
```

To skip reading the setup code from the logs, uncomment `SETUP_CODE` in `.dev.vars`.

Translations live in `src/locales/`. A test fails if any language misses a key or a placeholder.

## License

MIT
