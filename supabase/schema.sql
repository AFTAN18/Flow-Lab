-- ============================================================================
-- Traffic Flow Prediction Using Difference Equations and Z-Transforms
-- Supabase / PostgreSQL schema
-- Apply in Supabase SQL Editor or with `supabase db push`.
-- ============================================================================

create extension if not exists pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Road segments
-- ----------------------------------------------------------------------------
create table if not exists public.road_segments (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    corridor_code text not null unique,
    lane_count integer not null check (lane_count > 0 and lane_count <= 16),
    capacity_vph integer not null check (capacity_vph > 0),
    created_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 2. Discrete-time traffic readings
-- ----------------------------------------------------------------------------
create table if not exists public.traffic_readings (
    id uuid primary key default gen_random_uuid(),
    segment_id uuid not null references public.road_segments(id) on delete cascade,
    timestamp timestamptz not null,
    time_step_k integer not null check (time_step_k >= 0),
    vehicle_count integer not null check (vehicle_count >= 0),
    density_vpkm double precision not null check (density_vpkm >= 0),
    flow_rate_vph double precision not null check (flow_rate_vph >= 0),
    external_factor double precision not null default 1.0 check (external_factor > 0),
    is_cleaned boolean not null default false,
    constraint traffic_readings_segment_step_unique unique (segment_id, time_step_k)
);

create index if not exists traffic_readings_segment_time_idx
    on public.traffic_readings (segment_id, timestamp desc);
create index if not exists traffic_readings_segment_timestamp_idx
    on public.traffic_readings (segment_id, timestamp);
create index if not exists traffic_readings_segment_clean_idx
    on public.traffic_readings (segment_id, is_cleaned);

-- ----------------------------------------------------------------------------
-- 3. Fitted model configurations
-- ----------------------------------------------------------------------------
create table if not exists public.model_configs (
    id uuid primary key default gen_random_uuid(),
    segment_id uuid not null references public.road_segments(id) on delete cascade,
    order_n integer not null check (order_n >= 0 and order_n <= 48),
    order_m integer not null check (order_m >= 0 and order_m <= 12),
    estimation_method text not null check (estimation_method in ('OLS', 'Yule-Walker', 'RLS')),
    a_coeffs jsonb not null default '[]'::jsonb,
    b_coeffs jsonb not null default '[]'::jsonb,
    transfer_function_latex text not null,
    is_stable boolean not null,
    fit_metrics jsonb,
    validation_metrics jsonb,
    training_points integer,
    validation_points integer,
    mean_flow_vph double precision,
    created_at timestamptz not null default now(),
    constraint model_configs_order_check check (order_n > 0 or order_m > 0)
);

create index if not exists model_configs_segment_created_idx
    on public.model_configs (segment_id, created_at desc);

-- Existing projects created before the full-dataset ARX(24,3) upgrade keep the
-- old 0..12 / 0..8 order bounds. Widen them in place so re-applying this file
-- is a safe migration rather than a destructive recreate.
alter table public.model_configs drop constraint if exists model_configs_order_n_check;
alter table public.model_configs drop constraint if exists model_configs_order_m_check;
alter table public.model_configs drop constraint if exists model_configs_order_check;
alter table public.model_configs
    add constraint model_configs_order_check
    check (
        order_n >= 0 and order_n <= 48
        and order_m >= 0 and order_m <= 12
        and (order_n > 0 or order_m > 0)
    );

-- Persist identification and holdout quality alongside each model so the
-- workbench can render metrics after a reload (not only in the fit response).
alter table public.model_configs add column if not exists fit_metrics jsonb;
alter table public.model_configs add column if not exists validation_metrics jsonb;
alter table public.model_configs add column if not exists training_points integer;
alter table public.model_configs add column if not exists validation_points integer;
alter table public.model_configs add column if not exists mean_flow_vph double precision;

-- ----------------------------------------------------------------------------
-- 4. Prediction runs / validation metrics
-- ----------------------------------------------------------------------------
create table if not exists public.prediction_runs (
    id uuid primary key default gen_random_uuid(),
    model_id uuid not null references public.model_configs(id) on delete cascade,
    segment_id uuid not null references public.road_segments(id) on delete cascade,
    horizon_steps integer not null check (horizon_steps > 0),
    actual_values jsonb not null default '[]'::jsonb,
    predicted_values jsonb not null default '[]'::jsonb,
    mae double precision,
    rmse double precision,
    mape double precision,
    r_squared double precision,
    created_at timestamptz not null default now()
);

create index if not exists prediction_runs_segment_created_idx
    on public.prediction_runs (segment_id, created_at desc);
create index if not exists prediction_runs_model_idx
    on public.prediction_runs (model_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 5. Congestion alerts
-- ----------------------------------------------------------------------------
create table if not exists public.congestion_alerts (
    id uuid primary key default gen_random_uuid(),
    segment_id uuid not null references public.road_segments(id) on delete cascade,
    predicted_step_k integer not null check (predicted_step_k >= 0),
    severity text not null check (severity in ('WARNING', 'CRITICAL')),
    predicted_flow double precision not null check (predicted_flow >= 0),
    message text not null,
    acknowledged boolean not null default false,
    created_at timestamptz not null default now()
);

create index if not exists congestion_alerts_active_idx
    on public.congestion_alerts (segment_id, acknowledged, created_at desc);

-- Prevent duplicate active alerts for the same forecast step.
create unique index if not exists congestion_alerts_active_step_uidx
    on public.congestion_alerts (segment_id, predicted_step_k, severity)
    where acknowledged = false;

-- ----------------------------------------------------------------------------
-- Row Level Security
-- Reads are public so the operations console can subscribe to telemetry.
-- All mutations are performed by the FastAPI service-role key, or by a
-- signed-in transport engineer. The anon key is intentionally read-only.
-- ----------------------------------------------------------------------------
alter table public.road_segments enable row level security;
alter table public.traffic_readings enable row level security;
alter table public.model_configs enable row level security;
alter table public.prediction_runs enable row level security;
alter table public.congestion_alerts enable row level security;

do $$
declare
    table_name text;
begin
    foreach table_name in array array[
        'road_segments', 'traffic_readings', 'model_configs',
        'prediction_runs', 'congestion_alerts'
    ]
    loop
        execute format(
            'drop policy if exists "public_read_%1$s" on public.%1$I',
            table_name
        );
        execute format(
            'create policy "public_read_%1$s" on public.%1$I for select to anon, authenticated using (true)',
            table_name
        );
        execute format(
            'drop policy if exists "engineer_write_%1$s" on public.%1$I',
            table_name
        );
        execute format(
            'create policy "engineer_write_%1$s" on public.%1$I for all to authenticated using (true) with check (true)',
            table_name
        );
    end loop;
end
$$;

-- Realtime alerts for the operations console. Safe to re-run.
do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        if not exists (
            select 1
            from pg_publication_tables
            where pubname = 'supabase_realtime'
              and schemaname = 'public'
              and tablename = 'congestion_alerts'
        ) then
            alter publication supabase_realtime add table public.congestion_alerts;
        end if;
    end if;
end
$$;

comment on table public.road_segments is 'Urban corridors monitored by the traffic authority.';
comment on table public.traffic_readings is 'Raw and cleaned discrete-time observations x[k], y[k].';
comment on table public.model_configs is 'Estimated ARX difference-equation coefficients and Z-domain diagnostics.';
comment on table public.prediction_runs is 'Holdout forecasts and real validation error metrics.';
comment on table public.congestion_alerts is 'Forecast capacity-threshold alerts written by the prediction service.';
