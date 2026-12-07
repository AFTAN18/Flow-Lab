"""Storage adapters for the traffic dynamics application.

The app always speaks to a repository interface. Supabase is the production
adapter; a local SQLite adapter keeps the application completely functional
when no project credentials are present, without changing the API contract.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from simulator import generate_seed_dataset

JSON_COLUMNS = {
    "a_coeffs",
    "b_coeffs",
    "actual_values",
    "predicted_values",
    "fit_metrics",
    "validation_metrics",
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def _decode(row: dict[str, Any] | sqlite3.Row) -> dict[str, Any]:
    data = dict(row)
    for key in JSON_COLUMNS:
        if key in data and isinstance(data[key], str):
            try:
                data[key] = json.loads(data[key])
            except json.JSONDecodeError:
                data[key] = []
    return data


class LocalRepository:
    """SQLite-backed repository mirroring the Supabase schema."""

    mode = "local"

    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._initialized = False

    def connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=30, check_same_thread=False)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def initialize(self) -> None:
        with self._lock:
            if self._initialized:
                return
            with self.connect() as connection:
                connection.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS road_segments (
                        id TEXT PRIMARY KEY,
                        name TEXT NOT NULL,
                        corridor_code TEXT NOT NULL UNIQUE,
                        lane_count INTEGER NOT NULL,
                        capacity_vph INTEGER NOT NULL,
                        created_at TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS traffic_readings (
                        id TEXT PRIMARY KEY,
                        segment_id TEXT NOT NULL REFERENCES road_segments(id) ON DELETE CASCADE,
                        timestamp TEXT NOT NULL,
                        time_step_k INTEGER NOT NULL,
                        vehicle_count INTEGER NOT NULL,
                        density_vpkm REAL NOT NULL,
                        flow_rate_vph REAL NOT NULL,
                        external_factor REAL NOT NULL,
                        is_cleaned INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE UNIQUE INDEX IF NOT EXISTS traffic_readings_segment_k_idx
                        ON traffic_readings(segment_id, time_step_k);
                    CREATE INDEX IF NOT EXISTS traffic_readings_segment_time_idx
                        ON traffic_readings(segment_id, timestamp);
                    CREATE TABLE IF NOT EXISTS model_configs (
                        id TEXT PRIMARY KEY,
                        segment_id TEXT NOT NULL REFERENCES road_segments(id) ON DELETE CASCADE,
                        order_n INTEGER NOT NULL,
                        order_m INTEGER NOT NULL,
                        estimation_method TEXT NOT NULL,
                        a_coeffs TEXT NOT NULL,
                        b_coeffs TEXT NOT NULL,
                        transfer_function_latex TEXT NOT NULL,
                        is_stable INTEGER NOT NULL,
                        fit_metrics TEXT,
                        validation_metrics TEXT,
                        training_points INTEGER,
                        validation_points INTEGER,
                        mean_flow_vph REAL,
                        created_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS model_configs_segment_idx
                        ON model_configs(segment_id, created_at DESC);
                    CREATE TABLE IF NOT EXISTS prediction_runs (
                        id TEXT PRIMARY KEY,
                        model_id TEXT NOT NULL REFERENCES model_configs(id) ON DELETE CASCADE,
                        segment_id TEXT NOT NULL REFERENCES road_segments(id) ON DELETE CASCADE,
                        horizon_steps INTEGER NOT NULL,
                        actual_values TEXT NOT NULL,
                        predicted_values TEXT NOT NULL,
                        mae REAL,
                        rmse REAL,
                        mape REAL,
                        r_squared REAL,
                        created_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS prediction_runs_segment_idx
                        ON prediction_runs(segment_id, created_at DESC);
                    CREATE TABLE IF NOT EXISTS congestion_alerts (
                        id TEXT PRIMARY KEY,
                        segment_id TEXT NOT NULL REFERENCES road_segments(id) ON DELETE CASCADE,
                        predicted_step_k INTEGER NOT NULL,
                        severity TEXT NOT NULL,
                        predicted_flow REAL NOT NULL,
                        message TEXT NOT NULL,
                        acknowledged INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS congestion_alerts_segment_idx
                        ON congestion_alerts(segment_id, acknowledged, created_at DESC);
                    """
                )
                # Older local databases predate the persisted fit/holdout
                # metrics. Add the columns in place instead of dropping data.
                model_columns = {
                    row["name"]
                    for row in connection.execute("PRAGMA table_info(model_configs)").fetchall()
                }
                for name, ddl in (
                    ("fit_metrics", "TEXT"),
                    ("validation_metrics", "TEXT"),
                    ("training_points", "INTEGER"),
                    ("validation_points", "INTEGER"),
                    ("mean_flow_vph", "REAL"),
                ):
                    if name not in model_columns:
                        connection.execute(f"ALTER TABLE model_configs ADD COLUMN {name} {ddl}")
            self._initialized = True

    def ensure_seed(self) -> None:
        self.initialize()
        with self._lock, self.connect() as connection:
            count = connection.execute("SELECT COUNT(*) AS count FROM road_segments").fetchone()["count"]
            if count:
                return
            segments, readings = generate_seed_dataset()
            created = _now()
            connection.executemany(
                "INSERT INTO road_segments (id,name,corridor_code,lane_count,capacity_vph,created_at) VALUES (?,?,?,?,?,?)",
                [
                    (
                        item["id"],
                        item["name"],
                        item["corridor_code"],
                        item["lane_count"],
                        item["capacity_vph"],
                        created,
                    )
                    for item in segments
                ],
            )
            connection.executemany(
                """
                INSERT INTO traffic_readings
                (id,segment_id,timestamp,time_step_k,vehicle_count,density_vpkm,flow_rate_vph,external_factor,is_cleaned)
                VALUES (?,?,?,?,?,?,?,?,?)
                """,
                [
                    (
                        str(uuid.uuid4()),
                        item["segment_id"],
                        item["timestamp"],
                        item["time_step_k"],
                        item["vehicle_count"],
                        item["density_vpkm"],
                        item["flow_rate_vph"],
                        item["external_factor"],
                        int(item.get("is_cleaned", False)),
                    )
                    for item in readings
                ],
            )

    def upsert_segment(self, segment: dict[str, Any]) -> dict[str, Any]:
        self.initialize()
        with self._lock, self.connect() as connection:
            connection.execute(
                """
                INSERT INTO road_segments (id,name,corridor_code,lane_count,capacity_vph,created_at)
                VALUES (?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    corridor_code = excluded.corridor_code,
                    lane_count = excluded.lane_count,
                    capacity_vph = excluded.capacity_vph
                """,
                (
                    segment["id"],
                    segment["name"],
                    segment["corridor_code"],
                    int(segment["lane_count"]),
                    int(segment["capacity_vph"]),
                    segment.get("created_at") or _now(),
                ),
            )
        return self.get_segment(segment["id"]) or dict(segment)

    # ------------------------------------------------------------------ reads
    def list_segments(self) -> list[dict[str, Any]]:
        self.initialize()
        with self.connect() as connection:
            rows = connection.execute("SELECT * FROM road_segments ORDER BY name").fetchall()
        return [dict(row) for row in rows]

    def get_segment(self, segment_id: str) -> dict[str, Any] | None:
        self.initialize()
        with self.connect() as connection:
            row = connection.execute("SELECT * FROM road_segments WHERE id = ?", (segment_id,)).fetchone()
        return dict(row) if row else None

    def get_readings(
        self,
        segment_id: str,
        limit: int | None = None,
        ascending: bool = True,
        start: str | None = None,
        end: str | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        self.initialize()
        order = "ASC" if ascending else "DESC"
        clauses = ["segment_id = ?"]
        params: list[Any] = [segment_id]
        if start:
            clauses.append("timestamp >= ?")
            params.append(start)
        if end:
            clauses.append("timestamp <= ?")
            params.append(end)
        sql = (
            "SELECT * FROM traffic_readings WHERE "
            + " AND ".join(clauses)
            + f" ORDER BY timestamp {order}, time_step_k {order}"
        )
        if limit:
            sql += " LIMIT ? OFFSET ?"
            params.extend([limit, max(0, int(offset))])
        with self.connect() as connection:
            rows = connection.execute(sql, params).fetchall()
        data = [dict(row) for row in rows]
        if not ascending:
            data.reverse()
        return data

    def count_readings(
        self, segment_id: str, start: str | None = None, end: str | None = None
    ) -> int:
        self.initialize()
        clauses = ["segment_id = ?"]
        params: list[Any] = [segment_id]
        if start:
            clauses.append("timestamp >= ?")
            params.append(start)
        if end:
            clauses.append("timestamp <= ?")
            params.append(end)
        with self.connect() as connection:
            row = connection.execute(
                "SELECT COUNT(*) AS count FROM traffic_readings WHERE "
                + " AND ".join(clauses),
                params,
            ).fetchone()
        return int(row["count"])

    def list_models(self, segment_id: str) -> list[dict[str, Any]]:
        self.initialize()
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT * FROM model_configs WHERE segment_id = ? ORDER BY created_at DESC",
                (segment_id,),
            ).fetchall()
        return [_decode(row) for row in rows]

    def get_model(self, model_id: str) -> dict[str, Any] | None:
        self.initialize()
        with self.connect() as connection:
            row = connection.execute("SELECT * FROM model_configs WHERE id = ?", (model_id,)).fetchone()
        return _decode(row) if row else None

    def list_prediction_runs(self, segment_id: str, limit: int = 20) -> list[dict[str, Any]]:
        self.initialize()
        with self.connect() as connection:
            rows = connection.execute(
                "SELECT * FROM prediction_runs WHERE segment_id = ? ORDER BY created_at DESC LIMIT ?",
                (segment_id, limit),
            ).fetchall()
        return [_decode(row) for row in rows]

    def list_alerts(
        self, segment_id: str | None = None, active_only: bool = True, limit: int = 100
    ) -> list[dict[str, Any]]:
        self.initialize()
        clauses = []
        params: list[Any] = []
        if segment_id:
            clauses.append("segment_id = ?")
            params.append(segment_id)
        if active_only:
            clauses.append("acknowledged = 0")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)
        with self.connect() as connection:
            rows = connection.execute(
                f"SELECT * FROM congestion_alerts {where} ORDER BY created_at DESC LIMIT ?",
                params,
            ).fetchall()
        data = []
        for row in rows:
            item = dict(row)
            item["acknowledged"] = bool(item["acknowledged"])
            data.append(item)
        return data

    # ----------------------------------------------------------------- writes
    def add_readings(self, segment_id: str, readings: list[dict[str, Any]]) -> int:
        self.initialize()
        if not readings:
            return 0
        with self._lock, self.connect() as connection:
            existing = {
                row["time_step_k"]
                for row in connection.execute(
                    "SELECT time_step_k FROM traffic_readings WHERE segment_id = ?", (segment_id,)
                ).fetchall()
            }
            clean_rows = []
            for item in readings:
                if int(item["time_step_k"]) in existing:
                    continue
                clean_rows.append(
                    (
                        str(uuid.uuid4()),
                        segment_id,
                        item["timestamp"],
                        int(item["time_step_k"]),
                        int(item["vehicle_count"]),
                        float(item["density_vpkm"]),
                        float(item["flow_rate_vph"]),
                        float(item["external_factor"]),
                        int(item.get("is_cleaned", False)),
                    )
                )
            connection.executemany(
                """
                INSERT INTO traffic_readings
                (id,segment_id,timestamp,time_step_k,vehicle_count,density_vpkm,flow_rate_vph,external_factor,is_cleaned)
                VALUES (?,?,?,?,?,?,?,?,?)
                """,
                clean_rows,
            )
        return len(clean_rows)

    def replace_readings(self, segment_id: str, readings: list[dict[str, Any]]) -> int:
        self.initialize()
        with self._lock, self.connect() as connection:
            connection.execute("DELETE FROM traffic_readings WHERE segment_id = ?", (segment_id,))
        return self.add_readings(segment_id, readings)

    def create_model(self, segment_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.initialize()
        record = {
            "id": str(uuid.uuid4()),
            "segment_id": segment_id,
            "order_n": int(payload["order_n"]),
            "order_m": int(payload["order_m"]),
            "estimation_method": payload["estimation_method"],
            "a_coeffs": _json(payload["a_coeffs"]),
            "b_coeffs": _json(payload["b_coeffs"]),
            "transfer_function_latex": payload["transfer_function_latex"],
            "is_stable": int(bool(payload["is_stable"])),
            "fit_metrics": _json(payload["fit_metrics"])
            if payload.get("fit_metrics") is not None
            else None,
            "validation_metrics": _json(payload["validation_metrics"])
            if payload.get("validation_metrics") is not None
            else None,
            "training_points": payload.get("training_points"),
            "validation_points": payload.get("validation_points"),
            "mean_flow_vph": payload.get("mean_flow_vph"),
            "created_at": _now(),
        }
        with self._lock, self.connect() as connection:
            connection.execute(
                """
                INSERT INTO model_configs
                (id,segment_id,order_n,order_m,estimation_method,a_coeffs,b_coeffs,transfer_function_latex,is_stable,fit_metrics,validation_metrics,training_points,validation_points,mean_flow_vph,created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                tuple(record.values()),
            )
        return self.get_model(record["id"]) or {}

    def delete_model(self, model_id: str) -> bool:
        self.initialize()
        with self._lock, self.connect() as connection:
            cursor = connection.execute("DELETE FROM model_configs WHERE id = ?", (model_id,))
        return cursor.rowcount > 0

    def create_prediction_run(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.initialize()
        record = {
            "id": str(uuid.uuid4()),
            "model_id": payload["model_id"],
            "segment_id": payload["segment_id"],
            "horizon_steps": int(payload["horizon_steps"]),
            "actual_values": _json(payload.get("actual_values", [])),
            "predicted_values": _json(payload.get("predicted_values", [])),
            "mae": payload.get("mae"),
            "rmse": payload.get("rmse"),
            "mape": payload.get("mape"),
            "r_squared": payload.get("r_squared"),
            "created_at": _now(),
        }
        with self._lock, self.connect() as connection:
            connection.execute(
                """
                INSERT INTO prediction_runs
                (id,model_id,segment_id,horizon_steps,actual_values,predicted_values,mae,rmse,mape,r_squared,created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)
                """,
                tuple(record.values()),
            )
        return _decode(record)

    def create_alerts(self, alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        self.initialize()
        if not alerts:
            return []
        created: list[dict[str, Any]] = []
        with self._lock, self.connect() as connection:
            for alert in alerts:
                duplicate = connection.execute(
                    """
                    SELECT id FROM congestion_alerts
                    WHERE segment_id = ? AND predicted_step_k = ? AND severity = ? AND acknowledged = 0
                    """,
                    (alert["segment_id"], int(alert["predicted_step_k"]), alert["severity"]),
                ).fetchone()
                if duplicate:
                    continue
                record = {
                    "id": str(uuid.uuid4()),
                    "segment_id": alert["segment_id"],
                    "predicted_step_k": int(alert["predicted_step_k"]),
                    "severity": alert["severity"],
                    "predicted_flow": float(alert["predicted_flow"]),
                    "message": alert["message"],
                    "acknowledged": 0,
                    "created_at": _now(),
                }
                connection.execute(
                    """
                    INSERT INTO congestion_alerts
                    (id,segment_id,predicted_step_k,severity,predicted_flow,message,acknowledged,created_at)
                    VALUES (?,?,?,?,?,?,?,?)
                    """,
                    tuple(record.values()),
                )
                created.append({**record, "acknowledged": False})
        return created

    def acknowledge_alert(self, alert_id: str, acknowledged: bool = True) -> dict[str, Any] | None:
        self.initialize()
        with self._lock, self.connect() as connection:
            cursor = connection.execute(
                "UPDATE congestion_alerts SET acknowledged = ? WHERE id = ?",
                (int(acknowledged), alert_id),
            )
            if cursor.rowcount == 0:
                return None
            row = connection.execute("SELECT * FROM congestion_alerts WHERE id = ?", (alert_id,)).fetchone()
        data = dict(row)
        data["acknowledged"] = bool(data["acknowledged"])
        return data

    def acknowledge_all(self, segment_id: str | None = None) -> int:
        self.initialize()
        with self._lock, self.connect() as connection:
            if segment_id:
                cursor = connection.execute(
                    "UPDATE congestion_alerts SET acknowledged = 1 WHERE segment_id = ? AND acknowledged = 0",
                    (segment_id,),
                )
            else:
                cursor = connection.execute(
                    "UPDATE congestion_alerts SET acknowledged = 1 WHERE acknowledged = 0"
                )
        return cursor.rowcount


class RepositoryRouter:
    """Combines a preferred Supabase adapter with graceful local fallback."""

    def __init__(self, preferred: Any, mode: str, detail: str):
        self._preferred = preferred
        self.mode = mode
        self.detail = detail

    def __getattr__(self, name: str) -> Any:
        return getattr(self._preferred, name)
