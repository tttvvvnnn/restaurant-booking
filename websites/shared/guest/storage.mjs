import {
  copyFile,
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
import { underPublisherLock } from "./publication-lock.mjs";
import { mediaNames, snapshotSchema, version } from "./schema.mjs";
import {
  digest,
  install,
  prepareMedia,
  publishedBytes,
  registeredMedia,
  types,
} from "./media-store.mjs";

const journals = ["published.json", "previous.json"];
const mediaPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,105}\.(webp|png|pdf)$/;
const sha256 = /^[0-9a-f]{64}$/;
function venuePath(root, id) {
  if (id !== "bar" && id !== "italia") throw Error("Unknown venue");
  return join(root, id);
}
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
function validate(raw, id) {
  const snapshot = snapshotSchema.parse(raw);
  if (snapshot.id !== id) throw Error("Snapshot belongs to another venue");
  return snapshot;
}

function checkHistory(active, entries, id) {
  if (!version.safeParse(active).success || !Array.isArray(entries))
    throw Error("Invalid publication history");
  const history = entries.map(({ snapshot: raw, files }) => {
    const snapshot = validate(raw, id);
    const expected = mediaNames(snapshot);
    if (
      !files ||
      Object.keys(files).length !== expected.size ||
      [...expected].some(
        (name) =>
          !Object.hasOwn(files, name) ||
          typeof files[name] !== "string" ||
          !sha256.test(files[name]),
      )
    ) {
      throw Error("Invalid media manifest for " + snapshot.version);
    }
    return { snapshot, files };
  });
  const versions = new Set(history.map((entry) => entry.snapshot.version));
  if (!versions.has(active) || versions.size !== history.length)
    throw Error("Missing active version or duplicate history");
  registeredMedia(history);
  return { active, history };
}

async function readJournal(dir, name, id) {
  try {
    const raw = await readJson(join(dir, name));
    const { format, active, history, checksum } = raw;
    if (
      format !== 2 ||
      digest(JSON.stringify({ format, active, history })) !== checksum
    )
      throw Error("Unverified publication journal");
    return { data: checkHistory(active, history, id) };
  } catch (error) {
    if (error.code === "ENOENT") return {};
    console.error(
      "Could not read published content state",
      id,
      name,
      error.message,
    );
    return { invalid: true };
  }
}

function combine(states) {
  const valid = states.filter(({ data }) => data).map(({ data }) => data);
  if (!valid.length) return null;
  const entries = new Map();
  for (const state of [...valid].reverse())
    for (const entry of state.history) {
      const key = entry.snapshot.version;
      if (
        entries.has(key) &&
        JSON.stringify(entries.get(key)) !== JSON.stringify(entry)
      ) {
        throw Error("Conflicting published snapshot: " + key);
      }
      entries.set(key, entry);
    }
  const history = [...entries.values()];
  registeredMedia(history);
  return { active: valid[0].active, history };
}

async function firstUsable(dir, data) {
  const candidates = [
    data.history.find((entry) => entry.snapshot.version === data.active),
    ...[...data.history]
      .reverse()
      .filter((entry) => entry.snapshot.version !== data.active),
  ];
  for (const entry of candidates) {
    try {
      // Verify sequentially to bound memory even for large galleries.
      for (const [name, hash] of Object.entries(entry.files))
        await publishedBytes(dir, name, hash);
      return entry.snapshot;
    } catch (error) {
      console.error(
        "Rejected published snapshot",
        entry.snapshot.version,
        error.message,
      );
    }
  }
  return null;
}

// Backup verification is stricter than SSR fallback: every retained object must be intact.
export async function verifyStore(root, id) {
  const dir = venuePath(root, id);
  const states = await Promise.all(
    journals.map((name) => readJournal(dir, name, id)),
  );
  if (!states[0].data || states.some((state) => state.invalid))
    throw Error("Invalid archive journal for " + id);
  const data = combine(states);
  for (const [name, hash] of registeredMedia(data.history))
    await publishedBytes(dir, name, hash);
  return data.active;
}

export async function published(root, id) {
  const dir = venuePath(root, id);
  for (const name of journals) {
    const { data } = await readJournal(dir, name, id);
    const snapshot = data && (await firstUsable(dir, data));
    if (snapshot) return snapshot;
  }
  throw Error("No usable published snapshot for " + id);
}

function chooserNames(snapshot) {
  const names = [snapshot.logo, snapshot.hero + ".webp"];
  if (Object.hasOwn(snapshot.imageWidths, snapshot.hero))
    names.push(
      ...[160, 480, 960].map((width) => snapshot.hero + "-" + width + ".webp"),
    );
  return names;
}

export async function mediaResponse(root, id, name, scope = "venue", publishedVersion) {
  const match = mediaPattern.exec(name ?? "");
  if (!match) return new Response(null, { status: 404 });
  const dir = venuePath(root, id);
  for (const journal of journals) {
    const { data } = await readJournal(dir, journal, id);
    const entry = data?.history.find(
      ({ snapshot, files }) =>
        (publishedVersion === undefined || snapshot.version === publishedVersion) &&
        (Object.hasOwn(files, name) || (publishedVersion !== undefined && scope === "venue" &&
          dependencyNames(snapshot).has(name))) &&
        (scope !== "chooser" || chooserNames(snapshot).includes(name)),
    );
    if (!entry) continue;
    try {
      const hash = entry.files[name] ?? registeredMedia(data.history).get(name);
      if (!hash) continue;
      const bytes = await publishedBytes(dir, name, hash);
      return new Response(bytes, {
        headers: {
          "Content-Type": types[match[1]],
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "public, max-age=86400, immutable",
        },
      });
    } catch (error) {
      console.error("Rejected published resource", id, name, error.message);
      break;
    }
  }
  return new Response(null, { status: 404 });
}

export async function writePublicationJournal(dir, name, { active, history }) {
  const payload = { format: 2, active, history };
  const temp = join(dir, "." + randomUUID());
  try {
    const file = await open(temp, "wx");
    try {
      await file.writeFile(
        JSON.stringify({
          ...payload,
          checksum: digest(JSON.stringify(payload)),
        }),
      );
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, name));
  } finally {
    await rm(temp, { force: true });
  }
}

async function underLock(dir, action) {
  const lock = join(dir, ".publishing");
  await mkdir(dir, { recursive: true });
  await mkdir(lock);
  try {
    return await action();
  } finally {
    await rmdir(lock);
  }
}

export async function publish(root, id, requested, operation = "publish") {
  const dir = venuePath(root, id);
  const target = version.parse(requested);
  return underLock(dir, async () => {
    const states = await Promise.all(
      journals.map((name) => readJournal(dir, name, id)),
    );
    const current = combine(states);
    if (
      (!current && states.some((state) => state.invalid)) ||
      (current && !(await firstUsable(dir, current)))
    ) {
      throw Error(
        "Publication blocked: no recoverable verified history for " +
          id +
          ". Restore the journal and objects from backup, or migrate a trusted legacy store.",
      );
    }
    const history = current?.history ?? [];
    const existing = history.find((entry) => entry.snapshot.version === target);
    if (operation === "rollback" && !existing)
      throw Error("This version was never published");
    const snapshot = validate(
      operation === "rollback"
        ? existing.snapshot
        : await readJson(join(dir, "versions", target + ".json")),
      id,
    );
    if (snapshot.version !== target)
      throw Error("Snapshot version does not match filename");
    if (
      existing &&
      JSON.stringify(existing.snapshot) !== JSON.stringify(snapshot)
    )
      throw Error("Published versions are immutable");
    const files =
      operation === "rollback"
        ? existing.files
        : await prepareMedia(dir, snapshot, registeredMedia(history));
    if (operation === "rollback")
      for (const [name, hash] of Object.entries(files))
        await publishedBytes(dir, name, hash);
    if (current) await writePublicationJournal(dir, "previous.json", current);
    await writePublicationJournal(dir, "published.json", {
      active: target,
      history: [
        ...history.filter((item) => item.snapshot.version !== target),
        { snapshot, files },
      ],
    });
  });
}

export async function syncPath(path) {
  const descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await descriptor.sync();
  } finally {
    await descriptor.close();
  }
}

async function strictState(dir, id) {
  const { data } = await readJournal(dir, "published.json", id);
  if (!data) throw Error("No verified active publication");
  const entry = data.history.find(({ snapshot }) => snapshot.version === data.active);
  for (const [name, hash] of Object.entries(entry.files)) await publishedBytes(dir, name, hash);
  return { data, entry };
}

export async function activePublication(root, id) {
  return (await strictState(venuePath(root, id), id)).entry.snapshot;
}

function dependencyNames(snapshot) {
  return new Set([...mediaNames(snapshot), ...mediaNames({
    ...snapshot,
    menu: snapshot.catalogDrafts?.menu ?? snapshot.menu,
    drinks: snapshot.catalogDrafts?.drinks ?? snapshot.drinks,
  })]);
}

async function candidateResource(dir, name, registry, persist = false) {
  const known = registry.get(name);
  if (known) {
    await publishedBytes(dir, name, known);
    return known;
  }
  const match = /^([a-f0-9]{64})(?:-(160|480|960))?\.(webp|pdf)$/.exec(name);
  if (!match) throw new PublicationRejected("Unknown publication resource");
  const [, id, width, extension] = match;
  const folder = join(dir, "cms-media", id);
  const entry = await readJson(join(folder, "metadata.json"));
  if (entry.id !== id || entry.kind !== (extension === "webp" ? "image" : "pdf"))
    throw new PublicationRejected("Wrong publication media type");
  const file = extension === "webp" ? (width ?? entry.widths.at(-1)) + ".webp" : "original";
  const bytes = await readFile(join(folder, file));
  const hash = digest(bytes);
  if (persist) {
    await install(dir, hash, bytes);
    await publishedBytes(dir, name, hash);
  }
  return hash;
}

export async function prepareCandidateImages(root, id, snapshot) {
  const dir = venuePath(root, id);
  const imageWidths = { ...snapshot.imageWidths };
  const imageFocus = { ...snapshot.imageFocus };
  for (const name of mediaNames(snapshot)) {
    const key = /^([a-f0-9]{64})\.webp$/.exec(name)?.[1];
    if (!key || Object.hasOwn(imageFocus, key)) continue;
    try {
      const entry = await readJson(join(dir, "cms-media", key, "metadata.json"));
      const width = entry.widths.at(-1);
      if (width > 960) imageWidths[key] = width;
      imageFocus[key] = entry.focus ?? { x: 50, y: 50 };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return { ...snapshot, imageWidths, ...(Object.keys(imageFocus).length && { imageFocus }) };
}

export async function verifyCandidateMedia(root, id, raw) {
  const dir = venuePath(root, id);
  const snapshot = validate(raw, id);
  const states = await Promise.all(journals.map((name) => readJournal(dir, name, id)));
  if (!states[0].data || states.some(({ invalid }) => invalid)) throw Error("Invalid publication history");
  const registry = registeredMedia(combine(states).history);
  for (const name of dependencyNames(snapshot))
    await candidateResource(dir, name, registry);
}

function sameSnapshot(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export class PublicationRejected extends Error {}

export async function activatePublication(root, id, baseVersion, raw, { afterRename } = {}) {
  const dir = venuePath(root, id);
  const candidate = validate(raw, id);
  const base = version.parse(baseVersion);
  if (BigInt(candidate.version.slice(1)) <= BigInt(base.slice(1)))
    throw new PublicationRejected("Invalid target generation");
  return underPublisherLock(dir, async () => {
    const { data, entry } = await strictState(dir, id);
    if (data.active === candidate.version) {
      if (!sameSnapshot(entry.snapshot, candidate)) throw Error("Published version diverged");
    } else {
      if (data.active !== base) throw new PublicationRejected("Publication base is stale");
      const previous = await readJournal(dir, "previous.json", id);
      if (previous.invalid) throw Error("Invalid previous journal");
      const current = combine([{ data }, previous]);
      if (current.history.some(({ snapshot }) => snapshot.version === candidate.version))
        throw new PublicationRejected("Published version is immutable");
      const known = registeredMedia(current.history);
      const files = {};
      const publicNames = mediaNames(candidate);
      for (const name of dependencyNames(candidate)) {
        const hash = await candidateResource(dir, name, known, publicNames.has(name));
        if (publicNames.has(name)) {
          files[name] = hash;
          await syncPath(join(dir, "objects", hash));
        }
      }
      await syncPath(join(dir, "objects"));
      await writePublicationJournal(dir, "previous.json", current);
      await syncPath(dir);
      await writePublicationJournal(dir, "published.json", {
        active: candidate.version, history: [...current.history, { snapshot: candidate, files }],
      });
      await afterRename?.();
    }
    // A replay after rename is successful only after repeating durability checks.
    const active = await strictState(dir, id);
    if (!sameSnapshot(active.entry.snapshot, candidate)) throw Error("Activation was not verified");
    const history = combine(await Promise.all(journals.map((name) => readJournal(dir, name, id))));
    const registry = registeredMedia(history.history);
    const publicNames = mediaNames(candidate);
    for (const name of dependencyNames(candidate)) {
      const hash = await candidateResource(dir, name, registry);
      if (publicNames.has(name)) await syncPath(join(dir, "objects", hash));
    }
    await syncPath(join(dir, "objects"));
    await syncPath(join(dir, "published.json"));
    await syncPath(dir);
    return active.entry.snapshot;
  });
}

export async function migrate(root, id) {
  const dir = venuePath(root, id);
  return underLock(dir, async () => {
    const states = [];
    for (const name of journals) {
      let raw;
      try {
        raw = await readJson(join(dir, name));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (raw.format === 2)
        throw Error(
          "This store already contains a sealed journal; use backup recovery",
        );
      const history = raw.history.map((snapshot) => validate(snapshot, id));
      if (
        !history.some((snapshot) => snapshot.version === raw.active) ||
        new Set(history.map((snapshot) => snapshot.version)).size !==
          history.length
      )
        throw Error("Invalid legacy journal: " + name);
      states.push({ active: raw.active, history });
    }
    if (!states.length) throw Error("No legacy journal to migrate");
    const versions = new Map();
    for (const state of states)
      for (const snapshot of state.history) {
        const prior = versions.get(snapshot.version);
        if (prior && JSON.stringify(prior) !== JSON.stringify(snapshot))
          throw Error("Conflicting legacy version: " + snapshot.version);
        versions.set(snapshot.version, snapshot);
      }
    const history = [];
    for (const snapshot of versions.values()) {
      history.push({
        snapshot,
        files: await prepareMedia(dir, snapshot, registeredMedia(history)),
      });
    }
    const migrated = { active: states[0].active, history };
    await writePublicationJournal(dir, "previous.json", migrated);
    await writePublicationJournal(dir, "published.json", migrated);
  });
}

export async function seed(root, id, seedDir) {
  const dir = venuePath(root, id);
  const snapshot = validate(await readJson(join(seedDir, id + ".json")), id);
  await mkdir(join(dir, "media"), { recursive: true });
  await mkdir(join(dir, "versions"), { recursive: true });
  const copy = async (source, target) => {
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  };
  for (const name of mediaNames(snapshot)) {
    await copy(join(seedDir, "media", name), join(dir, "media", name));
  }
  await copy(
    join(seedDir, id + ".json"),
    join(dir, "versions", snapshot.version + ".json"),
  );
  const states = await Promise.all(
    journals.map((name) => readJournal(dir, name, id)),
  );
  if (!states.some((state) => state.data))
    await publish(root, id, snapshot.version);
}

export async function assertUploadUnpublished(root, id, assetId) {
  const dir = venuePath(root, id);
  const states = await Promise.all(journals.map((name) => readJournal(dir, name, id)));
  if (!states[0].data || states.some(({ invalid }) => invalid)) {
    throw Object.assign(Error("Publication history unavailable"), { status: 503 });
  }
  const containing = combine(states).history.find((entry) => JSON.stringify(entry).includes(assetId));
  if (containing) throw Object.assign(Error("Asset is published"), {
    status: 409, reference: containing.snapshot.version,
  });
}
