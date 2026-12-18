"""Build the chooser and each venue into separate static directories."""

import argparse
import html
import re
import shutil
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
SITES = {
    "beer-bar": ("ПивБар", "ПивБар", "Запланируйте свой визит в ПивБар.", "01"),
    "restaurant": (
        "Пицца Паста Гриль", "Пицца\nПаста Гриль",
        "Запланируйте свой визит в ресторан «Пицца Паста Гриль».", "02",
    ),
}


def endpoint(value):
    if not re.fullmatch(r"/api/[a-z0-9-]+(?:/[a-z0-9-]+)*", value):
        raise argparse.ArgumentTypeError("Use a same-origin path such as /api/booking-request")
    return value


def link(value):
    try:
        parts = urlsplit(value)
        if re.search(r"[\\\s\x00-\x1f\x7f]", value):
            raise ValueError
        if parts.scheme == "https" and parts.hostname and not (parts.username or parts.password):
            return value
        # Loopback URLs are only for the three independently served local previews.
        if (
            parts.scheme == "http" and parts.hostname == "127.0.0.1"
            and parts.port in {8765, 8766, 8767} and not (parts.username or parts.password)
        ):
            return value
        if not parts.scheme and not parts.netloc and not value.startswith("//") and parts.path:
            return value
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use an HTTPS URL or a relative link")


def document(title, theme, body, script=""):
    return f"""<!doctype html>
<html lang="ru" data-theme="{theme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'">
  <title>{html.escape(title)}</title>
  <link rel="stylesheet" href="./site.css">
  {script}
</head>
<body>{body}</body>
</html>
"""


def chooser(links):
    cards = []
    for key, (title, _, _, number) in SITES.items():
        cards.append(f"""<a class="choice {key}" href="{html.escape(links[key], quote=True)}">
          <span class="overline">{number} / ЗАВЕДЕНИЕ</span>
          <strong>{title}</strong><span>Перейти на сайт <span aria-hidden="true">→</span></span>
        </a>""")
    return document("Выберите заведение", "chooser", f"""
<main class="shell">
  <p class="overline">ДВА ЗАВЕДЕНИЯ</p>
  <h1>Куда пойдём?</h1>
  <p class="intro">Выберите заведение, чтобы перейти на его сайт.</p>
  <nav class="choices" aria-label="Заведения">{"".join(cards)}</nav>
</main>""")


def venue(key, chooser_url, form_endpoint):
    title, heading, intro, number = SITES[key]
    heading = html.escape(heading).replace("\n", "<br>")
    back = html.escape(chooser_url, quote=True)
    hint = (
        "Тестовый режим. Используйте вымышленные данные. "
        "В рабочей версии сотрудник перезвонит и подтвердит бронь."
        if form_endpoint else "Это демонстрация формы. Отправка заявок отключена."
    )
    return document(f"{title} · Оставить заявку", key, f"""
<main class="shell">
  <a class="back" href="{back}">← Выбрать другое заведение</a>
  <section class="venue-hero" aria-labelledby="venue-title">
    <p class="overline">{number} / ЗАВЕДЕНИЕ</p>
    <h1 id="venue-title">{heading}</h1>
    <p class="intro">{intro}</p>
  </section>
  <section class="booking" aria-labelledby="form-title">
    <h2 id="form-title">Заявка на бронь</h2>
    <p id="form-description">{hint} Заявка сама по себе не подтверждает бронь.</p>
    <form method="dialog" data-request-endpoint="{html.escape(form_endpoint, quote=True)}" aria-describedby="form-description">
      <fieldset disabled>
        <div class="slots">
          <label>Дата<input required type="date" name="date"></label>
          <label>Время<input required type="time" name="time"></label>
          <label>Гостей<input required type="number" inputmode="numeric" name="count" min="1" max="999" step="1"></label>
        </div>
        <label>Имя<input required name="name" autocomplete="given-name" maxlength="160"></label>
        <label>Телефон<input required type="tel" inputmode="tel" name="phone" autocomplete="tel" maxlength="32"></label>
        <label>Комментарий <span class="optional">(необязательно)</span>
          <textarea name="comment" rows="3" maxlength="2000"></textarea>
        </label>
        <button type="submit">Отправить заявку</button>
      </fieldset>
      <p class="form-status" role="status"></p><p class="form-error" role="alert"></p>
    </form>
  </section>
</main>""", '<script type="module" src="./request.mjs"></script>')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("all", "chooser", *SITES), default="all")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--beer-bar-url", type=link, default="../beer-bar/")
    parser.add_argument("--restaurant-url", type=link, default="../restaurant/")
    parser.add_argument("--chooser-url", type=link, default="../chooser/")
    parser.add_argument("--form-endpoint", type=endpoint, default=None)
    args = parser.parse_args()
    targets = ("chooser", *SITES) if args.target == "all" else (args.target,)
    for target in targets:
        out = args.output / target
        out.mkdir(parents=True, exist_ok=True)
        for asset in ("site.css",) if target == "chooser" else ("site.css", "request.mjs"):
            shutil.copyfile(ROOT / "shared" / asset, out / asset)
        page = chooser({"beer-bar": args.beer_bar_url, "restaurant": args.restaurant_url})
        if target != "chooser":
            page = venue(target, args.chooser_url, args.form_endpoint or "")
        (out / "index.html").write_text(page, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
