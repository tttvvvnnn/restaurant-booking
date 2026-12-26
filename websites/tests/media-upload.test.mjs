import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { listMedia, mediaFile, uploadMedia } from "../shared/guest/media-library.mjs";
import sharp from "sharp";
import { decodeUpload } from "../shared/guest/media-upload.mjs";

test("upload validation checks decoded format and emits no enlarged variants", async () => {
  const bytes = await sharp({
    create: { width: 380, height: 190, channels: 3, background: "green" },
  }).withMetadata().jpeg().toBuffer();
  const result = await decodeUpload("test.JPG", bytes);
  assert.deepEqual([...result.variants.keys()], [160, 380]);
  const thumb = await sharp(result.variants.get(160)).metadata();
  assert.equal(thumb.height, 80);
  assert.equal(thumb.exif, undefined);
  assert.equal((await decodeUpload("same.jpeg", bytes)).id, result.id);
  await assert.rejects(() => decodeUpload("wrong.png", bytes));
  await assert.rejects(() => decodeUpload("broken.jpg", bytes.subarray(0, 25)));
});

test("an interrupted write stays private and the same upload can be retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cms-media-retry-"));
  try {
    const bytes = await sharp({
      create: { width: 380, height: 190, channels: 3, background: "green" },
    }).png().toBuffer();
    const { id } = await decodeUpload("again.png", bytes);
    const request = () => Object.assign(Readable.from([bytes]), { headers: { "x-file-name": "again.png" } });
    await assert.rejects(uploadMedia(request(), dir, {
      async afterOriginalWrite() {
        assert.deepEqual(await listMedia(dir), []);
        await assert.rejects(mediaFile(dir, id, "original"), { code: "ENOENT" });
        throw Error("Injected write interruption");
      },
    }), /Injected write interruption/);

    // Also cover an incomplete final directory left by the old writer.
    const orphan = join(dir, "cms-media", id);
    await mkdir(orphan);
    await writeFile(join(orphan, "original"), bytes.subarray(0, 10));
    assert.deepEqual(await listMedia(dir), []);
    const entry = await uploadMedia(request(), dir);
    assert.equal(entry.id, id);
    assert.deepEqual(await listMedia(dir), [entry]);
    assert.deepEqual((await mediaFile(dir, id, "original")).bytes, bytes);
    assert.equal((await sharp((await mediaFile(dir, id, "thumb")).bytes).metadata()).width, 160);
    assert.deepEqual(await uploadMedia(request(), dir), entry);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
