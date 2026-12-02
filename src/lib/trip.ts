import type { TravelMode } from "./geo";

/**
 * One person's own trip to a place, from Google's routes (routes.ts), as the page shows it. Plain
 * words only, so the list of options in the browser can use it without the code that asks Google.
 */

/** How long, about how far, and how they get there ("by car"). */
export type Trip = { minutes: number; miles: number; how: string };

const HOW: Record<TravelMode, string> = {
  walk: "on foot",
  bike: "by bike",
  drive: "by car",
  transit: "by transit",
  rideshare: "by Uber or Lyft",
};

/** Google's seconds and metres as the page says them. */
export function tripFromRoute(leg: { seconds: number; meters: number }, mode: TravelMode): Trip {
  return {
    minutes: Math.max(1, Math.round(leg.seconds / 60)),
    miles: Math.round((leg.meters / 1609.344) * 10) / 10,
    how: HOW[mode],
  };
}

/** "12 min by car", for the plan's "Time to get there". */
export const tripTime = (t: Trip) => `${t.minutes} min ${t.how}`;

/** "1.4 mi", never "0 mi". */
export const tripMiles = (t: Trip) => `${Math.max(0.1, t.miles).toFixed(1)} mi`;
