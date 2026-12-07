import type { ReactNode } from "react";

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string;
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-telemetry" />
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">
            {eyebrow}
          </p>
        </div>
        <h1 className="text-[26px] font-semibold tracking-[-0.035em] text-ink">{title}</h1>
        <p className="mt-1 max-w-3xl text-[13px] leading-5 text-slate-500">{description}</p>
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
