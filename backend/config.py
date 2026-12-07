"""Runtime configuration for the traffic dynamics API."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")


def _as_bool(value: str | None, default: bool = False) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    app_name: str = "Traffic Dynamics API"
    version: str = "1.0.0"
    supabase_url: str | None = os.getenv("SUPABASE_URL") or None
    supabase_key: str | None = (
        os.getenv("SUPABASE_SECRET_KEY")
        or os.getenv("SUPABASE_SERVICE_KEY")
        or os.getenv("SUPABASE_KEY")
        or None
    )
    database_url: str | None = os.getenv("DATABASE_URL") or None
    allow_local_fallback: bool = _as_bool(os.getenv("ALLOW_LOCAL_FALLBACK"), True)
    local_db_path: Path = Path(
        os.getenv("LOCAL_DB_PATH", str(BASE_DIR / "data" / "traffic_dynamics.db"))
    )
    cors_origins: tuple[str, ...] = tuple(
        item.strip()
        for item in os.getenv(
            "CORS_ORIGINS",
            "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,https://aftanfaiz.in,https://www.aftanfaiz.in",
        ).split(",")
        if item.strip()
    )
    cors_origin_regex: str | None = os.getenv(
        "CORS_ORIGIN_REGEX", r"https://.*\.vercel\.app"
    ) or None
    seed_demo_data: bool = _as_bool(os.getenv("SEED_DEMO_DATA"), True)
    demo_days: int = int(os.getenv("DEMO_DAYS", "3"))

    @property
    def supabase_configured(self) -> bool:
        return bool(self.supabase_url and self.supabase_key)


settings = Settings()
