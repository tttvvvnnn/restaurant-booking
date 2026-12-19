import { resolve } from "node:path";
import { seed, publish, migrate } from "../shared/guest/storage.mjs";
const [operation, id, version] = process.argv.slice(2);
const root = resolve(process.env.CONTENT_DIR ?? ".local-content");
if (operation === "seed") {
  for (const venue of id ? [id] : ["bar", "italia"])
    await seed(root, venue, resolve("seed"));
} else if (operation === "migrate") {
  await migrate(root, id);
} else if (operation === "publish" || operation === "rollback") {
  await publish(root, id, version, operation);
} else {
  throw Error(
    "Usage: npm run content -- seed [bar|italia] or migrate <bar|italia> or publish|rollback <bar|italia> <version>",
  );
}
