[← README](../README.md)

# Moving from SimpleLogin or addy.io

aliasflare takes over your aliases on **your own domains**, with their history. Afterwards you can keep using the [SimpleLogin or addy.io app](apps.md) you have, connected to your own server.

Aliases on SimpleLogin's or addy.io's shared domains (such as `simplelogin.com` or `anonaddy.me`) belong to them and keep receiving mail there, so they are left out.

## Steps

1. [Set up aliasflare](setup.md) up to the quick setup. Its second step is this import; later it is on the **Import** page. Leave the Cloudflare token out for now, so your mail keeps arriving at SimpleLogin or addy.io until step 5.
2. Paste an API key, or upload the alias export (CSV):
   - **SimpleLogin:** account menu → *API Keys*.
   - **addy.io:** *Settings → API keys*.

   The key is used for this import only and is not saved. If you host SimpleLogin or addy.io yourself, change the server address too.
3. Leave the domains empty to find your own domains automatically, or list the ones to bring over.
4. Look through the alias list, and connect [your app](apps.md) if you use one.
5. Switch the mail over. The domain has to be on Cloudflare. Delete the MX records of SimpleLogin or addy.io from its DNS, as Email Routing needs its own, then [set up the domain](setup.md#cloudflare-from-the-dashboard). From then on its mail arrives here, and aliases you had turned off are off from the first message.

Importing again is safe: aliases that are here already keep their settings, and only their imported history is refreshed.

## What comes along

| | SimpleLogin (API) | addy.io (API) | CSV export |
| --- | --- | --- | --- |
| Note, display name, on or off, pin | yes | yes | what the file has |
| Forwarding addresses, up to 10 for each alias | yes | yes | yes |
| Creation date, and how many messages were forwarded, blocked and replied to | yes | yes, and sent | what the file has |
| When that last happened | the latest activity only | each of them | what the file has |
| Deleted aliases, which you can restore | no | yes | what the file has |
| Contacts | if you tick it | no | no |
| Labels | no | yes | from aliasflare's own export |
| Rules and blocklist | no | yes | no |

- **Forwarding addresses** that are new here are used only when you tick *Use their forwarding addresses*, as each of them can send mail through your reverse aliases. Otherwise the alias forwards to your default address.
- **Aliases you deleted at SimpleLogin** do not come along, so mail to one of them creates a new alias here. To prevent that, untick the domain under *Create aliases from incoming mail* in Settings.
- **Contacts** get new reverse aliases. The reverse aliases SimpleLogin gave them keep working only at SimpleLogin.
- **Rules** that use something aliasflare does not do are listed after the import, so you can add them again by hand.
- On the Workers **Free** plan an API import may make at most 25 requests, so import a large account from a CSV export.
