# Mail for your customers

[![Deploy on Alf](https://runalf.com/deploy-button.svg)](https://runalf.com/deploy?url=https://github.com/JoshuaKoeck/alf-mail-oneclick)

Email on your customers' own domains, run by you. Made for web agencies that give every customer a mailbox with their website.

- **One button per customer.** Enter the customer's domain and a first mailbox. The panel creates the domain on the mail server, makes its DKIM key and the mailbox, and shows the login details to send the customer.
- **DNS, checked for you.** Four records per domain (MX, SPF, DKIM, DMARC), each with a copy button and a live check every 20 seconds. An SPF record the domain already has is merged, not doubled. Optional records let Outlook and Thunderbird find the server by themselves.
- **More mailboxes in seconds.** **+ Mailbox** next to a customer: address, name, done. Passwords are generated; reset one with a click. Extra addresses (kontakt@, bestellung@) land in the same mailbox.
- **Customers manage their own mailboxes, if you like.** Turn on customer access and the customer signs in at `<panel>/kunden` with one of their own mailboxes and its password. They add mailboxes (up to a number you set) and reset passwords for their domain, and see nothing else. You choose which mailboxes may sign in; turning it off, or a new password for one of them, signs everyone out. Failed sign-ins are limited per address and per IP.
- **On your agency's addresses.** Webmail and panel can run at `webmail.your-agency.com` and `mail-admin.your-agency.com`: the panel's **Server** page says how, checks that they answer, and uses them in everything it gives customers.
- **German and English.** The panel switches with one click, and the texts for customers come in either language.
- **No mail server setup.** Stalwart starts configured: no setup wizard, no port 8080 to open, no CORS switch. The server's TLS certificate comes from Let's Encrypt as soon as its DNS record is there.

## What it runs

| Service | What | Size |
| --- | --- | --- |
| `stalwart` | [Stalwart](https://stalw.art) 1.3: SMTP, IMAP, JMAP, spam filter. A dedicated IP with ports 25, 465, 587, 993 and 443. | 1 GB, volumes 1 GB + 10 GB |
| `panel` | The panel (German and English) with customer access, a small Node app talking to Stalwart's API. | 256 MB, volume 1 GB |
| `webmail` | [Bulwark](https://bulwarkmail.org) 1.23, webmail for all customers. | 512 MB, volume 1 GB |

The dedicated IP costs $5 a month. Mail leaves from it, and Alf sets its reverse DNS on request.

## After deploying

Sign in to the panel with `PANEL_PASSWORD`. Under **Server** it shows the mail server's IP, which it takes from Alf by itself, and the two steps left: one `A` record for the mail server name, and the reverse DNS, which Alf sets on request. Then **+ New customer**.

### Your own addresses for webmail and panel

1. In Alf, open the **webmail** service → Networking → Custom domains, add `webmail.your-agency.com`, and create the CNAME record it shows. Do the same on the **panel** service for, say, `mail-admin.your-agency.com`.
2. When Alf says **Live**, enter both under **Server → Addresses for your customers** in the panel. The panel checks that they answer and from then on uses them in the login texts and the customer access link.

Customers use their full address to sign in, in the webmail or in any mail app (IMAP 993, SMTP 465, both SSL/TLS, at the mail server name).
