"""FastAPI application for discrete-time traffic flow modelling."""
from __future__ import annotations

import csv
import io
import logging
import math
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

import numpy as np
import pandas as pd
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

import math_engine
from config import settings
from models import (
    AlertAcknowledge,
    ModelFitRequest,
    PredictRequest,
    PreprocessRequest,
    ReadingCreate,
    RecalibrateRequest,
    SimulateRequest,
    TrainRequest,
)
from simulator import DEMO_SEGMENTS, SimulatorOptions, generate_corridor_readings
from supabase_client import get_store

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("traffic.api")

# Corridors with more stored observations than this are treated as dataset
# backed. The console simulator may append to them, but it may not replace the
# historical record that the model is trained on.
DATASET_REPLACE_GUARD_ROWS = 5000


def _bootstrap_baseline_models(store: Any) -> None:
    """Fit one transparent baseline model per corridor for first-run dashboards."""
    if not settings.seed_demo_data:
        return
    for segment in store.list_segments():
        if store.list_models(segment["id"]):
            continue
        rows = store.get_readings(segment["id"], ascending=True)
        if len(rows) < 30:
            continue
        try:
            if len(rows) > 2000:
                prepared = math_engine.prepare_series(rows, segment)
                fit = math_engine.train_prepared(prepared, 24, 3, "OLS", 0.8, 24)
                payload = math_engine.build_segmented_payload(fit, segment, prepared, 0.8)
                store.create_model(segment["id"], payload)
                logger.info(
                    "Bootstrapped full-dataset ARX(24,3) for %s (%d rows, %d blocks)",
                    segment["corridor_code"],
                    len(rows),
                    len(prepared.blocks),
                )
                continue
            y = np.asarray([row["flow_rate_vph"] for row in rows], dtype=float)
            x = np.asarray(
                [row["external_factor"] * segment["capacity_vph"] for row in rows], dtype=float
            )
            fit = math_engine.fit_arx(y, x, 2, 1, "OLS", 0.8)
            payload = math_engine.build_model_payload(
                fit,
                segment,
                [row["timestamp"] for row in rows],
                [row["density_vpkm"] for row in rows],
            )
            store.create_model(segment["id"], payload)
            logger.info("Bootstrapped baseline ARX(2,1) for %s", segment["corridor_code"])
        except Exception as exc:  # noqa: BLE001
            logger.warning("Baseline model skipped for %s: %s", segment["corridor_code"], exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    store = get_store(settings)
    if store.mode.startswith("local"):
        store.ensure_seed()
    app.state.store = store
    _bootstrap_baseline_models(store)
    logger.info("Traffic Dynamics API ready in %s mode", store.mode)
    yield


app = FastAPI(
    title=settings.app_name,
    version=settings.version,
    description="Discrete-time ARX identification, Z-plane stability analysis and traffic forecasting.",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_origin_regex=settings.cors_origin_regex,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(math_engine.MathEngineError)
async def math_error_handler(_, exc: Exception) -> JSONResponse:
    return JSONResponse(status_code=422, content={"detail": str(exc)})


def _segment_or_404(store: Any, segment_id: str) -> dict[str, Any]:
    segment = store.get_segment(segment_id)
    if not segment:
        raise HTTPException(status_code=404, detail="Road segment not found")
    return segment


def _model_or_404(store: Any, model_id: str) -> dict[str, Any]:
    model = store.get_model(model_id)
    if not model:
        raise HTTPException(status_code=404, detail="Model configuration not found")
    return model


def _preferred_segment(store: Any, requested: str | None = None) -> dict[str, Any]:
    if requested:
        return _segment_or_404(store, requested)
    segments = store.list_segments()
    if not segments:
        raise HTTPException(status_code=404, detail="No road segments are registered")
    for segment in segments:
        if segment["corridor_code"] == "I-94-W":
            return segment
    return max(segments, key=lambda item: store.count_readings(item["id"]))


def _fit_segmented(
    rows: list[dict[str, Any]],
    segment: dict[str, Any],
    order_n: int,
    order_m: int,
    method: str,
    train_ratio: float,
    seasonal_lag: int | None = None,
    validation_horizon: int = 24,
) -> tuple[Any, dict[str, Any], dict[str, Any]]:
    effective_n = max(int(order_n), int(seasonal_lag)) if seasonal_lag else int(order_n)
    prepared = math_engine.prepare_series(rows, segment)
    fit = math_engine.train_prepared(
        prepared,
        effective_n,
        int(order_m),
        method,
        train_ratio,
        max(1, validation_horizon),
    )
    payload = math_engine.build_segmented_payload(fit, segment, prepared, train_ratio)
    return prepared, fit, payload


def _run_payload(
    model: dict[str, Any], segment: dict[str, Any], result: dict[str, Any]
) -> dict[str, Any]:
    rows = result["validation"].get("all_rows") or result["validation"]["rows"]
    return {
        "model_id": model["id"],
        "segment_id": segment["id"],
        "horizon_steps": int(result["future"]["horizon"]),
        "actual_values": [row["actual_flow_vph"] for row in rows],
        "predicted_values": [row["predicted_flow_vph"] for row in rows],
        **result["validation"]["metrics"],
    }


def _prepare_summary(prepared: Any) -> dict[str, Any]:
    return {
        "source_points": prepared.source_points,
        "grid_points": prepared.total_points,
        "blocks": len(prepared.blocks),
        "step_minutes": prepared.step_minutes,
        "interpolated_points": prepared.interpolated_points,
        "gap_count": prepared.gap_count,
    }


def _decorate_model(model: dict[str, Any]) -> dict[str, Any]:
    diagnostics = math_engine.model_diagnostics(model["a_coeffs"], model["b_coeffs"])
    return {
        **model,
        "is_stable": bool(model["is_stable"]),
        **diagnostics,
    }


def _smooth(values: np.ndarray, method: str, window: int) -> np.ndarray:
    if method == "none" or window <= 1:
        return np.asarray(values, dtype=float)
    series = pd.Series(np.asarray(values, dtype=float))
    rolling = series.rolling(window=window, center=True, min_periods=1)
    result = rolling.median() if method == "median" else rolling.mean()
    return result.to_numpy(dtype=float)


def _series(rows: list[dict[str, Any]], segment: dict[str, Any], smoothing: str = "none", window: int = 3) -> tuple[
    np.ndarray, np.ndarray, np.ndarray, list[datetime], list[str]
]:
    ordered = sorted(rows, key=lambda item: item["timestamp"])
    capacity = float(segment["capacity_vph"])
    y = _smooth(
        np.asarray([float(row["flow_rate_vph"]) for row in ordered]),
        smoothing,
        window,
    )
    x = np.asarray(
        [
            float(row.get("external_factor") or 1.0) * capacity
            for row in ordered
        ],
        dtype=float,
    )
    density = np.asarray([float(row.get("density_vpkm") or 0.0) for row in ordered], dtype=float)
    stamps = [datetime.fromisoformat(str(row["timestamp"]).replace("Z", "+00:00")) for row in ordered]
    labels = [str(row["timestamp"]) for row in ordered]
    return y, x, density, stamps, labels


def _estimate_density(flow: float, segment: dict[str, Any], rows: list[dict[str, Any]]) -> float:
    capacity = max(float(segment["capacity_vph"]), 1.0)
    free_speed = 42.0 + float(segment.get("lane_count", 2)) * 4.5
    candidates = []
    for row in rows[-96:]:
        density = float(row.get("density_vpkm") or 0.0)
        current_flow = float(row.get("flow_rate_vph") or 0.0)
        if density > 1 and current_flow / capacity < 0.55:
            candidates.append(current_flow / density)
    if candidates:
        free_speed = float(np.median(candidates))
    speed = free_speed / (1.0 + 0.72 * (min(flow / capacity, 1.25) ** 4))
    return max(0.5, flow / max(speed, 8.0))


def _simulation_segment(segment: dict[str, Any]) -> dict[str, Any]:
    for demo in DEMO_SEGMENTS:
        if demo["corridor_code"] == segment["corridor_code"]:
            return {**demo, **{key: segment[key] for key in ("id", "name", "corridor_code", "lane_count", "capacity_vph")}}
    return {
        **segment,
        "profile": {
            "base": 0.20,
            "am": 0.48,
            "pm": 0.53,
            "free_speed": 42.0 + float(segment.get("lane_count", 2)) * 4.5,
        },
    }


def _alert_messages(
    segment: dict[str, Any], severity_rows: list[dict[str, Any]], future_rows: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    by_k = {row["time_step_k"]: row for row in future_rows}
    alerts = []
    for row in severity_rows:
        future = by_k.get(row["predicted_step_k"], {})
        percent = float(row.get("capacity_ratio", 0.0)) * 100
        severity = row["severity"]
        when = future.get("timestamp", "")
        alerts.append(
            {
                "segment_id": segment["id"],
                "predicted_step_k": int(row["predicted_step_k"]),
                "severity": severity,
                "predicted_flow": float(row["predicted_flow"]),
                "message": (
                    f"{segment['name']} forecast step k={row['predicted_step_k']} "
                    f"({when}) reaches {percent:.1f}% of capacity — {severity.lower()} threshold."
                ),
            }
        )
    return alerts


def _enrich_alert(alert: dict[str, Any], segment_lookup: dict[str, dict[str, Any]]) -> dict[str, Any]:
    segment = segment_lookup.get(alert["segment_id"], {})
    return {
        **alert,
        "acknowledged": bool(alert["acknowledged"]),
        "segment_name": segment.get("name", "Unknown corridor"),
        "corridor_code": segment.get("corridor_code", "—"),
    }


# --------------------------------------------------------------------- system
@app.get("/")
def root() -> dict[str, Any]:
    return {
        "name": settings.app_name,
        "version": settings.version,
        "docs": "/docs",
        "health": "/api/health",
    }


@app.get("/api/health")
def health(request: Request) -> dict[str, Any]:
    store = request.app.state.store
    segments = store.list_segments()
    return {
        "status": "ok",
        "service": settings.app_name,
        "version": settings.version,
        "mode": store.mode,
        "database": store.detail,
        "supabase_configured": settings.supabase_configured,
        "segment_count": len(segments),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


# ------------------------------------------------------------------- segments
@app.get("/api/segments")
def list_segments(request: Request) -> list[dict[str, Any]]:
    store = request.app.state.store
    segments = store.list_segments()
    result = []
    for segment in segments:
        latest = store.get_readings(segment["id"], limit=1, ascending=False)
        models = store.list_models(segment["id"])
        runs = store.list_prediction_runs(segment["id"], limit=1)
        alerts = store.list_alerts(segment["id"], active_only=True, limit=100)
        latest_reading = latest[-1] if latest else None
        result.append(
            {
                **segment,
                "latest_reading": latest_reading,
                "latest_model": _decorate_model(models[0]) if models else None,
                "latest_metrics": runs[0] if runs else None,
                "active_alert_count": len(alerts),
                "critical_alert_count": sum(1 for alert in alerts if alert["severity"] == "CRITICAL"),
            }
        )
    return result


@app.get("/api/segments/{segment_id}")
def get_segment(segment_id: str, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    models = store.list_models(segment_id)
    return {
        **segment,
        "reading_count": store.count_readings(segment_id),
        "model_count": len(models),
    }


@app.get("/api/segments/{segment_id}/overview")
def overview(segment_id: str, request: Request, window: int = Query(default=48, ge=12, le=288)) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    rows = store.get_readings(segment_id, limit=max(window * 3, 192), ascending=False)
    if not rows:
        raise HTTPException(status_code=404, detail="No readings available for this corridor")
    latest = rows[-1]
    models = store.list_models(segment_id)
    decorated = _decorate_model(models[0]) if models else None
    alert_rows = store.list_alerts(segment_id, active_only=True, limit=200)
    segment_lookup = {segment["id"]: segment}

    chart: list[dict[str, Any]] = []
    scores: dict[str, Any] = {"mae": None, "rmse": None, "mape": None, "r_squared": None}
    if decorated:
        y, x, _, _, _ = _series(rows, segment)
        predictions = math_engine.one_step_series(decorated["a_coeffs"], decorated["b_coeffs"], y, x)
        prediction_start = max(len(decorated["a_coeffs"]), len(decorated["b_coeffs"]) - 1)
        one_step = []
        for index, row in enumerate(rows):
            prediction_index = index - prediction_start
            if 0 <= prediction_index < len(predictions) and np.isfinite(predictions[prediction_index]):
                one_step.append((index, predictions[prediction_index]))
        tail = one_step[-max(24, len(rows) // 5) :]
        if tail:
            scores = math_engine.metrics(
                [y[index] for index, _ in tail],
                [value for _, value in tail],
            )
        start = max(0, len(rows) - window)
        for index in range(start, len(rows)):
            prediction_index = index - prediction_start
            predicted = (
                float(predictions[prediction_index])
                if 0 <= prediction_index < len(predictions)
                and np.isfinite(predictions[prediction_index])
                else None
            )
            chart.append(
                {
                    "k": int(rows[index]["time_step_k"]),
                    "timestamp": rows[index]["timestamp"],
                    "actual": round(float(rows[index]["flow_rate_vph"]), 2),
                    "predicted": round(predicted, 2) if predicted is not None else None,
                }
            )
    else:
        for row in rows[-window:]:
            chart.append(
                {
                    "k": int(row["time_step_k"]),
                    "timestamp": row["timestamp"],
                    "actual": round(float(row["flow_rate_vph"]), 2),
                    "predicted": None,
                }
            )

    capacity = float(segment["capacity_vph"])
    flow = float(latest["flow_rate_vph"])
    density = float(latest["density_vpkm"])
    ratio = flow / capacity if capacity else 0.0
    step_minutes = 15
    if len(rows) >= 2:
        diffs = []
        for index in range(1, min(len(rows), 12)):
            try:
                earlier = datetime.fromisoformat(str(rows[index - 1]["timestamp"]).replace("Z", "+00:00"))
                later = datetime.fromisoformat(str(rows[index]["timestamp"]).replace("Z", "+00:00"))
                minutes = (later - earlier).total_seconds() / 60.0
                if minutes > 0:
                    diffs.append(minutes)
            except ValueError:
                continue
        if diffs:
            step_minutes = int(round(float(np.median(diffs))))
    run = store.list_prediction_runs(segment_id, limit=1)
    if scores["r_squared"] is None and run:
        scores = {
            "mae": run[0].get("mae"),
            "rmse": run[0].get("rmse"),
            "mape": run[0].get("mape"),
            "r_squared": run[0].get("r_squared"),
        }
    return {
        "segment": segment,
        "latest_reading": latest,
        "kpi": {
            "flow_vph": round(flow, 2),
            "capacity_ratio": round(ratio, 5),
            "density_vpkm": round(density, 3),
            "speed_kmh": round(flow / max(density, 0.5), 2),
            "r_squared": scores.get("r_squared"),
            "mae": scores.get("mae"),
            "active_alerts": len(alert_rows),
            "critical_alerts": sum(1 for alert in alert_rows if alert["severity"] == "CRITICAL"),
            "warning_alerts": sum(1 for alert in alert_rows if alert["severity"] == "WARNING"),
            "status": "CRITICAL" if ratio >= 0.95 else "WARNING" if ratio >= 0.85 else "FREE_FLOW",
        },
        "model": decorated,
        "chart": chart,
        "alerts": [_enrich_alert(alert, segment_lookup) for alert in alert_rows[:6]],
        "data_quality": {
            "sample_count": len(rows),
            "latest_timestamp": latest["timestamp"],
            "is_cleaned": bool(latest.get("is_cleaned")),
            "step_minutes": step_minutes,
        },
    }


# --------------------------------------------------------------------- data
@app.get("/api/segments/{segment_id}/readings")
def readings(
    segment_id: str,
    request: Request,
    limit: int = Query(default=500, ge=1, le=5000),
    tail: bool = Query(default=True, description="Return the most recent N observations"),
    start: str | None = Query(default=None, description="Inclusive ISO-8601 lower bound"),
    end: str | None = Query(default=None, description="Inclusive ISO-8601 upper bound"),
    offset: int = Query(default=0, ge=0),
) -> dict[str, Any]:
    store = request.app.state.store
    _segment_or_404(store, segment_id)
    rows = store.get_readings(
        segment_id,
        limit=limit,
        ascending=not tail,
        start=start,
        end=end,
        offset=offset,
    )
    total = store.count_readings(segment_id, start=start, end=end)
    return {
        "rows": rows,
        "count": len(rows),
        "total": total,
        "offset": offset,
        "limit": limit,
        "start": start,
        "end": end,
    }


@app.post("/api/segments/{segment_id}/readings", status_code=201)
def create_reading(segment_id: str, payload: ReadingCreate, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    existing = store.get_readings(segment_id, ascending=True)
    next_k = (max((int(row["time_step_k"]) for row in existing), default=-1)) + 1
    timestamp = payload.timestamp or datetime.now(timezone.utc)
    flow = (
        float(payload.flow_rate_vph)
        if payload.flow_rate_vph is not None
        else float(payload.vehicle_count or 0) * 60.0 / payload.step_minutes
    )
    density = (
        float(payload.density_vpkm)
        if payload.density_vpkm is not None
        else _estimate_density(flow, segment, existing)
    )
    reading = {
        "segment_id": segment_id,
        "timestamp": timestamp.astimezone(timezone.utc).isoformat(),
        "time_step_k": next_k,
        "vehicle_count": int(
            payload.vehicle_count
            if payload.vehicle_count is not None
            else round(flow * payload.step_minutes / 60.0)
        ),
        "density_vpkm": round(density, 4),
        "flow_rate_vph": round(flow, 4),
        "external_factor": payload.external_factor,
        "is_cleaned": payload.is_cleaned,
    }
    inserted = store.add_readings(segment_id, [reading])
    if not inserted:
        raise HTTPException(status_code=409, detail="Reading collides with an existing time step")
    return {"ok": True, "reading": reading}


@app.post("/api/segments/{segment_id}/simulate")
def simulate(segment_id: str, payload: SimulateRequest, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    sim_segment = _simulation_segment(segment)
    existing = store.get_readings(segment_id, ascending=True)
    if payload.replace and store.count_readings(segment_id) > DATASET_REPLACE_GUARD_ROWS:
        raise HTTPException(
            status_code=409,
            detail=(
                "This corridor is backed by an ingested dataset. Replacing it from the "
                "console would discard the historical record; re-run "
                "backend/ingest_dataset.py --reset to rebuild it instead."
            ),
        )
    step = timedelta(minutes=payload.step_minutes)
    periods = int(round(payload.hours * 60 / payload.step_minutes))

    if payload.replace or not existing:
        generated = generate_corridor_readings(
            sim_segment,
            options=SimulatorOptions(payload.hours, payload.step_minutes, payload.seed),
        )
        inserted = store.replace_readings(segment_id, generated)
    else:
        last_stamp = datetime.fromisoformat(str(existing[-1]["timestamp"]).replace("Z", "+00:00"))
        end = last_stamp + step * periods
        generated = generate_corridor_readings(
            sim_segment,
            options=SimulatorOptions(payload.hours, payload.step_minutes, payload.seed),
            start=end,
        )
        offset = max((int(row["time_step_k"]) for row in existing), default=-1) + 1
        for row in generated:
            row["time_step_k"] += offset
        inserted = store.add_readings(segment_id, generated)
    return {
        "ok": True,
        "inserted": inserted,
        "hours": payload.hours,
        "step_minutes": payload.step_minutes,
        "replaced": payload.replace,
        "first_timestamp": generated[0]["timestamp"] if generated else None,
        "last_timestamp": generated[-1]["timestamp"] if generated else None,
    }


@app.post("/api/segments/{segment_id}/import-csv")
async def import_csv(
    segment_id: str,
    request: Request,
    file: UploadFile = File(...),
    replace: bool = Form(default=False),
    step_minutes: int = Form(default=15),
) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    raw = await file.read()
    if len(raw) > 8_000_000:
        raise HTTPException(status_code=413, detail="CSV exceeds the 8 MB upload limit")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=400, detail="CSV must be UTF-8 encoded") from exc

    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        raise HTTPException(status_code=400, detail="CSV has no header row")
    normalized = {name.strip().lower().replace(" ", "_"): name for name in reader.fieldnames}

    def value(row: dict[str, str], *aliases: str) -> str | None:
        for alias in aliases:
            source = normalized.get(alias)
            if source is not None and row.get(source) not in (None, ""):
                return str(row[source]).strip()
        return None

    existing = store.get_readings(segment_id, ascending=True)
    next_k = 0 if replace else max((int(row["time_step_k"]) for row in existing), default=-1) + 1
    base_stamp = datetime.now(timezone.utc)
    if existing and not replace:
        base_stamp = datetime.fromisoformat(str(existing[-1]["timestamp"]).replace("Z", "+00:00"))
    parsed: list[dict[str, Any]] = []
    errors: list[str] = []

    for index, row in enumerate(reader):
        if index >= 10000:
            errors.append("CSV truncated at 10,000 rows")
            break
        try:
            stamp_value = value(row, "timestamp", "time", "datetime", "date_time")
            stamp = (
                datetime.fromisoformat(stamp_value.replace("Z", "+00:00"))
                if stamp_value
                else base_stamp + timedelta(minutes=step_minutes * (index + 1))
            )
            count_value = value(row, "vehicle_count", "count", "vehicles", "volume")
            flow_value = value(row, "flow_rate_vph", "flow_vph", "flow")
            if flow_value is None and count_value is None:
                raise ValueError("missing vehicle_count/flow")
            flow = (
                float(flow_value)
                if flow_value is not None
                else float(count_value) * 60.0 / max(step_minutes, 1)
            )
            density_value = value(row, "density_vpkm", "density")
            density = (
                float(density_value)
                if density_value is not None
                else _estimate_density(flow, segment, existing)
            )
            external = float(value(row, "external_factor", "weather_factor", "factor") or 1.0)
            if not math.isfinite(flow) or flow < 0 or flow > 30000:
                raise ValueError("flow outside valid range")
            parsed.append(
                {
                    "segment_id": segment_id,
                    "timestamp": stamp.astimezone(timezone.utc).isoformat(),
                    "time_step_k": next_k + len(parsed),
                    "vehicle_count": int(count_value) if count_value else int(round(flow * step_minutes / 60)),
                    "density_vpkm": max(0.1, density),
                    "flow_rate_vph": flow,
                    "external_factor": min(max(external, 0.5), 2.0),
                    "is_cleaned": True,
                }
            )
        except Exception as exc:  # noqa: BLE001
            if len(errors) < 8:
                errors.append(f"Row {index + 2}: {exc}")

    if not parsed:
        raise HTTPException(status_code=400, detail={"message": "No valid rows imported", "errors": errors})
    parsed.sort(key=lambda item: item["timestamp"])
    for offset, item in enumerate(parsed):
        item["time_step_k"] = (0 if replace else next_k) + offset

    inserted = store.replace_readings(segment_id, parsed) if replace else store.add_readings(segment_id, parsed)
    return {
        "ok": True,
        "inserted": inserted,
        "skipped": len(errors),
        "errors": errors,
        "replace": replace,
    }


@app.post("/api/segments/{segment_id}/preprocess")
def preprocess(
    segment_id: str,
    payload: PreprocessRequest,
    request: Request,
    start: str | None = Query(default=None, description="Inclusive ISO-8601 lower bound"),
    end: str | None = Query(default=None, description="Inclusive ISO-8601 upper bound"),
) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    rows = store.get_readings(
        segment_id, ascending=True, start=start, end=end
    )
    total_rows = store.count_readings(segment_id)
    if len(rows) < 8:
        raise HTTPException(
            status_code=422,
            detail="At least 8 readings are required in the selected date range",
        )

    frame = pd.DataFrame(rows)
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    frame = frame.sort_values("timestamp").reset_index(drop=True)
    frame["raw_flow"] = pd.to_numeric(frame["flow_rate_vph"], errors="coerce")
    frame["raw_density"] = pd.to_numeric(frame["density_vpkm"], errors="coerce")
    frame["external_factor"] = pd.to_numeric(frame["external_factor"], errors="coerce").fillna(1.0)
    stamps = frame["timestamp"]
    positive_steps = stamps.diff().dt.total_seconds().dropna()
    native_step = int(round(float(positive_steps.median()) / 60.0)) if len(positive_steps) else 15
    native_step = max(native_step, 1)
    aggregation_note = None

    if payload.aggregate_minutes and payload.aggregate_minutes > native_step:
        frame = (
            frame.set_index("timestamp")
            .resample(f"{payload.aggregate_minutes}min")
            .agg(
                raw_flow=("raw_flow", "mean"),
                raw_density=("raw_density", "mean"),
                external_factor=("external_factor", "mean"),
                vehicle_count=("vehicle_count", "sum"),
            )
            .dropna(subset=["raw_flow"])
            .reset_index()
        )
        frame["time_step_k"] = range(len(frame))
    elif payload.aggregate_minutes and payload.aggregate_minutes < native_step:
        aggregation_note = (
            f"Requested {payload.aggregate_minutes}-minute bins but source cadence is "
            f"{native_step} minutes; upsampling is disabled to avoid inventing observations."
        )

    missing_before = int(frame["raw_flow"].isna().sum() + frame["raw_density"].isna().sum())
    if payload.interpolate_missing:
        frame["raw_flow"] = frame["raw_flow"].interpolate(limit_direction="both")
        frame["raw_density"] = frame["raw_density"].interpolate(limit_direction="both")

    smoothed_flow = _smooth(
        frame["raw_flow"].to_numpy(dtype=float),
        payload.smoothing_method,
        payload.smoothing_window,
    )
    smoothed_density = _smooth(
        frame["raw_density"].to_numpy(dtype=float),
        payload.smoothing_method,
        payload.smoothing_window,
    )
    frame["clean_flow"] = smoothed_flow
    frame["clean_density"] = smoothed_density

    flow_min, flow_max = float(frame["raw_flow"].min()), float(frame["raw_flow"].max())
    density_min, density_max = float(frame["raw_density"].min()), float(frame["raw_density"].max())
    if payload.normalize and flow_max > flow_min:
        frame["raw_flow_display"] = (frame["raw_flow"] - flow_min) / (flow_max - flow_min)
        frame["clean_flow_display"] = (frame["clean_flow"] - flow_min) / (flow_max - flow_min)
    else:
        frame["raw_flow_display"] = frame["raw_flow"]
        frame["clean_flow_display"] = frame["clean_flow"]

    output_rows = []
    for _, row in frame.iterrows():
        stamp = row["timestamp"].to_pydatetime()
        output_rows.append(
            {
                "time_step_k": int(row["time_step_k"]),
                "timestamp": stamp.astimezone(timezone.utc).isoformat(),
                "vehicle_count": int(row.get("vehicle_count") or 0),
                "raw_flow_vph": round(float(row["raw_flow"]), 4),
                "clean_flow_vph": round(float(row["clean_flow"]), 4),
                "raw_density_vpkm": round(float(row["raw_density"]), 4),
                "clean_density_vpkm": round(float(row["clean_density"]), 4),
                "raw_display": round(float(row["raw_flow_display"]), 5),
                "clean_display": round(float(row["clean_flow_display"]), 5),
                "external_factor": round(float(row["external_factor"]), 5),
                "is_cleaned": bool(
                    payload.smoothing_method != "none"
                    or payload.interpolate_missing
                    or payload.aggregate_minutes
                ),
            }
        )

    raw_stationarity = math_engine.stationarity_report(frame["raw_flow"].dropna().tolist())
    clean_stationarity = (
        math_engine.stationarity_report(frame["clean_flow"].dropna().tolist())
        if payload.run_stationarity
        else None
    )
    return {
        "segment": segment,
        "rows": output_rows,
        "native_step_minutes": native_step,
        "output_step_minutes": int(payload.aggregate_minutes or native_step),
        "aggregation_note": aggregation_note,
        "range": {
            "start": output_rows[0]["timestamp"] if output_rows else None,
            "end": output_rows[-1]["timestamp"] if output_rows else None,
            "selected_rows": len(output_rows),
            "stored_rows": total_rows,
        },
        "stats": {
            "observations": len(output_rows),
            "missing_imputed": missing_before if payload.interpolate_missing else 0,
            "smoothing_method": payload.smoothing_method,
            "smoothing_window": payload.smoothing_window,
            "normalized": payload.normalize,
            "flow_range": {
                "min": round(flow_min, 3),
                "max": round(flow_max, 3),
                "mean": round(float(frame["raw_flow"].mean()), 3),
                "std": round(float(frame["raw_flow"].std(ddof=0)), 3),
            },
            "density_range": {
                "min": round(density_min, 3),
                "max": round(density_max, 3),
                "mean": round(float(frame["raw_density"].mean()), 3),
            },
        },
        "stationarity": {"raw": raw_stationarity, "clean": clean_stationarity},
    }


# -------------------------------------------------------------------- models
@app.get("/api/segments/{segment_id}/models")
def list_models(segment_id: str, request: Request) -> list[dict[str, Any]]:
    store = request.app.state.store
    _segment_or_404(store, segment_id)
    return [_decorate_model(model) for model in store.list_models(segment_id)]


@app.post("/api/segments/{segment_id}/models", status_code=201)
def fit_model(segment_id: str, payload: ModelFitRequest, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    segment = _segment_or_404(store, segment_id)
    rows = store.get_readings(segment_id, ascending=True)
    prepared, fit, model_payload = _fit_segmented(
        rows,
        segment,
        payload.order_n,
        payload.order_m,
        payload.estimation_method,
        payload.train_ratio,
        payload.seasonal_lag,
        validation_horizon=24,
    )
    saved = store.create_model(segment_id, model_payload)
    result = math_engine.evaluate_prepared(
        saved, segment, prepared, 24, payload.train_ratio
    )
    run = store.create_prediction_run(_run_payload(saved, segment, result))
    created_alerts: list[dict[str, Any]] = []
    if payload.write_alerts and result["alerts"]:
        created_alerts = store.create_alerts(
            _alert_messages(segment, result["alerts"], result["future"]["rows"])
        )
    decorated = _decorate_model(saved)
    return {
        "ok": True,
        "model": {
            **decorated,
            "fit_metrics": fit["training_metrics"],
            "validation_metrics": result["validation"]["metrics"],
            "training_points": fit["training_rows"],
            "validation_points": fit["validation_rows"],
            "dc_gain": model_payload["dc_gain"],
            "mean_flow_vph": model_payload["mean_flow_vph"],
        },
        "saved": True,
        "validation": {
            "metrics": result["validation"]["metrics"],
            "rows": result["validation"]["rows"],
        },
        "prepared": _prepare_summary(prepared),
        "run": run,
        "alerts_created": created_alerts,
    }


@app.post("/api/train")
def train_full_dataset(payload: TrainRequest, request: Request) -> dict[str, Any]:
    """Train a difference-equation model on every stored hour, gap-aware.

    This is the full-dataset entry point used for the Metro Interstate series.
    It reindexes the observations to a uniform grid, interpolates short sensor
    gaps, splits long outages into independent blocks, and evaluates the
    holdout split with genuine multi-step forecasts.
    """
    store = request.app.state.store
    segment = _preferred_segment(store, payload.segment_id)
    rows = store.get_readings(segment["id"], ascending=True)
    if len(rows) < 24:
        raise HTTPException(
            status_code=422,
            detail="At least 24 stored observations are required before training",
        )
    prepared, fit, model_payload = _fit_segmented(
        rows,
        segment,
        payload.order_n,
        payload.order_m,
        payload.estimation_method,
        payload.train_ratio,
        payload.seasonal_lag,
        validation_horizon=payload.horizon,
    )
    model: dict[str, Any]
    run: dict[str, Any] | None = None
    created_alerts: list[dict[str, Any]] = []
    if payload.save:
        model = store.create_model(segment["id"], model_payload)
        result = math_engine.evaluate_prepared(
            model, segment, prepared, payload.horizon, payload.train_ratio
        )
        run = store.create_prediction_run(_run_payload(model, segment, result))
        if payload.write_alerts and result["alerts"]:
            created_alerts = store.create_alerts(
                _alert_messages(segment, result["alerts"], result["future"]["rows"])
            )
        decorated = _decorate_model(model)
    else:
        model = {**model_payload, "id": "preview", "segment_id": segment["id"]}
        result = math_engine.evaluate_prepared(
            model, segment, prepared, payload.horizon, payload.train_ratio
        )
        decorated = {**model_payload}

    return {
        "ok": True,
        "segment": segment,
        "row_count": len(rows),
        "prepared": _prepare_summary(prepared),
        "model": {
            **decorated,
            "fit_metrics": fit["training_metrics"],
            "validation_metrics": result["validation"]["metrics"],
            "training_points": fit["training_rows"],
            "validation_points": fit["validation_rows"],
            "mean_flow_vph": model_payload["mean_flow_vph"],
        },
        "coefficients": {
            "a": [round(float(value), 8) for value in fit["a"]],
            "b": [round(float(value), 8) for value in fit["b"]],
        },
        "stability": {
            "is_stable": bool(model_payload["is_stable"]),
            "max_pole_magnitude": model_payload["max_pole_magnitude"],
            "stability_margin": model_payload["stability_margin"],
            "pole_count": len(model_payload["poles"]),
            "zero_count": len(model_payload["zeros"]),
            "equation_latex": model_payload["equation_latex"],
            "transfer_function_latex": model_payload["transfer_function_latex"],
        },
        "validation": {
            "metrics": result["validation"]["metrics"],
            "rows": result["validation"]["rows"],
            "points": result["validation"]["points"],
            "split_index": result["validation"]["split_index"],
        },
        "future": result["future"],
        "run": run,
        "alerts_created": created_alerts,
    }


@app.get("/api/models/{model_id}")
def get_model(model_id: str, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    model = _model_or_404(store, model_id)
    return _decorate_model(model)


@app.delete("/api/models/{model_id}")
def delete_model(model_id: str, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    _model_or_404(store, model_id)
    return {"ok": store.delete_model(model_id)}


# ----------------------------------------------------------------- forecasts
@app.post("/api/models/{model_id}/predict")
def predict(model_id: str, payload: PredictRequest, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    model = _model_or_404(store, model_id)
    segment = _segment_or_404(store, model["segment_id"])
    rows = store.get_readings(model["segment_id"], ascending=True)
    result = math_engine.evaluate_and_forecast(
        model,
        segment,
        rows,
        payload.horizon,
        payload.train_ratio,
    )
    run = store.create_prediction_run(_run_payload(model, segment, result))

    created_alerts: list[dict[str, Any]] = []
    if payload.write_alerts and result["alerts"]:
        alert_payload = _alert_messages(segment, result["alerts"], result["future"]["rows"])
        created_alerts = store.create_alerts(alert_payload)

    public_validation = {
        key: value for key, value in result["validation"].items() if key != "all_rows"
    }

    return {
        "ok": True,
        "segment": segment,
        "model": _decorate_model(model),
        **result,
        "validation": public_validation,
        "run": run,
        "alerts_created": created_alerts,
        "capacity_vph": segment["capacity_vph"],
    }


@app.get("/api/segments/{segment_id}/prediction-runs")
def prediction_runs(segment_id: str, request: Request, limit: int = Query(default=20, ge=1, le=100)) -> list[dict[str, Any]]:
    store = request.app.state.store
    _segment_or_404(store, segment_id)
    return store.list_prediction_runs(segment_id, limit)


@app.post("/api/models/{model_id}/recalibrate")
def recalibrate(model_id: str, payload: RecalibrateRequest, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    old_model = _model_or_404(store, model_id)
    segment = _segment_or_404(store, old_model["segment_id"])
    rows = store.get_readings(old_model["segment_id"], ascending=True)
    if payload.lookback:
        rows = rows[-payload.lookback :]
    if len(rows) < 30:
        raise HTTPException(status_code=422, detail="Not enough recent readings to recalibrate")

    try:
        old_result = math_engine.evaluate_and_forecast(
            old_model, segment, rows, 12, payload.train_ratio
        )
        old_metrics = old_result["validation"]["metrics"]
    except Exception:
        old_metrics = {"mae": None, "rmse": None, "mape": None, "r_squared": None}

    prepared, fit, model_payload = _fit_segmented(
        rows,
        segment,
        int(old_model["order_n"]),
        int(old_model["order_m"]),
        old_model["estimation_method"],
        payload.train_ratio,
        validation_horizon=24,
    )
    saved = store.create_model(segment["id"], model_payload)
    new_result = math_engine.evaluate_prepared(
        saved, segment, prepared, 12, payload.train_ratio
    )
    new_metrics = new_result["validation"]["metrics"]
    run = store.create_prediction_run(_run_payload(saved, segment, new_result))

    def delta(metric: str) -> float | None:
        before, after = old_metrics.get(metric), new_metrics.get(metric)
        if before is None or after is None:
            return None
        return round(float(after) - float(before), 5)

    return {
        "ok": True,
        "message": "Model re-estimated with the latest stored observations.",
        "old_model": _decorate_model(old_model),
        "new_model": _decorate_model(saved),
        "old_metrics": old_metrics,
        "new_metrics": new_metrics,
        "delta": {
            "mae": delta("mae"),
            "rmse": delta("rmse"),
            "mape": delta("mape"),
            "r_squared": delta("r_squared"),
        },
        "training_points": model_payload["training_points"],
        "run": run,
    }


# --------------------------------------------------------------------- alerts
@app.get("/api/alerts")
def list_alerts(
    request: Request,
    segment_id: str | None = None,
    active_only: bool = Query(default=True),
    limit: int = Query(default=100, ge=1, le=500),
) -> list[dict[str, Any]]:
    store = request.app.state.store
    segments = store.list_segments()
    lookup = {segment["id"]: segment for segment in segments}
    alerts = store.list_alerts(segment_id, active_only=active_only, limit=limit)
    return [_enrich_alert(alert, lookup) for alert in alerts]


@app.patch("/api/alerts/{alert_id}")
def acknowledge_alert(alert_id: str, payload: AlertAcknowledge, request: Request) -> dict[str, Any]:
    store = request.app.state.store
    alert = store.acknowledge_alert(alert_id, payload.acknowledged)
    if not alert:
        raise HTTPException(status_code=404, detail="Alert not found")
    return {"ok": True, "alert": alert}


@app.post("/api/alerts/acknowledge-all")
def acknowledge_all(request: Request, segment_id: str | None = None) -> dict[str, Any]:
    store = request.app.state.store
    count = store.acknowledge_all(segment_id)
    return {"ok": True, "acknowledged": count}
