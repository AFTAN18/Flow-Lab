import { useMemo, useState } from "react";
import katex from "katex";
import { Check, Copy } from "lucide-react";
import { cn } from "../lib/format";

export function EquationBlock({
  label,
  latex,
  note,
  className,
}: {
  label: string;
  latex: string;
  note?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const html = useMemo(
    () =>
      katex.renderToString(latex, {
        throwOnError: false,
        displayMode: true,
        strict: false,
        output: "html",
      }),
    [latex],
  );

  const copy = async () => {
    await navigator.clipboard.writeText(latex);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className={cn("rounded border border-slate-200 bg-slate-50/70", className)}>
      <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">{label}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-500 hover:text-ink"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? "Copied" : "Copy LaTeX"}
        </button>
      </div>
      <div
        className="overflow-x-auto px-4 py-4 text-ink"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {note ? <p className="border-t border-slate-200 px-3 py-2 text-[10px] text-slate-500">{note}</p> : null}
    </div>
  );
}
