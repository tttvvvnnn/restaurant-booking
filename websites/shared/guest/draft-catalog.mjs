import { z } from "astro/zod";

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/);
const variant = z.object({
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
  variants: z.array(variant).min(1).max(24),
});
const catalog = z.array(z.object({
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

function visibleCatalog(values) {
  return catalog.parse(values).filter(({ visible }) => visible).map((category) => ({
    id: category.id,
    name: category.name,
    description: category.description,
    items: category.items.filter(({ visible }) => visible).map((item) => {
      const unavailable = !item.available || !item.variants.some(({ available }) => available);
      return {
        id: item.id,
        title: item.title,
        description: [
          item.description,
          item.composition,
          unavailable ? "Временно недоступно" : "",
        ].filter(Boolean).join(" · "),
        photo: item.photo,
        size: item.variants.map(({ size, unit, available }) => [
          [size, unit].filter(Boolean).join(" "),
          !unavailable && !available ? "Нет в наличии" : "",
        ].filter(Boolean).join(" · ")),
        price: item.variants.map(({ amountMinor }) => price(amountMinor)),
      };
    }),
  }));
}

export function withDraftCatalogs(snapshot, draft) {
  return {
    ...snapshot,
    menu: draft.menuCatalog ? visibleCatalog(draft.menuCatalog.categories) : snapshot.menu,
    drinks: draft.drinksCatalog ? visibleCatalog(draft.drinksCatalog.categories) : snapshot.drinks,
  };
}
