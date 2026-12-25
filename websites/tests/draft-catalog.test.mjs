import assert from "node:assert/strict";
import { test } from "node:test";

import { withDraftCatalogs } from "../shared/guest/draft-catalog.mjs";

const variant = { id: "variant-1", size: "20", unit: "см", available: true, amountMinor: 12345 };
const item = {
  id: "position-1", title: "Тестовая позиция", description: "", composition: "Состав",
  photo: "test-key", visible: true, available: false, variants: [variant],
};
const group = { id: "group-1", name: "Категория", description: "", visible: true, items: [item] };

test("draft projection keeps original snapshot immutable and preserves availability and decimals", () => {
  const snapshot = { menu: [{ id: "published" }], drinks: [{ id: "published-drinks" }] };
  const draft = { menuCatalog: { categories: [
    { ...group, id: "hidden-group", visible: false },
    { ...group, items: [item, { ...item, id: "hidden-item", visible: false }] },
    { ...group, id: "group-2", items: [{
      ...item, available: true, variants: [
        variant, { ...variant, id: "variant-2", size: "30", available: false, amountMinor: null },
      ],
    }] },
  ] } };
  const result = withDraftCatalogs(snapshot, draft);
  assert.deepEqual(result.menu.map((entry) => entry.id), ["group-1", "group-2"]);
  assert.equal(result.menu[0].items.length, 1);
  assert.equal(result.menu[0].items[0].photo, "test-key");
  assert.match(result.menu[0].items[0].description, /Временно недоступно/);
  assert.match(result.menu[1].items[0].size[1], /30 см · Нет в наличии/);
  assert.deepEqual(result.menu[1].items[0].price, ["123.45", "—"]);
  assert.equal(result.drinks, snapshot.drinks);
  assert.deepEqual(snapshot.menu, [{ id: "published" }]);
});
