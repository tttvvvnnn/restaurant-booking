"""Add an optimistic concurrency version to venue settings."""

import sqlalchemy as sa
from alembic import op

revision = "0008_settings_version"
down_revision = "0007_booking_closures"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "venues",
        sa.Column("settings_version", sa.Integer(), server_default=sa.text("1"), nullable=False),
    )


def downgrade() -> None:
    op.drop_column("venues", "settings_version")
