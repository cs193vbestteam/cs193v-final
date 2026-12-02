import { describe, expect, it } from "vitest";
import { myTrip } from "@/lib/my-matches";
import { tripMiles, tripTime } from "@/lib/trip";
import type { PersonPreferences } from "@/lib/optimizer-input";
import { summarizePlaces } from "@/lib/pool";
import { RESTAURANTS, type Place } from "@/lib/restaurants";

/**
 * The plan tells each person, and only them, how long their own trip there is. Everyone also sees
 * a few public facts about the place. Nothing here names anyone else's wish.
 */

const place = (extra: Partial<Place> = {}): Place => ({
  ...RESTAURANTS[0],
  id: "p1",
  name: "Rangoon Ruby",
  cuisine: null,
  types: ["burmese_restaurant", "restaurant"],
  primaryType: "burmese_restaurant",
  style: ["casual"],
  price: { low: 20, high: 30 },
  features: { outdoor: true, kids: true, reservable: false, alcohol: null, well_rated: true },
  ...extra,
});

describe("what everyone sees about the place", () => {
  it("is a few things Google says it has, the same for every viewer", () => {
    const summary = summarizePlaces([place()], ["p1"]).p1;
    expect(summary.offers).toEqual(["outdoor seating", "good for children"]);
    expect(summary.kind).toBe("Burmese");
  });

  it("shows at most three, and nothing for a place Google says nothing about", () => {
    const all = place({
      features: { outdoor: true, wheelchair: true, kids: true, reservable: true, alcohol: true, dogs: true },
    });
    expect(summarizePlaces([all], ["p1"]).p1.offers).toEqual([
      "outdoor seating",
      "a step-free entrance",
      "good for children",
    ]);
    expect(summarizePlaces([place({ features: undefined })], ["p1"]).p1.offers).toBeUndefined();
    expect(summarizePlaces([place({ features: { outdoor: false, kids: null } })], ["p1"]).p1.offers).toBeUndefined();
  });
});

describe("the viewer's own trip", () => {
  const quad = { label: "Main Quad", lat: 37.4275, lng: -122.1697 };
  const place = { location: { lat: 37.4419, lng: -122.1699 }, travelMin: 5 };
  const centre = { lat: 37.44, lng: -122.16 };
  const walker = (maxMin: number) =>
    ({ version: 1, travel: { maxMin, mode: "walk", strength: "must" } }) as PersonPreferences;

  it("is said from their own start by their own way of travelling, with about how far", () => {
    const trip = myTrip(walker(40), quad, place, centre)!;
    expect(tripTime(trip)).toMatch(/^\d+ min on foot$/);
    // About 1.6 km as the crow flies, so a little over a mile and a quarter along the streets.
    expect(tripMiles(trip)).toBe("1.3 mi");
  });

  it("is measured from the plan's location when they gave no start, by car when they did not say", () => {
    expect(tripTime(myTrip(walker(40), null, place, centre)!)).toMatch(/^\d+ min on foot$/);
    expect(tripTime(myTrip({ version: 1 } as PersonPreferences, null, place, centre)!)).toMatch(/^\d+ min by car$/);
  });

  it("is said even when it is over what they asked, and left out for a place it cannot measure to", () => {
    expect(myTrip(walker(10), quad, place, centre)).toEqual(myTrip(walker(40), quad, place, centre));
    expect(myTrip(walker(40), quad, { travelMin: 5 }, centre)).toBeNull();
    expect(myTrip(walker(40), null, place, null)).toBeNull();
  });
});
