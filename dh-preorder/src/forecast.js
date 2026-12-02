'use strict';
/**
 * forecast.js — the "AI" layer.
 *
 * Two gradient-boosted models are trained on the meal-service history:
 *
 *   Model A "turnout"   : total plates for a date + meal from calendar, weather,
 *                         calendar-context and lag features.  Used for planning
 *                         days ahead (procurement, before the order book fills).
 *   Model B "walk-in ratio": walk-ins per pre-order token.  Multiplied by the live
 *                         order book at cut-off it gives a much tighter final
 *                         number, because the book itself is the best signal.
 *
 * Final plates = expected redeemed pre-orders + (walk-in ratio x order book)
 * Prep per item = pre-ordered portions + walk-ins x item share
 *                 + safety buffer  (newsvendor: z x sigma at the service level)
 *
 * Every recommendation is shown next to the "old way" (last week's head-count
 * + 18% buffer) so the waste saving is visible and auditable.
 */
const { GradientBoostingRegressor, regressionMetrics, mean, std } = require('./ml');
const D = require('./data');
const { CONFIG } = D;

const MEALS = CONFIG.meals.map((m) => m.code);
const TEST_DAYS = 21;
const MIN_BOOK = 20;   // minimum tokens before a ratio is statistically usable

/* --------------------------------------------------------- service level z */
function zFor(p) {
  // Acklam's inverse-normal approximation (one-sided service level)
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
             1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
             6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
             -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
             3.754408661907416e+00];
  const pl = 0.02425;
  let q, r;
  if (p < pl) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
           ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - pl) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
            ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
         (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/* ------------------------------------------------------ feature engineering */
const FEATURE_NAMES_BASE = [
  ...MEALS.map((m) => `meal_${m.toLowerCase()}`),
  ...D.DOW.map((d) => `dow_${d.toLowerCase()}`),
  'temp_c', 'rain_mm', 'exam_week', 'holiday_break', 'school_event', 'week_of_term',
  'lag_7d', 'lag_14d_avg', 'lag_28d_avg', 'same_weekday_4wk', 'momentum', 'level_ratio'
];
const FEATURE_NAMES_RATIO = [...FEATURE_NAMES_BASE, 'preorder_adoption', 'preorder_book', 'ratio_14d_avg'];

/** Map of date|meal -> target value (null where the target is undefined). */
function valueMap(history, target) {
  const m = new Map();
  for (const r of history) {
    let v = null;
    if (target === 'ratio') { if (r.preorders >= MIN_BOOK) v = r.walkins / r.preorders; }
    else v = r[target];
    if (v != null && isFinite(v)) m.set(`${r.date}|${r.meal}`, v);
  }
  return m;
}

function lagFeatures(map, date, meal) {
  const get = (n) => map.get(`${D.addDays(date, -n)}|${meal}`);
  const window = (n) => { const v = []; for (let i = 1; i <= n; i++) { const x = get(i); if (x != null) v.push(x); } return v; };
  const w14 = window(14), w28 = window(28);
  const sameWk = [7, 14, 21, 28].map(get).filter((v) => v != null);
  const fallback = w28.length ? mean(w28) : (w14.length ? mean(w14) : 0);
  const lag7 = get(7) != null ? get(7) : fallback;
  const lag28 = w28.length ? mean(w28) : fallback;
  return {
    lag7,
    lag14: w14.length ? mean(w14) : fallback,
    lag28,
    sameDow: sameWk.length ? mean(sameWk) : lag7,
    momentum: lag7 - lag28,
    levelRatio: lag28 > 0 ? (w14.length ? mean(w14) : lag28) / lag28 : 1
  };
}

function featuresFor(ctx, lags, extra) {
  const f = [
    ...MEALS.map((m) => (ctx.meal === m ? 1 : 0)),
    ...D.DOW.map((_, i) => (ctx.dow === i ? 1 : 0)),
    ctx.temp, ctx.rain, ctx.exam, ctx.holiday, ctx.event, ctx.weekOfTerm,
    lags.lag7, lags.lag14, lags.lag28, lags.sameDow, lags.momentum, lags.levelRatio
  ];
  if (extra) f.push(ctx.adoption, extra.book, extra.ratioLag);
  return f;
}

function contextFor(date, meal) {
  return { date, meal, dow: D.dowOf(date), ...D.calendarFor(date) };
}

/* --------------------------------------------------------------- item mix */
/** Trailing, recency-weighted share of each menu item within its meal. */
function itemShareModel(history) {
  const byMeal = {};
  for (const meal of MEALS) {
    const rows = history.filter((r) => r.meal === meal).slice(-28);
    const acc = {}, wsum = {};
    rows.forEach((r, i) => {
      const w = 0.6 + 0.4 * (i / Math.max(1, rows.length - 1));
      const total = r.diners || 1;
      for (const it of r.items) {
        acc[it.id] = (acc[it.id] || 0) + w * (it.served / total);
        wsum[it.id] = (wsum[it.id] || 0) + w;
      }
    });
    byMeal[meal] = {};
    for (const id of Object.keys(acc)) byMeal[meal][id] = acc[id] / wsum[id];
  }
  return byMeal;
}

function shareFor(shareModel, date, meal, itemId) {
  const s = shareModel[meal] && shareModel[meal][itemId];
  if (s != null) return s;
  const groups = D.menuFor(date, meal);
  for (const g of groups) {
    if (g.items.some((i) => i.id === itemId)) {
      const w = g.items.map((i) => Math.pow(i.popularity, 2.1));
      const idx = g.items.findIndex((i) => i.id === itemId);
      return (w[idx] / w.reduce((a, b) => a + b, 0)) * (g.required ? 1 : 0.55);
    }
  }
  return 0.2;
}

/* ------------------------------------------------------------------ training */
const PARAMS_A = { nEstimators: 420, learningRate: 0.05, maxDepth: 4, minLeaf: 3, subsample: 0.9, featureSubsample: 1, seed: 11 };
const PARAMS_B = { nEstimators: 300, learningRate: 0.05, maxDepth: 3, minLeaf: 6, subsample: 0.9, featureSubsample: 0.9, seed: 23 };

/**
 * Bookkeeping identity: if every token were redeemed and nobody else came,
 * walk-ins per token would be (1 - adoption) / adoption.  Model B only has to
 * learn the CORRECTION to that identity (no-shows, exeat behaviour, weather),
 * which is a small, well-behaved number — far easier than the raw ratio.
 */
const analyticRatio = (adoption) => (1 - adoption) / Math.max(0.05, adoption);

function train(history) {
  const t0 = Date.now();
  const mapD = valueMap(history, 'diners');
  const mapW = valueMap(history, 'walkins');
  const mapR = valueMap(history, 'ratio');
  const lastDate = history[history.length - 1].date;
  const cutoffDate = D.addDays(lastDate, -(TEST_DAYS - 1));

  /* ---- model A: turnout ---- */
  const A = { X: [], y: [], rows: [] };
  for (const r of history) {
    if (!mapD.has(`${D.addDays(r.date, -7)}|${r.meal}`)) continue;
    A.X.push(featuresFor(r, lagFeatures(mapD, r.date, r.meal), null));
    A.y.push(r.diners); A.rows.push(r);
  }
  let cutA = A.rows.findIndex((r) => r.date >= cutoffDate);
  if (cutA < 0) cutA = Math.floor(A.rows.length * 0.8);

  /* ---- model B: walk-ins per token ---- */
  const B = { X: [], y: [], rows: [] };
  for (const r of history) {
    if (!mapR.has(`${r.date}|${r.meal}`)) continue;
    if (!mapR.has(`${D.addDays(r.date, -7)}|${r.meal}`)) continue;
    const lr = lagFeatures(mapR, r.date, r.meal);
    B.X.push(featuresFor(r, lr, { book: r.preorders, ratioLag: lr.lag14 }));
    B.y.push(r.walkins / r.preorders - analyticRatio(r.adoption)); B.rows.push(r);
  }
  let cutB = B.rows.findIndex((r) => r.date >= cutoffDate);
  if (cutB < 0) cutB = Math.floor(B.rows.length * 0.8);

  const heldA = new GradientBoostingRegressor(PARAMS_A).fit(A.X.slice(0, cutA), A.y.slice(0, cutA), FEATURE_NAMES_BASE);
  const predA = heldA.predict(A.X.slice(cutA));
  const actA = A.y.slice(cutA);
  const naiveA = A.rows.slice(cutA).map((r) => lagFeatures(mapD, r.date, r.meal).sameDow);

  const heldB = new GradientBoostingRegressor(PARAMS_B).fit(B.X.slice(0, cutB), B.y.slice(0, cutB), FEATURE_NAMES_RATIO);
  const ratioPred = heldB.predict(B.X.slice(cutB));
  const rowsB = B.rows.slice(cutB);
  const actW = rowsB.map((r) => r.walkins);
  const predW = rowsB.map((r, i) => Math.max(0, analyticRatio(r.adoption) + ratioPred[i]) * r.preorders);
  const naiveW = rowsB.map((r) => lagFeatures(mapW, r.date, r.meal).sameDow);

  const residA = actA.map((v, i) => v - predA[i]);
  const residW = actW.map((v, i) => v - predW[i]);
  const residR = rowsB.map((r, i) => (r.walkins / r.preorders - analyticRatio(r.adoption)) - ratioPred[i]);

  // refit on all data for production (metrics above stay honest: held-out)
  const prodA = new GradientBoostingRegressor(PARAMS_A).fit(A.X, A.y, FEATURE_NAMES_BASE);
  const prodB = new GradientBoostingRegressor(PARAMS_B).fit(B.X, B.y, FEATURE_NAMES_RATIO);

  const noShowRates = history.filter((r) => r.preorders > MIN_BOOK).slice(-40).map((r) => r.noShows / r.preorders);

  return {
    trainedAt: new Date().toISOString(),
    trainMs: Date.now() - t0,
    rows: { total: history.length, used: A.rows.length, train: cutA, test: A.rows.length - cutA,
            ratioRows: B.rows.length, ratioTest: B.rows.length - cutB },
    testWindow: { from: cutoffDate, to: lastDate },
    modelA: prodA, modelB: prodB,
    shareModel: itemShareModel(history),
    noShowRate: noShowRates.length ? mean(noShowRates) : 0.045,
    sigmaA: std(residA), sigmaWalk: std(residW), sigmaRatio: std(residR),
    metrics: {
      turnout: { ai: regressionMetrics(actA, predA), naive: regressionMetrics(actA, naiveA) },
      walkins: { ai: regressionMetrics(actW, predW), naive: regressionMetrics(actW, naiveW) }
    },
    importances: { turnout: prodA.importances, walkins: prodB.importances },
    learningCurve: { turnout: heldA.trainCurve, walkins: heldB.trainCurve },
    holdout: A.rows.slice(cutA).map((r, i) => ({
      date: r.date, meal: r.meal, actual: actA[i], predicted: +predA[i].toFixed(1), naive: +naiveA[i].toFixed(1)
    }))
  };
}

/* --------------------------------------------------------- future prediction */
function adoptionProjection(history, date, today) {
  const last = history[history.length - 1];
  const ahead = Math.max(0, Math.round((D.parseISO(date) - D.parseISO(today)) / 864e5));
  return Math.min(0.92, (last ? last.adoption : 0.7) + 0.0025 * ahead);
}
function weatherProjection(history) {
  const rows = history.slice(-21);
  return { temp: +mean(rows.map((r) => r.temp)).toFixed(1), rain: +mean(rows.map((r) => r.rain)).toFixed(1) };
}

/** Predict turnout + walk-in ratio for any date/meal. */
function predict(state, date, meal, bookOverride) {
  const history = state.db.history, model = state.model;
  const mapD = valueMap(history, 'diners');
  const mapR = valueMap(history, 'ratio');
  const ctx = { ...contextFor(date, meal), ...weatherProjection(history),
                adoption: adoptionProjection(history, date, state.today) };
  const lagD = lagFeatures(mapD, date, meal);
  const lagR = lagFeatures(mapR, date, meal);
  const book = bookOverride != null ? bookOverride
    : Math.round(ctx.adoption * (lagD.sameDow || lagD.lag14 || 500));
  const turnout = Math.max(0, model.modelA.predictOne(featuresFor(ctx, lagD, null)));
  const correction = model.modelB.predictOne(featuresFor(ctx, lagR, { book, ratioLag: lagR.lag14 }));
  const ratio = Math.min(3, Math.max(0.01, analyticRatio(ctx.adoption) + correction));
  return { ctx, turnout, ratio, book, lagD, lagR };
}

/* ------------------------------------------------------------- the prep plan */
function activeOrders(db, date, meal) {
  return db.orders.filter((o) => o.date === date && o.meal === meal && o.status !== 'CANCELLED');
}
function mealWindow(date, mealCode) {
  const m = CONFIG.meals.find((x) => x.code === mealCode);
  const start = new Date(`${date}T${m.start}:00`);
  const end = new Date(`${date}T${m.end}:00`);
  const cutoff = new Date(start.getTime() - m.cutoffMinutes * 60000);
  return { start, end, cutoff, meta: m };
}

function prepPlan(state, date, mealCode) {
  const db = state.db;
  const now = state.now || new Date();
  const win = mealWindow(date, mealCode);
  const orders = activeOrders(db, date, mealCode);
  const booked = orders.filter((o) => o.status === 'BOOKED').length;
  const collected = orders.filter((o) => o.status === 'COLLECTED').length;
  const preorders = orders.length;

  const leadDays = Math.max(0, Math.round((D.parseISO(date) - D.parseISO(state.today)) / 864e5));
  const pastCutoff = now >= win.cutoff;
  const curveKey = pastCutoff && leadDays === 0 ? 'cutoff' : String(Math.min(3, leadDays));
  const curve = CONFIG.bookingCurve[curveKey] ?? 1;

  const noShow = state.model.noShowRate;
  const z = zFor(CONFIG.serviceLevel);
  const rawBook = preorders / curve;
  const p = predict(state, date, mealCode, rawBook);
  // guard rail: a thin/odd book must not project beyond what turnout can support
  const expectedFinalPreorders = Math.min(rawBook, Math.max(preorders, p.turnout * 1.25));
  const capped = expectedFinalPreorders < rawBook - 1;

  const expectedRedeemed = expectedFinalPreorders * (1 - noShow);
  const bookUsable = expectedFinalPreorders >= MIN_BOOK;
  // book-driven estimate when we have a real order book; otherwise the turnout model
  const bookEstimate = expectedFinalPreorders * (1 - noShow + p.ratio);
  const expectedDiners = bookUsable ? bookEstimate : p.turnout;
  const walkins = Math.max(0, expectedDiners - expectedRedeemed);
  const sigmaWalk = bookUsable ? Math.max(8, state.model.sigmaRatio * expectedFinalPreorders) : state.model.sigmaWalk;
  const upperDiners = Math.max(expectedDiners, expectedFinalPreorders) + z * sigmaWalk;

  // "old way" benchmark: last week's same-weekday head-count + 18% buffer
  const baselineDiners = Math.round(p.lagD.sameDow * 1.18);

  const counts = {};
  for (const o of orders) for (const id of o.items) counts[id] = (counts[id] || 0) + 1;

  const items = [];
  for (const g of D.menuFor(date, mealCode)) {
    for (const it of g.items) {
      const share = shareFor(state.model.shareModel, date, mealCode, it.id);
      const ordered = counts[it.id] || 0;
      // the book is still filling for future dates: project it to its final size
      const projectedOrders = ordered / curve;
      const walkinQty = walkins * share;
      const demand = projectedOrders * (1 - noShow) + walkinQty;
      // variance: walk-in item choice (binomial) + model error + pre-order no-shows
      const variance = Math.max(0.5, walkinQty * (1 - share)) +
                       Math.pow(share * sigmaWalk, 2) +
                       projectedOrders * noShow * (1 - noShow);
      const sigma = Math.sqrt(variance);
      // hard floor: every token already issued must be honoured
      const recommended = Math.max(ordered, Math.ceil(demand + z * sigma));
      const portionKg = it.portionG / 1000;
      const overProdKg = Math.max(0, recommended - demand) * portionKg;
      const plateKg = demand * it.plateWaste * portionKg;
      const expWasteKg = overProdKg + plateKg;
      const basePrepared = Math.ceil(baselineDiners * share);
      const baseOverProdKg = Math.max(0, basePrepared - demand) * portionKg;
      const baseWasteKg = baseOverProdKg + plateKg;
      const costPerKg = it.cost / portionKg;
      items.push({
        id: it.id, name: it.name, emoji: it.emoji, group: g.key, groupLabel: g.label,
        portionG: it.portionG, unitCost: it.cost,
        ordered, projectedOrders: Math.round(projectedOrders), share: +share.toFixed(3),
        predictedWalkins: +walkinQty.toFixed(1),
        expectedDemand: +demand.toFixed(1),
        safety: recommended - Math.ceil(demand),
        recommended, kg: +(recommended * portionKg).toFixed(1),
        cost: Math.round(recommended * it.cost),
        overProdKg: +overProdKg.toFixed(2), plateKg: +plateKg.toFixed(2),
        expectedWasteKg: +expWasteKg.toFixed(2),
        baselinePrepared: basePrepared,
        baselineWasteKg: +baseWasteKg.toFixed(2),
        savedKg: +(baseOverProdKg - overProdKg).toFixed(2),
        savedCost: Math.round((baseOverProdKg - overProdKg) * costPerKg)
      });
    }
  }

  const sum = (k) => items.reduce((s, i) => s + i[k], 0);
  return {
    date, meal: mealCode, mealName: win.meta.name,
    window: { start: win.meta.start, end: win.meta.end, cutoff: win.cutoff.toISOString(),
              cutoffMinutes: win.meta.cutoffMinutes, pastCutoff, open: now < win.cutoff },
    leadDays, bookingCurveUsed: curve, bookCapped: capped, method: bookUsable ? 'order-book + AI walk-in ratio' : 'AI turnout model (book still thin)',
    preorders, booked, collected,
    expectedFinalPreorders: Math.round(expectedFinalPreorders),
    noShowRate: +noShow.toFixed(3),
    aiTurnout: Math.round(p.turnout),
    walkinRatio: +p.ratio.toFixed(3),
    aiWalkins: Math.round(walkins),
    expectedDiners: Math.round(expectedDiners),
    upperDiners: Math.round(upperDiners),
    sigmaWalk: Math.round(sigmaWalk),
    baselineDiners,
    totalPortions: sum('recommended'),
    totalKg: +sum('kg').toFixed(1),
    totalCost: sum('cost'),
    expectedWasteKg: +sum('expectedWasteKg').toFixed(2),
    overProdKg: +sum('overProdKg').toFixed(2),
    plateKg: +sum('plateKg').toFixed(2),
    expectedDemandPortions: +sum('expectedDemand').toFixed(0),
    baselineWasteKg: +sum('baselineWasteKg').toFixed(2),
    savedKg: +sum('savedKg').toFixed(2),
    savedCost: sum('savedCost'),
    serviceLevel: CONFIG.serviceLevel,
    items,
    explanations: buildExplanation(state, p, preorders, curve, leadDays, pastCutoff, bookUsable, sigmaWalk),
    actual: db.history.find((h) => h.date === date && h.meal === mealCode) || null
  };
}

const FEATURE_LABELS = {
  meal_breakfast: 'Meal = breakfast', meal_lunch: 'Meal = lunch', meal_dinner: 'Meal = dinner',
  dow_sunday: 'Sunday', dow_monday: 'Monday', dow_tuesday: 'Tuesday', dow_wednesday: 'Wednesday',
  dow_thursday: 'Thursday', dow_friday: 'Friday (exeat)', dow_saturday: 'Saturday (exeat)',
  temp_c: 'Temperature', rain_mm: 'Rainfall', exam_week: 'Exam week', holiday_break: 'Holiday / break',
  school_event: 'School event', week_of_term: 'Week of term', lag_7d: 'Same meal last week',
  lag_14d_avg: '14-day average', lag_28d_avg: '28-day average', same_weekday_4wk: 'Same weekday, 4-week avg',
  momentum: 'Recent momentum', level_ratio: 'Level shift (14d / 28d)',
  preorder_adoption: 'Pre-order adoption rate', preorder_book: 'Pre-order book size', ratio_14d_avg: '14-day walk-in ratio'
};

function buildExplanation(state, p, preorders, curve, leadDays, pastCutoff, bookUsable, sigmaWalk) {
  const out = [];
  const when = leadDays === 0 ? (pastCutoff ? 'cut-off reached' : 'same day') : `${leadDays} day(s) ahead`;
  out.push(`Order book: ${preorders} tokens, ${Math.round(curve * 100)}% of the expected book at ${when} → ~${Math.round(preorders / curve)} final tokens.`);
  if (bookUsable) out.push(`AI walk-in ratio ${p.ratio.toFixed(2)} per token → ~${Math.round((preorders / curve) * p.ratio)} students without a token (±${Math.round(sigmaWalk)} at 1σ).`);
  else out.push(`Order book still thin, so the turnout model leads: ~${Math.round(p.turnout)} plates.`);
  out.push(`No-show rate learned from history: ${(state.model.noShowRate * 100).toFixed(1)}% of tokens.`);
  if (p.ctx.exam) out.push('Exam week — dinner turnout rises, lunch dips.');
  if (p.ctx.holiday) out.push(`${p.ctx.holidayLabel || 'Break'} — far fewer students on campus.`);
  if (p.ctx.event) out.push(`${p.ctx.eventLabel || 'School event'} — extra plates expected.`);
  if (p.ctx.dow === 5 || p.ctx.dow === 6) out.push('Weekend exeat pattern — fewer boarders.');
  const imp = state.model.importances.walkins.slice(0, 3)
    .map((i) => `${FEATURE_LABELS[i.feature] || i.feature} ${(i.importance * 100).toFixed(0)}%`).join(', ');
  out.push('Top model drivers: ' + imp + '.');
  return out;
}

/* ---------------------------------------------------------------- analytics */
function analytics(state) {
  const h = state.db.history;
  const byDate = new Map();
  for (const r of h) {
    if (!byDate.has(r.date)) byDate.set(r.date, { date: r.date, diners: 0, preorders: 0, prepared: 0, served: 0, wasteKg: 0, wasteCost: 0 });
    const d = byDate.get(r.date);
    d.diners += r.diners; d.preorders += r.preorders; d.prepared += r.prepared;
    d.served += r.servedPortions; d.wasteKg += r.wasteKg; d.wasteCost += r.wasteCost;
  }
  const series = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({ ...d, wasteKg: +d.wasteKg.toFixed(1), wastePerDiner: +(d.wasteKg / d.diners).toFixed(3),
                   adoption: +(d.preorders / d.diners).toFixed(3) }));
  const ma = (arr, n, key) => arr.map((_, i) => +mean(arr.slice(Math.max(0, i - n + 1), i + 1).map((x) => x[key])).toFixed(3));

  const block = (rows) => ({
    wasteKg: +rows.reduce((s, r) => s + r.wasteKg, 0).toFixed(0),
    wastePerDiner: +mean(rows.map((r) => r.wastePerDiner)).toFixed(3),
    adoption: +mean(rows.map((r) => r.adoption)).toFixed(3),
    wasteCost: Math.round(rows.reduce((s, r) => s + r.wasteCost, 0))
  });
  const before = block(series.slice(0, 28)), after = block(series.slice(-28));

  const byMeal = MEALS.map((m) => {
    const rows = h.filter((r) => r.meal === m).slice(-28);
    const diners = rows.reduce((s, r) => s + r.diners, 0);
    const waste = rows.reduce((s, r) => s + r.wasteKg, 0);
    return { meal: m, wasteKg: +waste.toFixed(0), diners, wastePerDiner: +(waste / diners).toFixed(3) };
  });

  const itemWaste = {};
  for (const r of h.slice(-84)) for (const it of r.items) {
    if (!itemWaste[it.id]) itemWaste[it.id] = { id: it.id, name: it.name, emoji: CONFIG.items[it.id].emoji, wasteKg: 0, unserved: 0, plateKg: 0 };
    itemWaste[it.id].wasteKg += it.wasteKg;
    itemWaste[it.id].unserved += it.unserved;
    itemWaste[it.id].plateKg += it.plateKg;
  }
  const topWaste = Object.values(itemWaste).sort((a, b) => b.wasteKg - a.wasteKg).slice(0, 8)
    .map((x) => ({ ...x, wasteKg: +x.wasteKg.toFixed(1), plateKg: +x.plateKg.toFixed(1) }));

  const smoothAdoption = ma(series, 7, 'adoption'), smoothPerDiner = ma(series, 7, 'wastePerDiner');
  const xs = smoothAdoption.slice(6), ys = smoothPerDiner.slice(6);
  const mx = mean(xs), my = mean(ys);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); dx += (xs[i] - mx) ** 2; dy += (ys[i] - my) ** 2; }

  return {
    series, wasteMA: ma(series, 7, 'wasteKg'), perDinerMA: ma(series, 7, 'wastePerDiner'),
    before, after,
    improvementPct: +(((before.wastePerDiner - after.wastePerDiner) / before.wastePerDiner) * 100).toFixed(1),
    costSavedPer28Days: before.wasteCost - after.wasteCost,
    byMeal, topWaste,
    adoptionWasteCorrelation: +(dx && dy ? num / Math.sqrt(dx * dy) : 0).toFixed(3),
    totals: { services: h.length, days: series.length,
              wasteKg: +h.reduce((s, r) => s + r.wasteKg, 0).toFixed(0),
              wasteCost: Math.round(h.reduce((s, r) => s + r.wasteCost, 0)),
              plates: h.reduce((s, r) => s + r.diners, 0) }
  };
}

function forecastWeek(state, days = 7) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = D.addDays(state.today, i);
    for (const m of MEALS) {
      const plan = prepPlan(state, date, m);
      out.push({ date, day: D.dayName(date), meal: m, mealName: plan.mealName,
                 preorders: plan.preorders, expectedDiners: plan.expectedDiners,
                 upperDiners: plan.upperDiners, aiTurnout: plan.aiTurnout,
                 portions: plan.totalPortions, kg: plan.totalKg,
                 expectedWasteKg: plan.expectedWasteKg, savedKg: plan.savedKg,
                 open: plan.window.open, pastCutoff: plan.window.pastCutoff });
    }
  }
  return out;
}

module.exports = { train, predict, prepPlan, analytics, forecastWeek, mealWindow, activeOrders,
                   zFor, FEATURE_LABELS, shareFor, itemShareModel, valueMap, lagFeatures };
