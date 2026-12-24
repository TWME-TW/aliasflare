# aliasflare

**Email aliases like SimpleLogin and addy.io, on your own Cloudflare Worker.** Bring your aliases over and keep the apps you use.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/TWME-TW/aliasflare)

Give every site its own address on your domains. aliasflare forwards their mail to the inbox you already use, like Gmail. When you reply there, the reply goes out from the alias, so the other side never sees your real address.

**[Try the demo →](https://twme-tw.github.io/aliasflare/)** Look around the dashboard with made-up data, in 35 languages. Nothing you do there is saved or sent.

## Coming from SimpleLogin or addy.io?

- **Move your aliases.** Paste an API key or upload the CSV export. The aliases on your own domains come over with their notes, forwarding addresses, on or off state, dates and counts, and so do SimpleLogin contacts and addy.io labels, rules and blocklist. **[How to move →](docs/migrating.md)**
- **Keep your apps.** aliasflare speaks both APIs, so the official SimpleLogin and addy.io apps and browser extensions work with it. So does Bitwarden's alias generator. **[Connect an app →](docs/apps.md)**

Aliases on their shared domains, such as `simplelogin.com`, belong to them and cannot move.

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

- **Reply from the alias.** Each correspondent gets a reverse alias; mail you send to it goes out from your alias. Write to someone new the same way.
- **Your domains stay apart.** Any number of alias domains, each with its own reverse-alias domain, so nothing ties them together.
- **One inbox or several.** An alias forwards to your default address, or to up to 10 of its own.
- **Less tracking and spam.** Tracker removal, one-click unsubscribe, blocking from a banner in each message, a blocklist, rules and labels.
- **Encryption.** PGP for the mail forwarded to you (needs Workers Paid), and Web Key Directory for your aliases.
- **Built-in mailbox** for mail that was not forwarded, in the dashboard or, through a small bridge, in a mail app.
- **AI, only if you turn it on.** An assistant in the dashboard that proposes changes and waits for your approval, and an MCP server for the one you already use.
- **Passkey sign-in**, light and dark mode, and a dashboard that installs as an app.

**[All features and limitations →](docs/features.md)**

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

- **A Cloudflare account.** The Workers Free plan is enough to forward mail to your own inbox. Replies to other people need Workers Paid or another [sending service](docs/sending.md); most have a free plan.
- **One or more domains on Cloudflare**, each a zone apex (`a.com`, not `mail.a.com`) that receives no other mail: Email Routing takes over its MX records.

## Setup

1. Press **Deploy to Cloudflare** above. Cloudflare copies this repository to your GitHub or GitLab account, creates the database and deploys the Worker.
2. Open `https://aliasflare.<you>.workers.dev/` and press *Write a new code to the logs*. The one-time setup code appears in the Worker's logs, under its *Observability* tab in the Cloudflare dashboard. Enter it and register a passkey.
3. The quick setup asks for your domains and your forwarding address, sets them up in Cloudflare with an API token, and imports your aliases from SimpleLogin or addy.io.

**[Setup in detail, or by hand →](docs/setup.md)**

## Documentation

| | |
| --- | --- |
| [Setup](docs/setup.md) | Deploy, the API token's permissions, setup by hand, Mailflare, environment variables |
| [Moving from SimpleLogin or addy.io](docs/migrating.md) | The steps, and what comes along |
| [Apps](docs/apps.md) | SimpleLogin, addy.io, Bitwarden, mail apps and MCP |
| [Sending mail](docs/sending.md) | Services for replies, receive only, limits of the Free plan |
| [Features](docs/features.md) | Everything it does, and its limitations |
| [AI assistant](docs/assistant.md) | Providers, what it may do, what leaves the Worker |
| [Security model](docs/security.md) | How access is protected, and what to do if you lose your passkeys |
| [Cloudflare WAF](docs/waf.md) | Optional rules, and the paths never to challenge |
| [Bridge](bridge/README.md) | IMAP, POP3 and SMTP for mail apps |
| [Development](docs/development.md) | Running it locally, translations, the demo site |

Found a vulnerability? Please report it privately as described in [SECURITY.md](SECURITY.md).

## License

MIT
