import type { ReactNode } from "react";
import { cn, severityStyle } from "../lib/format";

export function StatusBadge({
  status,
  children,
  dot = true,
  className,
}: {
  status: string;
  children?: ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span className={cn("chip", severityStyle[status] ?? "border-line bg-slate-50 text-slate-600", className)}>
      {dot ? <span className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
      {children ?? status.replaceAll("_", " ").toLowerCase()}
    </span>
  );
}

export function ConnectionBadge({
  mode,
  detail,
}: {
  mode: "supabase" | "local" | "local-fallback";
  detail?: string;
}) {
  const online = mode === "supabase";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 rounded border px-2 py-1 font-mono text-[10px] font-medium uppercase tracking-[0.08em]",
        online
          ? "border-green-200 bg-green-50 text-free"
          : "border-amber-200 bg-amber-50 text-building",
      )}
      title={detail}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", online ? "bg-free" : "bg-building")} />
      {online ? "Supabase online" : mode === "local-fallback" ? "Local fallback" : "Local SQLite"}
    </span>
  );
}
