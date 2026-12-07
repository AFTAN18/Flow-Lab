import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpRight,
  CarFront,
  Gauge,
  RadioTower,
  Sigma,
  Siren,
  Target,
  TrendingUp,
} from "lucide-react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useApp } from "../context/AppContext";
import { api } from "../lib/api";
import {
  cn,
  congestionLabel,
  formatMetric,
  formatNumber,
  formatPercent,
  formatTime,
  formatTimestamp,
} from "../lib/format";
import { subscribeToAlerts } from "../lib/supabase";
import type { CongestionLevel } from "../lib/types";
import { KpiCard } from "../components/KpiCard";
import { PageHeader } from "../components/PageHeader";
import { Panel, PanelBody, PanelHeader } from "../components/Panel";
import { EmptyState, ErrorNotice, LoadingPanel } from "../components/States";
import { StatusBadge } from "../components/StatusBadge";
import { TelemetryTooltip } from "../components/TelemetryTooltip";

const WINDOWS = [
  { label: "12H", value: 48 },
  { label: "24H", value: 96 },
  { label: "48H", value: 192 },
];

function toneForStatus(status: CongestionLevel): "free" | "building" | "critical" {
  if (status === "CRITICAL") return "critical";
  if (status === "WARNING") return "building";
  return "free";
}

export function OverviewDashboard() {
  const { activeSegment, activeSegmentId } = useApp();
  const queryClient = useQueryClient();
  const [windowSize, setWindowSize] = useState(96);

  const query = useQuery({
    queryKey: ["overview", activeSegmentId, windowSize],
    queryFn: () => api.overview(activeSegmentId!, windowSize),
    enabled: Boolean(activeSegmentId),
    refetchInterval: 60_000,
  });

  useEffect(() => {
    return subscribeToAlerts(() => {
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
      void queryClient.invalidateQueries({ queryKey: ["segments"] });
    });
  }, [queryClient, activeSegmentId]);

  if (!activeSegmentId) {
    return <LoadingPanel label="Resolving corridor registry…" />;
  }
  if (query.isLoading) return <LoadingPanel label="Loading corridor telemetry…" />;
  if (query.error) {
    return <ErrorNotice error={query.error as Error} onRetry={() => void query.refetch()} />;
  }
  if (!query.data) return null;

  const data = query.data;
  const kpi = data.kpi;
  const statusTone = toneForStatus(kpi.status);
  const model = data.model;
  const stepMinutes = data.data_quality.step_minutes || 15;
  const windowOptions = WINDOWS.map((item) => ({
    ...item,
    label: `${Math.max(1, Math.round((item.value * stepMinutes) / 60))}H`,
  }));

  return (
    <div>
      <PageHeader
        eyebrow="Municipal traffic authority / live operations"
        title="Network operations overview"
        description={`Discrete-time corridor telemetry for ${activeSegment?.name ?? "the selected segment"}, evaluated against a fitted ARX transfer function.`}
        actions={
          <>
            <Link to="/workbench" className="btn-secondary">
              <Sigma size={14} />
              Workbench
            </Link>
            <Link to="/forecast" className="btn-primary">
              <TrendingUp size={14} />
              Forecast corridor
            </Link>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded border border-line bg-white px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <span className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.1em] text-slate-500">
            <RadioTower size={13} className="text-telemetry" />
            {data.segment.corridor_code}
          </span>
          <span className="font-mono text-[10px] text-slate-400">
            last observation {formatTimestamp(data.data_quality.latest_timestamp)}
          </span>
          <span className="font-mono text-[10px] text-slate-400">
            {formatNumber(data.data_quality.sample_count)} samples in window
          </span>
        </div>
        <StatusBadge status={kpi.status}>{congestionLabel(kpi.status)}</StatusBadge>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Current flow"
          value={formatNumber(kpi.flow_vph)}
          unit="vph"
          icon={<Gauge size={16} />}
          tone={statusTone}
          progress={kpi.capacity_ratio}
          footer={
            <>
              <span>Capacity utilisation</span>
              <span className="mono ml-auto font-medium text-ink">{formatPercent(kpi.capacity_ratio)}</span>
            </>
          }
        />
        <KpiCard
          label="Vehicle density"
          value={formatNumber(kpi.density_vpkm, 1)}
          unit="veh/km"
          icon={<CarFront size={16} />}
          footer={
            <>
              <span>Derived mean speed</span>
              <span className="mono ml-auto font-medium text-ink">
                {formatNumber(kpi.speed_kmh, 1)} km/h
              </span>
            </>
          }
        />
        <KpiCard
          label="Model fit"
          value={formatMetric(kpi.r_squared, 3)}
          unit="R²"
          icon={<Target size={16} />}
          tone={
            kpi.r_squared === null
              ? "neutral"
              : kpi.r_squared >= 0.85
                ? "free"
                : kpi.r_squared >= 0.65
                  ? "building"
                  : "critical"
          }
          footer={
            model ? (
              <>
                <span>
                  ARX({model.order_n},{model.order_m})
                </span>
                <span className="mono ml-auto text-slate-600">{model.estimation_method}</span>
              </>
            ) : (
              <span>No model fitted for this corridor</span>
            )
          }
        />
        <KpiCard
          label="Active alerts"
          value={formatNumber(kpi.active_alerts)}
          unit="open"
          icon={<Siren size={16} />}
          tone={kpi.critical_alerts > 0 ? "critical" : kpi.active_alerts > 0 ? "building" : "free"}
          footer={
            <>
              <span className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-congested" />
                {kpi.critical_alerts} critical
              </span>
              <span className="ml-auto flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-building" />
                {kpi.warning_alerts} warning
              </span>
            </>
          }
        />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_330px]">
        <Panel className="min-w-0">
          <PanelHeader
            title="Corridor flow telemetry"
            description="Measured flow versus recursive ARX prediction at each discrete step k."
            icon={<Activity size={15} />}
            actions={
              <div className="flex overflow-hidden rounded border border-line">
                {windowOptions.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => setWindowSize(item.value)}
                    className={cn(
                      "h-7 border-r border-line px-2.5 font-mono text-[9px] font-medium transition-colors last:border-r-0",
                      windowSize === item.value
                        ? "bg-ink text-white"
                        : "bg-white text-slate-500 hover:bg-slate-50",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            }
          />
          <div className="flex flex-wrap items-center gap-5 border-b border-slate-100 px-4 py-2.5 text-[10px] text-slate-500">
            <span className="flex items-center gap-1.5">
              <span className="h-0.5 w-5 bg-ink" /> Actual flow x[k]
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-0.5 w-5 border-t border-dashed border-telemetry" /> ARX prediction ŷ[k]
            </span>
            <span className="mono ml-auto text-[9px] text-slate-400">
              {model ? `${model.estimation_method} · ${model.is_stable ? "stable" : "unstable"}` : "model pending"}
            </span>
          </div>
          <PanelBody className="pt-3">
            <div className="h-[330px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data.chart} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke="#e2e8f0" strokeDasharray="2 4" vertical={false} />
                  <XAxis
                    dataKey="timestamp"
                    tickFormatter={(value: string) => formatTime(value)}
                    minTickGap={36}
                    tickMargin={8}
                  />
                  <YAxis
                    tickFormatter={(value: number) => formatNumber(value)}
                    width={48}
                    label={{
                      value: "vph",
                      angle: -90,
                      position: "insideLeft",
                      fill: "#94a3b8",
                      fontSize: 9,
                    }}
                  />
                  <Tooltip
                    content={<TelemetryTooltip labels={{ actual: "Actual flow", predicted: "Predicted flow" }} />}
                    cursor={{ stroke: "#94a3b8", strokeDasharray: "3 3" }}
                  />
                  <Line
                    type="monotone"
                    dataKey="actual"
                    name="Actual flow"
                    stroke="#0F172A"
                    strokeWidth={1.8}
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="predicted"
                    name="Predicted flow"
                    stroke="#0369A1"
                    strokeWidth={1.5}
                    strokeDasharray="5 4"
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
            {!model ? (
              <div className="mt-2 flex items-center justify-between rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-building">
                <span>This corridor has observations but no identified transfer function.</span>
                <Link to="/workbench" className="font-semibold underline underline-offset-2">
                  Fit a model
                </Link>
              </div>
            ) : null}
          </PanelBody>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-1">
          <Panel>
            <PanelHeader title="Corridor profile" description="Registry attributes" />
            <dl className="divide-y divide-slate-100 text-[12px]">
              {(
                [
                  ["Corridor code", data.segment.corridor_code, true],
                  ["Lane count", `${data.segment.lane_count} lanes`, true],
                  ["Operating capacity", `${formatNumber(data.segment.capacity_vph)} vph`, true],
                  ["Sample interval", `${data.data_quality.step_minutes}-minute discrete k`, true],
                  ["Data mode", data.data_quality.is_cleaned ? "cleaned" : "raw", true],
                ] as Array<[string, string, boolean]>
              ).map(([label, value, mono]) => (
                <div key={label} className="flex items-center justify-between px-4 py-2.5">
                  <dt className="text-slate-500">{label}</dt>
                  <dd className={cn("font-medium text-ink", mono && "mono text-[11px]")}>{value}</dd>
                </div>
              ))}
            </dl>
          </Panel>

          <Panel>
            <PanelHeader
              title="System identification"
              description={model ? "Z-plane diagnostics" : "Awaiting calibration"}
              actions={
                model ? (
                  <span
                    className={cn(
                      "chip",
                      model.is_stable
                        ? "border-green-200 bg-green-50 text-free"
                        : "border-red-200 bg-red-50 text-congested",
                    )}
                  >
                    {model.is_stable ? "STABLE" : "UNSTABLE"}
                  </span>
                ) : undefined
              }
            />
            {model ? (
              <div className="divide-y divide-slate-100 text-[12px]">
                <div className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-slate-500">Difference order</span>
                  <span className="mono text-ink">
                    n={model.order_n} · m={model.order_m}
                  </span>
                </div>
                <div className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-slate-500">Max pole |z|</span>
                  <span className="mono text-ink">{formatMetric(model.max_pole_magnitude, 4)}</span>
                </div>
                <div className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-slate-500">Estimation</span>
                  <span className="mono text-ink">{model.estimation_method}</span>
                </div>
                <div className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-slate-500">One-step MAE</span>
                  <span className="mono text-ink">{formatNumber(kpi.mae, 1)} vph</span>
                </div>
                <Link
                  to="/workbench"
                  className="flex items-center justify-between px-4 py-2.5 text-[11px] font-medium text-telemetry hover:bg-slate-50"
                >
                  Inspect transfer function
                  <ArrowUpRight size={13} />
                </Link>
              </div>
            ) : (
              <EmptyState
                title="No transfer function"
                description="Estimate ARX coefficients to enable recursive forecasting and stability diagnostics."
                icon={<Sigma size={18} />}
                action={
                  <Link to="/workbench" className="btn-secondary">
                    Open workbench
                  </Link>
                }
              />
            )}
          </Panel>
        </div>
      </div>

      <Panel className="mt-4">
        <PanelHeader
          title="Recent congestion alerts"
          description="Forecasts that cross 85% (warning) or 95% (critical) of corridor capacity."
          icon={<Siren size={15} />}
          actions={
            <Link to="/alerts" className="btn-secondary h-7 px-2 text-[10px]">
              Alert log <ArrowUpRight size={11} />
            </Link>
          }
        />
        {data.alerts.length ? (
          <div className="overflow-x-auto">
            <table className="data-table min-w-[760px]">
              <thead>
                <tr>
                  <th>Severity</th>
                  <th>Step k</th>
                  <th>Predicted flow</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {data.alerts.map((alert) => (
                  <tr key={alert.id}>
                    <td>
                      <StatusBadge status={alert.severity} />
                    </td>
                    <td className="mono">{alert.predicted_step_k}</td>
                    <td className="mono">{formatNumber(alert.predicted_flow)} vph</td>
                    <td>
                      <span
                        className={cn(
                          "text-[11px] font-medium",
                          alert.acknowledged ? "text-free" : "text-building",
                        )}
                      >
                        {alert.acknowledged ? "Acknowledged" : "Open"}
                      </span>
                    </td>
                    <td className="mono text-[11px] text-slate-500">{formatTimestamp(alert.created_at)}</td>
                    <td className="max-w-[560px] truncate text-[12px] text-slate-600">{alert.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title="No active threshold alerts"
            description="The current forecast remains below 85% of corridor capacity. New alerts appear after each prediction run."
            icon={<Siren size={18} />}
          />
        )}
      </Panel>
    </div>
  );
}
