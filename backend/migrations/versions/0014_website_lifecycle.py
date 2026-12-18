"""Persist website request versions, original payloads and staff actions."""

import sqlalchemy as sa
from alembic import op

revision = "0014_website_lifecycle"
down_revision = "0013_website_request_alerts"
branch_labels = None
depends_on = None

TABLE = "website_booking_requests"


def upgrade() -> None:
    op.add_column(TABLE, sa.Column("status", sa.String(16), server_default="new", nullable=False))
    op.add_column(TABLE, sa.Column("version", sa.Integer(), server_default="1", nullable=False))
    op.add_column(TABLE, sa.Column("updated_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(TABLE, sa.Column("cycle_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(TABLE, sa.Column("cycle", sa.Integer(), server_default="1", nullable=False))
    op.add_column(TABLE, sa.Column("original", sa.JSON(), nullable=True))
    op.execute("""
        UPDATE website_booking_requests AS request
        SET status = CASE WHEN reservation_id IS NOT NULL THEN 'confirmed'
                          WHEN starts_at <= now() THEN 'expired' ELSE 'new' END,
            updated_at = CASE WHEN reservation_id IS NOT NULL THEN
                                coalesce((SELECT created_at FROM reservations WHERE id=request.reservation_id),
                                         request.created_at)
                              WHEN starts_at <= now() THEN starts_at ELSE created_at END,
            cycle_at = created_at,
            original = json_build_object('starts_at', starts_at, 'name', name, 'phone', phone,
                                         'count', count, 'comment', comment)
    """)
    for name in ("updated_at", "cycle_at", "original"):
        op.alter_column(TABLE, name, nullable=False)
    op.create_index("ix_website_requests_venue_status_time", TABLE, ["venue_id", "status", "starts_at", "id"])
    op.create_index("ix_website_requests_venue_updated", TABLE, ["venue_id", "updated_at", "id"])
    op.create_table(
        "website_request_audit",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("request_id", sa.Uuid(), sa.ForeignKey(f"{TABLE}.id", ondelete="CASCADE"), nullable=False),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=True),
        sa.Column("action", sa.String(16), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("before", sa.JSON(), nullable=False),
        sa.Column("after", sa.JSON(), nullable=False),
        sa.Column("reason", sa.String(32), nullable=True),
        sa.Column("comment", sa.Text(), nullable=False),
    )
    op.create_index("ix_website_request_audit_request", "website_request_audit", ["request_id", "id"])


def downgrade() -> None:
    op.execute("DELETE FROM notification_jobs WHERE event_kind = 'website_reminder'")
    op.drop_table("website_request_audit")
    op.drop_index("ix_website_requests_venue_updated", table_name=TABLE)
    op.drop_index("ix_website_requests_venue_status_time", table_name=TABLE)
    for name in ("original", "cycle", "cycle_at", "updated_at", "version", "status"):
        op.drop_column(TABLE, name)
