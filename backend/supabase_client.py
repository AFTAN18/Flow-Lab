"""Supabase repository and connection bootstrap."""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from config import Settings, settings
from store import LocalRepository, RepositoryRouter

logger = logging.getLogger(__name__)


def _chunks(items: list[dict[str, Any]], size: int = 1000) -> list[list[dict[str, Any]]]:
    return [items[index : index + size] for index in range(0, len(items), size)]


class SupabaseRepository:
    mode = "supabase"

    def __init__(self, client: Any):
        self.client = client

    def list_segments(self) -> list[dict[str, Any]]:
        result = self.client.table("road_segments").select("*").order("name").execute()
        return result.data or []

    def get_segment(self, segment_id: str) -> dict[str, Any] | None:
        result = self.client.table("road_segments").select("*").eq("id", segment_id).limit(1).execute()
        return result.data[0] if result.data else None

    def upsert_segment(self, segment: dict[str, Any]) -> dict[str, Any]:
        record = {
            "id": segment["id"],
            "name": segment["name"],
            "corridor_code": segment["corridor_code"],
            "lane_count": int(segment["lane_count"]),
            "capacity_vph": int(segment["capacity_vph"]),
        }
        result = (
            self.client.table("road_segments")
            .upsert(record, on_conflict="id")
            .execute()
        )
        return result.data[0] if result.data else record

    def get_readings(
        self,
        segment_id: str,
        limit: int | None = None,
        ascending: bool = True,
        start: str | None = None,
        end: str | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        query = self.client.table("traffic_readings").select("*").eq("segment_id", segment_id)
        if start:
            query = query.gte("timestamp", start)
        if end:
            query = query.lte("timestamp", end)
        query = query.order("timestamp", desc=not ascending).order("id")
        if limit:
            begin = max(0, int(offset))
            query = query.range(begin, begin + int(limit) - 1)
            data = query.execute().data or []
        else:
            # PostgREST caps a single response (1,000 rows by default). Page
            # through the full series so /api/train sees all 40,575 hours.
            page_size = 1000
            begin = max(0, int(offset))
            data = []
            while True:
                page = query.range(begin, begin + page_size - 1).execute().data or []
                data.extend(page)
                if len(page) < page_size:
                    break
                begin += page_size
        if not ascending:
            data.reverse()
        return data

    def count_readings(
        self, segment_id: str, start: str | None = None, end: str | None = None
    ) -> int:
        query = (
            self.client.table("traffic_readings")
            .select("id", count="exact")
            .eq("segment_id", segment_id)
        )
        if start:
            query = query.gte("timestamp", start)
        if end:
            query = query.lte("timestamp", end)
        result = query.limit(1).execute()
        return int(result.count or 0)

    def list_models(self, segment_id: str) -> list[dict[str, Any]]:
        result = (
            self.client.table("model_configs")
            .select("*")
            .eq("segment_id", segment_id)
            .order("created_at", desc=True)
            .execute()
        )
        return result.data or []

    def get_model(self, model_id: str) -> dict[str, Any] | None:
        result = self.client.table("model_configs").select("*").eq("id", model_id).limit(1).execute()
        return result.data[0] if result.data else None

    def list_prediction_runs(self, segment_id: str, limit: int = 20) -> list[dict[str, Any]]:
        result = (
            self.client.table("prediction_runs")
            .select("*")
            .eq("segment_id", segment_id)
            .order("created_at", desc=True)
            .limit(limit)
            .execute()
        )
        return result.data or []

    def list_alerts(
        self, segment_id: str | None = None, active_only: bool = True, limit: int = 100
    ) -> list[dict[str, Any]]:
        query = self.client.table("congestion_alerts").select("*")
        if segment_id:
            query = query.eq("segment_id", segment_id)
        if active_only:
            query = query.eq("acknowledged", False)
        result = query.order("created_at", desc=True).limit(limit).execute()
        return result.data or []

    def add_readings(self, segment_id: str, readings: list[dict[str, Any]]) -> int:
        if not readings:
            return 0
        payload = [
            {
                "segment_id": segment_id,
                "timestamp": item["timestamp"],
                "time_step_k": int(item["time_step_k"]),
                "vehicle_count": int(item["vehicle_count"]),
                "density_vpkm": float(item["density_vpkm"]),
                "flow_rate_vph": float(item["flow_rate_vph"]),
                "external_factor": float(item["external_factor"]),
                "is_cleaned": bool(item.get("is_cleaned", False)),
            }
            for item in readings
        ]
        inserted = 0
        for chunk in _chunks(payload):
            result = (
                self.client.table("traffic_readings")
                .upsert(chunk, on_conflict="segment_id,time_step_k", ignore_duplicates=True)
                .execute()
            )
            inserted += len(result.data or [])
        return inserted

    def replace_readings(self, segment_id: str, readings: list[dict[str, Any]]) -> int:
        self.client.table("traffic_readings").delete().eq("segment_id", segment_id).execute()
        return self.add_readings(segment_id, readings)

    def create_model(self, segment_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        record = {
            "id": str(uuid4()),
            "segment_id": segment_id,
            "order_n": int(payload["order_n"]),
            "order_m": int(payload["order_m"]),
            "estimation_method": payload["estimation_method"],
            "a_coeffs": payload["a_coeffs"],
            "b_coeffs": payload["b_coeffs"],
            "transfer_function_latex": payload["transfer_function_latex"],
            "is_stable": bool(payload["is_stable"]),
            "fit_metrics": payload.get("fit_metrics"),
            "validation_metrics": payload.get("validation_metrics"),
            "training_points": payload.get("training_points"),
            "validation_points": payload.get("validation_points"),
            "mean_flow_vph": payload.get("mean_flow_vph"),
        }
        result = self.client.table("model_configs").insert(record).execute()
        return result.data[0] if result.data else record

    def delete_model(self, model_id: str) -> bool:
        result = self.client.table("model_configs").delete().eq("id", model_id).execute()
        return bool(result.data)

    def create_prediction_run(self, payload: dict[str, Any]) -> dict[str, Any]:
        record = {
            "id": str(uuid4()),
            "model_id": payload["model_id"],
            "segment_id": payload["segment_id"],
            "horizon_steps": int(payload["horizon_steps"]),
            "actual_values": payload.get("actual_values", []),
            "predicted_values": payload.get("predicted_values", []),
            "mae": payload.get("mae"),
            "rmse": payload.get("rmse"),
            "mape": payload.get("mape"),
            "r_squared": payload.get("r_squared"),
        }
        result = self.client.table("prediction_runs").insert(record).execute()
        return result.data[0] if result.data else record

    def create_alerts(self, alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
        created: list[dict[str, Any]] = []
        for alert in alerts:
            duplicate = (
                self.client.table("congestion_alerts")
                .select("id")
                .eq("segment_id", alert["segment_id"])
                .eq("predicted_step_k", int(alert["predicted_step_k"]))
                .eq("severity", alert["severity"])
                .eq("acknowledged", False)
                .limit(1)
                .execute()
            )
            if duplicate.data:
                continue
            record = {
                "id": str(uuid4()),
                "segment_id": alert["segment_id"],
                "predicted_step_k": int(alert["predicted_step_k"]),
                "severity": alert["severity"],
                "predicted_flow": float(alert["predicted_flow"]),
                "message": alert["message"],
                "acknowledged": False,
            }
            result = self.client.table("congestion_alerts").insert(record).execute()
            created.extend(result.data or [record])
        return created

    def acknowledge_alert(self, alert_id: str, acknowledged: bool = True) -> dict[str, Any] | None:
        result = (
            self.client.table("congestion_alerts")
            .update({"acknowledged": acknowledged})
            .eq("id", alert_id)
            .execute()
        )
        return result.data[0] if result.data else None

    def acknowledge_all(self, segment_id: str | None = None) -> int:
        query = self.client.table("congestion_alerts").update({"acknowledged": True}).eq(
            "acknowledged", False
        )
        if segment_id:
            query = query.eq("segment_id", segment_id)
        result = query.execute()
        return len(result.data or [])


def _ping_supabase(client: Any) -> None:
    client.table("road_segments").select("id").limit(1).execute()


def get_store(config: Settings = settings) -> RepositoryRouter:
    """Create the active repository, falling back to SQLite on connection failure."""
    if config.supabase_configured:
        try:
            from supabase import create_client

            client = create_client(config.supabase_url, config.supabase_key)
            _ping_supabase(client)
            logger.info("Connected to Supabase repository")
            return RepositoryRouter(
                SupabaseRepository(client),
                "supabase",
                "Connected to Supabase PostgreSQL",
            )
        except Exception as exc:  # noqa: BLE001
            if not config.allow_local_fallback:
                raise RuntimeError(f"Supabase connection failed: {exc}") from exc
            logger.warning("Supabase unavailable, using local SQLite fallback: %s", exc)
            local = LocalRepository(config.local_db_path)
            local.ensure_seed()
            return RepositoryRouter(
                local,
                "local-fallback",
                f"Supabase unavailable; local studio store active ({type(exc).__name__})",
            )

    local = LocalRepository(config.local_db_path)
    local.ensure_seed()
    return RepositoryRouter(
        local,
        "local",
        "Local SQLite studio store (Supabase credentials not configured)",
    )


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()
