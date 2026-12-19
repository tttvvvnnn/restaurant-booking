import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  mediaResponse,
  publish,
  published,
  seed,
} from "../shared/guest/storage.mjs";
import { validateConfig } from "../shared/guest/environment.mjs";
import { asset, chooserPage, venuePage } from "../shared/guest/page.mjs";

test("verified snapshots, venue isolation, atomic reads and durable recovery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "web04-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const restore = { ...process.env };
  t.after(() => {
    for (const key of ["CONTENT_DIR", "SITE_TARGET", "CHOOSER_ENABLED"]) {
      if (restore[key] === undefined) delete process.env[key];
      else process.env[key] = restore[key];
    }
  });
  process.env.CONTENT_DIR = root;
  delete process.env.SITE_TARGET;
  await seed(root, "bar", resolve("seed"));
  await seed(root, "italia", resolve("seed"));
  const v1 = await published(root, "bar");
  const dir = join(root, "bar");
  const v2path = join(dir, "versions", "v2.json");
  const v2 = { ...v1, version: "v2", intro: "Synthetic content revision" };
  const write = (data) => writeFile(v2path, JSON.stringify(data));
  for (const bad of [
    null,
    { ...v2, id: "italia" },
    { ...v2, gallery: "bad" },
    { ...v2, hero: "missing" },
  ]) {
    if (bad) await write(bad);
    else await writeFile(v2path, "{");
    await assert.rejects(publish(root, "bar", "v2"));
    assert.deepEqual(await published(root, "bar"), v1);
  }
  await assert.rejects(publish(root, "bar", "v42"));
  await write(v2);
  const observed = await Promise.all([
    publish(root, "bar", "v2"),
    ...Array.from({ length: 32 }, () => published(root, "bar")),
  ]);
  assert(
    observed
      .slice(1)
      .every((row) => row.version === "v1" || row.version === "v2"),
  );
  assert.equal((await published(root, "bar")).intro, v2.intro);
  await publish(root, "bar", "v1", "rollback");
  assert.deepEqual(await published(root, "bar"), v1);
  assert.equal((await published(root, "italia")).version, "v1");

  const v3 = {
    ...v2,
    version: "v3",
    modules: { ...v1.modules, menu: false, gallery: false, booking: false },
  };
  await writeFile(join(dir, "versions", "v3.json"), JSON.stringify(v3));
  await publish(root, "bar", "v3");
  assert.equal((await venuePage("bar", "menu")).status, 404);
  assert.equal((await venuePage("bar", "home")).venue.modules.gallery, false);
  assert.equal((await venuePage("bar", "italia/menu")).status, 404);
  assert.equal((await asset("bar", "italia.pdf")).status, 404);
  await cp(
    join(dir, "media", v1.hero + ".webp"),
    join(dir, "media", "draft.webp"),
  );
  assert.equal((await mediaResponse(root, "bar", "draft.webp")).status, 404);
  assert.equal((await asset("bar", v1.hero + ".webp")).status, 200);
  assert.equal((await asset("bar", "../italia/italia.pdf")).status, 404);

  await writeFile(join(dir, "published.json"), "corrupted");
  assert.equal((await published(root, "bar")).version, "v1");
  const restarted = execFileSync(process.execPath, ["--input-type=module", "-e",
    'import { published } from "./shared/guest/storage.mjs"; console.log((await published(process.argv[1], "bar")).version);',
    root], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.equal(restarted.trim(), "v1");
  await writeFile(
    join(dir, "previous.json"),
    await readFile(join(dir, "published.json")),
  );
  assert.equal((await venuePage("bar", undefined)).status, 503);
  process.env.SITE_TARGET = "all";
  assert.throws(() => validateConfig("bar"));
  assert.equal((await venuePage("bar", undefined)).status, 503);
  delete process.env.SITE_TARGET;
  process.env.CHOOSER_ENABLED = "false";
  assert.equal((await chooserPage()).status, 404);
});
