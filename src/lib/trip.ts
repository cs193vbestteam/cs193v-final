/**
 * One person's own trip to a place (my-matches.ts), as the page shows it. Plain words only, so the
 * list of options in the browser can use it without the code that works it out.
 */

/** How long, about how far, and how they get there ("by car"). */
export type Trip = { minutes: number; miles: number; how: string };

/** "12 min by car", for the plan's "Time to get there". */
export const tripTime = (t: Trip) => `${t.minutes} min ${t.how}`;

/** "1.4 mi", never "0 mi". */
export const tripMiles = (t: Trip) => `${Math.max(0.1, t.miles).toFixed(1)} mi`;
