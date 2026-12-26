import { sendBooking } from "./booking-client";
import { demoBooking } from "./demo-booking";
const $ = (s) => document.querySelector(s);
const modal = $("dialog");
const panel = $("#panel");
const v = JSON.parse(modal.dataset.config);
const service = demoBooking(v.booking);
function escape(value) {
  const node = document.createElement("span");
  node.textContent = value;
  return node.innerHTML.replaceAll('"', "&quot;");
}
v.name = escape(v.name);
window.visualViewport?.addEventListener("resize", () => {
  modal.style.setProperty("--available", window.visualViewport.height + "px");
  if (modal.open && document.activeElement.closest("form"))
    document.activeElement.scrollIntoView({ block: "center" });
});
const gallery = v.photos;
const descriptions = gallery.map((_, i) =>
  escape(v.captions[i] || "Фото " + (i + 1)),
);
const known = Object.keys(v.imageWidths);
const img = (file, alt, thumb = false) => {
  const focus = v.imageFocus?.[file];
  const style = focus ? ' style="object-position:' + Number(focus.x) + '% ' + Number(focus.y) + '%"' : "";
  return '<img' + style + ' src="/assets/' +
  encodeURIComponent(file) +
  (thumb && known.includes(file) ? "-160" : "") +
  '.webp" alt="' +
  alt +
  '">';
};
const btn = (a, label, cls = "") =>
  `<button data-act="${a}" class="${cls}">${label}</button>`;
document.addEventListener("click", (event) => {
  const arrow = event.target.closest("[data-shift]");
  if (!arrow) return;
  const albumNode = $(".album");
  const i =
    (Number(albumNode.dataset.current) +
      Number(arrow.dataset.shift) +
      gallery.length) %
    gallery.length;
  albumNode.dataset.current = i;
  albumNode.innerHTML = btn("photo:" + i, img(gallery[i], descriptions[i]));
});
let currentPhoto = 0;
let pending;
function show(title, html, style = "") {
  modal.className = style;
  panel.innerHTML =
    '<h2 tabindex="-1" id="modalTitle">' + title + "</h2>" + html;
  if (!modal.open) modal.showModal();
  modal.scrollTop = 0;
  $("#modalTitle").focus({ preventScroll: true });
}
function zoom(i) {
  currentPhoto = (i + gallery.length) % gallery.length;
  const thumbs = gallery
    .map(
      (file, n) =>
        `<button data-act="thumb:${n}" aria-pressed="${n === currentPhoto}">${img(file, descriptions[n], true)}</button>`,
    )
    .join("");
  const controls =
    gallery.length > 1
      ? `<div class="controls"><button aria-label="Назад" data-act="prev">←</button><span aria-live="polite">${currentPhoto + 1} / ${gallery.length}</span><button aria-label="Вперёд" data-act="next">→</button></div><div class="thumbs">${thumbs}</div>`
      : '<div class="controls">1 / 1</div>';
  const focus = document.activeElement.dataset.act;
  show(
    descriptions[currentPhoto],
    img(gallery[currentPhoto], descriptions[currentPhoto]) + controls,
    "viewer",
  );
  const selected = $(".thumbs [aria-pressed=true]");
  if (selected)
    selected.parentElement.scrollLeft =
      selected.offsetLeft -
      selected.parentElement.clientWidth / 2 +
      selected.clientWidth / 2;
  if (focus === "prev" || focus === "next")
    panel.querySelector('[data-act="' + focus + '"]').focus();
  if (focus?.startsWith("thumb:")) selected?.focus();
}
let startPoint;
modal.addEventListener(
  "touchstart",
  (e) => {
    startPoint =
      e.touches.length === 1 && e.target.matches(".viewer #panel>img")
        ? e.touches[0]
        : null;
  },
  { passive: true },
);
modal.addEventListener("touchend", (e) => {
  if (!startPoint) return;
  const dx = e.changedTouches[0].clientX - startPoint.clientX;
  const dy = e.changedTouches[0].clientY - startPoint.clientY;
  if (Math.abs(dx) > Math.max(45, Math.abs(dy) * 1.5))
    zoom(currentPhoto + (dx < 0 ? 1 : -1));
  startPoint = null;
});
document.addEventListener("keydown", (e) => {
  if (
    modal.open &&
    modal.className === "viewer" &&
    ["ArrowLeft", "ArrowRight"].includes(e.key)
  )
    zoom(currentPhoto + (e.key === "ArrowRight" ? 1 : -1));
});
document.addEventListener("click", (e) => {
  if (e.target.closest("dialog a")) modal.close();
  const [act, num] =
    e.target.closest("[data-act]")?.dataset.act.split(":") || [];
  if (!act) return;
  if (act === "close") modal.close();

  if (act === "photo" || act === "thumb") zoom(Number(num));
  if (act === "prev" || act === "next")
    zoom(currentPhoto + (act === "next" ? 1 : -1));
  if (act === "edit-time") {
    booking(0);
    panel.querySelector('[name="time"]').focus();
  }
  if (act === "book") booking(service.enabled ? 0 : 5);
  const template = document.getElementById(act);
  if (template instanceof HTMLTemplateElement)
    show(
      escape(template.dataset.title),
      template.innerHTML,
      act === "nav" ? "mobileNav" : "",
    );
});
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const observer = new IntersectionObserver((entries) =>
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.animate(
          [
            { opacity: 0.55, transform: "translateY(14px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 420, easing: "ease-out" },
        );
        observer.unobserve(entry.target);
      }
    }),
  );
  document
    .querySelectorAll("section .window,.album,.story")
    .forEach((el) => observer.observe(el));
}

let draft = {};
let submission;
let sending = false;
const retryMessage = {
  4: "Не удалось проверить, отправлена ли заявка. Попробуйте ещё раз.",
  8: "На это время уже получена заявка с другими данными. Для уточнения свяжитесь с заведением.",
  9: "Эта попытка отправки уже использована с другими данными. Проверьте поля и повторите отправку.",
  10: "Проверьте заполненные поля заявки.",
  11: "Слишком много попыток. Подождите минуту и попробуйте ещё раз.",
};
const minDate = service.today();
const fields = ["date", "time", "guests", "name", "phone", "consent"];
const errors = [
  "Выберите сегодняшнюю или будущую дату.",
  "Выберите доступное время.",
  "Укажите число гостей от одного.",
  "Укажите имя.",
  "Введите номер полностью.",
  "Подтвердите согласие на обработку данных.",
];
const slots = (date) => service.slots(date);
function booking(state) {
  pending?.abort();
  const title = "Заявка на столик";
  if (state === 2)
    return show(
      "Отправляем заявку…",
      '<progress aria-label="Отправка"></progress>' +
        (v.intakeMode ? "" : "<p>Демонстрация без передачи данных.</p>"),
    );
  if (state === 3)
    return show(
      v.intakeMode ? "Заявка получена" : "Демонстрационная заявка",
      (v.intakeMode
        ? "<p>Спасибо! Ваша заявка принята. Мы свяжемся с вами для подтверждения бронирования.</p>"
        : "<p>Это демонстрация. Данные не отправлены.</p>") +
        btn("close", "Понятно", "primary"),
    );
  if (state === 6)
    return show("Заявка уже получена",
      "<p>Заявка на это время уже получена. Дождитесь подтверждения или свяжитесь с заведением.</p>" +
      btn("close", "Понятно", "primary"));
  if (state === 7)
    return show("Время недоступно",
      "<p>К сожалению, выбранное время недоступно. Пожалуйста, выберите другое.</p>" +
      btn("edit-time", "Изменить время", "primary"));
  if (state === 5)
    return show(
      "Бронирование закрыто",
      "<p>Сейчас мы не принимаем заявки онлайн. Попробуйте позже.</p>" +
        btn("close", "Закрыть", "primary"),
    );
  const error = (k) => `<span class="error" id="err-${k}"></span>`;
  show(
    title,
    `<p>${v.name} · Для подтверждения мы свяжемся с вами.</p>
 ${retryMessage[state] ? `<p role="alert" class="error">${retryMessage[state]}</p>` : ""}
 <form novalidate><div class="wide">Все поля обязательны, кроме комментария.</div>
 <label>Дата<input type="date" name="date" min="${minDate}">${error("date")}</label>
 <label>Время<select name="time"></select>${error("time")}</label>
 <div class="wide">Выбор времени не гарантирует свободный столик.</div>
 <div>Гости<div class="step"><button type="button" aria-label="Убрать гостя">−</button><input aria-label="Количество гостей" type="number" min="1" name="guests" value="2"><button type="button" aria-label="Добавить гостя">+</button></div>${error("guests")}</div>
 <label>Имя<input name="name">${error("name")}</label>
 <label class="wide">Телефон<input type="tel" inputmode="tel" name="phone" placeholder="+7 (___) ___-__-__">${error("phone")}</label>
 <label class="wide">Комментарий<textarea name="comment" rows="2"></textarea></label>
 <div class="wide"><label class="check"><input type="checkbox" name="consent">Согласен на обработку персональных данных</label>${error("consent")}
 <details><summary>Политика и условия согласия</summary>Место для утверждённых документов.</details></div>
 <button class="primary wide">${retryMessage[state] ? "Повторить отправку" : "Отправить заявку"}</button>
 <div hidden><label>Компания<input name="company" tabindex="-1" autocomplete="off"></label></div>
 ${v.intakeMode === "live" ? "" : '<div class="wide">' + (v.intakeMode === "synthetic" ? "Тестовый режим. Используйте имя «Тест WEB-02», номер +7 000 000-00-XX и оставьте комментарий пустым." : "Демо без отправки. Используйте вымышленные данные.") + "</div>"}</form>`,
  );
  const form = $("form");
  const f = form.elements;
  for (const key of fields) f[key].required = true;
  const center = () => {
    if (form.contains(document.activeElement))
      document.activeElement.scrollIntoView({ block: "center" });
  };
  form.addEventListener("focusin", () => requestAnimationFrame(center));
  const update = () => {
    const times = slots(f.date.value);
    f.time.innerHTML =
      '<option value="">' +
      (!f.date.value
        ? "После даты"
        : times.length
          ? "Выберите"
          : "Нет времени") +
      "</option>" +
      times.map((t) => "<option>" + t + "</option>").join("");
    f.time.disabled = !times.length;
    if (f.date.value && !times.length)
      $("#err-time").textContent = "Нет интервалов. Выберите другую дату.";
  };
  f.date.value = draft.date || "";
  update();
  for (const [key, value] of Object.entries(draft)) {
    if (key === "consent") f.consent.checked = value;
    else f[key].value = value;
  }
  f.date.onchange = () => {
    $("#err-time").textContent = "";
    update();
  };
  const [minus, plus] = form.querySelectorAll(".step button");
  function step(n) {
    f.guests.value = Math.max(1, Math.floor(Number(f.guests.value)) + n);
    minus.disabled = Number(f.guests.value) <= 1;
  }
  minus.onclick = () => step(-1);
  plus.onclick = () => step(1);
  f.guests.oninput = () => (minus.disabled = Number(f.guests.value) <= 1);
  f.phone.oninput = () => {
    const digits = f.phone.value.replace(/\D/g, "");
    const s = (
      digits.length > 10 || f.phone.value.startsWith("+7")
        ? digits.replace(/^[78]/, "")
        : digits
    ).slice(0, 10);
    const groups = [s.slice(0, 3), s.slice(3, 6), s.slice(6, 8), s.slice(8)];
    f.phone.value = s
      ? "+7 (" +
        groups[0] +
        (groups[1] ? ") " + groups[1] : "") +
        groups
          .slice(2)
          .filter(Boolean)
          .map((g) => "-" + g)
          .join("")
      : "";
  };
  function validate() {
    const ok = [
      f.date.value >= minDate,
      slots(f.date.value).includes(f.time.value),
      Number.isInteger(+f.guests.value) && +f.guests.value >= 1,
      !!f.name.value.trim(),
      f.phone.value.replace(/\D/g, "").length === 11,
      f.consent.checked,
    ];
    fields.forEach((key, i) => {
      f[key].setAttribute("aria-describedby", "err-" + key);
      f[key].setAttribute("aria-invalid", String(!ok[i]));
      $("#err-" + key).textContent = ok[i] ? "" : errors[i];
    });
    if (ok.includes(false)) {
      f[fields[ok.indexOf(false)]].focus();
      requestAnimationFrame(center);
      return false;
    }
    return true;
  }
  form.addEventListener("input", (e) => {
    const field = e.target;
    if (field.name && fields.includes(field.name)) {
      field.removeAttribute("aria-invalid");
      $("#err-" + field.name).textContent = "";
    }
  });
  if (state === 1) validate();
  form.onsubmit = (e) => {
    e.preventDefault();
    if (sending || !validate()) return;
    draft = {
      ...Object.fromEntries(new FormData(form)),
      consent: f.consent.checked,
    };
    const fingerprint = JSON.stringify(draft);
    if (v.intakeMode && submission?.fingerprint !== fingerprint)
      submission = { fingerprint, id: crypto.randomUUID() };
    sending = true;
    booking(2);
    const attempt = new AbortController();
    pending = attempt;
    const result = v.intakeMode
      ? sendBooking(draft, submission.id, attempt.signal)
      : service.submit(attempt.signal).then((status) => status === "received" ? 3 : 4);
    result
      .then((result) => {
        if (!attempt.signal.aborted) {
          sending = false;
          if (result === 9) submission = undefined;
          booking(result);
        }
      })
      .catch(() => {
        if (!attempt.signal.aborted) { sending = false; booking(4); }
      });
  };
}
modal.addEventListener("close", () => {
  if (modal.open) return;
  pending?.abort();
  draft = {};
  sending = false;
  panel.replaceChildren();
});
