import sharp from "sharp";
import { digest } from "./media-store.mjs";

export const imageLimit = 10 * 1024 * 1024;
export const pdfLimit = 20 * 1024 * 1024;
const inputFormats = new Map([
  ["jpg", "jpeg"], ["jpeg", "jpeg"], ["png", "png"], ["webp", "webp"],
]);
const widths = [160, 480, 960, 1920];

export async function decodeUpload(name, bytes) {
  const format = name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (format === "pdf") {
    const offset = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.subarray(-1024).toString("latin1"))?.[1];
    const start = Number(offset);
    const xref = bytes.subarray(start, start + 64).toString("latin1");
    if (bytes.length > pdfLimit || !Number.isSafeInteger(start) || start < 9 || start >= bytes.length ||
        !/^%PDF-[12]\.\d(?:\r|\n)/.test(bytes.subarray(0, 12).toString("latin1")) ||
        !/^(?:xref\s|\d+\s+\d+\s+obj\s)/.test(xref)) {
      throw Error("Invalid PDF");
    }
    return { id: digest(bytes), kind: "pdf", bytes: bytes.length };
  }
  if (!inputFormats.has(format) || !bytes.length || bytes.length > imageLimit) {
    throw Error("Unsupported image");
  }

  const image = sharp(bytes, { failOn: "warning", limitInputPixels: 24_000_000 });
  const metadata = await image.metadata();
  if (metadata.format !== inputFormats.get(format) || (metadata.pages ?? 1) !== 1 ||
      !metadata.width || !metadata.height || Math.max(metadata.width, metadata.height) > 16000) {
    throw Error("Invalid image format or dimensions");
  }

  const rotate = (metadata.orientation ?? 1) >= 5;
  const width = rotate ? metadata.height : metadata.width;
  const height = rotate ? metadata.width : metadata.height;
  const variants = new Map();
  for (const limit of widths) {
    const actual = Math.min(width, limit);
    if (!variants.has(actual)) {
      variants.set(actual, await image.clone().autoOrient()
        .resize({ width: actual, withoutEnlargement: true }).webp({ quality: 82 }).toBuffer());
    }
  }
  return { id: digest(bytes), kind: "image", bytes: bytes.length, width, height, variants };
}
