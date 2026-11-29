/**
 * The messages a member can drop into the group chat. Both are built only from what every
 * member of the plan already sees on the page: the title, the chosen place, its address and
 * time, and how many people are done. Never a constraint, a verdict or a name.
 */

export function resultMessage(o: {
  title: string;
  place: string;
  address?: string;
  when: string;
  url: string;
}): string {
  // The decision comes first and the link opens it. The other options are on the page, not in the message.
  const where = o.address ? `${o.place}, ${o.address}` : o.place;
  return `${o.title} is settled: ${o.when} · ${where}. View the settled plan: ${o.url}`;
}

export function nudgeMessage(o: { title: string; ready: number; members: number; url: string }): string {
  return `${o.title}: ${o.ready} of ${o.members} of us are done. Tell your assistant what works for you, it takes a minute: ${o.url}`;
}

/**
 * Directions to the chosen place in Google Maps, from wherever the person is: Maps takes the
 * device's own location as the start when none is given. The form is Google's Maps URLs one
 * (developers.google.com/maps/documentation/urls/get-started, read 2026-11-28). The link holds
 * the place's public name and address and nothing else.
 */
export function directionsUrl(place: string, address?: string): string {
  const destination = address ? `${place}, ${address}` : place;
  return `https://www.google.com/maps/dir/?${new URLSearchParams({ api: "1", destination })}`;
}
