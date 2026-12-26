import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { chooserSnapshot } from "./chooser-schema.mjs";
import { digest } from "./media-store.mjs";
import { underPublisherLock } from "./publication-lock.mjs";
import { mediaResponse, writePublicationJournal } from "./storage.mjs";

const journals = ["published.json", "previous.json"];

async function readJournal(dir, file) {
  try {
    const { format, active, history, checksum } = JSON.parse(await readFile(join(dir, file), "utf8"));
    if (format !== 2 || checksum !== digest(JSON.stringify({ format, active, history })) ||
        !Array.isArray(history) || history.length > 30)
      throw Error("Invalid chooser publication journal");
    const snapshots = history.map((snapshot) => chooserSnapshot.parse(snapshot));
    if (new Set(snapshots.map(({ version }) => version)).size !== snapshots.length ||
        !snapshots.some(({ version }) => version === active))
      throw Error("Invalid chooser publication history");
    return { active, history: snapshots };
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function publishedChooser(root) {
  const dir = join(root, "chooser");
  let failure;
  for (const file of journals) {
    try {
      const journal = await readJournal(dir, file);
      if (journal) return journal.history.find(({ version }) => version === journal.active);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return undefined;
}

export async function activateChooser(root, raw, expectedVersion) {
  const snapshot = chooserSnapshot.parse(raw);
  const dir = join(root, "chooser");
  await mkdir(dir, { recursive: true });
  return underPublisherLock(dir, async () => {
    const current = await readJournal(dir, journals[0]);
    if (current?.active === snapshot.version) {
      const stored = current.history.find(({ version }) => version === snapshot.version);
      if (JSON.stringify(stored) !== JSON.stringify(snapshot)) throw Error("Chooser version is immutable");
      return stored;
    }
    if ((current?.active ?? null) !== expectedVersion) throw Error("Chooser publication base is stale");
    const currentNumber = current ? BigInt(current.active.slice(1)) : 0n;
    if (BigInt(snapshot.version.slice(1)) <= currentNumber) throw Error("Chooser version must advance");
    for (const card of snapshot.cards) {
      const files = [card.logo, card.hero + ".webp"];
      if (Object.hasOwn(card.imageWidths, card.hero))
        files.push(...[160, 480, 960].map(width => card.hero + "-" + width + ".webp"));
      for (const file of files) {
        const media = await mediaResponse(root, card.id, file, "chooser");
        if (!media.ok) throw Error("Chooser references an unavailable venue asset");
      }
    }
    if (current) await writePublicationJournal(dir, journals[1], current);
    const history = [...(current?.history ?? []), snapshot].slice(-30);
    await writePublicationJournal(dir, journals[0], { active: snapshot.version, history });
    return snapshot;
  });
}
