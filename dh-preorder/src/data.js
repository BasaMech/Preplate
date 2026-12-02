'use strict';
/**
 * data.js — sample-data generator + tiny JSON persistence layer.
 *
 * Generates one school term of realistic dining-hall history: for every date and
 * every meal we store the context (weekday, weather, exams, holidays, events),
 * how many students pre-ordered, how many actually ate, what the kitchen
 * prepared, and the waste that came back — per menu item.
 *
 * The story baked into the sample data: the pre-order app was introduced ~4 months
 * ago, adoption grew from ~12% to ~75%, and over-production waste fell with it.
 * That is exactly the signal the forecasting model learns.
 */
const fs = require('fs');
const path = require('path');
const { mulberry32, mean } = require('./ml');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

const HISTORY_DAYS = 140;           // ~20 weeks of service history
const MEAL_CODES = CONFIG.meals.map((m) => m.code);
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* ------------------------------------------------------------- date helpers */
const iso = (d) => d.toISOString().slice(0, 10);
function parseISO(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function addDays(s, n) { const d = parseISO(s); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
const dowOf = (s) => parseISO(s).getUTCDay();
const dayName = (s) => DOW[dowOf(s)];
const between = (s, a, b) => s >= a && s <= b;

/**
 * The demo calendar is expressed as offsets from "today" so the sample term is
 * always current whenever the app is started.  A real school pins absolute
 * dates instead (from / to / date), which take precedence.
 */
let ANCHOR = null;
let CAL = null;
function setAnchor(todayStr) {
  if (ANCHOR === todayStr && CAL) return CAL;
  ANCHOR = todayStr;
  const c = CONFIG.calendar || {};
  const abs = (offset) => addDays(todayStr, offset);
  CAL = {
    termStart: c.termStart || abs(c.termStartOffsetDays ?? -140),
    breaks: (c.breaks || []).map((b) => ({ from: b.from || abs(b.fromOffset), to: b.to || abs(b.toOffset), label: b.label })),
    examWeeks: (c.examWeeks || []).map((e) => ({ from: e.from || abs(e.fromOffset), to: e.to || abs(e.toOffset) })),
    events: (c.events || []).map((e) => ({ date: e.date || abs(e.offset), label: e.label }))
  };
  return CAL;
}

function calendarFor(dateStr) {
  const cal = CAL || setAnchor(ANCHOR || iso(new Date()));
  const brk = cal.breaks.find((b) => between(dateStr, b.from, b.to));
  const exam = cal.examWeeks.some((e) => between(dateStr, e.from, e.to));
  const evt = cal.events.find((e) => e.date === dateStr);
  const weekOfTerm = Math.max(1, Math.floor((parseISO(dateStr) - parseISO(cal.termStart)) / (7 * 864e5)) + 1);
  return { holiday: brk ? 1 : 0, holidayLabel: brk ? brk.label : null,
           exam: exam ? 1 : 0, event: evt ? 1 : 0, eventLabel: evt ? evt.label : null, weekOfTerm };
}

function menuFor(dateStr, mealCode) {
  const day = CONFIG.menuCycle[dowOf(dateStr)];
  const groups = CONFIG.meals.find((m) => m.code === mealCode).groups;
  const avail = day[mealCode] || {};
  return groups.map((g) => ({
    key: g.key, label: g.label, required: !!g.required,
    items: (avail[g.key] || []).map((id) => ({ id, ...CONFIG.items[id] }))
  }));
}
const flatMenu = (dateStr, mealCode) => menuFor(dateStr, mealCode).flatMap((g) => g.items.map((i) => i.id));

/* ------------------------------------------------------- generative process */
// weekday multipliers per meal (Fri/Sat dinners are quiet: exeat weekends)
const DOW_FACTOR = {
  BREAKFAST: [0.62, 1.06, 1.02, 1.00, 1.01, 0.98, 0.72],
  LUNCH:     [0.70, 1.04, 1.03, 1.02, 1.05, 1.00, 0.74],
  DINNER:    [0.95, 1.03, 1.01, 1.02, 1.00, 0.66, 0.60]
};

function weatherFor(dateStr, rng) {
  const doy = Math.floor((parseISO(dateStr) - parseISO(dateStr.slice(0, 4) + '-01-01')) / 864e5);
  const seasonal = 24 + 3.2 * Math.sin((doy / 365) * 2 * Math.PI - 1.1);
  const temp = +(seasonal + (rng() - 0.5) * 4).toFixed(1);
  // rains build through the year: ~22% of days in July rising to ~48% in November
  const pRain = 0.20 + 0.28 * (0.5 + 0.5 * Math.sin((doy / 365) * 2 * Math.PI - 2.2));
  const rain = +(rng() < pRain ? rng() * 22 : 0).toFixed(1);
  return { temp, rain };
}

function itemShares(dateStr, mealCode, rng, jitter = 0.12) {
  const groups = menuFor(dateStr, mealCode);
  const shares = {};
  for (const g of groups) {
    if (!g.items.length) continue;
    // softmax-ish weighting on popularity; optional groups only taken by ~55%
    const weights = g.items.map((it) => Math.pow(it.popularity, 2.1) * (1 + (rng() - 0.5) * jitter * 2));
    const tot = weights.reduce((s, v) => s + v, 0);
    const takeRate = g.required ? 1 : 0.55;
    g.items.forEach((it, i) => { shares[it.id] = (weights[i] / tot) * takeRate; });
  }
  return shares;
}

function adoptionAt(dayIndex) { // sigmoid rollout of the pre-order app
  return +(0.12 + 0.64 / (1 + Math.exp(-(dayIndex - 42) / 16))).toFixed(4);
}

function generateHistory(todayStr, seed = 20261121) {
  setAnchor(todayStr);
  const rng = mulberry32(seed);
  const records = [];
  const start = addDays(todayStr, -HISTORY_DAYS);
  const sharesHistory = [];

  for (let d = 0; d < HISTORY_DAYS; d++) {
    const date = addDays(start, d);
    const cal = calendarFor(date);
    const weather = weatherFor(date, rng);
    const adoption = adoptionAt(d);

    for (const meal of CONFIG.meals) {
      const code = meal.code;
      const dow = dowOf(date);
      let expected = meal.baseDiners * DOW_FACTOR[code][dow];
      if (cal.holiday) expected *= 0.22;
      if (cal.exam) expected *= code === 'DINNER' ? 1.06 : code === 'LUNCH' ? 0.93 : 1.02;
      if (cal.event) expected *= code === 'BREAKFAST' ? 1.12 : 1.08;
      expected *= 1 + (weather.rain > 8 ? 0.035 : 0) - (weather.temp > 28 ? 0.03 : 0);
      expected *= 1 + (rng() - 0.5) * 0.07;                     // day-to-day noise
      const diners = Math.max(20, Math.round(expected));

      const preorders = Math.round(diners * adoption * (0.95 + rng() * 0.07));
      const noShowRate = 0.03 + rng() * 0.035;
      const noShows = Math.round(preorders * noShowRate);
      const walkins = Math.max(0, diners - (preorders - noShows));

      // --- what the kitchen ACTUALLY did (the "old way"):
      // early on: last week's head-count + fat 18% buffer.
      // as pre-orders grew: pre-orders + trailing walk-ins + shrinking buffer.
      const prev = records.filter((r) => r.date === addDays(date, -7) && r.meal === code)[0];
      // chef's walk-in estimate = same meal AND same weekday, last 4 occurrences
      const trailingWalk = records.filter((r) => r.meal === code && r.dow === dow).slice(-4);
      const avgWalk = trailingWalk.length ? mean(trailingWalk.map((r) => r.walkins)) : walkins;
      const buffer = 1.20 - 0.12 * adoption;
      const BREAK = 0.22;
      const fullCampus = (r) => (r.holiday ? 1 / BREAK : 1);
      const avgWalkNorm = trailingWalk.length
        ? mean(trailingWalk.map((r) => r.walkins * fullCampus(r))) : walkins;
      // reference head-count normalised to a full campus, then scaled back for breaks
      const refNormal = prev ? prev.diners * fullCampus(prev) : diners / (cal.holiday ? BREAK : 1);
      const target = refNormal * (cal.holiday ? BREAK : 1) * (1.18 - 0.10 * adoption);
      const preparedTotal = Math.round(Math.max(
        preorders + avgWalkNorm * (cal.holiday ? BREAK : 1) * buffer, target));

      const shares = itemShares(date, code, rng);
      // chef's estimate of item mix = trailing 14-day average share (imperfect)
      const recent = sharesHistory.filter((s) => s.meal === code).slice(-14);
      const items = [];
      for (const id of flatMenu(date, code)) {
        const meta = CONFIG.items[id];
        const actualShare = shares[id] ?? 0.2;
        const estShare = recent.length
          ? mean(recent.map((r) => r.shares[id] ?? actualShare))
          : actualShare;
        const served = Math.round(diners * actualShare);
        const prepared = Math.max(Math.round(preparedTotal * estShare), Math.round(served * 0.85));
        const unserved = Math.max(0, prepared - served);
        const plate = served * meta.plateWaste * (0.85 + rng() * 0.3);
        const wasteKg = +(((unserved + plate) * meta.portionG) / 1000).toFixed(2);
        items.push({ id, name: meta.name, prepared, served,
                     unserved, plateKg: +((plate * meta.portionG) / 1000).toFixed(2), wasteKg });
      }
      sharesHistory.push({ meal: code, shares });

      records.push({
        date, meal: code, dow, ...cal, ...weather, adoption,
        preorders, noShows, walkins, diners,
        prepared: items.reduce((s, i) => s + i.prepared, 0),
        servedPortions: items.reduce((s, i) => s + i.served, 0),
        wasteKg: +items.reduce((s, i) => s + i.wasteKg, 0).toFixed(2),
        wasteCost: +items.reduce((s, i) => s + i.wasteKg * (CONFIG.items[i.id].cost / (CONFIG.items[i.id].portionG / 1000)), 0).toFixed(0),
        items, source: 'sample'
      });
    }
  }
  return records;
}

/* --------------------------------------------------------- sample students */
const FIRST = ['Amina', 'Brian', 'Cynthia', 'Daniel', 'Esther', 'Felix', 'Grace', 'Hassan', 'Irene', 'Joseph',
  'Kevin', 'Linet', 'Mercy', 'Nathan', 'Olivia', 'Peter', 'Quinter', 'Rashid', 'Sarah', 'Thomas',
  'Umi', 'Victor', 'Wanjiru', 'Xavier', 'Yusuf', 'Zawadi'];
const LAST = ['Otieno', 'Mwangi', 'Achieng', 'Kiprop', 'Njoroge', 'Hassan', 'Wekesa', 'Cherono', 'Odhiambo',
  'Kamau', 'Mutiso', 'Barasa', 'Nyambura', 'Ochieng', 'Sifuna', 'Korir'];

function generateStudents(todayStr, seed = 7) {
  const rng = mulberry32(seed);
  const students = [];
  const roll = CONFIG.studentsOnCampus;
  const used = new Set();
  for (let i = 0; i < roll; i++) {
    let name;
    do {
      const f = FIRST[Math.floor(rng() * FIRST.length)];
      const l = LAST[Math.floor(rng() * LAST.length)];
      name = rng() < 0.35 ? `${f} ${String.fromCharCode(65 + Math.floor(rng() * 26))}. ${l}` : `${f} ${l}`;
    } while (used.has(name));
    used.add(name);
    students.push({
      id: `STU-${1000 + i}`, name,
      form: `${1 + Math.floor(rng() * 4)}${['North', 'South', 'East', 'West'][Math.floor(rng() * 4)]}`,
      house: ['Simba', 'Chui', 'Twiga', 'Kifaru'][Math.floor(rng() * 4)],
      diet: rng() < 0.15 ? 'Vegetarian' : 'Standard'
    });
  }
  // a few live pre-orders for today's remaining meals + tomorrow, so the chef
  // dashboard and the counter kiosk are not empty on first run
  return students;
}

function seedOrders(students, history, todayStr, seed = 99) {
  const rng = mulberry32(seed);
  const orders = [];
  const dates = [todayStr, addDays(todayStr, 1), addDays(todayStr, 2)];
  const latestAdoption = history[history.length - 1].adoption;
  let n = 0;
  for (const date of dates) {
    const cal = calendarFor(date);
    for (const meal of CONFIG.meals) {
      // same weekday, last 4 occurrences — weekends are much quieter than weekdays
      const hist = history.filter((h) => h.meal === meal.code && h.dow === dowOf(date)).slice(-4);
      const expectedDiners = Math.round(mean(hist.map((h) => h.diners)) * (cal.holiday ? 0.25 : 1) * (cal.event ? 1.08 : 1));
      const lead = dates.indexOf(date);
      const curve = lead === 0 ? CONFIG.bookingCurve['0'] : CONFIG.bookingCurve[String(Math.min(3, lead))];
      const target = Math.round(expectedDiners * latestAdoption * curve);
      const shares = itemShares(date, meal.code, rng, 0.05);
      // pick items proportionally to share for each synthetic order
      const groups = menuFor(date, meal.code);
      // one token per student per service — same rule the app enforces
      const pool = students.map((_, i) => i);
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      for (let k = 0; k < Math.min(target, pool.length); k++) {
        const picks = [];
        for (const g of groups) {
          if (!g.items.length) continue;
          const weights = g.items.map((it) => shares[it.id] ?? 0.1);
          const tot = weights.reduce((s, v) => s + v, 0);
          let r = rng() * tot, chosen = g.items[0].id;
          for (let i = 0; i < g.items.length; i++) { r -= weights[i]; if (r <= 0) { chosen = g.items[i].id; break; } }
          if (g.required || rng() < 0.55) picks.push(chosen);
        }
        const st = students[pool[k]];
        const collected = date === todayStr && rng() < 0.35;
        orders.push({
          token: makeToken(rng), studentId: st.id, studentName: st.name, form: st.form,
          date, meal: meal.code, items: picks,
          createdAt: new Date(Date.now() - Math.floor(rng() * 36) * 3600e3).toISOString(),
          status: collected ? 'COLLECTED' : 'BOOKED',
          collectedAt: collected ? new Date(Date.now() - Math.floor(rng() * 5) * 3600e3).toISOString() : null,
          source: 'sample'
        });
        n++;
      }
    }
  }
  return orders;
}

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 confusion
function makeToken(rng = Math.random) {
  let s = '';
  for (let i = 0; i < 6; i++) s += TOKEN_ALPHABET[Math.floor(rng() * TOKEN_ALPHABET.length)];
  return `DH-${s}`;
}

/* ------------------------------------------------------------- persistence */
function ensureDir() { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); }

function freshDB(todayStr) {
  setAnchor(todayStr);
  const history = generateHistory(todayStr);
  const students = generateStudents(todayStr);
  const orders = seedOrders(students, history, todayStr);
  return {
    version: 1, seededAt: new Date().toISOString(), today: todayStr,
    history, students, orders,
    outbox: [],
    activity: [{ at: new Date().toISOString(), kind: 'SYSTEM',
                 text: `Sample term loaded: ${history.length} meal services, ${orders.length} pre-orders.` }]
  };
}

function load(todayStr) {
  setAnchor(todayStr);
  ensureDir();
  if (fs.existsSync(DB_FILE)) {
    try {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (db && db.version === 1 && Array.isArray(db.history)) return db;
    } catch (e) { console.error('[data] corrupt db, reseeding:', e.message); }
  }
  const db = freshDB(todayStr);
  save(db);
  return db;
}

let writeTimer = null;
function save(db) {
  ensureDir();
  fs.writeFileSync(DB_FILE, JSON.stringify(db));
}
function saveDebounced(db) {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => save(db), 250);
}

module.exports = {
  CONFIG, MEAL_CODES, DOW, HISTORY_DAYS, DB_FILE,
  iso, parseISO, addDays, dowOf, dayName, calendarFor, menuFor, flatMenu, setAnchor,
  itemShares, adoptionAt, generateHistory, generateStudents, makeToken,
  load, save, saveDebounced, freshDB, TOKEN_ALPHABET
};
