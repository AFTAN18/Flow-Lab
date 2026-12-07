import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Download,
  Gauge,
  Play,
  Sigma,
  Target,
  TrendingUp,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useApp } from "../context/AppContext";
import { api } from "../lib/api";
import {
  cn,
  downloadCsv,
  formatMetric,
  formatNumber,
  formatPercent,
  formatTime,
  formatTimestamp,
} from "../lib/format";
import type { PredictionResponse } from "../lib/types";
import { PageHeader } from "../components/PageHeader";
import { Panel, PanelBody, PanelHeader } from "../components/Panel";
import { EmptyState, ErrorNotice, InlineNotice, LoadingPanel } from "../components/States";
import { StatusBadge } from "../components/StatusBadge";
import { TelemetryTooltip } from "../components/TelemetryTooltip";

function ScoreCard({
  label,
  value,
  unit,
  note,
  tone,
}: {
  label: string;
  value: string;
  unit?: string;
  note: string;
  tone?: string;
}) {
  return (
    <div className="panel px-4 py-3">
      <p className="text-[9px] font-semibold uppercase tracking-[0.13em] text-slate-500">{label}</p>
      <p className={cn("mono mt-1.5 text-[22px] font-semibold leading-none tracking-[-0.04em]", tone ?? "text-ink")}>
        {value}
        {unit ? <span className="ml-1.5 text-[9px] font-normal text-slate-400">{unit}</span> : null}
      </p>
      <p className="mt-2 text-[10px] text-slate-400">{note}</p>
    </div>
  );
}

export function ForecastValidation() {
  const { activeSegmentId, activeSegment } = useApp();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [horizon, setHorizon] = useState(12);
  const [notice, setNotice] = useState<string | null>(null);
  const autoRun = useRef<string | null>(null);

  const modelsQuery = useQuery({
    queryKey: ["models", activeSegmentId],
    queryFn: () => api.models(activeSegmentId!),
    enabled: Boolean(activeSegmentId),
  });

  const runMutation = useMutation<
    PredictionResponse,
    Error,
    { modelId: string; horizon: number }
  >({
    mutationFn: ({ modelId, horizon: value }) =>
      api.predict(modelId, { horizon: value, train_ratio: 0.8, write_alerts: true }),
    onSuccess: async (result) => {
      setNotice(
        `${result.alerts_created.length} new congestion alert${result.alerts_created.length === 1 ? "" : "s"} written from this horizon.`,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["alerts"] }),
        queryClient.invalidateQueries({ queryKey: ["segments"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
        queryClient.invalidateQueries({ queryKey: ["prediction-runs"] }),
      ]);
    },
  });

  const models = modelsQuery.data ?? [];
  const selected = models.find((model) => model.id === selectedId) ?? models[0];

  useEffect(() => {
    if (!models.length) return;
    if (!selectedId || !models.some((model) => model.id === selectedId)) {
      setSelectedId(models[0].id);
    }
  }, [models, selectedId]);

  useEffect(() => {
    if (!selected?.id) return;
    if (autoRun.current === selected.id) return;
    autoRun.current = selected.id;
    runMutation.mutate({ modelId: selected.id, horizon });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const result = runMutation.data;
  const chartData = useMemo(() => {
    if (!result) return [];
    return [
      ...result.validation.rows.map((row) => ({
        timestamp: row.timestamp,
        actual: row.actual_flow_vph,
        predicted: row.predicted_flow_vph,
        phase: "validation",
      })),
      ...result.future.rows.map((row) => ({
        timestamp: row.timestamp,
        actual: null,
        predicted: row.predicted_flow_vph,
        phase: "forecast",
      })),
    ];
  }, [result]);

  const boundary = result?.validation.rows.at(-1)?.timestamp;
  const lastForecast = result?.future.rows.at(-1)?.timestamp;
  const score = result?.validation.metrics;
  const r2 = score?.r_squared ?? null;
  const mapeTone =
    score?.mape === null || score?.mape === undefined
      ? "text-slate-400"
      : score.mape <= 10
        ? "text-free"
        : score.mape <= 20
          ? "text-building"
          : "text-congested";

  const exportReport = () => {
    if (!result) return;
    const rows = result.future.rows.map((row) => ({
      model_id: result.model.id,
      model_order: `ARX(${result.model.order_n},${result.model.order_m})`,
      estimation_method: result.model.estimation_method,
      generated_at: new Date().toISOString(),
      step_ahead: row.step_ahead,
      time_step_k: row.time_step_k,
      timestamp: row.timestamp,
      predicted_flow_vph: row.predicted_flow_vph,
      predicted_density_vpkm: row.predicted_density_vpkm,
      predicted_speed_kmh: row.predicted_speed_kmh,
      capacity_ratio: row.capacity_ratio,
      congestion_level: row.congestion_level,
      mae: result.validation.metrics.mae,
      rmse: result.validation.metrics.rmse,
      mape: result.validation.metrics.mape,
      r_squared: result.validation.metrics.r_squared,
    }));
    downloadCsv(`forecast-${result.segment.corridor_code}-k${result.future.rows[0]?.time_step_k ?? ""}.csv`, rows);
  };

  if (!activeSegmentId) return <EmptyState title="No corridor" description="Select a corridor first." />;
  if (modelsQuery.isLoading) return <LoadingPanel label="Loading fitted models…" />;
  if (modelsQuery.error) {
    return <ErrorNotice error={modelsQuery.error as Error} onRetry={() => void modelsQuery.refetch()} />;
  }

  if (!models.length) {
    return (
      <div>
        <PageHeader
          eyebrow="Forecast validation / holdout evaluation"
          title="Forecast and validation"
          description="Recursive inverse-Z forecasting, holdout metrics and operational congestion thresholds."
        />
        <Panel>
          <EmptyState
            title="No fitted model"
            description="The prediction engine needs an ARX transfer function. Estimate one from the workbench before running a horizon."
            icon={<Sigma size={18} />}
            action={
              <Link className="btn-primary" to="/workbench">
                Open Z-transform workbench
              </Link>
            }
          />
        </Panel>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        eyebrow="Forecast validation / holdout evaluation"
        title="Forecast and validation"
        description={`Recursive inverse-Z forecasts for ${activeSegment?.name ?? "the corridor"}, validated on a chronological holdout split and thresholded against operating capacity.`}
        actions={
          <button type="button" className="btn-secondary" onClick={exportReport} disabled={!result}>
            <Download size={14} />
            Export CSV report
          </button>
        }
      />

      {notice ? (
        <div className="mb-4">
          <InlineNotice tone={runMutation.data?.alerts_created.length ? "warning" : "success"}>{notice}</InlineNotice>
        </div>
      ) : null}
      {runMutation.error ? (
        <div className="mb-4">
          <ErrorNotice error={runMutation.error} onRetry={() => selected && runMutation.mutate({ modelId: selected.id, horizon })} />
        </div>
      ) : null}
      {result && (result.future.clipped || !result.model.is_stable) ? (
        <div className="mb-4">
          <InlineNotice tone="warning">
            {!result.model.is_stable
              ? "The identified denominator has poles outside the unit circle. Forecast values are clipped at 115% of capacity and should be treated as a diagnostic, not an operational plan."
              : "One or more raw forecasts left the physical flow range and were clipped for operational display."}
          </InlineNotice>
        </div>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <ScoreCard
              label="MAE"
              value={formatNumber(score?.mae ?? null, 1)}
              unit="vph"
              note="Mean absolute holdout error"
              tone="text-ink"
            />
            <ScoreCard
              label="RMSE"
              value={formatNumber(score?.rmse ?? null, 1)}
              unit="vph"
              note="Root mean squared error"
              tone="text-ink"
            />
            <ScoreCard
              label="MAPE"
              value={formatNumber(score?.mape ?? null, 2)}
              unit="%"
              note="Zero-free absolute percentage error"
              tone={mapeTone}
            />
            <ScoreCard
              label="R²"
              value={formatMetric(r2, 3)}
              note="Coefficient of determination"
              tone={r2 === null ? "text-slate-400" : r2 >= 0.85 ? "text-free" : r2 >= 0.65 ? "text-building" : "text-congested"}
            />
          </div>

          <Panel>
            <PanelHeader
              title="Actual versus predicted flow"
              description="Chronological holdout predictions plus the requested future horizon."
              icon={<TrendingUp size={15} />}
              actions={
                result ? (
                  <span className="font-mono text-[9px] uppercase tracking-[0.08em] text-slate-400">
                    holdout n={result.validation.rows.length} · future h={result.future.horizon}
                  </span>
                ) : undefined
              }
            />
            <div className="flex flex-wrap items-center gap-5 border-b border-slate-100 px-4 py-2.5 text-[10px] text-slate-500">
              <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-ink" /> Actual</span>
              <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 border-t border-dashed border-telemetry" /> Predicted</span>
              <span className="flex items-center gap-1.5"><span className="h-2.5 w-5 border border-slate-200 bg-slate-100" /> Forecast region</span>
              <span className="mono ml-auto text-[9px] text-slate-400">
                {result?.model.estimation_method} · ARX({result?.model.order_n},{result?.model.order_m})
              </span>
            </div>
            <PanelBody className="pt-3">
              {runMutation.isPending ? (
                <div className="flex h-[350px] items-center justify-center font-mono text-[11px] text-slate-500">
                  Evaluating inverse-Z forecast…
                </div>
              ) : result ? (
                <div className="h-[350px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={chartData} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                      <CartesianGrid stroke="#e2e8f0" strokeDasharray="2 4" vertical={false} />
                      <XAxis dataKey="timestamp" tickFormatter={(value: string) => formatTime(value)} minTickGap={40} />
                      <YAxis
                        tickFormatter={(value: number) => formatNumber(value)}
                        width={50}
                        label={{ value: "vph", angle: -90, position: "insideLeft", fill: "#94a3b8", fontSize: 9 }}
                      />
                      {boundary && lastForecast ? (
                        <ReferenceArea
                          x1={boundary}
                          x2={lastForecast}
                          fill="#f1f5f9"
                          fillOpacity={0.9}
                          strokeOpacity={0}
                          label={{ value: "forecast", position: "insideTopRight", fill: "#94a3b8", fontSize: 9 }}
                        />
                      ) : null}
                      {boundary ? <ReferenceLine x={boundary} stroke="#94a3b8" strokeDasharray="3 3" /> : null}
                      <Tooltip
                        content={<TelemetryTooltip labels={{ actual: "Actual flow", predicted: "Predicted flow" }} />}
                        cursor={{ stroke: "#94a3b8", strokeDasharray: "3 3" }}
                      />
                      <Line type="monotone" dataKey="actual" name="Actual flow" stroke="#0F172A" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                      <Line type="monotone" dataKey="predicted" name="Predicted flow" stroke="#0369A1" strokeWidth={1.8} strokeDasharray="5 4" dot={false} connectNulls isAnimationActive={false} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <EmptyState
                  title="No prediction run"
                  description="Choose a horizon and run the forecast to produce holdout predictions and future steps."
                  icon={<TrendingUp size={18} />}
                />
              )}
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader
              title="Residual error plot"
              description="Actual minus recursive prediction over the holdout window."
              icon={<BarChart3 size={15} />}
              actions={
                result ? (
                  <span className="mono text-[9px] text-slate-400">σe = {formatNumber(result.validation.residual_std, 1)} vph</span>
                ) : undefined
              }
            />
            <PanelBody className="pt-3">
              {result ? (
                <div className="h-[220px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={result.validation.rows} margin={{ top: 6, right: 12, bottom: 0, left: 0 }}>
                      <CartesianGrid stroke="#e2e8f0" strokeDasharray="2 4" vertical={false} />
                      <XAxis dataKey="timestamp" tickFormatter={(value: string) => formatTime(value)} minTickGap={40} />
                      <YAxis tickFormatter={(value: number) => formatNumber(value)} width={46} />
                      <ReferenceLine y={0} stroke="#94a3b8" />
                      <Tooltip
                        content={<TelemetryTooltip unit="vph" labels={{ residual: "Residual" }} />}
                        cursor={{ fill: "#f8fafc" }}
                      />
                      <Bar dataKey="residual" name="Residual" isAnimationActive={false}>
                        {result.validation.rows.map((row) => (
                          <Cell key={`${row.time_step_k}`} fill={row.residual >= 0 ? "#1E40AF" : "#B45309"} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="flex h-[220px] items-center justify-center text-[11px] text-slate-400">
                  Residuals appear after a holdout evaluation.
                </div>
              )}
            </PanelBody>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel>
            <PanelHeader title="Forecast control" description="Inverse-Z recursion" icon={<Play size={15} />} />
            <PanelBody className="space-y-4">
              <div>
                <label className="field-label" htmlFor="forecast-model">Model configuration</label>
                <select
                  id="forecast-model"
                  className="field text-[11px]"
                  value={selected?.id ?? ""}
                  onChange={(event) => {
                    setSelectedId(event.target.value);
                    setNotice(null);
                  }}
                >
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>
                      ARX({model.order_n},{model.order_m}) · {model.estimation_method} · {formatTimestamp(model.created_at)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="mb-2 flex items-end justify-between">
                  <label className="field-label mb-0" htmlFor="horizon">Horizon h</label>
                  <span className="mono text-[18px] font-semibold text-ink">
                    {horizon}<span className="ml-1 text-[9px] font-normal uppercase text-slate-400">steps</span>
                  </span>
                </div>
                <input
                  id="horizon"
                  type="range"
                  min={1}
                  max={24}
                  step={1}
                  value={horizon}
                  onChange={(event) => setHorizon(Number(event.target.value))}
                  className="w-full"
                />
                <div className="mt-1.5 flex justify-between font-mono text-[8px] text-slate-400">
                  <span>k+1</span>
                  <span>k+12</span>
                  <span>k+24</span>
                </div>
                <div className="mt-2 grid grid-cols-4 gap-1">
                  {[3, 6, 12, 24].map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setHorizon(value)}
                      className={cn(
                        "h-7 rounded border text-[9px] font-medium",
                        horizon === value ? "border-steel bg-steel text-white" : "border-line bg-white text-slate-500 hover:bg-slate-50",
                      )}
                    >
                      {value}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                className="btn-primary w-full"
                onClick={() => selected && runMutation.mutate({ modelId: selected.id, horizon })}
                disabled={runMutation.isPending || !selected}
              >
                <Play size={13} />
                {runMutation.isPending ? "Forecasting…" : "Run forecast"}
              </button>
              {result && result.future.horizon !== horizon ? (
                <p className="text-center font-mono text-[9px] text-building">
                  horizon changed · re-run to persist a new prediction
                </p>
              ) : null}
              <p className="text-[10px] leading-4 text-slate-500">
                Each run writes a prediction record and any new 85%/95% capacity alerts to the operations log.
              </p>
            </PanelBody>
          </Panel>

          {result ? (
            <>
              <Panel>
                <PanelHeader
                  title="Model diagnostics"
                  description="Forecast provenance"
                  actions={
                    <span
                      className={cn(
                        "chip",
                        result.model.is_stable
                          ? "border-green-200 bg-green-50 text-free"
                          : "border-red-200 bg-red-50 text-congested",
                      )}
                    >
                      {result.model.is_stable ? "STABLE" : "UNSTABLE"}
                    </span>
                  }
                />
                <dl className="divide-y divide-slate-100 text-[11px]">
                  {[
                    ["Method", result.model.estimation_method],
                    ["Order", `n=${result.model.order_n}, m=${result.model.order_m}`],
                    ["Training steps", formatNumber(result.model_diagnostics.training_points)],
                    ["Holdout steps", formatNumber(result.model_diagnostics.validation_points)],
                    ["Step interval", `${result.future.step_minutes} min`],
                    ["Capacity", `${formatNumber(segmentCapacity(activeSegment))} vph`],
                  ].map(([label, value]) => (
                    <div key={label} className="flex items-center justify-between px-4 py-2.5">
                      <dt className="text-slate-500">{label}</dt>
                      <dd className="mono font-medium text-ink">{value}</dd>
                    </div>
                  ))}
                </dl>
              </Panel>

              <Panel>
                <PanelHeader title="Generated alerts" description="This forecast run" icon={<AlertTriangle size={15} />} />
                <div className="p-4">
                  {result.alerts_created.length ? (
                    <div className="space-y-2">
                      {result.alerts_created.slice(0, 4).map((alert) => (
                        <div key={alert.id} className="flex items-center justify-between rounded border border-slate-200 px-2.5 py-2">
                          <div>
                            <StatusBadge status={alert.severity} />
                            <p className="mono mt-1 text-[9px] text-slate-500">step k={alert.predicted_step_k}</p>
                          </div>
                          <span className="mono text-[10px] font-medium text-ink">{formatNumber(alert.predicted_flow)} vph</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 rounded border border-green-200 bg-green-50 px-3 py-2.5 text-[11px] text-free">
                      <CheckCircle2 size={14} />
                      No new capacity threshold crossings.
                    </div>
                  )}
                </div>
              </Panel>
            </>
          ) : null}
        </div>
      </div>

      {result ? (
        <Panel className="mt-4">
          <PanelHeader
            title="Forecast horizon"
            description={`Steps k+1 through k+${result.future.horizon} · recursive difference-equation evaluation`}
            icon={<Gauge size={15} />}
            actions={
              <span className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.08em] text-slate-400">
                <Target size={11} /> {formatPercent(result.future.rows[0]?.capacity_ratio ?? 0)}
              </span>
            }
          />
          <div className="overflow-x-auto">
            <table className="data-table min-w-[980px]">
              <thead>
                <tr>
                  <th>Step</th>
                  <th>k</th>
                  <th>Timestamp</th>
                  <th>Predicted flow</th>
                  <th>Utilisation</th>
                  <th>Density</th>
                  <th>Speed</th>
                  <th>Exogenous x[k]</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {result.future.rows.map((row) => (
                  <tr key={row.time_step_k}>
                    <td className="mono text-slate-500">+{row.step_ahead}</td>
                    <td className="mono">{row.time_step_k}</td>
                    <td className="mono text-[11px]">{formatTimestamp(row.timestamp)}</td>
                    <td className="mono font-medium text-ink">{formatNumber(row.predicted_flow_vph)} vph</td>
                    <td>
                      <div className="flex items-center gap-2">
                        <div className="h-1 w-14 overflow-hidden rounded bg-slate-100">
                          <div
                            className={cn(
                              "h-full",
                              row.capacity_ratio >= 0.95 ? "bg-congested" : row.capacity_ratio >= 0.85 ? "bg-building" : "bg-free",
                            )}
                            style={{ width: `${Math.min(row.capacity_ratio * 100, 100)}%` }}
                          />
                        </div>
                        <span className="mono">{formatPercent(row.capacity_ratio)}</span>
                      </div>
                    </td>
                    <td className="mono">{formatNumber(row.predicted_density_vpkm, 1)} veh/km</td>
                    <td className="mono">{formatNumber(row.predicted_speed_kmh, 1)} km/h</td>
                    <td className="mono">{formatNumber(row.exogenous_input)}</td>
                    <td><StatusBadge status={row.congestion_level} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}
    </div>
  );
}

function segmentCapacity(segment: { capacity_vph?: number } | undefined): number {
  return segment?.capacity_vph ?? 0;
}
