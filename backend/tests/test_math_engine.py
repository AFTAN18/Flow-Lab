"""Unit tests for the difference-equation / Z-transform engine."""
from __future__ import annotations

import numpy as np

import math_engine
from simulator import DEMO_SEGMENTS, SimulatorOptions, generate_corridor_readings


def _synthetic_arx(points: int = 320):
    generator = np.random.default_rng(7)
    x = 900 + 180 * np.sin(np.arange(points) / 9) + generator.normal(0, 15, points)
    y = np.zeros(points)
    for k in range(2, points):
        y[k] = -(-1.5 * y[k - 1] + 0.56 * y[k - 2]) + 0.38 * x[k] + 0.16 * x[k - 1]
    return y, x


def test_ols_recovers_known_arx_coefficients():
    y, x = _synthetic_arx()
    fit = math_engine.fit_arx(y, x, 2, 1, "OLS", 0.8)
    assert np.allclose(fit.a, [-1.5, 0.56], atol=0.02)
    assert np.allclose(fit.b, [0.38, 0.16], atol=0.02)
    diagnostics = math_engine.model_diagnostics(fit.a, fit.b)
    assert diagnostics["is_stable"] is True
    assert diagnostics["max_pole_magnitude"] < 1.0


def test_yule_walker_and_rls_are_finite_and_stable_alternatives():
    y, x = _synthetic_arx()
    for method in ("Yule-Walker", "RLS"):
        fit = math_engine.fit_arx(y, x, 2, 1, method, 0.8)
        assert np.all(np.isfinite(fit.a))
        assert np.all(np.isfinite(fit.b))
        assert len(fit.a) == 2
        assert len(fit.b) == 2


def test_yule_walker_uses_monic_denominator_sign_convention():
    """Regression guard: predictor-form ``+phi`` flips poles outside the unit circle."""
    y, x = _synthetic_arx()
    fit = math_engine.fit_arx(y, x, 2, 1, "Yule-Walker", 0.8)
    diagnostics = math_engine.model_diagnostics(fit.a, fit.b)
    assert diagnostics["is_stable"] is True
    assert diagnostics["max_pole_magnitude"] < 1.0


def test_inverse_z_forecast_matches_direct_recurrence():
    y, x = _synthetic_arx(120)
    a = np.array([-1.5, 0.56])
    b = np.array([0.38, 0.16])
    future_x = np.full(12, 940.0)
    forecast = math_engine._inverse_z_forecast(y[:80], x[:80], future_x, a, b)
    # Direct evaluation from the final 80-sample state.
    state_y = list(y[:80])
    combined_x = list(x[:80]) + list(future_x)
    for k in range(80, 92):
        value = (
            -a[0] * state_y[k - 1]
            - a[1] * state_y[k - 2]
            + b[0] * combined_x[k]
            + b[1] * combined_x[k - 1]
        )
        state_y.append(value)
    assert np.allclose(forecast, np.asarray(state_y[80:92]), atol=1e-7)


def test_validation_metrics_are_real_numbers():
    y, x = _synthetic_arx()
    fit = math_engine.fit_arx(y, x, 2, 1, "OLS", 0.8)
    predictions, scores, split = math_engine.historical_validation_metrics(
        fit.a, fit.b, y, x, 0.8
    )
    assert split == 256
    assert len(predictions) == len(y) - split
    assert scores["mae"] is not None
    assert scores["rmse"] is not None
    assert scores["r_squared"] > 0.98


def test_stationarity_report_detects_white_noise():
    generator = np.random.default_rng(3)
    report = math_engine.stationarity_report(generator.normal(size=200))
    assert report["available"] is True
    assert report["is_stationary"] is True
    assert report["p_value"] < 0.05


def test_simulator_produces_three_realistic_corridors():
    segment = DEMO_SEGMENTS[0]
    options = SimulatorOptions(hours=72, step_minutes=15, seed=99)
    readings = generate_corridor_readings(segment, options)
    assert len(readings) == 288
    flows = np.asarray([row["flow_rate_vph"] for row in readings])
    densities = np.asarray([row["density_vpkm"] for row in readings])
    assert flows.min() >= 0
    assert flows.max() <= segment["capacity_vph"] * 1.0801
    assert densities.min() > 0
    assert np.unique(np.round(flows, 0)).size > 100
    assert {row["time_step_k"] for row in readings} == set(range(288))
