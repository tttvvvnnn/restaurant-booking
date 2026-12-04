"""Add opt-in booking notifications per venue."""

import sqlalchemy as sa
from alembic import op

revision = "0006_booking_notifications"
down_revision = "0005_delivery_and_guests"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("venues", sa.Column(
        "booking_notifications", sa.JSON(), server_default=sa.text("'{}'"), nullable=False,
    ))
    op.add_column("notification_jobs", sa.Column("event_kind", sa.String(16)))
    op.add_column("notification_jobs", sa.Column("event_text", sa.Text()))


def downgrade() -> None:
    op.execute("DELETE FROM notification_jobs WHERE event_kind IS NOT NULL")
    op.drop_column("notification_jobs", "event_text")
    op.drop_column("notification_jobs", "event_kind")
    op.drop_column("venues", "booking_notifications")
