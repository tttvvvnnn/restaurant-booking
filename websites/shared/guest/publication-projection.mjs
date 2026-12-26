import { snapshotSchema } from "./schema.mjs";
import { catalog, displayCatalog } from "./draft-catalog.mjs";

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

function publishCatalog(snapshot, key, section) {
  const values = catalog.parse(section.categories);
  // Older SSR images see only the rendered catalog. Keep editorial data separately.
  snapshot[key] = displayCatalog(values).map(({ visible, items, ...group }) => ({
    ...group,
    items: items.map(({ variants, visible, available, composition, ...item }) => item),
  }));
  snapshot.catalogDrafts = { ...snapshot.catalogDrafts, [key]: values };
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
  if (draft.menuCatalog) publishCatalog(snapshot, "menu", draft.menuCatalog);
  if (draft.drinksCatalog) publishCatalog(snapshot, "drinks", draft.drinksCatalog);
  return snapshotSchema.parse(snapshot);
}
