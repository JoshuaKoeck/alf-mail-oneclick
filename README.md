# Mail for your customers

[![Deploy on Alf](https://runalf.com/deploy-button.svg)](https://runalf.com/deploy?url=https://github.com/JoshuaKoeck/alf-mail-oneclick)

Email on your customers' own domains, run by you. Made for web agencies that give every customer a mailbox with their website.

- **One button per customer.** Enter the customer's domain and a first mailbox. The panel creates the domain on the mail server, makes its DKIM key and the mailbox, and shows the login details to send the customer.
- **DNS, checked for you.** Four records per domain (MX, SPF, DKIM, DMARC), each with a copy button and a live check every 20 seconds. An SPF record the domain already has is merged, not doubled. Optional records let Outlook and Thunderbird find the server by themselves.
- **More mailboxes in seconds.** **+ Postfach** next to a customer: address, name, done. Passwords are generated; reset one with a click. Extra addresses (kontakt@, bestellung@) land in the same mailbox.
- **A link for each customer.** If you like, customers get a page of their own where they add mailboxes and reset passwords, up to a number you set, without access to anything else.
- **No mail server setup.** Stalwart starts configured: no setup wizard, no port 8080 to open, no CORS switch. The server's TLS certificate comes from Let's Encrypt as soon as its DNS record is there.

## What it runs

| Service | What | Size |
| --- | --- | --- |
| `stalwart` | [Stalwart](https://stalw.art) 1.3: SMTP, IMAP, JMAP, spam filter. A dedicated IP with ports 25, 465, 587, 993 and 443. | 1 GB, volumes 1 GB + 10 GB |
| `panel` | The panel (German), a small Node app talking to Stalwart's API. | 256 MB, volume 1 GB |
| `webmail` | [Bulwark](https://bulwarkmail.org), webmail for all customers. | 512 MB, volume 1 GB |

The dedicated IP costs $5 a month. Mail leaves from it, and Alf sets its reverse DNS on request.

## After deploying

Sign in to the panel with `PANEL_PASSWORD`. Under **Server** it shows the mail server's IP, which it takes from Alf by itself, and the two steps left: one `A` record for the mail server name, and the reverse DNS, which Alf sets on request. Then **+ Neuer Kunde**.

Customers use their full address to sign in, in the webmail or in any mail app (IMAP 993, SMTP 465, both SSL/TLS, at the mail server name).
