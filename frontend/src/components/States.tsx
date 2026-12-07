import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, Loader2, RadioTower } from "lucide-react";
import { cn } from "../lib/format";

export function LoadingPanel({ label = "Loading telemetry…", className }: { label?: string; className?: string }) {
  return (
    <div className={cn("panel flex min-h-48 items-center justify-center", className)}>
      <div className="flex items-center gap-2 text-[12px] text-slate-500">
        <Loader2 size={15} className="animate-spin text-telemetry" />
        <span className="font-mono">{label}</span>
      </div>
    </div>
  );
}

export function ErrorNotice({ error, onRetry }: { error: Error | string; onRetry?: () => void }) {
  const message = typeof error === "string" ? error : error.message;
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 rounded border border-red-200 bg-red-50 px-3 py-2.5 text-[12px] text-congested">
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
        <span>{message}</span>
      </div>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="font-semibold underline underline-offset-2">
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function InlineNotice({
  tone = "info",
  children,
}: {
  tone?: "info" | "success" | "warning" | "error";
  children: ReactNode;
}) {
  const styles = {
    info: "border-blue-200 bg-blue-50 text-blue-900",
    success: "border-green-200 bg-green-50 text-green-900",
    warning: "border-amber-200 bg-amber-50 text-amber-900",
    error: "border-red-200 bg-red-50 text-red-900",
  };
  const Icon = tone === "success" ? CheckCircle2 : tone === "info" ? Info : AlertTriangle;
  return (
    <div className={cn("flex items-start gap-2 rounded border px-3 py-2.5 text-[12px] leading-5", styles[tone])}>
      <Icon size={14} className="mt-0.5 shrink-0" />
      <div>{children}</div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
  icon,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="flex min-h-52 flex-col items-center justify-center px-6 py-10 text-center">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded border border-line bg-slate-50 text-slate-500">
        {icon ?? <RadioTower size={18} />}
      </div>
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <p className="mt-1 max-w-md text-xs leading-5 text-slate-500">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
