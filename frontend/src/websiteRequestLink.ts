const requestLink = /^request_(restaurant|beer-bar)_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})$/

export function websiteRequestLink(start: string) {
  const match = requestLink.exec(start)
  return match && match[0] === start
    ? { venueId: match[1], requestId: match[2].toLowerCase() }
    : undefined
}
