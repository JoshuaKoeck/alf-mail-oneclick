'use strict';
// Mail-Panel UI: plain DOM, no framework. Every value from the server goes in as text, never as HTML.

const $app = document.getElementById('app');
const PORTAL = location.pathname.startsWith('/k/') ? location.pathname.split('/')[2] : null;
let cleanups = [];
let overview = null;

// ------------------------------------------------------------ helpers

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const t = (s) => document.createTextNode(s);

class ApiError extends Error {}
async function api(method, url, body) {
  const res = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body !== undefined || method !== 'GET' ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined,
  });
  if (res.status === 401 && !PORTAL && !url.endsWith('/login')) { go('#/login'); throw new ApiError('Bitte anmelden.'); }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new ApiError((data && data.error) || `Fehler ${res.status}`);
  return data;
}

function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }
function fmtBytes(b) {
  if (!b) return '0 MB';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  const n = b < 10 && i > 1 && Math.round(b * 10) % 10 ? b.toFixed(1).replace('.', ',') : Math.round(b);
  return `${n} ${u[i]}`;
}
function fmtDate(s) { try { return new Date(s).toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' }); } catch { return s; } }

function copyBtn(text, label = 'Kopieren', { plain } = {}) {
  const b = h('button', { class: plain ? null : 'copy', type: 'button', title: 'In die Zwischenablage' }, label);
  b.addEventListener('click', async () => {
    const value = typeof text === 'function' ? text() : text;
    try { await navigator.clipboard.writeText(value); } catch {
      const ta = h('textarea', {}, value); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    b.textContent = 'Kopiert ✓'; b.classList.add('done');
    setTimeout(() => { b.textContent = label; b.classList.remove('done'); }, 1600);
  });
  return b;
}

const STATUS = {
  ok: ['ok', 'Passt'], warn: ['warn', 'Fast'], wrong: ['bad', 'Ändern'], missing: ['bad', 'Fehlt'],
  pending: ['wait', 'Moment'], partial: ['warn', 'Teilweise'], error: ['bad', 'Fehler'], none: ['wait', 'Noch nicht'],
};
function pill(state, text) {
  const [cls, label] = STATUS[state] || ['wait', state];
  return h('span', { class: `pill ${cls}` }, text || label);
}

function errorBox(e) { return h('div', { class: 'error' }, e.message || String(e)); }
function busy(btn, on) { if (!btn) return; btn.disabled = on; btn.classList.toggle('busy', on); }

// A form whose submit calls fn(values); shows errors inline.
function form(fields, submitLabel, fn, { secondary } = {}) {
  const err = h('div', { class: 'form-error', role: 'alert' });
  const submit = h('button', { type: 'submit', class: 'primary' }, submitLabel);
  const el = h('form', { class: 'form', novalidate: true }, fields, err, h('div', { class: 'actions' }, submit, secondary || null));
  el.addEventListener('submit', async (ev) => {
    ev.preventDefault(); err.textContent = ''; busy(submit, true);
    const values = Object.fromEntries(new FormData(el).entries());
    try { await fn(values); } catch (e) { err.textContent = e.message; } finally { busy(submit, false); }
  });
  return el;
}
function field(label, input, help) {
  return h('label', { class: 'field' }, h('span', { class: 'label' }, label), input, help ? h('span', { class: 'help' }, help) : null);
}

function modal(title, body, { wide } = {}) {
  return new Promise((resolve) => {
    const close = (v) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    const box = h('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'x', type: 'button', 'aria-label': 'Schließen', onclick: () => close(null) }, '×')),
      typeof body === 'function' ? body(close) : body);
    const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) close(null); } }, box);
    document.body.append(overlay);
    document.addEventListener('keydown', onKey);
    const first = box.querySelector('input, textarea, button.primary'); if (first) first.focus();
  });
}

// ------------------------------------------------------------ credentials for the customer

function handoffText({ email, password, info }) {
  const lines = [
    `Ihr E-Mail-Postfach ${email} ist eingerichtet.`, '',
    `E-Mail-Adresse: ${email}`, password ? `Passwort: ${password}` : null, '',
    info.webmailUrl ? `Im Browser: ${info.webmailUrl}` : null, info.webmailUrl ? '' : null,
    'In Outlook, Apple Mail, Thunderbird oder auf dem Handy:',
    `  Posteingang (IMAP): ${info.host}, Port 993, SSL/TLS`,
    `  Postausgang (SMTP): ${info.host}, Port 465, SSL/TLS`,
    `  Benutzername: ${email} (die ganze Adresse)`,
    info.agencyName ? '' : null, info.agencyName ? `Bei Fragen melden Sie sich gern bei ${info.agencyName}.` : null,
  ];
  return lines.filter((l) => l !== null).join('\n');
}
function credentialsModal({ title, email, password, info }) {
  const text = handoffText({ email, password, info });
  return modal(title, (close) => h('div', {},
    h('p', {}, 'Das Passwort wird nur jetzt angezeigt. Am besten gleich an den Kunden schicken:'),
    h('div', { class: 'secret' }, h('span', { class: 'mono' }, email), h('span', { class: 'mono strong' }, password), copyBtn(password, 'Passwort kopieren')),
    h('pre', { class: 'handoff' }, text),
    h('div', { class: 'actions' }, copyBtn(text, 'Ganzen Text kopieren', { plain: true }),
      h('a', { class: 'button', href: `mailto:?subject=${encodeURIComponent('Ihr E-Mail-Postfach ' + email)}&body=${encodeURIComponent(text)}` }, 'Als E-Mail öffnen'),
      h('button', { type: 'button', class: 'primary', onclick: () => close(true) }, 'Fertig'))), { wide: true });
}

// ------------------------------------------------------------ layout

function layout(active, ...content) {
  const s = overview && overview.settings;
  const nav = [['#/', 'Kunden', 'kunden'], ['#/server', 'Server', 'server'], ['#/einstellungen', 'Einstellungen', 'einstellungen']];
  $app.replaceChildren(
    h('header', { class: 'top' },
      h('a', { class: 'brand', href: '#/' }, h('span', { class: 'logo' }, '✉'), (s && s.agencyName) ? `${s.agencyName} · Mail` : 'Mail'),
      h('nav', {}, nav.map(([href, label, key]) => h('a', { href, class: key === active ? 'active' : null }, label))),
      h('button', { class: 'link', type: 'button', onclick: async () => { await api('POST', '/api/logout'); go('#/login'); } }, 'Abmelden')),
    h('main', {}, content));
}
function card(title, ...content) { return h('section', { class: 'card' }, title ? h('h2', {}, title) : null, content); }

// ------------------------------------------------------------ views

async function viewLogin() {
  $app.replaceChildren(h('main', { class: 'narrow center' }, h('div', { class: 'card login' },
    h('h1', {}, h('span', { class: 'logo' }, '✉'), ' Mail-Panel'),
    form([field('Passwort', h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }),
      'Steht beim Deploy unter PANEL_PASSWORD. Vergessen? In Alf beim Dienst „panel“ einen neuen Wert setzen.')], 'Anmelden', async (v) => {
      await api('POST', '/api/login', { password: v.password }); go('#/');
    }))));
}

async function loadOverview() { overview = await api('GET', '/api/overview'); return overview; }

async function viewCustomers() {
  const o = await loadOverview();
  const banner = !o.stalwart.ok ? h('div', { class: 'banner bad' }, o.stalwart.error)
    : !o.server || !o.server.configured ? h('div', { class: 'banner warn' }, 'Der Mailserver ist noch nicht eingerichtet. ', h('a', { href: '#/server' }, 'Jetzt einrichten →')) : null;
  const rows = o.domains.map((d) => {
    const status = h('span', { class: 'pill wait' }, '…');
    api('GET', `/api/domains/${encodeURIComponent(d.name)}/dns`).then((r) => status.replaceWith(pill(r.summary.state, r.summary.state === 'ok' ? 'DNS passt' : `DNS ${r.summary.ok}/${r.summary.total}`))).catch(() => status.replaceWith(pill('error', 'DNS ?')));
    return h('tr', { class: 'clickable', onclick: (e) => { if (!e.target.closest('button')) go(`#/d/${d.name}`); } },
      h('td', {}, h('div', { class: 'strong' }, d.customerName || d.name), d.customerName ? h('div', { class: 'muted' }, d.name) : null),
      h('td', {}, status),
      h('td', { class: 'num' }, `${d.mailboxes} ${d.mailboxes === 1 ? 'Postfach' : 'Postfächer'}`),
      h('td', { class: 'right' }, h('button', { type: 'button', onclick: () => addMailboxModal(d.name).then((ok) => ok && render()) }, '+ Postfach')));
  });
  layout('kunden', banner,
    h('div', { class: 'title-row' }, h('h1', {}, 'Kunden'), h('a', { class: 'button primary big', href: '#/neu' }, '+ Neuer Kunde')),
    o.domains.length ? card(null, h('table', { class: 'list' }, h('tbody', {}, rows)))
      : card(null, h('div', { class: 'empty' }, h('p', { class: 'strong' }, 'Noch keine Kunden.'),
        h('p', { class: 'muted' }, 'Mit „Neuer Kunde“ bekommt eine Domain ihr erstes Postfach. Danach zeigt das Panel, welche DNS-Einträge der Kunde braucht.'),
        h('a', { class: 'button primary', href: '#/neu' }, '+ Neuer Kunde'))));
}

async function addMailboxModal(domain, { portal } = {}) {
  const base = portal ? `/api/portal/${PORTAL}` : `/api/domains/${encodeURIComponent(domain)}`;
  const info = await api('GET', base);
  const created = await modal(`Neues Postfach bei ${domain}`, (close) => form([
    field('Adresse', h('div', { class: 'addr' }, h('input', { name: 'local', placeholder: 'z. B. kontakt', required: true, autocomplete: 'off' }), h('span', { class: 'at' }, '@' + domain))),
    field('Name (optional)', h('input', { name: 'displayName', placeholder: 'z. B. Anna Schmidt' }), 'Wird angezeigt, wenn von dieser Adresse geschrieben wird.'),
    portal ? null : field('Speicherplatz in GB', h('input', { name: 'quotaGb', type: 'number', min: '0', step: '1', value: String(overview ? overview.settings.defaultQuotaGb : 5) }), '0 = unbegrenzt'),
  ], 'Postfach anlegen', async (v) => {
    const r = await api('POST', `${base}/mailboxes`, { local: v.local, displayName: v.displayName, ...(portal ? {} : { quotaGb: v.quotaGb }) });
    close(r);
  }));
  if (!created) return false;
  await credentialsModal({ title: 'Postfach angelegt', email: created.email, password: created.password, info });
  return true;
}

async function viewNewCustomer() {
  if (!overview) await loadOverview();
  const domainInput = h('input', { name: 'domain', placeholder: 'baeckerei-mueller.de', required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const at = h('span', { class: 'at' }, '@…');
  domainInput.addEventListener('input', () => { at.textContent = '@' + (domainInput.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') || '…'); });
  layout('kunden', h('div', { class: 'narrow' },
    h('p', {}, h('a', { href: '#/' }, '← Kunden')),
    h('h1', {}, 'Neuer Kunde'),
    card(null, form([
      field('Domain des Kunden', domainInput, 'Die Domain, auf der die Adressen enden sollen. Ohne www.'),
      field('Kundenname (optional)', h('input', { name: 'customerName', placeholder: 'Bäckerei Müller' })),
      field('Erstes Postfach', h('div', { class: 'addr' }, h('input', { name: 'mailbox', value: 'info', required: true, autocomplete: 'off' }), at)),
      field('Name im Postfach (optional)', h('input', { name: 'displayName', placeholder: 'z. B. Bäckerei Müller' })),
    ], 'Kunde anlegen', async (v) => {
      const r = await api('POST', '/api/domains', v);
      sessionStorage.setItem('created', JSON.stringify(r.mailbox));
      go(`#/d/${r.domain}`);
    })),
    h('p', { class: 'muted small' }, 'Das Panel legt die Domain auf dem Mailserver an, erzeugt den DKIM-Schlüssel und das erste Postfach. Danach zeigt es die DNS-Einträge, die der Kunde braucht.')));
}

function recordsTable(records, { showOptional }) {
  const rows = records.filter((r) => r.required || showOptional).map((r) => h('tr', {},
    h('td', {}, pill(r.status)),
    h('td', { class: 'mono' }, r.type),
    h('td', {}, h('div', { class: 'cell-copy' }, h('span', { class: 'mono' }, r.host), copyBtn(r.host, '⧉')), h('div', { class: 'muted tiny mono' }, r.name)),
    h('td', { class: 'value' },
      r.value ? h('div', { class: 'cell-copy' }, h('span', { class: 'mono wrap' }, r.type === 'SRV' ? `${r.srvTarget} · Port ${r.srvPort}` : r.value), copyBtn(r.type === 'SRV' ? r.srvTarget : r.value, '⧉')) : h('span', { class: 'muted' }, '–'),
      r.type === 'MX' || r.type === 'SRV' ? h('div', { class: 'muted tiny' }, r.type === 'MX' ? `Priorität ${r.priority}` : 'Priorität 0 · Gewichtung 1') : null,
      r.hint ? h('div', { class: 'hint' }, r.hint) : null,
      r.status !== 'ok' && r.found && r.found.length ? h('div', { class: 'muted tiny' }, 'Gefunden: ', r.found.join(' | ')) : null)));
  return h('table', { class: 'records' }, h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, 'Typ'), h('th', {}, 'Name / Host'), h('th', {}, 'Wert'))), h('tbody', {}, rows));
}

async function viewDomain(name) {
  const d = await api('GET', `/api/domains/${encodeURIComponent(name)}`);
  if (!overview) await loadOverview().catch(() => {});
  const info = { host: d.host, webmailUrl: d.webmailUrl, agencyName: d.agencyName };
  const created = JSON.parse(sessionStorage.getItem('created') || 'null');
  sessionStorage.removeItem('created');

  // DNS, refreshed while something is missing
  const dnsBody = h('div', {}, h('p', { class: 'muted' }, 'Prüfe DNS …'));
  const dnsPill = h('span');
  let showOptional = false;
  let last = null;
  const drawDns = () => {
    if (!last) return;
    const opt = h('button', { type: 'button', class: 'link' }, showOptional ? 'Optionale Einträge ausblenden' : 'Optionale Einträge zeigen (Mail-Programme finden den Server dann von allein)');
    opt.onclick = () => { showOptional = !showOptional; drawDns(); };
    dnsBody.replaceChildren(
      recordsTable(last.records, { showOptional }),
      h('div', { class: 'actions spread' }, opt, h('a', { class: 'button', href: `/api/domains/${encodeURIComponent(name)}/zone` }, 'Als Zonendatei laden')));
    dnsPill.replaceChildren(pill(last.summary.state, last.summary.state === 'ok' ? 'Alles eingetragen' : `${last.summary.ok} von ${last.summary.total} eingetragen`));
  };
  const loadDns = async () => {
    try { last = await api('GET', `/api/domains/${encodeURIComponent(name)}/dns`); drawDns(); } catch (e) { dnsBody.replaceChildren(errorBox(e)); }
  };
  loadDns();
  const timer = setInterval(() => { if (!last || last.summary.state !== 'ok' || showOptional) loadDns(); }, 20000);
  cleanups.push(() => clearInterval(timer));

  const quotaUse = (m) => m.quotaBytes ? `${fmtBytes(m.usedBytes)} von ${fmtBytes(m.quotaBytes)}` : `${fmtBytes(m.usedBytes)} · unbegrenzt`;
  const mailboxRows = d.mailboxes.map((m) => h('tr', {},
    h('td', {}, h('div', { class: 'strong mono' }, m.email), m.displayName ? h('div', { class: 'muted' }, m.displayName) : null,
      m.aliases.length ? h('div', { class: 'muted tiny' }, 'Auch: ', m.aliases.map((a) => `${a}@${d.name}`).join(', ')) : null),
    h('td', { class: 'muted' }, quotaUse(m)),
    h('td', { class: 'right nowrap' },
      h('button', { type: 'button', onclick: async () => {
        if (!confirm(`Neues Passwort für ${m.email}? Das alte gilt dann nicht mehr, auch nicht in Mail-Programmen.`)) return;
        const r = await api('POST', `/api/domains/${encodeURIComponent(name)}/mailboxes/${m.id}/password`, {});
        await credentialsModal({ title: 'Neues Passwort', email: r.email, password: r.password, info });
      } }, 'Passwort neu'),
      h('button', { type: 'button', onclick: () => editMailbox(name, m).then((ok) => ok && render()) }, 'Bearbeiten'),
      h('button', { type: 'button', class: 'danger-link', onclick: () => deleteMailbox(name, m).then((ok) => ok && render()) }, 'Löschen'))));

  const portalCard = card('Kunden-Zugang',
    h('p', { class: 'muted' }, `Ein Link für den Kunden: Er sieht nur ${d.name}, kann selbst Postfächer anlegen (bis ${d.maxMailboxes}) und Passwörter zurücksetzen. Ohne Passwort fürs Panel.`),
    d.portalUrl
      ? h('div', {}, h('div', { class: 'cell-copy box' }, h('span', { class: 'mono wrap' }, d.portalUrl), copyBtn(d.portalUrl)),
        h('div', { class: 'actions' },
          h('button', { type: 'button', onclick: async () => { if (confirm('Neuen Link erzeugen? Der alte gilt dann nicht mehr.')) { await api('POST', `/api/domains/${encodeURIComponent(name)}/portal`, { enable: true }); render(); } } }, 'Neuen Link erzeugen'),
          h('button', { type: 'button', onclick: async () => { if (confirm('Kunden-Zugang abschalten?')) { await api('POST', `/api/domains/${encodeURIComponent(name)}/portal`, { enable: false }); render(); } } }, 'Abschalten'),
          h('button', { type: 'button', onclick: () => editLimits(name, d).then((ok) => ok && render()) }, 'Höchstzahl ändern')))
      : h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: async () => { await api('POST', `/api/domains/${encodeURIComponent(name)}/portal`, { enable: true }); render(); } }, 'Link erzeugen')));

  layout('kunden',
    h('p', {}, h('a', { href: '#/' }, '← Kunden')),
    h('div', { class: 'title-row' },
      h('div', {}, h('h1', {}, d.customerName || d.name), d.customerName ? h('div', { class: 'muted' }, d.name) : null),
      h('div', { class: 'row' }, dnsPill, h('button', { type: 'button', onclick: () => renameCustomer(name, d).then((ok) => ok && render()) }, 'Umbenennen'))),
    created ? h('section', { class: 'card highlight' },
      h('h2', {}, 'Angelegt. Jetzt noch zwei Dinge:'),
      h('ol', { class: 'steps' },
        h('li', {}, h('strong', {}, 'Zugangsdaten an den Kunden schicken. '), 'Das Passwort steht nur hier: ',
          h('div', { class: 'secret' }, h('span', { class: 'mono' }, created.email), h('span', { class: 'mono strong' }, created.password), copyBtn(handoffText({ email: created.email, password: created.password, info }), 'Text für den Kunden kopieren'))),
        h('li', {}, h('strong', {}, 'DNS-Einträge eintragen '), 'beim Anbieter der Domain (IONOS, Strato, All-Inkl, Cloudflare …). Die Liste unten prüft sich alle 20 Sekunden selbst.'))) : null,
    card(null,
      h('div', { class: 'title-row' }, h('h2', {}, 'Postfächer'), h('button', { type: 'button', class: 'primary', onclick: () => addMailboxModal(name).then((ok) => ok && render()) }, '+ Postfach')),
      d.mailboxes.length ? h('table', { class: 'list' }, h('tbody', {}, mailboxRows)) : h('p', { class: 'muted' }, 'Noch kein Postfach.'),
      h('details', { class: 'client' }, h('summary', {}, 'Einstellungen für Mail-Programme'),
        h('dl', {}, h('dt', {}, 'Webmail'), h('dd', {}, d.webmailUrl ? h('a', { href: d.webmailUrl, target: '_blank', rel: 'noopener' }, d.webmailUrl) : '–'),
          h('dt', {}, 'Posteingang (IMAP)'), h('dd', { class: 'mono' }, `${d.host} · 993 · SSL/TLS`),
          h('dt', {}, 'Postausgang (SMTP)'), h('dd', { class: 'mono' }, `${d.host} · 465 · SSL/TLS`),
          h('dt', {}, 'Benutzername'), h('dd', {}, 'die ganze E-Mail-Adresse')))),
    card('DNS-Einträge',
      h('p', { class: 'muted' }, `Beim Domain-Anbieter von ${d.name} eintragen. „Name / Host“ ist das Feld für die Subdomain; @ heißt die Domain selbst (bei manchen Anbietern leer lassen).`),
      dnsBody),
    portalCard,
    h('div', { class: 'danger-zone' }, h('button', { type: 'button', class: 'danger-link', onclick: () => deleteDomain(name, d) }, `${d.name} mit allen Postfächern löschen`)));
}

function editMailbox(domain, m) {
  return modal(`${m.email} bearbeiten`, (close) => form([
    field('Name', h('input', { name: 'displayName', value: m.displayName })),
    field('Weitere Adressen, die hier ankommen', h('input', { name: 'aliases', value: m.aliases.join(', '), placeholder: 'kontakt, bestellung' }), `Nur der Teil vor dem @, durch Komma getrennt. Alle enden auf @${domain}.`),
    field('Speicherplatz in GB', h('input', { name: 'quotaGb', type: 'number', min: '0', step: '1', value: m.quotaBytes ? String(Math.round(m.quotaBytes / 1024 ** 3)) : '0' }), '0 = unbegrenzt'),
  ], 'Speichern', async (v) => {
    await api('PATCH', `/api/domains/${encodeURIComponent(domain)}/mailboxes/${m.id}`, { displayName: v.displayName, aliases: v.aliases, quotaGb: v.quotaGb });
    close(true);
  }));
}
function deleteMailbox(domain, m) {
  return modal(`${m.email} löschen?`, (close) => form([
    h('p', {}, 'Alle Mails darin sind dann weg. Das lässt sich nicht rückgängig machen.'),
    field(`Zum Bestätigen ${m.email} eintippen`, h('input', { name: 'confirm', autocomplete: 'off' })),
  ], 'Endgültig löschen', async (v) => { await api('DELETE', `/api/domains/${encodeURIComponent(domain)}/mailboxes/${m.id}`, { confirm: v.confirm.trim() }); close(true); }));
}
function renameCustomer(domain, d) {
  return modal('Kundenname', (close) => form([field('Kundenname', h('input', { name: 'customerName', value: d.customerName }))], 'Speichern', async (v) => {
    await api('PATCH', `/api/domains/${encodeURIComponent(domain)}`, { customerName: v.customerName }); close(true);
  }));
}
function editLimits(domain, d) {
  return modal('Höchstzahl Postfächer', (close) => form([field('So viele Postfächer darf der Kunde selbst anlegen', h('input', { name: 'max', type: 'number', min: '1', value: String(d.maxMailboxes) }))], 'Speichern', async (v) => {
    await api('PATCH', `/api/domains/${encodeURIComponent(domain)}`, { maxMailboxes: v.max }); close(true);
  }));
}
async function deleteDomain(domain, d) {
  const ok = await modal(`${domain} löschen?`, (close) => form([
    h('p', {}, `Die Domain und ${d.mailboxes.length === 1 ? 'ihr Postfach' : `alle ${d.mailboxes.length} Postfächer`} mit allen Mails werden gelöscht. Das lässt sich nicht rückgängig machen.`),
    field(`Zum Bestätigen ${domain} eintippen`, h('input', { name: 'confirm', autocomplete: 'off' })),
  ], 'Endgültig löschen', async (v) => { await api('DELETE', `/api/domains/${encodeURIComponent(domain)}`, { confirm: v.confirm.trim() }); close(true); }));
  if (ok) go('#/');
}

async function viewServer() {
  if (!overview) await loadOverview().catch(() => {});
  const s = await api('GET', '/api/server');
  const ipKnown = !!s.ip;
  const item = (state, title, ...body) => h('li', { class: 'check' }, h('div', { class: 'check-head' }, pill(state), h('strong', {}, title)), h('div', { class: 'check-body' }, body));
  const certText = s.cert.state === 'ok' ? `Gültig bis ${fmtDate(s.cert.validUntil)}, verlängert sich selbst.`
    : s.cert.state === 'error' ? `Let's Encrypt meldet: ${s.cert.detail}`
      : s.certEnable && s.certEnable.state === 'waiting-dns' ? 'Wird angefordert, sobald der A-Eintrag stimmt.'
        : s.certEnable && s.certEnable.state === 'waiting-ip' ? 'Braucht zuerst die IP-Adresse.' : 'Wird gerade angefordert …';
  const mailto = `mailto:contact@runalf.com?subject=${encodeURIComponent('Reverse DNS für ' + s.ip)}&body=${encodeURIComponent(`Hallo,\n\nbitte den Reverse-DNS-Eintrag (PTR) der Adresse ${s.ip} auf ${s.hostname} setzen.\n\nDanke!`)}`;
  const outbound = s.outbound;
  const outBody = h('div', {});
  const drawOut = (o) => outBody.replaceChildren(
    o ? h('p', {}, o.ok ? 'Verbindung zu Gmail auf Port 25 klappt.' : `Keine Verbindung: ${o.detail}`) : h('p', { class: 'muted' }, 'Noch nicht getestet.'),
    h('button', { type: 'button', onclick: async (e) => { busy(e.target, true); try { const r = await api('POST', '/api/server/outbound-test'); drawOut(r); if (r.detectedIp && !ipKnown) render(); } catch (err) { outBody.append(errorBox(err)); } finally { busy(e.target, false); } } }, 'Jetzt testen'));
  drawOut(outbound);

  const setupForm = card(s.configured ? (s.ipFromAlf ? 'Name ändern' : 'Name und IP ändern') : 'Mailserver einrichten', form([
    field('Name des Mailservers', h('input', { name: 'hostname', value: s.hostname, placeholder: 'mail.ihre-agentur.de', required: true }), 'Eine Subdomain Ihrer Agentur. Alle Kunden-Domains zeigen per MX auf diesen Namen.'),
    s.ipFromAlf
      ? field('IP-Adresse des Mailservers', h('input', { value: s.ip || 'noch keine', readonly: true, class: 'readonly' }), 'Kommt von selbst aus Alf (feste IP des Dienstes „stalwart“).')
      : field('IP-Adresse des Mailservers', h('input', { name: 'ip', value: s.ip, placeholder: '51.75.1.5' }), 'In Alf: Dienst „stalwart“ → Settings → Networking → Dedicated IP.'),
    field('E-Mail für Zertifikats-Hinweise (optional)', h('input', { name: 'acmeEmail', type: 'email', value: s.acmeEmail || '', placeholder: 'technik@ihre-agentur.de' })),
  ], s.configured ? 'Speichern' : 'Einrichten', async (v) => { await api('POST', '/api/server', v); render(); }));

  layout('server',
    h('h1', {}, 'Server'),
    card(null, h('ol', { class: 'checks' },
      item(s.configured ? 'ok' : 'missing', 'Mailserver eingerichtet', s.configured ? h('p', { class: 'mono' }, s.hostname) : h('p', {}, s.ipFromAlf ? 'Unten den Namen eintragen.' : 'Unten Name und IP eintragen.')),
      item(s.host.aOk ? 'ok' : 'missing', 'A-Eintrag für den Server',
        ipKnown ? h('div', {}, h('p', {}, 'Beim Anbieter Ihrer Agentur-Domain eintragen:'),
          h('table', { class: 'records' }, h('tbody', {}, h('tr', {}, h('td', { class: 'mono' }, 'A'), h('td', {}, h('div', { class: 'cell-copy' }, h('span', { class: 'mono' }, s.hostname), copyBtn(s.hostname, '⧉'))), h('td', {}, h('div', { class: 'cell-copy' }, h('span', { class: 'mono' }, s.ip), copyBtn(s.ip, '⧉')))))),
          !s.host.aOk && s.host.a.length ? h('p', { class: 'hint' }, `Zeigt im Moment auf ${s.host.a.join(', ')}.`) : null)
          : h('p', {}, s.ipFromAlf ? 'Der Dienst „stalwart“ hat in Alf noch keine feste IP. Unter Settings → Networking eine holen; das Panel übernimmt sie von selbst.' : 'Zuerst die IP-Adresse unten eintragen.')),
      item(s.cert.state === 'ok' ? 'ok' : s.cert.state === 'error' ? 'error' : 'pending', 'Zertifikat (Let\'s Encrypt)', h('p', {}, certText)),
      item(s.host.ptrOk ? 'ok' : 'missing', 'Reverse DNS (PTR)', s.host.ptrOk ? h('p', {}, `${s.ip} → ${s.hostname}`)
        : h('div', {}, h('p', {}, 'Gmail, Outlook & Co. nehmen ohne ihn kaum Mails an. Alf setzt ihn auf Anfrage.'), ipKnown ? h('a', { class: 'button', href: mailto }, 'Anfrage an Alf schreiben') : null,
          s.host.ptr.length ? h('p', { class: 'muted tiny' }, `Im Moment: ${s.host.ptr.join(', ')}`) : null)),
      item(outbound ? (outbound.ok ? 'ok' : 'error') : 'none', 'Ausgehende Mails (Port 25)', outBody),
      item(s.webmailUrl ? 'ok' : 'none', 'Webmail', s.webmailUrl ? h('p', {}, h('a', { href: s.webmailUrl, target: '_blank', rel: 'noopener' }, s.webmailUrl), h('span', { class: 'muted' }, '  Eigene Adresse (z. B. webmail.ihre-agentur.de)? In Alf beim Dienst „webmail“ eine Domain hinzufügen und sie unter Einstellungen eintragen.')) : h('p', {}, 'Unter Einstellungen eintragen.')))),
    setupForm);
}

async function viewSettings() {
  const o = await loadOverview();
  const s = o.settings;
  layout('einstellungen', h('div', { class: 'narrow' },
    h('h1', {}, 'Einstellungen'),
    card(null, form([
      field('Name der Agentur', h('input', { name: 'agencyName', value: s.agencyName, placeholder: 'Muster Webdesign' }), 'Steht im Panel, im Kunden-Zugang und im Text an Kunden.'),
      field('Webmail-Adresse', h('input', { name: 'webmailUrl', value: s.webmailUrl, placeholder: 'https://webmail.ihre-agentur.de' }), 'Wo Kunden ihre Mails im Browser lesen.'),
      field('Speicherplatz pro neuem Postfach (GB)', h('input', { name: 'defaultQuotaGb', type: 'number', min: '0', value: String(s.defaultQuotaGb) }), '0 = unbegrenzt'),
      field('Postfächer, die ein Kunde selbst anlegen darf', h('input', { name: 'defaultMaxMailboxes', type: 'number', min: '1', value: String(s.defaultMaxMailboxes) }), 'Gilt für neue Kunden; pro Kunde änderbar.'),
    ], 'Speichern', async (v) => { await api('POST', '/api/settings', v); await loadOverview(); render(); }))));
}

// ------------------------------------------------------------ customer portal

async function viewPortal() {
  let p;
  try { p = await api('GET', `/api/portal/${PORTAL}`); } catch (e) {
    $app.replaceChildren(h('main', { class: 'narrow center' }, card('E-Mail', errorBox(e)))); return;
  }
  document.title = `E-Mail · ${p.customerName || p.domain}`;
  const info = { host: p.host, webmailUrl: p.webmailUrl, agencyName: p.agencyName };
  const canAdd = p.mailboxes.length < p.maxMailboxes;
  $app.replaceChildren(
    h('header', { class: 'top' }, h('span', { class: 'brand' }, h('span', { class: 'logo' }, '✉'), p.agencyName ? `${p.agencyName} · E-Mail` : 'E-Mail')),
    h('main', {},
      h('div', { class: 'title-row' }, h('div', {}, h('h1', {}, p.customerName || p.domain), h('div', { class: 'muted' }, `E-Mail-Postfächer bei ${p.domain}`)),
        canAdd ? h('button', { type: 'button', class: 'primary big', onclick: () => addMailboxModal(p.domain, { portal: true }).then((ok) => ok && viewPortal()) }, '+ Postfach') : null),
      card(null,
        h('table', { class: 'list' }, h('tbody', {}, p.mailboxes.map((m) => h('tr', {},
          h('td', {}, h('div', { class: 'strong mono' }, m.email), m.displayName ? h('div', { class: 'muted' }, m.displayName) : null),
          h('td', { class: 'muted' }, m.quotaBytes ? `${fmtBytes(m.usedBytes)} von ${fmtBytes(m.quotaBytes)}` : fmtBytes(m.usedBytes)),
          h('td', { class: 'right' }, h('button', { type: 'button', onclick: async () => {
            if (!confirm(`Neues Passwort für ${m.email}? Das alte gilt dann nicht mehr, auch nicht in Mail-Programmen.`)) return;
            const r = await api('POST', `/api/portal/${PORTAL}/mailboxes/${m.id}/password`, {});
            await credentialsModal({ title: 'Neues Passwort', email: r.email, password: r.password, info });
          } }, 'Passwort neu')))))),
        h('p', { class: 'muted small' }, `${p.mailboxes.length} von ${p.maxMailboxes} Postfächern.${canAdd ? '' : ' Für mehr bitte bei Ihrer Agentur melden.'}`)),
      card('So lesen Sie Ihre Mails',
        h('dl', {}, h('dt', {}, 'Im Browser'), h('dd', {}, p.webmailUrl ? h('a', { href: p.webmailUrl, target: '_blank', rel: 'noopener' }, p.webmailUrl) : '–'),
          h('dt', {}, 'Posteingang (IMAP)'), h('dd', { class: 'mono' }, `${p.host} · Port 993 · SSL/TLS`),
          h('dt', {}, 'Postausgang (SMTP)'), h('dd', { class: 'mono' }, `${p.host} · Port 465 · SSL/TLS`),
          h('dt', {}, 'Benutzername'), h('dd', {}, 'Ihre ganze E-Mail-Adresse')))));
}

// ------------------------------------------------------------ router

async function render() {
  cleanups.forEach((f) => f()); cleanups = [];
  if (PORTAL) return viewPortal();
  const hash = location.hash || '#/';
  try {
    if (hash === '#/login') return await viewLogin();
    if (hash === '#/neu') return await viewNewCustomer();
    if (hash.startsWith('#/d/')) return await viewDomain(decodeURIComponent(hash.slice(4)));
    if (hash === '#/server') return await viewServer();
    if (hash === '#/einstellungen') return await viewSettings();
    return await viewCustomers();
  } catch (e) {
    if (e.message === 'Bitte anmelden.') return;
    layout('', card('Das hat nicht geklappt', errorBox(e), h('p', {}, h('a', { href: '#/' }, 'Zurück'))));
  }
}
window.addEventListener('hashchange', render);
render();
