import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests } from "@/lib/db";
import { hit, LIMITS, rateKey } from "@/lib/ratelimit";
import { forgetRoutes, routeMatrix } from "@/lib/routes";

/** One person's trips to a plan's places, from Google's Routes API: Google's figures or nothing. */

const STANFORD = { lat: 37.4275, lng: -122.1697 };
const SF = { lat: 37.7694, lng: -122.4038 };
const PALO_ALTO = { lat: 37.4419, lng: -122.1699 };

function google(elements: unknown, ok = true) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(elements), { status: ok ? 200 : 403 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

beforeEach(async () => {
  await resetDbForTests();
  forgetRoutes();
});

describe("routeMatrix", () => {
  it("asks Google once for every place, by the person's way of travelling, and reads its answer", async () => {
    const { fetcher, calls } = google([
      { originIndex: 0, destinationIndex: 1, duration: "180s", distanceMeters: 1600, condition: "ROUTE_EXISTS" },
      { originIndex: 0, destinationIndex: 0, duration: "2830s", distanceMeters: 53900, condition: "ROUTE_EXISTS" },
    ]);
    const legs = await routeMatrix("u1", STANFORD, [SF, PALO_ALTO], "walk", "SECRET", fetcher);
    expect(legs).toEqual([
      { seconds: 2830, meters: 53900 },
      { seconds: 180, meters: 1600 },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.travelMode).toBe("WALK");
    expect(body.destinations).toHaveLength(2);
    expect((calls[0].init.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("SECRET");
  });

  it("keeps the answer, so the page loading again asks nothing", async () => {
    const { fetcher, calls } = google([
      { destinationIndex: 0, duration: "60s", distanceMeters: 1, condition: "ROUTE_EXISTS" },
    ]);
    await routeMatrix("u1", STANFORD, [SF], "drive", "SECRET", fetcher);
    await routeMatrix("u1", STANFORD, [SF], "drive", "SECRET", fetcher);
    expect(calls).toHaveLength(1);
  });

  it("leaves out a place with no route, and says nothing when it cannot ask or Google fails", async () => {
    const none = google([{ destinationIndex: 0, condition: "ROUTE_NOT_FOUND" }]);
    expect(await routeMatrix("u1", STANFORD, [SF], "transit", "SECRET", none.fetcher)).toEqual([null]);
    expect(await routeMatrix("u2", STANFORD, [SF], "drive", undefined, none.fetcher)).toBeNull();
    expect(await routeMatrix("u3", STANFORD, [SF], "drive", "SECRET", google({}, false).fetcher)).toBeNull();
  });

  it("stops once the app has used its month of lookups, before asking Google", async () => {
    for (let i = 0; i < LIMITS.routesPerApp.max; i++) await hit(rateKey.routesApp(), LIMITS.routesPerApp);
    const { fetcher, calls } = google([]);
    expect(await routeMatrix("u4", STANFORD, [SF], "drive", "SECRET", fetcher)).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
