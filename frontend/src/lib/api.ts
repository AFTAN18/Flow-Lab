import type {
  Alert,
  FitResponse,
  Health,
  ImportResponse,
  ModelConfig,
  Overview,
  PredictionResponse,
  PredictionRun,
  PreprocessResponse,
  ReadingsResponse,
  Reading,
  RecalibrateResponse,
  RoadSegment,
  SimulateResponse,
  TrainResponse,
} from "./types";

const DEFAULT_API_BASE = import.meta.env.DEV ? "http://localhost:8000" : "";
const API_BASE = (import.meta.env.VITE_API_URL ?? DEFAULT_API_BASE).replace(/\/$/, "");

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const payload = (await response.json()) as { detail?: unknown };
      if (typeof payload.detail === "string") {
        message = payload.detail;
      } else if (payload.detail && typeof payload.detail === "object") {
        const detail = payload.detail as { message?: string; errors?: string[] };
        message = [detail.message, ...(detail.errors ?? [])].filter(Boolean).join(" · ");
      } else if (Array.isArray(payload.detail)) {
        message = payload.detail
          .map((item: { msg?: string }) => item.msg ?? "Invalid request")
          .join(" · ");
      }
    } catch {
      // Keep status message when the body is not JSON.
    }
    throw new ApiError(message, response.status);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export const api = {
  baseUrl: API_BASE,

  health: () => request<Health>("/api/health"),

  segments: () => request<RoadSegment[]>("/api/segments"),

  overview: (segmentId: string, window = 48) =>
    request<Overview>(`/api/segments/${segmentId}/overview?window=${window}`),

  readings: (
    segmentId: string,
    options: { limit?: number; start?: string | null; end?: string | null; offset?: number } = {},
  ) => {
    const params = new URLSearchParams();
    params.set("limit", String(options.limit ?? 500));
    if (options.start) params.set("start", options.start);
    if (options.end) params.set("end", options.end);
    if (options.offset) params.set("offset", String(options.offset));
    return request<ReadingsResponse>(`/api/segments/${segmentId}/readings?${params.toString()}`);
  },

  addReading: (
    segmentId: string,
    payload: {
      timestamp?: string;
      vehicle_count: number;
      external_factor: number;
      density_vpkm?: number;
      step_minutes?: number;
    },
  ) =>
    request<{ ok: boolean; reading: Reading }>(`/api/segments/${segmentId}/readings`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  simulate: (
    segmentId: string,
    payload: { hours: number; step_minutes: number; replace: boolean; seed?: number },
  ) =>
    request<SimulateResponse>(`/api/segments/${segmentId}/simulate`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  importCsv: (segmentId: string, file: File, replace: boolean, stepMinutes: number) => {
    const form = new FormData();
    form.append("file", file);
    form.append("replace", String(replace));
    form.append("step_minutes", String(stepMinutes));
    return request<ImportResponse>(`/api/segments/${segmentId}/import-csv`, {
      method: "POST",
      body: form,
    });
  },

  preprocess: (
    segmentId: string,
    payload: {
      interpolate_missing: boolean;
      smoothing_method: string;
      smoothing_window: number;
      aggregate_minutes: number | null;
      normalize: boolean;
      run_stationarity: boolean;
    },
    range: { start?: string | null; end?: string | null } = {},
  ) => {
    const params = new URLSearchParams();
    if (range.start) params.set("start", range.start);
    if (range.end) params.set("end", range.end);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return request<PreprocessResponse>(`/api/segments/${segmentId}/preprocess${suffix}`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  models: (segmentId: string) =>
    request<ModelConfig[]>(`/api/segments/${segmentId}/models`),

  model: (modelId: string) => request<ModelConfig>(`/api/models/${modelId}`),

  fitModel: (
    segmentId: string,
    payload: {
      order_n: number;
      order_m: number;
      estimation_method: string;
      train_ratio: number;
      seasonal_lag?: number | null;
      write_alerts?: boolean;
    },
  ) =>
    request<FitResponse>(`/api/segments/${segmentId}/models`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  train: (payload: {
    segment_id?: string;
    order_n?: number;
    order_m?: number;
    estimation_method?: string;
    train_ratio?: number;
    horizon?: number;
    seasonal_lag?: number | null;
    write_alerts?: boolean;
    save?: boolean;
  }) =>
    request<TrainResponse>("/api/train", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  predict: (modelId: string, payload: { horizon: number; train_ratio?: number; write_alerts?: boolean }) =>
    request<PredictionResponse>(`/api/models/${modelId}/predict`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  recalibrate: (modelId: string, payload: { train_ratio: number; lookback?: number }) =>
    request<RecalibrateResponse>(`/api/models/${modelId}/recalibrate`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  alerts: (segmentId?: string, activeOnly = true) => {
    const params = new URLSearchParams();
    if (segmentId) params.set("segment_id", segmentId);
    params.set("active_only", String(activeOnly));
    params.set("limit", "250");
    return request<Alert[]>(`/api/alerts?${params.toString()}`);
  },

  acknowledgeAlert: (alertId: string, acknowledged = true) =>
    request<{ ok: boolean; alert: Alert }>(`/api/alerts/${alertId}`, {
      method: "PATCH",
      body: JSON.stringify({ acknowledged }),
    }),

  acknowledgeAll: (segmentId?: string) =>
    request<{ ok: boolean; acknowledged: number }>(
      `/api/alerts/acknowledge-all${segmentId ? `?segment_id=${segmentId}` : ""}`,
      { method: "POST" },
    ),

  predictionRuns: (segmentId: string, limit = 12) =>
    request<PredictionRun[]>(`/api/segments/${segmentId}/prediction-runs?limit=${limit}`),
};
