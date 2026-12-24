[← README](../README.md)

# Apps

## SimpleLogin and addy.io apps

aliasflare speaks the APIs of both, so their official apps and browser extensions work with it.

1. In **Settings → Apps and browser extensions**, turn on *Support SimpleLogin clients*, *Support addy.io clients*, or both.
2. On **API keys**, create one key per app or extension.
3. In the app or extension, choose the self-hosted option and enter the URL shown on the API keys page and the key (SimpleLogin: *API URL*; addy.io: *Instance URL*).

In the addy.io apps, aliases, recipients (your forwarding addresses), domains, labels, rules, the blocklist, failed deliveries and actions on several aliases at once work. aliasflare has no usernames (alias domains take their place), so that screen stays empty; a rule with a regular expression that cannot be matched in linear time (one with a backreference or a lookaround, say) is refused, and a failed delivery can be sent again only while the built-in mailbox keeps a copy (deleting one hides it from the list). The apps can change recipients, domains and account settings too, unless you turn off *Let apps change settings*. A domain added in an app still has to be [set up in Cloudflare](setup.md#cloudflare-from-the-dashboard).

## Bitwarden

Bitwarden (and Vaultwarden, which uses the same apps) can create an alias for each new login with its *Forwarded email alias* generator. It is available in the browser extension and the desktop app.

1. Turn on SimpleLogin or addy.io support and create an API key for Bitwarden, as above.
2. In Bitwarden, open **Generator → Username**, choose **Forwarded email alias**, then a service:
   - **SimpleLogin**: *API key* is the key; *Self-host server URL* is your Worker's URL, for example `https://alias.example.com`. The alias prefix comes from the site's name.
   - **Addy.io**: *API access token* is the key; *Domain name* is one of your alias domains; *Self-host server URL* is your Worker's URL. The site's name is saved as the alias's note.
3. Enter the URL **without** `/api` and with `https://`: Bitwarden adds the API path itself.

If a WAF is in front of the Worker, keep `/api/` free of challenges: see [Cloudflare WAF](waf.md).

## Mail apps (IMAP, POP3 and SMTP)

Read the built-in mailbox and send from your aliases in an ordinary mail app, through a small bridge you run yourself with Docker: see the [bridge's README](../bridge/README.md).

## MCP server for AI assistants

An assistant that speaks MCP (Model Context Protocol) can manage aliases for you: "make me an alias for this shop", "turn off the alias I gave the airline".

1. In **Settings → Apps and browser extensions**, turn on *MCP server for AI assistants*.
2. On **API keys**, create a key with **For: MCP (AI assistants)**. App keys do not work for MCP, and an MCP key does not work for the apps, so you can revoke either alone.
3. Add the server to your assistant as a remote (Streamable HTTP) server at `https://<your domain>/mcp`, sending the key as `Authorization: Bearer <key>`. For Claude Code:
   ```sh
   claude mcp add --transport http aliasflare https://alias.example.com/mcp --header "Authorization: Bearer af_…"
   ```
   Any client that lets you set a request header works the same way. Clients that only sign in with OAuth are not supported.

Tools: `list_domains`, `list_aliases` (search, enabled or disabled, by page), `create_alias` (random or named, with a note), `set_alias_mode` (all, no promotions, none) and `set_alias_note`.

What it cannot do, on purpose: read mail, senders, contacts or activity (text written by strangers, which could steer an assistant), delete anything, or change any setting. With **Let apps send mail to new places** turned off, it also cannot change a note that a rule protecting the alias's mail goes by. If a WAF is in front of the Worker, keep `/mcp` free of challenges like `/api/`: see [Cloudflare WAF](waf.md).
