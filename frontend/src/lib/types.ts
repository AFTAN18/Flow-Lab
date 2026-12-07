export type EstimationMethod = "OLS" | "Yule-Walker" | "RLS";
export type SmoothingMethod = "none" | "moving_average" | "median";
export type CongestionLevel = "FREE_FLOW" | "WARNING" | "CRITICAL";
export type Severity = "WARNING" | "CRITICAL";

export interface Health {
  status: string;
  service: string;
  version: string;
  mode: "supabase" | "local" | "local-fallback";
  database: string;
  supabase_configured: boolean;
  segment_count: number;
  timestamp: string;
}

export interface Reading {
  id: string;
  segment_id: string;
  timestamp: string;
  time_step_k: number;
  vehicle_count: number;
  density_vpkm: number;
  flow_rate_vph: number;
  external_factor: number;
  is_cleaned: boolean;
}

export interface ComplexPoint {
  real: number;
  imag: number;
  magnitude: number;
}

export interface MetricSet {
  mae: number | null;
  rmse: number | null;
  mape: number | null;
  r_squared: number | null;
}

export interface ModelConfig {
  id: string;
  segment_id: string;
  order_n: number;
  order_m: number;
  estimation_method: EstimationMethod;
  a_coeffs: number[];
  b_coeffs: number[];
  transfer_function_latex: string;
  is_stable: boolean;
  created_at: string;
  poles: ComplexPoint[];
  zeros: ComplexPoint[];
  max_pole_magnitude: number;
  stability_margin: number;
  equation_latex: string;
  dc_gain: number | null;
  fit_metrics?: MetricSet;
  validation_metrics?: MetricSet;
  training_points?: number;
  validation_points?: number;
  mean_flow_vph?: number;
}

export interface PredictionRun {
  id: string;
  model_id: string;
  segment_id: string;
  horizon_steps: number;
  actual_values: number[];
  predicted_values: number[];
  mae: number | null;
  rmse: number | null;
  mape: number | null;
  r_squared: number | null;
  created_at: string;
}

export interface RoadSegment {
  id: string;
  name: string;
  corridor_code: string;
  lane_count: number;
  capacity_vph: number;
  created_at: string;
  latest_reading: Reading | null;
  latest_model: ModelConfig | null;
  latest_metrics: PredictionRun | null;
  active_alert_count: number;
  critical_alert_count: number;
  reading_count?: number;
  model_count?: number;
}

export interface Alert {
  id: string;
  segment_id: string;
  predicted_step_k: number;
  severity: Severity;
  predicted_flow: number;
  message: string;
  acknowledged: boolean;
  created_at: string;
  segment_name: string;
  corridor_code: string;
}

export interface Overview {
  segment: Omit<RoadSegment, "latest_reading" | "latest_model" | "latest_metrics" | "active_alert_count" | "critical_alert_count">;
  latest_reading: Reading;
  kpi: {
    flow_vph: number;
    capacity_ratio: number;
    density_vpkm: number;
    speed_kmh: number;
    r_squared: number | null;
    mae: number | null;
    active_alerts: number;
    critical_alerts: number;
    warning_alerts: number;
    status: CongestionLevel;
  };
  model: ModelConfig | null;
  chart: Array<{
    k: number;
    timestamp: string;
    actual: number;
    predicted: number | null;
  }>;
  alerts: Alert[];
  data_quality: {
    sample_count: number;
    latest_timestamp: string;
    is_cleaned: boolean;
    step_minutes: number;
  };
}

export interface ReadingsResponse {
  rows: Reading[];
  count: number;
  total: number;
  offset: number;
  limit: number;
  start: string | null;
  end: string | null;
}

export interface PreprocessRow {
  time_step_k: number;
  timestamp: string;
  vehicle_count: number;
  raw_flow_vph: number;
  clean_flow_vph: number;
  raw_density_vpkm: number;
  clean_density_vpkm: number;
  raw_display: number;
  clean_display: number;
  external_factor: number;
  is_cleaned: boolean;
}

export interface StationarityReport {
  available: boolean;
  is_stationary: boolean | null;
  adf_stat: number | null;
  p_value: number | null;
  critical_values?: Record<string, number>;
  variance_ratio: number | null;
  message: string;
}

export interface PreprocessResponse {
  segment: RoadSegment;
  rows: PreprocessRow[];
  native_step_minutes: number;
  output_step_minutes: number;
  aggregation_note: string | null;
  range: {
    start: string | null;
    end: string | null;
    selected_rows: number;
    stored_rows: number;
  };
  stats: {
    observations: number;
    missing_imputed: number;
    smoothing_method: SmoothingMethod;
    smoothing_window: number;
    normalized: boolean;
    flow_range: { min: number; max: number; mean: number; std: number };
    density_range: { min: number; max: number; mean: number };
  };
  stationarity: {
    raw: StationarityReport;
    clean: StationarityReport | null;
  };
}

export interface FitResponse {
  ok: boolean;
  model: ModelConfig;
  saved: boolean;
  validation: {
    metrics: MetricSet;
    rows: ValidationRow[];
  };
  prepared: PreparedSummary;
  run: PredictionRun;
  alerts_created: Alert[];
}

export interface PreparedSummary {
  source_points: number;
  grid_points: number;
  blocks: number;
  step_minutes: number;
  interpolated_points: number;
  gap_count: number;
}

export interface TrainResponse {
  ok: boolean;
  segment: RoadSegment;
  row_count: number;
  prepared: PreparedSummary;
  model: ModelConfig;
  coefficients: { a: number[]; b: number[] };
  stability: {
    is_stable: boolean;
    max_pole_magnitude: number;
    stability_margin: number;
    pole_count: number;
    zero_count: number;
    equation_latex: string;
    transfer_function_latex: string;
  };
  validation: {
    metrics: MetricSet;
    rows: ValidationRow[];
    points: number;
    split_index: number;
  };
  future: PredictionResponse["future"];
  run: PredictionRun | null;
  alerts_created: Alert[];
}

export interface ValidationRow {
  time_step_k: number;
  timestamp: string;
  actual_flow_vph: number;
  predicted_flow_vph: number;
  residual: number;
  capacity_ratio: number;
}

export interface FutureRow {
  step_ahead: number;
  time_step_k: number;
  timestamp: string;
  predicted_flow_vph: number;
  predicted_density_vpkm: number;
  predicted_speed_kmh: number;
  capacity_ratio: number;
  congestion_level: CongestionLevel;
  exogenous_input: number;
}

export interface PredictionResponse {
  ok: boolean;
  segment: Omit<RoadSegment, "latest_reading" | "latest_model" | "latest_metrics" | "active_alert_count" | "critical_alert_count">;
  model: ModelConfig;
  validation: {
    rows: ValidationRow[];
    metrics: MetricSet;
    split_index: number;
    residual_std: number;
    residual_mean: number | null;
  };
  future: {
    rows: FutureRow[];
    step_minutes: number;
    horizon: number;
    clipped: boolean;
    density_calibration: {
      quadratic: number;
      linear: number;
      constant: number;
    };
  };
  alerts: Array<{
    predicted_step_k: number;
    severity: Severity;
    predicted_flow: number;
    capacity_ratio: number;
    timestamp: string;
  }>;
  model_diagnostics: {
    is_stable: boolean;
    max_pole_magnitude: number;
    training_points: number;
    validation_points: number;
  };
  run: PredictionRun;
  alerts_created: Alert[];
  capacity_vph: number;
}

export interface RecalibrateResponse {
  ok: boolean;
  message: string;
  old_model: ModelConfig;
  new_model: ModelConfig;
  old_metrics: MetricSet;
  new_metrics: MetricSet;
  delta: {
    mae: number | null;
    rmse: number | null;
    mape: number | null;
    r_squared: number | null;
  };
  training_points: number;
  run: PredictionRun;
}

export interface SimulateResponse {
  ok: boolean;
  inserted: number;
  hours: number;
  step_minutes: number;
  replaced: boolean;
  first_timestamp: string | null;
  last_timestamp: string | null;
}

export interface ImportResponse {
  ok: boolean;
  inserted: number;
  skipped: number;
  errors: string[];
  replace: boolean;
}

export interface HealthResponse {
  status: string;
}
