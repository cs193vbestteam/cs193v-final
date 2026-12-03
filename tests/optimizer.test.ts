import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  budgetFit,
  canAttend,
  notAMealFor,
  optimize,
  otherStartTimes,
  rankOptions,
  satisfaction,
} from "@/lib/optimizer";
import {
  MAX_ALTERNATIVES,
  OptimizerInputSchema,
  OptimizerResultSchema,
  checkResult,
  type OptimizerInput,
} from "@/lib/optimizer-handoff";
import { START_TIMES, type CandidateRestaurant, type PersonPreferences } from "@/lib/optimizer-input";

const SAMPLE = OptimizerInputSchema.parse(
  JSON.parse(readFileSync(path.resolve(__dirname, "fixtures/optimizer-input.sample.json"), "utf8")),
);
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** A small made-up input: the people given, and places that differ only in what the test is about. */
const place = (id: string, extra: Partial<CandidateRestaurant> = {}): CandidateRestaurant => ({
  id,
  name: id,
  types: ["restaurant"],
  style: ["casual"],
  price: { low: 20, high: 30 },
  servesVegetarian: true,
  openAt: ["18:00", "19:00"],
  travelMin: {},
  ...extra,
});
function group(people: PersonPreferences[], candidates: CandidateRestaurant[]): OptimizerInput {
  const ids = people.map((_, i) => `p${i + 1}`);
  return OptimizerInputSchema.parse({
    plan: { date: "2026-11-21", startTimes: [...START_TIMES], anchor: { label: "Test", lat: 37.43, lng: -122.17 } },
    people: people.map((prefs, i) => ({ id: ids[i], prefs })),
    candidates: candidates.map((c) => ({
      ...c,
      travelMin: Object.fromEntries(ids.map((id) => [id, c.travelMin[id] ?? 10])),
    })),
  });
}
const chosen = (input: OptimizerInput) => {
  const result = optimize(input);
  expect(OptimizerResultSchema.safeParse(result).success).toBe(true);
  expect(checkResult(input, result)).toEqual([]);
  if (result.restaurantId === null) throw new Error("no choice");
  return result;
};
const NOTHING: PersonPreferences = { version: 1 };

describe("the sample input", () => {
  it("gets a plan everyone can come to, at the place one of them named", () => {
    const result = chosen(SAMPLE);
    // Two halal places suit all four at 18:00 and 19:00; p3 asked for sample-01 by name.
    expect(result).toMatchObject({ restaurantId: "sample-01", startTime: "18:00", cannotCome: 0 });
  });

  it("offers other restaurants that the same number of people can come to", () => {
    const result = chosen(SAMPLE);
    expect(result.alternatives.length).toBeGreaterThan(0);
    expect(result.alternatives.length).toBeLessThanOrEqual(MAX_ALTERNATIVES);
    expect(result.alternatives.every((a) => a.cannotCome === result.cannotCome)).toBe(true);
    // Only two places suit all four, so there is one alternative: the other place, once.
    expect(result.alternatives.map((a) => `${a.restaurantId}@${a.startTime}`)).toEqual(["sample-64@18:00"]);
    expect(otherStartTimes(rankOptions(SAMPLE), result)).toEqual(["19:00"]);
  });

  it("does not depend on the order of the restaurants", () => {
    const shuffled = copy(SAMPLE);
    shuffled.candidates.reverse();
    expect(optimize(shuffled)).toEqual(optimize(SAMPLE));
  });

  it("is not changed by a person who said nothing", () => {
    const without = copy(SAMPLE);
    without.people.pop(); // p4 has no preferences
    for (const c of without.candidates) delete c.travelMin.p4;
    const a = chosen(SAMPLE);
    const b = chosen(without);
    expect([b.restaurantId, b.startTime]).toEqual([a.restaurantId, a.startTime]);
  });

  it("counts as coming only people whose hard rules the option keeps", () => {
    for (const option of rankOptions(SAMPLE).slice(0, 200)) {
      const r = SAMPLE.candidates.find((c) => c.id === option.restaurantId)!;
      const out = SAMPLE.people.filter((p) => !canAttend(p.prefs, r, option.startTime)).length;
      expect(option.cannotCome).toBe(out);
    }
  });

  it("returns the closest plan, with a count, when no place suits everyone", () => {
    const noHalal = copy(SAMPLE);
    noHalal.candidates = noHalal.candidates.filter((c) => !c.types.includes("halal_restaurant"));
    expect(chosen(noHalal).cannotCome).toBe(1);
  });
});

describe("hard rules", () => {
  it("never sends someone to a time they are unavailable when another time works", () => {
    const busy: PersonPreferences = {
      version: 1,
      time: { unavailable: [{ from: "18:00", to: "18:00" }], strength: "mild" },
    };
    expect(chosen(group([busy, NOTHING], [place("a")]))).toMatchObject({ startTime: "19:00", cannotCome: 0 });
  });

  it("keeps a vegetarian out of a place with no vegetarian food, but not out of one Google is silent about", () => {
    const veg: PersonPreferences = { version: 1, dietary: ["vegetarian"] };
    expect(canAttend(veg, place("a", { servesVegetarian: false }), "18:00")).toBe(false);
    expect(canAttend(veg, place("a", { servesVegetarian: null }), "18:00")).toBe(true);
    const input = group([veg], [place("unknown", { servesVegetarian: null }), place("known")]);
    expect(chosen(input).restaurantId).toBe("known");
  });

  it("reads halal and vegan from the Google type", () => {
    const halal: PersonPreferences = { version: 1, dietary: ["halal"] };
    const vegan: PersonPreferences = { version: 1, dietary: ["vegan"] };
    expect(canAttend(halal, place("a"), "18:00")).toBe(false);
    expect(canAttend(halal, place("a", { types: ["halal_restaurant"] }), "18:00")).toBe(true);
    expect(canAttend(vegan, place("a"), "18:00")).toBe(false);
    expect(canAttend(vegan, place("a", { types: ["vegetarian_restaurant"] }), "18:00")).toBe(true);
  });

  it("keeps a person out of a cuisine, kind of place or restaurant they ruled out", () => {
    const prefs: PersonPreferences = {
      version: 1,
      cuisine: { excluded: ["chinese_restaurant"], strength: "mild" },
      style: { excluded: ["bar"], strength: "mild" },
      excludedRestaurants: [{ name: "Nope", id: "nope" }],
    };
    // A dish inherits its cuisine's ban (cuisine-table.ts).
    expect(canAttend(prefs, place("a", { types: ["hot_pot_restaurant"] }), "18:00")).toBe(false);
    expect(canAttend(prefs, place("a", { style: ["casual", "bar"] }), "18:00")).toBe(false);
    expect(canAttend(prefs, place("nope"), "18:00")).toBe(false);
    expect(canAttend(prefs, place("fine"), "18:00")).toBe(true);
  });

  it("leaves out the fewest people, before it looks at how happy anyone is", () => {
    const veg: PersonPreferences = { version: 1, dietary: ["vegetarian"] };
    const steak: PersonPreferences = {
      version: 1,
      cuisine: { scores: { steak_house: 1 }, strength: "strong" },
    };
    const input = group(
      [veg, steak, steak],
      [place("steak", { types: ["steak_house"], servesVegetarian: false }), place("other")],
    );
    expect(chosen(input)).toMatchObject({ restaurantId: "other", cannotCome: 0 });
  });
});

describe("strength", () => {
  const japanese = (strength: "must" | "strong" | "mild"): PersonPreferences => ({
    version: 1,
    cuisine: { scores: { japanese_restaurant: 1 }, strength },
  });
  const indian = (strength: "must" | "strong" | "mild"): PersonPreferences => ({
    version: 1,
    cuisine: { scores: { indian_restaurant: 1 }, strength },
  });
  const places = [place("j", { types: ["japanese_restaurant"] }), place("i", { types: ["indian_restaurant"] })];

  it("lets a strong wish win over a mild one", () => {
    expect(chosen(group([japanese("strong"), indian("mild")], places)).restaurantId).toBe("j");
    expect(chosen(group([japanese("mild"), indian("strong")], places)).restaurantId).toBe("i");
  });

  it("treats must as the heaviest weight: it wins over two strong wishes", () => {
    const input = group([japanese("must"), indian("strong"), indian("strong")], places);
    expect(chosen(input)).toMatchObject({ restaurantId: "j", cannotCome: 0 });
  });

  it("settles two musts that contradict each other without leaving anyone out", () => {
    const result = chosen(group([japanese("must"), indian("must")], places));
    expect(result.cannotCome).toBe(0);
    // Equal and opposite: the tie goes by id, and the other place is the alternative.
    expect(result.restaurantId).toBe("i");
    expect(result.alternatives[0].restaurantId).toBe("j");
  });

  it("does not leave someone out for a must budget, but goes a long way to keep it", () => {
    const tight: PersonPreferences = { version: 1, budget: { max: 25, strength: "must" } };
    const fancy: PersonPreferences = { version: 1, style: { wanted: ["fine_dining"], strength: "strong" } };
    const dear = place("dear", { style: ["fine_dining"], price: { low: 80, high: 120 } });
    expect(canAttend(tight, dear, "18:00")).toBe(true);
    expect(chosen(group([tight, fancy], [dear, place("cheap", { price: { low: 10, high: 20 } })])).restaurantId).toBe(
      "cheap",
    );
  });

  it("moves a person only a little for one mild wish", () => {
    const prefs = indian("mild");
    expect(satisfaction(prefs, "p1", places[1], "18:00")).toBe(1);
    expect(satisfaction(prefs, "p1", places[0], "18:00")).toBeCloseTo(0.9);
  });
});

describe("a budget pulls from below as well as above", () => {
  const cheap = place("cheap", { price: { low: 25, high: 35 } });
  const mid = place("mid", { price: { low: 90, high: 110 } });
  const at = (prefs: PersonPreferences, r: CandidateRestaurant) => satisfaction(prefs, "p1", r, "18:00");

  it('does not send "$50 to $150" and "around $100" to a $30 place', () => {
    const range: PersonPreferences = { version: 1, budget: { min: 50, max: 150, strength: "mild" } };
    const around: PersonPreferences = { version: 1, budget: { ideal: 100, strength: "mild" } };
    expect(chosen(group([range, around], [cheap, mid])).restaurantId).toBe("mid");
    expect(at(range, mid)).toBe(1);
    expect(at(around, mid)).toBe(1);
  });

  it("scores a place under the min down to nothing at half of it", () => {
    expect(budgetFit(50, { min: 50, max: 150 })).toEqual({ fit: 1, under: false });
    expect(budgetFit(40, { min: 50, max: 150 }).fit).toBeCloseTo(0.6);
    expect(budgetFit(25, { min: 50 }).fit).toBe(0);
    expect(budgetFit(400, { min: 50 }).fit).toBe(1); // a floor is not a ceiling
  });

  it("pulls only gently towards an ideal with no min", () => {
    expect(budgetFit(50, { ideal: 100 })).toEqual({ fit: 0.75, under: true });
    expect(budgetFit(15, { ideal: 30, max: 50 }).fit).toBe(0.75);
    // Above the ideal nothing changed.
    expect(budgetFit(150, { ideal: 100 }).fit).toBe(0.5);
  });

  it("leaves a max alone as a ceiling: cheaper is never worse", () => {
    expect(budgetFit(5, { max: 40 })).toEqual({ fit: 1, under: false });
  });

  it("never counts too cheap as heavily as a must", () => {
    const must: PersonPreferences = { version: 1, budget: { ideal: 60, max: 80, strength: "must" } };
    const strong: PersonPreferences = { version: 1, budget: { ideal: 60, max: 80, strength: "strong" } };
    expect(at(must, cheap)).toBe(at(strong, cheap));
    expect(at(must, cheap)).toBeCloseTo(1 - 0.2 * 0.25);
  });

  it("refuses a min above the ideal or the max", () => {
    const bad = (budget: object) =>
      OptimizerInputSchema.safeParse({
        ...group([NOTHING], [cheap]),
        people: [{ id: "p1", prefs: { version: 1, budget } }],
      }).success;
    expect(bad({ min: 60, max: 50, strength: "mild" })).toBe(false);
    expect(bad({ min: 60, ideal: 50, max: 90, strength: "mild" })).toBe(false);
    expect(bad({ min: 50, strength: "strong" })).toBe(true);
  });
});

describe("what Google does not say", () => {
  it("can still choose a place with no price", () => {
    const prefs: PersonPreferences = { version: 1, budget: { ideal: 20, max: 40, strength: "strong" } };
    expect(chosen(group([prefs], [place("a", { price: null })])).restaurantId).toBe("a");
  });

  it("prefers a place whose price is known to fit", () => {
    const prefs: PersonPreferences = { version: 1, budget: { ideal: 30, max: 40, strength: "strong" } };
    expect(chosen(group([prefs], [place("a", { price: null }), place("b")])).restaurantId).toBe("b");
  });

  it("never chooses a place with unknown hours, and says so when there is nothing else", () => {
    const input = group([NOTHING], [place("a", { openAt: null })]);
    const result = optimize(input);
    expect(result).toEqual({ restaurantId: null, reason: "no_candidates" });
    expect(checkResult(input, result)).toEqual([]);
  });
});

describe("a place that is not a meal (#289)", () => {
  // The issue: "dinner after 6, under $40, 20 minutes, vegetarian, any food" and "free all
  // evening, max $50, 25 minutes, any food" were settled on a juice bar.
  const one: PersonPreferences = {
    version: 1,
    time: { unavailable: [{ from: "10:00", to: "17:00" }], strength: "mild" },
    budget: { max: 40, strength: "must" },
    travel: { maxMin: 20, strength: "must" },
    dietary: ["vegetarian"],
  };
  const two: PersonPreferences = {
    version: 1,
    budget: { max: 50, strength: "must" },
    travel: { maxMin: 25, strength: "must" },
  };
  // Cheap, close and tagged vegetarian, as Google tags juice bars: nothing they said counts against it.
  const juicery = place("a-juicery", {
    types: ["juice_shop", "vegan_restaurant", "vegetarian_restaurant", "restaurant"],
    primaryType: "juice_shop",
    style: ["cafe"],
    price: { low: 10, high: 20 },
    travelMin: { p1: 2, p2: 2 },
  });
  // Google does not say whether it has vegetarian food, which costs it a little for a vegetarian.
  const trattoria = place("z-trattoria", {
    types: ["italian_restaurant", "restaurant"],
    primaryType: "italian_restaurant",
    servesVegetarian: null,
  });
  const saladBowls = place("m-salad-bowls", {
    types: ["salad_shop", "vegetarian_restaurant", "restaurant"],
    primaryType: "salad_shop",
    price: { low: 10, high: 20 },
    travelMin: { p1: 1, p2: 1 },
  });

  it("does not settle a dinner on a juice bar when there is a restaurant, however well the juice bar scores", () => {
    const input = group([one, two], [juicery, trattoria]);
    const ranked = rankOptions(input);
    const best = (id: string) => ranked.find((o) => o.restaurantId === id)!;
    expect(best("a-juicery").welfare).toBeGreaterThan(best("z-trattoria").welfare);
    expect(chosen(input).restaurantId).toBe("z-trattoria");
  });

  it("still chooses the juice bar when nothing else is open", () => {
    expect(chosen(group([one, two], [juicery])).restaurantId).toBe("a-juicery");
  });

  it("puts having everyone there first: a juice bar all can come to beats a restaurant one cannot", () => {
    const noVegetarianFood = { ...trattoria, servesVegetarian: false };
    expect(chosen(group([one, two], [juicery, noVegetarianFood]))).toMatchObject({
      restaurantId: "a-juicery",
      cannotCome: 0,
    });
  });

  it("counts it per person: one person saying a juice bar is fine does not send the other there", () => {
    const fine = { ...one, quickPlaces: "ok" as const };
    expect(chosen(group([fine, two], [juicery, trattoria])).restaurantId).toBe("z-trattoria");
    // When both say so, it is a place like any other, and here the better one.
    expect(chosen(group([fine, { ...two, quickPlaces: "ok" }], [juicery, trattoria])).restaurantId).toBe("a-juicery");
  });

  it("is a meal for someone who asked for that kind of place, or for the place by name", () => {
    expect(notAMealFor(NOTHING, juicery)).toBe(true);
    expect(notAMealFor({ version: 1, style: { wanted: ["cafe"], strength: "mild" } }, juicery)).toBe(false);
    expect(notAMealFor({ version: 1, wantedRestaurants: [{ name: "A Juicery", id: "a-juicery" }] }, juicery)).toBe(
      false,
    );
    // Lighter food is not a request for a juice bar: its tags match, its main type does not.
    const light: PersonPreferences = {
      version: 1,
      cuisine: { scores: { vegetarian_restaurant: 1 }, strength: "mild" },
    };
    expect(notAMealFor(light, juicery)).toBe(true);
  });

  it("takes a salad-bowl place as a meal unless the person says it is not", () => {
    expect(notAMealFor(NOTHING, saladBowls)).toBe(false);
    expect(notAMealFor({ version: 1, quickPlaces: "ok" }, saladBowls)).toBe(false);
    expect(notAMealFor({ version: 1, quickPlaces: "no" }, saladBowls)).toBe(true);
    // Asked for by its food, it is a meal whatever they said about counter places.
    const salad: PersonPreferences = {
      version: 1,
      quickPlaces: "no",
      cuisine: { scores: { salad_shop: 1 }, strength: "mild" },
    };
    expect(notAMealFor(salad, saladBowls)).toBe(false);

    expect(chosen(group([one, two], [saladBowls, trattoria])).restaurantId).toBe("m-salad-bowls");
    expect(chosen(group([{ ...one, quickPlaces: "no" }, two], [saladBowls, trattoria])).restaurantId).toBe(
      "z-trattoria",
    );
  });

  it("goes by the main type: a restaurant with a café tag is a restaurant, a juice bar filed as one is not", () => {
    const brunch = place("brunch", {
      types: ["brunch_restaurant", "cafe", "bakery"],
      primaryType: "brunch_restaurant",
    });
    expect(notAMealFor(NOTHING, brunch)).toBe(false);
    const filedAsRestaurant = place("juice", { types: ["juice_shop", "vegan_restaurant"], primaryType: "restaurant" });
    expect(notAMealFor(NOTHING, filedAsRestaurant)).toBe(true);
    expect(notAMealFor(NOTHING, place("plain"))).toBe(false);
  });
});

describe("ties", () => {
  const mexican: PersonPreferences = { version: 1, cuisine: { scores: { mexican_restaurant: 1 }, strength: "strong" } };
  // Google tags the burger chain Mexican too, so both score the same for someone who asked for Mexican.
  const chain = place("a-chain", {
    types: ["hamburger_restaurant", "mexican_restaurant"],
    primaryType: "hamburger_restaurant",
    travelMin: { p1: 3 },
  });
  const taqueria = place("z-taqueria", { types: ["mexican_restaurant"], primaryType: "mexican_restaurant" });

  it("go first to the place whose main type is what somebody asked for, ahead of the shorter trip", () => {
    const input = group([mexican], [chain, taqueria]);
    const [first, second] = rankOptions(input);
    expect(first.welfare).toBe(second.welfare);
    expect(chosen(input).restaurantId).toBe("z-taqueria");
  });

  it("count a dish as its cuisine: a taco place for someone who asked for Mexican", () => {
    const tacos = place("z-tacos", { types: ["taco_restaurant"], primaryType: "taco_restaurant" });
    expect(chosen(group([mexican], [chain, tacos])).restaurantId).toBe("z-tacos");
  });

  it("never let the main type outweigh a better score or a person who cannot come", () => {
    const veg: PersonPreferences = { version: 1, dietary: ["vegetarian"] };
    const noVeg = { ...taqueria, servesVegetarian: false };
    expect(chosen(group([mexican, veg], [chain, noVeg]))).toMatchObject({ restaurantId: "a-chain", cannotCome: 0 });
    const dear: PersonPreferences = { version: 1, budget: { max: 25, strength: "strong" } };
    const pricey = { ...taqueria, price: { low: 60, high: 80 } };
    expect(chosen(group([mexican, dear], [chain, pricey])).restaurantId).toBe("a-chain");
  });

  it("skip that step for a pool that does not say which type is the main one", () => {
    const oldChain = { ...chain, primaryType: undefined };
    const oldTaqueria = { ...taqueria, primaryType: undefined };
    expect(chosen(group([mexican], [oldChain, oldTaqueria])).restaurantId).toBe("a-chain"); // the shorter trip
  });

  it("list the alternatives best first, each at its own best time", () => {
    const prefs: PersonPreferences = {
      version: 1,
      time: { preferred: [{ from: "19:00", to: "19:00" }], strength: "strong" },
      cuisine: { scores: { mexican_restaurant: 1 }, strength: "strong" },
    };
    const result = chosen(group([prefs], [place("b-other"), taqueria, place("a-other")]));
    expect([result, ...result.alternatives].map((a) => `${a.restaurantId}@${a.startTime}`)).toEqual([
      "z-taqueria@19:00",
      "a-other@19:00",
      "b-other@19:00",
    ]);
  });

  it("go to the shorter trip, then to 18:00", () => {
    const near = place("z-near", { travelMin: { p1: 5, p2: 5 } });
    expect(chosen(group([NOTHING, NOTHING], [place("a-far"), near]))).toMatchObject({
      restaurantId: "z-near",
      startTime: "18:00",
    });
  });

  it("never lists a restaurant twice, even when that leaves the list short", () => {
    const input = group([NOTHING], [place("a"), place("b")]);
    const result = chosen(input);
    expect(result).toMatchObject({ restaurantId: "a", startTime: "18:00" });
    expect(result.alternatives.map((a) => `${a.restaurantId}@${a.startTime}`)).toEqual(["b@18:00"]);
    // The other time each place can take is said beside it, not as another recommendation.
    expect(otherStartTimes(rankOptions(input), result)).toEqual(["19:00"]);
    expect(otherStartTimes(rankOptions(input), result.alternatives[0])).toEqual(["19:00"]);
  });

  it("leaves out of a place's other times any that fewer people can come to", () => {
    const busy: PersonPreferences = {
      version: 1,
      time: { unavailable: [{ from: "19:00", to: "19:00" }], strength: "mild" },
    };
    const input = group([busy], [place("a", { openAt: ["18:00", "19:00", "20:00"] })]);
    expect(otherStartTimes(rankOptions(input), chosen(input))).toEqual(["20:00"]);
  });
});
