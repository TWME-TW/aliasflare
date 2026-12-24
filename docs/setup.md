[← README](../README.md)

# Setup

1. [Deploy](#deploy)
2. [Register your passkey and run the quick setup](#passkey-and-quick-setup)
3. Set up Cloudflare [from the dashboard](#cloudflare-from-the-dashboard) or [by hand](#cloudflare-by-hand)
4. Choose [what sends your replies](sending.md)

Coming from SimpleLogin or addy.io? See [Moving from SimpleLogin or addy.io](migrating.md) too.

Each **alias domain** must be a zone apex on Cloudflare (`a.com`, not `mail.a.com`), because Email Routing has catch-all rules only on the apex. It should receive no other mail: Email Routing takes over its MX records.

## Deploy

**One click:** press **Deploy to Cloudflare** in the [README](../README.md). Cloudflare copies this repository to your GitHub or GitLab account, creates the D1 database, applies the migrations and deploys the Worker. Later updates: pull this repository into your copy, and each push redeploys.

**By hand:**

```bash
git clone https://github.com/TWME-TW/aliasflare.git
cd aliasflare
npm install
npx wrangler d1 create aliasflare      # copy the database_id into wrangler.jsonc (or a git-ignored wrangler.local.jsonc)
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
```

## Passkey and quick setup

1. Open `https://aliasflare.<you>.workers.dev/`. You land on the setup page.
2. Get the **one-time setup code**: run `npx wrangler tail aliasflare` and press *Write a new code to the logs* on the setup page; the code appears in the terminal. (It is also in the Worker's logs in the Cloudflare dashboard, under the Worker's *Observability* tab.) To use your own code instead, set a `SETUP_CODE` secret.
3. Enter the code and register a passkey. You are taken straight to the **Quick setup** wizard (`/onboarding`):
   - **Step 1 — Domains & forwarding:** enter your alias domains (e.g. `a.com, b.net`) and default forwarding address, and optionally paste a Cloudflare API token right there to run automatic Email Routing / Email Sending setup in one click (or save and configure DNS / Mailflare later).
   - **Step 2 — Migrate (optional):** import aliases, notes, contacts, labels, rules and blocklist from SimpleLogin, addy.io or CSV. Leaving domains blank automatically detects your custom domains (skipping shared provider domains) and registers them as your alias domains.
   - **Step 3 — Ready:** review the readiness checklist and jump straight into the dashboard.

## Cloudflare, from the dashboard

You can run Cloudflare setup right inside the **Quick setup** wizard, or anytime later under **Settings → Domains & connection**. Create a token under *My Profile → API Tokens* with these permissions for the zones:
- Zone → Zone → Read
- Zone → Zone Settings → Edit
- Zone → DNS → Edit
- Zone → Email Routing Rules → Edit
- **Account** → Email Sending → Edit
- **Account** → Workers Scripts → Edit (only for the optional WKD host)

The first four are **zone** permissions: under *Zone Resources*, choose *Include → Specific zone* and add each alias domain's zone, so the token can change no other domain. Email Sending is an **account** permission: under *Account Resources*, include your account.

For each domain this enables Email Routing and points the catch-all at the Worker, enables Email Routing on `r.<domain>` with subaddressing and a rule for `reply@r.<domain>`, and onboards both for Email Sending. With the WKD option ticked it also attaches `openpgpkey.<domain>` to the Worker as a Custom Domain (Cloudflare creates its DNS record and certificate). If your own Wrangler configuration lists custom domains, a deploy replaces this one, so list it there too. A catch-all that already sends mail somewhere else is left unchanged. Running it again is safe. The token is used once and not stored.

## Cloudflare, by hand

For each alias domain `a.com`:

1. Email Routing on `a.com`: enable it; set the catch-all to *Send to a Worker* → `aliasflare`.
2. Email Routing on `r.a.com`: enable it, turn on **subaddressing**, and add the custom address `reply@r.a.com` with *Send to a Worker* → `aliasflare`.
3. Email Sending: onboard `r.a.com` and `a.com`.

A subdomain allows at most 200 routing rules, which is why one rule for `reply@` with subaddressing covers every reverse alias.

## Mailflare (optional)

On **Connection → Mailflare**, enter the Mailflare URL, a **personal** API key (*Settings → API keys*, with `send` and `jmap`, for every mailbox to forward) and the signing secret of a `message.inbound` webhook to the URL shown there (*Admin → Webhooks*, as the primary admin). Domains Mailflare receives need no catch-all in Email Routing, but their reverse-alias domain does need the routing rule for `reply@` [above](#cloudflare-by-hand). If Mailflare runs on the same account, the `MAILFLARE_SERVICE` service binding keeps requests inside Cloudflare.

## Environment variables

These variables or secrets win over the dashboard: `PUBLIC_URL`, `SIGNING_SECRET`, `SETUP_CODE`, `CLOUDFLARE_API_TOKEN`, `WORKER_NAME`, `MAILFLARE_URL`, `MAILFLARE_API_KEY`, `WEBHOOK_SECRET`, `OUTBOUND_PROVIDER` (`cloudflare`, `resend`, `smtp2go`, `brevo`, `postmark`, `mailgun`, `ses`, `mailbaby`, `smtp` or `custom`), `OUTBOUND_API_KEY`, `OUTBOUND_OPTIONS` (a JSON object with the provider's other fields, such as the SMTP server or the Mailgun region), `WORKERS_PLAN` (`free` or `paid`), `AI_PROVIDER` (`cloudflare`, `openai` or `anthropic`), `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, `AI_GATEWAY`, `AI_EFFORT` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`), `AI_MAX_TOKENS`, `AI_TIMEOUT` (seconds), and for S3-compatible storage of the built-in mailbox `MAILBOX_S3_ENDPOINT`, `MAILBOX_S3_BUCKET`, `MAILBOX_S3_REGION`, `MAILBOX_S3_ACCESS_KEY_ID`, `MAILBOX_S3_SECRET_ACCESS_KEY`, `MAILBOX_S3_PATH_STYLE` (`true` or `false`), `MAILBOX_S3_PREFIX`.

A value that cannot be used stops the Worker with a clear error. A bad `AI_*` value stops only the assistant; **Settings → AI assistant** says which one.
