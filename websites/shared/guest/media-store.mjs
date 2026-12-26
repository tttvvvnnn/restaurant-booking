import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { mediaNames } from "./schema.mjs";

export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");
export const types = Object.freeze({
  webp: "image/webp",
  png: "image/png",
  pdf: "application/pdf",
});

async function readFileBytes(path, name) {
  const info = await lstat(path);
  if (!info.isFile() || !info.size)
    throw Error("Missing or unusable media: " + name);
  return readFile(path);
}

export async function publishedBytes(dir, name, hash) {
  const bytes = await readFileBytes(join(dir, "objects", hash), name);
  if (digest(bytes) !== hash)
    throw Error("Published media failed integrity check: " + name);
  return bytes;
}

async function validateFormat(bytes, name) {
  const ext = name.split(".").at(-1);
  try {
    if (ext === "pdf") {
      const header = bytes.subarray(0, 9).toString("ascii");
      const tail = bytes.subarray(-1024).toString("latin1");
      if (
        !/^%PDF-[12]\.\d/.test(header) ||
        !/startxref\s+\d+\s+%%EOF\s*$/.test(tail)
      )
        throw Error("Invalid PDF structure");
    } else {
      const image = sharp(bytes, {
        failOn: "warning",
        limitInputPixels: 40_000_000,
      });
      if ((await image.metadata()).format !== ext)
        throw Error("Extension does not match image format");
      await image.raw().toBuffer();
    }
  } catch (error) {
    throw Error("Invalid media " + name + ": " + error.message);
  }
}

export async function install(dir, hash, bytes) {
  const target = join(dir, "objects", hash);
  const temp = join(dir, "objects", "." + randomUUID());
  try {
    const file = await open(temp, "wx");
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temp, target);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export function registeredMedia(history) {
  const known = new Map();
  for (const { files } of history)
    for (const [name, hash] of Object.entries(files)) {
      if (known.has(name) && known.get(name) !== hash)
        throw Error("Conflicting published media key: " + name);
      known.set(name, hash);
    }
  return known;
}

export async function prepareMedia(dir, snapshot, known) {
  await mkdir(join(dir, "objects"), { recursive: true });
  const result = {};
  for (const name of mediaNames(snapshot)) {
    const expected = known.get(name);
    let bytes;
    try {
      bytes = await readFileBytes(join(dir, "media", name), name);
    } catch (error) {
      if (error.code !== "ENOENT" || !expected)
        throw Error("Missing or unusable media: " + name);
    }
    const hash = bytes ? digest(bytes) : expected;
    if (expected && hash !== expected)
      throw Error("Published media is immutable. Use a new key: " + name);
    if (!expected) {
      await validateFormat(bytes, name);
      await install(dir, hash, bytes);
    }
    await publishedBytes(dir, name, hash);
    result[name] = hash;
  }
  return result;
}
