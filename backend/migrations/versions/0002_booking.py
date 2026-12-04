"""Venues, reservations, audit and durable Telegram jobs."""

import json

import sqlalchemy as sa
from alembic import op

revision = "0002_booking"
down_revision = "0001_staff"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "venues",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("timezone", sa.String(64), nullable=False),
        sa.Column("hours", sa.JSON(), nullable=False),
        sa.Column("step", sa.Integer(), nullable=False),
        sa.Column("chat_id", sa.BigInteger()),
        sa.Column("digest_at", sa.Time(), nullable=False),
        sa.Column("reminder_minutes", sa.Integer(), nullable=False),
    )
    venues = sa.table(
        "venues", sa.column("id"), sa.column("name"), sa.column("timezone"),
        sa.column("hours"), sa.column("step"), sa.column("digest_at"),
        sa.column("reminder_minutes"),
    )
    op.bulk_insert(venues, [
        {
            "id": venue_id, "name": name, "timezone": "Europe/Moscow",
            "hours": op.inline_literal(json.dumps([{"opens": "12:00", "closes": "00:00"}] * 7)),
            "step": 15, "digest_at": "10:00", "reminder_minutes": 30,
        }
        for venue_id, name in [("restaurant", "Ресторан"), ("beer-bar", "Пивной бар")]
    ], multiinsert=False)
    op.create_table(
        "reservations",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("venue_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("starts_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("phone", sa.String(12), nullable=False),
        sa.Column("count", sa.Integer(), nullable=False),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("created_by", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("schedule_version", sa.Integer(), nullable=False),
        sa.Column("deleted", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_booking_start", "reservations", ["venue_id", "starts_at"])
    op.create_index("ix_booking_phone", "reservations", ["venue_id", "phone"])
    op.create_table(
        "audit_events",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("reservation_id", sa.Uuid(), sa.ForeignKey("reservations.id"),
                  nullable=False, index=True),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("action", sa.String(12), nullable=False),
        sa.Column("before", sa.JSON(), nullable=False),
        sa.Column("after", sa.JSON(), nullable=False),
    )
    op.create_table(
        "notification_jobs",
        sa.Column("key", sa.String(100), primary_key=True),
        sa.Column("venue_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("reservation_id", sa.Uuid(), sa.ForeignKey("reservations.id")),
        sa.Column("schedule_version", sa.Integer()),
        sa.Column("digest_date", sa.Date()),
        sa.Column("due_at", sa.DateTime(timezone=True), index=True, nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("finished", sa.Boolean(), nullable=False),
    )


def downgrade() -> None:
    for table in ("notification_jobs", "audit_events", "reservations", "venues"):
        op.drop_table(table)
