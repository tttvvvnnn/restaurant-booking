#!/usr/bin/env bash
set -euo pipefail

image="${1:?Pass the publisher image}"
scratch="$(mktemp -d)"
source_dir="$(cd "$(dirname "$0")/../.." && pwd)/websites"
container=
preview=
cleanup() {
  result=$?
  if [[ -n "$container" ]]; then
    if (( result )); then docker logs "$container" >&2; fi
    docker rm -f "$container" >/dev/null
  fi
  if [[ -n "$preview" ]]; then docker rm -f "$preview" >/dev/null; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$source_dir/shared:/app/shared:ro" -v "$source_dir/tools:/app/tools:ro" \
  -v "$source_dir/seed:/app/seed:ro" -v "$scratch:/content" \
  "$image" node tools/content.mjs seed
mkdir -p "$scratch/chooser"
container="$(docker run -d --network none --read-only --tmpfs /tmp:size=16m \
  --user "$(id -u):$(id -g)" -e HOST=127.0.0.1 -e PORT=4191 -e CONTENT_DIR=/content -v "$scratch:/content:rw" "$image")"
docker exec -i "$container" node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
for (const dir of ["/content/bar", "/content/italia", "/content/chooser"]) {
  const info = await stat(dir);
  await access(dir, constants.R_OK | constants.W_OK).catch(({code}) => {
    throw Error("Publisher test volume access denied: " + code + " directory UID " + info.uid + " process UID " + process.getuid());
  });
}
let ready = false;
let last = "";
for (let i = 0; i < 30 && !ready; i++) {
  await fetch("http://127.0.0.1:4191/health/ready")
    .then(async (r) => { ready = r.ok; last = String(r.status) + " " + await r.text(); },
      (error) => { last = String(error.cause?.code ?? error.name); });
  if (!ready) await delay(250);
}
assert(ready, "CMS publisher did not start: " + last);
assert(process.getuid() !== 0, "CMS publisher ran as root");
assert.equal((await fetch("http://127.0.0.1:4191/")).status, 404);
const url = "http://127.0.0.1:4191/internal/publication/";
const post = (path, data) => fetch(url + path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
});
const snapshot = await (await fetch(url + "bar")).json();
const other = await (await fetch(url + "italia")).json();
const plan = await post("bar/plan", { published: snapshot, draft: { hero: { name: "Synthetic CMS title" } } });
assert.equal(plan.status, 200);
const candidate = { ...await plan.json(), version: "v2" };
assert.deepEqual((await (await fetch(url + "bar")).json()), snapshot);
const activation = { baseVersion: snapshot.version, snapshot: candidate };
for (let i = 0; i < 2; i++) {
  const result = await post("bar/activate", activation);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), candidate);
}
const conflict = await post("bar/activate", {
  baseVersion: snapshot.version, snapshot: { ...candidate, version: "v3", name: "Stale plan" },
});
assert.equal(conflict.status, 409);
const { published } = await import("./shared/guest/storage.mjs");
assert.deepEqual(await published("/content", "bar"), candidate);
assert.deepEqual(await published("/content", "italia"), other);
JS

if [[ -n "${2:-}" ]]; then
  preview="$(docker run -d --network none --read-only --tmpfs /tmp:size=16m \
    --user "$(id -u):$(id -g)" -v "$scratch:/content:ro" "$2")"
  docker exec -i "$preview" node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
let ready = false;
for (let i = 0; i < 30 && !ready; i++) {
  ready = await fetch("http://127.0.0.1:4188/internal/snapshot/bar").then(r => r.ok, () => false);
  if (!ready) await delay(250);
}
assert(ready, "Astro could not read the file published by the isolated writer");
JS
  cd "$source_dir/../backend"
  CMS_PUBLICATION_TEST_WRITER="$container" CMS_PUBLICATION_TEST_SSR="$preview" \
    uv run --locked pytest tests/test_cms.py -k real_publication_recovery_from_lost_receipt
fi
