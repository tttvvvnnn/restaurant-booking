#!/usr/bin/env bash
set -euo pipefail

image="${1:?Pass the preview image}"
source_dir="$(cd "$(dirname "$0")/../.." && pwd)/websites"
scratch="$(mktemp -d)"
container=
cleanup() {
  local status=$?
  if [[ -n "$container" ]]; then
    if (( status != 0 )); then docker logs "$container" >&2 || true; fi
    docker rm -f "$container" >/dev/null
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

docker run --rm --network none --user "$(id -u):$(id -g)" \
  -v "$source_dir/shared:/app/shared:ro" -v "$source_dir/tools:/app/tools:ro" \
  -v "$source_dir/seed:/app/seed:ro" -v "$scratch:/content" \
  "$image" node tools/content.mjs seed
container="$(docker run -d --network none --user "$(id -u):$(id -g)" --read-only --tmpfs /tmp:size=16m \
  -v "$scratch:/content:ro" "$image")"
docker exec -i "$container" node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const base = "http://127.0.0.1:4188";
let started = false;
for (let i = 0; i < 30 && !started; i++) {
  started = await fetch(base + "/internal/snapshot/bar").then((r) => r.ok, () => false);
  if (!started) await delay(250);
}
assert(started, "Preview did not start");
for (const [site, venue] of [["bar", "beer-bar"], ["italia", "restaurant"]]) {
  const snapshot = await fetch(base + "/internal/snapshot/" + site).then((r) => r.json());
  assert.equal(snapshot.id, site);
  const draft = {
    structure: { ...snapshot.modules, order: snapshot.order },
    hero: { name: "Synthetic preview title" },
    contacts: snapshot.contacts,
    menuCatalog: { categories: [
      { id: "preview-food", name: "Synthetic category", description: "Synthetic category description", visible: true,
        items: [
          { id: "preview-item", title: "Synthetic available dish", description: "", composition: "", visible: true,
            available: true, variants: [
              { id: "preview-small", amountMinor: 24055, size: "20", unit: "см", available: true },
              { id: "preview-large", amountMinor: 38000, size: "30", unit: "см", available: false },
            ] },
          { id: "preview-stop", title: "Synthetic stopped dish", description: "", composition: "", visible: true,
            available: false, variants: [{ id: "preview-size", amountMinor: null, size: "", unit: "", available: true }] },
          { id: "preview-hidden", title: "Synthetic hidden dish", description: "", composition: "", visible: false,
            available: true, variants: [{ id: "preview-hide-size", amountMinor: null, size: "", unit: "", available: true }] },
        ] },
      { id: "preview-hidden-category", name: "Synthetic hidden category", description: "", visible: false, items: [] },
      { id: "preview-empty", name: "Synthetic empty category", description: "", visible: true, items: [] },
    ] },
  };
  const prefix = "/api/v1/cms/sites/" + venue + "/previews/00000000-0000-0000-0000-000000000000";
  for (const page of ["home", "menu", "drinks"]) {
    const rendered = await fetch(base + "/internal/render/" + site + "/" + page, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ published: snapshot, draft, prefix }),
    });
    assert.equal(rendered.status, 200);
    const html = await rendered.text();
    assert(html.includes("Synthetic preview title"));
    assert(html.includes(prefix + "/assets/"));
    if (page === "menu") {
      assert(html.includes("Synthetic available dish"));
      assert(html.includes("Synthetic category description"));
      assert(html.includes("Synthetic empty category"));
      assert(html.includes("240,55"));
      assert(html.includes("30 см · Нет в наличии"));
      assert(html.includes("Временно недоступно"));
      assert(!html.includes("Synthetic hidden dish"));
      assert(!html.includes("Synthetic hidden category"));
    }
  }
  const logo = await fetch(base + "/internal/media/" + site + "/" + snapshot.version + "/" + snapshot.logo);
  assert.equal(logo.status, 200);
  assert((await logo.arrayBuffer()).byteLength > 0);
  const original = await fetch(base + "/internal/snapshot/" + site).then((r) => r.json());
  assert.deepEqual(original, snapshot);
}
assert.equal((await fetch(base + "/")).status, 404);
const invalid = await fetch(base + "/internal/render/bar/home", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "{invalid",
});
assert.equal(invalid.status, 422);
assert.equal(await invalid.text(), "");
JS
