"""Menu catalog drafts stored in the existing CMS section and revision tables."""

import re
from decimal import Decimal
from hashlib import sha256
from typing import Annotated, Any, NotRequired

from pydantic import ConfigDict, Field, StringConstraints, TypeAdapter, with_config
from typing_extensions import TypedDict

CATALOGS = {"menuCatalog": "menu", "drinksCatalog": "drinks"}
MAX_PRICE = 99_999_999_999
Token = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$")]
Title = Annotated[str, StringConstraints(min_length=1, max_length=160)]
Description = Annotated[str, StringConstraints(max_length=2000)]


@with_config(ConfigDict(extra="forbid", strict=True))
class MenuVariant(TypedDict):
    id: Token
    amountMinor: Annotated[int, Field(ge=0, le=MAX_PRICE)] | None
    size: Annotated[str, StringConstraints(max_length=120)]
    unit: Annotated[str, StringConstraints(max_length=32)]
    available: bool


@with_config(ConfigDict(extra="forbid", strict=True))
class MenuItem(TypedDict):
    id: Token
    title: Title
    description: Description
    composition: Description
    photo: NotRequired[Token]
    visible: bool
    available: bool
    variants: Annotated[list[MenuVariant], Field(min_length=1, max_length=24)]


@with_config(ConfigDict(extra="forbid", strict=True))
class MenuCategory(TypedDict):
    id: Token
    name: Title
    description: Description
    visible: bool
    items: Annotated[list[MenuItem], Field(max_length=300)]


MenuCategories = Annotated[list[MenuCategory], Field(max_length=50)]
categories_adapter = TypeAdapter(MenuCategories)


def text(value: str, *, required: bool = False) -> None:
    if (required and not value.strip()
            or any(ord(char) < 32 and char not in "\r\n\t" for char in value)):
        raise ValueError("Invalid catalog text")


def unique(ids: list[str]) -> None:
    if len(set(ids)) != len(ids):
        raise ValueError("Duplicate catalog ID")


def validate_catalog(categories: list[MenuCategory], photos: list[str]) -> None:
    unique([category["id"] for category in categories])
    count = 0
    items: list[str] = []
    permitted = set(photos)
    for category in categories:
        text(category["name"], required=True)
        text(category["description"])
        count += len(category["items"])
        for item in category["items"]:
            items.append(item["id"])
            text(item["title"], required=True)
            text(item["description"])
            text(item["composition"])
            if "photo" in item and item["photo"] not in permitted:
                raise ValueError("Unknown catalog photo")
            unique([variant["id"] for variant in item["variants"]])
            for variant in item["variants"]:
                text(variant["size"])
                text(variant["unit"])
    unique(items)
    if count > 300:
        raise ValueError("Too many catalog items")


def loses_items_with_category(previous: list[MenuCategory], current: list[MenuCategory]) -> bool:
    retained_groups = {group["id"] for group in current}
    retained_items = {item["id"] for group in current for item in group["items"]}
    return any(item["id"] not in retained_items
               for group in previous if group["id"] not in retained_groups
               for item in group["items"])


def image_keys(snapshot: dict[str, Any]) -> list[str]:
    photos = [snapshot.get("hero"), snapshot.get("aboutPhoto"), snapshot.get("featurePhoto")]
    photos.extend(entry.get("photo") for entry in snapshot.get("gallery", []))
    for group in snapshot.get("news", {}).values():
        photos.extend(entry.get("photo") for entry in group)
    editable = snapshot.get("catalogDrafts", {})
    for key in CATALOGS.values():
        for category in editable.get(key, snapshot.get(key, [])):
            photos.extend(entry.get("photo") for entry in category["items"])
    return sorted({key for key in photos if isinstance(key, str)})


def price_minor(value: str | float) -> int | None:
    if value == "—":
        return None
    amount = Decimal(str(value)) * 100
    if not amount.is_finite() or amount != amount.to_integral_value() or not 0 <= amount <= MAX_PRICE:
        raise ValueError("Unsupported snapshot price")
    return int(amount)


def make_variant(item_id: str, index: int, size: str, price: str | float) -> MenuVariant:
    parts = re.fullmatch(r"([0-9]+(?:[.,][0-9]+)?) (г|кг|мл|л|см|шт)", size)
    # Preserve customary descriptions such as "за 100 г" and compound serving sizes.
    measure, unit = parts.groups() if parts else (size, "")
    key = sha256(f"{item_id}:{index}".encode()).hexdigest()[:20]
    return {"id": "variant-" + key, "amountMinor": price_minor(price), "size": measure,
            "unit": unit, "available": True}


def from_snapshot(raw: object, photos: list[str]) -> list[MenuCategory]:
    categories = []
    if not isinstance(raw, list):
        raise TypeError("Missing snapshot catalog")
    for group in raw:
        items = []
        for original in group["items"]:
            price, size = original.get("price", "—"), original.get("size", "")
            pairs = zip(size, price, strict=True) if isinstance(size, list) else [(size, price)]
            item = {
                "id": original["id"], "title": original["title"], "description": original["description"],
                "composition": original.get("composition", ""), "visible": original.get("visible", True),
                "available": original.get("available", True),
                "variants": original["variants"] if "variants" in original else [
                    make_variant(original["id"], j, measure, money)
                    for j, (measure, money) in enumerate(pairs)
                ],
            }
            if original.get("photo"):
                item["photo"] = original["photo"]
            items.append(item)
        categories.append({
            "id": group["id"], "name": group["name"], "description": group.get("description", ""),
            "visible": group.get("visible", True), "items": items,
        })
    result = categories_adapter.validate_python(categories)
    validate_catalog(result, photos)
    return result
