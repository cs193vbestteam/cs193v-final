import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/e/[code]/calendar.ics/route";
import { GET as ticketGET } from "@/app/t/[id]/calendar.ics/route";
import { createUser, type User } from "@/lib/auth";
import { ticketKey } from "@/lib/crypto";
import { resetDbForTests } from "@/lib/db";
import { createEvent, getResult, joinEvent, runNegotiation, sendMessage, setReady } from "@/lib/events";
import { upcomingSaturday } from "./fixtures/plan-date";

/**
 * The address "Add to calendar" points at (src/app/e/[code]/calendar.ics/route.ts): who gets
 * the file, and that it is the plan the page shows. The file's contents are in calendar.test.ts.
 */

let signedIn: User | null = null;
vi.mock("@/lib/session", () => ({ currentUser: async () => signedIn }));

beforeEach(() => {
  delete process.env.ANTHROPIC_API_KEY; // the rule-based reader: no network
  delete process.env.GOOGLE_PLACES_API_KEY;
  resetDbForTests();
  signedIn = null;
});

let n = 0;
const makeUser = (name: string) =>
  createUser({ email: `${name}${n++}@test.dev`, displayName: name, password: "password123" });
const fetchFile = (code: string, key?: string) =>
  GET(
    new Request(`http://settle.test/e/${code}/calendar.ics${key ? `?k=${key}` : ""}`, {
      headers: { host: "settle.test" },
    }),
    { params: Promise.resolve({ code }) },
  );

/** The address on a ticket: by the plan's id, with the key. */
const fetchTicket = (id: string, key?: string) =>
  ticketGET(new Request(`http://settle.test/t/${id}/calendar.ics${key ? `?k=${key}` : ""}`), {
    params: Promise.resolve({ id }),
  });

async function settledPlan() {
  const a = await makeUser("Alice");
  const b = await makeUser("Bob");
  const event = await createEvent(a.id, "Saturday dinner", null, "meal", upcomingSaturday());
  await joinEvent(event.inviteCode, b.id);
  for (const user of [a, b]) {
    await sendMessage(event.id, user.id, "dinner, $40, 20 minutes, no restrictions");
    await setReady(event.id, user.id, true);
  }
  await runNegotiation(event.id, a.id);
  return { a, b, event };
}

describe("the calendar file of a plan", () => {
  it("is given to a member, as a calendar file named after the plan", async () => {
    const { b, event } = await settledPlan();
    signedIn = b;
    const res = await fetchFile(event.inviteCode);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Saturday-dinner.ics"');
    expect(res.headers.get("cache-control")).toContain("no-store");

    const file = (await res.text()).replace(/\r\n /g, "");
    const result = (await getResult(event.id, b.id))!;
    const place = result.places[result.proposal!.restaurantId];
    expect(file).toContain(`SUMMARY:Saturday dinner at ${place.name}`);
    expect(file).toContain(`UID:${event.id}@settle`);
    expect(file).toContain(`URL:http://settle.test/e/${event.inviteCode}`);
    // Nothing about the people: no name, no email.
    expect(file).not.toMatch(/Alice|Bob|@test\.dev/);
  });

  it("is not given to someone who is not signed in, or not in the plan", async () => {
    const { event } = await settledPlan();
    expect((await fetchFile(event.inviteCode)).status).toBe(404);
    signedIn = await makeUser("Eve");
    const res = await fetchFile(event.inviteCode);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not found");
  });

  it("is not given while the plan is out of date: someone has reopened their answers", async () => {
    const { a, b, event } = await settledPlan();
    signedIn = a;
    expect((await fetchFile(event.inviteCode)).status).toBe(200);
    await setReady(event.id, b.id, false);
    expect((await fetchFile(event.inviteCode)).status).toBe(404);
    // Done again with a changed answer, but not re-run: the page still calls it "Best so far".
    await sendMessage(event.id, b.id, "make it $60");
    await setReady(event.id, b.id, true);
    expect((await fetchFile(event.inviteCode)).status).toBe(404);
    await runNegotiation(event.id, a.id);
    expect((await fetchFile(event.inviteCode)).status).toBe(200);
  });

  it("does not exist for a plan that is not settled, or a code that is no plan", async () => {
    const a = await makeUser("Alice");
    const event = await createEvent(a.id, "Saturday dinner", null, "meal", upcomingSaturday());
    signedIn = a;
    expect((await fetchFile(event.inviteCode)).status).toBe(404);
    expect((await fetchFile("000000")).status).toBe(404);
  });
});

describe("the calendar file, by the key on the plan's ticket", () => {
  const keyOf = async (eventId: string, memberId: string) =>
    ticketKey(eventId, (await getResult(eventId, memberId))!.decidedAt);

  it("is given to whoever holds the key: not signed in, or signed in and not in the plan", async () => {
    const { a, event } = await settledPlan();
    const key = await keyOf(event.id, a.id);
    const res = await fetchTicket(event.id, key);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    const file = (await res.text()).replace(/\r\n /g, "");
    expect(file).toContain(`UID:${event.id}@settle`);
    expect(file).toContain("SUMMARY:Saturday dinner at ");
    expect(file).not.toMatch(/Alice|Bob|@test\.dev/);
    signedIn = await makeUser("Eve");
    expect((await fetchTicket(event.id, key)).status).toBe(200);
  });

  // A ticket is a picture that gets passed on. Whoever is shown it gets the place and the time,
  // and nothing they could join the plan with.
  it("has the plan's invite code neither in its address nor in the file", async () => {
    const { a, event } = await settledPlan();
    const key = await keyOf(event.id, a.id);
    const file = (await (await fetchTicket(event.id, key)).text()).replace(/\r\n /g, "");
    expect(file).not.toContain(event.inviteCode);
    expect(file).not.toMatch(/^URL:/m);
    expect(file).not.toContain("/e/");
    // The member's own file still links back to the plan.
    signedIn = a;
    expect(await (await fetchFile(event.inviteCode)).text()).toContain(`/e/${event.inviteCode}`);
  });

  it("is not given for a wrong key, no key, another plan's key, or something that is no plan's id", async () => {
    const { a, event } = await settledPlan();
    const other = await settledPlan();
    const key = await keyOf(event.id, a.id);
    expect((await fetchTicket(event.id)).status).toBe(404);
    expect((await fetchTicket(event.id, "x")).status).toBe(404);
    expect((await fetchTicket(event.id, key.slice(0, -1) + (key.endsWith("A") ? "B" : "A"))).status).toBe(404);
    expect((await fetchTicket(other.event.id, key)).status).toBe(404);
    expect((await fetchTicket("00000000-0000-4000-8000-000000000000", key)).status).toBe(404);
    // The invite code is not an id: the ticket's address cannot be reached with it.
    expect((await fetchTicket(event.inviteCode, key)).status).toBe(404);
  });

  it("stops working when the plan is out of date, and for good once it is re-run", async () => {
    const { a, b, event } = await settledPlan();
    const key = await keyOf(event.id, a.id);
    await setReady(event.id, b.id, false);
    expect((await fetchTicket(event.id, key)).status).toBe(404);
    await sendMessage(event.id, b.id, "make it $60");
    await setReady(event.id, b.id, true);
    await new Promise((r) => setTimeout(r, 5));
    await runNegotiation(event.id, a.id);
    expect((await fetchTicket(event.id, key)).status).toBe(404);
    expect((await fetchTicket(event.id, await keyOf(event.id, a.id))).status).toBe(200);
  });

  // Tickets made before the address changed carry the plan's own address with the key.
  it("still works from an earlier ticket's address, which sends a good key on and nothing else", async () => {
    const { a, event } = await settledPlan();
    const key = await keyOf(event.id, a.id);
    const res = await fetchFile(event.inviteCode, key);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`/t/${event.id}/calendar.ics?k=${key}`);
    expect(await res.text()).toBe("");
    expect((await fetchFile(event.inviteCode, "x")).status).toBe(404);
    expect((await fetchFile("000000", key)).status).toBe(404);
  });
});
