"""Add staff session epochs and isolated OIDC authentication state."""

import sqlalchemy as sa
from alembic import op

revision = "0015_staff_auth"
down_revision = "0014_website_lifecycle"
branch_labels = None
depends_on = None


def timestamp(name: str, *, nullable: bool = False) -> sa.Column:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable)


def upgrade() -> None:
    op.add_column("staff", sa.Column("session_epoch", sa.BigInteger(), nullable=False,
                                    server_default="0"))
    op.add_column("staff", timestamp("auth_not_before", nullable=True))
    op.create_check_constraint("staff_epoch_nonnegative", "staff", "session_epoch >= 0")
    op.create_table(
        "staff_oidc_identity",
        sa.Column("issuer", sa.String(160), primary_key=True),
        sa.Column("client_id", sa.String(128), primary_key=True),
        sa.Column("subject", sa.String(255), primary_key=True),
        sa.Column("staff_id", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=False),
        timestamp("linked_at"),
        sa.UniqueConstraint("issuer", "client_id", "staff_id"),
    )
    op.create_table(
        "staff_desktop_session",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("staff_id", sa.BigInteger(), sa.ForeignKey("staff.telegram_id"), nullable=False),
        sa.Column("token_digest", sa.String(64), unique=True, nullable=False),
        sa.Column("epoch", sa.BigInteger(), nullable=False),
        timestamp("created_at"),
        timestamp("last_interaction_at"),
        timestamp("expires_at"),
        timestamp("revoked_at", nullable=True),
    )
    op.create_index("ix_desktop_session_staff", "staff_desktop_session",
                    ["staff_id", "revoked_at", "expires_at"])
    op.create_index("ix_staff_desktop_session_expires_at", "staff_desktop_session", ["expires_at"])
    op.create_table(
        "staff_oidc_attempt",
        sa.Column("state_digest", sa.String(64), primary_key=True),
        sa.Column("binding_digest", sa.String(64), nullable=False),
        sa.Column("verifier", sa.String(128)),
        sa.Column("nonce", sa.String(128)),
        sa.Column("mode", sa.String(12), nullable=False),
        sa.Column("client_id", sa.String(128), nullable=False),
        timestamp("initiated_at"),
        timestamp("expires_at"),
        timestamp("consumed_at", nullable=True),
        sa.Column("smoke_key", sa.String(64), unique=True),
        sa.Column("smoke_id", sa.String(64)),
        sa.Column("smoke_subject", sa.String(64)),
        sa.Column("smoke_stable", sa.Boolean()),
    )
    op.create_index("ix_staff_oidc_attempt_binding_digest", "staff_oidc_attempt", ["binding_digest"])
    op.create_index("ix_staff_oidc_attempt_expires_at", "staff_oidc_attempt", ["expires_at"])
    op.create_table(
        "staff_mini_app_proof",
        sa.Column("digest", sa.String(64), primary_key=True),
        timestamp("expires_at"),
    )
    op.create_index("ix_staff_mini_app_proof_expires_at", "staff_mini_app_proof", ["expires_at"])


def downgrade() -> None:
    # Dropping the epoch after a logout would revive still-valid legacy cookies.
    op.execute("""
        DO $$ BEGIN
          IF EXISTS (SELECT 1 FROM staff WHERE session_epoch > 0) THEN
            RAISE EXCEPTION 'Cannot remove staff revocation state while sessions may be valid';
          END IF;
        END $$;
    """)
    op.drop_table("staff_mini_app_proof")
    op.drop_table("staff_oidc_attempt")
    op.drop_table("staff_desktop_session")
    op.drop_table("staff_oidc_identity")
    op.drop_constraint("staff_epoch_nonnegative", "staff", type_="check")
    op.drop_column("staff", "auth_not_before")
    op.drop_column("staff", "session_epoch")
