"""Rename the two venues without changing their identifiers."""

import sqlalchemy as sa
from alembic import op

revision = "0004_venue_names"
down_revision = "0003_staff_profiles"
branch_labels = None
depends_on = None


def rename(restaurant: str, bar: str) -> None:
    venues = sa.table("venues", sa.column("id", sa.String()), sa.column("name", sa.String()))
    for venue_id, name in (("restaurant", restaurant), ("beer-bar", bar)):
        op.execute(venues.update().where(venues.c.id == op.inline_literal(venue_id))
                   .values(name=op.inline_literal(name)))


def upgrade() -> None:
    rename("Пицца Паста Гриль", "ПивБар")


def downgrade() -> None:
    rename("Ресторан", "Пивной бар")
