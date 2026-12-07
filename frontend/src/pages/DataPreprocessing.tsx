import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  CalendarRange,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FlaskConical,
  Play,
  SlidersHorizontal,
  Table2,
  UploadCloud,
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
  downloadCsv,
  formatNumber,
  formatTime,
  formatTimestamp,
} from "../lib/format";
import type {
  ImportResponse,
  PreprocessResponse,
  SimulateResponse,
  SmoothingMethod,
} from "../lib/types";
import { PageHeader } from "../components/PageHeader";
import { Panel, PanelBody, PanelHeader } from "../components/Panel";
import { EmptyState, ErrorNotice, InlineNotice } from "../components/States";
import { TelemetryTooltip } from "../components/TelemetryTooltip";

type IngestionMode = "simulator" | "csv" | "manual";
type AggregateOption = "native" | "30" | "60" | "120";
type RangePreset = "7d" | "30d" | "90d" | "month";

const RANGE_OPTIONS: Array<{ value: RangePreset; label: string; days: number }> = [
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "month", label: "Custom month", days: 0 },
];

const YEAR_OPTIONS = [2018, 2017, 2016, 2015, 2014, 2013, 2012];
const MONTH_OPTIONS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const TABLE_PAGE_SIZE = 40;
const CHART_POINT_LIMIT = 400;

function downsample<T>(rows: T[], maxPoints: number): T[] {
  if (rows.length <= maxPoints) return rows;
  const stride = (rows.length - 1) / (maxPoints - 1);
  return Array.from({ length: maxPoints }, (_, index) => rows[Math.round(index * stride)]);
}

interface PipelineConfig {
  interpolate_missing: boolean;
  smoothing_method: SmoothingMethod;
  smoothing_window: number;
  aggregate: AggregateOption;
  normalize: boolean;
  run_stationarity: boolean;
}

const DEFAULT_PIPELINE: PipelineConfig = {
  interpolate_missing: true,
  smoothing_method: "moving_average",
  smoothing_window: 3,
  aggregate: "native",
  normalize: false,
  run_stationarity: true,
};

function toApiPipeline(config: PipelineConfig) {
  return {
    interpolate_missing: config.interpolate_missing,
    smoothing_method: config.smoothing_method,
    // Clamp locally: clearing the number input yields 0, which the API rejects
    // with a 422 while the operator is still typing.
    smoothing_window: Math.min(15, Math.max(1, Math.round(Number(config.smoothing_window) || 3))),
    aggregate_minutes: config.aggregate === "native" ? null : Number(config.aggregate),
    normalize: config.normalize,
    run_stationarity: config.run_stationarity,
  };
}

function nowForInput(): string {
  const date = new Date();
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export function DataPreprocessing() {
  const { activeSegmentId, activeSegment, refreshSegments } = useApp();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<IngestionMode>("simulator");
  const [notice, setNotice] = useState<{ tone: "success" | "warning" | "error"; text: string } | null>(
    null,
  );

  const [pipeline, setPipeline] = useState<PipelineConfig>(DEFAULT_PIPELINE);
  const [appliedPipeline, setAppliedPipeline] = useState<PipelineConfig>(DEFAULT_PIPELINE);
  const [chartMode, setChartMode] = useState<"compare" | "normalized">("compare");

  const [simHours, setSimHours] = useState(72);
  const [simStep, setSimStep] = useState(15);
  const [simReplace, setSimReplace] = useState(false);
  const [simSeed, setSimSeed] = useState("");

  const [file, setFile] = useState<File | null>(null);
  const [csvReplace, setCsvReplace] = useState(false);
  const [csvStep, setCsvStep] = useState(15);
  const [dragActive, setDragActive] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const [manualTimestamp, setManualTimestamp] = useState(nowForInput);
  const [manualCount, setManualCount] = useState("420");
  const [manualFactor, setManualFactor] = useState("1.00");
  const [manualDensity, setManualDensity] = useState("");
  const [manualStep] = useState(15);

  const [rangePreset, setRangePreset] = useState<RangePreset>("30d");
  const [rangeYear, setRangeYear] = useState(2018);
  const [rangeMonth, setRangeMonth] = useState(9);
  const [tablePage, setTablePage] = useState(0);

  const latestQuery = useQuery({
    queryKey: ["latest-reading", activeSegmentId],
    queryFn: () => api.readings(activeSegmentId!, { limit: 1 }),
    enabled: Boolean(activeSegmentId),
  });

  const rangeBounds = useMemo(() => {
    if (rangePreset === "month") {
      const start = new Date(Date.UTC(rangeYear, rangeMonth - 1, 1));
      const end = new Date(Date.UTC(rangeYear, rangeMonth, 0, 23, 59, 59));
      return { start: start.toISOString(), end: end.toISOString() };
    }
    const anchorIso = latestQuery.data?.rows?.[0]?.timestamp;
    if (!anchorIso) return null;
    const anchor = new Date(anchorIso);
    const days = rangePreset === "7d" ? 7 : rangePreset === "90d" ? 90 : 30;
    return {
      start: new Date(anchor.getTime() - days * 86_400_000).toISOString(),
      end: anchor.toISOString(),
    };
  }, [rangePreset, rangeYear, rangeMonth, latestQuery.data]);

  const readingsQuery = useQuery({
    queryKey: ["readings", activeSegmentId, rangeBounds],
    queryFn: () =>
      api.readings(activeSegmentId!, {
        limit: 1,
        start: rangeBounds?.start,
        end: rangeBounds?.end,
      }),
    enabled: Boolean(activeSegmentId) && rangeBounds !== null,
  });

  const preprocessQuery = useQuery<PreprocessResponse>({
    queryKey: ["preprocess", activeSegmentId, appliedPipeline, rangeBounds],
    queryFn: () =>
      api.preprocess(activeSegmentId!, toApiPipeline(appliedPipeline), rangeBounds ?? {}),
    enabled: Boolean(activeSegmentId) && rangeBounds !== null,
    staleTime: 20_000,
  });

  const invalidateData = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["readings"] }),
      queryClient.invalidateQueries({ queryKey: ["preprocess"] }),
      queryClient.invalidateQueries({ queryKey: ["overview"] }),
      queryClient.invalidateQueries({ queryKey: ["segments"] }),
      queryClient.invalidateQueries({ queryKey: ["models"] }),
      queryClient.invalidateQueries({ queryKey: ["alerts"] }),
      queryClient.invalidateQueries({ queryKey: ["prediction-runs"] }),
    ]);
    await refreshSegments();
  };

  const simulateMutation = useMutation<SimulateResponse, Error>({
    mutationFn: () =>
      api.simulate(activeSegmentId!, {
        hours: simHours,
        step_minutes: simStep,
        replace: simReplace,
        seed: simSeed ? Number(simSeed) : undefined,
      }),
    onSuccess: async (result) => {
      setNotice({
        tone: "success",
        text: `${formatNumber(result.inserted)} readings generated at ${result.step_minutes}-minute cadence over ${result.hours} hours${result.replaced ? " (store replaced)" : " (appended)"}.`,
      });
      await invalidateData();
    },
    onError: (error) => setNotice({ tone: "error", text: error.message }),
  });

  const csvMutation = useMutation<ImportResponse, Error>({
    mutationFn: () => {
      if (!file) throw new Error("Select a CSV file first");
      return api.importCsv(activeSegmentId!, file, csvReplace, csvStep);
    },
    onSuccess: async (result) => {
      setNotice({
        tone: result.skipped ? "warning" : "success",
        text: `${formatNumber(result.inserted)} rows imported${result.skipped ? `; ${result.skipped} rows rejected` : ""}.${
          result.errors.length ? ` ${result.errors[0]}` : ""
        }`,
      });
      setFile(null);
      await invalidateData();
    },
    onError: (error) => setNotice({ tone: "error", text: error.message }),
  });

  const manualMutation = useMutation({
    mutationFn: () =>
      api.addReading(activeSegmentId!, {
        timestamp: new Date(manualTimestamp).toISOString(),
        vehicle_count: Number(manualCount),
        external_factor: Number(manualFactor),
        density_vpkm: manualDensity ? Number(manualDensity) : undefined,
        step_minutes: manualStep,
      }),
    onSuccess: async () => {
      setNotice({ tone: "success", text: "Discrete-time reading appended to the corridor feed." });
      setManualCount("420");
      setManualTimestamp(nowForInput());
      await invalidateData();
    },
    onError: (error: Error) => setNotice({ tone: "error", text: error.message }),
  });

  const preprocessRows = preprocessQuery.data?.rows ?? [];
  const chartRows = useMemo(
    () =>
      downsample(
        preprocessRows.map((row) => ({
          timestamp: row.timestamp,
          raw: chartMode === "normalized" ? row.raw_display : row.raw_flow_vph,
          clean: chartMode === "normalized" ? row.clean_display : row.clean_flow_vph,
        })),
        CHART_POINT_LIMIT,
      ),
    [preprocessRows, chartMode],
  );
  const orderedTableRows = useMemo(() => [...preprocessRows].reverse(), [preprocessRows]);
  const tablePageCount = Math.max(1, Math.ceil(orderedTableRows.length / TABLE_PAGE_SIZE));
  const tableRows = useMemo(
    () =>
      orderedTableRows.slice(
        tablePage * TABLE_PAGE_SIZE,
        tablePage * TABLE_PAGE_SIZE + TABLE_PAGE_SIZE,
      ),
    [orderedTableRows, tablePage],
  );
  const rangeLabel = rangeBounds
    ? `${formatTimestamp(rangeBounds.start)} → ${formatTimestamp(rangeBounds.end)}`
    : "—";

  useEffect(() => {
    setTablePage(0);
  }, [rangeBounds, preprocessQuery.dataUpdatedAt]);

  useEffect(() => {
    if (tablePage >= tablePageCount) setTablePage(tablePageCount - 1);
  }, [tablePage, tablePageCount]);
  const stats = preprocessQuery.data?.stats;
  const stationarity = preprocessQuery.data?.stationarity.clean;
  const flowPreview = (Number(manualCount) || 0) * (60 / manualStep);

  const applyPipeline = () => {
    setAppliedPipeline({ ...pipeline });
    setChartMode(pipeline.normalize ? "normalized" : "compare");
    setNotice(null);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const dropped = event.dataTransfer.files?.[0];
    if (dropped) setFile(dropped);
  };

  const exportProcessed = () => {
    downloadCsv(
      `corridor-${activeSegment?.corridor_code ?? "export"}-cleaned.csv`,
      preprocessRows.map((row) => ({
        time_step_k: row.time_step_k,
        timestamp: row.timestamp,
        vehicle_count: row.vehicle_count,
        raw_flow_vph: row.raw_flow_vph,
        clean_flow_vph: row.clean_flow_vph,
        density_vpkm: row.clean_density_vpkm,
        external_factor: row.external_factor,
      })),
    );
  };

  const downloadTemplate = () => {
    downloadCsv("traffic-reading-template.csv", [
      {
        timestamp: new Date().toISOString(),
        vehicle_count: 412,
        density_vpkm: 24.8,
        flow_rate_vph: 1648,
        external_factor: 1.0,
      },
      {
        timestamp: new Date(Date.now() + 15 * 60_000).toISOString(),
        vehicle_count: 438,
        density_vpkm: 26.2,
        flow_rate_vph: 1752,
        external_factor: 1.02,
      },
    ]);
  };

  if (!activeSegmentId) return <EmptyState title="No corridor" description="Load the corridor registry first." />;

  return (
    <div>
      <PageHeader
        eyebrow="Data acquisition / preprocessing"
        title="Discrete-time dataset"
        description="Append observations, simulate an operational stream, upload counts, and condition the raw sequence x[k], y[k] before system identification."
        actions={
          <button
            type="button"
            className="btn-secondary"
            onClick={exportProcessed}
            disabled={!preprocessRows.length}
          >
            <Download size={14} />
            Export cleaned CSV
          </button>
        }
      />

      {notice ? (
        <div className="mb-4">
          <InlineNotice tone={notice.tone}>{notice.text}</InlineNotice>
        </div>
      ) : null}
      {preprocessQuery.error ? (
        <div className="mb-4">
          <ErrorNotice
            error={preprocessQuery.error as Error}
            onRetry={() => void preprocessQuery.refetch()}
          />
        </div>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-2 rounded border border-line bg-white px-3 py-2">
        <span className="flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-[0.1em] text-slate-500">
          <CalendarRange size={12} />
          Date range
        </span>
        <div className="flex overflow-hidden rounded border border-line">
          {RANGE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setRangePreset(option.value)}
              className={cn(
                "h-7 border-r border-line px-2.5 text-[10px] font-medium last:border-r-0",
                rangePreset === option.value
                  ? "bg-ink text-white"
                  : "bg-white text-slate-500 hover:bg-slate-50",
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        {rangePreset === "month" ? (
          <>
            <select
              className="field h-7 w-28 text-[11px]"
              value={rangeMonth}
              onChange={(event) => setRangeMonth(Number(event.target.value))}
              aria-label="Range month"
            >
              {MONTH_OPTIONS.map((label, index) => (
                <option key={label} value={index + 1}>
                  {label}
                </option>
              ))}
            </select>
            <select
              className="field h-7 w-24 text-[11px]"
              value={rangeYear}
              onChange={(event) => setRangeYear(Number(event.target.value))}
              aria-label="Range year"
            >
              {YEAR_OPTIONS.map((year) => (
                <option key={year} value={year}>
                  {year}
                </option>
              ))}
            </select>
          </>
        ) : null}
        <span className="mono ml-auto text-[9px] text-slate-400">
          {rangeLabel} · {formatNumber(readingsQuery.data?.total ?? 0)} stored hours
        </span>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.45fr)_minmax(340px,0.7fr)]">
        <Panel>
          <PanelHeader
            title="Reading ingestion"
            description="All writes are validated and persisted as time-indexed observations."
            icon={<UploadCloud size={15} />}
            actions={
              <div className="flex overflow-hidden rounded border border-line">
                {(
                  [
                    ["simulator", "Simulator", FlaskConical],
                    ["csv", "CSV import", FileSpreadsheet],
                    ["manual", "Manual log", Activity],
                  ] as const
                ).map(([value, label, Icon]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setMode(value)}
                    className={cn(
                      "flex h-7 items-center gap-1.5 border-r border-line px-2.5 text-[10px] font-medium last:border-r-0",
                      mode === value ? "bg-ink text-white" : "bg-white text-slate-500 hover:bg-slate-50",
                    )}
                  >
                    <Icon size={11} />
                    {label}
                  </button>
                ))}
              </div>
            }
          />
          <PanelBody>
            {mode === "simulator" ? (
              <div>
                <div className="grid gap-4 sm:grid-cols-3">
                  <div>
                    <label className="field-label" htmlFor="sim-hours">Window length</label>
                    <select
                      id="sim-hours"
                      className="field"
                      value={simHours}
                      onChange={(event) => setSimHours(Number(event.target.value))}
                    >
                      {[24, 48, 72, 96, 168].map((value) => (
                        <option key={value} value={value}>{value} hours</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="sim-step">Discrete cadence</label>
                    <select
                      id="sim-step"
                      className="field"
                      value={simStep}
                      onChange={(event) => setSimStep(Number(event.target.value))}
                    >
                      {[5, 15, 30, 60].map((value) => (
                        <option key={value} value={value}>{value} minutes</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="sim-seed">Stream seed</label>
                    <input
                      id="sim-seed"
                      className="field-mono"
                      placeholder="auto"
                      value={simSeed}
                      onChange={(event) => setSimSeed(event.target.value.replace(/[^0-9]/g, ""))}
                    />
                  </div>
                </div>
                <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded border border-slate-200 bg-slate-50 px-3 py-2.5 text-[11px] text-slate-600">
                  <input
                    type="checkbox"
                    checked={simReplace}
                    onChange={(event) => setSimReplace(event.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 accent-steel"
                  />
                  <span>
                    Replace the corridor store for this window. Uncheck to append the generated stream after the
                    latest observation. Ingested dataset corridors are protected and reject replacement.
                  </span>
                </label>
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => simulateMutation.mutate()}
                    disabled={simulateMutation.isPending}
                  >
                    <Play size={13} />
                    {simulateMutation.isPending ? "Generating stream…" : "Generate traffic stream"}
                  </button>
                  <p className="text-[11px] text-slate-500">
                    Commute peaks, weather multipliers, AR(1) disturbance and bottleneck releases.
                  </p>
                </div>
              </div>
            ) : null}

            {mode === "csv" ? (
              <div>
                <div
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={handleDrop}
                  className={cn(
                    "flex min-h-36 flex-col items-center justify-center rounded border border-dashed px-4 py-6 text-center transition-colors",
                    dragActive ? "border-telemetry bg-blue-50/60" : "border-line bg-slate-50",
                  )}
                >
                  <FileSpreadsheet size={24} className="text-slate-400" />
                  <p className="mt-2 text-[12px] font-medium text-ink">
                    {file ? file.name : "Drop a traffic count CSV"}
                  </p>
                  <p className="mt-1 max-w-md text-[11px] leading-5 text-slate-500">
                    UTF-8, up to 10,000 rows. Required: timestamp. Provide vehicle_count or flow_rate_vph. Optional:
                    density_vpkm, external_factor.
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button type="button" className="btn-secondary" onClick={() => fileInput.current?.click()}>
                      Browse file
                    </button>
                    <button type="button" className="btn-ghost" onClick={downloadTemplate}>
                      <Download size={12} /> Template
                    </button>
                  </div>
                  <input
                    ref={fileInput}
                    type="file"
                    accept=".csv,text/csv"
                    className="hidden"
                    onChange={(event) => setFile(event.target.files?.[0] ?? null)}
                  />
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto_auto]">
                  <label className="flex items-center gap-2 text-[11px] text-slate-600">
                    <input type="checkbox" checked={csvReplace} onChange={(event) => setCsvReplace(event.target.checked)} className="h-3.5 w-3.5 accent-steel" />
                    Replace existing readings
                  </label>
                  <label className="flex items-center gap-2 text-[11px] text-slate-600">
                    Cadence
                    <select className="field h-7 w-28 text-[11px]" value={csvStep} onChange={(event) => setCsvStep(Number(event.target.value))}>
                      {[5, 15, 30, 60].map((value) => (
                        <option key={value} value={value}>{value} min</option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => csvMutation.mutate()}
                    disabled={!file || csvMutation.isPending}
                  >
                    <UploadCloud size={13} />
                    {csvMutation.isPending ? "Importing…" : "Import CSV"}
                  </button>
                </div>
              </div>
            ) : null}

            {mode === "manual" ? (
              <form
                className="grid gap-4 sm:grid-cols-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  manualMutation.mutate();
                }}
              >
                <div>
                  <label className="field-label" htmlFor="manual-time">Observation timestamp</label>
                  <input
                    id="manual-time"
                    type="datetime-local"
                    className="field-mono"
                    value={manualTimestamp}
                    onChange={(event) => setManualTimestamp(event.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="manual-count">Vehicle count (15 min)</label>
                  <input
                    id="manual-count"
                    type="number"
                    min={0}
                    className="field-mono"
                    value={manualCount}
                    onChange={(event) => setManualCount(event.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="manual-factor">External factor</label>
                  <input
                    id="manual-factor"
                    type="number"
                    step="0.01"
                    min={0.5}
                    max={2}
                    className="field-mono"
                    value={manualFactor}
                    onChange={(event) => setManualFactor(event.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="manual-density">Density veh/km <span className="normal-case tracking-normal text-slate-400">(optional)</span></label>
                  <input
                    id="manual-density"
                    type="number"
                    step="0.1"
                    min={0}
                    className="field-mono"
                    placeholder="auto-calibrated"
                    value={manualDensity}
                    onChange={(event) => setManualDensity(event.target.value)}
                  />
                </div>
                <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
                  <p className="font-mono text-[10px] text-slate-500">
                    implied flow y[k] = {formatNumber(flowPreview)} vph
                  </p>
                  <button type="submit" className="btn-primary" disabled={manualMutation.isPending}>
                    <Check size={13} />
                    {manualMutation.isPending ? "Appending…" : "Append reading"}
                  </button>
                </div>
              </form>
            ) : null}
          </PanelBody>
        </Panel>

        <Panel>
          <PanelHeader
            title="Preprocessing pipeline"
            description="Operates on the stored sequence without inventing observations."
            icon={<SlidersHorizontal size={15} />}
          />
          <PanelBody className="space-y-3.5">
            <label className="flex items-center justify-between text-[11px] text-slate-600">
              Interpolate missing values
              <input
                type="checkbox"
                checked={pipeline.interpolate_missing}
                onChange={(event) => setPipeline({ ...pipeline, interpolate_missing: event.target.checked })}
                className="h-3.5 w-3.5 accent-steel"
              />
            </label>
            <div>
              <label className="field-label" htmlFor="smoothing">Noise smoothing</label>
              <select
                id="smoothing"
                className="field"
                value={pipeline.smoothing_method}
                onChange={(event) =>
                  setPipeline({ ...pipeline, smoothing_method: event.target.value as SmoothingMethod })
                }
              >
                <option value="none">None (raw sequence)</option>
                <option value="moving_average">Moving average</option>
                <option value="median">Median filter</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="field-label" htmlFor="window">Window</label>
                <input
                  id="window"
                  type="number"
                  min={1}
                  max={15}
                  className="field-mono"
                  value={pipeline.smoothing_window}
                  onChange={(event) =>
                    setPipeline({
                      ...pipeline,
                      smoothing_window: Math.min(15, Math.max(1, Number(event.target.value) || 1)),
                    })
                  }
                  disabled={pipeline.smoothing_method === "none"}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="aggregate">Time window</label>
                <select
                  id="aggregate"
                  className="field"
                  value={pipeline.aggregate}
                  onChange={(event) =>
                    setPipeline({ ...pipeline, aggregate: event.target.value as AggregateOption })
                  }
                >
                  <option value="native">Native cadence</option>
                  <option value="30">30 minutes</option>
                  <option value="60">1 hour</option>
                  <option value="120">2 hours</option>
                </select>
              </div>
            </div>
            <label className="flex items-center justify-between text-[11px] text-slate-600">
              Normalize to [0, 1]
              <input
                type="checkbox"
                checked={pipeline.normalize}
                onChange={(event) => setPipeline({ ...pipeline, normalize: event.target.checked })}
                className="h-3.5 w-3.5 accent-steel"
              />
            </label>
            <label className="flex items-center justify-between text-[11px] text-slate-600">
              Run ADF stationarity test
              <input
                type="checkbox"
                checked={pipeline.run_stationarity}
                onChange={(event) => setPipeline({ ...pipeline, run_stationarity: event.target.checked })}
                className="h-3.5 w-3.5 accent-steel"
              />
            </label>
            <button type="button" className="btn-primary w-full" onClick={applyPipeline}>
              <SlidersHorizontal size={13} />
              Apply pipeline
            </button>

            {preprocessQuery.data ? (
              <div className="space-y-2 border-t border-slate-100 pt-3">
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded border border-slate-200 bg-slate-50 px-2.5 py-2">
                    <p className="text-[9px] font-semibold uppercase tracking-[0.1em] text-slate-500">ADF p-value</p>
                    <p className="mono mt-1 text-[13px] font-medium text-ink">
                      {stationarity?.p_value !== null && stationarity?.p_value !== undefined
                        ? formatNumber(stationarity.p_value, 5)
                        : "—"}
                    </p>
                  </div>
                  <div className="rounded border border-slate-200 bg-slate-50 px-2.5 py-2">
                    <p className="text-[9px] font-semibold uppercase tracking-[0.1em] text-slate-500">Variance ratio</p>
                    <p className="mono mt-1 text-[13px] font-medium text-ink">
                      {formatNumber(stationarity?.variance_ratio, 3)}
                    </p>
                  </div>
                </div>
                <div className="rounded border border-slate-200 px-2.5 py-2 text-[10px] leading-4 text-slate-500">
                  {stationarity?.available ? (
                    <span className={stationarity.is_stationary ? "text-free" : "text-building"}>
                      {stationarity.is_stationary ? "Stationary" : "Non-stationary"} · {stationarity.message}
                    </span>
                  ) : (
                    stationarity?.message ?? "Run the pipeline to test stationarity."
                  )}
                </div>
                {preprocessQuery.data.aggregation_note ? (
                  <p className="text-[10px] leading-4 text-building">{preprocessQuery.data.aggregation_note}</p>
                ) : null}
              </div>
            ) : null}
          </PanelBody>
        </Panel>
      </div>

      <Panel className="mt-4">
        <PanelHeader
          title="Raw versus cleaned sequence"
          description={
            stats
              ? `${formatNumber(stats.observations)} discrete steps · ${preprocessQuery.data?.output_step_minutes}-minute cadence · ${stats.smoothing_method.replaceAll("_", " ")} filter`
              : "Apply a pipeline to compare x[k] and y[k]."
          }
          icon={<Activity size={15} />}
          actions={
            <div className="flex items-center gap-2">
              <span className="hidden text-[9px] uppercase tracking-[0.1em] text-slate-400 sm:inline">Display</span>
              <div className="flex overflow-hidden rounded border border-line">
                <button
                  type="button"
                  onClick={() => setChartMode("compare")}
                  className={cn(
                    "h-7 px-2.5 text-[9px] font-medium",
                    chartMode === "compare" ? "bg-ink text-white" : "bg-white text-slate-500",
                  )}
                >
                  Engineering units
                </button>
                <button
                  type="button"
                  onClick={() => setChartMode("normalized")}
                  disabled={!stats?.normalized}
                  className={cn(
                    "h-7 border-l border-line px-2.5 text-[9px] font-medium disabled:cursor-not-allowed disabled:text-slate-300",
                    chartMode === "normalized" ? "bg-ink text-white" : "bg-white text-slate-500",
                  )}
                >
                  Normalized
                </button>
              </div>
            </div>
          }
        />
        <div className="flex flex-wrap gap-5 border-b border-slate-100 px-4 py-2.5 text-[10px] text-slate-500">
          <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-slate-400" /> Raw y[k]</span>
          <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-telemetry" /> Cleaned y[k]</span>
          <span className="mono ml-auto text-[9px] text-slate-400">
            missing imputed: {stats?.missing_imputed ?? 0}
          </span>
        </div>
        <PanelBody className="pt-3">
          {preprocessQuery.isLoading || latestQuery.isLoading ? (
            <div className="flex h-[300px] items-center justify-center font-mono text-[11px] text-slate-500">
              Running preprocessing pipeline…
            </div>
          ) : chartRows.length ? (
            <div className="h-[300px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartRows} margin={{ top: 6, right: 12, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke="#e2e8f0" strokeDasharray="2 4" vertical={false} />
                  <XAxis dataKey="timestamp" tickFormatter={(value: string) => formatTime(value)} minTickGap={40} />
                  <YAxis
                    tickFormatter={(value: number) => formatNumber(value, chartMode === "normalized" ? 2 : 0)}
                    width={50}
                    label={{
                      value: chartMode === "normalized" ? "scaled" : "vph",
                      angle: -90,
                      position: "insideLeft",
                      fill: "#94a3b8",
                      fontSize: 9,
                    }}
                  />
                  <Tooltip
                    content={<TelemetryTooltip unit={chartMode === "normalized" ? "scaled" : "vph"} labels={{ raw: "Raw flow", clean: "Cleaned flow" }} />}
                    cursor={{ stroke: "#94a3b8", strokeDasharray: "3 3" }}
                  />
                  <Line type="monotone" dataKey="raw" name="Raw flow" stroke="#94a3b8" strokeWidth={1.2} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="clean" name="Cleaned flow" stroke="#0369A1" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <EmptyState
              title="No observations in pipeline"
              description="Generate or import a corridor stream, then rerun the preprocessing pipeline."
              icon={<FlaskConical size={18} />}
            />
          )}
        </PanelBody>
      </Panel>

      <Panel className="mt-4">
        <PanelHeader
          title="Discrete-time dataset"
          description={`${formatNumber(preprocessRows.length)} rows in range · page ${tablePage + 1} of ${tablePageCount}`}
          icon={<Table2 size={15} />}
          actions={
            <span className="mono text-[9px] uppercase tracking-[0.1em] text-slate-400">
              store rows: {formatNumber(readingsQuery.data?.total ?? 0)}
            </span>
          }
        />
        <div className="max-h-[430px] overflow-auto">
          <table className="data-table min-w-[1060px]">
            <thead className="sticky top-0 z-10">
              <tr>
                <th>k</th>
                <th>Timestamp</th>
                <th>Vehicles</th>
                <th>Raw y[k]</th>
                <th>Cleaned y[k]</th>
                <th>Δ</th>
                <th>Density</th>
                <th>x[k] factor</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {tableRows.map((row) => {
                const delta = row.clean_flow_vph - row.raw_flow_vph;
                return (
                  <tr key={`${row.time_step_k}-${row.timestamp}`}>
                    <td className="mono text-slate-500">{row.time_step_k}</td>
                    <td className="mono text-[11px]">{formatTimestamp(row.timestamp)}</td>
                    <td className="mono">{formatNumber(row.vehicle_count)}</td>
                    <td className="mono">{formatNumber(row.raw_flow_vph)}</td>
                    <td className="mono font-medium text-ink">{formatNumber(row.clean_flow_vph)}</td>
                    <td className={cn("mono", Math.abs(delta) < 0.05 ? "text-slate-400" : delta > 0 ? "text-free" : "text-building")}>
                      {delta > 0 ? "+" : ""}{formatNumber(delta, 1)}
                    </td>
                    <td className="mono">{formatNumber(row.clean_density_vpkm, 1)}</td>
                    <td className="mono">{formatNumber(row.external_factor, 2)}</td>
                    <td>
                      <span className={cn("text-[10px] font-medium", row.is_cleaned ? "text-telemetry" : "text-slate-400")}>
                        {row.is_cleaned ? "cleaned" : "raw"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!tableRows.length ? (
            <EmptyState title="No rows" description="There is no discrete-time data for this corridor yet." />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-3 py-2">
          <span className="mono text-[9px] text-slate-400">
            rows {orderedTableRows.length ? tablePage * TABLE_PAGE_SIZE + 1 : 0}–
            {Math.min((tablePage + 1) * TABLE_PAGE_SIZE, orderedTableRows.length)} of{" "}
            {formatNumber(orderedTableRows.length)}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="btn-ghost h-7 px-2 text-[10px]"
              onClick={() => setTablePage((page) => Math.max(0, page - 1))}
              disabled={tablePage <= 0}
            >
              <ChevronLeft size={12} /> Prev
            </button>
            <span className="mono px-1 text-[10px] text-slate-500">
              {tablePage + 1} / {tablePageCount}
            </span>
            <button
              type="button"
              className="btn-ghost h-7 px-2 text-[10px]"
              onClick={() => setTablePage((page) => Math.min(tablePageCount - 1, page + 1))}
              disabled={tablePage >= tablePageCount - 1}
            >
              Next <ChevronRight size={12} />
            </button>
          </div>
        </div>
      </Panel>
    </div>
  );
}
