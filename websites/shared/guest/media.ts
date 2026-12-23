export function sources(key: string, widths: Record<string, number>, assetBase = "/assets/") {
  const width = widths[key];
  if (!width) return undefined;
  const path = assetBase + encodeURIComponent(key);
  return [160, 480, 960]
    .map((w) => path + "-" + w + ".webp " + w + "w")
    .concat(path + ".webp " + width + "w")
    .join(", ");
}
