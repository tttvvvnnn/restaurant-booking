"""Store formatted digest parts while keeping the legacy plain-text cursor."""

import sqlalchemy as sa
from alembic import op

revision = "0009_notification_digest_html"
down_revision = "0008_settings_version"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("notification_jobs", sa.Column("digest_html_chunks", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("notification_jobs", "digest_html_chunks")
