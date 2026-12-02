'use strict';
/**
 * ml.js — a small, dependency-free gradient boosting regression tree (GBRT) engine.
 *
 * Why a tree ensemble?  Dining-hall demand is driven by non-linear, interacting
 * signals: "Friday + dinner + exam week" behaves nothing like "Friday + dinner".
 * Boosted trees capture those interactions from a few hundred rows of history,
 * train in milliseconds, and expose feature importances so the chef can see WHY
 * a number was recommended.
 *
 * Everything here (CART split search, squared-error boosting, shrinkage,
 * row subsampling, gain-based importance, metrics) is written from scratch.
 */

/* ---------------------------------------------------------------- utilities */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
function std(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / (a.length - 1));
}
function quantile(a, q) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/* ------------------------------------------------------- one regression tree */
/**
 * Builds a CART tree minimising squared error on the given residuals.
 * Split search is a sorted scan per feature with cumulative sums (O(n log n)).
 */
function buildTree(X, y, idx, opts, depth, gains, rng) {
  const { maxDepth, minLeaf, featureSubsample, nFeatures } = opts;
  const node = { n: idx.length, value: mean(idx.map((i) => y[i])) };
  if (depth >= maxDepth || idx.length < 2 * minLeaf) return node;

  const parentSSE = idx.reduce((s, i) => s + (y[i] - node.value) ** 2, 0);
  if (parentSSE <= 1e-9) return node;

  // random column subspace per node (decorrelates trees, reduces variance)
  const feats = [];
  const all = Array.from({ length: nFeatures }, (_, f) => f);
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  const take = Math.max(3, Math.round(nFeatures * featureSubsample));
  for (let i = 0; i < Math.min(take, all.length); i++) feats.push(all[i]);

  let best = null;
  for (const f of feats) {
    const sorted = [...idx].sort((a, b) => X[a][f] - X[b][f]);
    let sumL = 0, nL = 0;
    const total = sorted.reduce((s, i) => s + y[i], 0);
    for (let k = 0; k < sorted.length - 1; k++) {
      const i = sorted[k];
      sumL += y[i]; nL++;
      const nR = sorted.length - nL;
      if (nL < minLeaf || nR < minLeaf) continue;
      if (X[sorted[k]][f] === X[sorted[k + 1]][f]) continue; // no split inside ties
      const sumR = total - sumL;
      const sse = parentSSE - (sumL * sumL) / nL - (sumR * sumR) / nR;
      const gain = parentSSE - sse;
      if (!best || gain > best.gain) {
        best = { f, gain, thr: (X[sorted[k]][f] + X[sorted[k + 1]][f]) / 2 };
      }
    }
  }
  if (!best || best.gain < 1e-7) return node;

  const left = [], right = [];
  for (const i of idx) (X[i][best.f] <= best.thr ? left : right).push(i);
  if (!left.length || !right.length) return node;

  gains[best.f] += best.gain;
  node.f = best.f;
  node.thr = best.thr;
  node.left = buildTree(X, y, left, opts, depth + 1, gains, rng);
  node.right = buildTree(X, y, right, opts, depth + 1, gains, rng);
  delete node.value;
  return node;
}

function treePredict(node, x) {
  while (node.f !== undefined) node = x[node.f] <= node.thr ? node.left : node.right;
  return node.value;
}

/* --------------------------------------------------------- boosting ensemble */
class GradientBoostingRegressor {
  constructor(params = {}) {
    this.p = Object.assign(
      { nEstimators: 260, learningRate: 0.06, maxDepth: 3, minLeaf: 5,
        subsample: 0.85, featureSubsample: 0.8, seed: 42 }, params);
    this.trained = false;
  }

  fit(X, y, featureNames = []) {
    const p = this.p;
    const rng = mulberry32(p.seed);
    this.featureNames = featureNames;
    this.nFeatures = X[0].length;
    this.base = mean(y);
    this.trees = [];
    this.gains = new Array(this.nFeatures).fill(0);
    const pred = new Array(y.length).fill(this.base);
    const opts = { maxDepth: p.maxDepth, minLeaf: p.minLeaf,
                   featureSubsample: p.featureSubsample, nFeatures: this.nFeatures };

    this.trainCurve = [];
    for (let m = 0; m < p.nEstimators; m++) {
      // negative gradient of squared-error loss = residual
      const resid = y.map((v, i) => v - pred[i]);
      let idx = [];
      for (let i = 0; i < y.length; i++) if (rng() < p.subsample) idx.push(i);
      if (idx.length < 2 * p.minLeaf) idx = y.map((_, i) => i);

      const tree = buildTree(X, resid, idx, opts, 0, this.gains, rng);
      this.trees.push(tree);
      for (let i = 0; i < y.length; i++) pred[i] += p.learningRate * treePredict(tree, X[i]);
      if ((m + 1) % 20 === 0) {
        this.trainCurve.push({ iter: m + 1, rmse: Math.sqrt(mean(y.map((v, i) => (v - pred[i]) ** 2))) });
      }
    }
    const tot = this.gains.reduce((s, v) => s + v, 0) || 1;
    this.importances = featureNames
      .map((name, i) => ({ feature: name, importance: this.gains[i] / tot }))
      .sort((a, b) => b.importance - a.importance);
    this.trained = true;
    return this;
  }

  predictOne(x) {
    let v = this.base;
    for (const t of this.trees) v += this.p.learningRate * treePredict(t, x);
    return v;
  }
  predict(X) { return X.map((x) => this.predictOne(x)); }
}

/* ------------------------------------------------------------------ metrics */
function regressionMetrics(actual, predicted) {
  const n = actual.length;
  if (!n) return { n: 0, mae: 0, rmse: 0, mape: 0, r2: 0, bias: 0 };
  const mA = mean(actual);
  let ae = 0, se = 0, ape = 0, sst = 0, bias = 0;
  for (let i = 0; i < n; i++) {
    const e = actual[i] - predicted[i];
    ae += Math.abs(e); se += e * e; bias += -e;
    if (actual[i] > 0) ape += Math.abs(e) / actual[i];
    sst += (actual[i] - mA) ** 2;
  }
  return {
    n,
    mae: ae / n,
    rmse: Math.sqrt(se / n),
    mape: (ape / n) * 100,
    r2: sst > 0 ? 1 - se / sst : 0,
    bias: bias / n
  };
}

module.exports = { GradientBoostingRegressor, regressionMetrics, mulberry32, mean, std, quantile };
