import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";
import sharp from "sharp";
import { deleteUpload, uploadMedia } from "../shared/guest/media-library.mjs";

import { displayCatalog } from "../shared/guest/draft-catalog.mjs";
import { projectPublication } from "../shared/guest/publication-projection.mjs";
import { activatePublication, activePublication, assertUploadUnpublished, mediaResponse, prepareCandidateImages, published, seed, verifyCandidateMedia } from "../shared/guest/storage.mjs";

const size = (id, amountMinor, size, available = true) => ({ id, amountMinor, size, unit: "г", available });
const draftItem = (overrides = {}) => ({
  id: "dish",
  title: "Тестовое блюдо",
  description: "Описание",
  composition: "Состав",
  available: false,
  visible: true,
  variants: [size("small", 40555, "100"), size("large", 55050, "200", false)],
  ...overrides,
});
const draftMenu = { categories: [
  { id: "hidden", name: "Скрытая категория", description: "", visible: false, items: [] },
  { id: "food", name: "Кухня", description: "Текст категории", visible: true, items: [
    draftItem(), draftItem({ id: "hidden-dish", visible: false }),
  ] },
] };

test("publishing only a catalog preserves other sections and typed hidden variants", async () => {
  for (const site of ["bar", "italia"]) {
    const source = JSON.parse(await readFile(new URL("../seed/" + site + ".json", import.meta.url), "utf8"));
    const base = projectPublication(source, {});
    const next = projectPublication(base, { menuCatalog: draftMenu });
    const { catalogDrafts, ...publicSnapshot } = next;
    assert.deepEqual({ ...publicSnapshot, menu: base.menu }, base);
    assert.deepEqual(catalogDrafts.menu[1].items[0].variants, draftMenu.categories[1].items[0].variants);
    const visible = displayCatalog(next.menu);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].items.length, 1);
    assert.match(visible[0].items[0].description, /Описание · Состав · Временно недоступно/);
    assert.deepEqual(visible[0].items[0].price, ["405.55", "550.50"]);
    assert.deepEqual(next.menu.map(({id}) => id), ["food"]);
    assert.deepEqual(next.menu[0].items.map(({id}) => id), ["dish"]);
    assert.equal(projectPublication(base, { contacts: { email: "", vk: "", mapUrl: "" } }).contacts.email, undefined);
  }
});

test("conditional activation verifies immutable assets and can reconcile a dead writer", {
  skip: process.platform === "win32" && "Durable directory fsync requires Linux",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "cms07-publication-"));
  try {
    await seed(root, "bar", new URL("../seed/", import.meta.url).pathname);
    await seed(root, "italia", new URL("../seed/", import.meta.url).pathname);
    const base = await activePublication(root, "bar");
    const other = await activePublication(root, "italia");
    const candidate = { ...projectPublication(base, { menuCatalog: draftMenu }), version: "v2" };
    await verifyCandidateMedia(root, "bar", candidate);
    const lock = join(root, "bar", ".publishing");
    await mkdir(lock);
    await writeFile(join(lock, "cms-owner"), "00000000-0000-0000-0000-000000000000");
    await assert.rejects(activatePublication(root, "bar", base.version, candidate, {
      afterRename() { throw Error("Injected crash before directory fsync"); },
    }), /Injected crash/);
    assert.deepEqual(await published(root, "bar"), candidate);
    assert.deepEqual(await activatePublication(root, "bar", base.version, candidate), candidate);
    assert.deepEqual(await published(root, "bar"), candidate);
    assert.deepEqual(await published(root, "italia"), other);
    const conflicting = { ...candidate, version: "v3", name: "Конфликт" };
    await assert.rejects(activatePublication(root, "bar", base.version, conflicting), /base is stale/);
    await assert.rejects(activatePublication(root, "bar", candidate.version, { ...conflicting, hero: "unknown" }), /Unknown publication resource/);
    assert.deepEqual(await published(root, "bar"), candidate);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uploaded photos become public only when their selected section is activated", {
  skip: process.platform === "win32" && "Durable directory fsync requires Linux",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "cms-media-publication-"));
  try {
    await seed(root, "bar", new URL("../seed/", import.meta.url).pathname);
    await seed(root, "italia", new URL("../seed/", import.meta.url).pathname);
    const photo = await sharp({
      create: { width: 1200, height: 600, channels: 3, background: "green" },
    }).png().toBuffer();
    const request = Object.assign(Readable.from([photo]), { headers: { "x-file-name": "gallery.png" } });
    const asset = await uploadMedia(request, join(root, "bar"));
    const name = asset.id + ".webp";
    const original = await activePublication(root, "bar");
    const gallery = { entries: JSON.stringify([{ id: "gallery-photo", photo: asset.id, alt: "Gallery" }]) };
    const candidate = projectPublication(original, { gallery });
    const next = { ...await prepareCandidateImages(root, "bar", candidate), version: "v2" };
    assert.equal(next.imageWidths[asset.id], 1200);
    await verifyCandidateMedia(root, "bar", next);
    const foreign = { ...next, id: "italia" };
    await assert.rejects(verifyCandidateMedia(root, "italia", foreign));
    assert.equal((await mediaResponse(root, "bar", name)).status, 404);
    await activatePublication(root, "bar", original.version, next);
    assert.deepEqual((await published(root, "bar")).gallery, next.gallery);
    assert.equal((await mediaResponse(root, "bar", name)).status, 200);
    assert.equal((await mediaResponse(root, "bar", asset.id + "-480.webp")).status, 200);
    assert.equal((await mediaResponse(root, "italia", name)).status, 404);
    await assert.rejects(deleteUpload(join(root, "bar"), asset.id,
      () => assertUploadUnpublished(root, "bar", asset.id)), { status: 409 });
    assert.equal((await mediaResponse(root, "bar", name)).status, 200);
    assert.equal((await mediaResponse(root, "bar", asset.id + "-480.webp")).status, 200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deletion and activation cannot both pass while the same upload is in use", {
  skip: process.platform === "win32" && "Durable directory fsync requires Linux",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "cms-media-delete-race-"));
  try {
    await seed(root, "bar", new URL("../seed/", import.meta.url).pathname);
    const dir = join(root, "bar");
    const bytes = await sharp({
      create: { width: 300, height: 150, channels: 3, background: "blue" },
    }).png().toBuffer();
    const request = () => Object.assign(Readable.from([bytes]), { headers: { "x-file-name": "race.png" } });
    const asset = await uploadMedia(request(), dir);
    const original = await activePublication(root, "bar");
    const gallery = { entries: JSON.stringify([{ id: "race", photo: asset.id, alt: "" }]) };
    const next = { ...projectPublication(original, { gallery }), version: "v2" };
    await verifyCandidateMedia(root, "bar", next);

    const checked = Promise.withResolvers();
    const release = Promise.withResolvers();
    const deletion = deleteUpload(dir, asset.id, async () => {
      try {
        await assertUploadUnpublished(root, "bar", asset.id);
        checked.resolve();
        await release.promise;
      } catch (error) {
        checked.reject(error);
        throw error;
      }
    });
    try {
      await checked.promise;
      await assert.rejects(activatePublication(root, "bar", original.version, next), /store lock/);
    } finally {
      release.resolve();
      await deletion;
    }
    await assert.rejects(activatePublication(root, "bar", original.version, next), { code: "ENOENT" });
    assert.equal((await activePublication(root, "bar")).version, original.version);

    await uploadMedia(request(), dir);
    let checkedWhileActivating = false;
    await activatePublication(root, "bar", original.version, next, {
      async afterRename() {
        await assert.rejects(deleteUpload(dir, asset.id, () => {
          checkedWhileActivating = true;
        }), /store lock/);
      },
    });
    assert.equal(checkedWhileActivating, false);
    await assert.rejects(deleteUpload(dir, asset.id,
      () => assertUploadUnpublished(root, "bar", asset.id)), { status: 409, reference: "v2" });
    assert.equal((await mediaResponse(root, "bar", asset.id + ".webp")).status, 200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PDF selection is isolated, published only on activation and can be disabled", {
  skip: process.platform === "win32" && "Durable directory fsync requires Linux",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "cms-pdf-"));
  try {
    const seedDir = new URL("../seed/", import.meta.url).pathname;
    await seed(root, "bar", seedDir);
    await seed(root, "italia", seedDir);
    const original = await activePublication(root, "bar");
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nxref\n0 0\ntrailer\n<< /Root 1 0 R >>\nstartxref\n42\n%%EOF\n");
    const offset = pdf.indexOf("xref");
    const bytes = Buffer.from(pdf.toString().replace("startxref\n42", "startxref\n" + offset));
    const request = Object.assign(Readable.from([bytes]), { headers: { "x-file-name": "menu.pdf" } });
    const asset = await uploadMedia(request, join(root, "bar"));
    const name = asset.id + ".pdf";
    const next = { ...projectPublication(original, { menu: { pdf: name } }), version: "v2" };
    assert.deepEqual(next.menu, original.menu);
    await verifyCandidateMedia(root, "bar", next);
    assert.equal((await mediaResponse(root, "bar", name)).status, 404);
    await activatePublication(root, "bar", original.version, next);
    assert.equal((await mediaResponse(root, "bar", name)).status, 200);
    assert.equal((await mediaResponse(root, "italia", name)).status, 404);
    const disabled = { ...projectPublication(next, { menu: { pdf: "" } }), version: "v3" };
    await activatePublication(root, "bar", "v2", disabled);
    assert.equal((await published(root, "bar")).pdf, undefined);
    assert.deepEqual(disabled.menu, original.menu);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
