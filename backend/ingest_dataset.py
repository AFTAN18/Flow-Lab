"""Ingest the full Metro Interstate Traffic Volume dataset.

Usage (from the repository root):
    python backend/ingest_dataset.py
    python backend/ingest_dataset.py --reset
    python backend/ingest_dataset.py --csv backend/data/Metro_Interstate_Traffic_Volume.csv

The script cleans the 48,204-row Kaggle export down to 40,575 unique hourly
observations, builds a composite exogenous input x[k], derives density from the
interstate capacity, and upserts the result in 1,000-row batches. It is
idempotent: re-running without ``--reset`` does not duplicate rows.

Environment:
    SUPABASE_URL / SUPABASE_SECRET_KEY   (preferred production path)
    DATABASE_URL                         (optional direct psycopg2 COPY path)
    ALLOW_LOCAL_FALLBACK=true            (SQLite development fallback)
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path
from typing import Any, Iterable

import numpy as np
import pandas as pd
from dotenv import load_dotenv

BACKEND = Path(__file__).resolve().parent
ROOT = BACKEND.parent
sys.path.insert(0, str(BACKEND))
load_dotenv(ROOT / ".env")
load_dotenv(BACKEND / ".env")

from config import settings  # noqa: E402
from supabase_client import get_store  # noqa: E402

DEFAULT_CSV = BACKEND / "data" / "Metro_Interstate_Traffic_Volume.csv"
PROJECT_CSV = ROOT / "Metro_Interstate_Traffic_Volume.csv"


def resolve_csv() -> Path:
    """Use backend/data when present, otherwise the project-root copy."""
    for candidate in (DEFAULT_CSV, PROJECT_CSV):
        if candidate.exists():
            return candidate
    return DEFAULT_CSV
SEGMENT_ID = "44444444-4444-4444-8444-444444444444"
SEGMENT = {
    "id": SEGMENT_ID,
    "name": "I-94 Westbound (Metro Interstate)",
    "corridor_code": "I-94-W",
    "lane_count": 4,
    "capacity_vph": 7280,
}
EXPECTED_ROWS = 40_575
BATCH_SIZE = 1_000


def _median_nonzero(series: pd.Series, upper: float) -> float:
    sample = series[(series > 0) & (series <= upper)]
    return float(sample.median()) if len(sample) else 0.0


def load_and_clean(csv_path: Path) -> pd.DataFrame:
    """Load the raw export and return the cleaned hourly frame."""
    if not csv_path.exists():
        raise SystemExit(
            f"Dataset not found at {csv_path}. Copy Metro_Interstate_Traffic_Volume.csv into backend/data/."
        )

    frame = pd.read_csv(csv_path)
    required = {
        "holiday",
        "temp",
        "rain_1h",
        "snow_1h",
        "clouds_all",
        "weather_main",
        "weather_description",
        "date_time",
        "traffic_volume",
    }
    missing = required.difference(frame.columns)
    if missing:
        raise SystemExit(f"CSV is missing required columns: {sorted(missing)}")

    # The Kaggle export ships as YYYY-MM-DD, while some local copies use the
    # day-first DD-MM-YYYY form. Detect the first value instead of guessing.
    first_stamp = str(frame["date_time"].iloc[0]).strip()
    day_first = bool(re.match(r"^\d{1,2}-\d{1,2}-\d{4}", first_stamp))
    frame["date_time"] = pd.to_datetime(
        frame["date_time"], utc=True, dayfirst=day_first
    )
    print(f"Reading {csv_path} (date format: {'day-first' if day_first else 'ISO'})")
    frame = (
        frame.sort_values("date_time")
        .drop_duplicates(subset="date_time", keep="first")
        .reset_index(drop=True)
    )

    # Ten readings carry an impossible 0-100 K temperature. Interpolate them
    # against neighbouring hours rather than replacing them with the mean.
    bad_temp = frame["temp"] <= 100
    frame.loc[bad_temp, "temp"] = np.nan
    frame["temp"] = frame["temp"].interpolate(method="linear", limit_direction="both")

    rain_median = _median_nonzero(frame["rain_1h"], 100.0)
    rain_outliers = frame["rain_1h"] > 100
    frame.loc[rain_outliers, "rain_1h"] = rain_median
    frame["rain_1h"] = frame["rain_1h"].clip(lower=0.0)
    frame["snow_1h"] = frame["snow_1h"].clip(lower=0.0)
    frame["clouds_all"] = frame["clouds_all"].clip(0, 100)

    frame["is_holiday"] = frame["holiday"].notna().astype(int)
    frame["weather_main"] = frame["weather_main"].fillna("Unknown")
    frame["weather_description"] = frame["weather_description"].fillna("Unknown")

    # Composite exogenous input x[k]: every component is bounded and the
    # resulting multiplier stays close to unity so capacity remains meaningful.
    temp_low = float(frame["temp"].quantile(0.05))
    temp_high = float(frame["temp"].quantile(0.95))
    temp_span = max(temp_high - temp_low, 1e-6)
    temp_norm = ((frame["temp"] - temp_low) / temp_span).clip(0.0, 1.0)
    rain_scale = max(float(frame["rain_1h"].quantile(0.99)), 1.0)
    snow_scale = max(float(frame["snow_1h"].quantile(0.99)), 0.1)
    rain_norm = (frame["rain_1h"] / rain_scale).clip(0.0, 1.0)
    snow_norm = (frame["snow_1h"] / snow_scale).clip(0.0, 1.0)
    cloud_norm = (frame["clouds_all"] / 100.0).clip(0.0, 1.0)

    external = (
        1.0
        + 0.06 * (temp_norm - 0.5)
        + 0.03 * frame["is_holiday"]
        - 0.05 * rain_norm
        - 0.04 * snow_norm
        - 0.02 * cloud_norm
    ).clip(0.80, 1.20)
    frame["external_factor"] = external

    # BPR speed degradation from a 90 km/h free-flow interstate, then q = k v.
    capacity = float(SEGMENT["capacity_vph"])
    ratio = (frame["traffic_volume"] / capacity).clip(0.0, 1.25)
    speed = 90.0 / (1.0 + 0.72 * ratio.pow(4))
    density = frame["traffic_volume"] / speed
    frame["density_vpkm"] = density.clip(lower=0.0)

    frame["time_step_k"] = np.arange(len(frame), dtype=int)
    frame["timestamp"] = frame["date_time"].map(lambda value: value.isoformat())
    frame["vehicle_count"] = frame["traffic_volume"].astype(int)
    frame["flow_rate_vph"] = frame["traffic_volume"].astype(float)
    frame["is_cleaned"] = True

    print(
        "Cleaned dataset: "
        f"{len(frame):,} unique hourly rows "
        f"({frame['date_time'].min()} to {frame['date_time'].max()})"
    )
    print(
        f"  temperature repairs: {int(bad_temp.sum())}, "
        f"rain outliers: {int(rain_outliers.sum())} -> {rain_median:.3f}, "
        f"holidays: {int(frame['is_holiday'].sum())}"
    )
    print(
        f"  external_factor range: {frame['external_factor'].min():.4f} "
        f"to {frame['external_factor'].max():.4f}; "
        f"density range: {frame['density_vpkm'].min():.2f} to {frame['density_vpkm'].max():.2f} veh/km"
    )
    if len(frame) != EXPECTED_ROWS:
        print(
            f"  WARNING: expected {EXPECTED_ROWS:,} unique timestamps but found {len(frame):,}",
            file=sys.stderr,
        )
    return frame


def reading_records(frame: pd.DataFrame) -> list[dict[str, Any]]:
    columns = [
        "timestamp",
        "time_step_k",
        "vehicle_count",
        "density_vpkm",
        "flow_rate_vph",
        "external_factor",
        "is_cleaned",
    ]
    return [
        {
            "segment_id": SEGMENT_ID,
            "timestamp": row.timestamp,
            "time_step_k": int(row.time_step_k),
            "vehicle_count": int(row.vehicle_count),
            "density_vpkm": round(float(row.density_vpkm), 6),
            "flow_rate_vph": round(float(row.flow_rate_vph), 6),
            "external_factor": round(float(row.external_factor), 6),
            "is_cleaned": True,
        }
        for row in frame[columns].itertuples(index=False)
    ]


def _chunks(items: list[dict[str, Any]], size: int = BATCH_SIZE) -> Iterable[list[dict[str, Any]]]:
    for index in range(0, len(items), size):
        yield items[index : index + size]


def load_with_repository(store: Any, records: list[dict[str, Any]], reset: bool) -> int:
    if reset:
        print("Clearing existing I-94-W readings...")
        store.replace_readings(SEGMENT_ID, [])
    inserted = 0
    processed = 0
    total = len(records)
    for chunk in _chunks(records):
        inserted += int(store.add_readings(SEGMENT_ID, chunk))
        processed += len(chunk)
        print(
            f"  processed {processed:,}/{total:,} rows "
            f"({inserted:,} inserted this run)",
            end="\r",
            flush=True,
        )
    print()
    return inserted


def load_with_psycopg2(dsn: str, records: list[dict[str, Any]], reset: bool) -> int:
    """Direct COPY path for a project DATABASE_URL (bypasses PostgREST)."""
    try:
        import psycopg2  # type: ignore
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError(
            "psycopg2 is not installed; run pip install psycopg2-binary"
        ) from exc

    total = len(records)
    with psycopg2.connect(dsn) as connection:
        with connection.cursor() as cursor:
            if reset:
                print("Clearing existing I-94-W readings...")
                cursor.execute(
                    "DELETE FROM public.traffic_readings WHERE segment_id = %s",
                    (SEGMENT_ID,),
                )
            cursor.execute(
                """
                CREATE TEMP TABLE stage_i94_readings
                (LIKE public.traffic_readings INCLUDING DEFAULTS)
                ON COMMIT DROP
                """
            )
            columns = (
                "segment_id, timestamp, time_step_k, vehicle_count, "
                "density_vpkm, flow_rate_vph, external_factor, is_cleaned"
            )
            done = 0
            with cursor.copy(
                f"COPY stage_i94_readings ({columns}) FROM STDIN"
            ) as copy:
                for record in records:
                    copy.write_row(
                        (
                            record["segment_id"],
                            record["timestamp"],
                            record["time_step_k"],
                            record["vehicle_count"],
                            record["density_vpkm"],
                            record["flow_rate_vph"],
                            record["external_factor"],
                            record["is_cleaned"],
                        )
                    )
                    done += 1
                    if done % BATCH_SIZE == 0 or done == total:
                        print(f"  copied {done:,}/{total:,} rows", end="\r", flush=True)
            print()
            cursor.execute(
                f"""
                INSERT INTO public.traffic_readings ({columns})
                SELECT {columns} FROM stage_i94_readings
                ON CONFLICT (segment_id, time_step_k) DO UPDATE SET
                    timestamp = EXCLUDED.timestamp,
                    vehicle_count = EXCLUDED.vehicle_count,
                    density_vpkm = EXCLUDED.density_vpkm,
                    flow_rate_vph = EXCLUDED.flow_rate_vph,
                    external_factor = EXCLUDED.external_factor,
                    is_cleaned = EXCLUDED.is_cleaned
                """
            )
            inserted = cursor.rowcount
    return int(inserted)


def main() -> None:
    parser = argparse.ArgumentParser(description="Ingest Metro Interstate traffic volume")
    parser.add_argument("--csv", type=Path, default=resolve_csv())
    parser.add_argument("--reset", action="store_true", help="Delete existing I-94-W rows first")
    parser.add_argument(
        "--limit", type=int, default=0, help="Only load the first N cleaned rows (testing)"
    )
    args = parser.parse_args()

    frame = load_and_clean(args.csv)
    if args.limit and args.limit > 0:
        frame = frame.head(args.limit).copy()
        frame["time_step_k"] = np.arange(len(frame), dtype=int)
        print(f"Limiting ingestion to {len(frame):,} rows for this run")

    records = reading_records(frame)
    store = get_store(settings)
    print(f"Active store: {store.mode} ({store.detail})")
    store.upsert_segment(SEGMENT)
    print(
        f"Segment upserted: {SEGMENT['name']} "
        f"[{SEGMENT['corridor_code']}] id={SEGMENT_ID}"
    )

    database_url = os.getenv("DATABASE_URL")
    if database_url:
        print("Loading via direct psycopg2 COPY (DATABASE_URL detected)...")
        inserted = load_with_psycopg2(database_url, records, args.reset)
    else:
        print(f"Loading in {BATCH_SIZE:,}-row batches through the repository adapter...")
        inserted = load_with_repository(store, records, args.reset)

    stored = store.count_readings(SEGMENT_ID)
    print(f"Ingestion complete: {inserted:,} rows written this run.")
    print(f"Verified count in traffic_readings for I-94-W: {stored:,}")
    if stored != EXPECTED_ROWS and not args.limit:
        print(
            f"  WARNING: expected exactly {EXPECTED_ROWS:,}; "
            "re-run with --reset if the local store contains stale rows.",
            file=sys.stderr,
        )
    print(
        "\nNext: POST /api/train with {\"order_n\":24,\"order_m\":3,"
        "\"estimation_method\":\"OLS\"} or open the Z-Transform Workbench."
    )


if __name__ == "__main__":
    main()
