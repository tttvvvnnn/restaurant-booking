import json
from copy import deepcopy
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi import HTTPException

from app.cms import WriteSection, catalog_defaults, checked

SEED = Path(__file__).resolve().parents[2] / "websites" / "seed"
EDIT = "00000000-0000-4000-8000-000000000001"


@pytest.mark.parametrize("site", ["bar", "italia"])
def test_catalog_import_keeps_original_entries_prices_and_photos(site):
    published = json.loads((SEED / f"{site}.json").read_text(encoding="utf-8"))
    untouched = deepcopy(published)
    drafts = catalog_defaults(published)
    assert published == untouched
    for target, source in [("menuCatalog", "menu"), ("drinksCatalog", "drinks")]:
        assert checked(target, drafts[target], all_fields=True) == drafts[target]
        imported = drafts[target]["categories"]
        assert [x["id"] for x in imported] == [x["id"] for x in published[source]]
        for draft_group, group in zip(imported, published[source], strict=True):
            assert draft_group["name"] == group["name"]
            for draft, original in zip(draft_group["items"], group["items"], strict=True):
                assert draft["id"] == original["id"]
                assert draft.get("photo") == original.get("photo")
                assert draft["title"] == original["title"]
                assert draft["description"] == original["description"]
                sizes, prices = original["size"], original["price"]
                sizes = sizes if isinstance(sizes, list) else [sizes]
                prices = prices if isinstance(prices, list) else [prices]
                assert [" ".join(filter(None, (v["size"], v["unit"])))
                        for v in draft["variants"]] == sizes
                assert [v["amountMinor"] for v in draft["variants"]] == [
                    None if price == "—" else Decimal(str(price)) * 100 for price in prices
                ]
    assert catalog_defaults(published) == drafts


def test_catalog_rejects_foreign_media_duplicates_and_non_integer_prices():
    bar = json.loads((SEED / "bar.json").read_text(encoding="utf-8"))
    section = catalog_defaults(bar)["menuCatalog"]
    categories = section["categories"]
    row = categories[0]["items"][0]
    row["photo"] = "foreign-media-key"
    with pytest.raises(HTTPException, match="422"):
        checked("menuCatalog", section, all_fields=True)
    del row["photo"]
    categories[0]["items"].append(row)
    with pytest.raises(HTTPException, match="422"):
        checked("menuCatalog", section, all_fields=True)
    categories[0]["items"].pop()
    row["variants"][0]["amountMinor"] = "1250"
    with pytest.raises(ValueError):
        WriteSection(baseRevision=0, editSessionId=EDIT, changes={"categories": categories})
    row["variants"][0]["amountMinor"] = 1250
    assert WriteSection(baseRevision=0, editSessionId=EDIT,
                        changes={"categories": categories}).model_dump()["changes"]["categories"]
    with pytest.raises(HTTPException, match="422"):
        checked("menuCatalog", {"photos": ["other"]})
