import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Cpu,
  Minus,
  Play,
  Plus,
  Sigma,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { api } from "../lib/api";
import {
  cn,
  formatMetric,
  formatNumber,
  formatTimestamp,
  metricTone,
} from "../lib/format";
import type { EstimationMethod, FitResponse, ModelConfig } from "../lib/types";
import { EquationBlock } from "../components/EquationBlock";
import { PageHeader } from "../components/PageHeader";
import { Panel, PanelBody, PanelHeader } from "../components/Panel";
import { PoleZeroPlot } from "../components/PoleZeroPlot";
import { EmptyState, ErrorNotice, InlineNotice } from "../components/States";

const METHODS: Array<{
  value: EstimationMethod;
  label: string;
  short: string;
  description: string;
}> = [
  {
    value: "OLS",
    label: "Ordinary least squares",
    short: "Closed-form",
    description: "Minimises the one-step squared residual over the training window.",
  },
  {
    value: "Yule-Walker",
    label: "Yule-Walker",
    short: "Correlation",
    description: "Autocorrelation/Toeplitz normal equations with an exogenous gain stage.",
  },
  {
    value: "RLS",
    label: "Recursive least squares",
    short: "Adaptive",
    description: "Sequential estimation with 0.996 forgetting for non-stationary demand.",
  },
];

function OrderControl({
  label,
  value,
  min,
  max,
  onChange,
  hint,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  hint: string;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-slate-500">{label}</span>
        <span className="font-mono text-[9px] text-slate-400">{hint}</span>
      </div>
      <div className="flex h-10 items-center rounded border border-line bg-white">
        <button
          type="button"
          onClick={() => onChange(Math.max(min, value - 1))}
          className="flex h-full w-9 items-center justify-center border-r border-line text-slate-500 hover:bg-slate-50 disabled:opacity-30"
          disabled={value <= min}
          aria-label={`Decrease ${label}`}
        >
          <Minus size={12} />
        </button>
        <span className="mono flex-1 text-center text-[16px] font-semibold text-ink">{value}</span>
        <button
          type="button"
          onClick={() => onChange(Math.min(max, value + 1))}
          className="flex h-full w-9 items-center justify-center border-l border-line text-slate-500 hover:bg-slate-50 disabled:opacity-30"
          disabled={value >= max}
          aria-label={`Increase ${label}`}
        >
          <Plus size={12} />
        </button>
      </div>
    </div>
  );
}

export function ZTransformWorkbench() {
  const { activeSegmentId, activeSegment } = useApp();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [orderN, setOrderN] = useState(24);
  const [orderM, setOrderM] = useState(3);
  const [seasonalLag, setSeasonalLag] = useState(true);
  const [method, setMethod] = useState<EstimationMethod>("OLS");
  const [notice, setNotice] = useState<string | null>(null);

  const modelsQuery = useQuery({
    queryKey: ["models", activeSegmentId],
    queryFn: () => api.models(activeSegmentId!),
    enabled: Boolean(activeSegmentId),
  });

  const fitMutation = useMutation<FitResponse, Error>({
    mutationFn: () =>
      api.fitModel(activeSegmentId!, {
        order_n: orderN,
        order_m: orderM,
        estimation_method: method,
        train_ratio: 0.8,
        seasonal_lag: seasonalLag ? 24 : null,
        write_alerts: true,
      }),
    onSuccess: async (result) => {
      setSelectedId(result.model.id);
      const holdout = result.model.validation_metrics;
      setNotice(
        `ARX(${result.model.order_n},${result.model.order_m}) estimated with ${result.model.estimation_method} on ${formatNumber(
          result.prepared.source_points,
        )} stored hours. ${
          result.model.is_stable ? "All poles are inside the unit circle." : "The fitted system is unstable."
        }${
          holdout?.mae != null
            ? ` Holdout MAE ${formatNumber(holdout.mae, 1)} vph · R² ${formatMetric(holdout.r_squared, 3)}.`
            : ""
        }`,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["models", activeSegmentId] }),
        queryClient.invalidateQueries({ queryKey: ["segments"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
        queryClient.invalidateQueries({ queryKey: ["prediction-runs"] }),
        queryClient.invalidateQueries({ queryKey: ["alerts"] }),
      ]);
    },
  });

  const models = modelsQuery.data ?? [];
  const selected: ModelConfig | undefined =
    models.find((model) => model.id === selectedId) ??
    (fitMutation.data?.model.id === selectedId ? fitMutation.data.model : undefined) ??
    models[0];

  useEffect(() => {
    if (!models.length) return;
    if (!selectedId || !models.some((model) => model.id === selectedId)) {
      setSelectedId(models[0].id);
    }
  }, [models, selectedId]);

  useEffect(() => {
    if (!selected) return;
    setOrderN(selected.order_n);
    setOrderM(selected.order_m);
    setMethod(selected.estimation_method);
    // Only synchronise when the selected model identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const coefficients = useMemo(() => {
    if (!selected) return [];
    return [
      ...selected.a_coeffs.map((value, index) => ({
        term: `a${index + 1}`,
        role: `y[k-${index + 1}]`,
        value,
        limit: null as number | null,
      })),
      ...selected.b_coeffs.map((value, index) => ({
        term: `b${index}`,
        role: `x[k${index ? `-${index}` : ""}]`,
        value,
        limit: null as number | null,
      })),
    ];
  }, [selected]);

  if (!activeSegmentId) return <EmptyState title="No corridor" description="Select a corridor to fit a model." />;

  return (
    <div>
      <PageHeader
        eyebrow="System identification / Z-domain"
        title="Difference equation workbench"
        description="Estimate the ARX transfer function H(z) from measured flow y[k] and exogenous demand x[k], then inspect pole locations and stability margins."
        actions={
          <select
            className="field h-9 w-[310px] text-[11px]"
            value={selected?.id ?? ""}
            onChange={(event) => {
              setSelectedId(event.target.value);
              setNotice(null);
            }}
          >
            {models.length ? (
              models.map((model) => (
                <option key={model.id} value={model.id}>
                  ARX({model.order_n},{model.order_m}) · {model.estimation_method} · {formatTimestamp(model.created_at)}
                </option>
              ))
            ) : (
              <option value="">No models fitted</option>
            )}
          </select>
        }
      />

      {notice ? (
        <div className="mb-4">
          <InlineNotice tone="success">{notice}</InlineNotice>
        </div>
      ) : null}
      {fitMutation.error ? (
        <div className="mb-4">
          <ErrorNotice error={fitMutation.error} />
        </div>
      ) : null}
      {modelsQuery.error ? (
        <div className="mb-4">
          <ErrorNotice error={modelsQuery.error as Error} onRetry={() => void modelsQuery.refetch()} />
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <div className="space-y-4">
          <Panel>
            <PanelHeader
              title="Equation formulation"
              description="y[k] + Σ aᵢ y[k−i] = Σ bⱼ x[k−j]"
              icon={<Sigma size={15} />}
            />
            <PanelBody className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <OrderControl
                  label="AR order n"
                  value={orderN}
                  min={0}
                  max={48}
                  onChange={setOrderN}
                  hint="output lags"
                />
                <OrderControl
                  label="Input order m"
                  value={orderM}
                  min={0}
                  max={12}
                  onChange={setOrderM}
                  hint="exogenous lags"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    [24, 3, "Daily (24,3)"],
                    [2, 2, "Compact (2,2)"],
                  ] as const
                ).map(([n, m, label]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => {
                      setOrderN(n);
                      setOrderM(m);
                    }}
                    className={cn(
                      "h-7 rounded border text-[10px] font-medium",
                      orderN === n && orderM === m
                        ? "border-steel bg-blue-50/60 text-telemetry"
                        : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <label className="flex items-center justify-between rounded border border-slate-200 bg-slate-50 px-2.5 py-2 text-[10px] text-slate-600">
                <span>
                  Seasonal lag 24 h
                  <span className="ml-1 text-slate-400">(imposes n ≥ 24)</span>
                </span>
                <input
                  type="checkbox"
                  checked={seasonalLag}
                  onChange={(event) => setSeasonalLag(event.target.checked)}
                  className="h-3.5 w-3.5 accent-steel"
                />
              </label>

              <div>
                <p className="field-label">Estimation method</p>
                <div className="space-y-1.5">
                  {METHODS.map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => setMethod(item.value)}
                      className={cn(
                        "w-full rounded border px-2.5 py-2 text-left transition-colors",
                        method === item.value
                          ? "border-steel bg-blue-50/60 ring-1 ring-steel/20"
                          : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50",
                      )}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-ink">{item.label}</span>
                        <span className="font-mono text-[8px] uppercase tracking-[0.08em] text-slate-400">
                          {item.short}
                        </span>
                      </span>
                      <span className="mt-1 block text-[10px] leading-4 text-slate-500">{item.description}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2.5">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-slate-500">Training partition</span>
                  <span className="mono font-medium text-ink">80%</span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[10px]">
                  <span className="text-slate-500">Holdout partition</span>
                  <span className="mono font-medium text-ink">20%</span>
                </div>
                <p className="mt-2 border-t border-slate-200 pt-2 text-[9px] leading-4 text-slate-500">
                  Coefficients are estimated strictly on the training prefix. Holdout data is never used in
                  identification.
                </p>
              </div>

              <button
                type="button"
                onClick={() => fitMutation.mutate()}
                disabled={fitMutation.isPending}
                className="btn-primary w-full"
              >
                <Play size={13} />
                {fitMutation.isPending ? "Estimating coefficients…" : "Estimate parameters"}
              </button>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title="Model history" description={`${models.length} fitted configurations`} icon={<Clock3 size={15} />} />
            <div className="max-h-64 divide-y divide-slate-100 overflow-y-auto">
              {models.length ? (
                models.map((model) => (
                  <button
                    key={model.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(model.id);
                      setNotice(null);
                    }}
                    className={cn(
                      "flex w-full items-center justify-between px-4 py-2.5 text-left hover:bg-slate-50",
                      selected?.id === model.id && "bg-slate-50/80",
                    )}
                  >
                    <span>
                      <span className="mono block text-[11px] font-medium text-ink">
                        ARX({model.order_n},{model.order_m})
                      </span>
                      <span className="mt-0.5 block text-[9px] text-slate-400">{formatTimestamp(model.created_at)}</span>
                    </span>
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        model.is_stable ? "bg-free" : "bg-congested",
                      )}
                    />
                  </button>
                ))
              ) : (
                <p className="px-4 py-5 text-[11px] text-slate-500">No fitted configurations yet.</p>
              )}
            </div>
          </Panel>
        </div>

        <div className="min-w-0 space-y-4">
          {selected ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div className="panel flex items-center gap-3 px-4 py-3">
                  <span
                    className={cn(
                      "flex h-8 w-8 items-center justify-center rounded border",
                      selected.is_stable
                        ? "border-green-200 bg-green-50 text-free"
                        : "border-red-200 bg-red-50 text-congested",
                    )}
                  >
                    {selected.is_stable ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                  </span>
                  <div>
                    <p className="text-[9px] font-semibold uppercase tracking-[0.12em] text-slate-500">Stability</p>
                    <p className={cn("mt-0.5 text-[12px] font-semibold", selected.is_stable ? "text-free" : "text-congested")}>
                      {selected.is_stable ? "Asymptotically stable" : "Unstable system"}
                    </p>
                  </div>
                </div>
                <div className="panel px-4 py-3">
                  <p className="text-[9px] font-semibold uppercase tracking-[0.12em] text-slate-500">System order</p>
                  <p className="mono mt-1 text-[16px] font-semibold text-ink">
                    n={selected.order_n} <span className="text-slate-300">/</span> m={selected.order_m}
                  </p>
                </div>
                <div className="panel px-4 py-3">
                  <p className="text-[9px] font-semibold uppercase tracking-[0.12em] text-slate-500">Max pole |z|</p>
                  <p className="mono mt-1 text-[16px] font-semibold text-ink">{formatMetric(selected.max_pole_magnitude, 5)}</p>
                </div>
                <div className="panel px-4 py-3">
                  <p className="text-[9px] font-semibold uppercase tracking-[0.12em] text-slate-500">DC gain H(1)</p>
                  <p className="mono mt-1 text-[16px] font-semibold text-ink">{formatMetric(selected.dc_gain, 5)}</p>
                </div>
              </div>

              <Panel>
                <PanelHeader
                  title="Z-transform representation"
                  description={`Estimated from ${formatNumber(activeSegment?.lane_count ?? 0)} lanes · capacity ${formatNumber(activeSegment?.capacity_vph ?? 0)} vph`}
                  icon={<Sigma size={15} />}
                />
                <PanelBody className="space-y-3">
                  <EquationBlock
                    label="Difference equation"
                    latex={selected.equation_latex}
                    note="x[k] is the exogenous demand proxy: external_factor × corridor capacity."
                  />
                  <EquationBlock
                    label="Transfer function"
                    latex={selected.transfer_function_latex}
                    note={`Coefficients estimated with ${selected.estimation_method}; 80/20 chronological split.`}
                  />
                </PanelBody>
              </Panel>

              <div className="grid gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(320px,0.75fr)]">
                <Panel>
                  <PanelHeader
                    title="Pole–zero map"
                    description="Complex Z-plane with the unit circle |z| = 1."
                    icon={<Activity size={15} />}
                    actions={
                      <span
                        className={cn(
                          "chip",
                          selected.is_stable
                            ? "border-green-200 bg-green-50 text-free"
                            : "border-red-200 bg-red-50 text-congested",
                        )}
                      >
                        margin {formatMetric(selected.stability_margin, 3)}
                      </span>
                    }
                  />
                  <PoleZeroPlot
                    poles={selected.poles}
                    zeros={selected.zeros}
                    isStable={selected.is_stable}
                  />
                </Panel>

                <Panel>
                  <PanelHeader
                    title="Coefficient set"
                    description="Estimated discrete-time parameters"
                    icon={<Cpu size={15} />}
                  />
                  <div className="overflow-x-auto">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Term</th>
                          <th>Register</th>
                          <th className="text-right">Value</th>
                        </tr>
                      </thead>
                      <tbody>
                        {coefficients.map((item) => (
                          <tr key={item.term}>
                            <td className="mono font-medium text-ink">{item.term}</td>
                            <td className="mono text-[11px] text-slate-500">{item.role}</td>
                            <td className="mono text-right">{item.value >= 0 ? "+" : ""}{formatNumber(item.value, 6)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="border-t border-slate-100 px-4 py-3">
                    <p className="mb-2 text-[9px] font-semibold uppercase tracking-[0.12em] text-slate-500">Root locations</p>
                    <div className="max-h-32 space-y-1 overflow-y-auto">
                      {selected.poles.length ? (
                        selected.poles.map((pole, index) => (
                          <div key={`pole-${index}`} className="flex items-center justify-between font-mono text-[9px] text-slate-500">
                            <span>p{index + 1}</span>
                            <span>{formatNumber(pole.real, 4)} {pole.imag >= 0 ? "+" : "−"} j{formatNumber(Math.abs(pole.imag), 4)}</span>
                            <span className={pole.magnitude < 1 ? "text-free" : "text-congested"}>|z| {formatNumber(pole.magnitude, 4)}</span>
                          </div>
                        ))
                      ) : (
                        <p className="text-[10px] text-slate-400">No finite poles (static gain).</p>
                      )}
                    </div>
                  </div>
                </Panel>
              </div>

              <Panel>
                <PanelHeader
                  title="Identification diagnostics"
                  description="Training-prefix fit and structural checks."
                  icon={<Cpu size={15} />}
                />
                <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
                  {[
                    {
                      label: "In-sample MAE",
                      value: formatNumber(selected.fit_metrics?.mae ?? null, 1),
                      unit: "vph",
                      tone: "text-ink",
                    },
                    {
                      label: "In-sample RMSE",
                      value: formatNumber(selected.fit_metrics?.rmse ?? null, 1),
                      unit: "vph",
                      tone: "text-ink",
                    },
                    {
                      label: "In-sample R²",
                      value: formatMetric(selected.fit_metrics?.r_squared ?? null, 3),
                      unit: "",
                      tone: metricTone(selected.fit_metrics?.r_squared ?? null),
                    },
                    {
                      label: "Stability margin",
                      value: formatMetric(selected.stability_margin, 4),
                      unit: "1−|p|max",
                      tone: selected.is_stable ? "text-free" : "text-congested",
                    },
                    {
                      label: "Holdout MAE",
                      value: formatNumber(selected.validation_metrics?.mae ?? null, 1),
                      unit: "vph",
                      tone: "text-ink",
                    },
                    {
                      label: "Holdout RMSE",
                      value: formatNumber(selected.validation_metrics?.rmse ?? null, 1),
                      unit: "vph",
                      tone: "text-ink",
                    },
                    {
                      label: "Holdout MAPE",
                      value: formatNumber(selected.validation_metrics?.mape ?? null, 2),
                      unit: "%",
                      tone: "text-ink",
                    },
                    {
                      label: "Holdout R²",
                      value: formatMetric(selected.validation_metrics?.r_squared ?? null, 3),
                      unit: "",
                      tone: metricTone(selected.validation_metrics?.r_squared ?? null),
                    },
                  ].map((item) => (
                    <div key={item.label} className="rounded border border-slate-200 bg-slate-50 px-3 py-2.5">
                      <p className="text-[9px] font-semibold uppercase tracking-[0.1em] text-slate-500">{item.label}</p>
                      <p className={cn("mono mt-1 text-[17px] font-semibold", item.tone)}>
                        {item.value}
                        {item.unit ? <span className="ml-1 text-[9px] font-normal text-slate-400">{item.unit}</span> : null}
                      </p>
                    </div>
                  ))}
                </div>
                <div className="border-t border-slate-100 px-4 py-3 text-[10px] leading-5 text-slate-500">
                  <p>
                    Stability criterion: every root of A(z) must satisfy |z| &lt; 1. Zeros may lie anywhere and
                    do not determine BIBO stability. Shaded metrics are computed on the identification prefix;
                    holdout performance is reported in Forecast validation.
                  </p>
                </div>
              </Panel>
            </>
          ) : (
            <Panel>
              <EmptyState
                title="No transfer function identified"
                description="Choose the autoregressive order n, input order m and estimation method, then estimate parameters to derive H(z)."
                icon={<Sigma size={18} />}
                action={
                  <button type="button" className="btn-primary" onClick={() => fitMutation.mutate()}>
                    <Play size={13} /> Fit baseline ARX
                  </button>
                }
              />
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
