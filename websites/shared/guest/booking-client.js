export async function sendBooking(fields, id, signal) {
  const response = await fetch("/api/booking-request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id, date: fields.date, time: fields.time, count: Number(fields.guests),
      name: fields.name, phone: fields.phone, comment: fields.comment,
      consent: fields.consent, company: fields.company,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  const { code } = await response.json();
  if (response.status === 201 && code === "accepted") return 3;
  if (response.status === 409 && code === "duplicate") return 6;
  if (response.status === 409 && code === "duplicate_changed") return 8;
  if (response.status === 409 && code === "uuid_conflict") return 9;
  if ([409, 422].includes(response.status) && code === "slot_unavailable") return 7;
  if (response.status === 422) return 10;
  if (response.status === 429) return 11;
  return 4;
}
