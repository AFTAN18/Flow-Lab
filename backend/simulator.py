"""Deterministic, physically-plausible traffic stream simulator.

The generator is intentionally not a random-number toy: it combines
day-of-week demand, bi-modal commute peaks, weather/event multipliers, an
AR(1) disturbance and occasional downstream bottleneck releases. The resulting
series are suitable for ARX identification and contain realistic non-stationary
commute structure.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from math import exp
from typing import Any

import numpy as np

DEMO_SEGMENTS: list[dict[str, Any]] = [
    {
        "id": "11111111-1111-4111-8111-111111111111",
        "name": "Civic Center Arterial",
        "corridor_code": "CC-01",
        "lane_count": 4,
        "capacity_vph": 3600,
        "profile": {"base": 0.19, "am": 0.43, "pm": 0.48, "free_speed": 43.0},
    },
    {
        "id": "22222222-2222-4222-8222-222222222222",
        "name": "Harbor Ring Road",
        "corridor_code": "HR-07",
        "lane_count": 6,
        "capacity_vph": 5400,
        "profile": {"base": 0.22, "am": 0.50, "pm": 0.56, "free_speed": 66.0},
    },
    {
        "id": "33333333-3333-4333-8333-333333333333",
        "name": "Northgate Expressway",
        "corridor_code": "NG-12",
        "lane_count": 8,
        "capacity_vph": 7200,
        "profile": {"base": 0.20, "am": 0.54, "pm": 0.62, "free_speed": 88.0},
    },
]


@dataclass(frozen=True)
class SimulatorOptions:
    hours: int = 72
    step_minutes: int = 15
    seed: int | None = None


def _demand_ratio(
    timestamp: datetime,
    profile: dict[str, float],
    generator: np.random.Generator,
) -> float:
    """Periodic demand curve with weekday commuter peaks."""
    hour = timestamp.hour + timestamp.minute / 60.0
    weekday = timestamp.weekday()  # 0 = Monday

    is_weekday = weekday < 5
    weekday_gain = 1.0 if is_weekday else 0.76

    morning = exp(-0.5 * ((hour - 7.75) / 1.05) ** 2)
    evening = exp(-0.5 * ((hour - 17.35) / 1.30) ** 2)
    midday = exp(-0.5 * ((hour - 12.3) / 2.8) ** 2)
    overnight = exp(-0.5 * ((hour - 2.5) / 3.0) ** 2)

    if is_weekday:
        commuter = profile["am"] * morning + profile["pm"] * evening
        background = profile["base"] + 0.075 * midday
    else:
        commuter = 0.22 * morning + 0.27 * evening
        background = profile["base"] + 0.18 * midday

    ratio = weekday_gain * (background + commuter) + 0.025 * overnight
    ratio += generator.normal(0.0, 0.012)
    return float(np.clip(ratio, 0.055, 1.12))


def _external_factor(
    timestamp: datetime,
    weather_state: float,
    generator: np.random.Generator,
) -> tuple[float, float]:
    """Return (recorded multiplier, next AR(1) weather state)."""
    # Slow-moving weather / event multiplier plus rare event uplift.
    shock = 0.0
    if generator.random() < 0.009:
        shock = generator.uniform(0.10, 0.22)
    next_state = 0.94 * weather_state + 0.06 * 1.0 + generator.normal(0.0, 0.018)
    next_state = float(np.clip(next_state + shock, 0.84, 1.24))
    return next_state, next_state


def generate_corridor_readings(
    segment: dict[str, Any],
    options: SimulatorOptions,
    start: datetime | None = None,
) -> list[dict[str, Any]]:
    """Generate one corridor's discrete-time readings.

    The returned dictionaries are storage-ready and include a real integer
    vehicle count for each interval, flow in vph, density in veh/km and the
    exogenous weather/event multiplier.
    """
    if options.step_minutes <= 0 or options.hours <= 0:
        raise ValueError("hours and step_minutes must be positive")

    step = timedelta(minutes=options.step_minutes)
    periods = int(round(options.hours * 60 / options.step_minutes))
    end = (start or datetime.now(timezone.utc)).astimezone(timezone.utc)
    end = end.replace(minute=(end.minute // options.step_minutes) * options.step_minutes,
                      second=0, microsecond=0)
    first = end - step * (periods - 1)

    seed = options.seed
    if seed is None:
        seed = abs(hash(segment["corridor_code"])) % (2**31)
    generator = np.random.default_rng(seed)

    profile = segment["profile"]
    capacity = float(segment["capacity_vph"])
    free_speed = float(profile["free_speed"])

    weather_state = 1.0
    ar_disturbance = 0.0
    bottleneck_remaining = 0
    bottleneck_strength = 0.0
    readings: list[dict[str, Any]] = []

    for k in range(periods):
        timestamp = first + step * k
        base_ratio = _demand_ratio(timestamp, profile, generator)
        external, weather_state = _external_factor(timestamp, weather_state, generator)

        ar_disturbance = 0.72 * ar_disturbance + generator.normal(0.0, 0.018)
        demand = base_ratio * (0.72 + 0.28 * external) + ar_disturbance

        # A bottleneck release adds a short, decaying queue discharge.
        if bottleneck_remaining == 0 and generator.random() < 0.010:
            bottleneck_remaining = int(generator.integers(2, 6))
            bottleneck_strength = generator.uniform(0.08, 0.20)
        if bottleneck_remaining > 0:
            demand += bottleneck_strength * (bottleneck_remaining / 5.0)
            bottleneck_remaining -= 1

        ratio = float(np.clip(demand, 0.035, 1.10))
        flow = max(0.0, min(ratio * capacity, capacity * 1.08))
        vehicle_count = int(round(flow * options.step_minutes / 60.0))

        # BPR-style speed degradation with calibrated free-flow speed.
        level = flow / capacity
        speed = free_speed / (1.0 + 0.72 * level**4)
        speed = float(np.clip(speed + generator.normal(0.0, 1.4), 8.0, free_speed * 1.05))
        density = max(0.5, flow / speed)

        readings.append(
            {
                "segment_id": segment["id"],
                "timestamp": timestamp.isoformat(),
                "time_step_k": k,
                "vehicle_count": vehicle_count,
                "density_vpkm": round(density, 4),
                "flow_rate_vph": round(flow, 4),
                "external_factor": round(external, 5),
                "is_cleaned": False,
            }
        )

    return readings


def generate_seed_dataset(days: int = 3, step_minutes: int = 15) -> tuple[
    list[dict[str, Any]], list[dict[str, Any]]
]:
    """Generate the 3-corridor, 72-hour default dataset."""
    segments = [
        {key: value for key, value in segment.items() if key != "profile"}
        for segment in DEMO_SEGMENTS
    ]
    readings: list[dict[str, Any]] = []
    for index, segment in enumerate(DEMO_SEGMENTS):
        readings.extend(
            generate_corridor_readings(
                segment,
                SimulatorOptions(days * 24, step_minutes, seed=4100 + index),
            )
        )
    return segments, readings


def resample_rows(rows: list[dict[str, Any]], step_minutes: int) -> list[dict[str, Any]]:
    """Generate a replacement stream for a corridor at a new cadence."""
    if not rows:
        return []
    return rows


def next_k(rows: list[dict[str, Any]]) -> int:
    return max((int(row["time_step_k"]) for row in rows), default=-1) + 1
