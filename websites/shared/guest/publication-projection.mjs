import { snapshotSchema } from "./schema.mjs";
import { catalog } from "./draft-catalog.mjs";

const fields = {
  hero: ["name", "kind", "intro", "heroAlt"],
  about: ["story", "text", "aboutAlt"],
  feature: ["feature", "detail"],
  menu: ["menuTitle", "menuNote"],
  drinks: ["card", "drinksNote"],
};
const contactKeys = ["address", "phone", "email", "vk", "mapUrl", "hours"];
const moduleKeys = ["about", "kitchen", "feature", "promos", "events", "gallery", "reserve", "menu", "drinks"];
function copy(existing, changes, allowed) {
  return {
    ...existing,
    ...Object.fromEntries(allowed.filter((key) => Object.hasOwn(changes, key)).map((key) => [key, changes[key]])),
  };
}

function publishedCatalog(section) {
  return catalog.parse(section.categories).map((group) => ({
    ...group,
    items: group.items.map((item) => ({
      ...item,
      size: item.variants.map(({ size, unit }) => [size, unit].filter(Boolean).join(" ")),
      price: item.variants.map(({ amountMinor }) => amountMinor === null ? "—" : (amountMinor / 100).toFixed(2)),
    })),
  }));
}

export function projectPublication(published, draft) {
  let snapshot = snapshotSchema.parse(published);
  if (!draft || Array.isArray(draft) || typeof draft !== "object") throw Error("Invalid sections");
  const allowedSections = [...Object.keys(fields), "structure", "contacts", "menuCatalog", "drinksCatalog"];
  if (Object.keys(draft).some((key) => !allowedSections.includes(key))) throw Error("Unknown section");
  for (const [section, allowed] of Object.entries(fields))
    if (draft[section]) snapshot = copy(snapshot, draft[section], allowed);
  if (draft.contacts) {
    snapshot.contacts = copy(snapshot.contacts, draft.contacts, contactKeys);
    for (const key of ["email", "vk", "mapUrl"])
      if (snapshot.contacts[key] === "") delete snapshot.contacts[key];
  }
  if (draft.structure) {
    snapshot.order = draft.structure.order;
    snapshot.modules = copy(snapshot.modules, draft.structure, moduleKeys);
  }
  if (draft.menuCatalog) snapshot.menu = publishedCatalog(draft.menuCatalog);
  if (draft.drinksCatalog) snapshot.drinks = publishedCatalog(draft.drinksCatalog);
  return snapshotSchema.parse(snapshot);
}
