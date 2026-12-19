// Mail-Panel: Kunden-Domains und Postfächer auf Stalwart, ohne Stalwart-Admin.
// Keine Abhängigkeiten, nur Node 22. Spricht mit Stalwart über dessen JMAP-API (urn:stalwart:jmap).
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');

const CFG = {
  port: Number(process.env.PORT) || 3000,
  stalwartUrl: (process.env.STALWART_URL || 'http://stalwart:8080').replace(/\/+$/, ''),
  stalwartAdmin: process.env.STALWART_ADMIN || '', // "admin:passwort", wie STALWART_RECOVERY_ADMIN
  panelPassword: process.env.PANEL_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  dataDir: process.env.DATA_DIR || '/data',
  mailHostname: (process.env.MAIL_HOSTNAME || '').trim().toLowerCase(),
  webmailUrl: (process.env.WEBMAIL_URL || '').replace(/\/+$/, ''),
  agencyName: process.env.AGENCY_NAME || '',
  publicUrl: (process.env.PANEL_URL || process.env.ALF_PUBLIC_URL || '').replace(/\/+$/, ''),
  // The mail server's dedicated IP as Alf gives it (MAIL_IP = ${{stalwart.IP}}): empty while it has
  // none. Anything else (a reference Alf didn't fill in) leaves the IP to be entered in the panel.
  mailIp: (process.env.MAIL_IP || '').trim(),
};
CFG.ipFromAlf = process.env.MAIL_IP !== undefined && (CFG.mailIp === '' || /^(\d{1,3}\.){3}\d{1,3}$/.test(CFG.mailIp));
if (!CFG.ipFromAlf) CFG.mailIp = '';
if (!CFG.sessionSecret) CFG.sessionSecret = crypto.randomBytes(32).toString('hex');

const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fd00::/8'];

// ---------------------------------------------------------------- state

const STATE_FILE = path.join(CFG.dataDir, 'state.json');
let state = { settings: {}, customers: {} };
try { state = { settings: {}, customers: {}, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
function saveState() {
  try {
    fs.mkdirSync(CFG.dataDir, { recursive: true });
    fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2));
    fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
  } catch (e) { console.error('state not saved:', e.message); }
}
function settings() {
  const s = state.settings;
  return {
    hostname: s.hostname || CFG.mailHostname,
    ip: CFG.ipFromAlf ? CFG.mailIp : s.ip || '',
    acmeEmail: s.acmeEmail || '',
    webmailUrl: s.webmailUrl || CFG.webmailUrl,
    agencyName: s.agencyName || CFG.agencyName,
    defaultQuotaGb: s.defaultQuotaGb ?? 5,
    defaultMaxMailboxes: s.defaultMaxMailboxes ?? 10,
  };
}
function customer(domain) {
  if (!state.customers[domain]) state.customers[domain] = {};
  return state.customers[domain];
}

// ---------------------------------------------------------------- Stalwart

class UserError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

const STALWART_MESSAGES = [
  [/Password must be at least (\d+)/i, (m) => `Das Passwort muss mindestens ${m[1]} Zeichen lang sein.`],
  [/primary key|primaryKeyViolation|already exists|duplicate/i, () => 'Das gibt es schon.'],
];
function explain(err) {
  const d = (err && (err.description || err.type)) || 'Unbekannter Fehler';
  if (err && err.type === 'objectIsLinked') return 'Das hängt noch an anderen Einträgen und lässt sich so nicht löschen.';
  for (const [re, f] of STALWART_MESSAGES) { const m = String(d).match(re); if (m) return f(m); }
  return `Stalwart: ${d}`;
}

async function jmap(calls) {
  if (!CFG.stalwartAdmin) throw new UserError('STALWART_ADMIN fehlt in den Variablen des Panels.', 500);
  let res;
  try {
    res = await fetch(CFG.stalwartUrl + '/jmap/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Basic ' + Buffer.from(CFG.stalwartAdmin).toString('base64'),
      },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
        methodCalls: calls.map((c, i) => [c[0], c[1], String(i)]),
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new UserError('Der Mailserver antwortet nicht (startet er gerade?). In einer Minute nochmal versuchen.', 503);
  }
  if (res.status === 401) throw new UserError('Der Mailserver lehnt das Panel ab: STALWART_ADMIN stimmt nicht mit STALWART_RECOVERY_ADMIN überein.', 502);
  if (!res.ok) throw new UserError(`Mailserver-Fehler ${res.status}`, 502);
  const body = await res.json();
  return body.methodResponses.map(([name, args]) => {
    if (name === 'error') throw new UserError(explain(args), 502);
    return args;
  });
}

// One /set call; throws on anything not created/updated/destroyed.
async function set(type, args) {
  const [r] = await jmap([[`x:${type}/set`, args]]);
  const failed = { ...(r.notCreated || {}), ...(r.notUpdated || {}), ...(r.notDestroyed || {}) };
  const keys = Object.keys(failed);
  if (keys.length) { const e = new UserError(explain(failed[keys[0]])); e.stalwart = failed[keys[0]]; throw e; }
  return r;
}
async function getAll(type, properties, filter) {
  if (!filter) {
    const [r] = await jmap([[`x:${type}/get`, { ids: null, ...(properties ? { properties } : {}) }]]);
    return r.list;
  }
  const [, r] = await jmap([
    [`x:${type}/query`, { filter }],
    [`x:${type}/get`, { '#ids': { resultOf: '0', name: `x:${type}/query`, path: '/ids' }, ...(properties ? { properties } : {}) }],
  ]);
  return r.list;
}
const getSystem = async () => (await jmap([['x:SystemSettings/get', { ids: ['singleton'] }]]))[0].list[0];
const reloadSettings = () => set('Action', { create: { r: { '@type': 'ReloadSettings' } } });

const DOMAIN_PROPS = ['name', 'description', 'certificateManagement', 'enable', 'createdAt'];
const SERVER_MARK = 'Mailserver (vom Mail-Panel verwaltet)';
async function listDomains() {
  const [sys, domains] = await Promise.all([getSystem(), getAll('Domain', DOMAIN_PROPS)]);
  const serverHost = (sys.defaultHostname || '').toLowerCase();
  return { sys, serverHost, server: domains.find((d) => d.name === serverHost), customers: domains.filter((d) => d.name !== serverHost && d.description !== SERVER_MARK) };
}
async function findDomain(name) {
  const { customers } = await listDomains();
  const d = customers.find((x) => x.name === name);
  if (!d) throw new UserError('Diese Domain gibt es auf dem Mailserver nicht.', 404);
  return d;
}
const ACCOUNT_PROPS = ['@type', 'name', 'emailAddress', 'domainId', 'description', 'quotas', 'usedDiskQuota', 'createdAt', 'aliases'];
const listMailboxes = async (domainId) =>
  (await getAll('Account', ACCOUNT_PROPS, { domainId }))
    .filter((a) => a['@type'] === undefined || a['@type'] === 'User')
    .map(mailboxView)
    .sort((a, b) => a.email.localeCompare(b.email));
function mailboxView(a) {
  return {
    id: a.id, name: a.name, email: a.emailAddress, displayName: a.description || '',
    quotaBytes: (a.quotas && a.quotas.maxDiskQuota) || 0, usedBytes: a.usedDiskQuota || 0,
    aliases: Object.values(a.aliases || {}).map((x) => x.name), createdAt: a.createdAt,
  };
}

// ---------------------------------------------------------------- validation and helpers

function normDomain(input) {
  let d = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (d.includes('@')) d = d.split('@').pop();
  try { d = new URL('http://' + d).hostname; } catch { throw new UserError('Das sieht nicht nach einer Domain aus (z. B. baeckerei-mueller.de).'); }
  if (!/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(d)) {
    throw new UserError('Das sieht nicht nach einer Domain aus (z. B. baeckerei-mueller.de).');
  }
  return d;
}
function normLocal(input) {
  const l = String(input || '').trim().toLowerCase().replace(/@.*$/, '');
  if (!/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/.test(l) || l.includes('..')) {
    throw new UserError('Der Name vor dem @ darf nur Buchstaben, Ziffern, Punkt, Minus und Unterstrich enthalten.');
  }
  return l;
}
function genPassword() {
  const A = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 16; i++) { s += A[crypto.randomInt(A.length)]; if (i % 4 === 3 && i < 15) s += '-'; }
  return s;
}
function checkPassword(p) {
  if (p == null || p === '') return genPassword();
  p = String(p);
  if (p.length < 10) throw new UserError('Das Passwort muss mindestens 10 Zeichen lang sein. Leer lassen erzeugt eins.');
  return p;
}
const GB = 1024 ** 3;

// ---------------------------------------------------------------- DNS

const pub = new dns.promises.Resolver({ timeout: 2500, tries: 2 });
pub.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
const sys = dns.promises;
const NOT_FOUND = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN', 'ENONAME', 'ENOTIMP']);
async function lookup(kind, name) {
  for (const r of [pub, sys]) {
    try { return await r[kind](name); } catch (e) {
      if (NOT_FOUND.has(e.code)) return [];
      if (r === sys) return [];
    }
  }
  return [];
}
const txt = async (name) => (await lookup('resolveTxt', name)).map((parts) => parts.join(''));
const norm = (h) => String(h || '').toLowerCase().replace(/\.$/, '');

function relHost(fqdn, domain) {
  if (fqdn === domain) return '@';
  return fqdn.endsWith('.' + domain) ? fqdn.slice(0, -domain.length - 1) : fqdn;
}

async function checkHost(hostname, ip) {
  const [a, ptr] = await Promise.all([
    lookup('resolve4', hostname),
    ip ? lookup('reverse', ip) : Promise.resolve([]),
  ]);
  return { a, aOk: !!ip && a.includes(ip), ptr: ptr.map(norm), ptrOk: ptr.map(norm).includes(hostname) };
}

async function dkimRecords(domainId) {
  const sigs = await getAll('DkimSignature', null, { domainId });
  return sigs.filter((s) => s.stage === 'active' && s.publicKey).map((s) => ({
    selector: s.selector,
    value: s['@type'] === 'Dkim1RsaSha256' ? `v=DKIM1; k=rsa; h=sha256; p=${s.publicKey}`
      : s['@type'] === 'Dkim1Ed25519Sha256' ? `v=DKIM1; k=ed25519; h=sha256; p=${s.publicKey}` : null,
    publicKey: s.publicKey,
  })).filter((x) => x.value);
}

// The records a customer's domain needs, each with what DNS says right now.
async function domainRecords(domain, domainId, host) {
  const rec = (o) => ({ ...o, host: relHost(o.name, domain) });
  const out = [];

  // MX
  const mx = (await lookup('resolveMx', domain)).map((m) => ({ ...m, exchange: norm(m.exchange) }));
  const ours = mx.filter((m) => m.exchange === host);
  const others = mx.filter((m) => m.exchange !== host);
  out.push(rec({
    key: 'mx', required: true, type: 'MX', name: domain, value: host, priority: 10,
    status: ours.length ? (others.length ? 'warn' : 'ok') : 'missing',
    found: mx.map((m) => `${m.priority} ${m.exchange}`),
    hint: ours.length && others.length ? `Die alten MX-Einträge löschen: ${others.map((m) => m.exchange).join(', ')}. Sonst landet ein Teil der Mails beim alten Anbieter.`
      : !ours.length && others.length ? `Die Domain zeigt noch auf ${others.map((m) => m.exchange).join(', ')}. Diesen Eintrag ersetzen.` : '',
  }));

  // SPF (only one allowed per domain)
  const spfs = (await txt(domain)).filter((t) => /^v=spf1(\s|$)/i.test(t));
  const ip = settings().ip;
  const spfOk = (s) => s.toLowerCase().split(/\s+/).some((t) => ['mx', '+mx', `a:${host}`, `+a:${host}`, `include:${host}`].includes(t) || (ip && t.replace(/^\+/, '') === `ip4:${ip}`));
  let spf = { key: 'spf', required: true, type: 'TXT', name: domain, value: 'v=spf1 mx -all', status: 'missing', found: spfs, hint: '' };
  if (spfs.length > 1) Object.assign(spf, { status: 'wrong', hint: 'Es gibt mehrere SPF-Einträge (v=spf1 …), erlaubt ist genau einer. Zu einem zusammenführen.' });
  else if (spfs.length === 1 && spfOk(spfs[0])) spf.status = 'ok';
  else if (spfs.length === 1) Object.assign(spf, {
    status: 'wrong', value: spfs[0].replace(/^v=spf1\b/i, 'v=spf1 mx'),
    hint: 'Es gibt schon einen SPF-Eintrag. Nicht einen zweiten anlegen, sondern den vorhandenen durch diesen Wert ersetzen (er bekommt nur „mx“ dazu).',
  });
  out.push(rec(spf));

  // DKIM
  const keys = await dkimRecords(domainId);
  const rsa = keys.find((k) => k.value.includes('k=rsa')) || keys[0];
  if (!rsa) {
    out.push(rec({ key: 'dkim', required: true, type: 'TXT', name: `…._domainkey.${domain}`, value: '', status: 'pending', found: [], hint: 'Der Schlüssel wird gerade erzeugt. Gleich nochmal laden.' }));
  } else {
    const name = `${rsa.selector}._domainkey.${domain}`;
    const found = await txt(name);
    const ok = found.some((t) => t.replace(/\s+/g, '').includes(`p=${rsa.publicKey}`));
    out.push(rec({ key: 'dkim', required: true, type: 'TXT', name, value: rsa.value, status: ok ? 'ok' : found.length ? 'wrong' : 'missing', found, hint: '' }));
  }

  // DMARC
  const dmarcs = (await txt(`_dmarc.${domain}`)).filter((t) => /^v=DMARC1/i.test(t));
  out.push(rec({
    key: 'dmarc', required: true, type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=quarantine; adkim=r; aspf=r',
    status: dmarcs.length === 1 ? 'ok' : dmarcs.length > 1 ? 'wrong' : 'missing', found: dmarcs,
    hint: dmarcs.length > 1 ? 'Es gibt mehrere DMARC-Einträge, erlaubt ist genau einer.' : dmarcs.length === 1 ? 'Ein DMARC-Eintrag ist schon da, der bleibt.' : '',
  }));

  // Optional: Mail-Programme finden den Server von allein
  for (const sub of ['autoconfig', 'autodiscover']) {
    const name = `${sub}.${domain}`;
    const [cn, a] = await Promise.all([lookup('resolveCname', name), lookup('resolve4', name)]);
    const ok = cn.map(norm).includes(host) || (ip && a.includes(ip));
    out.push(rec({ key: sub, required: false, type: 'CNAME', name, value: host, status: ok ? 'ok' : 'missing', found: cn.map(norm), hint: '' }));
  }
  for (const [srv, port] of [['_imaps._tcp', 993], ['_submissions._tcp', 465]]) {
    const name = `${srv}.${domain}`;
    const found = await lookup('resolveSrv', name);
    const ok = found.some((s) => norm(s.name) === host && s.port === port);
    out.push(rec({ key: srv, required: false, type: 'SRV', name, value: `0 1 ${port} ${host}`, srvTarget: host, srvPort: port, priority: 0, status: ok ? 'ok' : 'missing', found: found.map((s) => `${s.priority} ${s.weight} ${s.port} ${norm(s.name)}`), hint: '' }));
  }
  return out;
}

function summary(records) {
  const req = records.filter((r) => r.required);
  const ok = req.filter((r) => r.status === 'ok' || r.status === 'warn').length;
  return { ok, total: req.length, state: ok === req.length ? 'ok' : ok === 0 ? 'missing' : 'partial' };
}

// Once autoconfig/autodiscover point here, get them a certificate so Outlook and Thunderbird trust them.
async function maybeEnableDomainCert(domainObj, records) {
  if (!records.filter((r) => r.key === 'autoconfig' || r.key === 'autodiscover').every((r) => r.status === 'ok')) return;
  if (domainObj.certificateManagement && domainObj.certificateManagement['@type'] === 'Automatic') return;
  const providers = await getAll('AcmeProvider', ['description']);
  if (!providers.length) return;
  await set('Domain', { update: { [domainObj.id]: { certificateManagement: {
    '@type': 'Automatic', acmeProviderId: providers[0].id,
    subjectAlternativeNames: { [`autoconfig.${domainObj.name}`]: true, [`autodiscover.${domainObj.name}`]: true },
  } } } });
}

// ---------------------------------------------------------------- server setup (once)

async function applyServerSetup({ hostname, ip, acmeEmail }) {
  hostname = normDomain(hostname);
  if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) throw new UserError('Die IP-Adresse sieht nicht richtig aus (z. B. 51.75.1.5).');
  if (acmeEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(acmeEmail)) throw new UserError('Die E-Mail-Adresse sieht nicht richtig aus.');

  const all = await getAll('Domain', DOMAIN_PROPS);
  let srv = all.find((d) => d.name === hostname);
  if (!srv) {
    const r = await set('Domain', { create: { h: { name: hostname, description: SERVER_MARK, dkimManagement: { '@type': 'Manual' } } } });
    srv = { id: r.created.h.id, name: hostname, certificateManagement: { '@type': 'Manual' } };
  }
  await set('SystemSettings', { update: { singleton: { defaultHostname: hostname, defaultDomainId: srv.id } } });
  // Bulwark signs in from the browser: Stalwart has to allow it.
  await set('Http', { update: { singleton: { usePermissiveCors: true } } });
  // Alf's proxy and the webmail reach Stalwart from private addresses: never ban those,
  // or one scanner or one wrong password would lock everybody out of the webmail.
  const allowed = new Set((await getAll('AllowedIp', ['address'])).map((a) => a.address));
  for (const n of PRIVATE_NETS.filter((x) => !allowed.has(x))) {
    await set('AllowedIp', { create: { n: { address: n, reason: 'Privates Netz (Alf-Proxy, Webmail, Panel)' } } })
      .catch((e) => console.error('AllowedIp', n, e.message));
  }
  await reloadSettings();
  // A server name used before: drop it, unless something still hangs on it.
  for (const old of all.filter((d) => d.description === SERVER_MARK && d.name !== hostname)) {
    await set('Domain', { destroy: [old.id] }).catch(() => {});
  }

  if (CFG.ipFromAlf) ip = CFG.mailIp;
  Object.assign(state.settings, { hostname, ip: ip || state.settings.ip || '', acmeEmail: acmeEmail || state.settings.acmeEmail || '', setupDone: hostname });
  saveState();
  await maybeEnableServerCert();
}

// The server's own certificate (IMAP/SMTP for every customer) comes from Let's Encrypt over port 443
// of the dedicated IP, but only once mail.agentur.de points there: failed attempts count against limits.
async function maybeEnableServerCert() {
  const { hostname, ip, acmeEmail } = settings();
  if (!hostname || !ip) return { state: 'waiting-ip' };
  const { aOk } = await checkHost(hostname, ip);
  const all = await getAll('Domain', DOMAIN_PROPS);
  const srv = all.find((d) => d.name === hostname);
  if (!srv) return { state: 'not-set-up' };
  if (srv.certificateManagement && srv.certificateManagement['@type'] === 'Automatic') return { state: 'enabled' };
  if (!aOk) return { state: 'waiting-dns' };
  let providers = await getAll('AcmeProvider', ['description']);
  if (!providers.length) {
    const r = await set('AcmeProvider', { create: { le: { description: "Let's Encrypt", ...(acmeEmail ? { contact: { [acmeEmail]: true } } : {}) } } });
    providers = [{ id: r.created.le.id }];
  }
  await set('Domain', { update: { [srv.id]: { certificateManagement: { '@type': 'Automatic', acmeProviderId: providers[0].id, subjectAlternativeNames: { [hostname]: true } } } } });
  return { state: 'enabled' };
}

async function certificateStatus(hostname, domainId) {
  const [[certs], [tasks]] = await Promise.all([
    jmap([['x:Certificate/get', { ids: null, properties: ['subjectAlternativeNames', 'notValidAfter', 'issuer'] }]]),
    jmap([['x:Task/get', { ids: null }]]),
  ]);
  const cert = certs.list.find((c) => Object.keys(c.subjectAlternativeNames || {}).map(norm).includes(hostname));
  const task = tasks.list.find((t) => t['@type'] === 'AcmeRenewal' && t.domainId === domainId);
  const failure = task && task.status && task.status.failureReason;
  if (cert && new Date(cert.notValidAfter) > new Date()) return { state: 'ok', validUntil: cert.notValidAfter, issuer: cert.issuer };
  if (failure) return { state: 'error', detail: failure, nextTry: task.status.due };
  if (task) return { state: 'pending' };
  return { state: 'none' };
}

// Stalwart's delivery test opens an SMTP session to Gmail: that says whether port 25 is open on the
// way out, and Gmail's greeting usually names the address we came from.
async function outboundTest() {
  const ctrl = AbortSignal.timeout(45000);
  const res = await fetch(`${CFG.stalwartUrl}/api/live/delivery/gmail.com?timeout=12`, {
    headers: { Authorization: 'Basic ' + Buffer.from(CFG.stalwartAdmin).toString('base64') }, signal: ctrl,
  });
  if (!res.ok) throw new UserError(`Test nicht möglich (${res.status})`, 502);
  let text = '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (text.includes('"completed"') || text.length > 200000) break;
    }
  } catch {}
  try { reader.cancel(); } catch {}
  const events = [];
  for (const line of text.split('\n')) if (line.startsWith('data:')) { try { events.push(...JSON.parse(line.slice(5))); } catch {} }
  const types = events.map((e) => e.type || '');
  // Event names as Stalwart's own web UI reads them (DeliveryTracePage).
  const connected = types.some((t) => ['connectionSuccess', 'readGreetingSuccess', 'ehloSuccess', 'startTlsSuccess', 'rcptToSuccess', 'quitCompleted'].includes(t));
  const refused = events.filter((e) => /connectionError/i.test(e.type)).map((e) => e.reason);
  const ipMatch = JSON.stringify(events).match(/\[(\d{1,3}(?:\.\d{1,3}){3})\]/);
  const result = { ok: connected, at: new Date().toISOString(), detectedIp: ipMatch ? ipMatch[1] : null, detail: connected ? '' : (refused[0] || 'Keine Verbindung zu Gmail auf Port 25.') };
  state.settings.outbound = result;
  if (result.detectedIp && !state.settings.ip) state.settings.ip = result.detectedIp;
  saveState();
  return result;
}

// ---------------------------------------------------------------- handoff text

function clientSettings(host) {
  return { imap: { host, port: 993, security: 'SSL/TLS' }, smtp: { host, port: 465, security: 'SSL/TLS' } };
}
function handoffText({ email, password, webmailUrl, host, agencyName }) {
  return [
    `Ihr E-Mail-Postfach ${email} ist eingerichtet.`,
    '',
    `E-Mail-Adresse: ${email}`,
    password ? `Passwort: ${password}` : null,
    '',
    webmailUrl ? `Im Browser: ${webmailUrl}` : null,
    '',
    'In Outlook, Apple Mail, Thunderbird oder auf dem Handy:',
    `  Posteingang (IMAP): ${host}, Port 993, SSL/TLS`,
    `  Postausgang (SMTP): ${host}, Port 465, SSL/TLS`,
    `  Benutzername: ${email} (die ganze Adresse)`,
    '',
    agencyName ? `Bei Fragen melden Sie sich gern bei ${agencyName}.` : null,
  ].filter((l) => l !== null).join('\n').replace(/\n{3,}/g, '\n\n');
}

// ---------------------------------------------------------------- operations shared by panel and portal

async function createMailbox(domainObj, { local, displayName, password, quotaGb }) {
  local = normLocal(local);
  const pw = checkPassword(password);
  const q = quotaGb === undefined || quotaGb === null || quotaGb === '' ? settings().defaultQuotaGb : Number(quotaGb);
  if (!(q >= 0 && q <= 10000)) throw new UserError('Der Speicherplatz muss eine Zahl in GB sein (0 = unbegrenzt).');
  const r = await set('Account', { create: { u: {
    '@type': 'User', name: local, domainId: domainObj.id, description: (displayName || '').trim() || null,
    credentials: { 0: { '@type': 'Password', secret: pw } }, locale: 'de-DE',
    ...(q > 0 ? { quotas: { maxDiskQuota: Math.round(q * GB) } } : {}),
  } } }).catch((e) => {
    if (e.stalwart && /primary|exist|duplicate/i.test(JSON.stringify(e.stalwart))) throw new UserError(`${local}@${domainObj.name} gibt es schon.`);
    throw e;
  });
  return { id: r.created.u.id, email: `${local}@${domainObj.name}`, password: pw };
}
async function mailboxOf(domainObj, id) {
  const m = (await listMailboxes(domainObj.id)).find((x) => x.id === id);
  if (!m) throw new UserError('Dieses Postfach gibt es nicht (mehr).', 404);
  return m;
}
async function resetPassword(domainObj, id, password) {
  const m = await mailboxOf(domainObj, id);
  const pw = checkPassword(password);
  await set('Account', { update: { [id]: { credentials: { 0: { '@type': 'Password', secret: pw } } } } });
  return { email: m.email, password: pw };
}

// ---------------------------------------------------------------- HTTP plumbing

const sessions = {
  make() { const exp = Date.now() + 12 * 3600e3; return `${exp}.${hmac(String(exp))}`; },
  ok(v) { if (!v) return false; const [exp, sig] = v.split('.'); return Number(exp) > Date.now() && safeEq(sig, hmac(exp)); },
};
function hmac(s) { return crypto.createHmac('sha256', CFG.sessionSecret).update(s).digest('base64url'); }
function safeEq(a, b) { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
// Alf's proxy appends the caller's address: the last entry is the one a client can't forge.
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim(); }
const attempts = new Map();
function throttle(key, max = 10, windowMs = 15 * 60e3) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= max) throw new UserError('Zu viele Versuche. Bitte in ein paar Minuten nochmal.', 429);
  a.push(now); attempts.set(key, a);
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : headers['Content-Type'] || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
async function readJson(req) {
  if (!/application\/json/.test(req.headers['content-type'] || '')) throw new UserError('JSON erwartet.', 415);
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 100e3) throw new UserError('Zu groß.', 413); chunks.push(c); }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw new UserError('Ungültiges JSON.'); }
}

const UI_DIR = path.join(__dirname, 'ui');
const UI = {};
for (const f of ['index.html', 'app.js', 'style.css']) UI[f] = fs.readFileSync(path.join(UI_DIR, f));
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// ---------------------------------------------------------------- routes

const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, ...opts });

route('GET', '/healthz', async () => ({ ok: true }), { open: true });

route('POST', '/api/login', async (req) => {
  throttle('login:' + clientIp(req));
  const { password } = await readJson(req);
  if (!CFG.panelPassword) throw new UserError('PANEL_PASSWORD ist nicht gesetzt.', 500);
  if (!safeEq(crypto.createHash('sha256').update(String(password || '')).digest('hex'), crypto.createHash('sha256').update(CFG.panelPassword).digest('hex'))) {
    throw new UserError('Falsches Passwort.', 401);
  }
  return { body: { ok: true }, headers: { 'Set-Cookie': `s=${sessions.make()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${CFG.publicUrl.startsWith('https') ? '; Secure' : ''}` } };
}, { open: true });
route('POST', '/api/logout', async () => ({ body: { ok: true }, headers: { 'Set-Cookie': 's=; Path=/; Max-Age=0' } }));

route('GET', '/api/overview', async () => {
  const s = settings();
  let stalwart = { ok: true }, server = null, domains = [];
  try {
    const d = await listDomains();
    server = { hostname: d.serverHost, configured: !!(d.server && d.serverHost) };
    const mailboxes = await getAll('Account', ['domainId', '@type']);
    domains = d.customers.map((x) => ({
      id: x.id, name: x.name, customerName: x.description || '',
      mailboxes: mailboxes.filter((m) => m.domainId === x.id && (m['@type'] || 'User') === 'User').length,
      portal: !!(state.customers[x.name] && state.customers[x.name].portalToken),
    })).sort((a, b) => (a.customerName || a.name).localeCompare(b.customerName || b.name, 'de'));
  } catch (e) { stalwart = { ok: false, error: e.message }; }
  return { settings: { ...s, outbound: state.settings.outbound || null }, stalwart, server, domains };
});

route('GET', '/api/server', async () => {
  let s = settings();
  let { serverHost, server } = await listDomains();
  if (s.hostname && state.settings.setupDone !== s.hostname) {
    await applyServerSetup({ hostname: s.hostname, ip: s.ip, acmeEmail: s.acmeEmail }).catch((e) => console.error('setup:', e.message));
    s = settings(); ({ serverHost, server } = await listDomains());
  }
  const hostname = serverHost || s.hostname;
  const enable = await maybeEnableServerCert().catch((e) => ({ state: 'error', detail: e.message }));
  const host = s.ip ? await checkHost(hostname, s.ip) : { a: await lookup('resolve4', hostname), aOk: false, ptr: [], ptrOk: false };
  const cert = server ? await certificateStatus(hostname, server.id) : { state: 'none' };
  return { hostname, ip: s.ip, ipFromAlf: CFG.ipFromAlf, acmeEmail: s.acmeEmail, configured: !!server, host, cert, certEnable: enable, outbound: state.settings.outbound || null, webmailUrl: s.webmailUrl, panelUrl: CFG.publicUrl };
});
route('POST', '/api/server', async (req) => {
  const b = await readJson(req);
  await applyServerSetup({ hostname: b.hostname, ip: String(b.ip || '').trim(), acmeEmail: String(b.acmeEmail || '').trim() });
  return { ok: true };
});
route('POST', '/api/server/outbound-test', async () => outboundTest());
route('POST', '/api/settings', async (req) => {
  const b = await readJson(req);
  const s = state.settings;
  if (b.webmailUrl !== undefined) {
    const u = String(b.webmailUrl).trim().replace(/\/+$/, '');
    if (u && !/^https:\/\/[^\s/]+/.test(u)) throw new UserError('Die Webmail-Adresse muss mit https:// anfangen.');
    s.webmailUrl = u;
  }
  if (b.agencyName !== undefined) s.agencyName = String(b.agencyName).trim().slice(0, 80);
  if (b.defaultQuotaGb !== undefined) { const q = Number(b.defaultQuotaGb); if (!(q >= 0)) throw new UserError('Speicherplatz in GB, 0 = unbegrenzt.'); s.defaultQuotaGb = q; }
  if (b.defaultMaxMailboxes !== undefined) { const n = Math.floor(Number(b.defaultMaxMailboxes)); if (!(n >= 1)) throw new UserError('Mindestens 1 Postfach.'); s.defaultMaxMailboxes = n; }
  if (b.ip !== undefined && !CFG.ipFromAlf) { const ip = String(b.ip).trim(); if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) throw new UserError('Die IP-Adresse sieht nicht richtig aus.'); s.ip = ip; }
  saveState();
  return { ok: true, settings: settings() };
});

// New customer: domain + first mailbox in one go.
route('POST', '/api/domains', async (req) => {
  const b = await readJson(req);
  const name = normDomain(b.domain);
  const { serverHost, customers } = await listDomains();
  if (!serverHost) throw new UserError('Zuerst den Mailserver einrichten (Server).');
  if (name === serverHost) throw new UserError('Das ist der Name des Mailservers selbst.');
  if (customers.some((d) => d.name === name)) throw new UserError(`${name} ist schon angelegt.`);
  const local = b.mailbox ? normLocal(b.mailbox) : 'info';
  const r = await set('Domain', { create: { d: {
    name, description: String(b.customerName || '').trim().slice(0, 120) || null,
    // Nur RSA: ein DKIM-Eintrag statt zwei, und den prüft jeder Empfänger.
    dkimManagement: { '@type': 'Automatic', algorithms: { Dkim1RsaSha256: true } },
  } } });
  const domainObj = { id: r.created.d.id, name };
  customer(name).maxMailboxes = settings().defaultMaxMailboxes;
  saveState();
  const mb = await createMailbox(domainObj, { local, displayName: b.displayName, password: b.password });
  return { domain: name, mailbox: mb };
});

route('GET', '/api/domains/:name', async (req, p) => {
  const d = await findDomain(p.name);
  const s = settings();
  const host = (await getSystem()).defaultHostname;
  const c = state.customers[d.name] || {};
  return {
    id: d.id, name: d.name, customerName: d.description || '', mailboxes: await listMailboxes(d.id),
    maxMailboxes: c.maxMailboxes || s.defaultMaxMailboxes,
    portalUrl: c.portalToken ? `${CFG.publicUrl}/k/${c.portalToken}` : null,
    webmailUrl: s.webmailUrl, host, client: clientSettings(host), agencyName: s.agencyName,
  };
});
route('GET', '/api/domains/:name/dns', async (req, p) => {
  const d = await findDomain(p.name);
  const host = norm((await getSystem()).defaultHostname);
  const records = await domainRecords(d.name, d.id, host);
  maybeEnableDomainCert(d, records).catch((e) => console.error('domain cert:', e.message));
  return { records, summary: summary(records) };
});
route('GET', '/api/domains/:name/zone', async (req, p) => {
  const d = await findDomain(p.name);
  const host = norm((await getSystem()).defaultHostname);
  const recs = await domainRecords(d.name, d.id, host);
  const q = (v) => `"${v.match(/.{1,250}/g).join('" "')}"`;
  const lines = recs.filter((r) => r.value).map((r) =>
    r.type === 'MX' ? `${r.name}. 3600 IN MX ${r.priority} ${r.value}.`
      : r.type === 'TXT' ? `${r.name}. 3600 IN TXT ${q(r.value)}`
        : r.type === 'CNAME' ? `${r.name}. 3600 IN CNAME ${r.value}.`
          : `${r.name}. 3600 IN SRV 0 1 ${r.srvPort} ${r.srvTarget}.`);
  return { body: `; Mail-Einträge für ${d.name}\n` + lines.join('\n') + '\n', headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${d.name}.zone.txt"` } };
});
route('PATCH', '/api/domains/:name', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  if (b.customerName !== undefined) await set('Domain', { update: { [d.id]: { description: String(b.customerName).trim().slice(0, 120) || null } } });
  if (b.maxMailboxes !== undefined) { const n = Math.floor(Number(b.maxMailboxes)); if (!(n >= 1)) throw new UserError('Mindestens 1 Postfach.'); customer(d.name).maxMailboxes = n; saveState(); }
  return { ok: true };
});
route('DELETE', '/api/domains/:name', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  if (b.confirm !== d.name) throw new UserError('Zum Löschen den Domain-Namen genau so eintippen.');
  const ids = (await listMailboxes(d.id)).map((m) => m.id);
  if (ids.length) await set('Account', { destroy: ids });
  const sigs = (await getAll('DkimSignature', ['domainId'], { domainId: d.id })).map((s) => s.id);
  if (sigs.length) await set('DkimSignature', { destroy: sigs });
  await set('Domain', { destroy: [d.id] });
  delete state.customers[d.name]; saveState();
  return { ok: true };
});

route('POST', '/api/domains/:name/mailboxes', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  return createMailbox(d, b);
});
route('POST', '/api/domains/:name/mailboxes/:id/password', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  return resetPassword(d, p.id, b.password);
});
route('PATCH', '/api/domains/:name/mailboxes/:id', async (req, p) => {
  const d = await findDomain(p.name);
  await mailboxOf(d, p.id);
  const b = await readJson(req);
  const upd = {};
  if (b.displayName !== undefined) upd.description = String(b.displayName).trim().slice(0, 120) || null;
  if (b.quotaGb !== undefined) { const q = Number(b.quotaGb); if (!(q >= 0)) throw new UserError('Speicherplatz in GB, 0 = unbegrenzt.'); upd.quotas = q > 0 ? { maxDiskQuota: Math.round(q * GB) } : {}; }
  if (b.aliases !== undefined) {
    const list = [...new Set((Array.isArray(b.aliases) ? b.aliases : String(b.aliases).split(/[\s,;]+/)).filter(Boolean).map(normLocal))];
    upd.aliases = Object.fromEntries(list.map((name, i) => [i, { name, domainId: d.id, enable: true }]));
  }
  if (Object.keys(upd).length) await set('Account', { update: { [p.id]: upd } });
  return { ok: true };
});
route('DELETE', '/api/domains/:name/mailboxes/:id', async (req, p) => {
  const d = await findDomain(p.name);
  const m = await mailboxOf(d, p.id);
  const b = await readJson(req);
  if (b.confirm !== m.email) throw new UserError('Zum Löschen die Adresse genau so eintippen.');
  await set('Account', { destroy: [p.id] });
  return { ok: true };
});
route('POST', '/api/domains/:name/portal', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  const c = customer(d.name);
  if (b.enable === false) delete c.portalToken; else c.portalToken = crypto.randomBytes(24).toString('base64url');
  saveState();
  return { portalUrl: c.portalToken ? `${CFG.publicUrl}/k/${c.portalToken}` : null };
});

// ---- Kunden-Zugang: one domain, by a secret link, without the panel password

async function portalDomain(req, token) {
  throttle('portal:' + clientIp(req), 120, 60e3);
  const entry = Object.entries(state.customers).find(([, c]) => c.portalToken && safeEq(c.portalToken, token));
  if (!entry) { throttle('portal-miss:' + clientIp(req), 20); throw new UserError('Dieser Link gilt nicht (mehr). Bitte bei Ihrer Agentur nachfragen.', 404); }
  return { domainObj: await findDomain(entry[0]), meta: entry[1] };
}
route('GET', '/api/portal/:token', async (req, p) => {
  const { domainObj, meta } = await portalDomain(req, p.token);
  const s = settings();
  const host = (await getSystem()).defaultHostname;
  return {
    domain: domainObj.name, customerName: domainObj.description || '', agencyName: s.agencyName, webmailUrl: s.webmailUrl,
    host, client: clientSettings(host), mailboxes: await listMailboxes(domainObj.id), maxMailboxes: meta.maxMailboxes || s.defaultMaxMailboxes,
  };
}, { open: true });
route('POST', '/api/portal/:token/mailboxes', async (req, p) => {
  const { domainObj, meta } = await portalDomain(req, p.token);
  const max = meta.maxMailboxes || settings().defaultMaxMailboxes;
  if ((await listMailboxes(domainObj.id)).length >= max) throw new UserError(`Es sind schon ${max} Postfächer angelegt, mehr sind nicht vereinbart. Bitte bei Ihrer Agentur melden.`);
  const b = await readJson(req);
  return createMailbox(domainObj, { local: b.local, displayName: b.displayName, password: b.password });
}, { open: true });
route('POST', '/api/portal/:token/mailboxes/:id/password', async (req, p) => {
  const { domainObj } = await portalDomain(req, p.token);
  const b = await readJson(req);
  return resetPassword(domainObj, p.id, b.password);
}, { open: true });

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;
  try {
    if (req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/healthz') {
      const file = pathname.slice(1);
      if (UI[file] && file !== 'index.html') return send(res, 200, UI[file], { 'Content-Type': TYPES[file.split('.').pop()], 'Cache-Control': 'no-cache' });
      return send(res, 200, UI['index.html'], { 'Content-Type': TYPES.html, 'Content-Security-Policy': CSP });
    }
    const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
    if (!r) return send(res, 404, { error: 'Nicht gefunden.' });
    if (!r.open && !sessions.ok(cookies(req).s)) return send(res, 401, { error: 'Bitte anmelden.' });
    if (req.method !== 'GET' && !r.open && !/application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON erwartet.' });
    const params = Object.fromEntries(Object.entries(pathname.match(r.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    const out = await r.handler(req, params);
    if (out && out.body !== undefined && out.headers) return send(res, 200, out.body, out.headers);
    return send(res, 200, out);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(req.method, pathname, e);
    return send(res, status, { error: e instanceof UserError ? e.message : 'Interner Fehler. Details stehen im Log des Panels.' });
  }
});
server.listen(CFG.port, () => console.log(`Mail-Panel auf Port ${CFG.port}, Stalwart unter ${CFG.stalwartUrl}`));

// First start: configure the server straight away when the hostname came with the deploy.
setTimeout(async () => {
  if (!CFG.stalwartAdmin || !settings().hostname) return;
  for (let i = 0; i < 30; i++) {
    try {
      if (state.settings.setupDone === settings().hostname) return;
      await applyServerSetup({ hostname: settings().hostname, ip: settings().ip, acmeEmail: settings().acmeEmail });
      console.log('Mailserver eingerichtet als', settings().hostname);
      return;
    } catch (e) { console.log('Warte auf den Mailserver:', e.message); await new Promise((r) => setTimeout(r, 5000)); }
  }
}, 1000);
