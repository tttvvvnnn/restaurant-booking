"""Store per-site content drafts and expiring preview candidates."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0016_cms_content"
down_revision = "0015_staff_auth"
branch_labels = None
depends_on = None


def scope(*, root: bool = False) -> list[sa.Column]:
    fk = [sa.ForeignKey("venues.id")] if root else []
    return [
        sa.Column("site_id", sa.String(24), *fk, primary_key=True),
        sa.Column("key", sa.String(24), primary_key=True),
    ]


def section_fk() -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["site_id", "key"], ["cms_section.site_id", "cms_section.key"], ondelete="CASCADE"
    )


def upgrade() -> None:
    op.create_table(
        "cms_section",
        *scope(root=True),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("data", postgresql.JSONB(), nullable=False),
        sa.Column("updated_by", sa.BigInteger(), sa.ForeignKey("staff.telegram_id")),
        sa.Column("updated_at", sa.DateTime(timezone=True)),
    )
    op.create_table(
        "cms_section_revision",
        *scope(),
        sa.Column("revision", sa.BigInteger(), primary_key=True),
        sa.Column("data", postgresql.JSONB(), nullable=False),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id")),
        sa.Column("saved_at", sa.DateTime(timezone=True)),
        section_fk(),
    )
    op.create_table(
        "cms_save",
        *scope(),
        sa.Column("actor", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), primary_key=True),
        sa.Column("request_id", sa.Uuid(), primary_key=True),
        sa.Column("payload_digest", sa.String(64), nullable=False),
        sa.Column("result", postgresql.JSONB(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        section_fk(),
    )
    op.create_table(
        "cms_preview",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("site_id", sa.String(24), sa.ForeignKey("venues.id"), nullable=False),
        sa.Column("staff_id", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=False),
        sa.Column("session_id", sa.Uuid(), sa.ForeignKey("staff_desktop_session.id",
                                                        ondelete="CASCADE"), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("snapshot", postgresql.JSONB(), nullable=False),
    )
    op.create_index("ix_cms_preview_actor", "cms_preview", ["site_id", "staff_id", "expires_at"])


def downgrade() -> None:
    for name in ("cms_preview", "cms_save", "cms_section_revision", "cms_section"):
        op.drop_table(name)
