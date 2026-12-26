import { useEffect, useState } from "react";
import { sources } from "./media";
import type { Category } from "./data";

const normalize = (text: string) =>
  text.trim().toLowerCase().replaceAll("ё", "е");
export default function Catalog({
  groups,
  drinks,
  widths,
  focus,
  assetBase = "/assets/",
  preview = false,
}: {
  groups: Category;
  drinks: boolean;
  widths: Record<string, number>;
  focus?: Record<string, { x: number; y: number }>;
  assetBase?: string;
  preview?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState("");
  const needle = normalize(query);
  const filtered = Object.entries(groups)
    .map(([key, { name, description, items }]) => ({
      name,
      description,
      id: "cat-" + key,
      items: items.filter(([title]) => normalize(title).includes(needle)),
    }))
    .filter((group) => group.items.length || (preview && !needle));
  useEffect(() => {
    const sections = [
      ...document.querySelectorAll<HTMLElement>(".catalog section[id^=cat]"),
    ];
    function highlight() {
      const selected =
        sections
          .filter((section) => section.getBoundingClientRect().top <= 170)
          .pop() || sections[0];
      setActive(selected?.id || "");
    }
    highlight();
    window.addEventListener("scroll", highlight, { passive: true });
    return () => window.removeEventListener("scroll", highlight);
  }, [query]);
  useEffect(() => {
    const link = document.querySelector<HTMLElement>(
      ".categories [aria-current]",
    );
    if (link?.parentElement)
      link.parentElement.scrollLeft =
        link.offsetLeft - link.parentElement.clientWidth / 3;
  }, [active]);
  function clear() {
    setQuery("");
    document.querySelector<HTMLInputElement>(".find input")?.focus();
  }
  return (
    <>
      <div className="find">
        <input
          type="search"
          aria-label="Поиск по названию"
          placeholder={drinks ? "Найти напиток" : "Найти блюдо"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && <button onClick={clear}>Очистить</button>}
      </div>
      {filtered.length ? (
        <div className="categories">
          {filtered.map(({ name, id }) => (
            <a
              key={id}
              href={"#" + id}
              aria-current={active === id ? "location" : undefined}
            >
              {name}
            </a>
          ))}
        </div>
      ) : (
        <div className="empty" role="status">
          <h2>Ничего не найдено</h2>
          <p>Попробуйте другое название или сбросьте поиск.</p>
          <button className="primary" onClick={clear}>
            Сбросить поиск
          </button>
        </div>
      )}
      {filtered.map(({ name, id, description, items }) => (
        <section key={id} id={id}>
          <h2>{name}</h2>
          {description && <p className="note">{description}</p>}
          <div>
            {items.map(([title, desc, size, price, image, id]) => {
              const sizes = Array.isArray(size) ? size : [size];
              const prices = Array.isArray(price) ? price : [price];
              return (
                <div key={id} className="dish">
                  {image && (
                    <img
                      src={assetBase + encodeURIComponent(image) + ".webp"}
                      loading="lazy"
                      srcSet={sources(image, widths, assetBase)}
                      style={focus?.[image] && { objectPosition: focus[image].x + "% " + focus[image].y + "%" }}
                      sizes="(max-width:700px) 92vw, 220px"
                      alt=""
                    />
                  )}
                  <div>
                    <h3>{title}</h3>
                    {desc && <p>{desc}</p>}
                  </div>
                  <div className="cost">
                    {sizes.map((volume, j) => (
                      <div key={j}>
                        <span>{volume}</span>
                        <b>
                          {prices[j] == null || prices[j] === "—"
                            ? "—"
                            : Number(prices[j]).toLocaleString("ru") + " ₽"}
                        </b>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </>
  );
}
