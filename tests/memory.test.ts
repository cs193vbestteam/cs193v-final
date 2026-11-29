import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAssistantOutput, assistantTurn, type AssistantOutput } from "@/lib/assistant";
import { TOOL, stateBlock } from "@/lib/assistant-prompt";
import { createGuest, createUser } from "@/lib/auth";
import { encryptJson, scope } from "@/lib/crypto";
import { db, resetDbForTests } from "@/lib/db";
import {
  createEvent,
  deleteAccount,
  getMyConstraints,
  getMyMessages,
  joinEvent,
  myMemory,
  setReady,
} from "@/lib/events";
import type { ChatTurn } from "@/lib/extract";
import { OPENING_MESSAGE } from "@/lib/extract-rules";
import { MEMORY_ITEMS, parseMemory, type Remembered } from "@/lib/memory";
import { forgetMemory, getMemory } from "@/lib/memory-store";
import { describeState, emptyMemberState, missingRequired, type MemberState } from "@/lib/member-state";
import {
  applyRemembered,
  describeMemory,
  forgetItem,
  hasMemory,
  mergeMemory,
  recallQuestion,
  recalled,
  remember,
  withoutExceptions,
} from "@/lib/recall";
import { RESTAURANTS } from "@/lib/restaurants";

/**
 * Remembering a person between plans (src/lib/memory.ts, recall.ts, memory-store.ts): what is
 * kept from a finished chat, how it is offered back in the next one, that nothing of it is
 * recorded before they say yes, and that they can see and forget it.
 */

const QUAD = { label: "Stanford campus", lat: 37.4275, lng: -122.1697 };

/** A finished chat: a vegetarian with a nut allergy who will not eat seafood, drives from campus and took two people. */
function finished(extra: Partial<MemberState> = {}): MemberState {
  const empty = emptyMemberState();
  return {
    ...empty,
    prefs: {
      version: 1,
      time: { preferred: [{ from: "18:00", to: "20:00" }], strength: "mild" },
      budget: { max: 40, strength: "must" },
      travel: { maxMin: 20, mode: "drive", strength: "mild" },
      dietary: ["vegetarian"],
      cuisine: {
        scores: { thai_restaurant: 1 },
        excluded: ["seafood_restaurant"],
        avoided: ["indian_restaurant"],
        strength: "mild",
      },
      style: { wanted: ["casual"], strength: "mild" },
      features: { wanted: ["outdoor"], strength: "mild" },
      ride: { seats: 2 },
      quickPlaces: "no",
      wantedRestaurants: [{ name: "Evvia", id: null }],
      notes: [
        { type: "allergy", text: "tree nuts" },
        { type: "other", text: "somewhere quiet" },
      ],
    },
    startPoint: QUAD,
    chat: { ...empty.chat, answered: ["time", "diet", "budget", "travel", "cuisine"] },
    ...extra,
  };
}
const KEPT: Remembered = {
  version: 1,
  dietary: ["vegetarian"],
  allergies: ["tree nuts"],
  excluded: ["seafood_restaurant"],
  avoided: ["indian_restaurant"],
  startPoint: QUAD,
  travelMode: "drive",
  seats: 2,
  quickPlaces: "no",
};

describe("what is kept from a finished chat", () => {
  it("keeps what is about the person, and nothing about that one dinner", () => {
    expect(remember(finished())).toEqual(KEPT);
    // Not when they are free, the budget, the travel limit, the food they felt like, the kind of
    // place, what it should offer, a restaurant they named, or a note that is not an allergy.
    const text = JSON.stringify(remember(finished()));
    for (const gone of ["18:00", "40", "maxMin", "thai", "casual", "outdoor", "Evvia", "quiet"])
      expect(text, gone).not.toContain(gone);
  });

  it('keeps "nothing I can\'t eat" as an answer, and nothing at all from someone who said nothing', () => {
    const empty = emptyMemberState();
    const none: MemberState = { ...empty, chat: { ...empty.chat, answered: ["time", "diet"] } };
    expect(remember(none)).toEqual({ version: 1, nothingOffLimits: true });
    expect(hasMemory(remember(emptyMemberState()))).toBe(false);
  });

  it("lets the latest answer win, thing by thing, and leaves alone what a chat did not touch", () => {
    // A later plan with no map: no start point was ever asked for. Diet changed to vegan, nothing ruled out.
    const empty = emptyMemberState();
    const later: MemberState = {
      ...empty,
      prefs: { version: 1, dietary: ["vegan"], cuisine: { scores: { thai_restaurant: 1 }, strength: "mild" } },
      chat: { ...empty.chat, answered: ["time", "diet"] },
    };
    expect(mergeMemory(KEPT, later)).toEqual({
      version: 1,
      dietary: ["vegan"],
      // The allergy went with the old answer to "anything you can't eat?": the question was answered afresh.
      // Food came up and nothing was ruled out, so the old lists are gone too.
      startPoint: QUAD,
      travelMode: "drive",
      seats: 2,
      quickPlaces: "no",
    });
  });

  it("forgets one thing at a time", () => {
    expect(forgetItem(KEPT, "diet")).not.toHaveProperty("dietary");
    expect(forgetItem(KEPT, "start")).not.toHaveProperty("startPoint");
    expect(forgetItem(KEPT, "car")).not.toHaveProperty("seats");
    let left = KEPT;
    for (const item of MEMORY_ITEMS) left = forgetItem(left, item);
    expect(hasMemory(left)).toBe(false);
  });

  it("reads a stored value that no longer fits as nothing remembered", () => {
    expect(parseMemory({ version: 1, dietary: ["carnivore"] })).toEqual({ version: 1 });
    expect(parseMemory("nonsense")).toEqual({ version: 1 });
  });
});

describe("how it is said back", () => {
  it("lists each remembered thing for the account page, in words", () => {
    expect(describeMemory(KEPT).map((m) => `${m.label}: ${m.text}`)).toEqual([
      "Diet: vegetarian",
      "Allergies: tree nuts",
      "Won't eat: seafood",
      "Would rather not have: Indian",
      "Usually coming from: Stanford campus",
      "Usually travel: by car",
      "Car: you drive, with room for 2",
      "Quick counter places: you'd rather sit down",
    ]);
    expect(describeMemory({ version: 1 })).toEqual([]);
  });

  it("asks, in the opening message, whether it is still right", () => {
    expect(recallQuestion(KEPT)).toBe(
      "From last time I have: vegetarian; allergy: tree nuts; no seafood; rather not Indian; coming from Stanford campus; driving, with room for 2; a sit-down place. Is that still right? Say yes, or tell me what changed.",
    );
    expect(recallQuestion({ version: 1, nothingOffLimits: true, travelMode: "bike" })).toContain(
      "nothing you can't eat; by bike.",
    );
  });
});

describe("nothing is recorded before they say yes", () => {
  const offered = (): MemberState => ({ ...emptyMemberState(), recall: { memory: KEPT, status: "offered" } });

  it("treats someone who has only been offered it as having said nothing", () => {
    const state = offered();
    expect(state.prefs).toEqual({ version: 1 });
    expect(missingRequired(state)).toContain("diet");
    expect(describeState(state)).toEqual([]);
  });

  it("records it on a yes: the diet question is answered, the start and the car are there", () => {
    for (const yes of ["yes", "Yep!", "still right", "same as last time", "that's right."]) {
      const after = recalled(offered(), yes);
      expect(after.recall?.status, yes).toBe("confirmed");
      expect(after.prefs).toMatchObject({
        dietary: ["vegetarian"],
        cuisine: { excluded: ["seafood_restaurant"], avoided: ["indian_restaurant"] },
        ride: { seats: 2 },
        quickPlaces: "no",
        notes: [{ type: "allergy", text: "tree nuts" }],
      });
      expect(after.startPoint).toEqual(QUAD);
      expect(after.travelMode).toBe("drive");
      expect(missingRequired(after)).not.toContain("diet");
    }
  });

  it("records nothing on a no, and leaves the offer open on anything else", () => {
    const no = recalled(offered(), "no");
    expect(no.recall?.status).toBe("declined");
    expect(no.prefs).toEqual({ version: 1 });
    const other = recalled(offered(), "dinner after 7 please");
    expect(other.recall?.status).toBe("offered");
    expect(other.prefs).toEqual({ version: 1 });
    // "No restrictions" is an answer about food, not a yes to the offer.
    expect(recalled(offered(), "no restrictions").recall?.status).toBe("offered");
  });

  it("answers it once: a later yes to something else changes nothing", () => {
    const declined: MemberState = { ...emptyMemberState(), recall: { memory: KEPT, status: "declined" } };
    expect(recalled(declined, "yes")).toBe(declined);
    expect(recalled(emptyMemberState(), "yes").prefs).toEqual({ version: 1 });
  });

  it("does not override what they have already said in this chat", () => {
    const said: MemberState = {
      ...offered(),
      prefs: { version: 1, dietary: ["halal"], cuisine: { scores: { seafood_restaurant: 1 }, strength: "mild" } },
      startPoint: { label: "Downtown", lat: 37.44, lng: -122.16 },
    };
    const after = applyRemembered(said, KEPT);
    expect(after.prefs.dietary).toEqual(["halal"]);
    expect(after.startPoint?.label).toBe("Downtown");
    // They asked for seafood now: the remembered "no seafood" does not come back.
    expect(after.prefs.cuisine?.excluded ?? []).not.toContain("seafood_restaurant");
    expect(after.prefs.cuisine?.avoided).toEqual(["indian_restaurant"]);
  });
});

describe("the assistant and the offer", () => {
  const offered = (): MemberState => ({ ...emptyMemberState(), recall: { memory: KEPT, status: "offered" } });
  const out = (extra: Partial<AssistantOutput>): AssistantOutput => ({
    reply: "Got it.",
    onTopic: true,
    asks: "none",
    update: {},
    ...extra,
  });

  it("tells the model what is on offer and that none of it is recorded, only while it is unanswered", () => {
    const block = stateBlock(offered());
    expect(block).toContain("Remembered from an earlier plan, offered in your opening message and NOT recorded yet");
    expect(block).toContain("Diet: vegetarian");
    expect(block).toContain("Usually coming from: Stanford campus");
    expect(block).toContain("Recorded so far, in words: nothing yet");
    expect(stateBlock(recalled(offered(), "yes"))).not.toContain("NOT recorded yet");
    expect(stateBlock(emptyMemberState())).not.toContain("Remembered from an earlier plan");
    expect(TOOL.input_schema.properties.recall.enum).toEqual(["confirm", "decline"]);
  });

  it("records it when the model says they confirmed, in whatever words", () => {
    const res = applyAssistantOutput(offered(), out({ recall: "confirm" }), [], "yeah that all still holds");
    expect(res.state.recall?.status).toBe("confirmed");
    expect(res.state.prefs.dietary).toEqual(["vegetarian"]);
  });

  it("records it on a bare yes even when the model says nothing about it", () => {
    const res = applyAssistantOutput(offered(), out({}), [], "yes");
    expect(res.state.prefs.dietary).toEqual(["vegetarian"]);
    expect(res.state.chat.answered).toContain("diet");
  });

  it("keeps the rest and drops what changed: yes, but not vegetarian any more", () => {
    const res = applyAssistantOutput(
      offered(),
      out({ recall: "confirm", forget: ["dietary"] }),
      [],
      "yes, but I'm not vegetarian any more",
    );
    expect(res.state.prefs.dietary).toBeUndefined();
    expect(res.state.prefs.ride).toEqual({ seats: 2 });
    expect(res.state.startPoint).toEqual(QUAD);
  });

  it("drops just what they say no longer holds: I eat fish now", () => {
    const res = applyAssistantOutput(
      offered(),
      out({ recall: "confirm", recallExcept: ["fish"] }),
      [],
      "Yes, except I eat fish now",
    );
    // Seafood is off the list of what they will not eat; the rest of it is recorded.
    expect(res.state.prefs.cuisine?.excluded).toBeUndefined();
    expect(res.state.prefs.cuisine?.avoided).toEqual(["indian_restaurant"]);
    expect(res.state.prefs.dietary).toEqual(["vegetarian"]);
    expect(res.state.prefs.notes).toEqual([{ type: "allergy", text: "tree nuts" }]);
  });

  it("names what no longer holds in their words: a diet, the car, the start, the allergies", () => {
    expect(withoutExceptions(KEPT, ["vegetarian"]).dietary).toBeUndefined();
    const noCar = withoutExceptions(KEPT, ["car"]);
    expect(noCar.seats).toBeUndefined();
    expect(noCar.travelMode).toBeUndefined();
    expect(withoutExceptions(KEPT, ["start"]).startPoint).toBeUndefined();
    expect(withoutExceptions(KEPT, ["allergies"]).allergies).toBeUndefined();
    expect(withoutExceptions(KEPT, ["Indian"]).avoided).toBeUndefined();
    // A word that names nothing changes nothing.
    expect(withoutExceptions(KEPT, ["the weather", ""])).toEqual(KEPT);
  });

  it('takes "all the same, but…" as a yes even when the model calls it a no', () => {
    // What the real model did: decline, which threw the diet away with the car.
    const res = applyAssistantOutput(
      offered(),
      out({ recall: "decline", update: { travel: { mode: "bike" } } }),
      [],
      "all the same, but I'm coming by bike this time and can't drive anyone",
    );
    expect(res.state.recall?.status).toBe("confirmed");
    expect(res.state.prefs.dietary).toEqual(["vegetarian"]);
    // Biking this time: the remembered car and its seats do not come along.
    expect(res.state.travelMode).toBe("bike");
    expect(res.state.prefs.ride).toBeUndefined();
    // A plain no is still a no.
    const no = applyAssistantOutput(offered(), out({ recall: "decline" }), [], "no, none of that applies anymore");
    expect(no.state.recall?.status).toBe("declined");
    expect(no.state.prefs.dietary).toBeUndefined();
  });

  it("lets a change said in the same message win over what was remembered", () => {
    const res = applyAssistantOutput(
      offered(),
      out({ recall: "confirm", update: { ride: { seats: 4 } } }),
      [],
      "yes, and I can take 4 people this time",
    );
    expect(res.state.prefs.ride).toEqual({ seats: 4 });
  });

  it("ignores a recall word that is not one of the two, and one when nothing is on offer", () => {
    expect(applyAssistantOutput(offered(), out({ recall: "maybe" }), [], "hm").state.recall?.status).toBe("offered");
    expect(applyAssistantOutput(emptyMemberState(), out({ recall: "confirm" }), [], "hm").state.prefs).toEqual({
      version: 1,
    });
  });

  it("reads a bare yes without a model too", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const history: ChatTurn[] = [
      { role: "assistant", content: `${OPENING_MESSAGE} ${recallQuestion(KEPT)}` },
      { role: "user", content: "yes" },
    ];
    const turn = await assistantTurn(history, offered(), RESTAURANTS);
    expect(turn.source).toBe("rules");
    expect(turn.state.recall?.status).toBe("confirmed");
    expect(turn.state.prefs.dietary).toEqual(["vegetarian"]);
    expect(turn.changed).toBe(true);
  });
});

describe("from one plan to the next", () => {
  beforeEach(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GOOGLE_PLACES_API_KEY;
    // Awaited: a guest is created without the slow password hash, and would otherwise be emptied out with the rest.
    await resetDbForTests();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  let n = 0;
  const makeUser = (name: string) =>
    createUser({ email: `${name}${n++}@memory.dev`, displayName: name, password: "password123" });
  /** Finish a plan's chat with these answers, as the assistant would have recorded them. */
  async function finish(eventId: string, userId: string, state: MemberState) {
    const client = await db();
    await client.execute({
      sql: "UPDATE members SET constraints_enc = ? WHERE event_id = ? AND user_id = ?",
      args: [encryptJson(state, scope.constraints(eventId, userId)), eventId, userId],
    });
    await setReady(eventId, userId, true);
  }

  it("saves it when they press done, and offers it in the opening message of their next plan", async () => {
    const dana = await makeUser("Dana");
    const first = await createEvent(dana.id, "First dinner");
    expect((await getMyMessages(first.id, dana.id))[0].content).toBe(OPENING_MESSAGE);
    expect(await getMemory(dana.id)).toBeNull();

    await finish(first.id, dana.id, finished());
    expect(await getMemory(dana.id)).toEqual(KEPT);

    const second = await createEvent(dana.id, "Second dinner");
    const opening = (await getMyMessages(second.id, dana.id))[0].content;
    expect(opening).toBe(`${OPENING_MESSAGE} ${recallQuestion(KEPT)}`);
    // Offered, not recorded: in the new plan they have said nothing yet.
    const state = await getMyConstraints(second.id, dana.id);
    expect(state.recall).toEqual({ memory: KEPT, status: "offered" });
    expect(state.prefs).toEqual({ version: 1 });
    await expect(setReady(second.id, dana.id, true)).rejects.toThrow(/still needs/);
  });

  it("offers it when they join someone else's plan as well", async () => {
    const dana = await makeUser("Dana");
    const eli = await makeUser("Eli");
    await finish((await createEvent(dana.id, "First")).id, dana.id, finished());
    const theirs = await createEvent(eli.id, "Eli's dinner");
    await joinEvent(theirs.inviteCode, dana.id);
    expect((await getMyMessages(theirs.id, dana.id))[0].content).toContain("From last time I have: vegetarian");
    // Eli has finished nothing: an ordinary opening.
    expect((await getMyMessages(theirs.id, eli.id))[0].content).toBe(OPENING_MESSAGE);
  });

  it("is not saved by reopening answers, only by being done", async () => {
    const dana = await makeUser("Dana");
    const plan = await createEvent(dana.id, "Dinner");
    const client = await db();
    await client.execute({
      sql: "UPDATE members SET constraints_enc = ? WHERE event_id = ? AND user_id = ?",
      args: [encryptJson(finished(), scope.constraints(plan.id, dana.id)), plan.id, dana.id],
    });
    await setReady(plan.id, dana.id, false);
    expect(await getMemory(dana.id)).toBeNull();
  });

  it("remembers nothing for a guest", async () => {
    const guest = await createGuest({ displayName: "Guest" });
    const host = await makeUser("Host");
    const plan = await createEvent(host.id, "Dinner");
    await joinEvent(plan.inviteCode, guest.id);
    await finish(plan.id, guest.id, finished());
    expect(await getMemory(guest.id)).toBeNull();
  });

  it("forgets one thing, or all of it, and then offers only what is left", async () => {
    const dana = await makeUser("Dana");
    await finish((await createEvent(dana.id, "First")).id, dana.id, finished());
    await forgetMemory(dana.id, "diet");
    await forgetMemory(dana.id, "allergies");
    expect(await getMemory(dana.id)).not.toHaveProperty("dietary");
    const next = await createEvent(dana.id, "Second");
    const opening = (await getMyMessages(next.id, dana.id))[0].content;
    expect(opening).not.toContain("vegetarian");
    expect(opening).toContain("coming from Stanford campus");

    await forgetMemory(dana.id, "all");
    expect(await getMemory(dana.id)).toBeNull();
    const third = await createEvent(dana.id, "Third");
    expect((await getMyMessages(third.id, dana.id))[0].content).toBe(OPENING_MESSAGE);
  });

  it("is stored where only that person's key opens it, and goes with the account", async () => {
    const dana = await makeUser("Dana");
    await finish((await createEvent(dana.id, "First")).id, dana.id, finished());
    const client = await db();
    const { rows } = await client.execute({ sql: "SELECT memory_enc FROM users WHERE id = ?", args: [dana.id] });
    const stored = String(rows[0].memory_enc);
    expect(stored).not.toContain("vegetarian");
    expect(stored).not.toContain("Stanford");
    await deleteAccount(dana.id);
    expect(await getMemory(dana.id)).toBeNull();
    expect((await client.execute({ sql: "SELECT 1 FROM users WHERE id = ?", args: [dana.id] })).rows).toHaveLength(0);
  });

  // People who pressed "I'm done" before anything was remembered: their account has nothing written.
  describe("for chats finished before this existed", () => {
    /** As the database was then: the chat is finished and nothing has been kept. */
    async function finishedBefore(userId: string, title: string, state: MemberState) {
      const plan = await createEvent(userId, title);
      await finish(plan.id, userId, state);
      const client = await db();
      await client.execute({ sql: "UPDATE users SET memory_enc = NULL WHERE id = ?", args: [userId] });
      return plan;
    }

    it("reads the finished chat the first time it matters, for the account page and the next plan", async () => {
      const dana = await makeUser("Dana");
      await finishedBefore(dana.id, "Old dinner", finished());
      expect(await getMemory(dana.id)).toBeNull();
      expect(await myMemory(dana.id)).toEqual(KEPT);
      // Kept from then on, not worked out again each time.
      expect(await getMemory(dana.id)).toEqual(KEPT);

      const eli = await makeUser("Eli");
      await finishedBefore(eli.id, "Old dinner", finished());
      const next = await createEvent(eli.id, "New dinner");
      expect((await getMyMessages(next.id, eli.id))[0].content).toBe(`${OPENING_MESSAGE} ${recallQuestion(KEPT)}`);
    });

    it("takes nothing from a chat they are not done with", async () => {
      const dana = await makeUser("Dana");
      const plan = await finishedBefore(dana.id, "Old dinner", finished());
      await setReady(plan.id, dana.id, false);
      const client = await db();
      await client.execute({ sql: "UPDATE users SET memory_enc = NULL WHERE id = ?", args: [dana.id] });
      expect(await myMemory(dana.id)).toBeNull();
    });

    it("lets the chat finished last win", async () => {
      const dana = await makeUser("Dana");
      await finishedBefore(dana.id, "Older", finished());
      const later = finished();
      await finishedBefore(dana.id, "Newer", { ...later, prefs: { ...later.prefs, dietary: ["vegan"] } });
      expect((await myMemory(dana.id))?.dietary).toEqual(["vegan"]);
    });

    it("does not bring back what they asked to be forgotten", async () => {
      const dana = await makeUser("Dana");
      await finishedBefore(dana.id, "Old dinner", finished());
      expect(await myMemory(dana.id)).toEqual(KEPT);
      await forgetMemory(dana.id, "all");
      expect(await myMemory(dana.id)).toBeNull();
      const next = await createEvent(dana.id, "New dinner");
      expect((await getMyMessages(next.id, dana.id))[0].content).toBe(OPENING_MESSAGE);
    });

    it("remembers nothing for a guest", async () => {
      const guest = await createGuest({ displayName: "Guest" });
      expect(await myMemory(guest.id)).toBeNull();
    });
  });
});
