/**
 * apitest.mjs — end-to-end API checks against a running server. No dependencies.
 *   node server.js            (in one terminal)
 *   node scripts/apitest.mjs  (in another)
 */
const B = process.env.BASE || 'http://127.0.0.1:8080';
const j = async (p, o) => { const r = await fetch(B + p, o); return { status: r.status, d: await r.json() }; };
const post = (p, body) => j(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
let fail = 0;
const ck = (n, c, i = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${i ? '  — ' + i : ''}`); if (!c) fail++; };

const boot = (await j('/api/bootstrap')).d;
const tomorrow = boot.dates[1].date;
console.log(`\nServer date ${boot.today} · ${boot.students.length} students · ${boot.meals.length} meals\n`);

// find a student who has no token for tomorrow's lunch
let sid = null, menu = null;
for (const st of boot.students) {
  const mm = (await j(`/api/menu?date=${tomorrow}&meal=LUNCH&studentId=${st.id}`)).d;
  if (!mm.existing) { sid = st.id; menu = mm; break; }
}
ck('free student slot found', !!sid, sid);
ck('menu has 4 groups', menu.groups.length === 4, menu.groups.map((g) => g.key).join('/'));

const picks = menu.groups.filter((g) => g.required).map((g) => g.items[0].id);
picks.push(menu.groups.find((g) => !g.required).items[0].id);
const o1 = await post('/api/orders', { studentId: sid, date: tomorrow, meal: 'LUNCH', items: picks });
ck('pre-order created', o1.status === 200 && /^DH-[A-Z0-9]{6}$/.test(o1.d.order?.token || ''), o1.d.order?.token);
ck('QR svg returned', (o1.d.order?.qrSvg || '').startsWith('<svg'));
const tok = o1.d.order.token;

ck('duplicate token blocked', (await post('/api/orders', { studentId: sid, date: tomorrow, meal: 'LUNCH', items: picks })).status === 409);
const twoMains = [...picks, menu.groups.find((g) => g.key === 'main').items[1].id];
ck('two mains rejected', (await post('/api/orders', { studentId: boot.students[5].id, date: tomorrow, meal: 'LUNCH', items: twoMains })).status === 400);
ck('missing group rejected', (await post('/api/orders', { studentId: boot.students[5].id, date: tomorrow, meal: 'LUNCH', items: [picks[0]] })).status === 400);
ck('past date rejected', (await post('/api/orders', { studentId: boot.students[5].id, date: '2020-01-01', meal: 'LUNCH', items: picks })).status === 400);
ck('unknown student rejected', (await post('/api/orders', { studentId: 'NOPE', date: tomorrow, meal: 'LUNCH', items: picks })).status === 400);
ck('token lookup works', (await j(`/api/token/${tok}`)).status === 200);
ck('wrong-day collection blocked', (await post('/api/collect', { token: tok })).status === 409);

// today: order then collect using a scanned QR payload
let sid2 = null, tm = null;
for (const st of boot.students) {
  const mm = (await j(`/api/menu?date=${boot.today}&meal=DINNER&studentId=${st.id}`)).d;
  if (!mm.existing) { sid2 = st.id; tm = mm; break; }
}
const tp = tm.groups.filter((g) => g.required).map((g) => g.items[0].id);
const o2 = await post('/api/orders', { studentId: sid2, date: boot.today, meal: 'DINNER', items: tp });
ck('today pre-order created', o2.status === 200, o2.d.order?.token);
const payload = `DH1|${o2.d.order.token}|${boot.today}|DINNER|${sid2}`;
const c1 = await post('/api/collect', { token: payload, force: true });
ck('collected via QR payload', c1.status === 200 && c1.d.order.status === 'COLLECTED');
ck('double collection blocked', (await post('/api/collect', { token: o2.d.order.token, force: true })).status === 409);
ck('cancel works', (await post('/api/orders/cancel', { token: tok })).d.order?.status === 'CANCELLED');

const plan = (await j(`/api/chef/plan?date=${tomorrow}`)).d;
ck('chef plan has 3 meals', plan.plans.length === 3);
ck('every token covered by prep', plan.plans.every((p) => p.items.every((i) => i.recommended >= i.ordered)));
ck('AI waste below old-rule waste', plan.plans.every((p) => p.expectedWasteKg <= p.baselineWasteKg));
console.log('   tomorrow totals:', JSON.stringify(plan.totals));

const send = await post('/api/chef/send', { date: tomorrow, meals: ['LUNCH', 'DINNER'] });
ck('prep sheet sent to chef', send.status === 200 && send.d.sheet.body.includes('KITCHEN PREP SHEET'), send.d.file);
ck('chef inbox populated', (await j('/api/chef/inbox')).d.outbox.length > 0);

const act = await post('/api/chef/actual', { date: boot.today, meal: 'BREAKFAST', served: 700, wasteKg: 42, prepared: 2300 });
ck('service closed + model retrained', act.status === 200 && act.d.record.source === 'kitchen', `MAE ${act.d.metrics?.mae}`);

const an = (await j('/api/analytics')).d;
ck('waste trend improves with adoption', an.improvementPct > 10 && an.adoptionWasteCorrelation < -0.3,
  `${an.improvementPct}% · r=${an.adoptionWasteCorrelation}`);
const mo = (await j('/api/model')).d;
ck('AI beats old rule on hold-out', mo.targets.every((t) => t.metrics.ai.mae < t.metrics.naive.mae),
  mo.targets.map((t) => `${t.metrics.ai.mae.toFixed(1)} vs ${t.metrics.naive.mae.toFixed(1)}`).join(' | '));
ck('7-day forecast = 21 services', (await j('/api/forecast?days=7')).d.days.length === 21);

for (const p of ['/api/export/history.csv', '/api/export/items.csv', `/api/export/prepsheet?date=${tomorrow}`]) {
  const r = await fetch(B + p);
  ck('export ' + p.split('?')[0], r.status === 200 && (await r.text()).length > 500);
}
for (const p of ['/', '/styles.css', '/app.js', '/charts.js']) ck('static ' + p, (await fetch(B + p)).status === 200);
const qr = await fetch(B + '/api/qr?text=DH-TEST99');
ck('QR endpoint', qr.status === 200 && (await qr.text()).startsWith('<svg'));

console.log(fail ? `\n${fail} CHECK(S) FAILED\n` : '\nALL API CHECKS PASSED\n');
process.exit(fail ? 1 : 0);
