"""Bounded XLSX round trip for CMS catalog drafts."""
import re
from copy import deepcopy
from io import BytesIO
from typing import Any
from zipfile import ZipFile

from defusedxml.ElementTree import fromstring  # type: ignore[import-untyped]
from openpyxl import Workbook, load_workbook  # type: ignore[import-untyped]
from pydantic import TypeAdapter, ValidationError

from app.cms_catalog import (
    MenuCategory,
    MenuItem,
    MenuVariant,
    categories_adapter,
    validate_catalog,
)

MAX_BODY = 2 * 1024 * 1024
MAX_EXPANDED = 16 * 1024 * 1024
MAX_ROWS = 7250
HEADERS = (
    "ID категории", "Категория", "Описание категории", "Категория видима",
    "ID позиции", "Название", "Описание", "Состав", "Позиция видима", "Позиция в наличии",
    "ID варианта", "Цена в копейках", "Размер", "Единица", "Вариант в наличии",
)
FIELDS = (
    ("id", "name", "description", "visible"),
    ("id", "title", "description", "composition", "visible", "available"),
    ("id", "amountMinor", "size", "unit", "available"),
)
ADAPTERS = (TypeAdapter(MenuCategory), TypeAdapter(MenuItem), TypeAdapter(MenuVariant))


def workbook_bytes(groups: list[MenuCategory]) -> bytes:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.title = "Каталог"
    sheet.append(HEADERS)

    def append(values):
        sheet.append(values)
        for cell in sheet[sheet.max_row]:
            if isinstance(cell.value, str):
                cell.data_type = "s"

    for group in groups:
        category = tuple(dict(group)[key] for key in FIELDS[0])
        if not group["items"]:
            append(category)
        for item in group["items"]:
            position = tuple(dict(item)[key] for key in FIELDS[1])
            for variant in item["variants"]:
                append(category + position + tuple(dict(variant)[key] for key in FIELDS[2]))
    output = BytesIO()
    workbook.save(output)
    return output.getvalue()


def safe_archive(data: bytes) -> None:
    if not data or len(data) > MAX_BODY:
        raise ValueError("Размер файла превышает 2 МБ или файл пуст.")
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        names = {entry.filename for entry in entries}
        if (len(entries) > 80 or len(names) != len(entries)
                or sum(entry.file_size for entry in entries) > MAX_EXPANDED):
            raise ValueError("Слишком большой или неоднозначный архив Excel.")
        for entry in entries:
            name = entry.filename
            if (not name.endswith((".xml", ".rels")) or name.startswith("/")
                    or "\\" in name or ".." in name.split("/") or entry.flag_bits & 1
                    or any(part in name.casefold() for part in ("externallinks", "embeddings", "vbaproject"))):
                raise ValueError("Книга содержит неподдерживаемые вложения.")
            root = fromstring(archive.read(entry))
            if name.endswith(".rels") and any(node.get("TargetMode") == "External" for node in root):
                raise ValueError("Внешние ссылки в книге запрещены.")
            if name.startswith("xl/worksheets/") and name.endswith(".xml"):
                for node in root.iter():
                    tag = node.tag.rsplit("}", 1)[-1]
                    if tag == "row" and not 1 <= int(node.get("r") or "0") <= MAX_ROWS + 1:
                        raise ValueError("Превышено допустимое число строк.")
                    if tag == "c" and not re.fullmatch(r"[A-O][1-9][0-9]{0,3}", node.get("r") or ""):
                        raise ValueError("Превышены границы таблицы.")


def read_rows(data: bytes) -> tuple[list[MenuCategory], list[dict[str, object]]]:
    safe_archive(data)
    book = load_workbook(BytesIO(data), read_only=True, data_only=False, keep_links=False)
    groups: dict[str, Any] = {}
    positions: dict[str, tuple[str, Any]] = {}
    errors: list[dict[str, object]] = []
    try:
        if book.sheetnames != ["Каталог"]:
            raise ValueError("Ожидается один лист «Каталог».")
        sheet = book["Каталог"]
        if (sheet.max_row or 0) > MAX_ROWS + 1 or (sheet.max_column or 0) != len(HEADERS):
            raise ValueError("Проверьте число строк и столбцов шаблона.")
        sheet.reset_dimensions()
        rows = sheet.iter_rows(max_row=MAX_ROWS + 1, max_col=len(HEADERS))
        if tuple(cell.value for cell in next(rows, ())) != HEADERS:
            raise ValueError("Заголовки столбцов не соответствуют шаблону.")
        for number, cells in enumerate(rows, start=2):
            values = [cell.value for cell in cells]
            if not any(value is not None for value in values):
                continue
            field = "Строка"
            try:
                for index, cell in enumerate(cells):
                    if cell.data_type in {"f", "e"}:
                        field = HEADERS[index]
                        raise ValueError("Формулы и ошибки Excel запрещены.")
                category, item, variant = (
                    dict(zip(keys, values[start:start + len(keys)], strict=True))
                    for keys, start in zip(FIELDS, (0, 4, 10), strict=True)
                )
                for kind, record, offset in ((0, category, 0), (1, item, 4), (2, variant, 10)):
                    if kind and all(value is None for value in values[4:]):
                        break
                    fields = FIELDS[kind]
                    for key in ("description", "composition", "size", "unit"):
                        if key in record and record[key] is None:
                            record[key] = ""
                    if kind == 0:
                        record["items"] = []
                    if kind == 1:
                        record["variants"] = [{"id": "placeholder", "size": "", "unit": "", "available": True,
                                               "amountMinor": None}]
                    try:
                        ADAPTERS[kind].validate_python(record)
                    except ValidationError as invalid:
                        invalid_key = invalid.errors()[0]["loc"][0]
                        field = HEADERS[offset + fields.index(invalid_key)] if invalid_key in fields else "Строка"
                        raise ValueError("Проверьте тип, длину и значение поля.") from None
                group = groups.setdefault(category["id"], category)
                if any(group[key] != category[key] for key in FIELDS[0]):
                    field = HEADERS[0]
                    raise ValueError("Поля категории с этим ID различаются.")
                if all(value is None for value in values[4:]):
                    continue
                item["variants"] = []
                if item["id"] not in positions:
                    positions[item["id"]] = (category["id"], item)
                    group["items"].append(item)
                existing_group, existing = positions[item["id"]]
                if existing_group != category["id"] or any(existing[key] != item[key] for key in FIELDS[1]):
                    field = HEADERS[4]
                    raise ValueError("Категория или поля позиции с этим ID различаются.")
                if any(old["id"] == variant["id"] for old in existing["variants"]):
                    field = HEADERS[10]
                    raise ValueError("Повтор ID варианта в одной позиции.")
                existing["variants"].append(variant)
            except ValueError as failure:
                errors.append({"row": number, "field": field, "message": str(failure)})
                if len(errors) >= 100:
                    break
        return list(groups.values()), errors
    finally:
        book.close()


def merge_groups(
    previous: list[MenuCategory], imported: list[MenuCategory], replace: bool,
) -> tuple[list[MenuCategory], dict[str, object]]:
    groups = {} if replace else {group["id"]: group for group in deepcopy(previous)}
    old_items = {item["id"]: (group["id"], item) for group in previous for item in group["items"]}
    incoming = {item["id"] for group in imported for item in group["items"]}
    for group in groups.values():
        group["items"] = [item for item in group["items"] if item["id"] not in incoming]
    counts: dict[str, Any] = {"new": 0, "changed": 0, "unchanged": 0, "removed": []}
    removed = set(old_items) - incoming if replace else set()
    counts["removed"] = [{"id": item_id, "title": old_items[item_id][1]["title"]} for item_id in sorted(removed)]
    for group in imported:
        target = groups.setdefault(group["id"], {**group, "items": []})
        target["name"] = group["name"]
        target["description"] = group["description"]
        target["visible"] = group["visible"]
        for item in group["items"]:
            old = old_items.get(item["id"])
            if old:
                located, prior = old
                if "photo" in prior:
                    item["photo"] = prior["photo"]
                if not replace:
                    variants = {entry["id"]: entry for entry in prior["variants"]}
                    variants.update({entry["id"]: entry for entry in item["variants"]})
                    item["variants"] = list(variants.values())
                key = "unchanged" if located == group["id"] and item == prior else "changed"
            else:
                key = "new"
            counts[key] += 1
            target["items"].append(item)
    result = categories_adapter.validate_python(list(groups.values()))
    validate_catalog(result, [item["photo"] for group in previous for item in group["items"] if "photo" in item])
    return result, counts
