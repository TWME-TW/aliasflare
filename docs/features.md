[← README](../README.md)

# Features

## Aliases and replies

- **Any number of alias domains.** Mail to any address on them arrives (an Email Routing catch-all), and you can create aliases ahead of time on the alias page or from the apps. Mail creates at most 1,000 new aliases a day, 200 of them from one sender domain, so mail to thousands of made-up addresses does not fill the list; both limits can be changed or removed in Settings. Sending from new addresses over SMTP has the same daily allowance of its own. You can also turn this off for all alias domains or for some (addy.io's catch-all setting).
- **Forward to your real inbox.** Every alias forwards to a default address, or to up to 10 of its own: each of them gets every message, and you can reply from any of them.
- **Reply through reverse aliases.** Each correspondent gets a private address. Mail you send to it goes out from the alias. Your real address is also replaced in calendar answers, in delivery and read reports and in the headers of attached messages (not inside their encoded parts). The answer to an invitation goes back through a reverse alias too, not straight to its organizer, unless the message was passed on unchanged (receive-only mode, encrypted mail).
- **One reverse-alias domain per alias domain.** Correspondents of `shop@a.com` write to `reply+…@r.a.com`, those of `me@b.net` to `reply+…@r.b.net`. Nothing a correspondent sees ties your domains together, and a reverse alias only works on its own domain.
- **Write to someone new.** Create a reverse alias for any address and start the conversation from your real inbox.
- **Inline send addresses (addy.io style).** From your own mailbox, write to `alias+recipient=domain.com@alias-domain` and the message goes out from `alias@alias-domain` to `recipient@domain.com`, with no reverse alias created first. If `alias@alias-domain` does not exist yet on an active alias domain, it is created automatically after proving the sender is the owner (a destination address that passes DMARC); deleted aliases are not resurrected. Mail from anyone else, or without a DMARC pass, is handled as ordinary mail to that address, and automatic replies are never sent on this way.
- **Threading.** Message-IDs are mapped both ways, so conversations stay threaded on both sides.

## SimpleLogin-style settings

- **Sender address format.** How the original sender appears on forwarded mail: `John Wick - john at wick.com`, `John Wick - john(a)wick.com`, `John Wick`, `john at wick.com`, or no name.
- **Reverse alias replacement.** In your replies, reverse aliases in the body become the real address, and your real address becomes the alias.
- **Include sender address in reverse alias.** New reverse aliases can read `john_at_wick_com_x7k2p9@…` instead of a random string.
- **One-click unsubscribe** (RFC 8058). Your mail client's Unsubscribe button disables the alias, blocks that sender, sends that sender's mail to another address (a mailbox for newsletters, say), or runs the sender's own unsubscribe on your behalf, with a fallback of your choice when that fails. Each alias domain can have its own setting, and any contact can be given its own forwarding address on the alias page.

## Privacy and control

With ideas from addy.io, Firefox Relay, DuckDuckGo Email Protection and SimpleLogin.

- **Tracker removal.** Drops tracking pixels and strips tracking parameters (`utm_*`, `fbclid`, `mc_eid`, …) from links.
- **Forwarding banner** with the alias, the sender, how many trackers were removed, one-click **Block sender** and **Disable alias**, and a warning (also in the subject) when the sender failed DMARC. Where the banner cannot go, because it is off or the message is signed, a warning meant for the banner is in the subject.
- **Forwarding modes per alias.** *Forward everything*, *Block promotions* (list mail) or *Forward nothing*. The dashboard asks before it stops forwarding.
- **Blocklist** of addresses, or domains with their subdomains, across all aliases.
- **Contacts of all aliases** in one list, with their reverse aliases: find someone by address, name or alias, and block, unblock or delete several at once.
- **Search and batch editing** of the alias list, and **notes** edited in place.
- **PGP encryption** (off by default, as in addy.io): add the public key of a forwarding address on the Encryption page and turn it on, and mail forwarded there goes out as PGP/MIME, optionally with the subject hidden inside. An app can choose inline PGP instead, which is used for text without attachments and only while the subject is not to be hidden. Mail is never sent in the clear to such an address: in receive-only mode it is not delivered. Mail that is PGP encrypted or signed already (PGP/MIME) keeps its body exactly as it came, so it still decrypts and its signature still holds; it gets no banner, and is not encrypted a second time. A signed message is rebuilt after all, without its signature, when it is an invitation (your answer would otherwise go out from your real address) or when a rule removes its attachments. Needs the **Workers Paid** plan, since encrypting takes more than the Free plan's 10 ms of CPU. Uses [OpenPGP.js](https://github.com/openpgpjs/openpgpjs) (LGPL-3.0).
- **Web Key Directory (WKD) per alias**, off by default: publish a public key made for one alias, and senders' apps find it and encrypt mail to that alias, which is then forwarded untouched. **Generate a key pair** makes one in your browser: the public key is filled in, the private key is saved as a file for your mail app and never sent to the Worker. Keys are served on `openpgpkey.<alias domain>` (WKD's advanced method), so the domain's own website is not touched: tick the WKD option in the Cloudflare setup on **Connection** (it attaches that host to the Worker as a Custom Domain), or add a proxied DNS record for that host and the Worker route `openpgpkey.<alias domain>/*` yourself. Only key lookups answer on that host. A key that names any other address, or is used for another alias or a forwarding address, is refused, so it cannot tie aliases together.
- **Labels** to group aliases: filter the list by one, or add one to many aliases at once.
- **Rules** (as in addy.io): when the sender, subject or alias is, contains, starts or ends with (or is not, …) the values you give, block the message, replace its subject or sender name, forward it to another of your forwarding addresses, remove its attachments, hide the banner (not on mail that failed DMARC) or call a webhook (on mail that failed DMARC, a rule about the sender only blocks, quarantines or removes attachments; these three also go by the envelope sender and every other address in From): a signed JSON POST with the alias, sender and subject, never the message itself, at most 300 a minute to one address unless you change that in Settings. They can act on replies too, in the order you choose. A rule from an app that uses something aliasflare cannot do, such as a regular expression with a backreference, is refused rather than saved in part.

## Mailbox

- **Built-in mailbox** (on by default). Keeps mail that was not forwarded (blocked, forwarding off), mail that could not be delivered, and copies of what you send from the dashboard or a mail app, for 30 days and up to 100 MB unless you change that. Search and download it, or write a new message. Mail that was held back or failed can still be forwarded, one message or several at once, in the mailbox or on the page of its alias: it goes out even while the alias is off or the sender blocked, and nothing changes for the next message. It is stored in D1, in R2 (uncomment `r2_buckets` in `wrangler.jsonc`) or in S3-compatible storage (**Connection**).
- **Mail apps** (off by default). Read that mail over IMAP or POP3 and send from your aliases over SMTP, through a small [bridge](../bridge/README.md) you run yourself with Docker. Each app gets a password of its own.

## Apps and browser extensions

- **SimpleLogin and addy.io clients.** Turn on either API in Settings, create an API key, and point the official SimpleLogin or addy.io app or browser extension at your Worker. Bitwarden's alias generator works too. See [Apps](apps.md).
- **MCP server** for AI assistants: list, create and switch aliases and edit their notes. It never sees mail, senders or activity. See [MCP server](apps.md#mcp-server-for-ai-assistants).
- **Import from SimpleLogin or addy.io**, with their API key or alias export (CSV), including SimpleLogin contacts and addy.io labels, rules and blocklist. Deleted aliases come in deleted, so they can be restored. See [Moving from SimpleLogin or addy.io](migrating.md).
- **Export your aliases** as CSV, labels and deleted aliases included. The import reads the file back, so it doubles as a backup.

## Dashboard

- **Passkey sign-in**, with no password, and an optional recovery code (off by default).
- **AI assistant** (off by default): a chat panel that looks up your aliases, mail, activity, statistics, contacts, rules, blocklist and settings and proposes changes, shown as old value → new value. Nothing changes, and no message is opened, until you approve it. Uses Cloudflare AI Gateway, or any service with an OpenAI- or Anthropic-format API. See [AI assistant](assistant.md).
- **Statistics and activity.** How many messages were forwarded, skipped or failed on each of the last 7, 30 or 90 days, or in any period of the last year you choose, replies and sent mail, trackers removed and the busiest aliases; each alias page has its own totals. Periods of more than three months are shown by the week. The activity list can be narrowed by type, status, alias and dates, and downloaded as CSV.
- **Cloudflare set up from the dashboard.** With an API token, one button sets up every alias domain: catch-all, reverse-alias domain, routing rule and Email Sending.
- **35 languages**, right to left where needed, in light and dark mode, on phones and desktops.
- **Installs as an app** from the browser (Chrome, Edge, Safari's Add to Home Screen or Dock), with its own window and icon.

## Mailflare (optional)

If you run [Mailflare](https://github.com/hieunc229/mailflare), it can receive some domains instead and keep a copy of every message; aliasflare then forwards from its webhook and sends replies through Mailflare, so they appear in its Sent folder.

## Limitations

- Alias domains must be zone apexes for Email Routing. A subdomain can still be received by Mailflare.
- Email Routing keeps no copy of mail. What is skipped (blocked, forwarding off) stays only in the built-in mailbox, and is dropped when you turn that off, or turn off keeping that kind of mail. With Mailflare, it also stays in Mailflare.
- The built-in mailbox keeps only the headers and a short preview of a message larger than its limit: 512 KB unless you change it, and at most 1,400 KB in D1 or 25 MB in R2 and S3.
- The apps cannot add usernames or random characters to custom aliases, and cannot change connection settings or keys to aliasflare itself. SimpleLogin apps cannot add forwarding addresses.
