[← README](../README.md)

# Workers plan and sending mail

The **Workers Free** plan is enough to forward mail to your own inbox: Cloudflare Email Sending delivers to verified destination addresses on any plan, so each forwarding address has to be verified in Email Routing. Mail to other people (your replies, and unsubscribing by mail for you) needs a service that sends it: Cloudflare Email Sending on Workers Paid, or one of the others below, with each alias domain verified there. Most have a free plan. If you only want to receive, none is needed: see [Receive only](#receive-only).

## Services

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

## Receive only

If you never want to reply through aliases, set **Settings → How mail is forwarded** to *Unchanged (receive only)*. Email Routing then passes each message on as it is: nothing is sent from your account and no sending service is needed, but tracker removal and the banner are off, and replying writes to the sender from your real address. Blocking, the blocklist, the promotions filter and redirecting a sender keep working. Mail received through Mailflare is always rewritten.

## Limits of the Free plan

On the Free plan, with 10 ms of CPU and 50 subrequests per request:

- messages larger than 512 KB are forwarded unchanged with Email Routing's own forward (no tracker removal, and replies to them do not go through the alias);
- replies larger than 512 KB are refused with a bounce that says why;
- an API import may make at most 25 requests, so import a large account from a CSV export;
- Cloudflare setup handles at most 2 domains per run.
