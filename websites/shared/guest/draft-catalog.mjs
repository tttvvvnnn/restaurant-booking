import { z } from "astro/zod";

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/);
export const catalogVariant = z.object({
  id: token,
  amountMinor: z.number().int().min(0).max(99999999999).nullable(),
  size: z.string().max(120),
  unit: z.string().max(32),
  available: z.boolean(),
});
const entry = z.object({
  id: token,
  title: z.string().min(1).max(160),
  description: z.string().max(2000),
  composition: z.string().max(2000),
  visible: z.boolean(),
  available: z.boolean(),
  photo: token.optional(),
  variants: z.array(catalogVariant).min(1).max(24),
});
export const catalog = z.array(z.object({
  id: token,
  name: z.string().min(1).max(160),
  description: z.string().max(2000),
  visible: z.boolean(),
  items: z.array(entry).max(300),
})).max(50);

function price(amountMinor) {
  if (amountMinor === null) return "—";
  const fraction = amountMinor % 100;
  const rubles = String((amountMinor - fraction) / 100);
  return fraction ? rubles + "." + String(fraction).padStart(2, "0") : rubles;
}

export function displayCatalog(values) {
  return values.filter(({ visible }) => visible !== false).map((category) => ({
    ...category,
    items: category.items.filter(({ visible }) => visible !== false).map((item) => {
      if (!item.variants) return item;
      const unavailable = !item.available || !item.variants.some(({ available }) => available);
      return {
        ...item,
        description: [
          item.description,
          item.composition,
          unavailable ? "Временно недоступно" : "",
        ].filter(Boolean).join(" · "),
        size: item.variants.map(({ size, unit, available }) => [
          [size, unit].filter(Boolean).join(" "),
          !unavailable && !available ? "Нет в наличии" : "",
        ].filter(Boolean).join(" · ")),
        price: item.variants.map(({ amountMinor }) => price(amountMinor)),
      };
    }),
  }));
}

function visibleCatalog(values) {
  return displayCatalog(catalog.parse(values)).map((category) => ({
    ...category, items: category.items.map(({ variants, ...item }) => item),
  }));
}

export function withDraftCatalogs(snapshot, draft) {
  return {
    ...snapshot,
    menu: draft.menuCatalog ? visibleCatalog(draft.menuCatalog.categories) : snapshot.menu,
    drinks: draft.drinksCatalog ? visibleCatalog(draft.drinksCatalog.categories) : snapshot.drinks,
  };
}
