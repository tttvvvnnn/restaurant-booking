import {
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { mediaNames, snapshotSchema, version } from "./schema.mjs";

const venuePath = (root, id) => {
  if (id !== "bar" && id !== "italia") throw Error("Unknown venue");
  return join(root, id);
};
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const validate = (raw, id) => {
  const snapshot = snapshotSchema.parse(raw);
  if (snapshot.id !== id) throw Error("Snapshot belongs to another venue");
  return snapshot;
};
async function state(dir, name) {
  try {
    const data = await readJson(join(dir, name));
    if (version.safeParse(data.active).success && Array.isArray(data.history))
      return data;
  } catch (error) {
    if (error.code !== "ENOENT")
      console.error("Could not read published content state", name, error.name);
  }
  return null;
}
async function regularFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || !info.size)
    throw Error("Missing or unusable media: " + path);
}
async function verifyMedia(dir, snapshot) {
  await Promise.all(
    [...mediaNames(snapshot)].map((name) =>
      regularFile(join(dir, "media", name)),
    ),
  );
}
function versionOrder(data) {
  return [...data.history].sort(
    (a, b) =>
      Number(b?.version === data.active) - Number(a?.version === data.active),
  );
}

export async function published(root, id) {
  const dir = venuePath(root, id);
  for (const name of ["published.json", "previous.json"]) {
    const data = await state(dir, name);
    if (!data) continue;
    for (const raw of versionOrder(data)) {
      try {
        const snapshot = validate(raw, id);
        await verifyMedia(dir, snapshot);
        return snapshot;
      } catch {
        console.error("Rejected published snapshot", id, name);
      }
    }
  }
  throw Error("No usable published snapshot for " + id);
}

const mediaPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,105}\.(webp|png|pdf)$/;
const contentTypes = {
  webp: "image/webp",
  png: "image/png",
  pdf: "application/pdf",
};
export async function mediaResponse(root, id, name) {
  const match = mediaPattern.exec(name ?? "");
  if (!match) return new Response(null, { status: 404 });
  const dir = venuePath(root, id);
  for (const filename of ["published.json", "previous.json"]) {
    const data = await state(dir, filename);
    if (!data) continue;
    for (const raw of data.history) {
      const parsed = snapshotSchema.safeParse(raw);
      if (!parsed.success || parsed.data.id !== id) continue;
      const media = mediaNames(parsed.data);
      if (!media.has(name)) continue;
      try {
        const path = join(dir, "media", name);
        await regularFile(path);
        const info = await readFile(path);
        return new Response(info, {
          headers: {
            "Content-Type": contentTypes[match[1]],
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "public, max-age=86400, immutable",
          },
        });
      } catch {
        break;
      }
    }
  }
  return new Response(null, { status: 404 });
}

async function replace(dir, name, data) {
  const temp = join(dir, "." + randomUUID());
  try {
    const file = await open(temp, "wx");
    try {
      await file.writeFile(JSON.stringify(data));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, name));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function publish(root, id, requested, operation = "publish") {
  const dir = venuePath(root, id);
  const target = version.parse(requested);
  const lock = join(dir, ".publishing");
  await mkdir(dir, { recursive: true });
  await mkdir(lock);
  try {
    const current =
      (await state(dir, "published.json")) ??
      (await state(dir, "previous.json"));
    const history = current?.history ?? [];
    const existing = history.find((snapshot) => snapshot?.version === target);
    if (operation === "rollback" && !existing)
      throw Error("This version was never published");
    const snapshot = validate(
      operation === "rollback"
        ? existing
        : await readJson(join(dir, "versions", target + ".json")),
      id,
    );
    if (snapshot.version !== target)
      throw Error("Snapshot version does not match filename");
    if (existing && JSON.stringify(existing) !== JSON.stringify(snapshot))
      throw Error("Published versions are immutable");
    await verifyMedia(dir, snapshot);
    if (current) await replace(dir, "previous.json", current);
    await replace(dir, "published.json", {
      active: target,
      history: [
        snapshot,
        ...history.filter((item) => item?.version !== target),
      ],
    });
  } finally {
    await rmdir(lock);
  }
}

export async function seed(root, id, seedDir) {
  const dir = venuePath(root, id);
  const snapshot = validate(await readJson(join(seedDir, id + ".json")), id);
  await mkdir(join(dir, "media"), { recursive: true });
  await mkdir(join(dir, "versions"), { recursive: true });
  const copy = async (source, target, optional = false) => {
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST" && !(optional && error.code === "ENOENT"))
        throw error;
    }
  };
  for (const name of mediaNames(snapshot)) {
    await copy(join(seedDir, "media", name), join(dir, "media", name));
    if (name.endsWith(".webp"))
      for (const width of [160, 480, 960]) {
        const variant = name.replace(".webp", "-" + width + ".webp");
        await copy(
          join(seedDir, "media", variant),
          join(dir, "media", variant),
          true,
        );
      }
  }
  await copy(
    join(seedDir, id + ".json"),
    join(dir, "versions", snapshot.version + ".json"),
  );
  if (
    !(await state(dir, "published.json")) &&
    !(await state(dir, "previous.json"))
  )
    await publish(root, id, snapshot.version);
}
