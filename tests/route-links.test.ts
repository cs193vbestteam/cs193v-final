import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ResultCard } from "@/components/ResultCard";
import type { StoredResult } from "@/lib/events";
import { MAX_STOPS, appleMapsRoute, describeStops, googleMapsRoute, unplacedRiders } from "@/lib/route-links";

/**
 * A driver's carpool route as links that open in Apple Maps or Google Maps
 * (src/lib/route-links.ts), and the Route window on the plan that offers them. Who is given a route at all is in
 * rides.test.ts.
 */

const ROUTE = {
  origin: { lat: 37.42, lng: -122.17 },
  stops: [
    { name: "Fay", at: { lat: 37.4443, lng: -122.161 } },
    { name: "Eli", at: { lat: 37.425, lng: -122.156 } },
  ],
};
const GOTTS = {
  name: "Gott's Palo Alto",
  address: "855 El Camino Real #65, Palo Alto, CA 94301, USA",
  location: { lat: 37.438, lng: -122.159 },
  googlePlaceId: "ChIJN1t_tDeuEmsRUsoyG83frY4",
};

describe("the route in Google Maps", () => {
  const q = new URL(googleMapsRoute(ROUTE, GOTTS)).searchParams;

  it("is an ordinary link, with no key: start, stops in order, the place, by car", () => {
    expect(googleMapsRoute(ROUTE, GOTTS).startsWith("https://www.google.com/maps/dir/?")).toBe(true);
    expect(q.get("api")).toBe("1");
    expect(q.has("key")).toBe(false);
    expect(q.get("travelmode")).toBe("driving");
    expect(q.get("origin")).toBe("37.420000,-122.170000");
    expect(q.get("waypoints")).toBe("37.444300,-122.161000|37.425000,-122.156000");
    expect(q.get("destination")).toBe("Gott's Palo Alto, 855 El Camino Real #65, Palo Alto, CA 94301, USA");
    expect(q.get("destination_place_id")).toBe(GOTTS.googlePlaceId);
  });

  it("starts from wherever the driver is when they gave no start", () => {
    expect(new URL(googleMapsRoute({ ...ROUTE, origin: null }, GOTTS)).searchParams.has("origin")).toBe(false);
  });

  it("goes by where the place is when it has no address, and leaves out an id that is not Google's", () => {
    const bare = new URL(
      googleMapsRoute(ROUTE, { name: "Somewhere", location: GOTTS.location, googlePlaceId: "wicker-park-001 x" }),
    ).searchParams;
    expect(bare.get("destination")).toBe("37.438000,-122.159000");
    expect(bare.has("destination_place_id")).toBe(false);
  });

  it("carries no more stops than the map app takes", () => {
    const many = {
      origin: null,
      stops: Array.from({ length: 12 }, (_, i) => ({ name: `R${i}`, at: { lat: 37 + i / 100, lng: -122 } })),
    };
    expect(new URL(googleMapsRoute(many, GOTTS)).searchParams.get("waypoints")!.split("|")).toHaveLength(MAX_STOPS);
  });
});

describe("the route in Apple Maps", () => {
  it("is a directions link with each stop as its own waypoint", () => {
    const url = new URL(appleMapsRoute(ROUTE, GOTTS));
    expect(url.origin + url.pathname).toBe("https://maps.apple.com/directions");
    expect(url.searchParams.get("source")).toBe("37.420000,-122.170000");
    expect(url.searchParams.getAll("waypoint")).toEqual(["37.444300,-122.161000", "37.425000,-122.156000"]);
    expect(url.searchParams.get("destination")).toBe(
      "Gott's Palo Alto, 855 El Camino Real #65, Palo Alto, CA 94301, USA",
    );
    expect(url.searchParams.get("mode")).toBe("driving");
  });
});

describe("a rider who gave no starting point", () => {
  const route = { origin: ROUTE.origin, stops: [ROUTE.stops[0], { name: "Jo", at: null }] };

  it("is named among the pickups, is not a stop on the map, and is pointed out", () => {
    expect(describeStops(route)).toBe("Fay, then Jo");
    expect(unplacedRiders(route)).toEqual(["Jo"]);
    expect(new URL(googleMapsRoute(route, GOTTS)).searchParams.get("waypoints")).toBe("37.444300,-122.161000");
    expect(new URL(appleMapsRoute(route, GOTTS)).searchParams.getAll("waypoint")).toHaveLength(1);
  });
});

describe("the driver's own window on the plan", () => {
  const result = {
    status: "agreed",
    engine: "optimizer",
    proposal: { restaurantId: "gotts", slot: "19:00" },
    options: [{ proposal: { restaurantId: "gotts", slot: "19:00" } }],
    places: { gotts: { name: "Gott's Palo Alto", cuisine: null, pricePerPerson: 30 } },
    rides: { cars: [{ driver: "Dana", riders: ["Fay", "Eli"], free: 0, ordered: true }], rideshares: [], noSeat: [] },
    participants: 3,
    cannotCome: 0,
    memberNames: [],
    rounds: [],
    finalists: [],
    reservations: [],
    conflicts: [],
    tally: null,
    concessionLevel: 0,
    leakedDims: 0,
    decidedAt: 0,
    detail: "full",
    roundCount: 0,
  } as unknown as StoredResult;
  const route = {
    apple: "https://maps.apple.com/directions?destination=x",
    google: "https://www.google.com/maps/dir/?api=1&destination=x",
    stops: ["Fay", "Eli"],
    unplaced: [] as string[],
  };
  const card = (extra: object = {}) =>
    renderToStaticMarkup(createElement(ResultCard, { result, date: "2026-12-05", ...extra }));
  /** The map window as it is in the page: closed until its button is pressed, with its contents in the markup. */
  const windowOf = (html: string) =>
    /<dialog[^>]*aria-label="(Your driving route|Open in Maps)".*?<\/dialog>/s.exec(html)?.[0] ?? "";
  const text = (html: string) =>
    html
      .replace(/<span class="sr-only">[^<]*<\/span>/g, "")
      .replace(/<\/(li|span|div|a|button|p)>/g, "|")
      .replace(/<[^>]+>/g, "")
      .replace(/<!-- -->/g, "")
      .replace(/&#x27;/g, "'");
  const withAddress = {
    ...result,
    places: {
      gotts: {
        ...result.places.gotts,
        address: "855 El Camino Real #65, Palo Alto, CA 94301, USA",
        mapsUrl: "https://maps.google.com/?cid=1",
      },
    },
  } as StoredResult;

  it("is the map button beside the plan, which for a driver says it is their route", () => {
    const html = card({ route });
    const beside = html.slice(html.indexOf('class="plan-hero-actions"'), html.indexOf('class="plan-hero-how"'));
    expect(/<button[^>]*data-testid="plan-map"[^>]*>Your driving route<\/button>/.test(beside)).toBe(true);
    // Everyone else has the same button, for the place alone.
    const others = renderToStaticMarkup(createElement(ResultCard, { result: withAddress }));
    expect(/<button[^>]*data-testid="plan-map"[^>]*>Open in Maps<\/button>/.test(others)).toBe(true);
    // The list of who rides with whom is text only.
    const rides = html.slice(html.indexOf('data-testid="rides"'), html.indexOf('class="plan-hero-actions"'));
    expect(rides).toContain("Dana drives Fay and Eli, picking up Fay first.");
    expect(rides).not.toContain("<button");
  });

  it("opens, for the driver, their drive stop by stop, ending at the place and its time", () => {
    const shown = text(windowOf(card({ route })));
    expect(shown).toContain("Your driving route|Close|");
    expect(shown).toContain("Pick up Fay|Pick up Eli|Gott's Palo Alto, 7:00 PM|");
    expect(shown).toContain("Only you see this: it has where your riders start.");
  });

  it("offers the driver the two map apps with the pickups, opening outside without handing over this page", () => {
    const html = windowOf(card({ route }));
    expect(html).toContain('href="https://maps.apple.com/directions?destination=x"');
    expect(html).toContain('href="https://www.google.com/maps/dir/?api=1&amp;destination=x"');
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(2);
    expect(text(html)).toContain("Apple Maps|Google Maps|");
  });

  it("gives everyone else the place in either map app, with no pickups and nobody's starting point", () => {
    const html = windowOf(renderToStaticMarkup(createElement(ResultCard, { result: withAddress })));
    expect(text(html)).toContain("Gott's Palo Alto on the map.|");
    expect(text(html)).toContain("Apple Maps|Google Maps|");
    expect(html).not.toContain('data-testid="your-drive"');
    const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    expect(links).toHaveLength(2);
    const apple = new URL(links[0]);
    expect(apple.origin + apple.pathname).toBe("https://maps.apple.com/directions");
    expect(apple.searchParams.get("destination")).toBe(
      "Gott's Palo Alto, 855 El Camino Real #65, Palo Alto, CA 94301, USA",
    );
    expect(apple.searchParams.has("source")).toBe(false);
    expect(apple.searchParams.has("waypoint")).toBe(false);
    // Google's own page for the place, where its hours, photos and "Reserve a table" are.
    expect(links[1]).toBe("https://maps.google.com/?cid=1");
  });

  it("has no map button where there is nowhere on the map to go, or on a plan that is out of date", () => {
    // This made-up place has no address and no map link.
    expect(card()).not.toContain('data-testid="plan-map"');
    expect(card({ route, stale: "changed" })).not.toContain('data-testid="plan-map"');
    expect(card({ route: null })).not.toContain('data-testid="your-drive"');
  });

  it("says, on their own step, when a rider gave no starting point", () => {
    const shown = text(windowOf(card({ route: { ...route, stops: ["Fay", "Jo"], unplaced: ["Jo"] } })));
    expect(shown).toContain("Pick up Fay|Pick up Jo (no starting point given: ask where to meet)||");
  });
});
