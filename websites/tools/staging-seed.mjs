import { copyFile, mkdir, readFile } from "node:fs/promises";
import { mediaNames, snapshotSchema } from "../shared/guest/schema.mjs";

const venue = { "beer-bar": "bar", restaurant: "italia", chooser: null };
const site = process.argv[2];
if (!Object.hasOwn(venue, site)) throw Error("Unknown site: " + site);
await mkdir("seed/media", { recursive: true });
if (venue[site]) {
  const name = venue[site] + ".json";
  const snapshot = snapshotSchema.parse(
    JSON.parse(await readFile("/seed-source/" + name)),
  );
  await copyFile("/seed-source/" + name, "seed/" + name);
  for (const asset of mediaNames(snapshot)) {
    await copyFile("/seed-source/media/" + asset, "seed/media/" + asset);
  }
}
