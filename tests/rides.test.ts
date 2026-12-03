import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResultCard } from "@/components/ResultCard";
import { RIDE_NAMED, RIDE_QUESTIONS, RIDE_START_HINT, assistantTurn } from "@/lib/assistant";
import { TOOL, stateBlock } from "@/lib/assistant-prompt";
import { createUser } from "@/lib/auth";
import { encryptJson, scope } from "@/lib/crypto";
import { db, resetDbForTests } from "@/lib/db";
import { createEvent, getResult, joinEvent, myDriverRoute, runNegotiation, setReady } from "@/lib/events";
import type { ChatTurn } from "@/lib/extract";
import { OPENING_MESSAGE } from "@/lib/extract-rules";
import { travelMinutes, type TravelMode } from "@/lib/geo";
import { MAX_ASSISTANT_TURNS, describeState, emptyMemberState, rideStatus, type MemberState } from "@/lib/member-state";
import { assembleOptimizerInput } from "@/lib/optimizer-handoff";
import { PersonPreferencesSchema, type PersonPreferences } from "@/lib/optimizer-input";
import type { PlaceResult } from "@/lib/places";
import { WIDE_RADIUS_M } from "@/lib/pool-extend";
import { refreshPool } from "@/lib/pool-refresh";
import type { Restaurant } from "@/lib/restaurants";
import {
  RIDESHARE_SIZE,
  describeRides,
  effectiveModes,
  everyoneRides,
  hasRides,
  planRides,
  relabel,
  type RideAnswer,
  type RidePerson,
} from "@/lib/rides";
import { upcomingSaturday } from "./fixtures/plan-date";

/**
 * Carpools and shared Ubers (src/lib/rides.ts): who rides with whom, what that changes for the
 * optimizer and the search for places, how the assistant asks, and what the plan shows.
 */

const QUAD = { lat: 37.4275, lng: -122.1697 };
const NEAR_QUAD = { lat: 37.429, lng: -122.168 };
const DOWNTOWN = { lat: 37.4443, lng: -122.1598 };
const SAN_JOSE = { lat: 37.3382, lng: -121.8863 };

const person = (
  id: string,
  mode: TravelMode | null,
  ride?: RideAnswer,
  start: { lat: number; lng: number } | null = null,
): RidePerson => ({ id, mode, ride, start });

describe("who rides with whom", () => {
  it("gives seats first to the people who would walk or bike, then transit, then Uber", () => {
    const rides = planRides([
      person("uber", "rideshare", { accepts: true }),
      person("bus", "transit", { accepts: true }),
      person("driver", "drive", { seats: 2 }),
      person("walker", "walk", { accepts: true }),
      person("biker", "bike", { accepts: true }),
    ]);
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["walker", "biker"], free: 0 }]);
    // The one on the bus wanted a ride and travels as they said; the one who would Uber still does.
    expect(rides.noSeat).toEqual(["bus"]);
    expect(rides.rideshares).toEqual([["uber"]]);
  });

  it("puts a rider with the driver who starts nearest, while that driver has room", () => {
    const rides = planRides([
      person("far-driver", "drive", { seats: 3 }, DOWNTOWN),
      person("near-driver", "drive", { seats: 1 }, QUAD),
      person("a", "walk", { accepts: true }, NEAR_QUAD),
      person("b", "walk", { accepts: true }, NEAR_QUAD),
    ]);
    expect(rides.cars).toEqual([
      { driver: "far-driver", riders: ["b"], free: 2 },
      { driver: "near-driver", riders: ["a"], free: 0 },
    ]);
  });

  it("gives no seat in a car that could not collect them within twenty minutes, and tries the next person", () => {
    const rides = planRides([
      // San Jose is about an hour from the Quad at town speed.
      person("far-driver", "drive", { seats: 3 }, SAN_JOSE),
      person("near-driver", "drive", { seats: 1 }, QUAD),
      person("a", "walk", { accepts: true }, NEAR_QUAD),
      person("b", "walk", { accepts: true }, NEAR_QUAD),
      // Gave no start, so there is nothing to measure: the far car's seat is theirs.
      person("c", "transit", { accepts: true }),
    ]);
    expect(rides.cars).toEqual([
      { driver: "far-driver", riders: ["c"], free: 2 },
      { driver: "near-driver", riders: ["a"], free: 0 },
    ]);
    expect(rides.noSeat).toEqual(["b"]);
  });

  it("takes someone who gave no start to be at the plan's location, before the place is chosen too", () => {
    const people = [
      person("far-driver", "drive", { seats: 3 }, SAN_JOSE),
      person("no-start", "walk", { accepts: true }),
    ];
    // With the plan at the Quad, the car from San Jose could not collect them in time: no seat
    // now, as there will be none once the place is chosen.
    expect(planRides(people, { center: QUAD }).noSeat).toEqual(["no-start"]);
    expect(planRides(people, { place: DOWNTOWN, center: QUAD }).noSeat).toEqual(["no-start"]);
    expect(everyoneRides(people, QUAD)).toBe(false);
    // A driver who gave no start is at the plan's location as well, and takes them.
    const local = [person("driver", "drive", { seats: 1 }), person("far-driver", "drive", { seats: 1 }, SAN_JOSE)];
    expect(planRides([...local, people[1]], { center: QUAD }).cars[0].riders).toEqual(["no-start"]);
  });

  it("without start points, fills the car with the most seats left", () => {
    const rides = planRides([
      person("small", "drive", { seats: 1 }),
      person("big", "drive", { seats: 3 }),
      person("a", "walk", { accepts: true }),
    ]);
    expect(rides.cars.find((c) => c.driver === "big")!.riders).toEqual(["a"]);
  });

  it("only seats people who said they would take a ride, and never a driver", () => {
    const rides = planRides([
      person("driver", "drive", { seats: 4 }),
      person("other-driver", "drive", { seats: 0 }),
      person("no-thanks", "walk", { accepts: false }),
      person("silent", "walk"),
    ]);
    expect(rides.cars).toEqual([{ driver: "driver", riders: [], free: 4 }]);
    expect(rides.noSeat).toEqual([]);
  });

  it("groups the people left on Uber or Lyft by where they start, four to a car", () => {
    const campus = ["c1", "c2", "c3", "c4", "c5"].map((id) => person(id, "rideshare", { accepts: true }, QUAD));
    const rides = planRides([
      ...campus,
      person("downtown", "rideshare", { accepts: false }, DOWNTOWN),
      person("san-jose", "rideshare", { accepts: true }, SAN_JOSE),
      person("unplaced", "rideshare", { accepts: true }),
    ]);
    expect(RIDESHARE_SIZE).toBe(4);
    expect(rides.rideshares).toEqual([
      ["c1", "c2", "c3", "c4"],
      // The fifth from campus shares with the one a couple of kilometres away; whoever gave no start joins the emptiest car.
      ["c5", "downtown"],
      ["san-jose", "unplaced"],
    ]);
    expect(rides.cars).toEqual([]);
  });

  it("leaves out of a shared Uber someone who never answered about rides", () => {
    expect(planRides([person("a", "rideshare"), person("b", "rideshare", { accepts: true })]).rideshares).toEqual([
      ["b"],
    ]);
  });

  it("gives the same rides however the same people are listed after the drivers", () => {
    const people = [
      person("driver", "drive", { seats: 1 }, QUAD),
      person("walker", "walk", { accepts: true }, DOWNTOWN),
      person("uber", "rideshare", { accepts: true }, QUAD),
    ];
    const swapped = [people[0], people[2], people[1]];
    expect(planRides(swapped).cars).toEqual(planRides(people).cars);
  });

  it("knows how each person really travels, and when the whole group is in a car", () => {
    const people = [
      person("driver", "drive", { seats: 1 }),
      person("walker", "walk", { accepts: true }),
      person("uber", "rideshare", { accepts: true }),
    ];
    expect(effectiveModes(people)).toEqual(["drive", "drive", "rideshare"]);
    expect(everyoneRides(people)).toBe(true);
    expect(everyoneRides([...people, person("second-walker", "walk", { accepts: true })])).toBe(false);
    expect(everyoneRides([])).toBe(false);
  });

  it("takes someone who said neither where they start nor how they travel to be able to go anywhere", () => {
    // They see to their own way there, so they do not hold the group to walking distance.
    expect(everyoneRides([person("a", null), person("b", "drive")])).toBe(true);
    // Saying where they start, or that they walk, is saying something: then they count as on foot.
    expect(everyoneRides([person("a", null, undefined, QUAD), person("b", "drive")])).toBe(false);
    expect(everyoneRides([person("a", "walk"), person("b", "drive")])).toBe(false);
    // Somebody has to be in a car: a group that said nothing at all is not sent further out.
    expect(everyoneRides([person("a", null), person("b", null)])).toBe(false);
    // Having said yes to a ride, they are still picked up from the plan's location.
    const rides = planRides([person("a", null, { accepts: true }), person("b", "drive", { seats: 1 })], {
      center: QUAD,
    });
    expect(rides.cars).toEqual([{ driver: "b", riders: ["a"], free: 0 }]);
  });

  it("is said in sentences, by name", () => {
    const rides = relabel(
      planRides([
        person("p1", "drive", { seats: 3 }),
        person("p2", "walk", { accepts: true }),
        person("p3", "bike", { accepts: true }),
        person("p4", "rideshare", { accepts: false }, QUAD),
        person("p5", "rideshare", { accepts: false }, QUAD),
        person("p6", "drive", { seats: 1 }),
      ]),
      (id) => ({ p1: "Sam", p2: "Alex", p3: "Jo", p4: "Pat", p5: "Lee", p6: "Kim" })[id],
    );
    expect(describeRides(rides)).toEqual([
      "Sam drives Alex and Jo (1 seat free).",
      "Kim is driving (1 seat free).",
      "Pat and Lee share an Uber or Lyft.",
    ]);
    expect(describeRides({ cars: [], rideshares: [["Pat"]], noSeat: ["Alex", "Jo"] })).toEqual([
      "Pat takes an Uber or Lyft.",
      "No seat yet for Alex and Jo, who would take a ride.",
    ]);
    expect(hasRides(rides)).toBe(true);
    expect(hasRides(planRides([person("a", "walk"), person("b", "drive")]))).toBe(false);
  });
});

describe("who rides with whom, once the place is chosen", () => {
  // Everyone on one north-south line, so the distances can be read off: the place is to the north.
  const at = (lat: number) => ({ lat, lng: -122.16 });
  const PLACE = at(37.5);
  const to = { place: PLACE, center: at(37.45) };

  it("puts a rider with the driver who passes them, not the one who merely starts nearest", () => {
    const people = [
      person("dana", "drive", { seats: 1 }, at(37.44)),
      person("sam", "drive", { seats: 1 }, at(37.4)),
      // Nearest to Dana, but south of her: she would drive away from the place and back.
      person("eli", "walk", { accepts: true }, at(37.43)),
      // North of Dana, on her way.
      person("fay", "walk", { accepts: true }, at(37.46)),
    ];
    // Before the place is known, each takes the nearest car with a seat.
    expect(planRides(people).cars).toEqual([
      { driver: "dana", riders: ["eli"], free: 0 },
      { driver: "sam", riders: ["fay"], free: 0 },
    ]);
    // For the place, Sam picks Eli up on the way and Dana picks up Fay: nobody drives an extra metre.
    expect(planRides(people, to).cars).toEqual([
      { driver: "dana", riders: ["fay"], free: 0 },
      { driver: "sam", riders: ["eli"], free: 0 },
    ]);
  });

  it("lists a car's riders in the order they are picked up, and says who is first", () => {
    const rides = planRides(
      [
        person("driver", "drive", { seats: 3 }, at(37.4)),
        person("far", "walk", { accepts: true }, at(37.47)),
        person("near", "bike", { accepts: true }, at(37.43)),
      ],
      to,
    );
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["near", "far"], free: 1, ordered: true }]);
    const names = { driver: "Dana", far: "Fay", near: "Eli" } as Record<string, string>;
    expect(describeRides(relabel(rides, (id) => names[id]))).toEqual([
      "Dana drives Eli and Fay, picking up Eli first (1 seat free).",
    ]);
  });

  it("fills one car rather than sending two out of their way", () => {
    const rides = planRides(
      [
        person("on-the-way", "drive", { seats: 2 }, at(37.4)),
        person("off-to-the-side", "drive", { seats: 2 }, { lat: 37.45, lng: -122.0 }),
        person("a", "walk", { accepts: true }, at(37.42)),
        person("b", "walk", { accepts: true }, at(37.44)),
      ],
      to,
    );
    expect(rides.cars).toEqual([
      { driver: "on-the-way", riders: ["a", "b"], free: 0, ordered: true },
      { driver: "off-to-the-side", riders: [], free: 2 },
    ]);
  });

  it("gives no seat to a walker who is nearly there, and passes it to the next person waiting", () => {
    const people = [
      // Near enough to have either of them in the car within twenty minutes.
      person("driver", "drive", { seats: 1 }, at(37.44)),
      person("next-door", "walk", { accepts: true }, at(37.499)),
      person("bus", "transit", { accepts: true }, at(37.42)),
    ];
    // Before the place is known the walker is first in line.
    expect(planRides(people).cars[0].riders).toEqual(["next-door"]);
    expect(planRides(people).noSeat).toEqual(["bus"]);
    const rides = planRides(people, to);
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["bus"], free: 0 }]);
    // Walking over is not being left without a seat.
    expect(rides.noSeat).toEqual([]);
  });

  it("does not send a driver across town: people too far to fetch come their own way", () => {
    // The driver is 5 km south of the place; these three are 17 km further south still.
    const far = at(37.3);
    const rides = planRides(
      [
        person("driver", "drive", { seats: 3 }, at(37.455)),
        person("uber-1", "rideshare", { accepts: true }, far),
        person("uber-2", "rideshare", { accepts: true }, far),
        person("far-walker", "walk", { accepts: true }, far),
        // A kilometre and a half behind the driver: about three there and back, which is not too far.
        person("near-walker", "walk", { accepts: true }, at(37.441)),
      ],
      to,
    );
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["near-walker"], free: 2 }]);
    // The two who said they would Uber share one; the walker is told there is no seat.
    expect(rides.rideshares).toEqual([["uber-1", "uber-2"]]);
    expect(rides.noSeat).toEqual(["far-walker"]);
  });

  it("seats a walker before someone who would otherwise Uber, even when the Uber rider is the easier pickup", () => {
    const rides = planRides(
      [
        person("driver", "drive", { seats: 1 }, at(37.4)),
        // On the driver's way.
        person("uber", "rideshare", { accepts: true }, at(37.45)),
        // A kilometre and a half behind the driver.
        person("walker", "walk", { accepts: true }, at(37.386)),
      ],
      to,
    );
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["walker"], free: 0 }]);
    expect(rides.rideshares).toEqual([["uber"]]);
  });

  it("does not spend more than twenty minutes collecting someone, however long their walk", () => {
    // About 9 km from the driver: 22 minutes to reach, though the way round is under the
    // half hour a driver makes for one person and the walk would take hours.
    const walker = person("walker", "walk", { accepts: true }, { lat: 37.45, lng: -122.075 });
    const rides = planRides([person("driver", "drive", { seats: 3 }, at(37.4)), walker], to);
    expect(rides.cars).toEqual([{ driver: "driver", riders: [], free: 3 }]);
    expect(rides.noSeat).toEqual(["walker"]);
    // A driver who starts due west of them, 7.5 km away, has them in the car in 18.
    const closer = planRides([person("driver", "drive", { seats: 3 }, at(37.45)), walker], to);
    expect(closer.cars).toEqual([{ driver: "driver", riders: ["walker"], free: 2 }]);
  });

  it("counts the twenty minutes for the whole car: two pickups that each fit may not fit together", () => {
    // Each is about 5 km from the driver, 12 minutes; they are 7 km from each other, so the
    // second pickup would come 29 minutes after setting off.
    const west = person("west", "walk", { accepts: true }, { lat: 37.43, lng: -122.2 });
    const east = person("east", "walk", { accepts: true }, { lat: 37.43, lng: -122.12 });
    const driver = person("driver", "drive", { seats: 3 }, at(37.4));
    expect(planRides([driver, west], to).cars[0].riders).toEqual(["west"]);
    expect(planRides([driver, east], to).cars[0].riders).toEqual(["east"]);
    const rides = planRides([driver, west, east], to);
    expect(rides.cars[0].riders).toHaveLength(1);
    expect(rides.cars[0].free).toBe(2);
    expect(rides.noSeat).toHaveLength(1);
    // A second car takes the other one.
    const two = planRides([driver, person("driver-2", "drive", { seats: 3 }, at(37.4)), west, east], to);
    expect(two.cars.flatMap((c) => c.riders).sort()).toEqual(["east", "west"]);
    expect(two.noSeat).toEqual([]);
    // Before the place is chosen the same limit holds.
    expect(planRides([driver, west, east]).cars[0].riders).toHaveLength(1);
  });

  it("goes a long way round for someone facing a long walk, with seats to spare", () => {
    // Four kilometres east of the place and five from the driver: an hour on foot, a quarter of an hour's detour.
    const rides = planRides(
      [
        person("driver", "drive", { seats: 3 }, at(37.487)),
        person("walker", "walk", { accepts: true }, { lat: 37.5, lng: -122.115 }),
      ],
      to,
    );
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["walker"], free: 2 }]);
  });

  it("does not go the same way round for someone whose Uber would come to their door", () => {
    const rides = planRides(
      [
        person("driver", "drive", { seats: 3 }, at(37.487)),
        person("uber", "rideshare", { accepts: true }, { lat: 37.5, lng: -122.115 }),
      ],
      to,
    );
    expect(rides.cars).toEqual([{ driver: "driver", riders: [], free: 3 }]);
    expect(rides.rideshares).toEqual([["uber"]]);
  });

  it("does not split two people who would share an Uber just to fill one seat", () => {
    const together = at(37.45);
    const people = [
      person("driver", "drive", { seats: 2 }, at(37.4)),
      person("walker", "walk", { accepts: true }, at(37.42)),
      person("uber-1", "rideshare", { accepts: true }, together),
      person("uber-2", "rideshare", { accepts: true }, together),
    ];
    const rides = planRides(people, to);
    // One seat is left after the walker. Taking one of the pair would leave the other to ride, and pay, alone.
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["walker"], free: 1 }]);
    expect(rides.rideshares).toEqual([["uber-1", "uber-2"]]);
    // With room for both, both ride and no Uber is needed.
    const roomy = planRides([person("driver", "drive", { seats: 3 }, at(37.4)), ...people.slice(1)], to);
    expect(roomy.cars[0].riders).toEqual(["walker", "uber-1", "uber-2"]);
    expect(roomy.rideshares).toEqual([]);
  });

  it("takes a lone Uber rider who is on the way: that is one Uber fewer", () => {
    const rides = planRides(
      [person("driver", "drive", { seats: 1 }, at(37.4)), person("uber", "rideshare", { accepts: true }, at(37.45))],
      to,
    );
    expect(rides.cars).toEqual([{ driver: "driver", riders: ["uber"], free: 0 }]);
    expect(rides.rideshares).toEqual([]);
  });

  it("takes someone who gave no start to be at the plan's location", () => {
    const people = [
      person("north", "drive", { seats: 1 }, at(37.46)),
      person("south", "drive", { seats: 1 }, at(37.4)),
      person("unplaced", "walk", { accepts: true }),
    ];
    // The plan's location (37.45) is on the southern driver's way and behind the northern one.
    expect(planRides(people, to).cars.find((c) => c.riders.length)!.driver).toBe("south");
    // With no location for the plan either, there is nothing to measure: the fuller car, as before.
    expect(planRides(people, { place: PLACE }).cars.find((c) => c.riders.length)!.driver).toBe("north");
  });

  it("is the same however the riders are listed", () => {
    const drivers = [person("d1", "drive", { seats: 2 }, at(37.4)), person("d2", "drive", { seats: 2 }, at(37.44))];
    const riders = [
      person("r1", "walk", { accepts: true }, at(37.41)),
      person("r2", "walk", { accepts: true }, at(37.45)),
      person("r3", "walk", { accepts: true }, at(37.47)),
    ];
    const pairs = (people: RidePerson[]) => planRides(people, to).cars.map((c) => [c.driver, ...c.riders].join(">"));
    expect(pairs([...drivers, ...riders])).toEqual(pairs([...drivers, riders[2], riders[0], riders[1]]));
  });

  it("still seats everyone in a group too large to try every arrangement", () => {
    const drivers = [0, 1, 2].map((i) => person(`d${i}`, "drive", { seats: 5 }, at(37.4 + i * 0.01)));
    const riders = Array.from({ length: 12 }, (_, i) =>
      // All along the drivers' way to the place, so nobody is too far to fetch.
      person(`r${i}`, "walk", { accepts: true }, at(37.425 + i * 0.005)),
    );
    const rides = planRides([...drivers, ...riders], to);
    expect(rides.cars.flatMap((c) => c.riders).sort()).toEqual(riders.map((r) => r.id).sort());
    for (const car of rides.cars) expect(car.riders.length + car.free).toBe(5);
    expect(rides.noSeat).toEqual([]);
  });
});

describe("what a ride changes for the optimizer", () => {
  const far: Restaurant = {
    id: "far",
    name: "Far Place",
    cuisine: "thai",
    pricePerPerson: 20,
    travelMin: 10,
    location: DOWNTOWN,
    spicy: false,
    vegetarianFriendly: true,
    seafoodHeavy: false,
    halal: false,
    open: ["18:00"],
  };
  const walker: PersonPreferences = { version: 1, travel: { maxMin: 15, mode: "walk", strength: "must" } };
  const driver: PersonPreferences = { version: 1, ride: { seats: 2 } };
  const minutes = (walkerPrefs: PersonPreferences) =>
    assembleOptimizerInput({
      date: "2026-12-05",
      location: "Stanford",
      restaurants: [far],
      members: [
        { prefs: driver, startPoint: QUAD, travelMode: "drive" },
        { prefs: walkerPrefs, startPoint: QUAD },
      ],
      center: QUAD,
    }).candidates[0].travelMin.p2;

  it("measures someone with a seat as a drive from their own start, not as the walk they said", () => {
    expect(minutes(walker)).toBe(travelMinutes(QUAD, DOWNTOWN, "walk"));
    expect(minutes({ ...walker, ride: { accepts: true } })).toBe(travelMinutes(QUAD, DOWNTOWN, "drive"));
    expect(travelMinutes(QUAD, DOWNTOWN, "walk")).toBeGreaterThan(15);
    expect(travelMinutes(QUAD, DOWNTOWN, "drive")).toBeLessThan(15);
  });

  it("counts an Uber or Lyft as a car with a wait", () => {
    expect(travelMinutes(QUAD, DOWNTOWN, "rideshare")).toBe(travelMinutes(QUAD, DOWNTOWN, "drive") + 5);
  });

  it("accepts the answer in a person's preferences, and nothing malformed", () => {
    const ok = (ride: unknown) => PersonPreferencesSchema.safeParse({ version: 1, ride }).success;
    expect(ok({ seats: 3 })).toBe(true);
    expect(ok({ seats: 0 })).toBe(true);
    expect(ok({ accepts: false })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ seats: 12 })).toBe(false);
    expect(ok({ seats: 1.5 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// The assistant's question
// ---------------------------------------------------------------------------------------

describe("the assistant asks everyone about rides, once", () => {
  /** Places on the map, so trips are measured per person and a ride can change them. */
  const POOL = [{ id: "p", name: "Somewhere", location: DOWNTOWN }] as unknown as Restaurant[];

  beforeEach(() => {
    process.env.GOOGLE_PLACES_API_KEY = "k";
    process.env.ANTHROPIC_API_KEY = "test-key-not-real";
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.GOOGLE_PLACES_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
  });

  function stubModel(script: (message: string, call: number) => Record<string, unknown>) {
    let call = 0;
    const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      const message = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      return Response.json({
        content: [{ type: "tool_use", input: { onTopic: true, asks: "none", ...script(message, call++) } }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }
  const systemOf = (fetchMock: ReturnType<typeof stubModel>, call: number) =>
    JSON.parse(String((fetchMock.mock.calls[call][1] as { body: string }).body)).system as string;
  /** Everything else is settled: rides come last, once nothing else is left to ask. */
  const ready = (): MemberState => {
    const empty = emptyMemberState();
    return { ...empty, chat: { ...empty.chat, answered: ["time", "diet"], asked: ["budget", "travel", "cuisine"] } };
  };
  async function converse(messages: string[], start: MemberState = ready(), pool = POOL) {
    const history: ChatTurn[] = [{ role: "assistant", content: OPENING_MESSAGE }];
    let current = start;
    const replies: string[] = [];
    for (const m of messages) {
      history.push({ role: "user", content: m });
      const turn = await assistantTurn(history, current, pool);
      current = turn.state;
      replies.push(turn.reply);
      history.push({ role: "assistant", content: turn.reply });
    }
    return { state: current, replies };
  }
  const DONE = 'Got it. You can add anything else, or press "I\'m done".';

  it("asks how they are getting there and about rides once nothing else is left, and says the plan names people", async () => {
    stubModel(() => ({ reply: DONE, update: { time: { only: [{ meal: "dinner" }] }, nothingTheyCannotEat: true } }));
    const { state: after, replies } = await converse(["dinner, I eat everything"]);
    expect(replies[0].endsWith(RIDE_QUESTIONS.full + RIDE_START_HINT)).toBe(true);
    expect(RIDE_QUESTIONS.full).toContain("who drives and who rides with whom");
    // A rider's starting point goes to their driver (route-links.ts): every version of the question says so.
    for (const question of [...Object.values(RIDE_QUESTIONS), RIDE_NAMED])
      expect(question).toContain("a driver sees where to pick their riders up");
    expect(RIDE_QUESTIONS.full).toContain("optional");
    expect(after.chat.ride).toBe("asking");
  });

  it("asks only once: when the next message does not answer, it leaves it alone", async () => {
    stubModel(() => ({ reply: DONE, update: {} }));
    const { state: after, replies } = await converse(["dinner, I eat everything", "ok", "that's all"]);
    expect(replies[0].endsWith(RIDE_QUESTIONS.full + RIDE_START_HINT)).toBe(true);
    // Nothing about rides in any later reply.
    expect(replies[1]).toBe(DONE);
    expect(replies[2]).toBe(DONE);
    expect(after.chat.ride).toBe("done");
    expect(rideStatus(after)).toBe("asked");
    // Unanswered, they are neither a driver nor a rider, and nothing of them is in the plan's rides.
    expect(after.prefs.ride).toBeUndefined();
    expect(planRides([{ id: "p1", mode: null, ride: after.prefs.ride }])).toEqual({
      cars: [],
      rideshares: [],
      noSeat: [],
    });
  });

  it("waits while anything else is still being asked, and then comes in a message of its own", async () => {
    stubModel((_m, call) =>
      call === 0
        ? {
            reply: "Got it. Is there anything you can't eat?",
            asks: "diet",
            update: { time: { only: [{ meal: "dinner" }] } },
          }
        : { reply: DONE, update: { nothingTheyCannotEat: true } },
    );
    const asked: MemberState = { ...ready(), chat: { ...ready().chat, answered: [] } };
    const { state: after, replies } = await converse(["dinner"], asked);
    expect(replies[0]).toBe("Got it. Is there anything you can't eat?");
    expect(after.chat.ride).toBeNull();
    // Not while what they cannot eat is still needed, even when the reply asks nothing.
    stubModel(() => ({ reply: DONE, update: {} }));
    const early = await converse(["hm"], asked);
    expect(early.replies[0]).not.toContain(RIDE_QUESTIONS.full);
    stubModel(() => ({ reply: DONE, update: { nothingTheyCannotEat: true } }));
    const next = await converse(["I eat everything"], after);
    expect(next.replies[0].endsWith(RIDE_QUESTIONS.full + RIDE_START_HINT)).toBe(true);
    expect(next.replies[0].match(/\?/g)).toHaveLength(2);
  });

  it("asks a driver about seats and anyone else about taking a ride, when it already knows how they travel", async () => {
    stubModel((message) => ({
      reply: DONE,
      update: { travel: { mode: message.includes("driving") ? "drive" : "walk" } },
    }));
    expect((await converse(["I'll be driving"])).replies[0].endsWith(RIDE_QUESTIONS.driver + RIDE_START_HINT)).toBe(
      true,
    );
    expect((await converse(["I'll walk over"])).replies[0].endsWith(RIDE_QUESTIONS.rider + RIDE_START_HINT)).toBe(true);
  });

  it("asks for a rough starting area with it, unless the start is known", async () => {
    expect(RIDE_START_HINT).toContain("A rough starting area is enough");
    stubModel(() => ({ reply: DONE, update: { travel: { mode: "bike" } } }));
    const known: MemberState = { ...ready(), startPoint: { label: "Stanford campus", ...QUAD } };
    const { replies } = await converse(["I'll bike"], known);
    expect(replies[0].endsWith(RIDE_QUESTIONS.rider)).toBe(true);
  });

  it("leaves the model's own question about rides alone, and adds that the plan names people", async () => {
    const own = "Got it. Do you want a ride from someone else, or will you drive alone?";
    stubModel(() => ({ reply: own, update: { travel: { mode: "drive" } } }));
    const { state: after, replies } = await converse(["I have a car"]);
    expect(replies[0]).toBe(
      `${own} The plan shows the group who drives and who rides with whom, and a driver sees where to pick their riders up.`,
    );
    expect(after.chat.ride).toBe("asking");
  });

  it("records a driver's seats, from words or from a bare number, and tells the model the question was asked", async () => {
    const fetchMock = stubModel((_m, call) =>
      call === 0
        ? { reply: DONE, update: { travel: { mode: "drive" } } }
        : // The model made dollars of the bare number; after this question it is seats.
          { reply: "Got it.", update: { budget: { max: 3 } } },
    );
    const { state: after, replies } = await converse(["I'm driving", "3"]);
    expect(systemOf(fetchMock, 1)).toContain("Rides: your last message ended with code's question");
    expect(after.prefs.ride).toEqual({ seats: 3 });
    expect(after.prefs.budget).toBeUndefined();
    expect(replies[1]).not.toMatch(/minutes of travel, or \$/);
    expect(rideStatus(after)).toBe("answered");
    expect(describeState(after)).toContain("Rides: can take 3 people (the plan names you as a driver)");
  });

  it("records a yes or a no from someone who is not driving", async () => {
    stubModel((message, call) =>
      call === 0
        ? { reply: DONE, update: { travel: { mode: "bike" } } }
        : { reply: "Got it.", update: { ride: { accepts: !message.startsWith("no") } } },
    );
    const yes = await converse(["biking", "sure"]);
    expect(yes.state.prefs.ride).toEqual({ accepts: true });
    expect(describeState(yes.state)).toContain("Rides: would take a ride (the plan names who rides with whom)");
    const no = await converse(["biking", "no thanks"]);
    expect(no.state.prefs.ride).toEqual({ accepts: false });
  });

  it("does not take the model's word for an offer the person never made", async () => {
    stubModel((_m, call) =>
      call === 0
        ? { reply: DONE, update: { budget: { max: 40 }, ride: { accepts: true } } }
        : call < 3
          ? { reply: "Got it.", update: { cuisine: { liked: ["Thai"] } } }
          : { reply: "Got it.", update: { ride: { seats: 4 } } },
    );
    // "Sounds good" comes after the question has passed unanswered.
    const { state: after } = await converse(["under 40", "Thai", "or Thai-ish", "sounds good"]);
    expect(after.prefs.ride).toBeUndefined();
  });

  it('does not make a full car of "I have a car", and still asks the driver', async () => {
    // What the real model did: 0 seats from "I have a car", so the question was skipped.
    stubModel(() => ({ reply: DONE, update: { travel: { mode: "drive" }, ride: { seats: 0 } } }));
    const { state: after, replies } = await converse(["dinner, and I have a car"]);
    expect(after.prefs.ride).toBeUndefined();
    expect(replies[0]).toContain(RIDE_QUESTIONS.driver.trim());
    // Said in so many words, it is recorded.
    const full = await converse(["I'm driving but there's no room in my car"]);
    expect(full.state.prefs.ride).toEqual({ seats: 0 });
  });

  it("reads an offer of seats from the words themselves when the model records nothing", async () => {
    stubModel(() => ({ reply: "Got it.", update: {} }));
    const start = () => ({ ...emptyMemberState(), chat: { ...emptyMemberState().chat, ride: "done" as const } });
    for (const [said, seats] of [
      ["I can take 2 people, coming from campus", 2],
      ["there's room for three more in my car", 3],
      ["happy to drive one person", 1],
    ] as const)
      expect((await converse([said], start())).state.prefs.ride, said).toEqual({ seats });
    // A number of something else is not an offer.
    expect((await converse(["it would take 20 minutes to drive there"], start())).state.prefs.ride).toBeUndefined();
    expect((await converse(["I'd take a ride"], start())).state.prefs.ride).toBeUndefined();
  });

  it("tells someone who offers a ride unasked that the plan will name them", async () => {
    const asked = { ...emptyMemberState(), chat: { ...emptyMemberState().chat, ride: "done" as const } };
    stubModel(() => ({ reply: "Got it.", update: { ride: { seats: 2 } } }));
    const { state: after, replies } = await converse(["actually I can drive two people"], asked);
    expect(after.prefs.ride).toEqual({ seats: 2 });
    expect(after.travelMode).toBe("drive");
    expect(replies[0]).toContain(RIDE_NAMED.trim());
    // Said once: changing the offer later does not say it again.
    stubModel(() => ({ reply: "Got it.", update: { ride: { seats: 3 } } }));
    const again = await converse(["make that three seats in my car"], after);
    expect(again.state.prefs.ride).toEqual({ seats: 3 });
    expect(again.replies[0]).not.toContain(RIDE_NAMED.trim());
  });

  it("takes an offer back when they say so", async () => {
    const offered: MemberState = {
      ...emptyMemberState(),
      prefs: { version: 1, ride: { seats: 2 } },
      travelMode: "drive",
    };
    stubModel(() => ({ reply: "Got it.", forget: ["ride"], update: {} }));
    expect((await converse(["I can't give rides after all"], offered)).state.prefs.ride).toBeUndefined();
  });

  it("is not asked on a plan whose places are not on the map, or once the questions are used up", async () => {
    stubModel(() => ({ reply: DONE, update: {} }));
    const seed = [{ id: "s", name: "Seed place" }] as unknown as Restaurant[];
    expect((await converse(["hello"], emptyMemberState(), seed)).replies[0]).toBe(DONE);
    const spent = { ...emptyMemberState(), chat: { ...emptyMemberState().chat, turns: MAX_ASSISTANT_TURNS } };
    expect((await converse(["hello"], spent)).replies[0]).not.toContain("ride");
  });

  it("is in the tool, and the state block says nothing of it before it is asked", () => {
    expect(TOOL.input_schema.properties.update.properties.ride.properties).toHaveProperty("seats");
    expect(TOOL.input_schema.properties.update.properties.travel.properties.mode.enum).toContain("rideshare");
    expect(stateBlock(emptyMemberState())).not.toContain("Rides:");
    // Once the ask has passed, the model is told not to raise it in its own words either.
    const done = { ...emptyMemberState(), chat: { ...emptyMemberState().chat, ride: "done" as const } };
    expect(stateBlock(done)).toContain("do not ask how they travel, or about rides, again in any form");
  });
});

// ---------------------------------------------------------------------------------------
// In a real plan: the wider search, and what the group sees
// ---------------------------------------------------------------------------------------

describe("a plan with rides", () => {
  const DATE = upcomingSaturday();
  const EVERY_DAY = Array.from({ length: 7 }, (_, day) => ({ open: { day, hour: 10 }, close: { day, hour: 23 } }));
  const searches: { types: string; radius: number }[] = [];

  beforeEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.GOOGLE_PLACES_API_KEY = "k";
    resetDbForTests();
    searches.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes("searchText"))
          return Response.json({ places: [{ location: { latitude: QUAD.lat, longitude: QUAD.lng } }] });
        const body = JSON.parse(String(init?.body)) as {
          includedTypes: string[];
          locationRestriction: { circle: { radius: number } };
        };
        const radius = body.locationRestriction.circle.radius;
        searches.push({ types: body.includedTypes.join(","), radius });
        const places = Array.from({ length: 6 }, (_, i): PlaceResult => ({
          id: `${body.includedTypes[0]}_${radius}_${i}`,
          displayName: { text: `Place ${radius} ${i}` },
          primaryType: "thai_restaurant",
          types: ["thai_restaurant", "restaurant"],
          location: { latitude: QUAD.lat + (radius > 5000 ? 0.08 : 0.005), longitude: QUAD.lng },
          regularOpeningHours: { periods: EVERY_DAY },
        }));
        return Response.json({ places });
      }),
    );
    return () => {
      delete process.env.GOOGLE_PLACES_API_KEY;
      vi.unstubAllGlobals();
    };
  });

  let n = 0;
  type Who = { name: string; mode: TravelMode | null; ride?: RideAnswer; start?: { lat: number; lng: number } };
  async function plan(people: Who[]) {
    const users = [];
    for (const p of people)
      users.push(await createUser({ email: `ride${n++}@test.dev`, displayName: p.name, password: "password123" }));
    const event = await createEvent(users[0].id, "Dinner", "Stanford", "meal", DATE);
    for (const u of users.slice(1)) await joinEvent(event.inviteCode, u.id);
    const client = await db();
    for (const [i, u] of users.entries()) {
      const empty = emptyMemberState();
      const state: MemberState = {
        ...empty,
        prefs: { version: 1, ...(people[i].ride ? { ride: people[i].ride } : {}) },
        travelMode: people[i].mode,
        startPoint: people[i].start ? { label: `${people[i].name}'s start`, ...people[i].start! } : null,
        chat: { ...empty.chat, answered: ["time", "diet"] },
      };
      await client.execute({
        sql: "UPDATE members SET constraints_enc = ? WHERE event_id = ? AND user_id = ?",
        args: [encryptJson(state, scope.constraints(event.id, u.id)), event.id, u.id],
      });
      await setReady(event.id, u.id, true);
    }
    return { event, users };
  }

  it("searches further once everyone is in a car, and only then", async () => {
    const { event } = await plan([
      { name: "Sam", mode: "drive", ride: { seats: 2 } },
      { name: "Alex", mode: "walk", ride: { accepts: true } },
      { name: "Pat", mode: "rideshare", ride: { accepts: false } },
    ]);
    expect(searches).toEqual([{ types: "restaurant", radius: 5000 }]);
    expect(await refreshPool(event.id)).toBe(true);
    expect(searches.at(-1)).toEqual({ types: "restaurant", radius: WIDE_RADIUS_M });
    // Once: a second look makes no further search.
    await refreshPool(event.id);
    expect(searches).toHaveLength(2);
  });

  it("keeps to the usual distance when someone is still on foot", async () => {
    const { event } = await plan([
      { name: "Sam", mode: "drive", ride: { seats: 1 } },
      { name: "Alex", mode: "walk", ride: { accepts: true } },
      { name: "Jo", mode: "walk", ride: { accepts: true } },
    ]);
    expect(await refreshPool(event.id)).toBe(false);
    expect(searches).toEqual([{ types: "restaurant", radius: 5000 }]);
  });

  it("shows the group who drives whom, by name, and only people who answered", async () => {
    const { event, users } = await plan([
      { name: "Sam", mode: "drive", ride: { seats: 2 } },
      { name: "Alex", mode: "walk", ride: { accepts: true } },
      { name: "Pat", mode: "rideshare", ride: { accepts: false } },
      { name: "Quiet", mode: "bike" },
    ]);
    await runNegotiation(event.id, users[0].id);
    const result = (await getResult(event.id, users[3].id))!;
    expect(result.rides).toEqual({
      // With who they are beside their names: the member ids the page already has for the group.
      cars: [{ driver: "Sam", riders: ["Alex"], free: 1, driverId: users[0].id, riderIds: [users[1].id] }],
      rideshares: [["Pat"]],
      noSeat: [],
    });
    const html = renderToStaticMarkup(createElement(ResultCard, { result }));
    expect(html).toContain("Getting there:");
    expect(html).toContain("Sam drives Alex (1 seat free).");
    expect(html).toContain("Pat takes an Uber or Lyft.");
    expect(html).not.toContain("Quiet");
  });

  it("shows the rides to a group of two as well, and nothing when nobody answered", async () => {
    const pair = await plan([
      { name: "Sam", mode: "drive", ride: { seats: 1 } },
      { name: "Alex", mode: "walk", ride: { accepts: true } },
    ]);
    await runNegotiation(pair.event.id, pair.users[0].id);
    expect((await getResult(pair.event.id, pair.users[1].id))!.rides?.cars).toMatchObject([
      { driver: "Sam", riders: ["Alex"], free: 0 },
    ]);

    const silent = await plan([
      { name: "Sam", mode: "drive" },
      { name: "Alex", mode: "walk" },
    ]);
    await runNegotiation(silent.event.id, silent.users[0].id);
    const result = (await getResult(silent.event.id, silent.users[0].id))!;
    expect(result.rides).toBeUndefined();
    expect(renderToStaticMarkup(createElement(ResultCard, { result }))).not.toContain("Getting there:");
  });

  describe("the driver's route in a map app", () => {
    const SAM = { lat: 37.42, lng: -122.17 };
    const ALEX = { lat: 37.425, lng: -122.165 };
    const group = (): Who[] => [
      { name: "Sam", mode: "drive", ride: { seats: 2 }, start: SAM },
      { name: "Alex", mode: "walk", ride: { accepts: true }, start: ALEX },
      // Rides with Sam too, and never said where from.
      { name: "Jo", mode: "transit", ride: { accepts: true } },
      { name: "Kim", mode: "drive" },
    ];
    async function settled() {
      const { event, users } = await plan(group());
      await runNegotiation(event.id, users[0].id);
      const result = (await getResult(event.id, users[0].id))!;
      return { event, users, result, proposal: result.proposal! };
    }

    it("gives the driver links that go from their start, by each rider, to the place", async () => {
      const { event, users, result, proposal } = await settled();
      expect(result.rides?.cars[0]).toMatchObject({ driver: "Sam" });
      const route = (await myDriverRoute(event.id, users[0].id))!;
      // The same riders, in the same order, as the plan shows for Sam's car.
      expect(route.stops).toEqual(result.rides!.cars[0].riders);
      expect([...route.stops].sort()).toEqual(["Alex", "Jo"]);
      expect(route.unplaced).toEqual(["Jo"]);

      const google = new URL(route.google).searchParams;
      expect(route.google.startsWith("https://www.google.com/maps/dir/?api=1")).toBe(true);
      expect(google.get("travelmode")).toBe("driving");
      expect(google.get("origin")).toBe("37.420000,-122.170000");
      // Alex is a stop; Jo gave no start, so is named and not on the map.
      expect(google.get("waypoints")).toBe("37.425000,-122.165000");
      // These made-up places have no address, so the place is given by where it is, and by Google's id.
      expect(google.get("destination")).toMatch(/^37\.\d+,-122\.\d+$/);
      expect(result.places[proposal.restaurantId].address).toBeUndefined();
      expect(google.get("destination_place_id")).toBe(proposal.restaurantId);

      const apple = new URL(route.apple);
      expect(apple.origin + apple.pathname).toBe("https://maps.apple.com/directions");
      expect(apple.searchParams.get("source")).toBe("37.420000,-122.170000");
      expect(apple.searchParams.getAll("waypoint")).toEqual(["37.425000,-122.165000"]);
      expect(apple.searchParams.get("mode")).toBe("driving");
    });

    it("gives it to nobody else: not a rider, not someone driving alone, not someone outside the plan", async () => {
      const { event, users } = await settled();
      expect(await myDriverRoute(event.id, users[1].id)).toBeNull();
      expect(await myDriverRoute(event.id, users[2].id)).toBeNull();
      expect(await myDriverRoute(event.id, users[3].id)).toBeNull();
      const outsider = await createUser({ email: `out${n++}@test.dev`, displayName: "Eve", password: "password123" });
      await expect(myDriverRoute(event.id, outsider.id)).rejects.toThrow();
    });

    it("follows the plan as it is shown, not a fresh calculation, when someone reopens their answers", async () => {
      const { event, users, result } = await settled();
      const before = await myDriverRoute(event.id, users[0].id);
      // Alex reopens their answers: the plan on the page is unchanged until it is run again, and so is the route.
      await setReady(event.id, users[1].id, false);
      const after = await myDriverRoute(event.id, users[0].id);
      expect(after?.stops).toEqual(result.rides!.cars[0].riders);
      expect(after?.google).toBe(before?.google);
    });

    it("gives no route for a plan stored before cars carried who is in them", async () => {
      const { event, users, result } = await settled();
      const old = {
        ...result,
        rides: {
          ...result.rides!,
          cars: result.rides!.cars.map(({ driver, riders, free }) => ({ driver, riders, free })),
        },
      };
      const client = await db();
      await client.execute({
        sql: "UPDATE events SET result_json = ? WHERE id = ?",
        args: [encryptJson(old, scope.plan(event.id, "result")), event.id],
      });
      expect(await myDriverRoute(event.id, users[0].id)).toBeNull();
    });

    it("keeps where riders start out of what the whole group reads", async () => {
      const { result } = await settled();
      const stored = JSON.stringify(result);
      expect(stored).not.toContain("37.425");
      expect(stored).not.toContain("Alex's start");
    });
  });
});
