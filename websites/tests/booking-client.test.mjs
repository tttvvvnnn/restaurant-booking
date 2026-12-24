import assert from "node:assert/strict";
import { test } from "node:test";
import { sendBooking } from "../shared/guest/booking-client.js";

test("the browser distinguishes acceptance, duplicate, UUID conflict and unavailable slot", async (t) => {
  const fields = {
    date: "2035-01-01", time: "18:00", guests: "3", name: "Тест WEB-02",
    phone: "+70000000042", comment: "", company: "", consent: true,
  };
  const id = "b9c9b860-91c3-4342-98c1-f08f90b42249";
  const signal = new AbortController().signal;
  const outcomes = [
    [503, "unavailable", 4],
    [409, "duplicate", 6],
    [409, "duplicate_changed", 8],
    [409, "uuid_conflict", 9],
    [422, "slot_unavailable", 7],
    [201, "unexpected", 4],
    [201, "accepted", 3],
  ];
  let next;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "/api/booking-request");
    const payload = JSON.parse(opts.body);
    assert.equal(payload.id, id);
    assert.equal(payload.count, 3);
    return Response.json({ code: next[1] }, { status: next[0] });
  });
  for (next of outcomes) assert.equal(await sendBooking(fields, id, signal), next[2]);
});
