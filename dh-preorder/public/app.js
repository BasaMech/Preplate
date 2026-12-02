/* app.js — DH pre-order front-end (vanilla JS, no build step, no CDN). */
'use strict';

/* ------------------------------------------------------------------ helpers */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = (n) => Number(n || 0).toLocaleString();
const kg = (n) => `${Number(n || 0).toFixed(1)} kg`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.data = data; e.status = res.status; throw e; }
  return data;
}
const GET = (p) => api(p);
const POST = (p, body) => api(p, { method: 'POST', body });

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320); }, 4200);
}
function openModal(html, wide = false) {
  $('#modalRoot').innerHTML = `<div class="modal-back" data-act="backdrop"><div class="modal ${wide ? 'wide' : ''}">${html}</div></div>`;
}
function closeModal() { $('#modalRoot').innerHTML = ''; }
const modalHead = (title, sub = '') =>
  `<div class="modal-head"><div><h2>${esc(title)}</h2>${sub ? `<p class="muted"><small>${sub}</small></p>` : ''}</div>
   <button class="x" data-act="close-modal" aria-label="Close">✕</button></div>`;

const money = (n) => `${S.boot ? S.boot.school.currency : ''} ${nf(Math.round(n))}`;
const dayShort = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const mealEmoji = (m) => ({ BREAKFAST: '🌅', LUNCH: '☀️', DINNER: '🌙' }[m] || '🍽️');

function countdown(iso) {
  const ms = new Date(iso) - new Date();
  if (ms <= 0) return 'closed';
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h left`;
  return h ? `${h}h ${m}m left` : `${m}m left`;
}
function statusPill(st) {
  const map = { BOOKED: ['blue', 'Booked'], COLLECTED: ['green', 'Collected'], CANCELLED: ['grey', 'Cancelled'] };
  const [k, label] = map[st] || ['grey', st];
  return `<span class="pill ${k}">${label}</span>`;
}

/* -------------------------------------------------------------------- state */
const S = {
  boot: null, view: 'student', student: null,
  date: null, meal: null, menu: null, sel: [],
  tokens: [], chefDate: null, plan: null, inbox: null,
  analytics: null, model: null, forecast: null,
  counterOrder: null, counterList: [], counterInput: '', busy: false
};

/* --------------------------------------------------------------------- boot */
async function boot() {
  try {
    S.boot = await GET('/api/bootstrap');
  } catch (e) {
    $('#main').innerHTML = `<div class="card"><h2>Cannot reach the server</h2><p class="muted">${esc(e.message)}</p></div>`;
    return;
  }
  $('#schoolName').textContent = S.boot.school.name;
  $('#hallName').textContent = S.boot.school.hall;
  document.title = `${S.boot.school.name} · DH pre-order`;
  const saved = localStorage.getItem('dh_student');
  S.student = S.boot.students.find((s) => s.id === saved) || null;
  S.date = S.boot.today;
  S.chefDate = S.boot.today;
  const firstOpen = S.boot.meals.find((m) => {
    const cut = new Date(`${S.boot.today}T${m.start}:00`).getTime() - m.cutoffMinutes * 60000;
    return Date.now() < cut;
  });
  S.meal = (firstOpen || S.boot.meals[1]).code;
  const savedView = localStorage.getItem('dh_view');
  if (savedView && ['student', 'tokens', 'chef', 'counter', 'ai'].includes(savedView)) S.view = savedView;
  renderWho();
  await setView(S.view);
  setInterval(refreshCountdowns, 30000);
}

function renderWho() {
  const w = $('#who');
  if (!S.student) {
    w.innerHTML = `<button class="btn sm primary" data-act="signin">Sign in</button>`;
  } else {
    const initials = S.student.name.split(' ').map((x) => x[0]).join('').slice(0, 2);
    w.innerHTML = `<div class="who-chip"><span class="avatar">${esc(initials)}</span>
      <span><b style="font-size:.82rem">${esc(S.student.name.split(' ')[0])}</b>
      <small class="muted" style="display:block;line-height:1">${esc(S.student.id)}</small></span></div>
      <button class="btn sm ghost" data-act="signout" title="Switch student">Switch</button>`;
  }
}

async function setView(v) {
  S.view = v;
  localStorage.setItem('dh_view', v);
  $$('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.view === v));
  $('#main').innerHTML = `<div class="loading">Loading…</div>`;
  try {
    if (v === 'student') await viewStudent();
    else if (v === 'tokens') await viewTokens();
    else if (v === 'chef') await viewChef();
    else if (v === 'counter') await viewCounter();
    else if (v === 'ai') await viewAI();
  } catch (e) {
    $('#main').innerHTML = `<div class="card"><h2>Something went wrong</h2><p class="muted">${esc(e.message)}</p>
      <button class="btn mt" data-act="retry">Try again</button></div>`;
  }
  refreshBadges();
}

async function refreshBadges() {
  if (!S.student) { $('#tokenBadge').hidden = true; return; }
  try {
    const { orders } = await GET(`/api/orders?studentId=${encodeURIComponent(S.student.id)}&limit=100`);
    const active = orders.filter((o) => o.status === 'BOOKED' && o.date >= S.boot.today).length;
    const b = $('#tokenBadge');
    b.hidden = active === 0; b.textContent = active;
  } catch (_) { /* ignore */ }
}

function refreshCountdowns() {
  $$('[data-countdown]').forEach((el) => { el.textContent = countdown(el.dataset.countdown); });
}

/* ============================================================ STUDENT VIEW */
async function viewStudent() {
  if (!S.student) return renderSignIn();
  S.menu = await GET(`/api/menu?date=${S.date}&meal=${S.meal}&studentId=${encodeURIComponent(S.student.id)}`);
  const allowed = new Set(S.menu.groups.flatMap((g) => g.items.map((i) => i.id)));
  S.sel = S.sel.filter((id) => allowed.has(id));
  renderStudent();
}

function renderSignIn() {
  $('#main').innerHTML = `
  <div class="section-head"><div>
    <h1>Order before you walk to the DH 🍽️</h1>
    <p>Pick your meal, get a token, scan it at the counter. The kitchen cooks exactly what is needed — less food in the bin.</p>
  </div></div>
  <div class="grid g2">
    <div class="card">
      <h2>Sign in with your student ID</h2>
      <p class="muted"><small>Demo school roll — pick your name. In a real deployment this is your school login / SSO.</small></p>
      <input id="studentSearch" placeholder="Search name, ID or form…" autocomplete="off">
      <div class="student-pick mt" id="studentList">${studentButtons(S.boot.students.slice(0, 48))}</div>
      <p class="muted"><small>Showing 48 of ${nf(S.boot.students.length)} students on the roll — type to find anyone.</small></p>
    </div>
    <div class="card">
      <h2>How it works</h2>
      <ol class="muted" style="padding-left:18px;line-height:1.9">
        <li><b>Pre-order</b> up to ${S.boot.preorderDaysAhead} days ahead, before the cut-off.</li>
        <li><b>Get a token</b> — a 6-character code plus a QR that works offline.</li>
        <li><b>Scan at the DH counter</b> and collect your plate. One token = one plate.</li>
        <li>The <b>kitchen gets an AI prep sheet</b>: your orders + predicted walk-ins.</li>
        <li>Leftovers are weighed afterwards, so the model keeps learning.</li>
      </ol>
      <div class="note mt">🌱 Every pre-order removes guesswork. Our sample term shows waste per student falling by more than a quarter as pre-ordering became the norm.</div>
    </div>
  </div>`;
  $('#studentSearch').addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase();
    $('#studentList').innerHTML = studentButtons(S.boot.students.filter((s) =>
      (s.name + s.id + s.form + s.house).toLowerCase().includes(q)));
  });
}
const studentButtons = (list) => list.map((s) =>
  `<button class="student-btn" data-act="pick-student" data-id="${esc(s.id)}">
     <b>${esc(s.name)}</b><small>${esc(s.id)} · Form ${esc(s.form)} · ${esc(s.house)}</small></button>`).join('')
  || `<p class="muted">No student matches that search.</p>`;

function renderStudent() {
  const m = S.menu;
  const missing = m.groups.filter((g) => g.required && !S.sel.some((id) => g.items.some((i) => i.id === id)));
  const win = m.window;
  const closed = win.pastCutoff;
  const dateStrip = S.boot.dates.map((d) => `
    <button class="datepill ${d.date === S.date ? 'is-active' : ''}" data-act="pick-date" data-date="${d.date}">
      <b>${esc(d.label)}</b><small>${esc(dayShort(d.date).replace(/^\w+ /, ''))}</small>
    </button>`).join('');
  const mealTabs = S.boot.meals.map((mm) => {
    const cut = new Date(`${S.date}T${mm.start}:00`).getTime() - mm.cutoffMinutes * 60000;
    const isClosed = Date.now() >= cut;
    return `<button class="mealtab ${mm.code === S.meal ? 'is-active' : ''} ${isClosed ? 'is-closed' : ''}" data-act="pick-meal" data-meal="${mm.code}">
      <b>${mealEmoji(mm.code)} ${esc(mm.name)}</b>
      <small>${mm.start}–${mm.end}</small>
      <small>${isClosed ? '<span style="color:var(--red)">cut-off passed</span>' : `closes ${new Date(cut).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}</small>
    </button>`;
  }).join('');

  const groups = m.groups.map((g) => `
    <div class="group">
      <div class="group-head">
        <h3>${esc(g.label)}</h3>
        <span class="pill ${g.required ? 'teal' : 'grey'}">${g.required ? 'choose 1' : 'optional'}</span>
      </div>
      <div class="tiles">
        ${g.items.map((it) => {
          const on = S.sel.includes(it.id);
          const pop = m.popularity[it.id] || 0;
          return `<button class="tile ${on ? 'is-on' : ''}" data-act="toggle-item" data-id="${esc(it.id)}" data-group="${esc(g.key)}" data-required="${g.required}">
            <span class="emoji">${it.emoji}</span><b>${esc(it.name)}</b>
            <small>${it.portionG} g portion</small>
            ${pop > 0 ? `<span class="hot">🔥 ${pop} ordered</span>` : ''}
          </button>`;
        }).join('')}
      </div>
    </div>`).join('');

  const existing = m.existing ? `
    <div class="note green mb">
      ✅ You already have a token for ${esc(m.mealName || S.meal.toLowerCase())} on ${esc(dayShort(S.date))}:
      <b class="token-mini">${esc(m.existing.token)}</b>
      <button class="btn sm" data-act="show-token" data-token="${esc(m.existing.token)}" style="margin-left:8px">Show token</button>
    </div>` : '';

  $('#main').innerHTML = `
    <div class="section-head">
      <div><h1>Pre-order your meal</h1>
      <p>${esc(S.student.name)} · ${esc(S.student.form)} · ${esc(S.student.diet)} diet. Ordering for <b>${esc(dayShort(S.date))}</b>.</p></div>
      <span class="pill teal">${nf(m.preorderCount)} students ordered this service</span>
    </div>
    ${existing}
    <div class="datestrip">${dateStrip}</div>
    <div class="mealtabs">${mealTabs}</div>
    ${m.calendar.exam ? '<div class="note amber mb">📚 Exam week — the kitchen expects a busier dinner and a quieter lunch.</div>' : ''}
    ${m.calendar.holiday ? `<div class="note amber mb">🏖️ ${esc(m.calendar.holidayLabel)} — reduced service.</div>` : ''}
    ${m.calendar.event ? `<div class="note mb">🎉 ${esc(m.calendar.eventLabel)} — extra plates expected.</div>` : ''}
    ${closed ? `<div class="note amber mb">⏰ The cut-off for this service has passed (${win.cutoffMinutes} min before serving).
        ${S.boot.school.demoMode ? 'Demo mode lets you book anyway so you can try the flow — the kitchen sees it as a late order.' : 'Please choose another service.'}</div>` : ''}
    <div class="card">${groups}</div>
    <div class="cartbar">
      <div>
        <b>${S.sel.length} item${S.sel.length === 1 ? '' : 's'} selected</b>
        <div class="muted"><small>${missing.length ? 'Still choose: ' + missing.map((g) => esc(g.label)).join(', ')
          : `${esc(mealEmoji(S.meal))} ${esc(S.meal)} · ${esc(dayShort(S.date))} · served ${win.start}–${win.end}`}</small></div>
      </div>
      <div class="row">
        ${S.sel.length ? `<button class="btn ghost sm" data-act="clear-sel">Clear</button>` : ''}
        <button class="btn primary lg" data-act="confirm-order" ${missing.length || S.busy ? 'disabled' : ''}>
          ${S.busy ? 'Booking…' : 'Confirm pre-order →'}
        </button>
      </div>
    </div>`;
}

async function confirmOrder() {
  if (S.busy) return;
  S.busy = true; renderStudent();
  try {
    const r = await POST('/api/orders', { studentId: S.student.id, date: S.date, meal: S.meal, items: S.sel });
    toast(r.message, 'ok');
    S.sel = [];
    showTokenModal(r.order);
    await viewStudent();
    refreshBadges();
  } catch (e) {
    if (e.data && e.data.order) { showTokenModal(e.data.order); toast(e.message); }
    else toast(e.message, 'err');
  } finally { S.busy = false; renderStudent(); }
}

function showTokenModal(o) {
  openModal(`
    ${modalHead('Your collection token', 'Show this at the DH counter — the QR works even without internet.')}
    <div class="token-card">
      <div class="token-qr">${o.qrSvg || ''}</div>
      <div>
        <div class="token-code">${esc(o.token)}</div>
        <p><b>${mealEmoji(o.meal)} ${esc(o.mealName)}</b> · ${esc(dayShort(o.date))}<br>
        <span class="muted">Served ${esc(o.window.start)}–${esc(o.window.end)}</span></p>
        <p>${o.items.map((i) => `<span class="pill grey">${i.emoji} ${esc(i.name)}</span>`).join(' ')}</p>
        <p class="muted"><small>${esc(o.studentName)} · ${esc(o.studentId)} · ${statusPill(o.status)}</small></p>
      </div>
    </div>
    <div class="note mt">🎟️ One token = one plate. Screenshot it or keep this page open. Cancel before the cut-off if your plans change — that instantly tells the kitchen to cook one less plate.</div>
    <div class="row mt">
      <button class="btn primary" data-act="close-modal">Done</button>
      <button class="btn" data-act="goto-tokens">See all my tokens</button>
      ${o.status === 'BOOKED' ? `<button class="btn danger" data-act="cancel-order" data-token="${esc(o.token)}">Cancel this pre-order</button>` : ''}
    </div>`);
}

/* ============================================================= TOKENS VIEW */
async function viewTokens() {
  if (!S.student) return setView('student');
  const { orders } = await GET(`/api/orders?studentId=${encodeURIComponent(S.student.id)}&limit=60&qr=0`);
  S.tokens = orders;
  const upcoming = orders.filter((o) => o.date >= S.boot.today && o.status === 'BOOKED');
  const past = orders.filter((o) => !upcoming.includes(o));
  const row = (o) => `
    <div class="token-row">
      <div class="t-main">
        <span style="font-size:1.5rem">${mealEmoji(o.meal)}</span>
        <div>
          <div class="token-mini">${esc(o.token)} ${statusPill(o.status)}</div>
          <small class="muted">${esc(dayShort(o.date))} · ${esc(o.mealName)} ${esc(o.window.start)}–${esc(o.window.end)}</small>
          <div><small>${o.items.map((i) => `${i.emoji} ${esc(i.name)}`).join(' · ')}</small></div>
        </div>
      </div>
      <div class="row">
        <button class="btn sm" data-act="show-token" data-token="${esc(o.token)}">Show QR</button>
        ${o.status === 'BOOKED' ? `<button class="btn sm danger" data-act="cancel-order" data-token="${esc(o.token)}">Cancel</button>` : ''}
      </div>
    </div>`;
  $('#main').innerHTML = `
    <div class="section-head"><div><h1>My tokens 🎟️</h1>
      <p>${esc(S.student.name)} · ${esc(S.student.id)}. ${upcoming.length} active token${upcoming.length === 1 ? '' : 's'}.</p></div>
      <button class="btn primary" data-act="goto-student">+ New pre-order</button></div>
    ${upcoming.length ? `<div class="card mb"><h3 class="mb">Ready to collect</h3><div class="token-list">${upcoming.map(row).join('')}</div></div>` : ''}
    <div class="card"><h3 class="mb">History</h3>
      ${past.length ? `<div class="token-list">${past.slice(0, 25).map(row).join('')}</div>` : '<p class="muted">No past orders yet.</p>'}
    </div>`;
}

/* =============================================================== CHEF VIEW */
async function viewChef() {
  const [plan, inbox] = await Promise.all([
    GET(`/api/chef/plan?date=${S.chefDate}`), GET('/api/chef/inbox')
  ]);
  S.plan = plan; S.inbox = inbox;
  renderChef();
}

function renderChef() {
  const p = S.plan, t = p.totals;
  const mealCard = (m) => {
    const rows = m.items.map((i) => `
      <tr>
        <td>${i.emoji} <b>${esc(i.name)}</b><br><small class="muted">${esc(i.groupLabel)} · ${i.portionG} g</small></td>
        <td class="num">${nf(i.ordered)}</td>
        <td class="num muted">${nf(i.projectedOrders)}</td>
        <td class="num">${nf(Math.round(i.predictedWalkins))}</td>
        <td class="num big">${nf(i.recommended)}</td>
        <td class="num">${i.kg}</td>
        <td class="num muted">${nf(i.cost)}</td>
        <td class="num"><small>${i.overProdKg} + ${i.plateKg}</small></td>
      </tr>`).join('');
    return `
    <div class="card mb">
      <div class="card-head">
        <div>
          <h2>${mealEmoji(m.meal)} ${esc(m.mealName)} <span class="pill ${m.window.pastCutoff ? 'grey' : 'green'}">
            ${m.window.pastCutoff ? 'cut-off passed' : `orders open · <span data-countdown="${m.window.cutoff}">${countdown(m.window.cutoff)}</span>`}</span></h2>
          <small class="muted">Served ${m.window.start}–${m.window.end} · cut-off ${m.window.cutoffMinutes} min before · ${esc(m.method)}</small>
        </div>
        <div class="row">
          <button class="btn sm" data-act="send-sheet" data-meals="${m.meal}">Send to chef</button>
          ${p.date <= S.boot.today ? `<button class="btn sm" data-act="record-actual" data-meal="${m.meal}">Close service</button>` : ''}
        </div>
      </div>
      <div class="grid g4 mb">
        <div><div class="muted"><small>PLATES TO COOK</small></div><div class="bignum">${nf(m.expectedDiners)}</div>
          <small class="muted">safe upper ${nf(m.upperDiners)} · ±${nf(m.sigmaWalk)} 1σ</small></div>
        <div><div class="muted"><small>PRE-ORDERS</small></div><div class="bignum" style="color:var(--blue)">${nf(m.preorders)}</div>
          <small class="muted">~${nf(m.expectedFinalPreorders)} final · ${nf(m.collected)} collected</small></div>
        <div><div class="muted"><small>AI WALK-INS</small></div><div class="bignum" style="color:var(--purple)">${nf(m.aiWalkins)}</div>
          <small class="muted">${m.walkinRatio} per token · no-show ${(m.noShowRate * 100).toFixed(1)}%</small></div>
        <div><div class="muted"><small>WASTE SAVED</small></div><div class="bignum" style="color:var(--green)">${m.savedKg}</div>
          <small class="muted">kg vs old rule (${m.baselineWasteKg} kg → ${m.expectedWasteKg} kg)</small></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Menu item</th><th class="num">Ordered now</th><th class="num">Projected</th>
          <th class="num">Walk-ins</th><th class="num">COOK</th><th class="num">kg</th><th class="num">${esc(S.boot.school.currency)}</th>
          <th class="num">waste kg<br><small>over + plate</small></th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr><td>Total</td><td class="num">${nf(m.items.reduce((s, i) => s + i.ordered, 0))}</td>
          <td class="num">${nf(m.expectedFinalPreorders)}</td><td class="num">${nf(m.aiWalkins)}</td>
          <td class="num big">${nf(m.totalPortions)}</td><td class="num">${m.totalKg}</td>
          <td class="num">${nf(m.totalCost)}</td><td class="num">${m.expectedWasteKg}</td></tr></tfoot>
      </table></div>
      <details class="mt"><summary style="cursor:pointer;font-weight:600;color:var(--teal-d)">Why this number? 🤖</summary>
        <ul class="explain">${m.explanations.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
        <p class="muted"><small>Old rule (last week's same-weekday count + 18%) would cook <b>${nf(m.baselineDiners)}</b> plates.
        AI turnout model alone says <b>${nf(m.aiTurnout)}</b>. Safety buffer set at the ${Math.round(m.serviceLevel * 100)}% service level.</small></p>
      </details>
      ${m.actual ? `<div class="note green mt">✅ Service closed: ${nf(m.actual.diners)} plates actually served, ${m.actual.wasteKg} kg waste recorded (${esc(m.actual.source)}).</div>` : ''}
    </div>`;
  };

  $('#main').innerHTML = `
    <div class="section-head">
      <div><h1>Kitchen prep sheet 👨‍🍳</h1>
        <p>What to cook for <b>${esc(dayShort(p.date))}</b> — pre-orders plus the AI's walk-in forecast, item by item.</p></div>
      <div class="row">
        <button class="btn sm" data-act="chef-date" data-delta="-1">←</button>
        <input type="date" id="chefDateInput" value="${p.date}" style="width:auto">
        <button class="btn sm" data-act="chef-date" data-delta="1">→</button>
        <button class="btn sm" data-act="chef-today">Today</button>
      </div>
    </div>
    <div class="grid g4 mb">
      <div class="kpi teal"><div class="k-label">Plates today</div><div class="k-value">${nf(t.plates)}</div><div class="k-sub">${nf(t.preorders)} pre-ordered</div></div>
      <div class="kpi"><div class="k-label">Food to prepare</div><div class="k-value">${t.kg}</div><div class="k-sub">kg · ${nf(t.portions)} portions</div></div>
      <div class="kpi warn"><div class="k-label">Expected waste</div><div class="k-value">${t.expectedWasteKg}</div><div class="k-sub">kg (over-production + plate)</div></div>
      <div class="kpi good"><div class="k-label">Saved vs old rule</div><div class="k-value">${t.savedKg}</div><div class="k-sub">kg · ${money(t.savedCost)} of food</div></div>
    </div>
    <div class="row mb">
      <button class="btn primary" data-act="send-sheet" data-meals="">📨 Send full prep sheet to chef</button>
      <a class="btn" href="/api/export/prepsheet?date=${p.date}">⬇︎ Download .txt</a>
      <button class="btn ghost" data-act="print">🖨 Print</button>
      <span class="muted"><small>Cost of food to prepare: <b>${money(t.cost)}</b></small></span>
    </div>
    ${p.plans.map(mealCard).join('')}
    <div class="grid g2">
      <div class="card">
        <div class="card-head"><h3>📬 Chef inbox</h3><span class="pill grey">${S.inbox.outbox.length} sheets</span></div>
        ${S.inbox.outbox.length ? S.inbox.outbox.slice(0, 8).map((o) => `
          <div class="outbox-item mb" data-act="open-sheet" data-id="${esc(o.id)}">
            <div class="spread"><b>${esc(o.subject)}</b><span>${o.auto ? '<span class="pill teal">auto</span> ' : ''}${o.read ? '' : '<span class="pill amber">new</span>'}</span></div>
            <small class="muted">to ${esc(o.to)} · ${new Date(o.at).toLocaleString()} · ${esc(o.channel)}</small>
          </div>`).join('') : '<p class="muted">Nothing sent yet. Press “Send full prep sheet”.</p>'}
      </div>
      <div class="card">
        <h3 class="mb">🧾 Activity</h3>
        <div style="max-height:320px;overflow:auto">
          ${S.inbox.activity.slice(0, 25).map((a) => `
            <div style="padding:6px 0;border-bottom:1px solid var(--line)">
              <span class="pill ${a.kind === 'ORDER' ? 'blue' : a.kind === 'COLLECT' ? 'green' : a.kind === 'KITCHEN' ? 'teal' : a.kind === 'ACTUAL' ? 'purple' : 'grey'}">${esc(a.kind)}</span>
              <small>${esc(a.text)}</small>
              <div><small class="muted">${new Date(a.at).toLocaleString()}</small></div>
            </div>`).join('')}
        </div>
      </div>
    </div>`;
  $('#chefDateInput').addEventListener('change', (e) => { S.chefDate = e.target.value; viewChef(); });
}

function recordActualModal(mealCode) {
  const m = S.plan.plans.find((x) => x.meal === mealCode);
  openModal(`
    ${modalHead(`Close ${m.mealName.toLowerCase()} service`, 'Record what really happened. This becomes training data and the model retrains immediately.')}
    <div class="grid g2">
      <label class="field">Plates actually served<input id="aServed" type="number" min="0" value="${m.expectedDiners}"></label>
      <label class="field">Leftover / waste weighed (kg)<input id="aWaste" type="number" min="0" step="0.1" value="${m.expectedWasteKg}"></label>
      <label class="field">Portions prepared (optional)<input id="aPrepared" type="number" min="0" value="${m.totalPortions}"></label>
      <label class="field">Tokens collected<input value="${m.collected}" disabled></label>
    </div>
    <div class="note mt">The AI suggested <b>${nf(m.expectedDiners)}</b> plates and predicted <b>${m.expectedWasteKg} kg</b> of waste.
      Entering the truth is what makes tomorrow's forecast better.</div>
    <div class="row mt">
      <button class="btn primary" data-act="submit-actual" data-meal="${m.meal}">Save &amp; retrain model</button>
      <button class="btn" data-act="close-modal">Cancel</button>
    </div>`);
}

/* ============================================================ COUNTER VIEW */
async function viewCounter() {
  const { orders } = await GET(`/api/orders?date=${S.boot.today}&limit=400`);
  S.counterList = orders;
  renderCounter();
}

function renderCounter() {
  const list = S.counterList;
  const booked = list.filter((o) => o.status === 'BOOKED').length;
  const collected = list.filter((o) => o.status === 'COLLECTED').length;
  const o = S.counterOrder;
  const result = !o ? `<div class="note">Scan the student's QR with a scanner (it types the code here), or type the 6-character token.
      Tokens look like <code>DH-7K3QX2</code>.</div>`
    : `<div class="serve-card ok">
        <div class="spread"><div><h2>✅ ${esc(o.studentName)}</h2>
          <p class="muted">${esc(o.studentId)} · Form ${esc(o.form)} · ${esc(o.mealName)} ${esc(o.window.start)}–${esc(o.window.end)}</p></div>
          <div class="token-code" style="font-size:1.3rem">${esc(o.token)}</div></div>
        <div class="serve-items">${o.items.map((i) => `<span>${i.emoji} ${esc(i.name)}</span>`).join('')}</div>
        ${outsideWindow(o) ? `<div class="note amber mt">⚠️ This token is for ${esc(dayShort(o.date))} ${esc(o.window.start)}–${esc(o.window.end)}, which is not now.
            Demo mode lets you serve it anyway so you can test the flow; with demo mode off the counter would refuse it.</div>` : ''}
        <div class="row mt">
          ${o.status === 'BOOKED'
            ? `<button class="btn green lg" data-act="confirm-collect" data-token="${esc(o.token)}">Serve this plate ✓</button>`
            : `<span class="pill green">Already collected ${new Date(o.collectedAt).toLocaleTimeString()}</span>`}
          <button class="btn" data-act="clear-counter">Next student</button>
        </div>
      </div>`;

  $('#main').innerHTML = `
    <div class="section-head"><div><h1>DH counter 📲</h1>
      <p>Verify a token, serve the plate. One token = one plate, and every scan updates the kitchen's live count.</p></div>
      <div class="row"><span class="pill blue">${nf(booked)} waiting</span><span class="pill green">${nf(collected)} served</span></div>
    </div>
    <div class="grid g2">
      <div class="card">
        <h3 class="mb">Scan or type a token</h3>
        <input id="tokenInput" class="kiosk-input" placeholder="DH-XXXXXX" autocomplete="off" spellcheck="false"
          aria-label="Collection token" value="${esc(S.counterInput)}">
        <div class="row mt">
          <button class="btn primary lg block" data-act="verify-token">Verify token</button>
        </div>
        <div class="mt" id="counterResult">${result}</div>
      </div>
      <div class="card">
        <div class="card-head"><h3>Today's order book</h3><input id="counterSearch" placeholder="Filter name / token…" style="width:190px"></div>
        <div class="table-wrap" style="max-height:420px;overflow:auto">
          <table><thead><tr><th>Token</th><th>Student</th><th>Meal</th><th>Status</th><th></th></tr></thead>
          <tbody id="counterRows">${counterRows(list.slice(0, 60))}</tbody></table>
        </div>
        <p class="muted"><small>Showing ${Math.min(60, list.length)} of ${nf(list.length)} tokens for today.</small></p>
      </div>
    </div>`;
  const input = $('#tokenInput');
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') verifyToken(); });
  $('#counterSearch').addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase();
    const f = S.counterList.filter((x) => (x.token + x.studentName + x.studentId + x.meal).toLowerCase().includes(q));
    $('#counterRows').innerHTML = counterRows(f.slice(0, 60));
  });
  input.focus(); input.select();   // a USB/Bluetooth scanner types straight into the box
}
const counterRows = (list) => list.map((o) => `
  <tr><td class="token-mini">${esc(o.token)}</td><td>${esc(o.studentName)}<br><small class="muted">${esc(o.studentId)}</small></td>
  <td>${mealEmoji(o.meal)} ${esc(o.meal)}</td><td>${statusPill(o.status)}</td>
  <td><button class="btn sm" data-act="load-token" data-token="${esc(o.token)}">Open</button></td></tr>`).join('');

async function verifyToken() {
  const raw = $('#tokenInput').value.trim();
  S.counterInput = raw;
  if (!raw) return toast('Type or scan a token first', 'err');
  try {
    const { order } = await GET(`/api/token/${encodeURIComponent(raw)}`);
    S.counterOrder = order;
    renderCounter();
  } catch (e) {
    S.counterOrder = null;
    $('#counterResult').innerHTML = `<div class="serve-card err"><h2>❌ Cannot serve</h2><p>${esc(e.message)}</p></div>`;
    $('#tokenInput').select();
    toast(e.message, 'err');
  }
}

function outsideWindow(o) {
  if (o.date !== S.boot.today) return true;
  const now = Date.now();
  const start = new Date(`${o.date}T${o.window.start}:00`).getTime();
  const end = new Date(`${o.date}T${o.window.end}:00`).getTime();
  return now < start || now > end;
}

async function confirmCollect(token) {
  try {
    const r = await POST('/api/collect', { token, counter: 'Counter 1', force: S.boot.school.demoMode });
    toast(r.message, 'ok');
    S.counterOrder = r.order;
    const { orders } = await GET(`/api/orders?date=${S.boot.today}&limit=400`);
    S.counterList = orders;
    renderCounter();
    $('#counterResult').innerHTML = `<div class="serve-card ok"><h2>🍽️ Served — enjoy!</h2>
      <p>${esc(r.message)}</p><p class="muted"><small>Token ${esc(token)} is now used and cannot be reused.</small></p>
      <button class="btn primary mt" data-act="clear-counter">Next student →</button></div>`;
    S.counterInput = '';
    $('#tokenInput').value = '';
    $('#tokenInput').focus();
  } catch (e) {
    $('#counterResult').innerHTML = `<div class="serve-card err"><h2>❌ Cannot serve</h2><p>${esc(e.message)}</p>
      <button class="btn mt" data-act="clear-counter">Next student</button></div>`;
    toast(e.message, 'err');
  }
}

/* ================================================================= AI VIEW */
async function viewAI() {
  const [a, m, f] = await Promise.all([GET('/api/analytics'), GET('/api/model'), GET('/api/forecast?days=7')]);
  S.analytics = a; S.model = m; S.forecast = f;
  renderAI();
}

function renderAI() {
  const a = S.analytics, m = S.model, f = S.forecast.days;
  const labels = a.series.map((s) => s.date.slice(5));
  const adoptionNow = a.series[a.series.length - 1].adoption;

  const wasteChart = Charts.line({
    labels, height: 280, y2Pct: true,
    series: [
      { name: 'Waste per student (kg, 7-day avg)', values: a.perDinerMA, color: '#b45309', area: true, width: 2.5 },
      { name: 'Pre-order adoption', values: a.series.map((s) => s.adoption), color: '#0f766e', axis: 'right', dash: true }
    ]
  });
  const volumeChart = Charts.line({
    labels, height: 240,
    series: [
      { name: 'Plates served', values: a.series.map((s) => s.diners), color: '#1d4ed8' },
      { name: 'Pre-orders', values: a.series.map((s) => s.preorders), color: '#0f766e' },
      { name: 'Waste (kg)', values: a.wasteMA, color: '#b45309', area: true }
    ]
  });
  const dayLabels = [...new Set(f.map((x) => x.date))].map((d) => dayShort(d).replace(/ .*/, ''));
  const meals = ['BREAKFAST', 'LUNCH', 'DINNER'];
  const forecastChart = Charts.bars({
    labels: dayLabels, height: 230,
    series: meals.map((mm, i) => ({
      name: mm.charAt(0) + mm.slice(1).toLowerCase(),
      color: ['#1d4ed8', '#0f766e', '#6d28d9'][i],
      values: [...new Set(f.map((x) => x.date))].map((d) => f.find((x) => x.date === d && x.meal === mm).expectedDiners)
    }))
  });
  const scatter = Charts.scatter({
    points: m.holdout.map((h) => ({ x: h.actual, y: h.predicted, label: `${h.date} ${h.meal}`,
      color: h.meal === 'BREAKFAST' ? '#1d4ed8' : h.meal === 'LUNCH' ? '#0f766e' : '#6d28d9' })),
    xLabel: 'actual plates', yLabel: 'AI predicted plates'
  });

  const metricRow = (t) => `
    <tr><td><b>${esc(t.name)}</b><br><small class="muted">${esc(t.predicts)}</small></td>
      <td class="num big">${t.metrics.ai.mae.toFixed(1)}</td>
      <td class="num muted">${t.metrics.naive.mae.toFixed(1)}</td>
      <td class="num">${(100 * (1 - t.metrics.ai.mae / t.metrics.naive.mae)).toFixed(0)}%</td>
      <td class="num">${t.metrics.ai.r2.toFixed(3)}</td>
      <td class="num">${t.metrics.ai.mape.toFixed(1)}%</td>
      <td class="num">±${t.sigma}</td></tr>`;

  const impBars = (list) => list.slice(0, 8).map((i) => `
    <div class="imp-row"><span>${esc(i.label)}</span>
      <span class="bar"><i style="width:${Math.max(2, i.importance * 100 / Math.max(...list.map((x) => x.importance))).toFixed(0)}%"></i></span>
      <span class="num muted">${(i.importance * 100).toFixed(1)}%</span></div>`).join('');

  $('#main').innerHTML = `
    <div class="section-head"><div><h1>Waste &amp; AI intelligence 📈</h1>
      <p>${a.totals.days} days · ${nf(a.totals.services)} meal services · ${nf(a.totals.plates)} plates served in the sample term.</p></div>
      <div class="row">
        <button class="btn" data-act="retrain">🔄 Retrain model</button>
        <button class="btn ghost" data-act="reset-demo">Reset demo data</button>
      </div>
    </div>

    <div class="grid g4 mb">
      <div class="kpi good"><div class="k-label">Waste per student</div><div class="k-value">−${a.improvementPct}%</div>
        <div class="k-sub">${a.before.wastePerDiner} → ${a.after.wastePerDiner} kg</div></div>
      <div class="kpi teal"><div class="k-label">Pre-order adoption</div><div class="k-value">${Math.round(adoptionNow * 100)}%</div>
        <div class="k-sub">was ${Math.round(a.before.adoption * 100)}% at launch</div></div>
      <div class="kpi good"><div class="k-label">Food cost avoided</div><div class="k-value">${money(a.costSavedPer28Days)}</div>
        <div class="k-sub">per 28 days vs launch month</div></div>
      <div class="kpi warn"><div class="k-label">Total waste logged</div><div class="k-value">${nf(a.totals.wasteKg)}</div>
        <div class="k-sub">kg · ${money(a.totals.wasteCost)} of food</div></div>
    </div>

    <div class="card mb">
      <div class="card-head"><h2>The trend: more pre-orders → less waste per student</h2>
        <span class="pill ${a.adoptionWasteCorrelation < -0.3 ? 'green' : 'grey'}">correlation ${a.adoptionWasteCorrelation}</span></div>
      ${wasteChart}
      <p class="muted"><small>Each point is a day. Orange = kilograms of food wasted per student fed (7-day average, so weekday/weekend
      noise is smoothed). Teal dashed = share of students who pre-ordered. The kitchen used to cook last week's numbers plus a fat buffer;
      as the order book filled up, guesswork — and waste — fell.</small></p>
    </div>

    <div class="grid g2 mb">
      <div class="card"><h3 class="mb">Volume: plates, pre-orders and waste</h3>${volumeChart}</div>
      <div class="card"><h3 class="mb">Where the waste is (last 28 days)</h3>
        <div class="table-wrap"><table>
          <thead><tr><th>Meal</th><th class="num">Plates</th><th class="num">Waste kg</th><th class="num">kg / student</th></tr></thead>
          <tbody>${a.byMeal.map((b) => `<tr><td>${mealEmoji(b.meal)} ${esc(b.meal)}</td><td class="num">${nf(b.diners)}</td>
            <td class="num">${nf(b.wasteKg)}</td><td class="num big">${b.wastePerDiner}</td></tr>`).join('')}</tbody>
        </table></div>
        <h3 class="mt mb">Most wasted items (12 weeks)</h3>
        <div class="table-wrap"><table>
          <thead><tr><th>Item</th><th class="num">Total kg</th><th class="num">Unserved portions</th><th class="num">Plate waste kg</th></tr></thead>
          <tbody>${a.topWaste.map((i) => `<tr><td>${i.emoji} ${esc(i.name)}</td><td class="num">${i.wasteKg}</td>
            <td class="num">${nf(i.unserved)}</td><td class="num">${i.plateKg}</td></tr>`).join('')}</tbody>
        </table></div>
        <p class="muted"><small>“Unserved” is over-production — the part the AI can remove. “Plate waste” is what students leave on the plate;
        fix that with portion choice and feedback, not forecasting.</small></p>
      </div>
    </div>

    <div class="card mb">
      <div class="card-head"><h2>Next 7 days — AI prep forecast</h2>
        <span class="pill teal">${nf(f.reduce((s, x) => s + x.expectedDiners, 0))} plates · ${f.reduce((s, x) => s + x.kg, 0).toFixed(0)} kg</span></div>
      ${forecastChart}
      <div class="table-wrap mt"><table>
        <thead><tr><th>Date</th><th>Meal</th><th class="num">Pre-orders</th><th class="num">AI plates</th><th class="num">Upper</th>
          <th class="num">Portions</th><th class="num">kg</th><th class="num">Waste kg</th><th class="num">Saved kg</th><th>Orders</th></tr></thead>
        <tbody>${f.map((x) => `<tr><td>${esc(dayShort(x.date))}</td><td>${mealEmoji(x.meal)} ${esc(x.mealName)}</td>
          <td class="num">${nf(x.preorders)}</td><td class="num big">${nf(x.expectedDiners)}</td><td class="num muted">${nf(x.upperDiners)}</td>
          <td class="num">${nf(x.portions)}</td><td class="num">${x.kg}</td><td class="num">${x.expectedWasteKg}</td>
          <td class="num" style="color:var(--green)">${x.savedKg}</td>
          <td>${x.pastCutoff ? '<span class="pill grey">closed</span>' : '<span class="pill green">open</span>'}</td></tr>`).join('')}</tbody>
      </table></div>
    </div>

    <div class="card mb">
      <div class="card-head"><div><h2>🤖 Model card</h2>
        <small class="muted">${esc(m.algorithm)}</small></div>
        <span class="pill purple">trained ${new Date(m.trainedAt).toLocaleTimeString()} · ${m.trainMs} ms</span></div>
      <p class="muted"><small>${esc(m.implementation)}. Trained on ${nf(m.rows.used)} services (${nf(m.rows.train)} train /
        ${nf(m.rows.test)} held-out, ${m.testWindow.from} → ${m.testWindow.to}). The hold-out is the most recent 3 weeks — the model never saw them during training.</small></p>
      <div class="table-wrap mt"><table>
        <thead><tr><th>Model</th><th class="num">AI MAE</th><th class="num">Old rule MAE</th><th class="num">Better by</th>
          <th class="num">R²</th><th class="num">MAPE</th><th class="num">1σ</th></tr></thead>
        <tbody>${m.targets.map(metricRow).join('')}</tbody>
      </table></div>
      <div class="grid g2 mt">
        <div>
          <h3 class="mb">What drives the turnout model</h3>${impBars(m.targets[0].importances)}
          <h3 class="mt mb">What drives the walk-in model</h3>${impBars(m.targets[1].importances)}
        </div>
        <div>
          <h3 class="mb">Held-out accuracy (each dot = one service)</h3>${scatter}
          <p class="muted"><small>Dots on the dashed line are perfect predictions. Blue breakfast, teal lunch, purple dinner.</small></p>
        </div>
      </div>
      <div class="note mt">
        <b>How a prep number is built:</b> expected plates = (order book ÷ booking-curve share) × (1 − no-show rate ${m.noShowRate})
        + AI walk-ins. Each menu item then gets its own safety buffer of z × σ, with z = ${m.z} for a
        ${Math.round(m.serviceLevel * 100)}% service level — i.e. the kitchen should run out on fewer than 1 service in ${Math.round(1 / (1 - m.serviceLevel))}.
        Every issued token is always covered, whatever the model says.
      </div>
    </div>

    <div class="grid g2">
      <div class="card"><h3 class="mb">Data collected per service</h3>
        <p class="muted"><small>Exactly what you need to keep collecting in the real DH:</small></p>
        <ul class="muted" style="padding-left:18px;line-height:1.85">
          <li><b>Date + meal</b> and the menu offered</li>
          <li><b>Pre-orders</b> (tokens issued), <b>no-shows</b>, <b>walk-ins</b></li>
          <li><b>Portions prepared</b> and <b>portions served</b>, per item</li>
          <li><b>Waste weighed</b> after service: unserved food + plate scrapings</li>
          <li><b>Context</b>: weekday, exams, holidays, events, weather</li>
        </ul>
        <div class="row mt"><a class="btn sm" href="/api/export/history.csv">⬇︎ Meal history CSV</a>
          <a class="btn sm" href="/api/export/items.csv">⬇︎ Item-level waste CSV</a></div>
      </div>
      <div class="card"><h3 class="mb">Putting this in your school</h3>
        <ol class="muted" style="padding-left:18px;line-height:1.85">
          <li>Edit <code>config.json</code>: school name, meal times, cut-offs, menu cycle, portion sizes and costs.</li>
          <li>Replace the sample roll with your student list (or plug in school SSO).</li>
          <li>Run <code>node server.js</code> on a school server; students open it on their phones.</li>
          <li>Weigh leftovers after each service and press <b>Close service</b> — 30 seconds of work that keeps the model honest.</li>
          <li>Point <code>chefContact</code> at the chef's real email/WhatsApp webhook to deliver prep sheets automatically.</li>
        </ol>
        <div class="note amber mt">⚠️ Sample data is synthetic. Keep 3–4 weeks of your own service records before trusting the numbers for purchasing.</div>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ actions */
const actions = {
  'close-modal': closeModal,
  backdrop: (el, e) => { if (e.target.classList.contains('modal-back')) closeModal(); },
  retry: () => setView(S.view),
  signin: () => { S.view = 'student'; setView('student'); },
  signout: () => { S.student = null; localStorage.removeItem('dh_student'); renderWho(); setView('student'); },
  'pick-student': (el) => {
    S.student = S.boot.students.find((s) => s.id === el.dataset.id);
    localStorage.setItem('dh_student', S.student.id);
    renderWho(); toast(`Signed in as ${S.student.name}`, 'ok'); setView('student');
  },
  'pick-date': (el) => { S.date = el.dataset.date; S.sel = []; viewStudent(); },
  'pick-meal': (el) => { S.meal = el.dataset.meal; S.sel = []; viewStudent(); },
  'toggle-item': (el) => {
    const id = el.dataset.id, grp = el.dataset.group;
    const group = S.menu.groups.find((g) => g.key === grp);
    if (S.sel.includes(id)) S.sel = S.sel.filter((x) => x !== id);
    else {
      // one choice per group (required or optional)
      S.sel = S.sel.filter((x) => !group.items.some((i) => i.id === x));
      S.sel.push(id);
    }
    renderStudent();
  },
  'clear-sel': () => { S.sel = []; renderStudent(); },
  'confirm-order': confirmOrder,
  'goto-tokens': () => { closeModal(); setView('tokens'); },
  'goto-student': () => setView('student'),
  'show-token': async (el) => {
    try { const { order } = await GET(`/api/token/${encodeURIComponent(el.dataset.token)}`); showTokenModal(order); }
    catch (e) { toast(e.message, 'err'); }
  },
  'cancel-order': async (el) => {
    if (!confirm('Cancel this pre-order? The kitchen will cook one plate less.')) return;
    try {
      const r = await POST('/api/orders/cancel', { token: el.dataset.token });
      toast(r.message, 'ok'); closeModal(); setView(S.view);
    } catch (e) { toast(e.message, 'err'); }
  },
  'chef-date': (el) => {
    const d = new Date(S.chefDate + 'T12:00:00');
    d.setDate(d.getDate() + Number(el.dataset.delta));
    S.chefDate = d.toISOString().slice(0, 10); viewChef();
  },
  'chef-today': () => { S.chefDate = S.boot.today; viewChef(); },
  'send-sheet': async (el) => {
    try {
      const meals = el.dataset.meals ? [el.dataset.meals] : [];
      const r = await POST('/api/chef/send', { date: S.chefDate, meals });
      toast(r.message, 'ok');
      await viewChef();
      openSheet(r.sheet.id);
    } catch (e) { toast(e.message, 'err'); }
  },
  'open-sheet': (el) => openSheet(el.dataset.id),
  'record-actual': (el) => recordActualModal(el.dataset.meal),
  'submit-actual': async (el) => {
    try {
      const r = await POST('/api/chef/actual', {
        date: S.chefDate, meal: el.dataset.meal,
        served: Number($('#aServed').value), wasteKg: Number($('#aWaste').value), prepared: Number($('#aPrepared').value)
      });
      toast(`${r.message} New MAE: ${r.metrics.mae} plates.`, 'ok');
      closeModal(); viewChef();
    } catch (e) { toast(e.message, 'err'); }
  },
  print: () => window.print(),
  'verify-token': verifyToken,
  'load-token': (el) => { $('#tokenInput').value = el.dataset.token; verifyToken(); },
  'confirm-collect': (el) => confirmCollect(el.dataset.token),
  'clear-counter': () => { S.counterOrder = null; S.counterInput = ''; renderCounter(); },
  retrain: async () => {
    toast('Retraining…');
    try { const r = await POST('/api/model/retrain', {}); toast(`${r.message} · MAE ${r.mae} plates`, 'ok'); viewAI(); }
    catch (e) { toast(e.message, 'err'); }
  },
  'reset-demo': async () => {
    if (!confirm('Reset all demo data (orders, tokens, recorded services)?')) return;
    try { const r = await POST('/api/demo/reset', {}); toast(r.message, 'ok'); S.boot = await GET('/api/bootstrap'); setView(S.view); }
    catch (e) { toast(e.message, 'err'); }
  }
};

async function openSheet(id) {
  const { outbox } = await GET('/api/chef/inbox');
  const sheet = outbox.find((o) => o.id === id);
  if (!sheet) return toast('Sheet not found', 'err');
  POST('/api/chef/inbox/read', { id }).catch(() => {});
  openModal(`
    ${modalHead(sheet.subject, `Sent to ${esc(sheet.to)} · ${new Date(sheet.at).toLocaleString()} · ${esc(sheet.channel)}`)}
    <div class="sheet">${esc(sheet.body)}</div>
    <div class="row mt">
      <a class="btn primary" href="/api/export/prepsheet?date=${sheet.date}&meals=${sheet.meals.join(',')}">⬇︎ Download</a>
      <button class="btn" data-act="print">🖨 Print</button>
      <button class="btn ghost" data-act="close-modal">Close</button>
    </div>
    <p class="muted mt"><small>In production this same sheet is emailed / WhatsApped to the chef automatically at the order cut-off.
      The file is also saved on the server under <code>data/outbox/</code>.</small></p>`, true);
}

document.addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (tab) { setView(tab.dataset.view); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const fn = actions[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el, e); }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

boot();
