import os
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

from app import db

pytestmark = pytest.mark.skipif(
    os.getenv("RUN_POSTGRES_TESTS") != "1", reason="requires PostgreSQL for legacy schema upgrade",
)


def test_lifecycle_migration_preserves_legacy_requests(monkeypatch) -> None:
    name = "booking_web_migration_" + uuid4().hex[:12]
    cluster = db.engine
    with cluster.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql(f"CREATE DATABASE {name}")
    legacy = create_engine(cluster.url.set(database=name))
    monkeypatch.setattr(db, "engine", legacy)
    try:
        config = Config("alembic.ini")
        command.upgrade(config, "0013_website_request_alerts")
        received = datetime.now(UTC) - timedelta(days=2)
        past, future = received + timedelta(days=1), received + timedelta(days=4)
        ids = [uuid4(), uuid4(), uuid4()]
        booking = uuid4()
        with legacy.begin() as conn:
            conn.execute(text("INSERT INTO staff (telegram_id, role, active) VALUES (788, 'admin', true)"))
            conn.execute(text("""
                INSERT INTO reservations (id, venue_id, starts_at, name, phone, count, comment,
                    status, created_by, created_at, version, schedule_version, deleted)
                VALUES (:id, 'beer-bar', :visit, 'Тест', '+70000000042', 4, '', 'confirmed', 788, :received, 1, 1, false)
            """), {"id": booking, "visit": past, "received": received})
            for identity, visit, linked in zip(ids, [past, future, past], [booking, None, None], strict=True):
                conn.execute(text("""
                    INSERT INTO website_booking_requests (id, venue_id, starts_at, name, phone, count,
                        comment, created_at, reservation_id)
                    VALUES (:id, 'beer-bar', :visit, 'Тест', '+70000000042', 4, '', :received, :linked)
                """), {"id": identity, "visit": visit, "received": received, "linked": linked})
        command.upgrade(config, "head")
        with legacy.connect() as conn:
            result = {row.id: row for row in conn.execute(text("""
                SELECT id, status, version, original, reservation_id, updated_at, cycle_at
                FROM website_booking_requests
            """))}
        assert [result[i].status for i in ids] == ["confirmed", "new", "expired"]
        assert result[ids[0]].reservation_id == booking
        assert result[ids[2]].updated_at == past
        assert all(row.version == 1 and row.original["name"] == "Тест" and row.cycle_at == received
                   for row in result.values())
    finally:
        legacy.dispose()
        with cluster.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            conn.exec_driver_sql(f"DROP DATABASE {name} WITH (FORCE)")
