import type { ReactNode } from "react";
import { cn } from "../lib/format";

export function KpiCard({
  label,
  value,
  unit,
  icon,
  footer,
  tone = "neutral",
  progress,
}: {
  label: string;
  value: string;
  unit?: string;
  icon: ReactNode;
  footer?: ReactNode;
  tone?: "neutral" | "free" | "building" | "critical";
  progress?: number;
}) {
  const toneClass = {
    neutral: "bg-slate-50 text-slate-600 border-slate-200",
    free: "bg-green-50 text-free border-green-200",
    building: "bg-amber-50 text-building border-amber-200",
    critical: "bg-red-50 text-congested border-red-200",
  }[tone];

  const barClass = {
    neutral: "bg-telemetry",
    free: "bg-free",
    building: "bg-building",
    critical: "bg-congested",
  }[tone];

  return (
    <div className="panel overflow-hidden">
      <div className="flex items-start justify-between px-4 pt-4">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">{label}</p>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="mono text-[27px] font-semibold leading-none tracking-[-0.05em] text-ink">
              {value}
            </span>
            {unit ? <span className="font-mono text-[10px] uppercase text-slate-400">{unit}</span> : null}
          </div>
        </div>
        <span className={cn("flex h-8 w-8 items-center justify-center rounded border", toneClass)}>{icon}</span>
      </div>
      {progress !== undefined ? (
        <div className="mx-4 mt-4 h-1 overflow-hidden rounded-full bg-slate-100">
          <div
            className={cn("h-full rounded-full transition-all", barClass)}
            style={{ width: `${Math.min(Math.max(progress * 100, 0), 100)}%` }}
          />
        </div>
      ) : null}
      <div className="mt-3 flex min-h-9 items-center border-t border-slate-100 bg-slate-50/60 px-4 py-2 text-[11px] text-slate-500">
        {footer}
      </div>
    </div>
  );
}
