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
    categories.map(({ id, name, items }) => [
      id,
      {
        name,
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
export async function venuePage(id, path) {
  try {
    const cfg = validateConfig(id);
    const page = path?.replace(/\/$/, "") || "home";
    if (!["home", "menu", "drinks"].includes(page)) return missing();
    const snapshot = await published(cfg.root, id);
    if (
      page !== "home" &&
      (snapshot.modules[page] === false ||
        !snapshot[page].some((category) => category.items.length))
    )
      return missing();
    const venue = {
      ...snapshot,
      menu: toCatalog(snapshot.menu),
      drinks: toCatalog(snapshot.drinks),
      photos: snapshot.gallery.map(({ photo }) => photo),
      captions: snapshot.gallery.map(({ alt }) => alt),
    };
    return { venue, page, chooser: cfg.chooser ? cfg.CHOOSER_URL : undefined };
  } catch (error) {
    return unavailable(error);
  }
}
export async function chooserPage() {
  try {
    const cfg = validateConfig("chooser");
    if (!cfg.chooser) return missing();
    const list = await Promise.all(
      ["bar", "italia"].map((id) => published(cfg.root, id)),
    );
    return { cfg, list };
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
    if (!cfg.chooser || (id !== "bar" && id !== "italia")) return missing();
    const snapshot = await published(cfg.root, id);
    const original = name?.replace(/-(160|480|960)\.webp$/, ".webp");
    if (original !== snapshot.hero + ".webp" && name !== snapshot.logo)
      return missing();
    return await mediaResponse(cfg.root, id, name);
  } catch (error) {
    return unavailable(error);
  }
}
