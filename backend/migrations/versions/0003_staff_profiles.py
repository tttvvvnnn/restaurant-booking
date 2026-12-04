"""Store Telegram staff profiles and access requests."""

import sqlalchemy as sa
from alembic import op

revision = "0003_staff_profiles"
down_revision = "0002_booking"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("staff", sa.Column("display_name", sa.String(160)))
    op.add_column("staff", sa.Column("username", sa.String(64)))
    op.add_column(
        "staff", sa.Column("requested", sa.Boolean(), nullable=False, server_default=sa.false())
    )


def downgrade() -> None:
    for column in ("requested", "username", "display_name"):
        op.drop_column("staff", column)
