"""Editorial data for the existing news and gallery sections."""
import re
from datetime import datetime
from typing import Annotated, Self

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, field_validator, model_validator

CONTENT_KEYS = ("promos", "events", "gallery")
Token = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$")]
Caption = Annotated[str, Field(max_length=400)]
Description = Annotated[str, Field(max_length=6000)]


class ContentItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: Token
    visible: bool = True


class GalleryItem(ContentItem):
    photo: Token
    alt: Caption = ""
    caption: Caption = ""


class NewsItem(ContentItem):
    title: Annotated[str, Field(min_length=1, max_length=160)]
    date: Caption = ""
    summary: Description = ""
    detail: Description = ""
    conditions: Description = ""
    price: Caption = ""
    photo: Token | None = None
    archived: bool = False
    startsAt: str | None = None
    endsAt: str | None = None

    @field_validator("startsAt", "endsAt")
    @classmethod
    def validate_timestamp(cls, value: str | None) -> str | None:
        if value is not None:
            if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z", value):
                raise ValueError("An ISO 8601 UTC timestamp is required")
            datetime.fromisoformat(value)
        return value

    @model_validator(mode="after")
    def validate_period(self) -> Self:
        if (self.startsAt and self.endsAt
                and datetime.fromisoformat(self.startsAt) >= datetime.fromisoformat(self.endsAt)):
            raise ValueError("End must follow start")
        return self


NewsItems = Annotated[list[NewsItem], Field(max_length=150)]
GalleryItems = Annotated[list[GalleryItem], Field(max_length=150)]
adapters: dict[str, TypeAdapter[list[NewsItem]] | TypeAdapter[list[GalleryItem]]] = {
    "promos": TypeAdapter(NewsItems),
    "events": TypeAdapter(NewsItems),
    "gallery": TypeAdapter(GalleryItems),
}


def parse_entries(key: str, value: str) -> list[NewsItem] | list[GalleryItem]:
    if len(value.encode("utf-8")) > 500_000:
        raise ValueError("Section exceeds the editorial size limit")
    entries = adapters[key].validate_json(value)
    if len({entry.id for entry in entries}) != len(entries):
        raise ValueError("Duplicate entry IDs")
    return entries
