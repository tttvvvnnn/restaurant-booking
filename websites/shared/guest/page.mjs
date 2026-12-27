import { initialChooser } from "./chooser-schema.mjs";
import { publishedChooser, publishedChooserImage } from "./chooser-storage.mjs";
import { visibleNews } from "./news-schedule.mjs";
import { displayCatalog } from "./draft-catalog.mjs";
import { validateConfig } from "./environment.mjs";
import { mediaResponse, published } from "./storage.mjs";

const missing = () => new Response("Страница не найдена", { status: 404 });
function unavailable(error) {
  console.error(error.message);
  return new Response("Сайт временно недоступен. Попробуйте позже.", {
    status: 503,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": "60",
    },
  });
}
function toCatalog(categories) {
  return Object.fromEntries(
    displayCatalog(categories).map(({ id, name, description, items }) => [
      id,
      {
        name,
        description,
        items: items.map(({ id, title, description, size, price, photo }) => [
          title,
          description,
          size,
          price,
          photo,
          id,
        ]),
      },
    ]),
  );
}
export function projectVenue(snapshot) {
  return {
    ...snapshot,
    news: {
      promos: visibleNews(snapshot.news.promos),
      events: visibleNews(snapshot.news.events),
    },
    menu: toCatalog(snapshot.menu),
    drinks: toCatalog(snapshot.drinks),
    photos: snapshot.gallery.map(({ photo }) => photo),
    captions: snapshot.gallery.map(({ alt }) => alt),
  };
}
export async function venuePage(id, path) {
  try {
    const cfg = validateConfig(id);
    const page = path?.replace(/\/$/, "") || "home";
    if (!["home", "menu", "drinks"].includes(page)) return missing();
    const snapshot = await published(cfg.root, id);
    if (
      page !== "home" &&
      (snapshot.modules[page] === false ||
        !(page === "menu" ? snapshot.pdf : snapshot.drinksPdf) &&
        !displayCatalog(snapshot[page]).some((category) => category.items.length))
    )
      return missing();
    const venue = projectVenue(snapshot);
    return { venue, page, chooser: cfg.chooser ? cfg.CHOOSER_URL : undefined };
  } catch (error) {
    return unavailable(error);
  }
}
export async function chooserPage() {
  try {
    const cfg = validateConfig("chooser");
    if (!cfg.chooser) return missing();
    const snapshot = await publishedChooser(cfg.root) ??
      initialChooser(await Promise.all(["bar", "italia"].map((id) => published(cfg.root, id))));
    return { cfg, snapshot, list: snapshot.cards.filter(({ visible }) => visible) };
  } catch (error) {
    return unavailable(error);
  }
}
export async function asset(id, name) {
  try {
    return await mediaResponse(validateConfig(id).root, id, name);
  } catch (error) {
    return unavailable(error);
  }
}
export async function chooserAsset(id, name) {
  try {
    const cfg = validateConfig("chooser");
    if (!cfg.chooser) return missing();
    if (id === "chooser") return await publishedChooserImage(cfg.root, name);
    if (id !== "bar" && id !== "italia") return missing();
    return await mediaResponse(cfg.root, id, name, "chooser");
  } catch (error) {
    return unavailable(error);
  }
}
