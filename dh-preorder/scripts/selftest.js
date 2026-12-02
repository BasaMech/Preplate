'use strict';
/** Quick sanity checks: node scripts/selftest.js */
const D = require('../src/data');
const F = require('../src/forecast');
const QR = require('../src/qr');

const today = new Date().toISOString().slice(0, 10);
const db = D.freshDB(today);
const model = F.train(db.history);
const state = { db, model, today, now: new Date() };

let fails = 0;
const check = (name, cond, info = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
  if (!cond) fails++;
};

console.log(`\nHistory: ${db.history.length} services over ${new Set(db.history.map((r) => r.date)).size} days, ${db.orders.length} sample orders\n`);
const t = model.metrics.turnout, w = model.metrics.walkins;
console.log(`Turnout  AI MAE ${t.ai.mae.toFixed(1)} | naive ${t.naive.mae.toFixed(1)} | R2 ${t.ai.r2.toFixed(3)} | MAPE ${t.ai.mape.toFixed(1)}%`);
console.log(`Walk-ins AI MAE ${w.ai.mae.toFixed(1)} | naive ${w.naive.mae.toFixed(1)} | R2 ${w.ai.r2.toFixed(3)}\n`);

check('turnout model beats last-week benchmark', t.ai.mae < t.naive.mae);
check('turnout R² > 0.9', t.ai.r2 > 0.9, t.ai.r2.toFixed(3));
check('walk-in model beats benchmark', w.ai.mae < w.naive.mae);
check('training rows > 250', model.rows.used > 250, String(model.rows.used));

const plan = F.prepPlan(state, D.addDays(today, 1), 'LUNCH');
check('plan covers every pre-order', plan.items.every((i) => i.recommended >= i.ordered));
check('plan has safety buffer', plan.totalPortions > plan.expectedDemandPortions, `${plan.totalPortions} vs ${plan.expectedDemandPortions} portions`);
check('AI waste below old-rule waste', plan.expectedWasteKg < plan.baselineWasteKg,
  `${plan.expectedWasteKg} kg vs ${plan.baselineWasteKg} kg`);
check('upper bound above expectation', plan.upperDiners >= plan.expectedDiners);
console.log(`\nTomorrow lunch: ${plan.preorders} pre-orders → cook ${plan.expectedDiners} plates (upper ${plan.upperDiners}), ` +
  `${plan.totalPortions} portions / ${plan.totalKg} kg, waste ${plan.expectedWasteKg} kg vs old ${plan.baselineWasteKg} kg`);
console.log(`Demand ${plan.expectedDemandPortions} portions | over-production ${plan.overProdKg} kg + plate waste ${plan.plateKg} kg`);
console.log('Items:', plan.items.map((i) => `${i.name}:${i.recommended}`).join(', '));

const a = F.analytics(state);
check('waste per diner improved over term', a.improvementPct > 10, `${a.improvementPct}%`);
check('adoption/waste correlation negative', a.adoptionWasteCorrelation < -0.3, String(a.adoptionWasteCorrelation));
console.log(`\nWaste/diner: ${a.before.wastePerDiner} → ${a.after.wastePerDiner} kg (${a.improvementPct}% better), adoption ${a.before.adoption} → ${a.after.adoption}`);

const week = F.forecastWeek(state, 7);
check('7-day forecast covers 21 services', week.length === 21, String(week.length));
check('all forecasts positive', week.every((r) => r.expectedDiners > 0));

const svg = QR.toSVG('DH1|DH-ABC234|2026-11-22|LUNCH|STU-1000');
check('QR svg generated', svg.startsWith('<svg') && svg.length > 500, `${svg.length} bytes`);

const groups = D.menuFor(D.addDays(today, 1), 'LUNCH');
check('menu has required groups', groups.filter((g) => g.required).length === 3);

console.log(`\n${fails === 0 ? 'ALL CHECKS PASSED' : fails + ' CHECK(S) FAILED'}\n`);
process.exit(fails ? 1 : 0);
