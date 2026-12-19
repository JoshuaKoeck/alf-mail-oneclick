'use strict';
// Mail-Panel UI: plain DOM, no framework. Every value from the server goes in as text, never as HTML.
// Texts are written in German and looked up in i18n.js for English: t('… {name} …', { name }).

const $app = document.getElementById('app');
if (location.pathname.startsWith('/k/')) location.replace('/kunden'); // links from before: now a sign-in
const PORTAL = location.pathname.replace(/\/+$/, '') === '/kunden';
let cleanups = [];
let overview = null;

// ------------------------------------------------------------ language

let LANG = (() => {
  try { const l = localStorage.getItem('lang'); if (l === 'de' || l === 'en') return l; } catch {}
  return /^de\b/i.test(navigator.language || '') ? 'de' : 'en';
})();
document.documentElement.lang = LANG;
function tl(lang, key, vars) {
  let out = (lang === 'en' && window.I18N_EN && window.I18N_EN[key]) || key;
  for (const [k, v] of Object.entries(vars || {})) out = out.split(`{${k}}`).join(String(v));
  return out;
}
const t = (key, vars) => tl(LANG, key, vars);
function setLang(l) { LANG = l; try { localStorage.setItem('lang', l); } catch {} document.documentElement.lang = l; render(); }
function langSwitch() {
  return h('div', { class: 'lang', role: 'group', 'aria-label': 'Sprache / Language' },
    ['de', 'en'].map((l) => h('button', { type: 'button', class: l === LANG ? 'on' : null, 'aria-pressed': String(l === LANG), onclick: () => setLang(l) }, l.toUpperCase())));
}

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

class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }
async function api(method, url, body) {
  const headers = { 'X-Lang': LANG };
  if (body !== undefined || method !== 'GET') headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, credentials: 'same-origin', headers, body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (res.status === 401 && !url.endsWith('/login')) {
    if (!PORTAL) go('#/login');
    throw new ApiError((data && data.error) || t('Bitte anmelden.'), 401);
  }
  if (!res.ok) throw new ApiError((data && data.error) || t('Fehler {status}', { status: res.status }), res.status);
  return data;
}

function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }
function fmtBytes(b) {
  if (!b) return '0 MB';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  const n = b < 10 && i > 1 && Math.round(b * 10) % 10 ? b.toFixed(1) : String(Math.round(b));
  return `${LANG === 'de' ? n.replace('.', ',') : n} ${u[i]}`;
}
function fmtDate(s) { try { return new Date(s).toLocaleDateString(LANG === 'de' ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' }); } catch { return s; } }

function copyBtn(text, label = t('Kopieren'), { plain } = {}) {
  const b = h('button', { class: plain ? null : 'copy', type: 'button', title: t('In die Zwischenablage') }, label);
  b.addEventListener('click', async () => {
    const value = typeof text === 'function' ? text() : text;
    try { await navigator.clipboard.writeText(value); } catch {
      const ta = h('textarea', {}, value); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    b.textContent = t('Kopiert ✓'); b.classList.add('done');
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
  return h('span', { class: `pill ${cls}` }, text || t(label));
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
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'x', type: 'button', 'aria-label': t('Schließen'), onclick: () => close(null) }, '×')),
      typeof body === 'function' ? body(close) : body);
    const overlay = h('div', { class: 'overlay', onclick: (e) => { if (e.target === overlay) close(null); } }, box);
    document.body.append(overlay);
    document.addEventListener('keydown', onKey);
    const first = box.querySelector('input, textarea, button.primary'); if (first) first.focus();
  });
}

// ------------------------------------------------------------ texts for the customer
// In the language the agency picks for that customer, not necessarily the panel's own.

function handoffText({ email, password, info }, lang = LANG) {
  const x = (k, v) => tl(lang, k, v);
  const lines = [
    x('Ihr E-Mail-Postfach {email} ist eingerichtet.', { email }), '',
    x('E-Mail-Adresse: {email}', { email }), password ? x('Passwort: {password}', { password }) : null, '',
    info.webmailUrl ? x('Im Browser: {url}', { url: info.webmailUrl }) : null, info.webmailUrl ? '' : null,
    x('In Outlook, Apple Mail, Thunderbird oder auf dem Handy:'),
    x('  Posteingang (IMAP): {host}, Port 993, SSL/TLS', { host: info.host }),
    x('  Postausgang (SMTP): {host}, Port 465, SSL/TLS', { host: info.host }),
    x('  Benutzername: {email} (die ganze Adresse)', { email }),
    info.agencyName ? '' : null, info.agencyName ? x('Bei Fragen melden Sie sich gern bei {agency}.', { agency: info.agencyName }) : null,
  ];
  return lines.filter((l) => l !== null).join('\n');
}
function portalText({ url, emails, domain, agencyName }, lang = LANG) {
  const x = (k, v) => tl(lang, k, v);
  return [
    x('Ihre E-Mail-Postfächer bei {domain} können Sie selbst verwalten: neue Postfächer anlegen und Passwörter neu setzen.', { domain }), '',
    x('Adresse: {url}', { url }),
    x('Anmelden mit: {emails} und dem Passwort dieses Postfachs', { emails: emails.join(x(' oder ')) }),
    agencyName ? '' : null, agencyName ? x('Bei Fragen melden Sie sich gern bei {agency}.', { agency: agencyName }) : null,
  ].filter((l) => l !== null).join('\n');
}
// Text to copy or mail, with its own language switch.
function textBlock(make, subject) {
  let lang = LANG;
  const pre = h('pre', { class: 'handoff' });
  const mail = h('a', { class: 'button' }, t('Als E-Mail öffnen'));
  const draw = () => {
    const text = make(lang);
    pre.textContent = text;
    mail.href = `mailto:?subject=${encodeURIComponent(subject(lang))}&body=${encodeURIComponent(text)}`;
    sw.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.l === lang));
  };
  const sw = h('div', { class: 'lang small', role: 'group', 'aria-label': t('Sprache des Texts') },
    h('span', { class: 'muted tiny' }, t('Text auf')), ['de', 'en'].map((l) => h('button', { type: 'button', 'data-l': l, onclick: () => { lang = l; draw(); } }, l === 'de' ? 'Deutsch' : 'English')));
  draw();
  return { el: h('div', {}, sw, pre), copy: copyBtn(() => make(lang), t('Ganzen Text kopieren'), { plain: true }), mail };
}
function credentialsModal({ title, email, password, info }) {
  const tb = textBlock((lang) => handoffText({ email, password, info }, lang), (lang) => tl(lang, 'Ihr E-Mail-Postfach {email}', { email }));
  return modal(title, (close) => h('div', {},
    h('p', {}, t('Das Passwort wird nur jetzt angezeigt. Am besten gleich an den Kunden schicken:')),
    h('div', { class: 'secret' }, h('span', { class: 'mono' }, email), h('span', { class: 'mono strong' }, password), copyBtn(password, t('Passwort kopieren'))),
    tb.el,
    h('div', { class: 'actions' }, tb.copy, tb.mail, h('button', { type: 'button', class: 'primary', onclick: () => close(true) }, t('Fertig')))), { wide: true });
}

// ------------------------------------------------------------ layout

function layout(active, ...content) {
  const s = overview && overview.settings;
  const nav = [['#/', 'Kunden', 'kunden'], ['#/server', 'Server', 'server'], ['#/einstellungen', 'Einstellungen', 'einstellungen']];
  $app.replaceChildren(
    h('header', { class: 'top' },
      h('a', { class: 'brand', href: '#/' }, h('span', { class: 'logo' }, '✉'), (s && s.agencyName) ? `${s.agencyName} · Mail` : 'Mail'),
      h('nav', {}, nav.map(([href, label, key]) => h('a', { href, class: key === active ? 'active' : null }, t(label)))),
      langSwitch(),
      h('button', { class: 'link', type: 'button', onclick: async () => { await api('POST', '/api/logout'); go('#/login'); } }, t('Abmelden'))),
    h('main', {}, content));
}
function card(title, ...content) { return h('section', { class: 'card' }, title ? h('h2', {}, title) : null, content); }

// ------------------------------------------------------------ views

async function viewLogin() {
  $app.replaceChildren(h('div', { class: 'corner' }, langSwitch()), h('main', { class: 'narrow center' }, h('div', { class: 'card login' },
    h('h1', {}, h('span', { class: 'logo' }, '✉'), ' ', t('Mail-Panel')),
    form([field(t('Passwort'), h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }),
      t('Steht beim Deploy unter PANEL_PASSWORD. Vergessen? In Alf beim Dienst „panel“ einen neuen Wert setzen.'))], t('Anmelden'), async (v) => {
      await api('POST', '/api/login', { password: v.password }); go('#/');
    }))));
}

async function loadOverview() { overview = await api('GET', '/api/overview'); return overview; }

async function viewCustomers() {
  const o = await loadOverview();
  const banner = !o.stalwart.ok ? h('div', { class: 'banner bad' }, o.stalwart.error)
    : !o.server || !o.server.configured ? h('div', { class: 'banner warn' }, t('Der Mailserver ist noch nicht eingerichtet.'), ' ', h('a', { href: '#/server' }, t('Jetzt einrichten →'))) : null;
  const rows = o.domains.map((d) => {
    const status = h('span', { class: 'pill wait' }, '…');
    api('GET', `/api/domains/${encodeURIComponent(d.name)}/dns`).then((r) => status.replaceWith(pill(r.summary.state, r.summary.state === 'ok' ? t('DNS passt') : `DNS ${r.summary.ok}/${r.summary.total}`))).catch(() => status.replaceWith(pill('error', 'DNS ?')));
    return h('tr', { class: 'clickable', onclick: (e) => { if (!e.target.closest('button')) go(`#/d/${d.name}`); } },
      h('td', {}, h('div', { class: 'strong' }, d.customerName || d.name), d.customerName ? h('div', { class: 'muted' }, d.name) : null),
      h('td', {}, status),
      h('td', { class: 'num' }, d.mailboxes === 1 ? t('1 Postfach') : t('{n} Postfächer', { n: d.mailboxes })),
      h('td', { class: 'right' }, h('button', { type: 'button', onclick: () => addMailboxModal(d.name).then((ok) => ok && render()) }, t('+ Postfach'))));
  });
  layout('kunden', banner,
    h('div', { class: 'title-row' }, h('h1', {}, t('Kunden')), h('a', { class: 'button primary big', href: '#/neu' }, t('+ Neuer Kunde'))),
    o.domains.length ? card(null, h('table', { class: 'list' }, h('tbody', {}, rows)))
      : card(null, h('div', { class: 'empty' }, h('p', { class: 'strong' }, t('Noch keine Kunden.')),
        h('p', { class: 'muted' }, t('Mit „Neuer Kunde“ bekommt eine Domain ihr erstes Postfach. Danach zeigt das Panel, welche DNS-Einträge der Kunde braucht.')),
        h('a', { class: 'button primary', href: '#/neu' }, t('+ Neuer Kunde')))));
}

async function addMailboxModal(domain, { portal } = {}) {
  const base = portal ? '/api/kunde' : `/api/domains/${encodeURIComponent(domain)}`;
  const info = await api('GET', base);
  const created = await modal(t('Neues Postfach bei {domain}', { domain }), (close) => form([
    field(t('Adresse'), h('div', { class: 'addr' }, h('input', { name: 'local', placeholder: t('z. B. kontakt'), required: true, autocomplete: 'off' }), h('span', { class: 'at' }, '@' + domain))),
    field(t('Name (optional)'), h('input', { name: 'displayName', placeholder: t('z. B. Anna Schmidt') }), t('Wird angezeigt, wenn von dieser Adresse geschrieben wird.')),
    portal ? null : field(t('Speicherplatz in GB'), h('input', { name: 'quotaGb', type: 'number', min: '0', step: '1', value: String(overview ? overview.settings.defaultQuotaGb : 5) }), t('0 = unbegrenzt')),
  ], t('Postfach anlegen'), async (v) => {
    const r = await api('POST', `${base}/mailboxes`, { local: v.local, displayName: v.displayName, ...(portal ? {} : { quotaGb: v.quotaGb }) });
    close(r);
  }));
  if (!created) return false;
  await credentialsModal({ title: t('Postfach angelegt'), email: created.email, password: created.password, info });
  return true;
}

async function viewNewCustomer() {
  if (!overview) await loadOverview();
  const domainInput = h('input', { name: 'domain', placeholder: t('baeckerei-mueller.de'), required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const at = h('span', { class: 'at' }, '@…');
  domainInput.addEventListener('input', () => { at.textContent = '@' + (domainInput.value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') || '…'); });
  layout('kunden', h('div', { class: 'narrow' },
    h('p', {}, h('a', { href: '#/' }, t('← Kunden'))),
    h('h1', {}, t('Neuer Kunde')),
    card(null, form([
      field(t('Domain des Kunden'), domainInput, t('Die Domain, auf der die Adressen enden sollen. Ohne www.')),
      field(t('Kundenname (optional)'), h('input', { name: 'customerName', placeholder: t('Bäckerei Müller') })),
      field(t('Erstes Postfach'), h('div', { class: 'addr' }, h('input', { name: 'mailbox', value: 'info', required: true, autocomplete: 'off' }), at)),
      field(t('Name im Postfach (optional)'), h('input', { name: 'displayName', placeholder: t('z. B. Bäckerei Müller') })),
    ], t('Kunde anlegen'), async (v) => {
      const r = await api('POST', '/api/domains', v);
      sessionStorage.setItem('created', JSON.stringify(r.mailbox));
      go(`#/d/${r.domain}`);
    })),
    h('p', { class: 'muted small' }, t('Das Panel legt die Domain auf dem Mailserver an, erzeugt den DKIM-Schlüssel und das erste Postfach. Danach zeigt es die DNS-Einträge, die der Kunde braucht.'))));
}

function recordsTable(records, { showOptional }) {
  const rows = records.filter((r) => r.required || showOptional).map((r) => h('tr', {},
    h('td', {}, pill(r.status)),
    h('td', { class: 'mono' }, r.type),
    h('td', {}, h('div', { class: 'cell-copy' }, h('span', { class: 'mono' }, r.host), copyBtn(r.host, '⧉')), h('div', { class: 'muted tiny mono' }, r.name)),
    h('td', { class: 'value' },
      r.value ? h('div', { class: 'cell-copy' }, h('span', { class: 'mono wrap' }, r.type === 'SRV' ? `${r.srvTarget} · Port ${r.srvPort}` : r.value), copyBtn(r.type === 'SRV' ? r.srvTarget : r.value, '⧉')) : h('span', { class: 'muted' }, '–'),
      r.type === 'MX' || r.type === 'SRV' ? h('div', { class: 'muted tiny' }, r.type === 'MX' ? t('Priorität {n}', { n: r.priority }) : t('Priorität 0 · Gewichtung 1')) : null,
      r.hint ? h('div', { class: 'hint' }, t(r.hint.t, r.hint.v)) : null,
      r.status !== 'ok' && r.found && r.found.length ? h('div', { class: 'muted tiny' }, t('Gefunden: '), r.found.join(' | ')) : null)));
  return h('table', { class: 'records' }, h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, t('Typ')), h('th', {}, t('Name / Host')), h('th', {}, t('Wert')))), h('tbody', {}, rows));
}

function portalCard(name, d, info) {
  const p = d.portal;
  const managers = d.mailboxes.filter((m) => p.managers.includes(m.id));
  if (!p.enabled) {
    return card(t('Kunden-Zugang'),
      h('p', { class: 'muted' }, t('Ihr Kunde kann seine Postfächer selbst verwalten: neue anlegen (bis {max}) und Passwörter neu setzen. Er meldet sich dafür mit einem seiner Postfächer an, mit dessen Passwort. Er sieht nur {domain}.', { max: d.maxMailboxes, domain: name })),
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: async () => { await api('POST', `/api/domains/${encodeURIComponent(name)}/portal`, { enable: true }); render(); } }, t('Einschalten'))));
  }
  const save = async (ids) => { await api('POST', `/api/domains/${encodeURIComponent(name)}/portal`, { managers: ids }); render(); };
  const checks = d.mailboxes.map((m) => h('label', { class: 'check-row' },
    h('input', { type: 'checkbox', checked: p.managers.includes(m.id), onchange: (e) => {
      const ids = new Set(p.managers); if (e.target.checked) ids.add(m.id); else ids.delete(m.id); save([...ids]);
    } }), h('span', { class: 'mono' }, m.email)));
  const tb = managers.length ? textBlock((lang) => portalText({ url: p.url, emails: managers.map((m) => m.email), domain: name, agencyName: info.agencyName }, lang), (lang) => tl(lang, 'Ihre E-Mail-Postfächer bei {domain}', { domain: name })) : null;
  return card(t('Kunden-Zugang'),
    h('p', { class: 'muted' }, t('Ihr Kunde meldet sich hier an und verwaltet die Postfächer von {domain} selbst (bis {max}):', { domain: name, max: d.maxMailboxes })),
    h('div', { class: 'cell-copy box' }, h('span', { class: 'mono wrap' }, p.url), copyBtn(p.url)),
    h('div', { class: 'field' }, h('span', { class: 'label' }, t('Anmelden dürfen (mit dem Passwort ihres Postfachs):')), checks,
      managers.length ? null : h('p', { class: 'hint' }, t('Noch niemand: mindestens ein Postfach ankreuzen.'))),
    tb ? h('details', { class: 'client' }, h('summary', {}, t('Text für den Kunden')), tb.el, h('div', { class: 'actions' }, tb.copy, tb.mail)) : null,
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => editLimits(name, d).then((ok) => ok && render()) }, t('Höchstzahl ändern')),
      h('button', { type: 'button', onclick: async () => { if (confirm(t('Kunden-Zugang abschalten? Wer gerade angemeldet ist, wird abgemeldet.'))) { await api('POST', `/api/domains/${encodeURIComponent(name)}/portal`, { enable: false }); render(); } } }, t('Abschalten'))));
}

async function viewDomain(name) {
  const d = await api('GET', `/api/domains/${encodeURIComponent(name)}`);
  if (!overview) await loadOverview().catch(() => {});
  const info = { host: d.host, webmailUrl: d.webmailUrl, agencyName: d.agencyName };
  const created = JSON.parse(sessionStorage.getItem('created') || 'null');
  sessionStorage.removeItem('created');

  // DNS, refreshed while something is missing
  const dnsBody = h('div', {}, h('p', { class: 'muted' }, t('Prüfe DNS …')));
  const dnsPill = h('span');
  let showOptional = false;
  let last = null;
  const drawDns = () => {
    if (!last) return;
    const opt = h('button', { type: 'button', class: 'link' }, showOptional ? t('Optionale Einträge ausblenden') : t('Optionale Einträge zeigen (Mail-Programme finden den Server dann von allein)'));
    opt.onclick = () => { showOptional = !showOptional; drawDns(); };
    dnsBody.replaceChildren(
      recordsTable(last.records, { showOptional }),
      h('div', { class: 'actions spread' }, opt, h('a', { class: 'button', href: `/api/domains/${encodeURIComponent(name)}/zone` }, t('Als Zonendatei laden'))));
    dnsPill.replaceChildren(pill(last.summary.state, last.summary.state === 'ok' ? t('Alles eingetragen') : t('{ok} von {total} eingetragen', last.summary)));
  };
  const loadDns = async () => {
    try { last = await api('GET', `/api/domains/${encodeURIComponent(name)}/dns`); drawDns(); } catch (e) { dnsBody.replaceChildren(errorBox(e)); }
  };
  loadDns();
  const timer = setInterval(() => { if (!last || last.summary.state !== 'ok' || showOptional) loadDns(); }, 20000);
  cleanups.push(() => clearInterval(timer));

  const quotaUse = (m) => m.quotaBytes ? t('{used} von {quota}', { used: fmtBytes(m.usedBytes), quota: fmtBytes(m.quotaBytes) }) : t('{used} · unbegrenzt', { used: fmtBytes(m.usedBytes) });
  const mailboxRows = d.mailboxes.map((m) => h('tr', {},
    h('td', {}, h('div', { class: 'strong mono' }, m.email), m.displayName ? h('div', { class: 'muted' }, m.displayName) : null,
      m.aliases.length ? h('div', { class: 'muted tiny' }, t('Auch: '), m.aliases.map((a) => `${a}@${d.name}`).join(', ')) : null),
    h('td', { class: 'muted' }, quotaUse(m)),
    h('td', { class: 'right nowrap' },
      h('button', { type: 'button', onclick: async () => {
        if (!confirm(t('Neues Passwort für {email}? Das alte gilt dann nicht mehr, auch nicht in Mail-Programmen.', { email: m.email }))) return;
        const r = await api('POST', `/api/domains/${encodeURIComponent(name)}/mailboxes/${m.id}/password`, {});
        await credentialsModal({ title: t('Neues Passwort'), email: r.email, password: r.password, info });
      } }, t('Passwort neu')),
      h('button', { type: 'button', onclick: () => editMailbox(name, m).then((ok) => ok && render()) }, t('Bearbeiten')),
      h('button', { type: 'button', class: 'danger-link', onclick: () => deleteMailbox(name, m).then((ok) => ok && render()) }, t('Löschen')))));

  let highlight = null;
  if (created) {
    const tb = textBlock((lang) => handoffText({ email: created.email, password: created.password, info }, lang), (lang) => tl(lang, 'Ihr E-Mail-Postfach {email}', { email: created.email }));
    highlight = h('section', { class: 'card highlight' },
      h('h2', {}, t('Angelegt. Jetzt noch zwei Dinge:')),
      h('ol', { class: 'steps' },
        h('li', {}, h('strong', {}, t('Zugangsdaten an den Kunden schicken.')), ' ', t('Das Passwort steht nur hier:'),
          h('div', { class: 'secret' }, h('span', { class: 'mono' }, created.email), h('span', { class: 'mono strong' }, created.password), copyBtn(created.password, t('Passwort kopieren'))),
          h('details', { class: 'client' }, h('summary', {}, t('Text für den Kunden')), tb.el, h('div', { class: 'actions' }, tb.copy, tb.mail))),
        h('li', {}, h('strong', {}, t('DNS-Einträge eintragen')), ' ', t('beim Anbieter der Domain (IONOS, Strato, All-Inkl, Cloudflare …). Die Liste unten prüft sich alle 20 Sekunden selbst.'))));
  }

  layout('kunden',
    h('p', {}, h('a', { href: '#/' }, t('← Kunden'))),
    h('div', { class: 'title-row' },
      h('div', {}, h('h1', {}, d.customerName || d.name), d.customerName ? h('div', { class: 'muted' }, d.name) : null),
      h('div', { class: 'row' }, dnsPill, h('button', { type: 'button', onclick: () => renameCustomer(name, d).then((ok) => ok && render()) }, t('Umbenennen')))),
    highlight,
    card(null,
      h('div', { class: 'title-row' }, h('h2', {}, t('Postfächer')), h('button', { type: 'button', class: 'primary', onclick: () => addMailboxModal(name).then((ok) => ok && render()) }, t('+ Postfach'))),
      d.mailboxes.length ? h('table', { class: 'list' }, h('tbody', {}, mailboxRows)) : h('p', { class: 'muted' }, t('Noch kein Postfach.')),
      h('details', { class: 'client' }, h('summary', {}, t('Einstellungen für Mail-Programme')), clientList(d))),
    card(t('DNS-Einträge'),
      h('p', { class: 'muted' }, t('Beim Domain-Anbieter von {domain} eintragen. „Name / Host“ ist das Feld für die Subdomain; @ heißt die Domain selbst (bei manchen Anbietern leer lassen).', { domain: d.name })),
      dnsBody),
    portalCard(name, d, info),
    h('div', { class: 'danger-zone' }, h('button', { type: 'button', class: 'danger-link', onclick: () => deleteDomain(name, d) }, t('{domain} mit allen Postfächern löschen', { domain: d.name }))));
}

function clientList(d, { customer } = {}) {
  return h('dl', {},
    h('dt', {}, customer ? t('Im Browser') : 'Webmail'), h('dd', {}, d.webmailUrl ? h('a', { href: d.webmailUrl, target: '_blank', rel: 'noopener' }, d.webmailUrl) : '–'),
    h('dt', {}, t('Posteingang (IMAP)')), h('dd', { class: 'mono' }, `${d.host} · Port 993 · SSL/TLS`),
    h('dt', {}, t('Postausgang (SMTP)')), h('dd', { class: 'mono' }, `${d.host} · Port 465 · SSL/TLS`),
    h('dt', {}, t('Benutzername')), h('dd', {}, customer ? t('Ihre ganze E-Mail-Adresse') : t('die ganze E-Mail-Adresse')));
}

function editMailbox(domain, m) {
  return modal(t('{email} bearbeiten', { email: m.email }), (close) => form([
    field(t('Name'), h('input', { name: 'displayName', value: m.displayName })),
    field(t('Weitere Adressen, die hier ankommen'), h('input', { name: 'aliases', value: m.aliases.join(', '), placeholder: t('kontakt, bestellung') }), t('Nur der Teil vor dem @, durch Komma getrennt. Alle enden auf @{domain}.', { domain })),
    field(t('Speicherplatz in GB'), h('input', { name: 'quotaGb', type: 'number', min: '0', step: '1', value: m.quotaBytes ? String(Math.round(m.quotaBytes / 1024 ** 3)) : '0' }), t('0 = unbegrenzt')),
  ], t('Speichern'), async (v) => {
    await api('PATCH', `/api/domains/${encodeURIComponent(domain)}/mailboxes/${m.id}`, { displayName: v.displayName, aliases: v.aliases, quotaGb: v.quotaGb });
    close(true);
  }));
}
function deleteMailbox(domain, m) {
  return modal(t('{email} löschen?', { email: m.email }), (close) => form([
    h('p', {}, t('Alle Mails darin sind dann weg. Das lässt sich nicht rückgängig machen.')),
    field(t('Zum Bestätigen {email} eintippen', { email: m.email }), h('input', { name: 'confirm', autocomplete: 'off' })),
  ], t('Endgültig löschen'), async (v) => { await api('DELETE', `/api/domains/${encodeURIComponent(domain)}/mailboxes/${m.id}`, { confirm: v.confirm.trim() }); close(true); }));
}
function renameCustomer(domain, d) {
  return modal(t('Kundenname'), (close) => form([field(t('Kundenname'), h('input', { name: 'customerName', value: d.customerName }))], t('Speichern'), async (v) => {
    await api('PATCH', `/api/domains/${encodeURIComponent(domain)}`, { customerName: v.customerName }); close(true);
  }));
}
function editLimits(domain, d) {
  return modal(t('Höchstzahl Postfächer'), (close) => form([field(t('So viele Postfächer darf der Kunde selbst anlegen'), h('input', { name: 'max', type: 'number', min: '1', value: String(d.maxMailboxes) }))], t('Speichern'), async (v) => {
    await api('PATCH', `/api/domains/${encodeURIComponent(domain)}`, { maxMailboxes: v.max }); close(true);
  }));
}
async function deleteDomain(domain, d) {
  const ok = await modal(t('{domain} löschen?', { domain }), (close) => form([
    h('p', {}, d.mailboxes.length === 1
      ? t('Die Domain und ihr Postfach mit allen Mails werden gelöscht. Das lässt sich nicht rückgängig machen.')
      : t('Die Domain und alle {n} Postfächer mit allen Mails werden gelöscht. Das lässt sich nicht rückgängig machen.', { n: d.mailboxes.length })),
    field(t('Zum Bestätigen {domain} eintippen', { domain }), h('input', { name: 'confirm', autocomplete: 'off' })),
  ], t('Endgültig löschen'), async (v) => { await api('DELETE', `/api/domains/${encodeURIComponent(domain)}`, { confirm: v.confirm.trim() }); close(true); }));
  if (ok) go('#/');
}

// The panel's and the webmail's addresses: Alf's own, or one of the agency's.
function addressesCard(s) {
  const a = s.addresses;
  const row = (kind, label, example, service) => {
    const x = a[kind];
    const state = !x.custom ? 'none' : x.state;
    const status = !x.custom ? t('Alf-Adresse') : x.state === 'ok' ? t('Erreichbar') : x.state === 'wrong' ? t('Antwortet, aber nicht als Panel') : t('Nicht erreichbar');
    return h('li', { class: 'check' },
      h('div', { class: 'check-head' }, pill(state, status), h('strong', {}, label)),
      h('div', { class: 'check-body' },
        h('p', {}, x.url ? h('a', { href: x.url, target: '_blank', rel: 'noopener' }, x.url) : '–'),
        x.custom ? null : h('p', { class: 'muted small' }, t('Eigene Adresse, z. B. {example}: in Alf beim Dienst „{service}“ unter Networking → Custom domains hinzufügen, den CNAME-Eintrag setzen, den Alf zeigt{target}, und die Adresse unten eintragen.', { example, service, target: a.cnameTarget ? ` (→ ${a.cnameTarget})` : '' }))));
  };
  return card(t('Adressen für Ihre Kunden'),
    h('ol', { class: 'checks' },
      row('webmail', t('Webmail'), t('webmail.ihre-agentur.de'), 'webmail'),
      row('panel', t('Panel und Kunden-Zugang'), t('mail-admin.ihre-agentur.de'), 'panel')),
    form([
      field(t('Webmail-Adresse'), h('input', { name: 'webmailUrl', value: a.webmail.url, placeholder: t('https://webmail.ihre-agentur.de') }), t('Wo Kunden ihre Mails im Browser lesen. Leer lassen für die Alf-Adresse.')),
      field(t('Panel-Adresse'), h('input', { name: 'panelUrl', value: a.panel.url, placeholder: t('https://mail-admin.ihre-agentur.de') }), t('Für den Link zum Kunden-Zugang. Leer lassen für die Alf-Adresse.')),
    ], t('Speichern'), async (v) => { await api('POST', '/api/settings', v); render(); }));
}

async function viewServer() {
  if (!overview) await loadOverview().catch(() => {});
  const s = await api('GET', '/api/server');
  const ipKnown = !!s.ip;
  const item = (state, title, ...body) => h('li', { class: 'check' }, h('div', { class: 'check-head' }, pill(state), h('strong', {}, title)), h('div', { class: 'check-body' }, body));
  const certText = s.cert.state === 'ok' ? t('Gültig bis {date}, verlängert sich selbst.', { date: fmtDate(s.cert.validUntil) })
    : s.cert.state === 'error' ? t('Let\'s Encrypt meldet: {detail}', { detail: s.cert.detail })
      : s.certEnable && s.certEnable.state === 'waiting-dns' ? t('Wird angefordert, sobald der A-Eintrag stimmt.')
        : s.certEnable && s.certEnable.state === 'waiting-ip' ? t('Braucht zuerst die IP-Adresse.') : t('Wird gerade angefordert …');
  const mailto = `mailto:contact@runalf.com?subject=${encodeURIComponent(t('Reverse DNS für {ip}', { ip: s.ip }))}&body=${encodeURIComponent(t('Hallo,\n\nbitte den Reverse-DNS-Eintrag (PTR) der Adresse {ip} auf {host} setzen.\n\nDanke!', { ip: s.ip, host: s.hostname }))}`;
  const outbound = s.outbound;
  const outBody = h('div', {});
  const drawOut = (o) => outBody.replaceChildren(
    o ? h('p', {}, o.ok ? t('Verbindung zu Gmail auf Port 25 klappt.') : t('Keine Verbindung: {detail}', { detail: o.detail || t('Keine Verbindung zu Gmail auf Port 25.') })) : h('p', { class: 'muted' }, t('Noch nicht getestet.')),
    h('button', { type: 'button', onclick: async (e) => { busy(e.target, true); try { const r = await api('POST', '/api/server/outbound-test'); drawOut(r); if (r.detectedIp && !ipKnown) render(); } catch (err) { outBody.append(errorBox(err)); } finally { busy(e.target, false); } } }, t('Jetzt testen')));
  drawOut(outbound);

  const setupForm = card(s.configured ? (s.ipFromAlf ? t('Name ändern') : t('Name und IP ändern')) : t('Mailserver einrichten'), form([
    field(t('Name des Mailservers'), h('input', { name: 'hostname', value: s.hostname, placeholder: t('mail.ihre-agentur.de'), required: true }), t('Eine Subdomain Ihrer Agentur. Alle Kunden-Domains zeigen per MX auf diesen Namen.')),
    s.ipFromAlf
      ? field(t('IP-Adresse des Mailservers'), h('input', { value: s.ip || t('noch keine'), readonly: true, class: 'readonly' }), t('Kommt von selbst aus Alf (feste IP des Dienstes „stalwart“).'))
      : field(t('IP-Adresse des Mailservers'), h('input', { name: 'ip', value: s.ip, placeholder: '51.75.1.5' }), t('In Alf: Dienst „stalwart“ → Networking → Dedicated IP.')),
    field(t('E-Mail für Zertifikats-Hinweise (optional)'), h('input', { name: 'acmeEmail', type: 'email', value: s.acmeEmail || '', placeholder: t('technik@ihre-agentur.de') })),
  ], s.configured ? t('Speichern') : t('Einrichten'), async (v) => { await api('POST', '/api/server', v); render(); }));

  layout('server',
    h('h1', {}, t('Server')),
    card(null, h('ol', { class: 'checks' },
      item(s.configured ? 'ok' : 'missing', t('Mailserver eingerichtet'), s.configured ? h('p', { class: 'mono' }, s.hostname) : h('p', {}, s.ipFromAlf ? t('Unten den Namen eintragen.') : t('Unten Name und IP eintragen.'))),
      item(s.host.aOk ? 'ok' : 'missing', t('A-Eintrag für den Server'),
        ipKnown ? h('div', {}, h('p', {}, t('Beim Anbieter Ihrer Agentur-Domain eintragen:')),
          h('table', { class: 'records' }, h('tbody', {}, h('tr', {}, h('td', { class: 'mono' }, 'A'), h('td', {}, h('div', { class: 'cell-copy' }, h('span', { class: 'mono' }, s.hostname), copyBtn(s.hostname, '⧉'))), h('td', {}, h('div', { class: 'cell-copy' }, h('span', { class: 'mono' }, s.ip), copyBtn(s.ip, '⧉')))))),
          !s.host.aOk && s.host.a.length ? h('p', { class: 'hint' }, t('Zeigt im Moment auf {list}.', { list: s.host.a.join(', ') })) : null)
          : h('p', {}, s.ipFromAlf ? t('Der Dienst „stalwart“ hat in Alf noch keine feste IP. Unter Networking eine holen; das Panel übernimmt sie von selbst.') : t('Zuerst die IP-Adresse unten eintragen.'))),
      item(s.cert.state === 'ok' ? 'ok' : s.cert.state === 'error' ? 'error' : 'pending', t('Zertifikat (Let\'s Encrypt)'), h('p', {}, certText)),
      item(s.host.ptrOk ? 'ok' : 'missing', t('Reverse DNS (PTR)'), s.host.ptrOk ? h('p', {}, `${s.ip} → ${s.hostname}`)
        : h('div', {}, h('p', {}, t('Gmail, Outlook & Co. nehmen ohne ihn kaum Mails an. Alf setzt ihn auf Anfrage.')), ipKnown ? h('a', { class: 'button', href: mailto }, t('Anfrage an Alf schreiben')) : null,
          s.host.ptr.length ? h('p', { class: 'muted tiny' }, t('Im Moment: {list}', { list: s.host.ptr.join(', ') })) : null)),
      item(outbound ? (outbound.ok ? 'ok' : 'error') : 'none', t('Ausgehende Mails (Port 25)'), outBody))),
    addressesCard(s),
    setupForm);
}

async function viewSettings() {
  const o = await loadOverview();
  const s = o.settings;
  layout('einstellungen', h('div', { class: 'narrow' },
    h('h1', {}, t('Einstellungen')),
    card(null, form([
      field(t('Name der Agentur'), h('input', { name: 'agencyName', value: s.agencyName, placeholder: t('Muster Webdesign') }), t('Steht im Panel, im Kunden-Zugang und im Text an Kunden.')),
      field(t('Speicherplatz pro neuem Postfach (GB)'), h('input', { name: 'defaultQuotaGb', type: 'number', min: '0', value: String(s.defaultQuotaGb) }), t('0 = unbegrenzt')),
      field(t('Postfächer, die ein Kunde selbst anlegen darf'), h('input', { name: 'defaultMaxMailboxes', type: 'number', min: '1', value: String(s.defaultMaxMailboxes) }), t('Gilt für neue Kunden; pro Kunde änderbar.')),
    ], t('Speichern'), async (v) => { await api('POST', '/api/settings', v); await loadOverview(); render(); })),
    h('p', { class: 'muted small' }, t('Die Adressen von Webmail und Panel stehen unter Server.'))));
}

// ------------------------------------------------------------ customer access (/kunden)

function portalHeader(p, { signedIn = true } = {}) {
  return h('header', { class: 'top' },
    h('span', { class: 'brand' }, h('span', { class: 'logo' }, '✉'), p && p.agencyName ? `${p.agencyName} · ${t('E-Mail')}` : t('E-Mail')),
    h('span', { class: 'grow' }),
    langSwitch(),
    p && signedIn ? h('button', { class: 'link', type: 'button', onclick: async () => { await api('POST', '/api/kunde/logout'); render(); } }, t('Abmelden')) : null);
}
async function viewKundeLogin() {
  document.title = t('E-Mail-Postfächer verwalten');
  const brand = await api('GET', '/api/kunde/brand').catch(() => null);
  $app.replaceChildren(portalHeader(brand, { signedIn: false }), h('main', { class: 'narrow center' }, h('div', { class: 'card login' },
    h('h1', {}, t('Postfächer verwalten')),
    h('p', { class: 'muted' }, t('Mit Ihrer E-Mail-Adresse und dem Passwort dieses Postfachs anmelden.')),
    form([
      field(t('E-Mail-Adresse'), h('input', { name: 'email', type: 'email', autocomplete: 'username', required: true, placeholder: t('info@ihre-firma.de') })),
      field(t('Passwort'), h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
    ], t('Anmelden'), async (v) => { await api('POST', '/api/kunde/login', { email: v.email, password: v.password }); render(); }))));
}
async function viewPortal() {
  let p;
  try { p = await api('GET', '/api/kunde'); } catch (e) {
    if (e.status === 401) return viewKundeLogin();
    $app.replaceChildren(portalHeader(null), h('main', { class: 'narrow center' }, card(t('E-Mail'), errorBox(e)))); return;
  }
  document.title = `${t('E-Mail')} · ${p.customerName || p.domain}`;
  const info = { host: p.host, webmailUrl: p.webmailUrl, agencyName: p.agencyName };
  const canAdd = p.mailboxes.length < p.maxMailboxes;
  $app.replaceChildren(
    portalHeader(p),
    h('main', {},
      h('div', { class: 'title-row' }, h('div', {}, h('h1', {}, p.customerName || p.domain), h('div', { class: 'muted' }, t('E-Mail-Postfächer bei {domain} · angemeldet als {me}', { domain: p.domain, me: p.me }))),
        canAdd ? h('button', { type: 'button', class: 'primary big', onclick: () => addMailboxModal(p.domain, { portal: true }).then((ok) => ok && render()) }, t('+ Postfach')) : null),
      card(null,
        h('table', { class: 'list' }, h('tbody', {}, p.mailboxes.map((m) => h('tr', {},
          h('td', {}, h('div', { class: 'strong mono' }, m.email), m.displayName ? h('div', { class: 'muted' }, m.displayName) : null),
          h('td', { class: 'muted' }, m.quotaBytes ? t('{used} von {quota}', { used: fmtBytes(m.usedBytes), quota: fmtBytes(m.quotaBytes) }) : fmtBytes(m.usedBytes)),
          h('td', { class: 'right' }, h('button', { type: 'button', onclick: async () => {
            if (!confirm(t('Neues Passwort für {email}? Das alte gilt dann nicht mehr, auch nicht in Mail-Programmen.', { email: m.email }))) return;
            const r = await api('POST', `/api/kunde/mailboxes/${m.id}/password`, {});
            await credentialsModal({ title: t('Neues Passwort'), email: r.email, password: r.password, info });
          } }, t('Passwort neu'))))))),
        h('p', { class: 'muted small' }, t('{n} von {max} Postfächern.', { n: p.mailboxes.length, max: p.maxMailboxes }), canAdd ? '' : ' ' + t('Für mehr bitte bei Ihrer Agentur melden.'))),
      card(t('So lesen Sie Ihre Mails'), clientList(p, { customer: true }))));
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
    if (e.status === 401) return;
    layout('', card(t('Das hat nicht geklappt'), errorBox(e), h('p', {}, h('a', { href: '#/' }, t('Zurück')))));
  }
}
window.addEventListener('hashchange', render);
render();
