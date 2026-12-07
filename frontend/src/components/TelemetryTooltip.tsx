import { formatNumber, formatTimestamp } from "../lib/format";

interface TooltipEntry {
  name?: string;
  value?: number | string;
  color?: string;
  dataKey?: string | number;
  payload?: Record<string, unknown>;
}

interface TelemetryTooltipProps {
  active?: boolean;
  payload?: TooltipEntry[];
  label?: string | number;
  unit?: string;
  labels?: Record<string, string>;
}

export function TelemetryTooltip({
  active,
  payload,
  label,
  unit = "vph",
  labels,
}: TelemetryTooltipProps) {
  if (!active || !payload?.length) return null;
  const displayLabel =
    typeof label === "string" && label.includes("T") ? formatTimestamp(label) : String(label ?? "");
  return (
    <div className="min-w-44 border border-line bg-white px-3 py-2 shadow-lg">
      <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-slate-500">
        {displayLabel}
      </p>
      <div className="space-y-1">
        {payload
          .filter((entry) => entry.value !== null && entry.value !== undefined)
          .map((entry) => (
            <div
              key={`${entry.dataKey}-${entry.name}`}
              className="flex items-center justify-between gap-5 text-[11px]"
            >
              <span className="flex items-center gap-1.5 text-slate-600">
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: entry.color ?? "#64748b" }}
                />
                {labels?.[String(entry.dataKey)] ?? entry.name}
              </span>
              <span className="mono font-medium text-ink">
                {formatNumber(Number(entry.value), 1)}
                <span className="ml-1 text-[9px] text-slate-400">{unit}</span>
              </span>
            </div>
          ))}
      </div>
    </div>
  );
}
