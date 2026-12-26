import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { decodeUpload, pdfLimit } from "./media-upload.mjs";

const idPattern = /^[a-f0-9]{64}$/;
let processing = false;

export async function uploadMedia(request, dir) {
  if (processing) throw Object.assign(Error("Upload processor busy"), { status: 429 });
  processing = true;
  try {
    const name = decodeURIComponent(request.headers["x-file-name"] ?? "");
    if (!name || name.length > 255 || /[\u0000-\u001f/\\]/.test(name)) {
      throw Error("Invalid file name");
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > pdfLimit) throw Object.assign(Error("File too large"), { status: 413 });
      chunks.push(chunk);
    }
    const original = Buffer.concat(chunks, length);
    const { variants, ...properties } = await decodeUpload(name, original);
    const root = join(dir, "cms-media");
    const folder = join(root, properties.id);
    await mkdir(folder, { recursive: true });
    const metadata = join(folder, "metadata.json");
    try {
      return JSON.parse(await readFile(metadata, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await writeFile(join(folder, "original"), original);
    for (const [width, bytes] of variants ?? []) {
      await writeFile(join(folder, width + ".webp"), bytes);
    }
    const entry = { ...properties, name, alt: "", widths: [...(variants?.keys() ?? [])] };
    const pending = join(folder, randomUUID());
    await writeFile(pending, JSON.stringify(entry), { flag: "wx" });
    await rename(pending, metadata);
    return entry;
  } finally {
    processing = false;
  }
}

export async function listMedia(dir) {
  const root = join(dir, "cms-media");
  let ids;
  try {
    ids = await readdir(root);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const entries = [];
  for (const id of ids.filter((entry) => idPattern.test(entry))) {
    try {
      entries.push(JSON.parse(await readFile(join(root, id, "metadata.json"), "utf8")));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return entries;
}

export async function mediaFile(dir, id, variant) {
  if (!idPattern.test(id)) throw Error("Invalid media ID");
  const folder = join(dir, "cms-media", id);
  const entry = JSON.parse(await readFile(join(folder, "metadata.json"), "utf8"));
  if (entry.id !== id) throw Error("Invalid media metadata");
  if (variant === "original") {
    return { bytes: await readFile(join(folder, "original")), type: "application/octet-stream" };
  }
  if (entry.kind !== "image") throw Error("Image required");
  const width = variant === "thumb" ? entry.widths[0] : entry.widths.at(-1);
  return { bytes: await readFile(join(folder, width + ".webp")), type: "image/webp" };
}

export async function deleteUpload(dir, id, checkPublished) {
  if (!idPattern.test(id)) throw Error("Invalid media ID");
  if (processing) throw Object.assign(Error("Upload processor busy"), { status: 429 });
  processing = true;
  try {
    await checkPublished();
    const root = join(dir, "cms-media");
    const folder = join(root, id);
    const retired = join(root, "." + randomUUID());
    try {
      await rename(folder, retired);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    await rm(retired, { recursive: true, force: true });
  } finally {
    processing = false;
  }
}

export async function updateMedia(dir, id, fields) {
  if (!idPattern.test(id) || typeof fields?.name !== "string" ||
      !fields.name.trim() || fields.name.length > 255 || typeof fields.alt !== "string" ||
      fields.alt.length > 400) throw Object.assign(Error("Invalid metadata"), { status: 422 });
  const folder = join(dir, "cms-media", id);
  const target = join(folder, "metadata.json");
  const entry = JSON.parse(await readFile(target, "utf8"));
  const focus = fields.focus;
  if (focus && ![focus.x, focus.y].every(value => Number.isInteger(value) && value >= 0 && value <= 100))
    throw Object.assign(Error("Invalid focus"), { status: 422 });
  const updated = { ...entry, name: fields.name.trim(), alt: fields.alt.trim(), ...(focus && { focus }) };
  const pending = join(folder, randomUUID());
  try {
    await writeFile(pending, JSON.stringify(updated), { flag: "wx" });
    await rename(pending, target);
  } finally {
    await rm(pending, { force: true });
  }
  return updated;
}
