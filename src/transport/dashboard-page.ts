/**
 * The read-only operator dashboard page (issue #79): a single self-contained
 * HTML asset — no build step, no CDN, no external fonts (the loopback machine
 * may be offline). The page asks for the operator token once, stores it in
 * localStorage, and speaks auth-v2 to the relay: one challenge per poll, then
 * a proof-signed GET. __PROJECT__ is substituted by the relay at serve time.
 *
 * Simplification, documented in the PR: the page does not verify response
 * proofs. The dashboard is a loopback read-only view that never writes, so a
 * forged response can only paint wrong pixels — never change state.
 *
 * UI policy (v2, per arch review): operator-facing language is Russian.
 * Delivery states map 1:1 to the protocol values — stored → «в очереди»,
 * submitted → «доставляется», delivered → «доставлено», acked → «прочитано».
 */
export const DASHBOARD_LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Synloq dashboard — sign in</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; background: #0f1115; color: #e6e8ee; }
  input { background: #1b2130; color: #e6e8ee; border: 1px solid #262c3a; padding: 4px 8px; width: 26rem; }
  button { background: #2a3448; color: #e6e8ee; border: 0; padding: 4px 10px; border-radius: 4px; cursor: pointer; }
  .muted { color: #6b7488; font-size: 0.8rem; }
</style>
</head>
<body>
<h1>Synloq dashboard</h1>
<p>This page requires the <strong>operator</strong> token.</p>
<form id="f">
  <input id="t" type="password" placeholder="operator token" autocomplete="off">
  <button type="submit">Open dashboard</button>
</form>
<p class="muted">The token lives in &lt;synloq home&gt;/credentials/&lt;project key&gt;/operator.token. It is stored in this browser's localStorage and sent only to the loopback relay.</p>
<script>
const t = document.getElementById('t');
const saved = localStorage.getItem('synloq-operator-token');
if (saved) location.replace('/dashboard?token=' + encodeURIComponent(saved));
document.getElementById('f').onsubmit = (event) => {
  event.preventDefault();
  localStorage.setItem('synloq-operator-token', t.value);
  location.assign('/dashboard?token=' + encodeURIComponent(t.value));
};
</script>
</body>
</html>
`;

export const DASHBOARD_PAGE = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Synloq — __PROJECT__</title>
<style>
  :root {
    --bg: #0f1115; --panel: #161a23; --line: #262c3a;
    --text: #e6e8ee; --muted: #8b93a7; --ok: #4ade80; --warn: #fbbf24; --bad: #f87171;
  }
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; margin: 0; background: var(--bg); color: var(--text); }
  header { padding: 12px 20px; border-bottom: 1px solid var(--line); display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  header h1 { font-size: 1.05rem; margin: 0; }
  header .muted { color: var(--muted); font-size: 0.78rem; }
  .fresh { margin-left: auto; font-size: 0.78rem; color: var(--ok); }
  .fresh.stale { color: var(--bad); }
  main { padding: 14px 20px; max-width: 1100px; }
  section { margin-bottom: 20px; }
  h2 { font-size: 0.9rem; color: var(--muted); margin: 0 0 8px; font-weight: 600; }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
  .row { display: flex; gap: 10px; align-items: center; padding: 9px 12px; border-bottom: 1px solid var(--line); font-size: 0.85rem; }
  .row:last-child { border-bottom: 0; }
  .row.clickable { cursor: pointer; }
  .row.clickable:hover { background: #1b2130; }
  .tag { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 0.72rem; white-space: nowrap; }
  .tag.ok { background: #16301f; color: var(--ok); }
  .tag.warn { background: #33270f; color: var(--warn); }
  .tag.bad { background: #331616; color: var(--bad); }
  .tag.idle { background: #1b2130; color: var(--muted); }
  .muted { color: var(--muted); }
  .grow { flex: 1; }
  .empty { padding: 14px; color: var(--ok); font-size: 0.85rem; }
  details { border-top: 1px solid var(--line); }
  details:first-of-type { border-top: 0; }
  summary { padding: 9px 12px; cursor: pointer; font-size: 0.85rem; list-style: none; }
  summary:hover { background: #1b2130; }
  summary::-webkit-details-marker { display: none; }
  summary::before { content: "▸ "; color: var(--muted); }
  details[open] summary::before { content: "▾ "; }
  .thread-body { padding: 4px 12px 12px 24px; font-size: 0.82rem; }
  .thread-body .row { padding: 5px 8px; }
  .filters { display: flex; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
  .filters select, .filters input {
    background: var(--panel); color: var(--text); border: 1px solid var(--line);
    border-radius: 6px; padding: 4px 8px; font-size: 0.8rem;
  }
  .diag { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
  .diag .card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; font-size: 0.8rem; }
  .diag .card b { display: block; margin-bottom: 4px; font-size: 0.82rem; }
  button.copy { background: #2a3448; color: var(--text); border: 0; border-radius: 4px; padding: 2px 8px; font-size: 0.75rem; cursor: pointer; }
  #login input { background: #1b2130; color: var(--text); border: 1px solid var(--line); padding: 4px 8px; width: 26rem; }
  #login button { background: #2a3448; color: var(--text); border: 0; padding: 4px 10px; border-radius: 4px; cursor: pointer; }
</style>
</head>
<body>
<header>
  <h1>Synloq · __PROJECT__</h1>
  <span class="muted">только чтение</span>
  <span class="fresh" id="fresh"></span>
</header>
<main>
  <div id="login" hidden>
    <div class="panel" style="padding: 12px">
      <p>Токен оператора: <input id="token" type="password" autocomplete="off"> <button id="save">Сохранить</button></p>
      <p class="muted">Хранится только в localStorage этого браузера; на relay уходит как auth-v2 доказательство, не значением заголовка.</p>
    </div>
  </div>
  <section>
    <h2>Требуют внимания</h2>
    <div class="panel" id="attention"></div>
  </section>
  <section>
    <h2>Команда</h2>
    <div class="panel" id="team"></div>
  </section>
  <section>
    <h2>Треды</h2>
    <div class="panel" id="threads"></div>
  </section>
  <section>
    <h2>Лента доставок</h2>
    <div class="filters">
      <select id="f-role"><option value="">Все роли</option></select>
      <select id="f-state">
        <option value="">Все состояния</option>
        <option value="stored">в очереди</option>
        <option value="delivered">доставлено</option>
        <option value="acked">прочитано</option>
      </select>
      <input id="f-thread" placeholder="поиск по треду…">
    </div>
    <div class="panel" id="feed"></div>
  </section>
  <section>
    <h2>Журнал безопасности</h2>
    <div class="filters">
      <select id="f-action">
        <option value="">security-события</option>
        <option value="__all">все действия</option>
      </select>
      <select id="f-decision">
        <option value="">все решения</option>
        <option value="accept">принято</option>
        <option value="deny">отказ</option>
      </select>
    </div>
    <div class="panel" id="audit"></div>
  </section>
  <section>
    <h2>Диагностика</h2>
    <div class="diag" id="diag"></div>
  </section>
  <p class="muted">Только чтение: на этой странице нет ни одной операции записи. Полные тела сообщений здесь не показываются; заголовки тредов образуются из первых 60 символов первого сообщения.</p>
</main>
<script>
const PROJECT = "__PROJECT__";
const $ = (id) => document.getElementById(id);
const tokenInput = $('token');
tokenInput.value = localStorage.getItem('synloq-operator-token') || '';
$('save').onclick = () => { localStorage.setItem('synloq-operator-token', tokenInput.value); load(); };

// --- auth-v2 primitives (mirror src/transport/auth-proof.ts) ---
const te = new TextEncoder();
const utf8 = (s) => te.encode(s);
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));
const sha256hex = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));
async function hmacHex(keyBytes, data) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, data));
}
function frame(fields) {
  const parts = [];
  for (const f of fields) {
    const b = utf8(f);
    const size = new Uint8Array(2);
    new DataView(size.buffer).setUint16(0, b.length);
    parts.push(size, b);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hkdfBytes(ikmHex, saltStr, infoBytes) {
  const base = await crypto.subtle.importKey('raw', unhex(ikmHex), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8(saltStr), info: infoBytes }, base, 256));
}
const keyIdOf = (verifier, project, agentId) => hmacHex(unhex(verifier), frame(['synloq-authv2/kid', project, agentId]));
async function keyFor(verifier, context, purpose) {
  return hkdfBytes(verifier, 'synloq-authv2', frame(['2', context.project, context.agentId, await keyIdOf(verifier, context.project, context.agentId), purpose]));
}
const macHex = async (verifier, context, purpose, fields) => hmacHex(await keyFor(verifier, context, purpose), frame(fields));
const transcriptOf = (c) => [String(c.authVersion), c.project, c.agentId, c.kid, c.instanceId, c.bootId, c.clientNonce, c.serverNonce, String(c.expiresAt)];
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

async function authedGet(path, token) {
  const verifier = await sha256hex(utf8(token));
  const context = { project: PROJECT, agentId: 'operator' };
  const kid = await keyIdOf(verifier, PROJECT, 'operator');
  const clientNonce = randomHex(16);
  const challengeResponse = await fetch('/v1/auth/challenge', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ authVersion: 2, project: PROJECT, kid, clientNonce }),
  });
  if (!challengeResponse.ok) throw new Error('challenge rejected: HTTP ' + challengeResponse.status);
  const challenge = await challengeResponse.json();
  const transcript = transcriptOf(challenge);
  const expected = await macHex(verifier, context, 'synloq-authv2/challenge', transcript);
  if (challenge.proof !== expected) throw new Error('invalid relay proof');
  if (challenge.expiresAt <= Date.now()) throw new Error('challenge expired');
  const bodyHash = await sha256hex(new Uint8Array(0));
  const requestHash = await sha256hex(frame([...transcript, 'GET', path, bodyHash]));
  const proof = await macHex(verifier, context, 'synloq-authv2/request', [...transcript, requestHash]);
  const response = await fetch(path, {
    headers: { 'x-synloq-auth-version': '2', 'x-synloq-challenge': challenge.serverNonce, 'x-synloq-proof': proof },
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

// --- presentation ---
function esc(s) { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; }
function ago(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'сейчас';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + ' с назад';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' мин назад';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' ч назад';
  return Math.floor(h / 24) + ' дн назад';
}
// Protocol mapping (fixed, 1:1): stored → в очереди, submitted → доставляется,
// delivered → доставлено, acked → прочитано.
const STATE_RU = { stored: 'в очереди', submitted: 'доставляется', delivered: 'доставлено', acked: 'прочитано' };
const stateTag = (s) => s === 'acked' ? 'ok' : s === 'delivered' ? 'ok' : s === 'stored' ? 'warn' : 'idle';
const SECURITY_ACTIONS = new Set(['authenticate', 'claim', 'registerSession', 'pause', 'resume', 'replaceSession', 'issue', 'rotate', 'revoke']);
let lastGood = 0;

function renderAttention(data) {
  const items = [];
  const sessions = new Set((data.sessions || []).map((s) => s.agent_id));
  for (const r of data.roles || []) {
    if (!sessions.has(r.agentId) && r.pending > 0) {
      items.push('<div class="row"><span class="tag warn">ждёт</span><span class="grow"><b>' + esc(r.agentId) + '</b> — сессия не зарегистрирована, в очереди: ' + r.pending + '</span></div>');
    }
    if (r.unanswered && r.unanswered.count > 0) {
      items.push('<div class="row"><span class="tag warn">ждёт</span><span class="grow"><b>' + esc(r.agentId) + '</b> — без ответа на ' + r.unanswered.count + ' (старейшее ' + ago(r.unanswered.oldestAt) + ')</span></div>');
    }
  }
  for (const e of (data.audit || []).filter((e) => e.decision === 'deny' && SECURITY_ACTIONS.has(e.action))) {
    items.push('<div class="row"><span class="tag bad">отказ</span><span class="grow">' + esc(e.action) + ' (' + esc(e.agentId) + '): ' + esc(e.reasonCode) + '</span><span class="muted">' + ago(e.at) + '</span></div>');
  }
  $('attention').innerHTML = items.length ? items.join('') : '<div class="empty">Всё в порядке — ничего не требует внимания.</div>';
}

function renderTeam(data) {
  const sessions = new Map((data.sessions || []).map((s) => [s.agent_id, s]));
  $('team').innerHTML = (data.roles || []).map((r) => {
    const s = sessions.get(r.agentId);
    const p = (data.participants || []).find((x) => x.agentId === r.agentId);
    const viaNudger = p && typeof p.reach === 'string' && p.reach.includes('nudge');
    const tag = s
      ? '<span class="tag ok">активен</span>'
      : viaNudger
        ? '<span class="tag idle">через nudger</span>'
        : '<span class="tag bad">не в сети</span>';
    const note = s
      ? esc(s.state) + ' · был ' + ago(s.last_heartbeat_at)
      : viaNudger
        ? 'без прямой сессии — подхват через очередь'
        : 'сессия не зарегистрирована';
    return '<div class="row clickable"><b style="min-width:90px">' + esc(r.agentId) + '</b>' + tag + '<span class="grow muted">' + note + '</span><span class="muted">очередь ' + r.pending + '</span></div>';
  }).join('');
}

function renderThreads(data) {
  const byThread = new Map();
  for (const d of (data.deliveries || []).slice().reverse()) {
    if (!byThread.has(d.threadId)) byThread.set(d.threadId, []);
    byThread.get(d.threadId).push(d);
  }
  const titles = data.threadTitles || {};
  const blocks = [];
  for (const [threadId, msgs] of [...byThread].reverse()) {
    const title = titles[threadId] || threadId.slice(0, 8);
    const who = [...new Set(msgs.flatMap((m) => [m.from, m.to]))].join(' ↔ ');
    const last = msgs[msgs.length - 1];
    const waiting = last.expectsReply && last.deliveryState !== 'acked'
      ? '<span class="tag warn">ждёт ' + esc(last.to) + '</span>'
      : '<span class="tag ok">закрыт</span>';
    const rows = msgs.map((m) =>
      '<div class="row"><span class="muted">' + ago(m.createdAt) + '</span><span>' + esc(m.from) + ' → ' + esc(m.to) + '</span><span class="tag ' + stateTag(m.deliveryState) + '">' + esc(STATE_RU[m.deliveryState] || m.deliveryState) + '</span></div>'
    ).join('');
    blocks.push('<details><summary><b>' + esc(title) + '</b> · ' + esc(who) + ' · ' + waiting + ' <span class="muted">· последнее ' + ago(last.createdAt) + '</span></summary><div class="thread-body">' + rows + '</div></details>');
  }
  $('threads').innerHTML = blocks.join('') || '<div class="empty">Тредов пока нет.</div>';
}

function renderFeed(data) {
  const role = $('f-role').value;
  const state = $('f-state').value;
  const query = $('f-thread').value.trim().toLowerCase();
  const titles = data.threadTitles || {};
  const rows = (data.deliveries || []).filter((d) => {
    if (role && d.from !== role && d.to !== role) return false;
    if (state && d.deliveryState !== state) return false;
    const title = (titles[d.threadId] || d.threadId).toLowerCase();
    if (query && !title.includes(query) && !d.threadId.toLowerCase().includes(query)) return false;
    return true;
  }).map((d) =>
    '<div class="row"><span class="muted">' + ago(d.createdAt) + '</span><span>' + esc(d.from) + ' → ' + esc(d.to) + '</span><span class="tag ' + stateTag(d.deliveryState) + '">' + esc(STATE_RU[d.deliveryState] || d.deliveryState) + '</span><span class="grow muted">' + esc(titles[d.threadId] || d.threadId.slice(0, 8)) + '</span></div>'
  );
  $('feed').innerHTML = rows.join('') || '<div class="empty">Пусто.</div>';
}

function renderAudit(data) {
  const action = $('f-action').value;
  const decision = $('f-decision').value;
  const rows = (data.audit || []).slice().reverse().filter((e) => {
    if (action === '' && !SECURITY_ACTIONS.has(e.action)) return false;
    if (action === '__all') { /* все действия */ } else if (action && e.action !== action) return false;
    if (decision && e.decision !== decision) return false;
    return true;
  }).map((e) =>
    '<div class="row"><span class="muted">' + ago(e.at) + '</span><span>' + esc(e.agentId) + '</span><span>' + esc(e.action) + '</span><span class="tag ' + (e.decision === 'accept' ? 'ok' : 'bad') + '">' + esc(e.decision === 'accept' ? 'принято' : 'отказ') + '</span><span class="grow muted">' + esc(e.reasonCode) + (e.count ? ' ×' + e.count : '') + '</span></div>'
  );
  $('audit').innerHTML = rows.join('') || '<div class="empty">Нет записей по фильтру.</div>';
}

function renderDiag(data) {
  const d = data.diagnostics;
  if (!d) { $('diag').innerHTML = ''; return; }
  const cards = [];
  const st = d.storage || {};
  cards.push('<div class="card"><b>Хранилище ' + (st.ok ? '<span class="tag ok">ок</span>' : '<span class="tag bad">ошибка</span>') + '</b><span class="muted">' + esc(st.path || '') + '</span></div>');
  const home = d.home || {};
  cards.push('<div class="card"><b>Дом ' + (home.writable ? '<span class="tag ok">запись ок</span>' : '<span class="tag bad">нет записи</span>') + '</b><span class="muted">' + esc(home.path || '') + '</span></div>');
  const v = d.versions || {};
  cards.push('<div class="card"><b>Версии <button class="copy" id="copyv">копировать</button></b><span class="muted">synloq ' + esc(v.synloq || '?') + ' · node ' + esc(v.node || '?') + (v.nodeSupported === false ? ' <span class="tag bad">нужен 24+</span>' : '') + ' · протокол v' + esc(v.protocol || '?') + ' · схема v' + esc(v.schema ?? '?') + '</span></div>');
  $('diag').innerHTML = cards.join('');
  const copyBtn = $('copyv');
  if (copyBtn) copyBtn.onclick = () => navigator.clipboard.writeText(JSON.stringify(v, null, 2));
}

async function load() {
  const token = localStorage.getItem('synloq-operator-token') || '';
  $('login').hidden = !!token;
  if (!token) return;
  try {
    const data = await authedGet('/v1/operator/dashboard', token);
    lastGood = Date.now();
    $('fresh').className = 'fresh';
    $('fresh').textContent = '● данные только что';
    const roleSelect = $('f-role');
    if (roleSelect.options.length <= 1) {
      for (const p of data.participants || []) {
        const o = document.createElement('option');
        o.value = p.agentId; o.textContent = p.agentId;
        roleSelect.appendChild(o);
      }
    }
    renderAttention(data);
    renderTeam(data);
    renderThreads(data);
    renderFeed(data);
    renderAudit(data);
    renderDiag(data);
  } catch (error) {
    $('login').hidden = !!localStorage.getItem('synloq-operator-token');
    const fresh = $('fresh');
    fresh.className = 'fresh stale';
    fresh.textContent = '● обновление не удалось' + (lastGood ? ' · данные на ' + new Date(lastGood).toLocaleTimeString() : '');
  }
}
for (const id of ['f-role', 'f-state', 'f-thread', 'f-action', 'f-decision']) {
  $(id).addEventListener('input', () => { if (lastGood) load(); });
}
load();
setInterval(load, 5000);
setInterval(() => {
  if (!lastGood) return;
  const el = $('fresh');
  if (el.className === 'fresh') el.textContent = '● данные ' + ago(new Date(lastGood).toISOString());
}, 1000);
</script>
</body>
</html>
`;
