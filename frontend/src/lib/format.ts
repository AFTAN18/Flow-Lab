import clsx, { type ClassValue } from "clsx";
import type { CongestionLevel, Severity } from "./types";

export function cn(...values: ClassValue[]): string {
  return clsx(values);
}

export function formatNumber(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function formatMetric(value: number | null | undefined, digits = 3): string {
  return formatNumber(value, digits);
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${formatNumber(value * 100, digits)}%`;
}

export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(date);
}

export function relativeTime(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
  ];
  for (const [unit, factor] of units) {
    if (Math.abs(seconds) >= factor || unit === "second") {
      return formatter.format(Math.round(seconds / factor), unit);
    }
  }
  return "now";
}

export function congestionLabel(level: CongestionLevel | Severity | string): string {
  if (level === "FREE_FLOW") return "Free flow";
  if (level === "WARNING") return "Warning";
  if (level === "CRITICAL") return "Critical";
  return level;
}

export const severityStyle: Record<string, string> = {
  FREE_FLOW: "border-green-200 bg-green-50 text-free",
  WARNING: "border-amber-200 bg-amber-50 text-building",
  CRITICAL: "border-red-200 bg-red-50 text-congested",
  FREE: "border-green-200 bg-green-50 text-free",
  MODERATE: "border-amber-200 bg-amber-50 text-building",
  CONGESTED: "border-red-200 bg-red-50 text-congested",
};

export function metricTone(value: number | null | undefined, kind: "positive" | "error" = "positive"): string {
  if (value === null || value === undefined) return "text-slate-400";
  if (kind === "error") {
    return value <= 0.08 ? "text-free" : value <= 0.15 ? "text-building" : "text-congested";
  }
  return value >= 0.85 ? "text-free" : value >= 0.65 ? "text-building" : "text-congested";
}

export function downloadCsv(filename: string, rows: Array<Record<string, unknown>>): void {
  if (!rows.length) return;
  const headers = Object.keys(rows[0]);
  const escape = (value: unknown): string => {
    const text = value === null || value === undefined ? "" : String(value);
    if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  };
  const csv = [
    headers.join(","),
    ...rows.map((row) => headers.map((header) => escape(row[header])).join(",")),
  ].join("\n");
  const blob = new Blob([`\ufeff${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
