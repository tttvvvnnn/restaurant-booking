"""Create separate storage for pending website booking requests."""

import sqlalchemy as sa
from alembic import op

revision = "0011_website_booking_requests"
down_revision = "0010_notification_health"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "website_booking_requests",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("venue_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("starts_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("phone", sa.String(12), nullable=False),
        sa.Column("count", sa.Integer(), nullable=False),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index(
        "ix_website_requests_venue_created_at",
        "website_booking_requests",
        ["venue_id", "created_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_website_requests_venue_created_at", table_name="website_booking_requests")
    op.drop_table("website_booking_requests")
