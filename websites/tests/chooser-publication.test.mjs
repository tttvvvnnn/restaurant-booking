import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharp from "sharp";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { chooserSnapshot, initialChooser } from "../shared/guest/chooser-schema.mjs";
import { activateChooser, assertChooserUploadUnpublished, chooserHistory, publishedChooser, publishedChooserImage } from "../shared/guest/chooser-storage.mjs";
import { deleteUpload, uploadMedia } from "../shared/guest/media-library.mjs";
import { chooserPage } from "../shared/guest/page.mjs";
import { published, seed } from "../shared/guest/storage.mjs";

test("chooser snapshots preserve the initial cards and reject redirects and empty pages", async () => {
  const root = await mkdtemp(join(tmpdir(), "cms-chooser-"));
  const prior = process.env.CONTENT_DIR;
  process.env.CONTENT_DIR = root;
  try {
    const seedDir = fileURLToPath(new URL("../seed/", import.meta.url));
    await seed(root, "bar", seedDir);
    await seed(root, "italia", seedDir);
    const venues = await Promise.all(["bar", "italia"].map(id => published(root, id)));
    const initial = initialChooser(venues);
    assert.deepEqual(initial.cards.map(({ name, intro, hero }) => ({ name, intro, hero })),
      venues.map(({ name, intro, hero }) => ({ name, intro, hero })));
    assert.equal(await publishedChooser(root), undefined);
    assert.deepEqual((await chooserPage()).list, initial.cards);
    assert.equal(chooserSnapshot.safeParse({ ...initial, cards: initial.cards.map(card => ({
      ...card, visible: false,
    })) }).success, false);
    assert.equal(chooserSnapshot.safeParse({ ...initial, cards: initial.cards.map(card => ({
      ...card, href: "https://example.com/",
    })) }).success, false);

    const bytes = await sharp({
      create: { width: 1200, height: 600, channels: 3, background: "green" },
    }).png().toBuffer();
    const request = Object.assign(Readable.from([bytes]), { headers: { "x-file-name": "chooser.png" } });
    const asset = await uploadMedia(request, join(root, "chooser"));
    const next = {
      ...initial, version: "v2", title: "Выберите заведение",
      cards: [
        { ...initial.cards[0], hero: asset.id, heroScope: "chooser", imageWidths: { [asset.id]: 1200 } },
        { ...initial.cards[1], visible: false },
      ],
    };
    assert.equal((await publishedChooserImage(root, asset.id + ".webp")).status, 404);
    await assert.rejects(activateChooser(root, next, null, initial, {
      afterRename() { throw Error("Injected lost activation receipt"); },
    }), /Injected lost activation receipt/);
    assert.deepEqual(await publishedChooser(root), next);
    assert.deepEqual(await activateChooser(root, next, null, initial), next);
    assert.deepEqual((await chooserHistory(root)).map(snapshot => snapshot.version), ["v2", "v1"]);
    assert.deepEqual(await publishedChooser(root), next);
    assert.equal((await publishedChooserImage(root, asset.id + "-480.webp")).status, 200);
    assert.deepEqual((await chooserPage()).list, next.cards.slice(0, 1));
    const later = { ...initial, version: "v3" };
    await activateChooser(root, later, "v2");
    await assert.rejects(deleteUpload(join(root, "chooser"), asset.id,
      () => assertChooserUploadUnpublished(root, asset.id)), { status: 409, reference: "v2" });
    assert.equal((await publishedChooserImage(root, asset.id + ".webp")).status, 404);
    assert.deepEqual(await published(root, "bar"), venues[0]);
    assert.deepEqual(await published(root, "italia"), venues[1]);
    await assert.rejects(activateChooser(root, { ...later, title: "Другая версия" }, "v2"), /immutable/);
  } finally {
    if (prior === undefined) delete process.env.CONTENT_DIR;
    else process.env.CONTENT_DIR = prior;
    await rm(root, { recursive: true, force: true });
  }
});
