"""Reference the source request from queued website alerts."""

import sqlalchemy as sa
from alembic import op

revision = "0013_website_request_alerts"
down_revision = "0012_website_request_link"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("notification_jobs", sa.Column("website_request_id", sa.Uuid()))
    op.create_foreign_key(
        "fk_notification_jobs_website_request_id", "notification_jobs",
        "website_booking_requests", ["website_request_id"], ["id"],
    )


def downgrade() -> None:
    op.drop_constraint(
        "fk_notification_jobs_website_request_id", "notification_jobs", type_="foreignkey",
    )
    op.drop_column("notification_jobs", "website_request_id")
