from copy import deepcopy
from io import BytesIO

from openpyxl import load_workbook

from app.cms_catalog import categories_adapter
from app.cms_excel import merge_groups, read_rows, workbook_bytes


def catalog():
    return categories_adapter.validate_python([{
        "id": "group", "name": "Основное", "description": "", "visible": True,
        "items": [{
            "id": "dish", "title": "Пицца", "description": "", "composition": "Тесто",
            "photo": "hero", "visible": True, "available": True,
            "variants": [{"id": "small", "size": "250", "unit": "г", "amountMinor": 25000, "available": True}],
        }],
    }])


def test_excel_roundtrip_preserves_identity_and_photos():
    original = catalog()
    imported, errors = read_rows(workbook_bytes(original))
    assert not errors
    for replace in (False, True):
        result, counts = merge_groups(original, deepcopy(imported), replace)
        assert result == original
        assert counts == {"new": 0, "changed": 0, "unchanged": 1, "removed": []}


def test_excel_replacement_lists_removed_and_reports_formula_cell():
    original = catalog()
    imported, errors = read_rows(workbook_bytes([]))
    assert not errors
    result, counts = merge_groups(original, imported, True)
    assert result == []
    assert counts["removed"] == [{"id": "dish", "title": "Пицца"}]
    book = load_workbook(BytesIO(workbook_bytes(original)))
    book["Каталог"]["L2"] = "=1+2"
    output = BytesIO()
    book.save(output)
    _, errors = read_rows(output.getvalue())
    assert errors == [{"row": 2, "field": "Цена в копейках", "message": "Формулы и ошибки Excel запрещены."}]
