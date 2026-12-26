"""Durable CMS publication intents, history and audit."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0017_cms_publication"
down_revision = "0016_cms_content"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "cms_publication",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("site_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id")),
        sa.Column("author", sa.String(160)),
        sa.Column("version", sa.String(17), nullable=False),
        sa.Column("base_version", sa.String(17), nullable=False),
        sa.Column("state", sa.String(16), nullable=False),
        sa.Column("snapshot", postgresql.JSONB()),
        sa.Column("revisions", postgresql.JSONB(), nullable=False),
        sa.Column("changes", postgresql.JSONB(), nullable=False),
        sa.Column("sections", postgresql.JSONB(), nullable=False),
        sa.Column("request_id", sa.Uuid()),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("published_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint("site_id", "version"),
        sa.UniqueConstraint("site_id", "request_id"),
    )
    op.create_index("ix_cms_publication_site_state", "cms_publication", ["site_id", "state"])
    op.create_table(
        "cms_publication_audit",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("site_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("publication_id", sa.Uuid(), sa.ForeignKey("cms_publication.id")),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id")),
        sa.Column("author", sa.String(160)),
        sa.Column("action", sa.String(24), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("data", postgresql.JSONB(), nullable=False),
    )
    op.create_index("ix_cms_publication_audit_site_time", "cms_publication_audit", ["site_id", "created_at"])


def downgrade() -> None:
    op.drop_table("cms_publication_audit")
    op.drop_table("cms_publication")
