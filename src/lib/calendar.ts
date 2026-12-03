import { PLAN_TIME_ZONE } from "./plan-date";

/**
 * A settled plan as a calendar file (.ics, RFC 5545), for "Add to calendar".
 *
 * It holds only what every member of the plan already sees on the page: the plan's name, the
 * chosen place and its address, the date and start time, and the link back to the plan. Never
 * a name, a preference or a count of people.
 *
 * The link back is the plan's invite link, so it is only in a member's file. The file a ticket's
 * holder gets has none: a ticket is passed around, and its holder must not be handed the way in.
 *
 * - Times are written in UTC, worked out from the plan's own time zone (plan-date.ts), so every
 *   calendar shows the right hour without having to be sent a time zone definition.
 * - A plan has a start time and no end. The event lasts `MEAL_MINUTES`.
 * - The same plan always has the same UID, and a later result a higher SEQUENCE, so a file
 *   downloaded after a re-run replaces the earlier event in a calendar instead of adding a second.
 */

/** How long the event is in the calendar: a plan has no end time of its own. */
export const MEAL_MINUTES = 90;

export type PlanCalendarEvent = {
  /** The plan's id. It names the event, so a re-run updates it. */
  planId: string;
  title: string;
  /** YYYY-MM-DD, in the plan's time zone. */
  date: string;
  /** HH:MM, 24-hour, in the plan's time zone. */
  startTime: string;
  place: string;
  address?: string;
  mapsUrl?: string;
  /** The plan's page, which is its invite link: for a member's file only. */
  url?: string;
  /** When this result was decided, in ms. A later result replaces an earlier one. */
  decidedAt: number;
};

/** How far `zone` is ahead of UTC at this moment, in ms. */
function offsetMs(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wall = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return wall - Math.floor(at / 1000) * 1000;
}

/** The moment a date and clock time in `zone` happen, in ms. Null when they are not a real date and time. */
export function zonedTime(date: string, time: string, zone: string = PLAN_TIME_ZONE): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  const wall = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]));
  if (
    Number.isNaN(wall) ||
    new Date(wall).toISOString().slice(0, 10) !== date ||
    Number(t[1]) > 23 ||
    Number(t[2]) > 59
  )
    return null;
  // The offset depends on the moment, which is what is being worked out: a second pass settles
  // the hours around a clock change.
  const first = wall - offsetMs(wall, zone);
  return wall - offsetMs(first, zone);
}

/** 20261204T020000Z */
const stamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

/** Text as a property value: backslash, semicolon and comma are escaped, a line break becomes \n. */
const text = (value: string) =>
  value
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");

/** A line is at most 75 bytes; a longer one continues on the next line after a space. Never cuts inside a character. */
export function fold(line: string): string {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const out: string[] = [];
  let current = "";
  for (const ch of line) {
    // Continuation lines start with a space, which counts toward their 75.
    if (bytes(current) + bytes(ch) > 75) {
      out.push(current);
      current = " ";
    }
    current += ch;
  }
  out.push(current);
  return out.join("\r\n");
}

/** The calendar file for a settled plan, or null when its date or time cannot be read. */
export function planCalendar(event: PlanCalendarEvent): string | null {
  const start = zonedTime(event.date, event.startTime);
  if (start === null) return null;
  const where = event.address ? `${event.place}, ${event.address}` : event.place;
  const about = [
    `${event.title}: the plan your group settled on.`,
    ...(event.url ? [event.url] : []),
    ...(event.mapsUrl ? [event.mapsUrl] : []),
  ];
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Settle//Plan//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${text(event.planId)}@settle`,
    `DTSTAMP:${stamp(event.decidedAt)}`,
    // Whole seconds since 1970 fit the 32-bit number calendars read here, and only ever grow.
    `SEQUENCE:${Math.max(0, Math.floor(event.decidedAt / 1000))}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(start + MEAL_MINUTES * 60_000)}`,
    `SUMMARY:${text(`${event.title} at ${event.place}`)}`,
    `LOCATION:${text(where)}`,
    `DESCRIPTION:${text(about.join("\n"))}`,
    ...(event.url ? [`URL:${event.url}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

/**
 * The same event as a link that opens Google Calendar's "new event" form, filled in. Google
 * Calendar on the web cannot add an event from a file in one step, so it gets a link of its own.
 * Null when the plan's date or time cannot be read.
 *
 * The person saves the event there themselves; nothing is sent until they open the link, and
 * it carries what the file carries: the plan's name, the place, the time and the two links.
 */
export function googleCalendarUrl(event: PlanCalendarEvent): string | null {
  const start = zonedTime(event.date, event.startTime);
  if (start === null) return null;
  const where = event.address ? `${event.place}, ${event.address}` : event.place;
  const about = [
    `${event.title}: the plan your group settled on.`,
    ...(event.url ? [event.url] : []),
    ...(event.mapsUrl ? [event.mapsUrl] : []),
  ];
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: `${event.title} at ${event.place}`,
    dates: `${stamp(start)}/${stamp(start + MEAL_MINUTES * 60_000)}`,
    location: where,
    details: about.join("\n"),
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

/** A file name from the plan's title: "Friday dinner" → "Friday-dinner.ics". */
export function calendarFileName(title: string): string {
  return `${title.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "") || "plan"}.ics`;
}
