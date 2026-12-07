# Flow//Lab — Traffic Dynamics Console

Full-stack capstone project: discrete-time traffic flow modelling with ARX
difference equations, the Z-transform, pole/zero stability analysis, and
short-horizon forecasting on the real **Metro Interstate Traffic Volume**
dataset (I-94, 2012–2018).

- **Frontend:** React 18 + Vite + TypeScript + Tailwind + Recharts + KaTeX
- **Backend:** FastAPI + NumPy/SciPy/statsmodels + pandas
- **Database:** Supabase PostgreSQL in production; SQLite fallback for
  credential-free local development

---

## 1. Dataset

`backend/data/Metro_Interstate_Traffic_Volume.csv` (or the project-root copy)
contains 48,204 raw rows. The ingestion script:

1. Parses `date_time` (ISO or day-first), sorts, and de-duplicates by timestamp
   → **40,575 unique hourly rows**.
2. Interpolates the 10 impossible `temp <= 100 K` readings and repairs the one
   `rain_1h = 9831.3` outlier (replaced with the non-zero median).
3. Creates `is_holiday` and a bounded composite exogenous factor from
   temperature, rain, snow, cloud cover, and holiday flags.
4. Derives density from flow with a BPR speed curve and a 7,280 vph capacity.
5. Upserts the `I-94 Westbound (Metro Interstate)` segment (`I-94-W`) and loads
   readings in **1,000-row batches** (idempotent on `(segment_id, time_step_k)`).
6. Prints the verified row count; it should equal **40,575**.

Once ingested, the console simulator may append new observations to `I-94-W` but
will refuse to replace the corridor history (HTTP 409). Re-run
`python backend/ingest_dataset.py --reset` to rebuild it from the CSV.

---

## 2. Supabase setup

1. Create a Supabase project.
2. Open **SQL Editor** and run `supabase/schema.sql` (safe to re-run).
3. Copy the project URL and keys:
   - Frontend: `VITE_SUPABASE_URL` + `VITE_SUPABASE_PUBLISHABLE_KEY`
     (legacy `VITE_SUPABASE_ANON_KEY` also works). The anon/publishable key is
     read-only under RLS.
   - Backend: `SUPABASE_URL` + `SUPABASE_SECRET_KEY`
     (legacy `SUPABASE_SERVICE_KEY` also works). **Never expose this key to the
     browser.**

Create `backend/.env` from `backend/.env.example` and
`frontend/.env` from `frontend/.env.example`.

For bulk ingestion through a direct PostgreSQL connection, also set
`DATABASE_URL` in `backend/.env`. The script then uses `COPY` instead of
PostgREST. Without `DATABASE_URL` it still works through the service-role
REST adapter in 1,000-row batches.

---

## 3. Install

```powershell
# Backend
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt

# Frontend
cd ..\frontend
npm install
```

---

## 4. Ingest the real dataset

```powershell
cd backend
python ingest_dataset.py --reset
```

Expected tail:

```text
Cleaned dataset: 40,575 unique hourly rows (2012-10-02 ... to 2018-09-30 ...)
...
Verified count in traffic_readings for I-94-W: 40,575
```

Re-running without `--reset` is idempotent and inserts no duplicates.

To confirm in Supabase:

```sql
select count(*) from public.traffic_readings;
-- 40575
```

---

## 5. Run

```powershell
# Terminal 1 — API
cd backend
.\.venv\Scripts\Activate.ps1
uvicorn main:app --reload --port 8000

# Terminal 2 — console
cd frontend
npm run dev
```

Open <http://localhost:5173>. FastAPI docs: <http://localhost:8000/docs>.

---

## 6. Full-dataset training

The training pipeline:

- Reindexes every observation onto a uniform hourly grid.
- Interpolates gaps ≤ 6 hours; longer outages split the series into independent
  contiguous blocks so AR lags never cross a missing day or multi-month gap.
- Estimates **one** ARX model per method on the whole 80% chronological training
  prefix with OLS, Yule-Walker, or RLS.
- Supports user-selectable `(n, m)`; defaults to `(24, 3)` or `(2, 2)`, and can
  force a 24-hour seasonal lag.
- Computes validation MAE / RMSE / MAPE / R² with genuine multi-step forecasts on
  the last 20% of the timeline.
- Computes symbolic `H(z)`, poles/zeros via `scipy.signal.tf2zpk`, and the BIBO
  check `max |p_i| < 1`.
- Writes a `prediction_runs` record and WARNING (≥ 85% of capacity) or CRITICAL
  (≥ 95%) alerts.

PowerShell verification:

```powershell
$body = @{
  order_n = 24
  order_m = 3
  estimation_method = "OLS"
  seasonal_lag = 24
  horizon = 24
  write_alerts = $true
} | ConvertTo-Json

Invoke-RestMethod -Method Post `
  -Uri http://localhost:8000/api/train `
  -ContentType application/json `
  -Body $body |
  Select-Object row_count,
    @{n='mae';e={$_.validation.metrics.mae}},
    @{n='rmse';e={$_.validation.metrics.rmse}},
    @{n='mape';e={$_.validation.metrics.mape}},
    @{n='r2';e={$_.validation.metrics.r_squared}},
    @{n='stable';e={$_.stability.is_stable}},
    @{n='maxPole';e={$_.stability.max_pole_magnitude}},
    @{n='blocks';e={$_.prepared.blocks}}
```

Expected on the real dataset (OLS, n=24, m=3, 24-hour seasonal lag):

```text
row_count : 40575
mae       : ~605.5 vph
rmse      : ~935.6 vph
mape      : ~36.7 %
r2        : ~0.776
stable    : True
maxPole   : ~0.997
blocks    : 77
```

The **Z-Transform Workbench** exposes the same fit through the UI, with
`(24,3)` and `(2,2)` presets, a 24-hour seasonal toggle, coefficient tables,
holdout metrics, and the pole–zero map.

---

## 7. Date ranges and pagination

The **Data preprocessing** view offers `Last 7 days`, `Last 30 days`,
`Last 90 days`, and `Custom month` (2012–2018). Both the chart and the table are
range-limited server-side; the chart is downsampled to ≤ 400 SVG points and the
table paginates 40 rows at a time. Overview charts use three fixed step counts
(48/96/192 discrete samples) whose labels scale with the corridor cadence —
12/24/48 hours for the 15-minute demo feeds and 48/96/192 hours for the hourly
Metro Interstate dataset — so the browser never renders the full 40,575-point
series.

---

## 8. Useful endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Mode and store diagnostics |
| `GET` | `/api/segments` | Corridors with latest telemetry |
| `GET` | `/api/segments/{id}/readings?start=&end=&limit=&offset=` | Paged, date-filtered readings |
| `POST` | `/api/segments/{id}/preprocess?start=&end=` | Cleaning/preview for a date range |
| `POST` | `/api/segments/{id}/models` | Fit and save an ARX model |
| `POST` | `/api/train` | Full-dataset gap-aware training |
| `POST` | `/api/models/{id}/predict` | Holdout evaluation + future horizon |
| `POST` | `/api/models/{id}/recalibrate` | Re-fit an existing configuration |
| `GET` | `/api/alerts` | Congestion threshold alerts |

---

## 9. Tests and build

```powershell
cd backend
.\.venv\Scripts\python -m pytest -q

cd ..\frontend
npm run build
```

The backend test suite covers the math engine; the frontend build runs
`tsc --noEmit` followed by the Vite production bundle.

---

## 10. Production Deployment (Vercel + Render + Supabase)

Because the Python scientific stack (`numpy`, `scipy`, `pandas`, `statsmodels`,
`sympy`) exceeds Vercel's 250 MB serverless bundle limit, deploy the Vite
frontend to **Vercel** and the FastAPI backend to **Render** (or any Docker
host using `backend/Dockerfile`):

1. **Supabase:** Run `supabase/schema.sql` and ingest the dataset once from your
   machine using `python backend/ingest_dataset.py --reset` with `SUPABASE_URL`
   and `SUPABASE_SECRET_KEY` (or `DATABASE_URL`).
2. **Backend (Render):** Connect the repository (uses `render.yaml`). Set
   `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. `CORS_ORIGIN_REGEX` defaults to
   `https://.*\.vercel\.app` so Vercel production and preview URLs work out of
   the box.
3. **Frontend (Vercel):** Import the repository in Vercel (works with either the
   repo root via `vercel.json` or `frontend/` via `frontend/vercel.json`) and
   set:
   - `VITE_API_URL` = your deployed FastAPI URL (e.g. `https://flowlab-traffic-api.onrender.com`)
   - `VITE_SUPABASE_URL` = your Supabase project URL
   - `VITE_SUPABASE_PUBLISHABLE_KEY` = your Supabase publishable/anon key
