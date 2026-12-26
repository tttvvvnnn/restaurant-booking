/** Keep legacy entries visible and evaluate published schedules at request time. */
export function visibleNews(entries, now = Date.now()) {
  return entries?.filter(({ startsAt, endsAt }) =>
    (!startsAt || Date.parse(startsAt) <= now) &&
    (!endsAt || now < Date.parse(endsAt))
  );
}
