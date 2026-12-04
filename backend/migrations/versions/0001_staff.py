"""Create global staff roles."""

import sqlalchemy as sa
from alembic import op

revision = "0001_staff"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "staff",
        sa.Column("telegram_id", sa.BigInteger(), primary_key=True, autoincrement=False),
        sa.Column("role", sa.String(10), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.CheckConstraint("role IN ('admin', 'waiter')", name="staff_role_valid"),
    )


def downgrade() -> None:
    op.drop_table("staff")
