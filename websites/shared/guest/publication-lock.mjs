import { randomUUID } from "node:crypto";
import { mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

const active = new Set();
const ownerName = "cms-owner";
const nonce = /^[a-f0-9-]{36}$/;
const endpoint = (dir, id) => process.platform === "win32" ? "\\\\.\\pipe\\cms-publisher-" + id : join(dir, ".cms-" + id + ".sock");

function isStopped(path) {
  return new Promise((resolve) => {
    const client = createConnection(path);
    const finish = (stopped) => {
      client.destroy();
      resolve(stopped);
    };
    client.once("connect", () => finish(false));
    client.once("error", ({ code }) => finish(code === "ECONNREFUSED" || code === "ENOENT"));
    client.setTimeout(1500, () => finish(false));
  });
}

async function clearDeadOwner(dir, lock) {
  // A legacy or ambiguous lock must be left intact.
  let id;
  try {
    id = await readFile(join(lock, ownerName), "utf8");
  } catch {
    throw Error("Another publication holds the store lock");
  }
  if (!nonce.test(id) || !(await isStopped(endpoint(dir, id))))
    throw Error("Another publication holds the store lock");
  await unlink(join(lock, ownerName));
  await rmdir(lock);
  if (process.platform !== "win32")
    await unlink(endpoint(dir, id)).catch((error) => { if (error.code !== "ENOENT") throw error; });
}

export async function underPublisherLock(dir, action) {
  if (active.has(dir)) throw Error("Another publication holds the store lock");
  active.add(dir);
  const lock = join(dir, ".publishing");
  const owner = join(lock, ownerName);
  const id = randomUUID();
  const server = createServer((client) => client.destroy());
  let held = false;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint(dir, id), resolve);
    });
    try {
      await mkdir(lock);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await clearDeadOwner(dir, lock);
      await mkdir(lock);
    }
    held = true;
    await writeFile(owner, id, { flag: "wx" });
    return await action();
  } finally {
    try {
      if (held) {
        await unlink(owner).catch((error) => { if (error.code !== "ENOENT") throw error; });
        await rmdir(lock);
      }
    } finally {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      active.delete(dir);
    }
  }
}
