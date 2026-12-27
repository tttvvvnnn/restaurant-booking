import { copyFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { seed, publish } from "../shared/guest/storage.mjs";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const root = await mkdtemp(join(tmpdir(), "web04-browser-"));
const output = process.env.SCREENSHOT_DIR;
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL,
  headless: true,
});
const base = (port) => "http://127.0.0.1:" + port;
const apps = [
  ["beer-bar", 4401, "bar"],
  ["restaurant", 4402, "italia"],
  ["chooser", 4403],
];
const servers = [];
const revision = "0123456789abcdef".repeat(2) + "01234567";
try {
  for (const id of ["bar", "italia"]) await seed(root, id, resolve("seed"));
  for (const [site, port] of [...apps, ["beer-bar", 4404]]) {
    const env = {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      CONTENT_DIR: root,
      BAR_URL: base(4401),
      ITALIA_URL: base(4402),
      CHOOSER_URL: base(4403),
      PUBLIC_STAGING: "true",
      SITE_REVISION: revision,
      WEBSITE_SITE_INTAKE_MODE: port === 4404 ? "synthetic" : "off",
    };
    delete env.SITE_TARGET;
    const server = spawn(
      process.execPath,
      [resolve(site, "dist/server/entry.mjs")],
      { env, stdio: "inherit" },
    );
    servers.push(server);
    let status;
    for (let attempt = 0; attempt < 50 && !status; attempt++) {
      if (server.exitCode !== null) throw Error(site + " exited");
      status = await fetch(base(port))
        .then((response) => response.status)
        .catch(() => undefined);
      if (!status) await delay(150);
    }
    assert.equal(status, 200);
  }
  assert.equal((await fetch(base(4401) + "/italia/menu")).status, 404);
  assert.equal((await fetch(base(4402) + "/assets/bar.pdf")).status, 404);
  const page = await browser.newPage({ reducedMotion: "reduce" });
  page.setDefaultTimeout(7500);
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400) failures.push(response.url());
  });
  const widths = [320, 390, 430, 768, 1024, 1280, 1440, 1920];
  const check = () =>
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  for (const [site, port, id] of apps) {
    for (const path of id ? ["/", "/menu", "/drinks"] : ["/"]) {
      const url = base(port) + path;
      const response = await fetch(url, { redirect: "manual" });
      assert.equal(response.status, 200, url);
      assert.equal(response.headers.get("x-site-component"), site, url);
      assert.equal(response.headers.get("x-site-revision"), revision, url);
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow", url);
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(url);
        await page.evaluate(() => document.fonts.ready);
        assert(await check(), site + path + " overflow at " + width);
        if (output && [390, 1440].includes(width)) {
          await page.evaluate(async () =>
            Promise.all(
              [...document.images].map((image) => {
                image.loading = "eager";
                return image.decode();
              }),
            ),
          );
          await page.screenshot({
            path: join(output, site + path.replace("/", "-") + width + ".png"),
            fullPage: true,
          });
        }
      }
      if (!id) {
        assert.equal(await page.locator(".doors a").count(), 2);
      } else if (path === "/") {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.locator(".burger").click();
        await page.locator("dialog a").first().waitFor();
        await page.keyboard.press("Escape");
        await page.locator(".album button").click();
        await page.keyboard.press("ArrowRight");
        await page.locator(".thumbs button").first().click();
        await page.keyboard.press("Escape");
        for (const story of await page.locator(".story").all()) {
          await story.click();
          await page.locator("dialog[open]").waitFor();
          await page.keyboard.press("Escape");
        }
        await page.locator("header .primary").click();
        const submit = () => page.locator("form button.primary").click();
        await submit();
        assert(await page.locator('[aria-invalid="true"]').count());
        await page.fill("[name=date]", "2035-10-10");
        await page.selectOption("[name=time]", "19:00");
        await page.fill("[name=name]", "Демо");
        await page.fill("[name=phone]", "70000000000");
        await page.fill("textarea", "Synthetic");
        await page.check("[name=consent]");
        await page.context().setOffline(true);
        await submit();
        await page.locator("progress").waitFor();
        await page.locator("[role=alert]").waitFor();
        assert.equal(await page.inputValue("textarea"), "Synthetic");
        await page.context().setOffline(false);
        await submit();
        await page.getByText("Демонстрационная заявка", { exact: true }).waitFor();
        await page.keyboard.press("Escape");
        const original = JSON.parse(
          await readFile(resolve("seed", id + ".json")),
        );
        const disabled = {
          ...original,
          version: "v2",
          booking: { ...original.booking, enabled: false },
          gallery: [],
          news: {},
          menu: [],
          modules: { ...original.modules, drinks: false },
        };
        // A PDF is now a valid menu even without interactive catalog items.
        // Clear it too when testing a venue with no published menu.
        delete disabled.pdf;
        delete disabled.drinksPdf;
        await writeFile(
          join(root, id, "versions", "v2.json"),
          JSON.stringify(disabled),
        );
        await publish(root, id, "v2");
        await page.reload();
        assert.equal(
          await page
            .locator("#gallery,.story,a[href='/menu'],a[href='/drinks']")
            .count(),
          0,
        );
        await page.locator("header .primary").click();
        await page.getByText("Бронирование закрыто", { exact: true }).waitFor();
        await publish(root, id, "v1", "rollback");
      } else {
        const input = page.locator(".find input");
        await input.fill("не существует 0000");
        await page.locator(".empty button").click();
        await page.locator(".categories a").nth(1).click();
      }
    }
    console.log(site + " browser checks passed");
  }
  // Fetch HTML before publication, then request the media from those exact URLs.
  const chooser = base(4403);
  const html = await (await fetch(chooser)).text();
  const old = JSON.parse(await readFile(resolve("seed/bar.json"), "utf8"));
  const candidates = [
    old.logo,
    old.hero + ".webp",
    ...[160, 480, 960].map((width) => old.hero + "-" + width + ".webp"),
  ];
  const replacement = [
    "replacement-logo." + old.logo.split(".").at(-1),
    "replacement-hero.webp",
    ...[160, 480, 960].map((width) => "replacement-hero-" + width + ".webp"),
  ];
  for (const [index, name] of candidates.entries()) {
    assert(html.includes("/assets/bar/" + name));
    await copyFile(
      join(root, "bar", "media", name),
      join(root, "bar", "media", replacement[index]),
    );
  }
  const newSnapshot = {
    ...old,
    version: "v3",
    logo: replacement[0],
    hero: "replacement-hero",
    imageWidths: {
      ...old.imageWidths,
      "replacement-hero": old.imageWidths[old.hero],
    },
  };
  await writeFile(
    join(root, "bar", "versions", "v3.json"),
    JSON.stringify(newSnapshot),
  );
  assert.equal(
    (await fetch(chooser + "/assets/bar/" + replacement[0])).status,
    404,
  );
  await publish(root, "bar", "v3");
  const refreshed = await (await fetch(chooser)).text();
  for (const name of replacement)
    assert(refreshed.includes("/assets/bar/" + name));
  for (const name of [...candidates, ...replacement])
    assert.equal((await fetch(chooser + "/assets/bar/" + name)).status, 200);
  assert.equal((await fetch(chooser + "/assets/bar/bar.pdf")).status, 404);
  assert.equal((await fetch(chooser + "/assets/bar/burger.webp")).status, 404);
  assert.equal(
    (await fetch(chooser + "/assets/italia/" + replacement[0])).status,
    404,
  );
  await publish(root, "bar", "v1", "rollback");
  assert.equal(
    (await fetch(chooser + "/assets/bar/" + replacement[1])).status,
    200,
  );
  assert.deepEqual(failures, []);

  // The backend accepts the first attempt but the response is lost.
  const retryPage = await browser.newPage({ reducedMotion: "reduce" });
  retryPage.setDefaultTimeout(7500);
  let stored;
  let requests = 0;
  await retryPage.route("**/api/booking-request", async (route) => {
    requests++;
    const payload = route.request().postDataJSON();
    if (!stored) {
      stored = payload;
      await route.abort("connectionreset");
      return;
    }
    assert.deepEqual(payload, stored);
    await route.fulfill({ status: 201, json: { code: "accepted" } });
  });
  await retryPage.goto(base(4404));
  await retryPage.locator("header .primary").click();
  await retryPage.fill("[name=date]", "2035-10-10");
  await retryPage.selectOption("[name=time]", "19:00");
  await retryPage.fill("[name=name]", "Тест WEB-02");
  await retryPage.fill("[name=phone]", "+70000000042");
  await retryPage.check("[name=consent]");
  await retryPage.getByRole("button", { name: "Отправить заявку" }).click();
  await retryPage.getByText("Не удалось проверить, отправлена ли заявка. Попробуйте ещё раз.").waitFor();
  assert.match(stored.id, /^[0-9a-f-]{36}$/);
  assert.equal(await retryPage.inputValue("[name=phone]"), "+7 (000) 000-00-42");
  await retryPage.getByRole("button", { name: "Повторить отправку" }).click();
  await retryPage.getByText("Спасибо! Ваша заявка принята.", { exact: false }).waitFor();
  assert.equal(requests, 2);
} finally {
  for (const server of servers) server.kill();
  await browser.close();
  await rm(root, { recursive: true, force: true });
}
