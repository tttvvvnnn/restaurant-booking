import { isIP } from "node:net";

const maxBody = 8192;
const outcomes = new Map([
  [201, ["accepted"]],
  [409, ["duplicate", "duplicate_changed", "uuid_conflict", "slot_unavailable"]],
  [422, ["invalid", "synthetic_only", "slot_unavailable"]],
]);

export function intakeConfig(site, env = process.env) {
  const venue = site === "bar" ? "beer-bar" : site === "italia" ? "restaurant" : undefined;
  const mode = env.WEBSITE_SITE_INTAKE_MODE;
  if (!venue || !["synthetic", "live"].includes(mode)) return;
  if (env.PUBLIC_STAGING === "true" ? mode !== "synthetic" : mode !== "live") return;
  const { WEBSITE_INTAKE_ORIGIN: origin, WEBSITE_INTAKE_API: api, WEBSITE_INTAKE_TOKEN: token } = env;
  if (!origin || !api || !token || token.length < 32) return;
  try {
    const siteUrl = new URL(origin);
    const upstream = new URL(api);
    if (siteUrl.origin !== origin || siteUrl.protocol !== "https:" ||
        !["http:", "https:"].includes(upstream.protocol) || upstream.origin !== api ||
        upstream.username || upstream.password) return;
  } catch {
    return;
  }
  return { venue, origin, api, token, mode };
}

function reply(status, code) {
  return Response.json({ code }, { status, headers: { "Cache-Control": "no-store" } });
}

async function parseBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return reply(422, "invalid");
  const buffer = new Uint8Array(maxBody);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > maxBody) {
        void reader.cancel().catch(() => {});
        return reply(413, "invalid");
      }
      buffer.set(value, length);
      length += value.length;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
  } catch {
    return reply(422, "invalid");
  }
}

export function bookingIntake(site) {
  const buckets = new Map();
  return async ({ request, clientAddress }) => {
    const cfg = intakeConfig(site);
    if (!cfg) return reply(404, "unavailable");
    if (request.headers.get("origin") !== cfg.origin) return reply(403, "forbidden");
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
      return reply(415, "invalid");

    const now = Date.now();
    const keys = [cfg.venue, cfg.venue + ":" + (isIP(clientAddress) ? clientAddress : "unknown")];
    for (const [key, bucket] of buckets) if (bucket.until <= now) buckets.delete(key);
    if (keys.some((key, index) => (buckets.get(key)?.count ?? 0) >= (index ? 5 : 60)))
      return reply(429, "rate_limited");
    for (const key of keys) {
      const bucket = buckets.get(key) ?? { count: 0, until: now + 60_000 };
      bucket.count++;
      buckets.set(key, bucket);
    }

    const data = await parseBody(request);
    if (data instanceof Response) return data;
    if (!data || Array.isArray(data) || typeof data !== "object") return reply(422, "invalid");
    const { company, consent, ...fields } = data;
    if (company !== "" || consent !== true) return reply(422, "invalid");
    try {
      const response = await fetch(cfg.api + "/internal/website-booking/" + cfg.venue, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + cfg.token },
        body: JSON.stringify(fields),
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      });
      const allowed = outcomes.get(response.status);
      if (allowed) {
        const { code } = await response.json();
        if (allowed.includes(code)) return reply(response.status, code);
      }
    } catch {
      // Upstream errors can contain submitted data.
    }
    return reply(503, "unavailable");
  };
}
