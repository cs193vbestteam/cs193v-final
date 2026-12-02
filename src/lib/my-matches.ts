import type { LatLng } from "./geo";
import { MODE_WORDS } from "./member-state";
import { personTravelMin } from "./optimizer-handoff";
import type { PersonPreferences } from "./optimizer-input";
import type { Place } from "./restaurants";

/**
 * How long the trip to the chosen place is for this person, as the plan's "Time to get there"
 * fact: from their own start point by their own way of travelling, the same figure the optimizer
 * used. Said only when they told us something about travel and the place can be measured to. It
 * is said even when it is over what they asked: a limit is weighed, not guaranteed, and a person
 * who gave one should see what they got rather than find out on the way there.
 */
export function myTrip(
  prefs: PersonPreferences,
  startPoint: (LatLng & { label: string }) | null,
  place: Pick<Place, "location" | "travelMin">,
  center: LatLng | null,
): string | null {
  if (!prefs.travel && !startPoint) return null;
  if (!place.location || !(startPoint ?? center)) return null;
  const minutes = personTravelMin(prefs, startPoint, place, center);
  return `${minutes} min ${MODE_WORDS[prefs.travel?.mode ?? "drive"]}`;
}
