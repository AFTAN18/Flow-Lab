import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { Health, RoadSegment } from "../lib/types";

interface AppContextValue {
  segments: RoadSegment[];
  activeSegment: RoadSegment | undefined;
  activeSegmentId: string | null;
  setActiveSegmentId: (id: string) => void;
  health: Health | undefined;
  segmentsLoading: boolean;
  segmentsError: Error | null;
  healthError: Error | null;
  lastSync: Date;
  refresh: () => Promise<void>;
  refreshSegments: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);
const STORAGE_KEY = "flowlab.activeSegment";

export function AppProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [activeSegmentId, setActiveSegmentIdState] = useState<string | null>(
    () => window.localStorage.getItem(STORAGE_KEY),
  );
  const [lastSync, setLastSync] = useState(new Date());

  const segmentsQuery = useQuery({
    queryKey: ["segments"],
    queryFn: api.segments,
    staleTime: 15_000,
    refetchInterval: 45_000,
  });

  const healthQuery = useQuery({
    queryKey: ["health"],
    queryFn: api.health,
    staleTime: 20_000,
    refetchInterval: 30_000,
    retry: 1,
  });

  const segments = segmentsQuery.data ?? [];

  useEffect(() => {
    if (!segments.length) return;
    const exists = activeSegmentId && segments.some((segment) => segment.id === activeSegmentId);
    if (!exists) {
      const first = segments[0].id;
      setActiveSegmentIdState(first);
      window.localStorage.setItem(STORAGE_KEY, first);
    }
  }, [activeSegmentId, segments]);

  useEffect(() => {
    if (segmentsQuery.dataUpdatedAt) setLastSync(new Date(segmentsQuery.dataUpdatedAt));
  }, [segmentsQuery.dataUpdatedAt]);

  const setActiveSegmentId = (id: string) => {
    setActiveSegmentIdState(id);
    window.localStorage.setItem(STORAGE_KEY, id);
  };

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["segments"] }),
      queryClient.invalidateQueries({ queryKey: ["health"] }),
      queryClient.invalidateQueries({ queryKey: ["overview"] }),
      queryClient.invalidateQueries({ queryKey: ["readings"] }),
      queryClient.invalidateQueries({ queryKey: ["preprocess"] }),
      queryClient.invalidateQueries({ queryKey: ["models"] }),
      queryClient.invalidateQueries({ queryKey: ["alerts"] }),
      queryClient.invalidateQueries({ queryKey: ["prediction-runs"] }),
    ]);
    setLastSync(new Date());
  };

  const refreshSegments = async () => {
    await queryClient.invalidateQueries({ queryKey: ["segments"] });
  };

  const activeSegment = useMemo(
    () => segments.find((segment) => segment.id === activeSegmentId),
    [activeSegmentId, segments],
  );

  const value: AppContextValue = {
    segments,
    activeSegment,
    activeSegmentId,
    setActiveSegmentId,
    health: healthQuery.data,
    segmentsLoading: segmentsQuery.isLoading,
    segmentsError: segmentsQuery.error as Error | null,
    healthError: healthQuery.error as Error | null,
    lastSync,
    refresh,
    refreshSegments,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const context = useContext(AppContext);
  if (!context) throw new Error("useApp must be used inside AppProvider");
  return context;
}
