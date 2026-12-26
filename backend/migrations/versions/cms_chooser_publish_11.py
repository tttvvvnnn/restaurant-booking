"""Durable chooser publication intents."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "cms_chooser_publish_11"
down_revision = "cms_chooser_11"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "cms_chooser_publication",
        sa.Column("revision", sa.BigInteger(), primary_key=True, autoincrement=False),
        sa.Column("actor", sa.BigInteger(), nullable=False),
        sa.Column("base_version", sa.String(17), nullable=True),
        sa.Column("candidate", postgresql.JSONB(), nullable=False),
        sa.Column("baseline", postgresql.JSONB(), nullable=True),
        sa.Column("state", sa.String(16), nullable=False),
        sa.CheckConstraint("state IN ('prepared', 'committed')", name="cms_chooser_publication_state"),
    )


def downgrade():
    op.drop_table("cms_chooser_publication")
