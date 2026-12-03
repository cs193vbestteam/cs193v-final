import "server-only";
import type { LatLng, TravelMode } from "./geo";
import { hit, LIMITS, rateKey } from "./ratelimit";

/**
 * Real trip times and distances from Google (Routes API, Compute Route Matrix): one person's start
 * to each place on a plan's list, by their way of travelling, the same figures Google Maps shows.
 *
 * Every element is billed, so a person's answer is kept for a few hours on this server, each
 * person may ask a limited number of times an hour, and the whole app a limited number in 30
 * days. When any of that says no, or Google does, nothing is said: an estimate is not shown in
 * place of Google's figure.
 */

export type RouteLeg = { seconds: number; meters: number };

const GOOGLE_MODE: Record<TravelMode, string> = {
  drive: "DRIVE",
  rideshare: "DRIVE",
  walk: "WALK",
  bike: "BICYCLE",
  transit: "TRANSIT",
};

/** How long an answer is kept: places and start points do not move within an evening. */
const KEEP_MS = 6 * 60 * 60 * 1000;
const kept = new Map<string, { at: number; legs: (RouteLeg | null)[] }>();

const point = (p: LatLng) => ({ waypoint: { location: { latLng: { latitude: p.lat, longitude: p.lng } } } });

/** "1234s" as Google writes a duration. */
const seconds = (d: unknown) => (typeof d === "string" && /^\d+(\.\d+)?s$/.test(d) ? Number(d.slice(0, -1)) : null);

/**
 * The trip from `from` to each of `to`, in the same order; null for one Google has no route for.
 * Null altogether when it cannot be asked (no key, a cap reached, Google failing).
 */
export async function routeMatrix(
  userId: string,
  from: LatLng,
  to: LatLng[],
  mode: TravelMode,
  key = process.env.GOOGLE_PLACES_API_KEY,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<(RouteLeg | null)[] | null> {
  if (!key || to.length === 0) return null;
  const cacheKey = JSON.stringify([userId, from, to, mode]);
  const hitKept = kept.get(cacheKey);
  if (hitKept && now - hitKept.at < KEEP_MS) return hitKept.legs;
  if (!(await hit(rateKey.routes(userId), LIMITS.routesPerUser)).allowed) return null;
  if (!(await hit(rateKey.routesApp(), LIMITS.routesPerApp)).allowed) return null;
  try {
    const res = await fetcher("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "originIndex,destinationIndex,duration,distanceMeters,condition",
      },
      body: JSON.stringify({ origins: [point(from)], destinations: to.map(point), travelMode: GOOGLE_MODE[mode] }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const elements = (await res.json()) as {
      destinationIndex?: number;
      duration?: string;
      distanceMeters?: number;
      condition?: string;
    }[];
    if (!Array.isArray(elements)) return null;
    const legs: (RouteLeg | null)[] = to.map(() => null);
    for (const e of elements) {
      const s = seconds(e.duration);
      const i = e.destinationIndex ?? 0;
      if (e.condition !== "ROUTE_EXISTS" || s === null || i < 0 || i >= to.length) continue;
      legs[i] = { seconds: s, meters: typeof e.distanceMeters === "number" ? e.distanceMeters : 0 };
    }
    kept.set(cacheKey, { at: now, legs });
    return legs;
  } catch {
    return null;
  }
}

/** For tests: forget every kept answer. */
export function forgetRoutes(): void {
  kept.clear();
}
