import { beforeEach, describe, expect, it } from "vitest";
import { createGuest, createUser } from "@/lib/auth";
import { db, resetDbForTests } from "@/lib/db";
import {
  canRerun,
  createEvent,
  getResult,
  issuedAt,
  joinEvent,
  leavePlan,
  pickOption,
  planPulse,
  runNegotiation,
  sendMessage,
  setReady,
} from "@/lib/events";
import { byVotes, nextVote, optionKey, withVote, NO_VOTES } from "@/lib/option-votes";
import { castVote, optionVotes } from "@/lib/votes";

/**
 * Voting the options of a plan up or down: one vote per member per option, up and down replace
 * each other, everyone sees the counts, nobody sees who, and the stored votes are encrypted.
 */

beforeEach(async () => {
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GOOGLE_PLACES_API_KEY;
  await resetDbForTests();
});

let n = 0;
const makeUser = (name: string) =>
  createUser({ email: `${name}${n++}@test.dev`, displayName: name, password: "password123" });
const ANSWER = "dinner at 7pm works, up to $60 per person, 30 minutes away at most, no restrictions";

async function decidedPlan() {
  const a = await makeUser("Alice");
  const b = await makeUser("Bob");
  const c = await createGuest({ displayName: "Cara" });
  const event = await createEvent(a.id, "Dinner");
  for (const u of [b, c]) await joinEvent(event.inviteCode, u.id);
  for (const u of [a, b, c]) {
    await sendMessage(event.id, u.id, ANSWER);
    await setReady(event.id, u.id, true);
  }
  const result = await runNegotiation(event.id, a.id);
  const keys = (result.options?.length ? result.options.map((o) => o.proposal) : [result.proposal!]).map(optionKey);
  return { a, b, c, event, keys };
}

describe("the order of the list", () => {
  it("puts the most net votes first and keeps best fit first among equals", () => {
    const items = ["p", "q", "r", "s"].map((key) => ({ key }));
    expect(byVotes(items, {}).map((i) => i.key)).toEqual(["p", "q", "r", "s"]);
    const counts = { r: { up: 2, down: 0 }, p: { up: 1, down: 2 }, s: { up: 1, down: 0 } };
    expect(byVotes(items, counts).map((i) => i.key)).toEqual(["r", "s", "q", "p"]);
  });

  it("toggles a vote off when pressed again, and switches between up and down", () => {
    expect(nextVote(undefined, 1)).toBe(1);
    expect(nextVote(1, 1)).toBeNull();
    expect(nextVote(1, -1)).toBe(-1);
    expect(nextVote(-1, -1)).toBeNull();
    const up = withVote(NO_VOTES, "p", 1);
    expect(up.counts.p).toEqual({ up: 1, down: 0 });
    const down = withVote(up, "p", -1);
    expect(down.counts.p).toEqual({ up: 0, down: 1 });
    expect(withVote(down, "p", null)).toEqual({ counts: { p: { up: 0, down: 0 } }, mine: {} });
  });
});

describe("votes on a plan's options", () => {
  it("counts each member once per option, up and down replacing each other", async () => {
    const { a, b, c, event, keys } = await decidedPlan();
    const [first, second] = keys;
    await castVote(event.id, a.id, first, 1);
    await castVote(event.id, b.id, first, 1);
    await castVote(event.id, c.id, first, -1); // a guest votes too
    await castVote(event.id, a.id, first, 1); // the same vote again changes nothing
    expect((await optionVotes(event.id, a.id)).counts[first]).toEqual({ up: 2, down: 1 });
    await castVote(event.id, a.id, first, -1);
    expect((await optionVotes(event.id, a.id)).counts[first]).toEqual({ up: 1, down: 2 });
    await castVote(event.id, a.id, first, null);
    expect((await optionVotes(event.id, a.id)).counts[first]).toEqual({ up: 1, down: 1 });
    if (second) {
      await castVote(event.id, a.id, second, 1);
      const seen = await optionVotes(event.id, a.id);
      expect(seen.counts[second]).toEqual({ up: 1, down: 0 });
      expect(seen.counts[first]).toEqual({ up: 1, down: 1 });
    }
  });

  it("tells each member their own votes and only counts of everyone else's", async () => {
    const { a, b, event, keys } = await decidedPlan();
    await castVote(event.id, a.id, keys[0], 1);
    await castVote(event.id, b.id, keys[0], -1);
    const toB = await optionVotes(event.id, b.id);
    expect(toB.mine).toEqual({ [keys[0]]: -1 });
    expect(toB.counts[keys[0]]).toEqual({ up: 1, down: 1 });
    expect(JSON.stringify(toB)).not.toContain(a.id);
  });

  it("stores votes encrypted, under each member's own key", async () => {
    const { a, event, keys } = await decidedPlan();
    await castVote(event.id, a.id, keys[0], 1);
    const client = await db();
    const { rows } = await client.execute({
      sql: "SELECT votes_enc FROM members WHERE event_id = ? AND user_id = ?",
      args: [event.id, a.id],
    });
    const stored = String(rows[0].votes_enc);
    expect(stored.startsWith("v3.")).toBe(true);
    expect(stored).not.toContain(keys[0]);
  });

  it("refuses outsiders and options that are not on the list", async () => {
    const { event, keys, a } = await decidedPlan();
    const outsider = await makeUser("Mallory");
    await expect(castVote(event.id, outsider.id, keys[0], 1)).rejects.toThrow("not part of this plan");
    await expect(optionVotes(event.id, outsider.id)).rejects.toThrow("not part of this plan");
    await expect(castVote(event.id, a.id, "not-an-option", 1)).rejects.toThrow("no longer on the list");
  });

  it("has nothing to vote on before there is a plan", async () => {
    const a = await makeUser("Alice");
    const event = await createEvent(a.id, "Dinner");
    expect(await optionVotes(event.id, a.id)).toEqual({ counts: {}, mine: {} });
    await expect(castVote(event.id, a.id, "anything", 1)).rejects.toThrow("no longer on the list");
  });

  it("refreshes the other members' pages, and goes with a member who leaves", async () => {
    const { a, b, event, keys } = await decidedPlan();
    const before = await planPulse(event.id, a.id);
    await castVote(event.id, b.id, keys[0], 1);
    expect(await planPulse(event.id, a.id)).not.toBe(before);
    await leavePlan(event.id, b.id);
    expect((await optionVotes(event.id, a.id)).counts[keys[0]]).toBeUndefined();
  });
});

describe("the creator going with an option", () => {
  it("makes that option the plan, for everyone, and keeps the list as it was", async () => {
    const { a, b, event, keys } = await decidedPlan();
    expect(keys.length).toBeGreaterThan(1);
    const before = (await getResult(event.id, b.id))!;
    await pickOption(event.id, a.id, keys[1]);
    const after = (await getResult(event.id, b.id))!;
    expect(optionKey(after.proposal!)).toBe(keys[1]);
    expect(after.status).toBe(before.status);
    expect(after.options).toEqual(before.options);
    // When the options were worked out does not move, so nothing looks changed since; the ticket does.
    expect(after.decidedAt).toBe(before.decidedAt);
    expect(issuedAt(after)).toBeGreaterThanOrEqual(before.decidedAt);
    expect(await canRerun(event.id, a.id)).toBe(false);
    // And back to the best fit.
    await pickOption(event.id, a.id, keys[0]);
    expect(optionKey((await getResult(event.id, b.id))!.proposal!)).toBe(keys[0]);
  });

  it("is for the creator only, and only for options on the list", async () => {
    const { a, b, c, event, keys } = await decidedPlan();
    await expect(pickOption(event.id, b.id, keys[1])).rejects.toThrow("Only the person who created this plan");
    await expect(pickOption(event.id, c.id, keys[1])).rejects.toThrow("Only the person who created this plan");
    await expect(pickOption(event.id, a.id, "not-an-option")).rejects.toThrow("no longer one of the options");
    expect(optionKey((await getResult(event.id, a.id))!.proposal!)).toBe(keys[0]);
  });

  it("refreshes the other members' pages", async () => {
    const { a, b, event, keys } = await decidedPlan();
    const before = await planPulse(event.id, b.id);
    await pickOption(event.id, a.id, keys[1]);
    expect(await planPulse(event.id, b.id)).not.toBe(before);
  });
});
