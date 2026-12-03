import "server-only";
import { calendarFileName, planCalendar } from "./calendar";
import { issuedAt, type EventSummary, type StoredResult } from "./events";
import { getRestaurant } from "./restaurants";

/**
 * The response both calendar addresses give: a member's (app/e/[code]/calendar.ics) and a ticket
 * holder's (app/t/[id]/calendar.ics). Who may have the file is each address's own check; this
 * only builds it.
 *
 * Everything that is not a file is the same 404, so an address says nothing about a plan.
 */
export const calendarNotFound = () => new Response("Not found", { status: 404 });

export function calendarFile(
  event: EventSummary,
  result: StoredResult | null,
  /** The page's own test for a plan that is still the plan (`stale` in page.tsx). */
  current: boolean,
  /** The plan's page, which is its invite link. Only a member's file has it. */
  planUrl?: string,
): Response {
  const proposal = result && result.status !== "no_deal" ? result.proposal : null;
  if (!event.date || !result || !proposal || !current) return calendarNotFound();
  const place = result.places?.[proposal.restaurantId] ?? getRestaurant(proposal.restaurantId);
  if (!place) return calendarNotFound();
  const file = planCalendar({
    planId: event.id,
    title: event.title,
    date: event.date,
    startTime: proposal.slot,
    place: place.name,
    ...("address" in place && place.address ? { address: place.address } : {}),
    ...("mapsUrl" in place && place.mapsUrl ? { mapsUrl: place.mapsUrl } : {}),
    ...(planUrl ? { url: planUrl } : {}),
    decidedAt: issuedAt(result),
  });
  if (!file) return calendarNotFound();
  return new Response(file, {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `attachment; filename="${calendarFileName(event.title)}"`,
      // The plan can be re-run: a saved copy must not stand in for the current one.
      "cache-control": "private, no-store",
    },
  });
}
