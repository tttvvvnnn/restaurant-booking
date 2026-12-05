"""Add venue-specific booking closures and their audit history."""

import sqlalchemy as sa
from alembic import op

revision = "0007_booking_closures"
down_revision = "0006_booking_notifications"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "booking_closures",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("venue_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("starts_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ends_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("title", sa.String(160), nullable=False),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column("all_day", sa.Boolean(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.CheckConstraint("ends_at > starts_at", name="booking_closure_valid_range"),
    )
    op.create_index("ix_closure_venue_start", "booking_closures", ["venue_id", "starts_at"])
    op.create_table(
        "closure_audit",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("closure_id", sa.Uuid(), sa.ForeignKey("booking_closures.id"), nullable=False),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("action", sa.String(12), nullable=False),
        sa.Column("before", sa.JSON(), nullable=False),
        sa.Column("after", sa.JSON(), nullable=False),
    )
    op.create_index("ix_closure_audit_closure", "closure_audit", ["closure_id"])


def downgrade() -> None:
    op.drop_table("closure_audit")
    op.drop_table("booking_closures")
