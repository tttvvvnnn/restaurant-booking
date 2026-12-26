import assert from "node:assert/strict";
import test from "node:test";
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
