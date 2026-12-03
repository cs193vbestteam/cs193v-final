import { describe, expect, it } from "vitest";
import {
  MEAL_MINUTES,
  calendarFileName,
  fold,
  googleCalendarUrl,
  planCalendar,
  zonedTime,
  type PlanCalendarEvent,
} from "@/lib/calendar";

/** The calendar file behind "Add to calendar" (src/lib/calendar.ts). Pure: no network, no clock. */

const PLAN: PlanCalendarEvent = {
  planId: "013b18f4-47c8-4ef0-b9cd-764b12e591a9",
  title: "Friday dinner",
  date: "2026-12-03",
  startTime: "18:00",
  place: "Gott's Palo Alto",
  address: "855 El Camino Real #65, Palo Alto, CA 94301, USA",
  mapsUrl: "https://maps.google.com/?cid=123",
  url: "https://settle.example/e/080070",
  decidedAt: Date.UTC(2026, 10, 29, 6, 30, 0),
};
/** The file's lines with folding undone, as a calendar reads them. */
const linesOf = (file: string) => file.replace(/\r\n /g, "").split("\r\n");
const value = (file: string, name: string) =>
  linesOf(file)
    .find((l) => l.startsWith(`${name}:`))
    ?.slice(name.length + 1);

describe("a clock time in the plan's time zone", () => {
  it("is eight hours behind UTC in winter and seven in summer", () => {
    expect(new Date(zonedTime("2026-12-03", "18:00")!).toISOString()).toBe("2026-12-04T02:00:00.000Z");
    expect(new Date(zonedTime("2026-07-10", "18:00")!).toISOString()).toBe("2026-07-11T01:00:00.000Z");
  });

  it("is right on the days the clocks change", () => {
    // 8 March 2026: clocks go forward at 2 AM. 1 November 2026: back.
    expect(new Date(zonedTime("2026-03-08", "10:00")!).toISOString()).toBe("2026-03-08T17:00:00.000Z");
    expect(new Date(zonedTime("2026-11-01", "10:00")!).toISOString()).toBe("2026-11-01T18:00:00.000Z");
  });

  it("refuses what is not a date or a time", () => {
    expect(zonedTime("2026-02-30", "18:00")).toBeNull();
    expect(zonedTime("tomorrow", "18:00")).toBeNull();
    expect(zonedTime("2026-12-03", "25:00")).toBeNull();
    expect(zonedTime("2026-12-03", "evening")).toBeNull();
  });
});

describe("the calendar file of a settled plan", () => {
  const file = planCalendar(PLAN)!;

  it("is one event, in the form calendars read", () => {
    const lines = linesOf(file);
    expect(lines.slice(0, 2)).toEqual(["BEGIN:VCALENDAR", "VERSION:2.0"]);
    expect(lines.filter((l) => l === "BEGIN:VEVENT")).toHaveLength(1);
    expect(lines.at(-2)).toBe("END:VCALENDAR");
    // Lines end with CR LF, the last one included, and none is longer than 75 bytes.
    expect(file.endsWith("\r\n")).toBe(true);
    expect(file.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    for (const line of file.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  });

  it("starts at the plan's time, in UTC, and lasts the length of a meal", () => {
    expect(value(file, "DTSTART")).toBe("20261204T020000Z");
    expect(value(file, "DTEND")).toBe("20261204T033000Z");
    expect(MEAL_MINUTES).toBe(90);
  });

  it("says what, where and how to get back to the plan", () => {
    expect(value(file, "SUMMARY")).toBe("Friday dinner at Gott's Palo Alto");
    expect(value(file, "LOCATION")).toBe("Gott's Palo Alto\\, 855 El Camino Real #65\\, Palo Alto\\, CA 94301\\, USA");
    expect(value(file, "URL")).toBe(PLAN.url);
    expect(value(file, "DESCRIPTION")).toContain(PLAN.url);
    expect(value(file, "DESCRIPTION")).toContain(PLAN.mapsUrl);
  });

  it("has no link back to the plan when it is not given one: the file a ticket's holder gets", () => {
    const { url, ...withoutLink } = PLAN;
    const file = planCalendar(withoutLink)!;
    expect(file).not.toMatch(/^URL:/m);
    expect(file.replace(/\r\n /g, "")).not.toContain(url);
    expect(value(file, "DESCRIPTION")).toContain("the plan your group settled on");
    expect(file).toContain("END:VEVENT");
  });

  it("does without an address or a Maps link", () => {
    const bare = planCalendar({ ...PLAN, address: undefined, mapsUrl: undefined })!;
    expect(value(bare, "LOCATION")).toBe("Gott's Palo Alto");
    expect(value(bare, "DESCRIPTION")).not.toContain("maps");
  });

  it("is the same event after a re-run, and a newer one", () => {
    const later = planCalendar({ ...PLAN, place: "Terun Pizza", decidedAt: PLAN.decidedAt + 60_000 })!;
    expect(value(later, "UID")).toBe(value(file, "UID"));
    expect(Number(value(later, "SEQUENCE"))).toBeGreaterThan(Number(value(file, "SEQUENCE")));
    expect(Number(value(file, "SEQUENCE"))).toBeLessThan(2 ** 31);
  });

  it("escapes what a title or a place name can hold", () => {
    const odd = planCalendar({ ...PLAN, title: "Dinner; drinks, maybe\nBEGIN:VEVENT", place: "A\\B" })!;
    expect(value(odd, "SUMMARY")).toBe("Dinner\; drinks\\, maybe\\nBEGIN:VEVENT at A\\\\B");
    // The line break in the title did not start a second event.
    expect(linesOf(odd).filter((l) => l === "BEGIN:VEVENT")).toHaveLength(1);
  });

  it("is not made for a plan whose date or time cannot be read", () => {
    expect(planCalendar({ ...PLAN, date: "" })).toBeNull();
    expect(planCalendar({ ...PLAN, startTime: "late" })).toBeNull();
  });
});

describe("the link that opens Google Calendar", () => {
  it("fills in the same event as the file: what, when, where and the links", () => {
    const url = new URL(googleCalendarUrl(PLAN)!);
    expect(url.origin + url.pathname).toBe("https://calendar.google.com/calendar/render");
    const q = url.searchParams;
    expect(q.get("action")).toBe("TEMPLATE");
    expect(q.get("text")).toBe("Friday dinner at Gott's Palo Alto");
    expect(q.get("dates")).toBe("20261204T020000Z/20261204T033000Z");
    expect(q.get("location")).toBe("Gott's Palo Alto, 855 El Camino Real #65, Palo Alto, CA 94301, USA");
    expect(q.get("details")).toContain(PLAN.url);
    expect(q.get("details")).toContain(PLAN.mapsUrl);
  });

  it("keeps a title with an ampersand or a hash in one piece", () => {
    const q = new URL(googleCalendarUrl({ ...PLAN, title: "Tom & Ann #1" })!).searchParams;
    expect(q.get("text")).toBe("Tom & Ann #1 at Gott's Palo Alto");
    expect([...q.keys()].sort()).toEqual(["action", "dates", "details", "location", "text"]);
  });

  it("is not made for a plan whose date or time cannot be read", () => {
    expect(googleCalendarUrl({ ...PLAN, startTime: "late" })).toBeNull();
  });
});

describe("folding and the file name", () => {
  it("never cuts a character in two", () => {
    const folded = fold(`SUMMARY:${"晚餐".repeat(40)}`);
    for (const line of folded.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    expect(folded.replace(/\r\n /g, "")).toBe(`SUMMARY:${"晚餐".repeat(40)}`);
  });

  it("names the file after the plan", () => {
    expect(calendarFileName("Friday dinner")).toBe("Friday-dinner.ics");
    expect(calendarFileName('../"; rm')).toBe("rm.ics");
    expect(calendarFileName("晚餐")).toBe("plan.ics");
  });
});
