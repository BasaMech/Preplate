'use strict';
/**
 * server.js — DH Pre-order + AI forecasting.
 * Zero dependencies: node http + fs only.  Run:  node server.js  (PORT env optional)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const D = require('./src/data');
const F = require('./src/forecast');
const QR = require('./src/qr');
const { CONFIG } = D;

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC = path.join(__dirname, 'public');

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/* ------------------------------------------------------------------- state */
const state = { db: null, model: null, today: localToday(), now: new Date() };

function topUpHistory(db, today) {
  const last = db.history[db.history.length - 1];
  if (!last || last.date >= D.addDays(today, -1)) { db.today = today; return 0; }
  const fresh = D.generateHistory(today);
  const have = new Set(db.history.map((r) => `${r.date}|${r.meal}`));
  const add = fresh.filter((r) => r.date > last.date && r.date < today && !have.has(`${r.date}|${r.meal}`));
  db.history.push(...add);
  db.today = today;
  return add.length;
}

function boot() {
  state.today = localToday();
  state.db = D.load(state.today);
  const added = topUpHistory(state.db, state.today);
  state.model = F.train(state.db.history);
  D.save(state.db);
  console.log(`[boot] ${state.db.history.length} services | ${state.db.orders.length} orders | model trained in ${state.model.trainMs}ms` +
    (added ? ` | topped up ${added} services` : ''));
  console.log(`[boot] turnout MAE ${state.model.metrics.turnout.ai.mae.toFixed(1)} plates (naive ${state.model.metrics.turnout.naive.mae.toFixed(1)})`);
}
function retrain() {
  state.model = F.train(state.db.history);
  log('MODEL', `Model retrained on ${state.model.rows.used} services — turnout MAE ${state.model.metrics.turnout.ai.mae.toFixed(1)} plates.`);
  return state.model;
}
function log(kind, text, extra = {}) {
  state.db.activity.unshift({ at: new Date().toISOString(), kind, text, ...extra });
  state.db.activity = state.db.activity.slice(0, 200);
}
const touch = () => { state.now = new Date(); state.today = localToday(); D.saveDebounced(state.db); };

/* --------------------------------------------------------------- utilities */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
                        'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
const ok = (res, obj) => json(res, 200, obj);
const bad = (res, msg, code = 400) => json(res, code, { error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Invalid JSON body')); } });
    req.on('error', reject);
  });
}

function tokenPayload(o) { return `DH1|${o.token}|${o.date}|${o.meal}|${o.studentId}`; }
function orderView(o, withQR = false) {
  const win = F.mealWindow(o.date, o.meal);
  const items = o.items.map((id) => ({ id, name: CONFIG.items[id].name, emoji: CONFIG.items[id].emoji }));
  const v = { ...o, items, mealName: win.meta.name, window: { start: win.meta.start, end: win.meta.end },
              dayName: D.dayName(o.date) };
  if (withQR) v.qrSvg = QR.toSVG(tokenPayload(o), { scale: 6, quiet: 3 });
  return v;
}

function validateSelection(date, meal, items) {
  if (!Array.isArray(items) || !items.length) return 'Pick at least one item.';
  const groups = D.menuFor(date, meal);
  const allowed = new Set(groups.flatMap((g) => g.items.map((i) => i.id)));
  for (const id of items) if (!allowed.has(id)) return `Item "${id}" is not on the ${meal.toLowerCase()} menu for ${date}.`;
  if (new Set(items).size !== items.length) return 'Duplicate item in selection.';
  for (const g of groups) {
    const picked = items.filter((id) => g.items.some((i) => i.id === id));
    if (g.required && picked.length !== 1) return `Choose exactly one option for "${g.label}".`;
    if (!g.required && picked.length > 1) return `Choose at most one option for "${g.label}".`;
  }
  return null;
}

function prepSheetText(date, plans) {
  const lines = [];
  lines.push(`${CONFIG.schoolName.toUpperCase()} — ${CONFIG.hallName}`);
  lines.push(`KITCHEN PREP SHEET  ·  ${date} (${D.dayName(date)})`);
  lines.push(`Generated ${new Date().toLocaleString()}  ·  AI service level ${Math.round(CONFIG.serviceLevel * 100)}%`);
  lines.push('='.repeat(72));
  for (const p of plans) {
    lines.push('');
    lines.push(`${p.mealName.toUpperCase()}  served ${p.window.start}–${p.window.end}  (order cut-off ${p.window.cutoffMinutes} min before)`);
    lines.push(`  Pre-orders on the book : ${p.preorders}  (${p.collected} already collected)`);
    lines.push(`  AI walk-ins expected   : ${p.aiWalkins}`);
    lines.push(`  TOTAL PLATES TO COOK   : ${p.expectedDiners}   (safe upper bound ${p.upperDiners})`);
    lines.push(`  Old rule would cook    : ${p.baselineDiners}  →  AI saves ~${p.savedKg} kg waste`);
    lines.push('  ' + '-'.repeat(68));
    lines.push('  ITEM                          PRE-ORD  WALK-IN  COOK   KG      COST');
    for (const it of p.items) {
      lines.push('  ' + it.name.padEnd(30) + String(it.ordered).padStart(6) +
        String(Math.round(it.predictedWalkins)).padStart(9) + String(it.recommended).padStart(6) +
        String(it.kg).padStart(7) + String(it.cost).padStart(9));
    }
    lines.push('  ' + '-'.repeat(68));
    lines.push(`  TOTAL: ${p.totalPortions} portions · ${p.totalKg} kg · ${CONFIG.currency} ${p.totalCost.toLocaleString()}` +
      ` · expected waste ${p.expectedWasteKg} kg (old way ${p.baselineWasteKg} kg)`);
    lines.push('  Notes: ' + p.explanations.join(' '));
  }
  lines.push('');
  lines.push('='.repeat(72));
  lines.push('After service, record actual plates served + leftover kg in the app so the model keeps learning.');
  return lines.join('\n');
}

/* --------------------------------------------------------------------- API */
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:[a-zA-Z]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, rx, keys, handler });
};

/* ---- bootstrap / menu ---- */
route('GET', '/api/bootstrap', (req, res, q) => {
  ok(res, {
    school: { name: CONFIG.schoolName, hall: CONFIG.hallName, currency: CONFIG.currency,
              students: CONFIG.studentsOnCampus, demoMode: CONFIG.demoMode, chefContact: CONFIG.chefContact },
    today: state.today, now: new Date().toISOString(),
    preorderDaysAhead: CONFIG.preorderDaysAhead, serviceLevel: CONFIG.serviceLevel,
    meals: CONFIG.meals.map((m) => ({ code: m.code, name: m.name, start: m.start, end: m.end, cutoffMinutes: m.cutoffMinutes })),
    dates: Array.from({ length: CONFIG.preorderDaysAhead + 1 }, (_, i) => {
      const date = D.addDays(state.today, i);
      return { date, dayName: D.dayName(date), label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : D.dayName(date) };
    }),
    students: state.db.students,
    stats: {
      orders: state.db.orders.filter((o) => o.status !== 'CANCELLED').length,
      todayOrders: state.db.orders.filter((o) => o.date === state.today && o.status !== 'CANCELLED').length,
      services: state.db.history.length,
      unread: state.db.outbox.filter((m) => !m.read).length
    }
  });
});

route('GET', '/api/menu', (req, res, q) => {
  const date = q.get('date') || state.today;
  const meal = q.get('meal') || 'LUNCH';
  if (!CONFIG.meals.some((m) => m.code === meal)) return bad(res, 'Unknown meal');
  const win = F.mealWindow(date, meal);
  const studentId = q.get('studentId');
  const existing = studentId
    ? state.db.orders.find((o) => o.studentId === studentId && o.date === date && o.meal === meal && o.status !== 'CANCELLED')
    : null;
  const counts = {};
  for (const o of F.activeOrders(state.db, date, meal)) for (const id of o.items) counts[id] = (counts[id] || 0) + 1;
  ok(res, {
    date, dayName: D.dayName(date), meal, groups: D.menuFor(date, meal),
    window: { start: win.meta.start, end: win.meta.end, cutoffMinutes: win.meta.cutoffMinutes,
              cutoffISO: win.cutoff.toISOString(), open: state.now < win.cutoff, pastCutoff: state.now >= win.cutoff },
    preorderCount: F.activeOrders(state.db, date, meal).length,
    popularity: counts,
    existing: existing ? orderView(existing) : null,
    calendar: D.calendarFor(date)
  });
});

/* ---- orders ---- */
route('POST', '/api/orders', async (req, res) => {
  const b = await readBody(req);
  const { studentId, date, meal } = b;
  const student = state.db.students.find((s) => s.id === studentId);
  if (!student) return bad(res, 'Unknown student ID. Pick your name from the list.');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 'Invalid date');
  if (!CONFIG.meals.some((m) => m.code === meal)) return bad(res, 'Invalid meal');
  const lead = Math.round((D.parseISO(date) - D.parseISO(state.today)) / 864e5);
  if (lead < 0) return bad(res, 'You cannot pre-order for a past date.');
  if (lead > CONFIG.preorderDaysAhead) return bad(res, `Pre-orders open only ${CONFIG.preorderDaysAhead} days ahead.`);
  const err = validateSelection(date, meal, b.items);
  if (err) return bad(res, err);

  const win = F.mealWindow(date, meal);
  const pastCutoff = state.now >= win.cutoff;
  if (pastCutoff && !CONFIG.demoMode) return bad(res, `Pre-orders for ${meal.toLowerCase()} closed at ${win.cutoff.toLocaleTimeString()}.`, 409);

  const dup = state.db.orders.find((o) => o.studentId === studentId && o.date === date && o.meal === meal && o.status !== 'CANCELLED');
  if (dup) return json(res, 409, { error: 'You already have a token for this meal.', order: orderView(dup, true) });

  let token;
  do { token = D.makeToken(); } while (state.db.orders.some((o) => o.token === token));
  const order = {
    token, studentId: student.id, studentName: student.name, form: student.form,
    date, meal, items: b.items, createdAt: new Date().toISOString(),
    status: 'BOOKED', collectedAt: null, lateOverride: pastCutoff || undefined, source: 'app'
  };
  state.db.orders.push(order);
  log('ORDER', `${student.name} (${student.id}) pre-ordered ${meal.toLowerCase()} for ${date} — token ${token}.`, { token });
  touch();
  ok(res, { order: orderView(order, true), message: pastCutoff ? 'Booked after cut-off (demo override) — kitchen notified.' : 'Pre-order confirmed. Show this token at the DH counter.' });
});

route('GET', '/api/orders', (req, res, q) => {
  const studentId = q.get('studentId');
  let list = state.db.orders;
  if (studentId) list = list.filter((o) => o.studentId === studentId);
  if (q.get('date')) list = list.filter((o) => o.date === q.get('date'));
  if (q.get('meal')) list = list.filter((o) => o.meal === q.get('meal'));
  const sorted = [...list].sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt));
  ok(res, { orders: sorted.slice(0, Number(q.get('limit') || 60)).map((o) => orderView(o, q.get('qr') === '1')) });
});

route('GET', '/api/token/:token', (req, res, q, params) => {
  const o = state.db.orders.find((x) => x.token === decodeURIComponent(params.token).toUpperCase());
  if (!o) return bad(res, 'Token not found', 404);
  ok(res, { order: orderView(o, true) });
});

route('POST', '/api/orders/cancel', async (req, res) => {
  const b = await readBody(req);
  const o = state.db.orders.find((x) => x.token === (b.token || '').toUpperCase());
  if (!o) return bad(res, 'Token not found', 404);
  if (o.status === 'COLLECTED') return bad(res, 'Already collected — cannot cancel.');
  const win = F.mealWindow(o.date, o.meal);
  if (state.now >= win.cutoff && !CONFIG.demoMode) return bad(res, 'Cut-off has passed; call the DH office to cancel.', 409);
  o.status = 'CANCELLED';
  o.cancelledAt = new Date().toISOString();
  log('CANCEL', `${o.studentName} cancelled ${o.meal.toLowerCase()} on ${o.date} (${o.token}) — kitchen count reduced.`);
  touch();
  ok(res, { order: orderView(o), message: 'Cancelled. The kitchen prep number has been updated.' });
});

/* ---- counter / kiosk ---- */
route('POST', '/api/collect', async (req, res) => {
  const b = await readBody(req);
  let raw = String(b.token || '').trim().toUpperCase();
  if (raw.startsWith('DH1|')) raw = raw.split('|')[1];           // accept a scanned QR payload
  const o = state.db.orders.find((x) => x.token === raw);
  if (!o) return bad(res, `Token ${raw || '(empty)'} not found. Check the code or ask the DH office.`, 404);
  if (o.status === 'CANCELLED') return bad(res, 'This token was cancelled by the student.', 409);
  if (o.status === 'COLLECTED') return bad(res, `Already collected at ${new Date(o.collectedAt).toLocaleTimeString()}. One token = one plate.`, 409);
  if (o.date !== state.today && !b.force) return bad(res, `This token is for ${o.date} (${D.dayName(o.date)}), not today.`, 409);
  const win = F.mealWindow(o.date, o.meal);
  if (state.now > win.end && !b.force) return bad(res, `${o.meal} service ended at ${win.meta.end}. Token expired.`, 409);
  if (state.now < win.start && !b.force) return bad(res, `${o.meal} service starts at ${win.meta.start}. Come back then.`, 409);
  o.status = 'COLLECTED';
  o.collectedAt = new Date().toISOString();
  o.servedBy = b.counter || 'Counter 1';
  log('COLLECT', `${o.studentName} collected ${o.meal.toLowerCase()} (${o.token}) at ${o.servedBy}.`, { token: o.token });
  touch();
  ok(res, { order: orderView(o), message: `Serve ${o.studentName} — ${o.items.map((i) => CONFIG.items[i].name).join(', ')}` });
});

/* ---- chef ---- */
route('GET', '/api/chef/plan', (req, res, q) => {
  const date = q.get('date') || state.today;
  const plans = CONFIG.meals.map((m) => F.prepPlan(state, date, m.code));
  const totals = plans.reduce((a, p) => ({
    portions: a.portions + p.totalPortions, kg: +(a.kg + p.totalKg).toFixed(1),
    cost: a.cost + p.totalCost, expectedWasteKg: +(a.expectedWasteKg + p.expectedWasteKg).toFixed(1),
    savedKg: +(a.savedKg + p.savedKg).toFixed(1), savedCost: a.savedCost + p.savedCost,
    preorders: a.preorders + p.preorders, plates: a.plates + p.expectedDiners
  }), { portions: 0, kg: 0, cost: 0, expectedWasteKg: 0, savedKg: 0, savedCost: 0, preorders: 0, plates: 0 });
  ok(res, { date, dayName: D.dayName(date), plans, totals, currency: CONFIG.currency,
            sent: state.db.outbox.filter((m) => m.date === date).map((m) => ({ id: m.id, at: m.at, meals: m.meals })) });
});

function createSheet(date, meals, opts = {}) {
  const plans = meals.map((m) => F.prepPlan(state, date, m));
  const text = prepSheetText(date, plans);
  const msg = {
    id: `PS-${Date.now().toString(36).toUpperCase()}`, at: new Date().toISOString(),
    date, meals, to: opts.to || CONFIG.chefContact, channel: opts.channel || 'dashboard+email',
    auto: !!opts.auto,
    subject: `Prep sheet · ${date} · ${plans.reduce((s, p) => s + p.expectedDiners, 0)} plates · ${plans.reduce((s, p) => s + p.totalKg, 0).toFixed(0)} kg`,
    body: text, read: false,
    totals: { plates: plans.reduce((s, p) => s + p.expectedDiners, 0),
              kg: +plans.reduce((s, p) => s + p.totalKg, 0).toFixed(1),
              savedKg: +plans.reduce((s, p) => s + p.savedKg, 0).toFixed(1) }
  };
  state.db.outbox.unshift(msg);
  state.db.outbox = state.db.outbox.slice(0, 60);
  const dir = path.join(__dirname, 'data', 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${date}_${msg.id}.txt`), text);
  log('KITCHEN', `${opts.auto ? 'Auto-sent' : 'Sent'} prep sheet ${msg.id} to ${msg.to} for ${date} (${meals.join(', ')}).`);
  touch();
  return msg;
}

route('POST', '/api/chef/send', async (req, res) => {
  const b = await readBody(req);
  const date = b.date || state.today;
  const meals = (b.meals && b.meals.length ? b.meals : CONFIG.meals.map((m) => m.code));
  const msg = createSheet(date, meals, { to: b.to, channel: b.channel });
  ok(res, { message: `Prep sheet sent to ${msg.to}`, sheet: msg, file: `data/outbox/${date}_${msg.id}.txt` });
});

/**
 * The kitchen should never depend on someone remembering to press a button:
 * at every meal's order cut-off the prep sheet is generated and dispatched
 * automatically (dashboard + file + whatever delivery channel is configured).
 */
function autoDispatch() {
  state.now = new Date();
  state.today = localToday();
  for (const m of CONFIG.meals) {
    const win = F.mealWindow(state.today, m.code);
    if (state.now < win.cutoff || state.now > win.end) continue;
    const already = state.db.outbox.some((o) => o.date === state.today && o.auto && o.meals.includes(m.code));
    if (already) continue;
    createSheet(state.today, [m.code], { auto: true, channel: 'auto at cut-off' });
    console.log(`[auto] cut-off reached — ${m.code} prep sheet dispatched to ${CONFIG.chefContact}`);
  }
}

route('GET', '/api/chef/inbox', (req, res) => ok(res, { outbox: state.db.outbox.slice(0, 25), activity: state.db.activity.slice(0, 40) }));

route('POST', '/api/chef/inbox/read', async (req, res) => {
  const b = await readBody(req);
  const m = state.db.outbox.find((x) => x.id === b.id);
  if (m) m.read = true;
  touch();
  ok(res, { ok: true });
});

/** Close a service: record what actually happened → becomes training data. */
route('POST', '/api/chef/actual', async (req, res) => {
  const b = await readBody(req);
  const date = b.date, meal = b.meal;
  if (!date || !CONFIG.meals.some((m) => m.code === meal)) return bad(res, 'date and meal required');
  if (date > state.today) return bad(res, 'You can only close a service that has already been served.');
  const served = Number(b.served), wasteKg = Number(b.wasteKg);
  if (!(served >= 0) || !(wasteKg >= 0)) return bad(res, 'served and wasteKg must be numbers ≥ 0');
  const orders = state.db.orders.filter((o) => o.date === date && o.meal === meal && o.status !== 'CANCELLED');
  const collected = orders.filter((o) => o.status === 'COLLECTED').length;
  const noShows = orders.filter((o) => o.status === 'BOOKED').length;
  const walkins = Math.max(0, Math.round(served - collected));
  const ctx = D.calendarFor(date);
  const wx = F.predict(state, date, meal).ctx;

  // allocate plates + waste across items using the pre-order mix and model shares
  const counts = {};
  for (const o of orders) for (const id of o.items) counts[id] = (counts[id] || 0) + 1;
  const ids = D.flatMenu(date, meal);
  const weights = ids.map((id) => (counts[id] || 0) + walkins * F.shareFor(state.model.shareModel, date, meal, id));
  const wtot = weights.reduce((s, v) => s + v, 0) || 1;
  const preparedPlan = F.prepPlan(state, date, meal);
  const items = ids.map((id, i) => {
    const meta = CONFIG.items[id];
    const itemServed = Math.round((weights[i] / wtot) * served);
    const planItem = preparedPlan.items.find((x) => x.id === id);
    const prepared = Number(b.prepared) > 0 ? Math.round((weights[i] / wtot) * Number(b.prepared)) : (planItem ? planItem.recommended : itemServed);
    const unserved = Math.max(0, prepared - itemServed);
    const itemWaste = +((wasteKg * (weights[i] / wtot))).toFixed(2);
    return { id, name: meta.name, prepared, served: itemServed, unserved,
             plateKg: +Math.max(0, itemWaste - (unserved * meta.portionG) / 1000).toFixed(2), wasteKg: itemWaste };
  });
  const rec = {
    date, meal, dow: D.dowOf(date), ...ctx, temp: wx.temp, rain: wx.rain,
    adoption: orders.length / Math.max(1, served),
    preorders: orders.length, noShows, walkins, diners: Math.round(served),
    prepared: items.reduce((s, i) => s + i.prepared, 0),
    servedPortions: items.reduce((s, i) => s + i.served, 0),
    wasteKg: +wasteKg.toFixed(2),
    wasteCost: Math.round(items.reduce((s, i) => s + i.wasteKg * (CONFIG.items[i.id].cost / (CONFIG.items[i.id].portionG / 1000)), 0)),
    items, source: 'kitchen'
  };
  const idx = state.db.history.findIndex((h) => h.date === date && h.meal === meal);
  if (idx >= 0) state.db.history[idx] = rec; else state.db.history.push(rec);
  state.db.history.sort((a, b) => a.date.localeCompare(b.date) || a.meal.localeCompare(b.meal));
  log('ACTUAL', `Kitchen closed ${meal.toLowerCase()} ${date}: ${rec.diners} plates, ${rec.wasteKg} kg waste. Added to training data.`);
  const model = retrain();
  touch();
  ok(res, { record: rec, message: 'Service recorded and model retrained.',
            metrics: { mae: +model.metrics.turnout.ai.mae.toFixed(1), r2: +model.metrics.turnout.ai.r2.toFixed(3) } });
});

/* ---- AI / analytics ---- */
route('GET', '/api/analytics', (req, res) => ok(res, F.analytics(state)));

route('GET', '/api/model', (req, res) => {
  const m = state.model;
  ok(res, {
    algorithm: 'Gradient-boosted regression trees (CART, squared-error loss, shrinkage 0.06, depth 3, 240 trees, row subsample 0.85)',
    implementation: 'Written from scratch in src/ml.js — no external ML libraries',
    trainedAt: m.trainedAt, trainMs: m.trainMs, rows: m.rows, testWindow: m.testWindow,
    targets: [
      { name: 'Turnout model (A)', predicts: 'Total plates for a date + meal, from calendar/weather/lag features', metrics: m.metrics.turnout, sigma: +m.sigmaA.toFixed(1), importances: m.importances.turnout.slice(0, 10).map((i) => ({ ...i, label: F.FEATURE_LABELS[i.feature] || i.feature })) },
      { name: 'Walk-in model (B)', predicts: 'Students arriving without a pre-order token', metrics: m.metrics.walkins, sigma: +m.sigmaWalk.toFixed(1), importances: m.importances.walkins.slice(0, 10).map((i) => ({ ...i, label: F.FEATURE_LABELS[i.feature] || i.feature })) }
    ],
    noShowRate: +m.noShowRate.toFixed(3), serviceLevel: CONFIG.serviceLevel,
    sigmaRatio: +m.sigmaRatio.toFixed(4),
    formula: 'plates = (order book / booking-curve share) x (1 - no-show rate) + walk-in ratio x order book',
    z: +F.zFor(CONFIG.serviceLevel).toFixed(3),
    learningCurve: m.learningCurve,
    holdout: m.holdout.slice(-42),
    features: Object.entries(F.FEATURE_LABELS).map(([k, v]) => ({ key: k, label: v }))
  });
});

route('POST', '/api/model/retrain', (req, res) => {
  const m = retrain();
  touch();
  ok(res, { message: `Retrained on ${m.rows.used} services in ${m.trainMs} ms`,
            mae: +m.metrics.turnout.ai.mae.toFixed(1), r2: +m.metrics.turnout.ai.r2.toFixed(3) });
});

route('GET', '/api/forecast', (req, res, q) => ok(res, { days: F.forecastWeek(state, Number(q.get('days') || 7)) }));

route('GET', '/api/students', (req, res) => ok(res, { students: state.db.students }));

route('POST', '/api/demo/reset', (req, res) => {
  state.db = D.freshDB(state.today);
  state.model = F.train(state.db.history);
  D.save(state.db);
  ok(res, { message: 'Demo data reset: fresh term of history, students and pre-orders.' });
});

/* ---- exports ---- */
function csv(res, filename, rows) {
  const body = rows.map((r) => r.map((c) => {
    const s = String(c ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
                       'Content-Disposition': `attachment; filename="${filename}"` });
  res.end(body);
}
route('GET', '/api/export/history.csv', (req, res) => {
  const rows = [['date', 'day', 'meal', 'exam_week', 'holiday', 'event', 'temp_c', 'rain_mm', 'adoption',
                 'preorders', 'no_shows', 'walkins', 'diners', 'prepared_portions', 'served_portions', 'waste_kg', 'waste_cost', 'source']];
  for (const r of state.db.history) rows.push([r.date, D.dayName(r.date), r.meal, r.exam, r.holiday, r.event, r.temp, r.rain,
    r.adoption, r.preorders, r.noShows, r.walkins, r.diners, r.prepared, r.servedPortions, r.wasteKg, r.wasteCost, r.source]);
  csv(res, 'dh_meal_history.csv', rows);
});
route('GET', '/api/export/items.csv', (req, res) => {
  const rows = [['date', 'meal', 'item_id', 'item', 'prepared', 'served', 'unserved_portions', 'plate_waste_kg', 'total_waste_kg']];
  for (const r of state.db.history) for (const it of r.items)
    rows.push([r.date, r.meal, it.id, it.name, it.prepared, it.served, it.unserved, it.plateKg, it.wasteKg]);
  csv(res, 'dh_item_waste.csv', rows);
});
route('GET', '/api/export/prepsheet', (req, res, q) => {
  const date = q.get('date') || state.today;
  const meals = q.get('meals') ? q.get('meals').split(',') : CONFIG.meals.map((m) => m.code);
  const text = prepSheetText(date, meals.map((m) => F.prepPlan(state, date, m)));
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
                       'Content-Disposition': `attachment; filename="prep_sheet_${date}.txt"` });
  res.end(text);
});
route('GET', '/api/qr', (req, res, q) => {
  const text = q.get('text') || '';
  if (!text) return bad(res, 'text required');
  try {
    const svg = QR.toSVG(text, { scale: Number(q.get('scale') || 6) });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    res.end(svg);
  } catch (e) { bad(res, e.message); }
});

/* -------------------------------------------------------------- static files */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA fallback
      fs.readFile(path.join(PUBLIC, 'index.html'), (e2, html) => {
        if (e2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(html);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
                         'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

/* ------------------------------------------------------------------- server */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  state.now = new Date();

  if (u.pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = u.pathname.match(r.rx);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => (params[k] = m[i + 1]));
      try {
        await r.handler(req, res, u.searchParams, params);
      } catch (e) {
        console.error('[api]', u.pathname, e);
        if (!res.headersSent) bad(res, e.message || 'Server error', 500);
      }
      return;
    }
    return bad(res, 'No such endpoint', 404);
  }
  serveStatic(req, res, u.pathname);
});

boot();
autoDispatch();
setInterval(autoDispatch, 60000);
server.listen(PORT, HOST, () => {
  console.log(`\n  ${CONFIG.schoolName} · DH pre-order + AI  →  http://${HOST}:${PORT}\n`);
});
