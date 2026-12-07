import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import {
  Activity,
  Bell,
  ChevronDown,
  Database,
  Menu,
  RefreshCw,
  Route,
  Sigma,
  TrendingUp,
  X,
} from "lucide-react";
import { cn, formatTime } from "../lib/format";
import { useApp } from "../context/AppContext";
import { ConnectionBadge } from "./StatusBadge";

const NAV_GROUPS = [
  {
    label: "Operations",
    items: [
      { to: "/", label: "Overview", icon: Activity, end: true },
      { to: "/data", label: "Data & preprocessing", icon: Database },
    ],
  },
  {
    label: "Modelling",
    items: [
      { to: "/workbench", label: "Z-transform workbench", icon: Sigma },
      { to: "/forecast", label: "Forecast & validation", icon: TrendingUp },
      { to: "/alerts", label: "Alerts & feedback", icon: Bell },
    ],
  },
];

const PageTitles: Record<string, string> = {
  "/": "Network overview",
  "/data": "Data acquisition",
  "/workbench": "System identification",
  "/forecast": "Forecast validation",
  "/alerts": "Alert operations",
};

function BrandMark() {
  return (
    <svg width="28" height="28" viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="26" height="26" rx="3" stroke="#94A3B8" strokeWidth="1" />
      <path d="M6 21V13H11V21" stroke="#E2E8F0" strokeWidth="1.2" />
      <path d="M12 21V8H17V21" stroke="#E2E8F0" strokeWidth="1.2" />
      <path d="M18 21V11H23V21" stroke="#E2E8F0" strokeWidth="1.2" />
      <circle cx="20.5" cy="7" r="2" fill="#38BDF8" />
    </svg>
  );
}

function Sidebar({ mobileOpen, close }: { mobileOpen: boolean; close: () => void }) {
  const { health, activeSegment } = useApp();
  return (
    <>
      {mobileOpen ? (
        <button
          type="button"
          aria-label="Close navigation"
          className="fixed inset-0 z-40 bg-slate-950/40 lg:hidden"
          onClick={close}
        />
      ) : null}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-[252px] flex-col bg-ink text-slate-200 transition-transform duration-200 lg:translate-x-0",
          mobileOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex h-16 items-center justify-between border-b border-slate-800 px-5">
          <div className="flex items-center gap-3">
            <BrandMark />
            <div>
              <p className="font-mono text-[14px] font-semibold leading-none tracking-[-0.02em] text-white">
                FLOW<span className="text-slate-500">//</span>LAB
              </p>
              <p className="mt-1.5 text-[8px] font-medium uppercase tracking-[0.18em] text-slate-500">
                Transport Dynamics Unit
              </p>
            </div>
          </div>
          <button type="button" onClick={close} className="text-slate-400 hover:text-white lg:hidden">
            <X size={18} />
          </button>
        </div>

        <div className="border-b border-slate-800 px-5 py-4">
          <p className="text-[8px] font-semibold uppercase tracking-[0.18em] text-slate-500">Active corridor</p>
          <p className="mt-1 truncate text-[12px] font-medium text-slate-100">
            {activeSegment?.name ?? "No corridor selected"}
          </p>
          <p className="mt-0.5 font-mono text-[9px] uppercase tracking-[0.12em] text-slate-500">
            {activeSegment?.corridor_code ?? "—"} · {activeSegment?.lane_count ?? 0} lanes
          </p>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="mb-5">
              <p className="mb-1.5 px-2 text-[8px] font-semibold uppercase tracking-[0.18em] text-slate-600">
                {group.label}
              </p>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.end}
                      className={({ isActive }) =>
                        cn(
                          "group flex h-9 items-center gap-2.5 rounded-sm border-l-2 px-2.5 text-[12px] transition-colors",
                          isActive
                            ? "border-sky-400 bg-slate-800 font-medium text-white"
                            : "border-transparent text-slate-400 hover:bg-slate-900 hover:text-slate-200",
                        )
                      }
                    >
                      <Icon size={15} strokeWidth={1.8} />
                      <span className="truncate">{item.label}</span>
                    </NavLink>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        <div className="border-t border-slate-800 p-4">
          <div className="rounded border border-slate-800 bg-slate-900/70 px-3 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[9px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                Model engine
              </span>
              <span className="flex items-center gap-1 font-mono text-[9px] text-emerald-400">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                online
              </span>
            </div>
            <p className="mt-1.5 truncate font-mono text-[9px] text-slate-400">
              {health?.mode === "supabase" ? "supabase/postgres" : "sqlite/local"}
            </p>
          </div>
          <p className="mt-3 flex items-center justify-between font-mono text-[8px] uppercase tracking-[0.12em] text-slate-600">
            <span>ARX / Z-domain</span>
            <span>v{health?.version ?? "1.0.0"}</span>
          </p>
        </div>
      </aside>
    </>
  );
}

function Header({ openNav }: { openNav: () => void }) {
  const {
    activeSegment,
    activeSegmentId,
    setActiveSegmentId,
    segments,
    health,
    lastSync,
    refresh,
  } = useApp();
  const location = useLocation();
  const [refreshing, setRefreshing] = useState(false);

  const doRefresh = async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      window.setTimeout(() => setRefreshing(false), 350);
    }
  };

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b border-line bg-white px-4 lg:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          onClick={openNav}
          className="flex h-8 w-8 items-center justify-center rounded border border-line text-slate-600 hover:bg-slate-50 lg:hidden"
          aria-label="Open navigation"
        >
          <Menu size={17} />
        </button>
        <div className="hidden items-center gap-2 text-[10px] font-medium uppercase tracking-[0.12em] text-slate-400 md:flex">
          <span>Traffic operations</span>
          <span>/</span>
          <span className="text-slate-600">{PageTitles[location.pathname] ?? "Console"}</span>
        </div>
        <div className="relative ml-1 md:ml-5">
          <div className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-slate-400">
            <Route size={14} />
          </div>
          <select
            value={activeSegmentId ?? ""}
            onChange={(event) => setActiveSegmentId(event.target.value)}
            className="h-9 w-[230px] appearance-none rounded border border-line bg-slate-50 pl-8 pr-8 text-[12px] font-medium text-ink hover:border-slate-400 focus:border-telemetry focus:outline-none"
            aria-label="Select corridor"
          >
            {segments.map((segment) => (
              <option key={segment.id} value={segment.id}>
                {segment.corridor_code} — {segment.name}
              </option>
            ))}
          </select>
          <ChevronDown size={13} className="pointer-events-none absolute right-2.5 top-3 text-slate-400" />
        </div>
      </div>

      <div className="flex items-center gap-2.5">
        <div className="hidden text-right xl:block">
          <p className="text-[8px] font-semibold uppercase tracking-[0.14em] text-slate-400">Last sync</p>
          <p className="font-mono text-[10px] text-slate-600">{formatTime(lastSync.toISOString())}</p>
        </div>
        <ConnectionBadge
          mode={health?.mode ?? "local"}
          detail={health?.database}
        />
        <span className="hidden h-6 w-px bg-line sm:block" />
        <div className="hidden items-center gap-2 sm:flex">
          <span className="h-1.5 w-1.5 rounded-full bg-free" />
          <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-slate-500">
            {activeSegment?.latest_reading ? "stream live" : "no feed"}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void doRefresh()}
          className="flex h-8 w-8 items-center justify-center rounded border border-line text-slate-500 hover:border-slate-400 hover:bg-slate-50 hover:text-ink"
          aria-label="Refresh console"
        >
          <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
        </button>
      </div>
    </header>
  );
}

export function AppShell() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  return (
    <div className="min-h-screen bg-canvas">
      <Sidebar mobileOpen={mobileOpen} close={() => setMobileOpen(false)} />
      <div className="lg:pl-[252px]">
        <Header openNav={() => setMobileOpen(true)} />
        <main className="mx-auto w-full max-w-[1640px] px-4 py-5 lg:px-6 lg:py-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
