import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Bell,
  Check,
  CheckCheck,
  RefreshCw,
  ShieldCheck,
  Siren,
  Sigma,
  TriangleAlert,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { api } from "../lib/api";
import {
  cn,
  formatMetric,
  formatNumber,
  formatTimestamp,
} from "../lib/format";
import { subscribeToAlerts } from "../lib/supabase";
import type { RecalibrateResponse } from "../lib/types";
import { KpiCard } from "../components/KpiCard";
import { PageHeader } from "../components/PageHeader";
import { Panel, PanelBody, PanelHeader } from "../components/Panel";
import { EmptyState, ErrorNotice, InlineNotice } from "../components/States";
import { StatusBadge } from "../components/StatusBadge";

type AlertScope = "segment" | "all";
type SeverityFilter = "ALL" | "WARNING" | "CRITICAL";

export function AlertsFeedback() {
  const { activeSegmentId, activeSegment } = useApp();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<AlertScope>("segment");
  const [showAcknowledged, setShowAcknowledged] = useState(false);
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("ALL");
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "warning" | "error"; text: string } | null>(null);
  const [feedback, setFeedback] = useState<RecalibrateResponse | null>(null);

  const alertSegment = scope === "segment" ? activeSegmentId ?? undefined : undefined;

  const alertsQuery = useQuery({
    queryKey: ["alerts", alertSegment, showAcknowledged],
    queryFn: () => api.alerts(alertSegment, !showAcknowledged),
    enabled: scope === "all" || Boolean(activeSegmentId),
    refetchInterval: 30_000,
  });

  const modelsQuery = useQuery({
    queryKey: ["models", activeSegmentId],
    queryFn: () => api.models(activeSegmentId!),
    enabled: Boolean(activeSegmentId),
  });

  const runsQuery = useQuery({
    queryKey: ["prediction-runs", activeSegmentId],
    queryFn: () => api.predictionRuns(activeSegmentId!, 10),
    enabled: Boolean(activeSegmentId),
  });

  const models = modelsQuery.data ?? [];
  const selectedModel = models.find((model) => model.id === selectedModelId) ?? models[0];

  useEffect(() => {
    if (!models.length) return;
    if (!selectedModelId || !models.some((model) => model.id === selectedModelId)) {
      setSelectedModelId(models[0].id);
    }
  }, [models, selectedModelId]);

  useEffect(() => {
    return subscribeToAlerts(() => {
      void queryClient.invalidateQueries({ queryKey: ["alerts"] });
      void queryClient.invalidateQueries({ queryKey: ["segments"] });
    });
  }, [queryClient]);

  const acknowledgeMutation = useMutation({
    mutationFn: (alertId: string) => api.acknowledgeAlert(alertId, true),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["alerts"] }),
        queryClient.invalidateQueries({ queryKey: ["segments"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
      ]);
    },
    onError: (error: Error) => setNotice({ tone: "error", text: error.message }),
  });

  const acknowledgeAllMutation = useMutation({
    mutationFn: () => api.acknowledgeAll(alertSegment),
    onSuccess: async (result) => {
      setNotice({ tone: "success", text: `${result.acknowledged} alerts acknowledged.` });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["alerts"] }),
        queryClient.invalidateQueries({ queryKey: ["segments"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
      ]);
    },
    onError: (error: Error) => setNotice({ tone: "error", text: error.message }),
  });

  const recalibrateMutation = useMutation({
    mutationFn: () => {
      if (!selectedModel) throw new Error("Select a model first");
      return api.recalibrate(selectedModel.id, { train_ratio: 0.8, lookback: 672 });
    },
    onSuccess: async (result) => {
      setFeedback(result);
      setSelectedModelId(result.new_model.id);
      const oldMae = result.old_metrics.mae;
      const newMae = result.new_metrics.mae;
      const improved = oldMae !== null && newMae !== null && newMae < oldMae;
      setNotice({
        tone: improved ? "success" : "warning",
        text: improved
          ? `Recalibration complete. Holdout MAE improved from ${formatNumber(oldMae, 1)} to ${formatNumber(newMae, 1)} vph.`
          : `Recalibration complete. Holdout MAE is ${formatNumber(newMae, 1)} vph; review the comparison before promoting this version.`,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["models"] }),
        queryClient.invalidateQueries({ queryKey: ["prediction-runs"] }),
        queryClient.invalidateQueries({ queryKey: ["segments"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
        queryClient.invalidateQueries({ queryKey: ["alerts"] }),
      ]);
    },
    onError: (error: Error) => setNotice({ tone: "error", text: error.message }),
  });

  const alerts = alertsQuery.data ?? [];
  const activeAlerts = alerts.filter((alert) => !alert.acknowledged);
  const filteredAlerts = useMemo(
    () =>
      alerts.filter((alert) =>
        severityFilter === "ALL" ? true : alert.severity === severityFilter,
      ),
    [alerts, severityFilter],
  );

  const critical = activeAlerts.filter((alert) => alert.severity === "CRITICAL").length;
  const warning = activeAlerts.filter((alert) => alert.severity === "WARNING").length;
  const coveredCorridors = new Set(alerts.map((alert) => alert.segment_id)).size;

  const metricRows = feedback
    ? [
        {
          label: "MAE",
          before: feedback.old_metrics.mae,
          after: feedback.new_metrics.mae,
          digits: 1,
          suffix: "vph",
          lowerBetter: true,
        },
        {
          label: "RMSE",
          before: feedback.old_metrics.rmse,
          after: feedback.new_metrics.rmse,
          digits: 1,
          suffix: "vph",
          lowerBetter: true,
        },
        {
          label: "MAPE",
          before: feedback.old_metrics.mape,
          after: feedback.new_metrics.mape,
          digits: 2,
          suffix: "%",
          lowerBetter: true,
        },
        {
          label: "R²",
          before: feedback.old_metrics.r_squared,
          after: feedback.new_metrics.r_squared,
          digits: 3,
          suffix: "",
          lowerBetter: false,
        },
      ]
    : [];

  if (!activeSegmentId) return <EmptyState title="No corridor" description="Select a corridor to manage alerts." />;

  return (
    <div>
      <PageHeader
        eyebrow="Alert operations / model feedback"
        title="Congestion alerts & recalibration"
        description="Acknowledge forecast threshold breaches, monitor active corridor risk, and re-estimate the identified transfer function as new observations arrive."
        actions={
          <>
            <div className="flex overflow-hidden rounded border border-line">
              <button
                type="button"
                onClick={() => setScope("segment")}
                className={cn(
                  "h-9 border-r border-line px-3 text-[10px] font-medium",
                  scope === "segment" ? "bg-ink text-white" : "bg-white text-slate-500 hover:bg-slate-50",
                )}
              >
                This corridor
              </button>
              <button
                type="button"
                onClick={() => setScope("all")}
                className={cn(
                  "h-9 px-3 text-[10px] font-medium",
                  scope === "all" ? "bg-ink text-white" : "bg-white text-slate-500 hover:bg-slate-50",
                )}
              >
                All corridors
              </button>
            </div>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => acknowledgeAllMutation.mutate()}
              disabled={!activeAlerts.length || acknowledgeAllMutation.isPending}
            >
              <CheckCheck size={14} />
              Acknowledge all
            </button>
          </>
        }
      />

      {notice ? (
        <div className="mb-4">
          <InlineNotice tone={notice.tone}>{notice.text}</InlineNotice>
        </div>
      ) : null}
      {alertsQuery.error ? (
        <div className="mb-4">
          <ErrorNotice error={alertsQuery.error as Error} onRetry={() => void alertsQuery.refetch()} />
        </div>
      ) : null}
      {recalibrateMutation.error ? (
        <div className="mb-4">
          <ErrorNotice error={recalibrateMutation.error} />
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Active alerts"
          value={formatNumber(activeAlerts.length)}
          unit="open"
          icon={<Bell size={16} />}
          tone={activeAlerts.length ? "building" : "free"}
          footer={<span>Across {coveredCorridors} corridor{coveredCorridors === 1 ? "" : "s"}</span>}
        />
        <KpiCard
          label="Critical forecast"
          value={formatNumber(critical)}
          unit="≥95%"
          icon={<Siren size={16} />}
          tone={critical ? "critical" : "free"}
          footer={<span>Capacity threshold breaches</span>}
        />
        <KpiCard
          label="Warning forecast"
          value={formatNumber(warning)}
          unit="≥85%"
          icon={<TriangleAlert size={16} />}
          tone={warning ? "building" : "free"}
          footer={<span>Approaching operating capacity</span>}
        />
        <KpiCard
          label="Model state"
          value={selectedModel ? (selectedModel.is_stable ? "Stable" : "Unstable") : "No model"}
          icon={<ShieldCheck size={16} />}
          tone={selectedModel ? (selectedModel.is_stable ? "free" : "critical") : "neutral"}
          footer={
            selectedModel ? (
              <span className="mono">
                ARX({selectedModel.order_n},{selectedModel.order_m}) · {selectedModel.estimation_method}
              </span>
            ) : (
              <Link to="/workbench" className="font-medium text-telemetry underline underline-offset-2">
                Fit a model
              </Link>
            )
          }
        />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel className="min-w-0">
          <PanelHeader
            title="Congestion alert log"
            description={scope === "all" ? "All monitored corridors" : `${activeSegment?.corridor_code ?? ""} — ${activeSegment?.name ?? ""}`}
            icon={<AlertTriangle size={15} />}
            actions={
              <div className="flex items-center gap-2">
                <select
                  className="field h-7 w-[110px] text-[10px]"
                  value={severityFilter}
                  onChange={(event) => setSeverityFilter(event.target.value as SeverityFilter)}
                  aria-label="Filter severity"
                >
                  <option value="ALL">All severity</option>
                  <option value="CRITICAL">Critical</option>
                  <option value="WARNING">Warning</option>
                </select>
                <label className="flex items-center gap-1.5 text-[9px] text-slate-500">
                  <input
                    type="checkbox"
                    checked={showAcknowledged}
                    onChange={(event) => setShowAcknowledged(event.target.checked)}
                    className="h-3 w-3 accent-steel"
                  />
                  acked
                </label>
              </div>
            }
          />
          {alertsQuery.isLoading ? (
            <div className="flex h-56 items-center justify-center font-mono text-[11px] text-slate-500">
              Reading alert ledger…
            </div>
          ) : filteredAlerts.length ? (
            <div className="max-h-[560px] overflow-auto">
              <table className="data-table min-w-[960px]">
                <thead className="sticky top-0 z-10">
                  <tr>
                    <th>Severity</th>
                    <th>Corridor</th>
                    <th>Step k</th>
                    <th>Predicted flow</th>
                    <th>Created</th>
                    <th>Message</th>
                    <th>State</th>
                    <th className="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAlerts.map((alert) => (
                    <tr key={alert.id} className={alert.acknowledged ? "opacity-60" : undefined}>
                      <td><StatusBadge status={alert.severity} /></td>
                      <td>
                        <span className="mono text-[10px] font-medium text-ink">{alert.corridor_code}</span>
                        <span className="mt-0.5 block max-w-[150px] truncate text-[10px] text-slate-500">
                          {alert.segment_name}
                        </span>
                      </td>
                      <td className="mono">{alert.predicted_step_k}</td>
                      <td className="mono font-medium text-ink">{formatNumber(alert.predicted_flow)} vph</td>
                      <td className="mono text-[10px] text-slate-500">{formatTimestamp(alert.created_at)}</td>
                      <td className="max-w-[340px] text-[11px] leading-4 text-slate-600">{alert.message}</td>
                      <td>
                        <span className={cn("text-[10px] font-medium", alert.acknowledged ? "text-slate-400" : "text-building")}>
                          {alert.acknowledged ? "Acknowledged" : "Open"}
                        </span>
                      </td>
                      <td className="text-right">
                        <button
                          type="button"
                          className="btn-secondary h-7 px-2 text-[9px]"
                          disabled={alert.acknowledged || acknowledgeMutation.isPending}
                          onClick={() => acknowledgeMutation.mutate(alert.id)}
                        >
                          <Check size={11} />
                          Ack
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState
              title="Alert ledger is clear"
              description={
                showAcknowledged
                  ? "No alert records match the current filters."
                  : "No open forecasts exceed the 85% warning threshold. Run a new forecast to refresh the alert ledger."
              }
              icon={<ShieldCheck size={18} />}
              action={
                <Link to="/forecast" className="btn-secondary">
                  Open forecast console
                </Link>
              }
            />
          )}
        </Panel>

        <div className="space-y-4">
          <Panel>
            <PanelHeader
              title="Feedback loop"
              description="Re-estimate with the latest stored observations."
              icon={<RefreshCw size={15} />}
              actions={
                selectedModel ? (
                  <span
                    className={cn(
                      "chip",
                      selectedModel.is_stable
                        ? "border-green-200 bg-green-50 text-free"
                        : "border-red-200 bg-red-50 text-congested",
                    )}
                  >
                    {selectedModel.is_stable ? "STABLE" : "UNSTABLE"}
                  </span>
                ) : undefined
              }
            />
            <PanelBody className="space-y-3.5">
              <div>
                <label className="field-label" htmlFor="feedback-model">Model to recalibrate</label>
                <select
                  id="feedback-model"
                  className="field text-[11px]"
                  value={selectedModel?.id ?? ""}
                  onChange={(event) => {
                    setSelectedModelId(event.target.value);
                    setFeedback(null);
                  }}
                >
                  {models.length ? (
                    models.map((model) => (
                      <option key={model.id} value={model.id}>
                        ARX({model.order_n},{model.order_m}) · {model.estimation_method} · {formatTimestamp(model.created_at)}
                      </option>
                    ))
                  ) : (
                    <option value="">No models</option>
                  )}
                </select>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2.5 text-[10px] leading-4 text-slate-500">
                Pulls up to 672 latest readings, preserves n={selectedModel?.order_n ?? "—"}, m=
                {selectedModel?.order_m ?? "—"} and {selectedModel?.estimation_method ?? "—"}, then performs a
                fresh 80/20 holdout evaluation. The prior version remains in model history.
              </div>
              <button
                type="button"
                className="btn-primary w-full"
                onClick={() => recalibrateMutation.mutate()}
                disabled={!selectedModel || recalibrateMutation.isPending}
              >
                <RefreshCw size={13} className={recalibrateMutation.isPending ? "animate-spin" : ""} />
                {recalibrateMutation.isPending ? "Recalibrating…" : "Recalibrate with latest data"}
              </button>
              {!models.length ? (
                <Link to="/workbench" className="flex items-center justify-center gap-1.5 text-[10px] font-medium text-telemetry">
                  <Sigma size={11} /> Fit an initial model
                </Link>
              ) : null}
            </PanelBody>
          </Panel>

          {feedback ? (
            <Panel>
              <PanelHeader title="Accuracy comparison" description="Chronological holdout · h=12" />
              <div className="divide-y divide-slate-100">
                {metricRows.map((row) => {
                  const difference =
                    row.before !== null && row.after !== null ? row.after - row.before : null;
                  const better =
                    difference === null
                      ? null
                      : row.lowerBetter
                        ? difference <= 0
                        : difference >= 0;
                  return (
                    <div key={row.label} className="px-4 py-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-slate-500">
                          {row.label}
                        </span>
                        {difference !== null ? (
                          <span
                            className={cn(
                              "flex items-center gap-0.5 font-mono text-[9px]",
                              better ? "text-free" : "text-building",
                            )}
                          >
                            {difference <= 0 ? <ArrowDownRight size={10} /> : <ArrowUpRight size={10} />}
                            {formatNumber(Math.abs(difference), row.digits)} {row.suffix}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 flex items-baseline gap-2 font-mono text-[13px]">
                        <span className="text-slate-400 line-through">{formatMetric(row.before, row.digits)}</span>
                        <span className="text-slate-300">→</span>
                        <span className="font-semibold text-ink">{formatMetric(row.after, row.digits)}</span>
                        <span className="text-[9px] text-slate-400">{row.suffix}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="border-t border-slate-100 bg-slate-50 px-4 py-2.5 font-mono text-[9px] text-slate-500">
                trained on {formatNumber(feedback.training_points)} steps · run{" "}
                {feedback.run.id.slice(0, 8)}
              </div>
            </Panel>
          ) : null}
        </div>
      </div>

      <Panel className="mt-4">
        <PanelHeader
          title="Prediction run ledger"
          description="Stored holdout accuracy by forecast run."
          icon={<Sigma size={15} />}
          actions={
            <span className="font-mono text-[9px] uppercase tracking-[0.08em] text-slate-400">
              {activeSegment?.corridor_code}
            </span>
          }
        />
        {runsQuery.data?.length ? (
          <div className="overflow-x-auto">
            <table className="data-table min-w-[720px]">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Created</th>
                  <th>Horizon</th>
                  <th>MAE</th>
                  <th>RMSE</th>
                  <th>MAPE</th>
                  <th>R²</th>
                </tr>
              </thead>
              <tbody>
                {runsQuery.data.map((run) => (
                  <tr key={run.id}>
                    <td className="mono text-[10px] text-slate-500">{run.id.slice(0, 8)}</td>
                    <td className="mono text-[10px]">{formatTimestamp(run.created_at)}</td>
                    <td className="mono">{run.horizon_steps}</td>
                    <td className="mono">{formatNumber(run.mae, 1)}</td>
                    <td className="mono">{formatNumber(run.rmse, 1)}</td>
                    <td className="mono">{formatNumber(run.mape, 2)}%</td>
                    <td className="mono">{formatMetric(run.r_squared, 3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title="No prediction runs"
            description="Forecast runs and recalibration evaluations will be logged here with their holdout metrics."
          />
        )}
      </Panel>
    </div>
  );
}
