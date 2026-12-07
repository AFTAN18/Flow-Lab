"""Seed a Supabase project with three 72-hour traffic corridors and baseline models.

Usage (from repository root):
    python supabase/seed.py

Required environment variables:
    SUPABASE_URL
    SUPABASE_SERVICE_KEY

The service-role key is required because the schema's write policies are
restricted to authenticated engineers. Never expose this key to the browser.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from uuid import uuid4

import numpy as np
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))
load_dotenv(ROOT / ".env")
load_dotenv(BACKEND / ".env")

try:
    from supabase import create_client
except ImportError as exc:  # pragma: no cover
    raise SystemExit("Install backend dependencies first: pip install -r backend/requirements.txt") from exc

from math_engine import build_model_payload, fit_arx  # noqa: E402
from simulator import DEMO_SEGMENTS, SimulatorOptions, generate_corridor_readings  # noqa: E402


def chunks(items, size: int = 350):
    for index in range(0, len(items), size):
        yield items[index : index + size]


def main() -> None:
    url = os.getenv("SUPABASE_URL")
    key = os.getenv("SUPABASE_SERVICE_KEY") or os.getenv("SUPABASE_KEY")
    if not url or not key:
        raise SystemExit(
            "Set SUPABASE_URL and SUPABASE_SERVICE_KEY in .env (or the shell) before seeding."
        )

    client = create_client(url, key)
    segment_rows = [{key: value for key, value in segment.items() if key != "profile"} for segment in DEMO_SEGMENTS]

    print("Upserting road segments...")
    client.table("road_segments").upsert(segment_rows, on_conflict="id").execute()

    all_readings = []
    for index, segment in enumerate(DEMO_SEGMENTS):
        segment_id = segment["id"]
        print(f"Clearing previous demo data for {segment['corridor_code']}...")
        client.table("congestion_alerts").delete().eq("segment_id", segment_id).execute()
        client.table("prediction_runs").delete().eq("segment_id", segment_id).execute()
        client.table("model_configs").delete().eq("segment_id", segment_id).execute()
        client.table("traffic_readings").delete().eq("segment_id", segment_id).execute()

        readings = generate_corridor_readings(
            segment,
            SimulatorOptions(hours=72, step_minutes=15, seed=4100 + index),
        )
        payload = [
            {
                "segment_id": segment_id,
                "timestamp": row["timestamp"],
                "time_step_k": row["time_step_k"],
                "vehicle_count": row["vehicle_count"],
                "density_vpkm": row["density_vpkm"],
                "flow_rate_vph": row["flow_rate_vph"],
                "external_factor": row["external_factor"],
                "is_cleaned": False,
            }
            for row in readings
        ]
        for chunk in chunks(payload):
            client.table("traffic_readings").insert(chunk).execute()
        all_readings.append((segment, readings))
        print(f"  inserted {len(payload)} discrete-time observations")

    print("Fitting baseline ARX(2,1) models with OLS...")
    for segment, readings in all_readings:
        y = np.asarray([row["flow_rate_vph"] for row in readings], dtype=float)
        x = np.asarray(
            [row["external_factor"] * segment["capacity_vph"] for row in readings], dtype=float
        )
        fit = fit_arx(y, x, 2, 1, "OLS", 0.8)
        model = build_model_payload(
            fit,
            segment,
            [row["timestamp"] for row in readings],
            [row["density_vpkm"] for row in readings],
        )
        record = {
            "id": str(uuid4()),
            "segment_id": segment["id"],
            "order_n": model["order_n"],
            "order_m": model["order_m"],
            "estimation_method": model["estimation_method"],
            "a_coeffs": model["a_coeffs"],
            "b_coeffs": model["b_coeffs"],
            "transfer_function_latex": model["transfer_function_latex"],
            "is_stable": model["is_stable"],
        }
        client.table("model_configs").insert(record).execute()
        print(f"  {segment['corridor_code']}: {'stable' if model['is_stable'] else 'UNSTABLE'}")

    print("\nSeed complete: 3 corridors, 864 readings, 3 fitted ARX models.")
    print("Start the API and open the console.")


if __name__ == "__main__":
    main()
