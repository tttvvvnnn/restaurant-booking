import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { chooserSnapshot, initialChooser } from "../shared/guest/chooser-schema.mjs";
import { activateChooser, publishedChooser } from "../shared/guest/chooser-storage.mjs";
import { published, seed } from "../shared/guest/storage.mjs";

test("chooser snapshots preserve the initial cards and reject redirects and empty pages", async () => {
  const root = await mkdtemp(join(tmpdir(), "cms-chooser-"));
  try {
    const seedDir = fileURLToPath(new URL("../seed/", import.meta.url));
    await seed(root, "bar", seedDir);
    await seed(root, "italia", seedDir);
    const venues = await Promise.all(["bar", "italia"].map(id => published(root, id)));
    const initial = initialChooser(venues);
    assert.deepEqual(initial.cards.map(({ name, intro, hero }) => ({ name, intro, hero })),
      venues.map(({ name, intro, hero }) => ({ name, intro, hero })));
    assert.equal(await publishedChooser(root), undefined);
    assert.equal(chooserSnapshot.safeParse({ ...initial, cards: initial.cards.map(card => ({
      ...card, visible: false,
    })) }).success, false);
    assert.equal(chooserSnapshot.safeParse({ ...initial, cards: initial.cards.map(card => ({
      ...card, href: "https://example.com/",
    })) }).success, false);

    await activateChooser(root, initial, null);
    const next = { ...initial, version: "v2", title: "Выберите заведение" };
    await activateChooser(root, next, "v1");
    assert.deepEqual(await publishedChooser(root), next);
    assert.deepEqual(await published(root, "bar"), venues[0]);
    assert.deepEqual(await published(root, "italia"), venues[1]);
    await assert.rejects(activateChooser(root, { ...next, title: "Другая версия" }, "v1"), /immutable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
