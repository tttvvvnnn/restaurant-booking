"""Add backward-compatible queue delivery observations."""

import sqlalchemy as sa
from alembic import op

revision = "0010_notification_health"
down_revision = "0009_notification_digest_html"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("notification_jobs", sa.Column("planned_at", sa.DateTime(timezone=True)))
    op.add_column("notification_jobs", sa.Column("retry_until", sa.DateTime(timezone=True)))
    op.add_column("notification_jobs", sa.Column("last_error", sa.String(24)))
    op.add_column("notification_jobs", sa.Column("includes_changes", sa.Boolean()))
    op.create_index("ix_notification_pending", "notification_jobs", ["venue_id", "due_at"],
                    postgresql_where=sa.text("finished IS FALSE"))
    op.create_table(
        "notification_worker",
        sa.Column("name", sa.String(24), primary_key=True),
        sa.Column("instance", sa.Uuid(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("cycle_at", sa.DateTime(timezone=True)),
        sa.Column("progress_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("delivered_at", sa.DateTime(timezone=True)),
        sa.Column("state", sa.String(24), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("notification_worker")
    op.drop_index("ix_notification_pending", table_name="notification_jobs")
    for column in ("includes_changes", "last_error", "retry_until", "planned_at"):
        op.drop_column("notification_jobs", column)
