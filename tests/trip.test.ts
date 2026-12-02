import { describe, expect, it } from "vitest";
import { tripFromRoute, tripMiles, tripTime } from "@/lib/trip";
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

describe("the viewer's own trip, as Google gives it", () => {
  it("is said in whole minutes and tenths of a mile, by how they travel", () => {
    const trip = tripFromRoute({ seconds: 47 * 60 + 10, meters: 53_900 }, "drive");
    expect(tripTime(trip)).toBe("47 min by car");
    expect(tripMiles(trip)).toBe("33.5 mi");
    expect(tripTime(tripFromRoute({ seconds: 20, meters: 30 }, "walk"))).toBe("1 min on foot");
    expect(tripMiles(tripFromRoute({ seconds: 20, meters: 30 }, "walk"))).toBe("0.1 mi");
  });
});
