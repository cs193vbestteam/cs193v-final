import { haversineKm, type LatLng } from "./geo";
import { MODE_WORDS } from "./member-state";
import { personTravelMin } from "./optimizer-handoff";
import type { PersonPreferences } from "./optimizer-input";
import type { Place } from "./restaurants";
import type { Trip } from "./trip";

/** Streets run about 1.3 times the straight line (geo.ts), so that is the distance someone travels. */
const ROAD_FACTOR = 1.3;
const KM_PER_MILE = 1.609344;

/**
 * How long, and about how far, the trip to a place is for this person: from their own start point
 * (or the plan's location when they gave none) by their own way of travelling (by car when they
 * did not say), the same figure the optimizer used. It is said even when it is over what they
 * asked: a limit is weighed, not guaranteed, and a person who gave one should see what they got
 * rather than find out on the way there. Null when the place cannot be measured to.
 */
export function myTrip(
  prefs: PersonPreferences,
  startPoint: LatLng | null,
  place: Pick<Place, "location" | "travelMin">,
  center: LatLng | null,
): Trip | null {
  const from = startPoint ?? center;
  if (!place.location || !from) return null;
  return {
    minutes: personTravelMin(prefs, startPoint, place, center),
    miles: Math.round(((haversineKm(from, place.location) * ROAD_FACTOR) / KM_PER_MILE) * 10) / 10,
    how: MODE_WORDS[prefs.travel?.mode ?? "drive"],
  };
}
