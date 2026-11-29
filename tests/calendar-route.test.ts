import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/e/[code]/calendar.ics/route";
import { createUser, type User } from "@/lib/auth";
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
const fetchFile = (code: string) =>
  GET(new Request(`http://settle.test/e/${code}/calendar.ics`, { headers: { host: "settle.test" } }), {
    params: Promise.resolve({ code }),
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
