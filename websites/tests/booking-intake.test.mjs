import assert from "node:assert/strict";
import { test } from "node:test";
import { bookingIntake } from "../shared/guest/booking-intake.mjs";

const origin = "https://test.bar.example";
const token = "b".repeat(40);
const request = (body, headers = {}, ip = "192.0.2.1") => ({
  request: new Request(origin + "/api/booking-request", {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }),
  clientAddress: ip,
});

test("intake rejects untrusted submissions and forwards only on the configured route", async (t) => {
  const keys = {
    PUBLIC_STAGING: "true",
    WEBSITE_SITE_INTAKE_MODE: "synthetic",
    WEBSITE_INTAKE_ORIGIN: origin,
    WEBSITE_INTAKE_API: "http://api:8000",
    WEBSITE_INTAKE_TOKEN: token,
  };
  for (const [key, value] of Object.entries(keys)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  const intakes = { bar: bookingIntake("bar"), italia: bookingIntake("italia") };
  const payload = { consent: true, company: "", id: "synthetic-id" };
  let path;
  let upstream;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "http://api:8000/internal/website-booking/" + path);
    assert.equal(opts.headers.Authorization, "Bearer " + token);
    assert.deepEqual(JSON.parse(opts.body), { id: "synthetic-id" });
    if (!upstream) throw new Error("offline");
    return Response.json({ code: "accepted" }, { status: 201 });
  });
  assert.equal((await intakes.bar(request(payload, { origin: "https://elsewhere.example" }))).status, 403);
  assert.equal((await intakes.bar(request({ ...payload, company: "filled" }))).status, 422);
  assert.equal((await intakes.bar(request({ ...payload, name: "x".repeat(8192) }))).status, 413);
  path = "beer-bar";
  assert.equal((await intakes.bar(request(payload))).status, 503);
  upstream = true;
  assert.equal((await intakes.bar(request(payload))).status, 201);
  assert.equal((await intakes.bar(request(payload))).status, 201);
  assert.equal((await intakes.bar(request(payload))).status, 429);
  path = "restaurant";
  assert.equal((await intakes.italia(request(payload))).status, 201);
  delete process.env.WEBSITE_SITE_INTAKE_MODE;
  assert.equal((await intakes.italia(request(payload))).status, 404);
});
