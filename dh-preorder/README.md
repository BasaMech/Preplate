# 🍽️ DH Pre-order — order ahead, cook the right amount, waste less

A working web app for a school dining hall (DH). Students pre-order their meal **before** walking to the
hall, get a **collection token** (code + QR), and the kitchen receives an **AI prep sheet** telling it exactly
how many portions of each dish to cook. Leftovers are weighed after service and fed back into the model, so
the forecast keeps improving.

Everything runs locally with **zero dependencies** — just Node.js. No npm install, no database server,
no external libraries, no CDN, no student data leaving the school.

```bash
node server.js            # → http://localhost:8080
```

---

## The five screens

| Screen | Who uses it | What it does |
|---|---|---|
| 🍽️ **Pre-order** | Student | Pick a date (today + 7 days) and a meal, choose one item per menu group, confirm before the cut-off. |
| 🎟️ **My tokens** | Student | Every token with its QR, status (booked / collected / cancelled) and a cancel button. |
| 👨‍🍳 **Kitchen** | Chef | Per-meal prep sheet: plates to cook, portions and kg per dish, cost, expected waste, and *why* the AI chose that number. Send to chef, print, download. |
| 📲 **Counter** | Server | Scan or type a token → verify → serve. One token = one plate; re-use and wrong-day tokens are refused. |
| 📈 **Waste & AI** | Head / matron / project write-up | Waste trend vs pre-order adoption, 7-day forecast, full model card with accuracy and feature importances, CSV exports. |

### The student flow, end to end
1. Sign in with a student ID (demo roll of 1 400 students; swap for your school login).
2. Choose **date + meal**. The cut-off is shown live (e.g. lunch orders close 2 h before service).
3. Pick one starch, one main, one vegetable, optional fruit. Popular items show how many classmates ordered them.
4. **Confirm** → token `DH-7K3QX2` plus a QR code that encodes `DH1|token|date|meal|studentId`.
5. At the counter the QR is scanned (a USB/Bluetooth scanner just types it into the box) → **Serve this plate**.
6. Cancelling before cut-off immediately reduces the kitchen's number — that is the waste saving.

---

## How the AI actually works

Two **gradient-boosted regression tree** models, written from scratch in `src/ml.js`
(CART split search, squared-error boosting, shrinkage, row subsampling, gain-based importances).
Boosted trees suit this problem: demand is driven by interacting, non-linear signals
("Friday + dinner + exam week" behaves nothing like "Friday + dinner"), they train on a few hundred
rows in milliseconds, and they can explain themselves.

**Model A — turnout.** Predicts total plates for a date + meal from calendar, weather and lag features.
Used for planning days ahead, before the order book has filled (i.e. procurement).

**Model B — walk-in ratio.** Predicts how many students arrive *without* a token, expressed as
walk-ins **per pre-order token**. It learns only the *correction* to the bookkeeping identity
`(1 − adoption) / adoption`, which is a small, well-behaved number — far easier and more accurate
than predicting raw counts.

**Features** (per date + meal): meal, weekday, temperature, rainfall, exam week, holiday/break,
school event, week of term, last week's same meal, 14-day and 28-day averages, same-weekday 4-week
average, momentum, level shift, pre-order adoption, order-book size, 14-day walk-in ratio.

**From forecast to a cooking number**

```
expected final tokens = tokens now ÷ booking-curve share for that lead time
expected plates       = final tokens × (1 − no-show rate) + walk-in ratio × final tokens

per menu item:
  demand      = projected tokens for that item × (1 − no-show) + walk-ins × item share
  safety      = z × σ        (σ² = binomial item choice + model error + no-show variance)
  COOK        = max(tokens already issued, ceil(demand + safety))
```

`z = 1.645` at the default **95 % service level** — the kitchen should run short fewer than 1 service in 20.
**Every token already issued is always covered**, whatever the model says. Item shares come from a
recency-weighted 28-day history of what students actually chose.

**Honest validation.** The most recent 3 weeks are held out; models are trained only on the earlier
period, scored against the school's old rule ("same weekday last week + 18 % buffer"), then refitted on
all data for production. Typical sample-data results (they change slightly with the seed date):

| Model | AI error (MAE) | Old rule error | R² | MAPE |
|---|---|---|---|---|
| Turnout | ~30 plates | ~66 plates | 0.95+ | ~3 % |
| Walk-ins | ~23 students | ~27 students | 0.8+ | — |

The **Waste & AI** screen shows these numbers live, plus a scatter of predicted vs actual for every
held-out service, so nothing is hidden.

**What the AI can and cannot fix.** It removes *over-production* (food cooked and never served).
*Plate waste* (what students leave on the plate) is reported separately — that needs portion choice
and feedback, not forecasting. Both are shown per item in the chef's table.

---

## The data you must keep collecting

One row per **date + meal** (this is exactly what `data/db.json` and the CSV export contain):

| Field | Why it matters |
|---|---|
| `date`, `meal`, menu offered | the basic key |
| `preorders`, `noShows`, `walkins`, `diners` | separates booked demand from guesswork |
| per item: `prepared`, `served`, `unserved` | over-production, item by item |
| per item: `plateKg`, `wasteKg` | weighed leftovers after service |
| `temp`, `rain`, `exam`, `holiday`, `event`, `adoption` | the context that explains the swings |

Press **Close service** on the Kitchen screen after each meal, type the plates served and the kilograms
weighed, and the record is appended and the model retrains immediately. Thirty seconds of work per service.

> ⚠️ **The bundled data is synthetic** — one 140-day term generated by `src/data.js`, including a
> mid-term break, three exam weeks, sports/cultural days, a rainy season and a pre-order rollout from
> 12 % to 75 % adoption. It shows waste per student falling ~27 % as adoption rises (r ≈ −0.55).
> Collect **3–4 weeks of your own records** before trusting any number for purchasing.

---

## Make it your school's app

Everything is in **`config.json`**:

- `schoolName`, `hallName`, `currency`, `studentsOnCampus`, `chefContact`
- `meals[]` — names, serving windows, `cutoffMinutes`, expected head-count
- `items{}` — every dish: portion grams, cost per portion, popularity, plate-waste rate
- `menuCycle[]` — the 7-day rotation, per meal, per menu group
- `bookingCurve` — what share of the final order book has arrived 3/2/1/0 days ahead
- `serviceLevel` — 0.95 default; raise to 0.98 if running out is unacceptable
- `calendar` — breaks, exam weeks, events. The demo uses **day offsets from today** so it always looks
  current; replace them with fixed dates (`from`/`to`/`date`) for your real calendar.
- `demoMode` — `true` lets you book after cut-off and serve outside the window so you can explore.
  **Set to `false` for real use.**

Then: `node scripts/reseed.js` to rebuild the sample term, or delete `data/db.json` and start clean.

---

## Files

```
server.js            HTTP server, REST API, token lifecycle, cut-off scheduler
config.json          school, meals, menu, costs, calendar  ← edit this
src/ml.js            gradient boosting + metrics (from scratch)
src/forecast.js      features, training, prep-plan maths, analytics
src/data.js          sample-term generator + JSON persistence
src/qr.js            QR encoder (byte mode, ECC M, Reed–Solomon) — verified against a real decoder
public/              index.html, styles.css, app.js, charts.js (inline SVG charts)
scripts/selftest.js  data + model sanity checks       → node scripts/selftest.js
scripts/apitest.mjs  end-to-end API checks            → node scripts/apitest.mjs
scripts/reseed.js    rebuild sample data
data/db.json         the store (history, students, orders, outbox, activity)
data/outbox/*.txt    every prep sheet that was sent
```

### API

| Endpoint | Purpose |
|---|---|
| `GET /api/bootstrap` | config, dates, meals, roll |
| `GET /api/menu?date&meal&studentId` | menu, cut-off, popularity, existing token |
| `POST /api/orders` | create pre-order → token + QR |
| `POST /api/orders/cancel` | cancel before cut-off |
| `GET /api/token/:token` | look up a token |
| `POST /api/collect` | verify + redeem (accepts a raw code or a scanned QR payload) |
| `GET /api/chef/plan?date` | the three prep plans |
| `POST /api/chef/send` | dispatch prep sheet to the chef |
| `POST /api/chef/actual` | close a service → new training row → retrain |
| `GET /api/analytics`, `/api/model`, `/api/forecast` | trend, model card, 7-day forecast |
| `GET /api/export/history.csv`, `/items.csv`, `/prepsheet` | exports |

Prep sheets are dispatched **automatically at each meal's cut-off** (see `autoDispatch` in `server.js`),
written to `data/outbox/`, and shown in the chef's inbox. Point `chefContact` at a real email or
WhatsApp webhook to deliver them off-app.

---

## Before going live with real students

- [ ] **Authentication** — the demo sign-in is a name picker. Wire up school SSO / student IDs.
- [ ] **HTTPS** and a proper database (Postgres/SQLite) instead of the JSON file.
- [ ] **Real delivery** — email/WhatsApp/SMS for prep sheets and token reminders.
- [ ] **Set `demoMode: false`** so cut-offs and service windows are enforced.
- [ ] **Privacy** — tokens carry a student ID; keep the server on school infrastructure, publish a
      retention policy, and get the usual parental consent for minors' data.
- [ ] **Scale the counter** — one scanner per serving line; tokens are single-use and validated server-side.
- [ ] **Fallback** — keep a printed list of tokens for the day in case the network drops.

### Ideas next
Portion-size choice (small/regular) to attack plate waste · dietary tags and allergen filtering ·
"sell-out" alerts when a dish is nearly gone · a waste leaderboard by house · parent pre-ordering for
day scholars · photo of the day's menu.

---

## Tests

```bash
node scripts/selftest.js     # data generation, model accuracy vs benchmark, prep-plan invariants, QR
node server.js &             # then, in another terminal:
node scripts/apitest.mjs     # 30 end-to-end checks: ordering, validation, tokens, kitchen, exports
```
