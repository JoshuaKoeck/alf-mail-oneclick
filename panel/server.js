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
    panelUrl: s.panelUrl || CFG.publicUrl,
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

// Messages are written in German and looked up in ui/i18n.js for English: {name} is filled in.
const EN = require('./ui/i18n.js');
function tr(lang, msg, vars) {
  let out = (lang === 'en' && EN[msg]) || msg;
  for (const [k, v] of Object.entries(vars || {})) out = out.split(`{${k}}`).join(String(v));
  return out;
}
function langOf(req) {
  const x = String(req.headers['x-lang'] || '').toLowerCase();
  if (x === 'de' || x === 'en') return x;
  return /^de\b/i.test(String(req.headers['accept-language'] || '')) ? 'de' : 'en';
}
class UserError extends Error { constructor(msg, status = 400, vars) { super(msg); this.status = status; this.vars = vars; } }

function stalwartError(err, status = 400) {
  const d = String((err && (err.description || err.type)) || 'Unbekannter Fehler');
  if (err && err.type === 'objectIsLinked') return new UserError('Das hängt noch an anderen Einträgen und lässt sich so nicht löschen.', status);
  const pw = d.match(/Password must be at least (\d+)/i);
  if (pw) return new UserError('Das Passwort muss mindestens {n} Zeichen lang sein.', status, { n: pw[1] });
  if (/primary key|primaryKeyViolation|already exists|duplicate/i.test(d)) return new UserError('Das gibt es schon.', status);
  return new UserError('Stalwart: {detail}', status, { detail: d });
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
  if (!res.ok) throw new UserError('Mailserver-Fehler {status}', 502, { status: res.status });
  const body = await res.json();
  return body.methodResponses.map(([name, args]) => {
    if (name === 'error') throw stalwartError(args, 502);
    return args;
  });
}

// One /set call; throws on anything not created/updated/destroyed.
async function set(type, args) {
  const [r] = await jmap([[`x:${type}/set`, args]]);
  const failed = { ...(r.notCreated || {}), ...(r.notUpdated || {}), ...(r.notDestroyed || {}) };
  const keys = Object.keys(failed);
  if (keys.length) { const e = stalwartError(failed[keys[0]]); e.stalwart = failed[keys[0]]; throw e; }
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
    hint: ours.length && others.length ? { t: 'Die alten MX-Einträge löschen: {list}. Sonst landet ein Teil der Mails beim alten Anbieter.', v: { list: others.map((m) => m.exchange).join(', ') } }
      : !ours.length && others.length ? { t: 'Die Domain zeigt noch auf {list}. Diesen Eintrag ersetzen.', v: { list: others.map((m) => m.exchange).join(', ') } } : null,
  }));

  // SPF (only one allowed per domain)
  const spfs = (await txt(domain)).filter((t) => /^v=spf1(\s|$)/i.test(t));
  const ip = settings().ip;
  const spfOk = (s) => s.toLowerCase().split(/\s+/).some((t) => ['mx', '+mx', `a:${host}`, `+a:${host}`, `include:${host}`].includes(t) || (ip && t.replace(/^\+/, '') === `ip4:${ip}`));
  let spf = { key: 'spf', required: true, type: 'TXT', name: domain, value: 'v=spf1 mx -all', status: 'missing', found: spfs, hint: null };
  if (spfs.length > 1) Object.assign(spf, { status: 'wrong', hint: { t: 'Es gibt mehrere SPF-Einträge (v=spf1 …), erlaubt ist genau einer. Zu einem zusammenführen.' } });
  else if (spfs.length === 1 && spfOk(spfs[0])) spf.status = 'ok';
  else if (spfs.length === 1) Object.assign(spf, {
    status: 'wrong', value: spfs[0].replace(/^v=spf1\b/i, 'v=spf1 mx'),
    hint: { t: 'Es gibt schon einen SPF-Eintrag. Nicht einen zweiten anlegen, sondern den vorhandenen durch diesen Wert ersetzen (er bekommt nur „mx“ dazu).' },
  });
  out.push(rec(spf));

  // DKIM
  const keys = await dkimRecords(domainId);
  const rsa = keys.find((k) => k.value.includes('k=rsa')) || keys[0];
  if (!rsa) {
    out.push(rec({ key: 'dkim', required: true, type: 'TXT', name: `…._domainkey.${domain}`, value: '', status: 'pending', found: [], hint: { t: 'Der Schlüssel wird gerade erzeugt. Gleich nochmal laden.' } }));
  } else {
    const name = `${rsa.selector}._domainkey.${domain}`;
    const found = await txt(name);
    const ok = found.some((t) => t.replace(/\s+/g, '').includes(`p=${rsa.publicKey}`));
    out.push(rec({ key: 'dkim', required: true, type: 'TXT', name, value: rsa.value, status: ok ? 'ok' : found.length ? 'wrong' : 'missing', found, hint: null }));
  }

  // DMARC
  const dmarcs = (await txt(`_dmarc.${domain}`)).filter((t) => /^v=DMARC1/i.test(t));
  out.push(rec({
    key: 'dmarc', required: true, type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=quarantine; adkim=r; aspf=r',
    status: dmarcs.length === 1 ? 'ok' : dmarcs.length > 1 ? 'wrong' : 'missing', found: dmarcs,
    hint: dmarcs.length > 1 ? { t: 'Es gibt mehrere DMARC-Einträge, erlaubt ist genau einer.' } : dmarcs.length === 1 ? { t: 'Ein DMARC-Eintrag ist schon da, der bleibt.' } : null,
  }));

  // Optional: Mail-Programme finden den Server von allein
  for (const sub of ['autoconfig', 'autodiscover']) {
    const name = `${sub}.${domain}`;
    const [cn, a] = await Promise.all([lookup('resolveCname', name), lookup('resolve4', name)]);
    const ok = cn.map(norm).includes(host) || (ip && a.includes(ip));
    out.push(rec({ key: sub, required: false, type: 'CNAME', name, value: host, status: ok ? 'ok' : 'missing', found: cn.map(norm), hint: null }));
  }
  for (const [srv, port] of [['_imaps._tcp', 993], ['_submissions._tcp', 465]]) {
    const name = `${srv}.${domain}`;
    const found = await lookup('resolveSrv', name);
    const ok = found.some((s) => norm(s.name) === host && s.port === port);
    out.push(rec({ key: srv, required: false, type: 'SRV', name, value: `0 1 ${port} ${host}`, srvTarget: host, srvPort: port, priority: 0, status: ok ? 'ok' : 'missing', found: found.map((s) => `${s.priority} ${s.weight} ${s.port} ${norm(s.name)}`), hint: null }));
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
  if (!res.ok) throw new UserError('Test nicht möglich ({status})', 502, { status: res.status });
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
  const result = { ok: connected, at: new Date().toISOString(), detectedIp: ipMatch ? ipMatch[1] : null, detail: connected ? '' : (refused[0] || '') };
  state.settings.outbound = result;
  if (result.detectedIp && !state.settings.ip) state.settings.ip = result.detectedIp;
  saveState();
  return result;
}

// ---------------------------------------------------------------- handoff text

function clientSettings(host) {
  return { imap: { host, port: 993, security: 'SSL/TLS' }, smtp: { host, port: 465, security: 'SSL/TLS' } };
}

// ---------------------------------------------------------------- operations shared by panel and portal

async function createMailbox(domainObj, { local, displayName, password, quotaGb }, lang = 'de') {
  local = normLocal(local);
  const pw = checkPassword(password);
  const q = quotaGb === undefined || quotaGb === null || quotaGb === '' ? settings().defaultQuotaGb : Number(quotaGb);
  if (!(q >= 0 && q <= 10000)) throw new UserError('Der Speicherplatz muss eine Zahl in GB sein (0 = unbegrenzt).');
  const r = await set('Account', { create: { u: {
    '@type': 'User', name: local, domainId: domainObj.id, description: (displayName || '').trim() || null,
    credentials: { 0: { '@type': 'Password', secret: pw } }, locale: lang === 'en' ? 'en-US' : 'de-DE',
    ...(q > 0 ? { quotas: { maxDiskQuota: Math.round(q * GB) } } : {}),
  } } }).catch((e) => {
    if (e.stalwart && /primary|exist|duplicate/i.test(JSON.stringify(e.stalwart))) throw new UserError('{email} gibt es schon.', 400, { email: `${local}@${domainObj.name}` });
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

function hmac(s) { return crypto.createHmac('sha256', CFG.sessionSecret).update(s).digest('base64url'); }
function safeEq(a, b) { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
// Alf's proxy appends the caller's address: the last entry is the one a client can't forge.
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim(); }
function isHttps(req) { return String(req.headers['x-forwarded-proto'] || '').split(',').pop().trim() === 'https' || CFG.publicUrl.startsWith('https'); }
function cookie(req, name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}

// The agency's session: "exp.sig".
const sessions = {
  make() { const exp = Date.now() + 12 * 3600e3; return `${exp}.${hmac(String(exp))}`; },
  ok(v) { if (!v) return false; const [exp, sig] = v.split('.'); return Number(exp) > Date.now() && safeEq(sig, hmac(exp)); },
};
// A customer's session: one mailbox of one domain. The epoch is the domain's: raising it
// (access turned off, who may manage changed, a manager's password reset) ends every session.
const kundeSessions = {
  make(domain, accountId, epoch) {
    const body = [Buffer.from(domain).toString('base64url'), accountId, epoch, Date.now() + 8 * 3600e3].join('.');
    return `${body}.${hmac('k.' + body)}`;
  },
  parse(v) {
    const parts = String(v || '').split('.');
    if (parts.length !== 5) return null;
    const [d, accountId, epoch, exp, sig] = parts;
    if (!safeEq(sig, hmac('k.' + parts.slice(0, 4).join('.'))) || !(Number(exp) > Date.now())) return null;
    return { domain: Buffer.from(d, 'base64url').toString(), accountId, epoch: Number(epoch) };
  },
};

// Failed sign-ins per key (an address, an IP) in the last 15 minutes. Successful ones don't count.
const attempts = new Map();
const WINDOW = 15 * 60e3;
function throttle(key, max = 10) {
  const a = (attempts.get(key) || []).filter((x) => Date.now() - x < WINDOW);
  if (a.length) attempts.set(key, a); else attempts.delete(key);
  if (a.length >= max) throw new UserError('Zu viele Versuche. Bitte in ein paar Minuten nochmal.', 429);
}
function failed(...keys) { for (const k of keys) attempts.set(k, [...(attempts.get(k) || []), Date.now()]); }
setInterval(() => { for (const [k, a] of attempts) if (!a.some((x) => Date.now() - x < WINDOW)) attempts.delete(k); }, WINDOW).unref();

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
for (const f of ['index.html', 'app.js', 'i18n.js', 'style.css']) UI[f] = fs.readFileSync(path.join(UI_DIR, f));
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// ---------------------------------------------------------------- customer access (Kunden-Zugang)
//
// A customer signs in at <panel>/kunden with one of their own mailboxes, one the agency marked as
// allowed to manage the domain. They see only that domain: add mailboxes up to the agreed number,
// set new passwords. Nothing for them to keep but their own mail password.

function portalOf(domain) { const c = state.customers[domain]; return c && c.portal ? c : null; }
const portalUrl = () => `${settings().panelUrl}/kunden`;
async function defaultManagers(domainObj) {
  const mbs = await listMailboxes(domainObj.id);
  const first = mbs.find((m) => m.name === 'info') || mbs[0];
  return first ? [first.id] : [];
}
async function ensureManagers(domainObj, c) {
  if (!Array.isArray(c.managers)) { c.managers = await defaultManagers(domainObj); saveState(); }
  return c.managers;
}
function endPortalSessions(c) { c.epoch = (c.epoch || 0) + 1; saveState(); }
// Links from before (/k/<token>) gave access to anyone holding them: they turn into a sign-in.
for (const c of Object.values(state.customers)) {
  if (c.portalToken) { delete c.portalToken; c.portal = true; endPortalSessions(c); }
}

// The mail server says whether the password is right. The panel reaches it from an allowed address,
// so the mail server never bans it: the panel counts failed attempts itself (throttle).
async function mailboxPasswordOk(email, password) {
  if (!password) return false;
  try {
    const r = await fetch(CFG.stalwartUrl + '/jmap/session', {
      headers: { Authorization: 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64') },
      redirect: 'manual', signal: AbortSignal.timeout(10000),
    });
    return r.status === 200;
  } catch { throw new UserError('Der Mailserver antwortet nicht (startet er gerade?). In einer Minute nochmal versuchen.', 503); }
}

async function kundeSession(req) {
  const k = kundeSessions.parse(cookies(req).k);
  const c = k && portalOf(k.domain);
  if (!c || (c.epoch || 0) !== k.epoch || !Array.isArray(c.managers) || !c.managers.includes(k.accountId)) throw new UserError('Bitte anmelden.', 401);
  return { domainObj: await findDomain(k.domain), c, accountId: k.accountId };
}

async function portalInfo(domain) {
  const c = state.customers[domain] || {};
  const d = await findDomain(domain);
  return { enabled: !!c.portal, url: portalUrl(), managers: c.portal ? await ensureManagers(d, c) : (c.managers || []) };
}

// ---------------------------------------------------------------- addresses of the panel and the webmail

// Where Alf's custom domains point (docs: runalf.com/docs/domains). Only named when the panel runs on Alf.
const alfTarget = () => { try { return new URL(CFG.publicUrl).hostname.endsWith('.smartalfred.com') ? 'domains.smartalfred.com' : ''; } catch { return ''; } };
async function checkAddress(url, kind) {
  if (!url) return { state: 'none' };
  try {
    const r = await fetch(url.replace(/\/+$/, '') + (kind === 'panel' ? '/healthz' : '/'), { redirect: 'manual', signal: AbortSignal.timeout(6000) });
    if (kind === 'panel') { const j = await r.json().catch(() => null); return { state: j && j.app === 'alf-mail-panel' ? 'ok' : 'wrong' }; }
    return { state: r.status < 500 ? 'ok' : 'error' };
  } catch (e) { return { state: 'missing', detail: String((e.cause && e.cause.code) || e.name || '') }; }
}

// ---------------------------------------------------------------- routes

const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, ...opts });

route('GET', '/healthz', async () => ({ ok: true, app: 'alf-mail-panel' }), { open: true });

route('POST', '/api/login', async (req) => {
  const key = 'login:' + clientIp(req);
  throttle(key);
  const { password } = await readJson(req);
  if (!CFG.panelPassword) throw new UserError('PANEL_PASSWORD ist nicht gesetzt.', 500);
  if (!safeEq(crypto.createHash('sha256').update(String(password || '')).digest('hex'), crypto.createHash('sha256').update(CFG.panelPassword).digest('hex'))) {
    failed(key);
    throw new UserError('Falsches Passwort.', 401);
  }
  return { body: { ok: true }, headers: { 'Set-Cookie': cookie(req, 's', sessions.make(), 43200) } };
}, { open: true });
route('POST', '/api/logout', async (req) => ({ body: { ok: true }, headers: { 'Set-Cookie': cookie(req, 's', '', 0) } }), { open: true });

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
      portal: !!portalOf(x.name),
    })).sort((a, b) => (a.customerName || a.name).localeCompare(b.customerName || b.name, 'de'));
  } catch (e) { stalwart = { ok: false, error: e.message, vars: e.vars }; }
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
  const [enable, host, cert, webmail, panel] = await Promise.all([
    maybeEnableServerCert().catch((e) => ({ state: 'error', detail: e.message })),
    s.ip ? checkHost(hostname, s.ip) : lookup('resolve4', hostname).then((a) => ({ a, aOk: false, ptr: [], ptrOk: false })),
    server ? certificateStatus(hostname, server.id) : { state: 'none' },
    checkAddress(s.webmailUrl, 'webmail'),
    checkAddress(s.panelUrl, 'panel'),
  ]);
  return {
    hostname, ip: s.ip, ipFromAlf: CFG.ipFromAlf, acmeEmail: s.acmeEmail, configured: !!server, host, cert, certEnable: enable,
    outbound: state.settings.outbound || null, webmailUrl: s.webmailUrl, panelUrl: s.panelUrl,
    addresses: {
      cnameTarget: alfTarget(),
      webmail: { url: s.webmailUrl, alfUrl: CFG.webmailUrl, custom: !!s.webmailUrl && s.webmailUrl !== CFG.webmailUrl, ...webmail },
      panel: { url: s.panelUrl, alfUrl: CFG.publicUrl, custom: !!s.panelUrl && s.panelUrl !== CFG.publicUrl, ...panel },
    },
  };
});
route('POST', '/api/server', async (req) => {
  const b = await readJson(req);
  await applyServerSetup({ hostname: b.hostname, ip: String(b.ip || '').trim(), acmeEmail: String(b.acmeEmail || '').trim() });
  return { ok: true };
});
route('POST', '/api/server/outbound-test', async () => outboundTest());
function httpsUrl(v, msg) {
  const u = String(v).trim().replace(/\/+$/, '');
  if (u && !/^https:\/\/[^\s/]+$/.test(u)) throw new UserError(msg);
  return u;
}
route('POST', '/api/settings', async (req) => {
  const b = await readJson(req);
  const s = state.settings;
  if (b.webmailUrl !== undefined) s.webmailUrl = httpsUrl(b.webmailUrl, 'Die Webmail-Adresse muss mit https:// anfangen, ohne Pfad dahinter.');
  if (b.panelUrl !== undefined) s.panelUrl = httpsUrl(b.panelUrl, 'Die Panel-Adresse muss mit https:// anfangen, ohne Pfad dahinter.');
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
  if (customers.some((d) => d.name === name)) throw new UserError('{domain} ist schon angelegt.', 400, { domain: name });
  const local = b.mailbox ? normLocal(b.mailbox) : 'info';
  const r = await set('Domain', { create: { d: {
    name, description: String(b.customerName || '').trim().slice(0, 120) || null,
    // Nur RSA: ein DKIM-Eintrag statt zwei, und den prüft jeder Empfänger.
    dkimManagement: { '@type': 'Automatic', algorithms: { Dkim1RsaSha256: true } },
  } } });
  const domainObj = { id: r.created.d.id, name };
  state.customers[name] = { maxMailboxes: settings().defaultMaxMailboxes };
  saveState();
  const mb = await createMailbox(domainObj, { local, displayName: b.displayName, password: b.password }, langOf(req));
  return { domain: name, mailbox: mb };
});

route('GET', '/api/domains/:name', async (req, p) => {
  const d = await findDomain(p.name);
  const s = settings();
  const host = (await getSystem()).defaultHostname;
  const c = state.customers[d.name] || {};
  return {
    id: d.id, name: d.name, customerName: d.description || '', mailboxes: await listMailboxes(d.id),
    maxMailboxes: c.maxMailboxes || s.defaultMaxMailboxes, portal: await portalInfo(d.name),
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
  return { body: `; ${tr(langOf(req), 'Mail-Einträge für {domain}', { domain: d.name })}\n` + lines.join('\n') + '\n', headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${d.name}.zone.txt"` } };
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
  return createMailbox(d, b, langOf(req));
});
route('POST', '/api/domains/:name/mailboxes/:id/password', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  const r = await resetPassword(d, p.id, b.password);
  const c = state.customers[d.name];
  if (c && Array.isArray(c.managers) && c.managers.includes(p.id)) endPortalSessions(c);
  return r;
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
  const c = state.customers[d.name];
  if (c && Array.isArray(c.managers) && c.managers.includes(p.id)) { c.managers = c.managers.filter((x) => x !== p.id); endPortalSessions(c); }
  return { ok: true };
});
// Customer access: on or off, and which mailboxes may sign in to manage the domain.
route('POST', '/api/domains/:name/portal', async (req, p) => {
  const d = await findDomain(p.name);
  const b = await readJson(req);
  const c = customer(d.name);
  if (b.enable === false) c.portal = false;
  if (b.enable === true) { c.portal = true; if (!Array.isArray(c.managers) || !c.managers.length) c.managers = await defaultManagers(d); }
  if (Array.isArray(b.managers)) {
    const ids = new Set((await listMailboxes(d.id)).map((m) => m.id));
    c.managers = b.managers.filter((id) => ids.has(id));
  }
  endPortalSessions(c);
  return portalInfo(d.name);
});

// ---- the customer's side

route('POST', '/api/kunde/login', async (req) => {
  const b = await readJson(req);
  const email = String(b.email || '').trim().toLowerCase();
  const keys = ['kunde-login:' + clientIp(req), 'kunde-login:' + email];
  throttle(keys[0]);
  throttle(keys[1], 8);
  const at = email.lastIndexOf('@');
  // The password first: a stranger learns nothing about which addresses or domains exist.
  if (at < 1 || !(await mailboxPasswordOk(email, String(b.password || '')))) { failed(...keys); throw new UserError('E-Mail-Adresse oder Passwort stimmt nicht.', 401); }
  const domain = email.slice(at + 1), local = email.slice(0, at);
  const c = portalOf(domain);
  const domainObj = c && (await findDomain(domain).catch(() => null));
  const m = domainObj && (await listMailboxes(domainObj.id)).find((x) => x.name === local);
  if (!m) throw new UserError('Für {domain} ist die Verwaltung nicht eingeschaltet. Ihre Agentur kann das tun.', 403, { domain });
  if (!(await ensureManagers(domainObj, c)).includes(m.id)) throw new UserError('{email} darf die Postfächer nicht verwalten. Ihre Agentur kann das freischalten.', 403, { email });
  return { body: { ok: true }, headers: { 'Set-Cookie': cookie(req, 'k', kundeSessions.make(domain, m.id, c.epoch || 0), 8 * 3600) } };
}, { open: true });
// The sign-in page shows whose it is.
route('GET', '/api/kunde/brand', async () => ({ agencyName: settings().agencyName }), { open: true });
route('POST', '/api/kunde/logout', async (req) => ({ body: { ok: true }, headers: { 'Set-Cookie': cookie(req, 'k', '', 0) } }), { open: true });
route('GET', '/api/kunde', async (req) => {
  const { domainObj, c, accountId } = req.kunde;
  const s = settings();
  const host = (await getSystem()).defaultHostname;
  const mailboxes = await listMailboxes(domainObj.id);
  return {
    domain: domainObj.name, customerName: domainObj.description || '', agencyName: s.agencyName, webmailUrl: s.webmailUrl,
    host, client: clientSettings(host), mailboxes, maxMailboxes: c.maxMailboxes || s.defaultMaxMailboxes,
    me: (mailboxes.find((m) => m.id === accountId) || {}).email || '',
  };
}, { kunde: true });
route('POST', '/api/kunde/mailboxes', async (req) => {
  const { domainObj, c } = req.kunde;
  const max = c.maxMailboxes || settings().defaultMaxMailboxes;
  if ((await listMailboxes(domainObj.id)).length >= max) throw new UserError('Es sind schon {max} Postfächer angelegt, mehr sind nicht vereinbart. Bitte bei Ihrer Agentur melden.', 400, { max });
  const b = await readJson(req);
  return createMailbox(domainObj, { local: b.local, displayName: b.displayName, password: b.password }, langOf(req));
}, { kunde: true });
route('POST', '/api/kunde/mailboxes/:id/password', async (req, p) => {
  const { domainObj, c, accountId } = req.kunde;
  const b = await readJson(req);
  const r = await resetPassword(domainObj, p.id, b.password);
  if (c.managers.includes(p.id)) {
    endPortalSessions(c);
    // Their own password: they stay signed in, everybody else who used the old one doesn't.
    if (p.id === accountId) return { body: r, headers: { 'Set-Cookie': cookie(req, 'k', kundeSessions.make(domainObj.name, accountId, c.epoch), 8 * 3600) } };
  }
  return r;
}, { kunde: true });
route('GET', '/api/portal/:token', async () => { throw new UserError('Dieser Link gilt nicht mehr.', 410); }, { open: true });

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const pathname = url.pathname;
  const lang = langOf(req);
  try {
    if (req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/healthz') {
      const file = pathname.slice(1);
      if (UI[file] && file !== 'index.html') return send(res, 200, UI[file], { 'Content-Type': TYPES[file.split('.').pop()], 'Cache-Control': 'no-cache' });
      return send(res, 200, UI['index.html'], { 'Content-Type': TYPES.html, 'Content-Security-Policy': CSP });
    }
    const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
    if (!r) return send(res, 404, { error: tr(lang, 'Nicht gefunden.') });
    if (r.kunde) req.kunde = await kundeSession(req);
    else if (!r.open && !sessions.ok(cookies(req).s)) return send(res, 401, { error: tr(lang, 'Bitte anmelden.') });
    if (req.method !== 'GET' && !r.open && !/application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: tr(lang, 'JSON erwartet.') });
    const params = Object.fromEntries(Object.entries(pathname.match(r.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    const out = await r.handler(req, params);
    if (out && out.body !== undefined && out.headers) return send(res, 200, out.body, out.headers);
    if (out && out.stalwart && out.stalwart.error) out.stalwart.error = tr(lang, out.stalwart.error, out.stalwart.vars);
    return send(res, 200, out);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(req.method, pathname, e);
    return send(res, status, { error: e instanceof UserError ? tr(lang, e.message, e.vars) : tr(lang, 'Interner Fehler. Details stehen im Log des Panels.') });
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
