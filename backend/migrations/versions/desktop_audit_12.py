"""Desktop read receipts and settings audit."""

import sqlalchemy as sa
from alembic import op

revision = "desktop_audit_12"
down_revision = "0017_cms_publication"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "desktop_event_reads",
        sa.Column("staff_id", sa.BigInteger(), primary_key=True),
        sa.Column("venue_id", sa.String(24), primary_key=True),
        sa.Column("key", sa.String(140), primary_key=True),
        sa.Column("read_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "desktop_settings_audit",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("venue_id", sa.String(24), nullable=False),
        sa.Column("actor", sa.BigInteger(), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("fields", sa.String(200), nullable=False),
    )


def downgrade():
    op.drop_table("desktop_settings_audit")
    op.drop_table("desktop_event_reads")
