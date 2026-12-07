"""Discrete-time traffic-system identification and forecasting engine.

All coefficients, metrics, roots and forecasts are computed from the supplied
observations. Nothing in this module returns pre-baked demo coefficients.

Model
-----
    y[k] + a1 y[k-1] + ... + an y[k-n]
        = b0 x[k] + b1 x[k-1] + ... + bm x[k-m]

where y[k] is measured corridor flow (vph) and x[k] is the exogenous demand
proxy (external_factor * capacity_vph). The transfer function is

    H(z) = B(z^-1) / A(z^-1).

Forecasting is performed by inverse-Z / direct-form II filtering with
``scipy.signal.lfilter`` (and a scalar recurrence fallback for FIR systems).
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from math import sqrt
from typing import Any, Iterable

import numpy as np
import pandas as pd
import sympy as sp
from scipy import signal

try:  # statsmodels is optional at import time only for lightweight test envs
    from statsmodels.tsa.stattools import adfuller
except Exception:  # pragma: no cover - only used when dependency is absent
    adfuller = None


SUPPORTED_METHODS = {"OLS", "Yule-Walker", "RLS"}


class MathEngineError(ValueError):
    """Raised for invalid model configurations or insufficient data."""


@dataclass
class FittedArx:
    a: np.ndarray
    b: np.ndarray
    method: str
    y: np.ndarray
    x: np.ndarray
    design: np.ndarray
    fit_start: int
    train_end: int
    in_sample: np.ndarray


def _as_float_array(values: Iterable[Any]) -> np.ndarray:
    return np.asarray(list(values), dtype=float)


def _validate_orders(n: int, m: int) -> None:
    if n < 0 or n > 48:
        raise MathEngineError("AR order n must be between 0 and 48")
    if m < 0 or m > 12:
        raise MathEngineError("Input order m must be between 0 and 12")
    if n == 0 and m == 0:
        raise MathEngineError("At least one of n or m must be greater than zero")


def _design_matrix(
    y: np.ndarray, x: np.ndarray, n: int, m: int, start: int | None = None, end: int | None = None
) -> tuple[np.ndarray, np.ndarray, int]:
    _validate_orders(n, m)
    begin = max(n, m, 1 if start is None else start)
    stop = len(y) if end is None else min(end, len(y))
    if stop - begin < max(n + m + 2, 8):
        raise MathEngineError(
            "Not enough observations for the requested model order. Add more readings."
        )
    rows = []
    target = []
    for k in range(begin, stop):
        lags_y = [-y[k - i] for i in range(1, n + 1)]
        lags_x = [x[k - j] for j in range(0, m + 1)]
        rows.append(lags_y + lags_x)
        target.append(y[k])
    return np.asarray(rows, dtype=float), np.asarray(target, dtype=float), begin


def _safe_metrics(actual: np.ndarray, predicted: np.ndarray) -> dict[str, float | None]:
    actual = np.asarray(actual, dtype=float)
    predicted = np.asarray(predicted, dtype=float)
    mask = np.isfinite(actual) & np.isfinite(predicted)
    actual, predicted = actual[mask], predicted[mask]
    if actual.size == 0:
        return {"mae": None, "rmse": None, "mape": None, "r_squared": None}

    residuals = actual - predicted
    mae = float(np.mean(np.abs(residuals)))
    rmse = float(np.sqrt(np.mean(residuals**2)))
    nonzero = np.abs(actual) > 1e-9
    mape = (
        float(np.mean(np.abs(residuals[nonzero] / actual[nonzero])) * 100.0)
        if np.any(nonzero)
        else None
    )
    ss_res = float(np.sum(residuals**2))
    ss_tot = float(np.sum((actual - np.mean(actual)) ** 2))
    r_squared = float(1.0 - ss_res / ss_tot) if ss_tot > 1e-12 else None
    return {
        "mae": round(mae, 5),
        "rmse": round(rmse, 5),
        "mape": round(mape, 5) if mape is not None else None,
        "r_squared": round(r_squared, 5) if r_squared is not None else None,
    }


def _estimate_yule_walker(
    y: np.ndarray, x: np.ndarray, design: np.ndarray, n: int, m: int
) -> np.ndarray:
    """Yule-Walker AR estimate followed by least-squares exogenous gain.

    Kept as a thin wrapper so the legacy ``fit_arx`` path and the segmented
    ``train_prepared`` path share one sign convention and one implementation.
    The previous local copy returned ``+phi`` (the predictor form) while the
    design matrix uses the monic ``A(z)`` form, which flipped the AR signs and
    produced divergent forecasts for Yule-Walker fits.
    """
    target = y[len(y) - len(design) :]
    return _yule_walker_theta(design, target, n)


def _estimate_rls(design: np.ndarray, target: np.ndarray, forgetting: float = 0.996) -> np.ndarray:
    """Recursive least squares with exponential forgetting and feature scaling."""
    scales = np.std(design, axis=0)
    scales[scales < 1e-9] = 1.0
    phi = design / scales
    theta = np.zeros(phi.shape[1], dtype=float)
    covariance = np.eye(phi.shape[1], dtype=float) * 1e4
    for row, value in zip(phi, target):
        row = row.reshape(-1, 1)
        denominator = forgetting + float(np.asarray(row.T @ covariance @ row).reshape(()))
        gain = (covariance @ row) / denominator
        theta = theta + (gain.flatten() * (value - float(np.asarray(row.T @ theta).reshape(()))))
        covariance = (covariance - gain @ row.T @ covariance) / forgetting
        # Symmetric re-conditioning guards against floating-point drift.
        covariance = (covariance + covariance.T) * 0.5
    return theta / scales


def _arx_recurrence(
    y: np.ndarray,
    x: np.ndarray,
    a: np.ndarray,
    b: np.ndarray,
    start: int,
    end: int | None = None,
) -> np.ndarray:
    """Recursive ARX evaluation using previously *predicted* outputs."""
    stop = len(y) if end is None else min(end, len(y))
    output = np.full(stop - start, np.nan, dtype=float)
    for index, k in enumerate(range(start, stop)):
        ar = sum(float(a[i]) * float(y[k - i - 1]) for i in range(len(a)))
        ma = sum(float(b[j]) * float(x[k - j]) for j in range(len(b)) if k - j >= 0)
        value = -ar + ma
        output[index] = value
        # Feed the recursion its own prediction; lfilter is used for the
        # production forecast path and this method for diagnostics.
        y[k] = value
    return output


def _one_step_predictions(
    y: np.ndarray, x: np.ndarray, a: np.ndarray, b: np.ndarray, start: int
) -> np.ndarray:
    predictions = np.full(len(y) - start, np.nan, dtype=float)
    for index, k in enumerate(range(start, len(y))):
        ar = sum(float(a[i]) * float(y[k - i - 1]) for i in range(len(a)))
        ma = sum(float(b[j]) * float(x[k - j]) for j in range(len(b)) if k - j >= 0)
        predictions[index] = -ar + ma
    return predictions


def _inverse_z_forecast(
    y_history: np.ndarray,
    x_history: np.ndarray,
    x_future: np.ndarray,
    a: np.ndarray,
    b: np.ndarray,
) -> np.ndarray:
    """Continue an ARX transfer function by inverse Z/direct-form filtering.

    ``lfiltic`` converts the finite past-output/input condition into the
    delay state required by the inverse Z-transform difference equation.
    """
    if len(x_future) == 0:
        return np.array([], dtype=float)
    denominator = np.concatenate([[1.0], np.asarray(a, dtype=float)])
    numerator = np.asarray(b, dtype=float)
    if len(denominator) == 1:  # pure MA system
        leading = np.asarray(x_history, dtype=float)[-max(len(b) - 1, 0) :]
        combined = np.concatenate([leading, np.asarray(x_future, dtype=float)])
        result = np.convolve(combined, numerator)[len(leading) : len(leading) + len(x_future)]
        return np.asarray(result, dtype=float)

    y_past = list(np.asarray(y_history, dtype=float)[-max(len(a), 1) :][::-1])
    x_past = list(np.asarray(x_history, dtype=float)[-max(len(b) - 1, 0) :][::-1]) if len(b) > 1 else []
    try:
        initial = signal.lfiltic(numerator, denominator, y_past, x_past)
        result, _ = signal.lfilter(numerator, denominator, np.asarray(x_future, dtype=float), zi=initial)
        return np.asarray(result, dtype=float)
    except Exception:
        # Exact scalar recurrence fallback; useful when SciPy signals an
        # incompatible short history at the very start of a series.
        combined_y = list(np.asarray(y_history, dtype=float))
        combined_x = list(np.asarray(x_history, dtype=float)) + list(np.asarray(x_future, dtype=float))
        start = len(combined_y)
        extended_y = np.asarray(combined_y + [0.0] * len(x_future), dtype=float)
        output = _arx_recurrence(extended_y, combined_x, a, b, start, start + len(x_future))
        return output


def _build_equations(a: np.ndarray, b: np.ndarray) -> tuple[str, str]:
    def signed(coefficient: float, term: str) -> str:
        sign = "+" if coefficient >= 0 else "-"
        magnitude = abs(float(coefficient))
        return f" {sign} {magnitude:.6g}{term}"

    lhs = "y[k]"
    for index, coefficient in enumerate(a, start=1):
        lhs += signed(float(coefficient), f"y[k-{index}]")
    rhs = f"{float(b[0]):.6g}x[k]" if len(b) else "0"
    for index, coefficient in enumerate(b[1:], start=1):
        rhs += signed(float(coefficient), f"x[k-{index}]")
    equation = f"{lhs} = {rhs}"

    z = sp.Symbol("z")
    numerator = sum(sp.Float(float(value), 8) * z ** (-index) for index, value in enumerate(b))
    denominator = 1 + sum(sp.Float(float(value), 8) * z ** (-index) for index, value in enumerate(a, start=1))
    expression = sp.simplify(numerator / denominator)
    transfer = rf"H(z) = {sp.latex(expression)}"
    return equation, transfer


def analyze_roots(a: np.ndarray, b: np.ndarray) -> dict[str, Any]:
    denominator = np.concatenate([[1.0], np.asarray(a, dtype=float)])
    poles_complex = np.roots(denominator) if len(denominator) > 1 else np.array([], dtype=complex)
    zeros_complex = np.roots(np.asarray(b, dtype=float)) if len(b) > 1 and abs(b[0]) > 1e-12 else np.array([], dtype=complex)
    pole_magnitudes = [float(abs(value)) for value in poles_complex]
    is_stable = bool(all(value < 1.0 - 1e-9 for value in pole_magnitudes)) if pole_magnitudes else True
    max_pole = max(pole_magnitudes, default=0.0)

    def pack(values: np.ndarray) -> list[dict[str, float]]:
        return [
            {"real": round(float(value.real), 8), "imag": round(float(value.imag), 8), "magnitude": round(float(abs(value)), 8)}
            for value in values
        ]

    return {
        "poles": pack(poles_complex),
        "zeros": pack(zeros_complex),
        "is_stable": is_stable,
        "max_pole_magnitude": round(max_pole, 8),
        "stability_margin": round(1.0 - max_pole, 8),
    }


def fit_arx(
    y_values: Iterable[float],
    x_values: Iterable[float],
    n: int,
    m: int,
    method: str = "OLS",
    train_ratio: float = 0.8,
) -> FittedArx:
    _validate_orders(n, m)
    if method not in SUPPORTED_METHODS:
        raise MathEngineError(f"Unsupported estimation method: {method}")

    y = _as_float_array(y_values)
    x = _as_float_array(x_values)
    if len(y) != len(x):
        raise MathEngineError("y and x must have the same length")
    mask = np.isfinite(y) & np.isfinite(x)
    y, x = y[mask], x[mask]
    if len(y) < max(24, n + m + 10):
        raise MathEngineError("At least 24 valid observations are required to fit a model")

    train_end = int(np.clip(round(len(y) * train_ratio), max(n, m) + 12, len(y) - 4))
    design, target, fit_start = _design_matrix(y, x, n, m, end=train_end)

    if method == "OLS":
        theta = np.linalg.lstsq(design, target, rcond=None)[0]
    elif method == "Yule-Walker":
        theta = _estimate_yule_walker(y[:train_end], x[:train_end], design, n, m)
    else:
        theta = _estimate_rls(design, target)
    theta = np.nan_to_num(np.asarray(theta, dtype=float), nan=0.0, posinf=0.0, neginf=0.0)

    a = theta[:n]
    b = theta[n:]
    if len(b) == 0:
        b = np.array([0.0])
    one_step = _one_step_predictions(y[:train_end], x[:train_end], a, b, max(fit_start, max(n, m)))
    return FittedArx(
        a=a,
        b=b,
        method=method,
        y=y,
        x=x,
        design=design,
        fit_start=fit_start,
        train_end=train_end,
        in_sample=one_step,
    )


def _density_calibration(y: np.ndarray, density: np.ndarray, capacity: float) -> dict[str, float]:
    ratio = np.clip(y / max(capacity, 1.0), 0.0, 1.3)
    valid = np.isfinite(ratio) & np.isfinite(density) & (density > 0)
    ratio, density = ratio[valid], density[valid]
    if len(ratio) < 8:
        return {"constant": 24.0, "linear": 0.0, "quadratic": 0.0}
    coefficients = np.polyfit(ratio, density, 2, w=np.sqrt(np.maximum(ratio, 0.05)))
    return {
        "quadratic": float(coefficients[0]),
        "linear": float(coefficients[1]),
        "constant": float(coefficients[2]),
    }


def _density_from_flow(flow: np.ndarray, calibration: dict[str, float], capacity: float) -> np.ndarray:
    ratio = np.clip(flow / max(capacity, 1.0), 0.0, 1.4)
    density = (
        calibration["quadratic"] * ratio**2
        + calibration["linear"] * ratio
        + calibration["constant"]
    )
    return np.maximum(density, 1.0)


def _future_exogenous(
    x: np.ndarray, timestamps: list[datetime], horizon: int, step_minutes: int
) -> np.ndarray:
    """Seasonal-naive exogenous forecast using the same clock time each day."""
    if len(x) == 0:
        return np.zeros(horizon)
    if not timestamps or len(timestamps) != len(x):
        return np.repeat(float(np.median(x[-8:])), horizon)

    forecast = []
    stamp = timestamps[-1]
    step = timedelta(minutes=step_minutes)
    for _ in range(horizon):
        stamp = stamp + step
        target_minutes = stamp.hour * 60 + stamp.minute
        matches = [
            float(value)
            for value, previous in zip(x, timestamps)
            if previous.hour * 60 + previous.minute == target_minutes
        ]
        if len(matches) >= 2:
            forecast.append(float(np.median(matches[-4:])))
        else:
            forecast.append(float(np.median(x[-4:])))
    return np.asarray(forecast, dtype=float)


@dataclass
class PreparedSeries:
    """A uniform discrete grid split into gap-free contiguous blocks."""

    blocks: list[dict[str, Any]]
    step_minutes: int
    native_step_minutes: int
    source_points: int
    total_points: int
    interpolated_points: int
    gap_count: int
    capacity_vph: float


def prepare_series(
    rows: list[dict[str, Any]],
    segment: dict[str, Any],
    max_gap_steps: int = 6,
) -> PreparedSeries:
    """Reindex observations onto a uniform grid and split long sensor gaps.

    Gaps of at most ``max_gap_steps`` samples are linearly interpolated on the
    time axis. Longer gaps start a new contiguous block so that autoregressive
    lags never reach across a missing day or a multi-month outage.
    """
    if not rows:
        raise MathEngineError("No observations are available for model preparation")

    capacity = max(float(segment["capacity_vph"]), 1.0)
    ordered = sorted(rows, key=lambda item: item["timestamp"])
    stamps = pd.to_datetime(
        [item["timestamp"] for item in ordered], utc=True, format="ISO8601"
    )
    frame = pd.DataFrame(
        {
            "timestamp": stamps,
            "y": np.asarray([float(item["flow_rate_vph"]) for item in ordered], dtype=float),
            "x": np.asarray(
                [
                    float(item.get("external_factor") if item.get("external_factor") is not None else 1.0)
                    * capacity
                    for item in ordered
                ],
                dtype=float,
            ),
            "density": np.asarray(
                [float(item.get("density_vpkm") or 0.0) for item in ordered], dtype=float
            ),
        }
    )
    frame = (
        frame.drop_duplicates(subset="timestamp", keep="first")
        .set_index("timestamp")
        .sort_index()
    )
    if frame.empty:
        raise MathEngineError("No observations remain after timestamp de-duplication")

    differences = frame.index.to_series().diff().dt.total_seconds().dropna() / 60.0
    positive = differences[differences > 0]
    native_step = int(round(float(positive.median()))) if len(positive) else 60
    native_step = max(native_step, 1)
    step = native_step

    full_index = pd.date_range(frame.index.min(), frame.index.max(), freq=f"{step}min", tz="UTC")
    grid = frame.reindex(full_index)
    raw_missing = int(grid["y"].isna().sum())
    for column in ("y", "x", "density"):
        grid[column] = grid[column].interpolate(
            method="time", limit=max_gap_steps, limit_area="inside"
        )
    interpolated = max(raw_missing - int(grid["y"].isna().sum()), 0)

    valid = (grid["y"].notna() & grid["x"].notna()).to_numpy()
    blocks: list[dict[str, Any]] = []
    index = 0
    gaps = 0
    while index < len(valid):
        if not valid[index]:
            index += 1
            continue
        start = index
        while index < len(valid) and valid[index]:
            index += 1
        end = index
        chunk = grid.iloc[start:end]
        if len(chunk) < 2:
            continue
        if blocks:
            gaps += 1
        density_values = chunk["density"].to_numpy(dtype=float)
        density_values = np.where(np.isfinite(density_values), density_values, 0.0)
        blocks.append(
            {
                "y": chunk["y"].to_numpy(dtype=float),
                "x": chunk["x"].to_numpy(dtype=float),
                "density": density_values,
                "timestamps": list(chunk.index.to_pydatetime()),
                "k": list(range(start, end)),
            }
        )

    if not blocks:
        raise MathEngineError("No contiguous observations remain after gap handling")

    return PreparedSeries(
        blocks=blocks,
        step_minutes=step,
        native_step_minutes=native_step,
        source_points=len(frame),
        total_points=sum(len(block["y"]) for block in blocks),
        interpolated_points=interpolated,
        gap_count=gaps,
        capacity_vph=capacity,
    )


def _yule_walker_theta(design: np.ndarray, target: np.ndarray, n: int) -> np.ndarray:
    """Yule-Walker AR normal equations plus a least-squares exogenous gain."""
    if n == 0:
        return np.linalg.lstsq(design, target, rcond=None)[0]

    centered = target - float(np.mean(target))
    count = len(centered)
    autocov = np.asarray(
        [
            float(np.dot(centered[: count - lag], centered[lag:]) / max(count - lag, 1))
            for lag in range(n + 1)
        ],
        dtype=float,
    )
    toeplitz = np.empty((n, n), dtype=float)
    for row in range(n):
        for column in range(n):
            toeplitz[row, column] = autocov[abs(row - column)]
    rhs = autocov[1 : n + 1]
    try:
        phi = np.linalg.solve(toeplitz, rhs)
    except np.linalg.LinAlgError:
        phi = np.linalg.lstsq(toeplitz, rhs, rcond=None)[0]
    # Our state-space convention is y[k] + a1 y[k-1] + ... = B(z) x[k].
    a = -np.asarray(phi, dtype=float)
    if design.shape[1] <= n:
        return a
    exogenous = design[:, n:]
    adjusted_target = target - design[:, :n] @ a
    try:
        b = np.linalg.lstsq(exogenous, adjusted_target, rcond=None)[0]
    except np.linalg.LinAlgError as exc:
        raise MathEngineError("Yule-Walker exogenous regression is singular") from exc
    return np.concatenate([a, b])


def _theta_from_design(
    design: np.ndarray, target: np.ndarray, n: int, method: str
) -> np.ndarray:
    if method == "OLS":
        return np.linalg.lstsq(design, target, rcond=None)[0]
    if method == "Yule-Walker":
        return _yule_walker_theta(design, target, n)
    return _estimate_rls(design, target)


def _sample_rows(rows: list[dict[str, Any]], limit: int = 420) -> list[dict[str, Any]]:
    if len(rows) <= limit:
        return rows
    indices = np.linspace(0, len(rows) - 1, limit).round().astype(int)
    return [rows[int(index)] for index in indices]


def _rolling_validation(
    blocks: list[dict[str, Any]],
    split_total: int,
    a: np.ndarray,
    b: np.ndarray,
    step_minutes: int,
    capacity: float,
    horizon: int,
) -> dict[str, Any]:
    """Walk the whole validation split in fixed-horizon multi-step windows."""
    actual_values: list[float] = []
    predicted_values: list[float] = []
    rows: list[dict[str, Any]] = []
    cumulative = 0
    guard = capacity * 2.0

    for block in blocks:
        length = len(block["y"])
        train_end = int(min(length, max(0, split_total - cumulative)))
        start = max(max(len(a), len(b) - 1), train_end) if train_end else max(
            len(a), len(b) - 1
        )
        if start < length:
            for origin in range(start, length, horizon):
                steps = min(horizon, length - origin)
                forecast = _inverse_z_forecast(
                    block["y"][:origin],
                    block["x"][:origin],
                    block["x"][origin : origin + steps],
                    a,
                    b,
                )
                forecast = np.nan_to_num(
                    np.asarray(forecast, dtype=float), nan=0.0, posinf=guard, neginf=-guard
                )
                forecast = np.clip(forecast, -guard, guard)
                for offset in range(steps):
                    actual = float(block["y"][origin + offset])
                    predicted = float(forecast[offset])
                    actual_values.append(actual)
                    predicted_values.append(predicted)
                    rows.append(
                        {
                            "time_step_k": int(block["k"][origin + offset]),
                            "timestamp": _format_ts(block["timestamps"][origin + offset]),
                            "actual_flow_vph": round(actual, 3),
                            "predicted_flow_vph": round(predicted, 3),
                            "residual": round(actual - predicted, 3),
                            "capacity_ratio": round(actual / capacity, 5),
                        }
                    )
        cumulative += length

    actual_array = np.asarray(actual_values, dtype=float)
    predicted_array = np.asarray(predicted_values, dtype=float)
    residuals = actual_array - predicted_array
    return {
        "rows": _sample_rows(rows),
        "all_rows": rows,
        "metrics": metrics(actual_array, predicted_array),
        "split_index": int(split_total),
        "points": int(actual_array.size),
        "residual_std": round(float(np.nanstd(residuals)), 4)
        if residuals.size
        else 0.0,
        "residual_mean": round(float(np.nanmean(residuals)), 4)
        if residuals.size
        else None,
    }


def _future_forecast(
    blocks: list[dict[str, Any]],
    a: np.ndarray,
    b: np.ndarray,
    step_minutes: int,
    capacity: float,
    horizon: int,
) -> dict[str, Any]:
    required = max(len(a), len(b) - 1, 1)
    block = blocks[-1]
    for candidate in reversed(blocks):
        if len(candidate["y"]) > required:
            block = candidate
            break

    all_y = np.concatenate([item["y"] for item in blocks])
    all_density = np.concatenate([item["density"] for item in blocks])
    calibration = _density_calibration(all_y, all_density, capacity)
    x_future = _future_exogenous(
        block["x"], block["timestamps"], horizon, step_minutes
    )
    raw = _inverse_z_forecast(block["y"], block["x"], x_future, a, b)
    raw = np.nan_to_num(np.asarray(raw, dtype=float), nan=0.0, posinf=0.0, neginf=0.0)
    clipped = bool(np.any(raw < 0) or np.any(raw > capacity * 1.15))
    flow = np.clip(raw, 0.0, capacity * 1.15)
    density = _density_from_flow(flow, calibration, capacity)

    future_rows: list[dict[str, Any]] = []
    severity_rows: list[dict[str, Any]] = []
    last_k = int(block["k"][-1])
    last_stamp = block["timestamps"][-1]
    for index, value in enumerate(flow, start=1):
        stamp = last_stamp + timedelta(minutes=step_minutes * index)
        ratio = float(value / max(capacity, 1.0))
        severity = "CRITICAL" if ratio >= 0.95 else "WARNING" if ratio >= 0.85 else None
        speed = float(value / max(density[index - 1], 1.0))
        future_rows.append(
            {
                "step_ahead": index,
                "time_step_k": last_k + index,
                "timestamp": _format_ts(stamp),
                "predicted_flow_vph": round(float(value), 3),
                "predicted_density_vpkm": round(float(density[index - 1]), 3),
                "predicted_speed_kmh": round(speed, 3),
                "capacity_ratio": round(ratio, 5),
                "congestion_level": severity or "FREE_FLOW",
                "exogenous_input": round(float(x_future[index - 1]), 3),
            }
        )
        if severity:
            severity_rows.append(
                {
                    "predicted_step_k": last_k + index,
                    "severity": severity,
                    "predicted_flow": round(float(value), 3),
                    "capacity_ratio": round(ratio, 5),
                    "timestamp": _format_ts(stamp),
                }
            )

    return {
        "rows": future_rows,
        "step_minutes": step_minutes,
        "horizon": horizon,
        "clipped": clipped,
        "density_calibration": calibration,
        "alerts": severity_rows,
    }


def train_prepared(
    prepared: PreparedSeries,
    n: int,
    m: int,
    method: str = "OLS",
    train_ratio: float = 0.8,
    validation_horizon: int = 24,
) -> dict[str, Any]:
    """Estimate one ARX model on the full multi-block training prefix."""
    _validate_orders(n, m)
    if method not in SUPPORTED_METHODS:
        raise MathEngineError(f"Unsupported estimation method: {method}")

    total = prepared.total_points
    if total < max(24, n + m + 10):
        raise MathEngineError("At least 24 valid observations are required to fit a model")
    split_total = int(
        np.clip(round(total * train_ratio), max(n, m) + 12, total - 4)
    )

    designs: list[np.ndarray] = []
    targets: list[np.ndarray] = []
    cumulative = 0
    begin = max(n, m, 1)
    for block in prepared.blocks:
        length = len(block["y"])
        train_end = int(min(length, max(0, split_total - cumulative)))
        if train_end - begin >= max(n + m + 2, 8):
            design, target, _ = _design_matrix(
                block["y"], block["x"], n, m, start=begin, end=train_end
            )
            designs.append(design)
            targets.append(target)
        cumulative += length
    if not designs:
        raise MathEngineError("The training prefix is too short for the requested order")

    design = np.vstack(designs)
    target = np.concatenate(targets)
    theta = _theta_from_design(design, target, n, method)
    theta = np.nan_to_num(np.asarray(theta, dtype=float), nan=0.0, posinf=0.0, neginf=0.0)
    a = theta[:n]
    b = theta[n:] if len(theta) > n else np.array([0.0])
    if b.size == 0:
        b = np.array([0.0])

    training_metrics = metrics(target, design @ theta)
    validation = _rolling_validation(
        prepared.blocks,
        split_total,
        a,
        b,
        prepared.step_minutes,
        prepared.capacity_vph,
        max(1, validation_horizon),
    )
    future = _future_forecast(
        prepared.blocks,
        a,
        b,
        prepared.step_minutes,
        prepared.capacity_vph,
        max(1, validation_horizon),
    )
    return {
        "a": a,
        "b": b,
        "method": method,
        "theta": theta,
        "design": design,
        "target": target,
        "training_metrics": training_metrics,
        "validation": validation,
        "future": future,
        "split_total": split_total,
        "training_rows": int(design.shape[0]),
        "validation_rows": int(validation["points"]),
    }


def build_segmented_payload(
    fit: dict[str, Any],
    segment: dict[str, Any],
    prepared: PreparedSeries,
    train_ratio: float = 0.8,
) -> dict[str, Any]:
    """Create the persisted model record from a full-dataset segmented fit."""
    a = np.asarray(fit["a"], dtype=float)
    b = np.asarray(fit["b"], dtype=float)
    roots = analyze_roots(a, b)
    equation, transfer = _build_equations(a, b)
    denominator_sum = float(np.sum(np.concatenate([[1.0], a])))
    all_y = np.concatenate([block["y"] for block in prepared.blocks])
    return {
        "order_n": int(len(a)),
        "order_m": int(max(len(b) - 1, 0)),
        "estimation_method": fit["method"],
        "a_coeffs": [round(float(value), 8) for value in a],
        "b_coeffs": [round(float(value), 8) for value in b],
        "transfer_function_latex": transfer,
        "equation_latex": equation,
        "is_stable": roots["is_stable"],
        "poles": roots["poles"],
        "zeros": roots["zeros"],
        "max_pole_magnitude": roots["max_pole_magnitude"],
        "stability_margin": roots["stability_margin"],
        "fit_metrics": fit["training_metrics"],
        "validation_metrics": fit["validation"]["metrics"],
        "training_points": int(fit["training_rows"]),
        "validation_points": int(fit["validation_rows"]),
        "train_ratio": train_ratio,
        "dc_gain": round(float(np.sum(b) / denominator_sum), 6)
        if abs(denominator_sum) > 1e-9
        else None,
        "mean_flow_vph": round(float(np.mean(all_y)), 3),
        "capacity_vph": int(segment["capacity_vph"]),
        "step_minutes": prepared.step_minutes,
        "gap_count": prepared.gap_count,
        "interpolated_points": prepared.interpolated_points,
    }


def evaluate_prepared(
    model: dict[str, Any],
    segment: dict[str, Any],
    prepared: PreparedSeries,
    horizon: int,
    train_ratio: float = 0.8,
) -> dict[str, Any]:
    """Evaluate a stored model on prepared full-dataset blocks and forecast."""
    if horizon < 1 or horizon > 96:
        raise MathEngineError("Horizon must be between 1 and 96 discrete steps")
    a = _as_float_array(model["a_coeffs"])
    b = _as_float_array(model["b_coeffs"])
    capacity = float(segment["capacity_vph"])
    total = prepared.total_points
    split_total = int(np.clip(round(total * train_ratio), max(len(a), len(b)) + 8, total - 4))
    validation = _rolling_validation(
        prepared.blocks,
        split_total,
        a,
        b,
        prepared.step_minutes,
        capacity,
        horizon,
    )
    future = _future_forecast(
        prepared.blocks, a, b, prepared.step_minutes, capacity, horizon
    )
    return {
        "validation": {
            "rows": validation["rows"],
            "all_rows": validation.get("all_rows", validation["rows"]),
            "metrics": validation["metrics"],
            "split_index": validation["split_index"],
            "residual_std": validation["residual_std"],
            "residual_mean": validation["residual_mean"],
            "points": validation["points"],
        },
        "future": {
            "rows": future["rows"],
            "step_minutes": future["step_minutes"],
            "horizon": future["horizon"],
            "clipped": future["clipped"],
            "density_calibration": future["density_calibration"],
        },
        "alerts": future["alerts"],
        "model_diagnostics": {
            "is_stable": bool(model.get("is_stable")),
            "max_pole_magnitude": model.get("max_pole_magnitude"),
            "training_points": split_total,
            "validation_points": validation["points"],
        },
    }


def metrics(actual: Iterable[float], predicted: Iterable[float]) -> dict[str, float | None]:
    return _safe_metrics(_as_float_array(actual), _as_float_array(predicted))


def model_diagnostics(a_values: Iterable[float], b_values: Iterable[float]) -> dict[str, Any]:
    a = _as_float_array(a_values)
    b = _as_float_array(b_values)
    roots = analyze_roots(a, b)
    equation, transfer = _build_equations(a, b)
    denominator_sum = float(np.sum(np.concatenate([[1.0], a])))
    return {
        **roots,
        "equation_latex": equation,
        "transfer_function_latex": transfer,
        "dc_gain": round(float(np.sum(b) / denominator_sum), 6)
        if abs(denominator_sum) > 1e-9
        else None,
    }


def one_step_series(
    a_values: Iterable[float],
    b_values: Iterable[float],
    y_values: Iterable[float],
    x_values: Iterable[float],
) -> np.ndarray:
    a = _as_float_array(a_values)
    b = _as_float_array(b_values)
    y = _as_float_array(y_values)
    x = _as_float_array(x_values)
    start = max(len(a), len(b) - 1)
    return _one_step_predictions(y, x, a, b, start)


def historical_validation_metrics(
    a_values: Iterable[float],
    b_values: Iterable[float],
    y_values: Iterable[float],
    x_values: Iterable[float],
    train_ratio: float = 0.8,
) -> tuple[np.ndarray, dict[str, float | None], int]:
    a = _as_float_array(a_values)
    b = _as_float_array(b_values)
    y = _as_float_array(y_values)
    x = _as_float_array(x_values)
    split = int(np.clip(round(len(y) * train_ratio), max(len(a), len(b)) + 8, len(y) - 4))
    predictions = _inverse_z_forecast(y[:split], x[:split], x[split:], a, b)
    scores = metrics(y[split:], predictions)
    return predictions, scores, split


def stationarity_report(values: Iterable[float]) -> dict[str, Any]:
    series = _as_float_array(values)
    series = series[np.isfinite(series)]
    if len(series) < 20:
        return {
            "available": False,
            "is_stationary": None,
            "adf_stat": None,
            "p_value": None,
            "variance_ratio": None,
            "message": "At least 20 observations are required for an ADF test.",
        }
    try:
        if adfuller is None:
            raise RuntimeError("statsmodels unavailable")
        result = adfuller(series, autolag="AIC")
        stat, p_value = float(result[0]), float(result[1])
        half = len(series) // 2
        variance_ratio = float(np.var(series[half:]) / max(np.var(series[:half]), 1e-9))
        stationary = p_value < 0.05
        message = (
            "Stationary at the 5% significance level; differencing is not required."
            if stationary
            else "Unit-root behaviour detected. Consider differencing or modelling a shorter window."
        )
        return {
            "available": True,
            "is_stationary": stationary,
            "adf_stat": round(stat, 6),
            "p_value": round(p_value, 8),
            "critical_values": {key: round(float(value), 6) for key, value in result[4].items()},
            "variance_ratio": round(variance_ratio, 6),
            "message": message,
        }
    except Exception as exc:  # noqa: BLE001
        half = len(series) // 2
        variance_ratio = float(np.var(series[half:]) / max(np.var(series[:half]), 1e-9))
        return {
            "available": False,
            "is_stationary": None,
            "adf_stat": None,
            "p_value": None,
            "variance_ratio": round(variance_ratio, 6),
            "message": f"ADF test unavailable: {exc}",
        }


def _format_ts(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def build_model_payload(
    fit: FittedArx,
    segment: dict[str, Any],
    timestamps: list[str],
    density: list[float],
    train_ratio: float = 0.8,
) -> dict[str, Any]:
    roots = analyze_roots(fit.a, fit.b)
    equation, transfer = _build_equations(fit.a, fit.b)
    actual_train = fit.y[max(fit.fit_start, max(len(fit.a), len(fit.b) - 1)) : fit.train_end]
    predicted_train = fit.in_sample
    train_metrics = metrics(actual_train, predicted_train)

    return {
        "order_n": int(len(fit.a)),
        "order_m": int(max(len(fit.b) - 1, 0)),
        "estimation_method": fit.method,
        "a_coeffs": [round(float(value), 8) for value in fit.a],
        "b_coeffs": [round(float(value), 8) for value in fit.b],
        "transfer_function_latex": transfer,
        "equation_latex": equation,
        "is_stable": roots["is_stable"],
        "poles": roots["poles"],
        "zeros": roots["zeros"],
        "max_pole_magnitude": roots["max_pole_magnitude"],
        "stability_margin": roots["stability_margin"],
        "fit_metrics": train_metrics,
        "training_points": int(fit.train_end),
        "validation_points": int(len(fit.y) - fit.train_end),
        "train_ratio": train_ratio,
        "dc_gain": round(float(np.sum(fit.b) / np.sum(np.concatenate([[1.0], fit.a]))), 6)
        if abs(float(np.sum(np.concatenate([[1.0], fit.a])))) > 1e-9
        else None,
        "mean_flow_vph": round(float(np.mean(fit.y)), 3),
        "capacity_vph": int(segment["capacity_vph"]),
        "timestamps": timestamps,
        "density": density,
    }


def evaluate_and_forecast(
    model: dict[str, Any],
    segment: dict[str, Any],
    rows: list[dict[str, Any]],
    horizon: int,
    train_ratio: float = 0.8,
) -> dict[str, Any]:
    """Prepare the full stored series, then evaluate and forecast on it."""
    prepared = prepare_series(rows, segment)
    return evaluate_prepared(model, segment, prepared, horizon, train_ratio)
