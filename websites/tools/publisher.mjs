import { chooserDraft, initialChooser } from "../shared/guest/chooser-schema.mjs";
import { activateChooser, assertChooserUploadUnpublished, chooserHistory, verifyChooserCandidate } from "../shared/guest/chooser-storage.mjs";
import { deleteUpload, listMedia, mediaFile, updateMedia, uploadMedia } from "../shared/guest/media-library.mjs";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { projectPublication } from "../shared/guest/publication-projection.mjs";
import { activatePublication, activePublication, assertUploadUnpublished, prepareCandidateImages, PublicationRejected, verifyCandidateMedia } from "../shared/guest/storage.mjs";

const root = resolve(process.env.CONTENT_DIR ?? "/content");
const maxBody = 16 * 1024 * 1024;
const config = {
  host: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? "4191"),
};

function reply(response, code, body) {
  response.writeHead(code, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

async function parsedBody(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json")
    throw Error("Invalid media type");
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBody) throw Error("Body exceeds limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (request, response) => {
  const deletion = /^\/internal\/media\/(bar|italia|chooser)\/([a-f0-9]{64})$/.exec(request.url ?? "");
  if (deletion && deletion[1] !== "chooser" && request.method === "PATCH") {
    const [, site, id] = deletion;
    try {
      reply(response, 200, await updateMedia(join(root, site), id, await parsedBody(request)));
    } catch (error) {
      request.resume();
      reply(response, error.code === "ENOENT" ? 404 : error.status ?? 422, { code: "media_edit_failed" });
    }
    return;
  }
  if (deletion && request.method === "DELETE") {
    const [, site, id] = deletion;
    try {
      await deleteUpload(join(root, site), id, () => site === "chooser"
        ? assertChooserUploadUnpublished(root, id) : assertUploadUnpublished(root, site, id));
      reply(response, 200, { id });
    } catch (error) {
      reply(response, error.status ?? 503, { code: "media_delete_failed", reference: error.reference });
    }
    return;
  }
  const asset = /^\/internal\/media\/(bar|italia|chooser)\/([a-f0-9]{64})\/(thumb|image|original)$/.exec(request.url ?? "");
  if (asset && request.method === "GET") {
    try {
      const file = await mediaFile(join(root, asset[1]), asset[2], asset[3]);
      response.writeHead(200, {
        "Content-Type": file.type,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(file.bytes);
    } catch {
      reply(response, 404, { code: "missing_media" });
    }
    return;
  }
  const media = /^\/internal\/media\/(bar|italia|chooser)$/.exec(request.url ?? "");
  if (media && ["GET", "POST"].includes(request.method)) {
    const dir = join(root, media[1]);
    try {
      const result = request.method === "GET" ? await listMedia(dir) : await uploadMedia(request, dir);
      reply(response, request.method === "GET" ? 200 : 201, result);
    } catch (error) {
      request.resume();
      reply(response, error.status ?? 422, { code: "invalid_media" });
    }
    return;
  }
  if (request.url === "/internal/publication/chooser" && request.method === "GET") {
    try {
      const history = await chooserHistory(root);
      const current = history[0];
      const snapshot = current ?? initialChooser(await Promise.all(
        ["bar", "italia"].map((id) => activePublication(root, id)),
      ));
      reply(response, 200, { snapshot, persisted: Boolean(current), history });
    } catch {
      reply(response, 503, { code: "chooser_unavailable" });
    }
    return;
  }
  if (request.url === "/internal/publication/chooser/validate" && request.method === "POST") {
    try {
      const payload = await parsedBody(request);
      const candidate = chooserDraft.parse(payload.snapshot);
      const dir = join(root, "chooser");
      if (candidate.background) await mediaFile(dir, candidate.background, "image");
      for (const card of candidate.cards) {
        if (card.heroScope === "chooser") await mediaFile(dir, card.hero, "image");
      }
      reply(response, 200, candidate);
    } catch {
      request.resume();
      reply(response, 422, { code: "invalid_chooser_draft" });
    }
    return;
  }
  if (request.url === "/internal/publication/chooser/plan" && request.method === "POST") {
    try {
      const payload = await parsedBody(request);
      reply(response, 200, await verifyChooserCandidate(root, payload.snapshot));
    } catch {
      request.resume();
      reply(response, 422, { code: "invalid_chooser_publication" });
    }
    return;
  }
  if (request.url === "/internal/publication/chooser/activate" && request.method === "POST") {
    let payload;
    try {
      payload = await parsedBody(request);
      if (!payload || !("snapshot" in payload) ||
          (payload.baseVersion !== null && typeof payload.baseVersion !== "string"))
        throw Error("Invalid chooser request");
    } catch {
      request.resume();
      reply(response, 422, { code: "invalid_chooser_request" });
      return;
    }
    try {
      reply(response, 200, await activateChooser(root, payload.snapshot, payload.baseVersion, payload.baseline));
    } catch {
      reply(response, 409, { code: "chooser_activation_rejected" });
    }
    return;
  }
  const match = /^\/internal\/publication\/(bar|italia)(?:\/(plan|activate))?$/.exec(request.url ?? "");
  if (request.method === "GET" && request.url === "/health/ready") {
    try {
      await Promise.all(["bar", "italia", "chooser"].map((site) => access(join(root, site), constants.R_OK | constants.W_OK)));
      reply(response, 200, { status: "ok" });
    } catch {
      reply(response, 503, { code: "publisher_unavailable" });
    }
  } else if (match && request.method === "GET" && !match[2]) {
    try {
      reply(response, 200, await activePublication(root, match[1]));
    } catch {
      reply(response, 503, { code: "publisher_unavailable" });
    }
  } else if (match && request.method === "POST" && match[2]) {
    let payload;
    try {
      payload = await parsedBody(request);
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw Error("Invalid request");
    } catch {
      request.resume();
      reply(response, 422, { code: "invalid_snapshot" });
      return;
    }
    const [, site, operation] = match;
    if (operation === "plan") {
      try {
        const candidate = await prepareCandidateImages(root, site, projectPublication(payload.published, payload.draft));
        if (candidate.id !== site) throw Error("Site mismatch");
        await verifyCandidateMedia(root, site, candidate);
        reply(response, 200, candidate);
      } catch {
        reply(response, 422, { code: "invalid_snapshot_or_media" });
      }
    } else {
      try {
        reply(response, 200, await activatePublication(root, site, payload.baseVersion, payload.snapshot));
      } catch (error) {
        if (error instanceof PublicationRejected) {
          reply(response, 409, { code: "activation_rejected" });
          return;
        }
        // A failed response can follow rename. The coordinator must reconcile
        // using the durable intent, never infer success from the HTTP status.
        reply(response, 503, { code: "activation_unconfirmed" });
      }
    }
  } else {
    reply(response, 404, { code: "not_found" });
  }
});
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.listen(config.port, config.host);
