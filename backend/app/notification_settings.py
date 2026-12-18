from typing import Any

from pydantic import BaseModel, model_validator

LEGACY_TRANSITIONS = ("confirmed", "no_show", "new_again")


class BookingNotifications(BaseModel):
    digest: bool = True
    reminder: bool = True
    created: bool = True
    changed: bool = True
    confirmed: bool = False
    arrived: bool = False
    no_show: bool = False
    cancelled: bool = True
    deleted: bool = True
    new_again: bool = False
    closure_created: bool = True
    closure_changed: bool = True
    closure_reopened: bool = True
    website_request: bool = True
    website_reminder: bool = True

    @model_validator(mode="before")
    @classmethod
    def legacy_transition_flags(cls, raw: Any) -> Any:
        if isinstance(raw, dict) and "status_changed" in raw:
            return {**dict.fromkeys(LEGACY_TRANSITIONS, raw["status_changed"]), **raw}
        return raw


DEFAULT_FLAGS = BookingNotifications().model_dump()


def enabled(flags: dict[str, bool], kind: str) -> bool:
    if kind in flags:
        return flags[kind]
    if kind in LEGACY_TRANSITIONS and "status_changed" in flags:
        return flags["status_changed"]
    return bool(DEFAULT_FLAGS.get(kind, False))
