"""Independent storage for the chooser draft."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "cms_chooser_11"
down_revision = "desktop_audit_12"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "cms_chooser_draft",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("snapshot", postgresql.JSONB(), nullable=False),
        sa.CheckConstraint("id = 1", name="cms_chooser_singleton"),
    )


    op.create_table(
        "cms_chooser_audit",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("actor", sa.BigInteger(), nullable=False),
        sa.Column("action", sa.String(24), nullable=False),
        sa.Column("version", sa.String(17), nullable=False),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade():
    op.drop_table("cms_chooser_audit")
    op.drop_table("cms_chooser_draft")
