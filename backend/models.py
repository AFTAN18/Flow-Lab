"""Pydantic request/response contracts."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

EstimationMethod = Literal["OLS", "Yule-Walker", "RLS"]
SmoothingMethod = Literal["none", "moving_average", "median"]


class ReadingCreate(BaseModel):
    timestamp: datetime | None = None
    vehicle_count: int | None = Field(default=None, ge=0, le=5000)
    flow_rate_vph: float | None = Field(default=None, ge=0, le=30000)
    density_vpkm: float | None = Field(default=None, ge=0, le=600)
    external_factor: float = Field(default=1.0, ge=0.5, le=2.0)
    step_minutes: int = Field(default=15, ge=1, le=60)
    is_cleaned: bool = False

    @model_validator(mode="after")
    def require_measurement(self) -> "ReadingCreate":
        if self.vehicle_count is None and self.flow_rate_vph is None:
            raise ValueError("Provide vehicle_count or flow_rate_vph")
        return self


class SimulateRequest(BaseModel):
    hours: int = Field(default=72, ge=6, le=168)
    step_minutes: int = Field(default=15, ge=5, le=60)
    replace: bool = True
    seed: int | None = None


class PreprocessRequest(BaseModel):
    interpolate_missing: bool = True
    smoothing_method: SmoothingMethod = "moving_average"
    smoothing_window: int = Field(default=3, ge=1, le=15)
    aggregate_minutes: int | None = Field(default=None, ge=5, le=180)
    normalize: bool = False
    run_stationarity: bool = True


class ModelFitRequest(BaseModel):
    order_n: int = Field(default=2, ge=0, le=48)
    order_m: int = Field(default=1, ge=0, le=12)
    estimation_method: EstimationMethod = "OLS"
    train_ratio: float = Field(default=0.8, ge=0.6, le=0.9)
    smoothing_method: SmoothingMethod = "none"
    smoothing_window: int = Field(default=3, ge=1, le=15)
    seasonal_lag: int | None = Field(default=None, ge=2, le=48)
    write_alerts: bool = False

    @model_validator(mode="after")
    def ensure_order(self) -> "ModelFitRequest":
        if self.order_n == 0 and self.order_m == 0:
            raise ValueError("At least one model order must be greater than zero")
        return self


class TrainRequest(BaseModel):
    segment_id: str | None = None
    order_n: int = Field(default=24, ge=0, le=48)
    order_m: int = Field(default=3, ge=0, le=12)
    estimation_method: EstimationMethod = "OLS"
    train_ratio: float = Field(default=0.8, ge=0.6, le=0.9)
    horizon: int = Field(default=24, ge=1, le=96)
    seasonal_lag: int | None = Field(default=24, ge=2, le=48)
    write_alerts: bool = True
    save: bool = True

    @model_validator(mode="after")
    def ensure_order(self) -> "TrainRequest":
        if self.order_n == 0 and self.order_m == 0:
            raise ValueError("At least one model order must be greater than zero")
        return self


class PredictRequest(BaseModel):
    horizon: int = Field(default=12, ge=1, le=96)
    train_ratio: float = Field(default=0.8, ge=0.6, le=0.9)
    write_alerts: bool = True


class AlertAcknowledge(BaseModel):
    acknowledged: bool = True


class RecalibrateRequest(BaseModel):
    train_ratio: float = Field(default=0.8, ge=0.6, le=0.9)
    lookback: int | None = Field(default=None, ge=48, le=60000)


class ApiMessage(BaseModel):
    ok: bool = True
    message: str
    data: dict[str, Any] | None = None
