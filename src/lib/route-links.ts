import type { LatLng } from "./geo";

/**
 * A driver's route for a carpool, as links that open it in Apple Maps or Google Maps: from where
 * the driver starts, to each rider in pickup order, to the place.
 *
 * Neither needs an API or a key: both apps take an ordinary web address and work the route out
 * themselves when it is opened (Google's "Maps URLs", Apple's "unified Maps URLs"). So this is
 * also the first time anyone gets real roads here: the app's own distances are straight lines.
 *
 * The links hold riders' starting points, which nobody but the person themselves is otherwise
 * shown. They are made for the driver of that car and for no one else (optimizer-source.ts), and
 * a rider is told so when they are asked about rides.
 */

export type DriverRoute = {
  /** Where the driver starts. Null when they did not say: the map app then starts from where they are. */
  origin: LatLng | null;
  /** The riders in pickup order. `at` is null for a rider who gave no start: they are not a stop on the map. */
  stops: { name: string; at: LatLng | null }[];
};

export type RouteDestination = {
  name: string;
  address?: string;
  location?: LatLng;
  /** Google's own id for the place, when the place came from Google. */
  googlePlaceId?: string;
};

/** Google Maps takes three stops in a phone's browser and nine elsewhere; a link is built for the smaller number. */
export const MAX_STOPS = 9;

const point = (p: LatLng) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
/** What a place is called for a map app: its name and address, or failing that where it is. */
const placeText = (d: RouteDestination) =>
  d.address ? `${d.name}, ${d.address}` : d.location ? point(d.location) : d.name;

/** The route in Google Maps. Stops are separated by "|", as its Maps URLs ask. */
export function googleMapsRoute(route: DriverRoute, to: RouteDestination): string {
  const params = new URLSearchParams({ api: "1", travelmode: "driving", destination: placeText(to) });
  if (to.googlePlaceId && /^[A-Za-z0-9_-]{10,}$/.test(to.googlePlaceId))
    params.set("destination_place_id", to.googlePlaceId);
  if (route.origin) params.set("origin", point(route.origin));
  const stops = route.stops.flatMap((s) => (s.at ? [point(s.at)] : [])).slice(0, MAX_STOPS);
  if (stops.length) params.set("waypoints", stops.join("|"));
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/** The route in Apple Maps. Each stop is its own `waypoint`. Stops need iOS 18.4 or macOS 15 and later. */
export function appleMapsRoute(route: DriverRoute, to: RouteDestination): string {
  const params = new URLSearchParams();
  if (route.origin) params.set("source", point(route.origin));
  params.set("destination", placeText(to));
  for (const s of route.stops.slice(0, MAX_STOPS)) if (s.at) params.append("waypoint", point(s.at));
  params.set("mode", "driving");
  return `https://maps.apple.com/directions?${params.toString()}`;
}

/** The pickups in words: "Fay, then Eli". */
export function describeStops(route: DriverRoute): string {
  return route.stops.map((s) => s.name).join(", then ");
}

/** Riders who gave no starting point, and so are not a stop on the map. */
export const unplacedRiders = (route: DriverRoute): string[] => route.stops.filter((s) => !s.at).map((s) => s.name);
