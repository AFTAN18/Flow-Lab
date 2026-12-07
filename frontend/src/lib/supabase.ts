import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const url = (import.meta.env.VITE_SUPABASE_URL ?? "").trim();
const anonKey = (
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ??
  import.meta.env.VITE_SUPABASE_ANON_KEY ??
  ""
).trim();

export const supabaseConfigured = Boolean(url && anonKey);

export const supabase: SupabaseClient | null = supabaseConfigured
  ? createClient(url, anonKey, {
      auth: { persistSession: false },
      realtime: { params: { eventsPerSecond: 2 } },
    })
  : null;

/**
 * Subscribe to changes on the congestion_alerts table when a Supabase anon key
 * is provided. The hook is intentionally a no-op in local SQLite mode.
 */
export function subscribeToAlerts(onChange: () => void): () => void {
  if (!supabase) return () => undefined;
  const channel = supabase
    .channel("traffic-alerts-console")
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "congestion_alerts" },
      () => onChange(),
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(channel);
  };
}
