import { calendarFileName, planCalendar } from "@/lib/calendar";
import { isTicketKey } from "@/lib/crypto";
import { AccessError, canRerun, getEventByCode, getResult, getTicketResult, issuedAt, listMembers } from "@/lib/events";
import type { StoredResult } from "@/lib/events";
import { getRestaurant } from "@/lib/restaurants";
import { currentUser } from "@/lib/session";

/**
 * The settled plan as a calendar file, for "Add to calendar" on the plan page. A real URL, not
 * a file made in the browser: a phone opens it straight into its calendar.
 *
 * For a member of the plan, like the page itself, and for whoever holds the plan's ticket: the
 * code on the ticket is this address with a key (`?k=`, crypto.ts `ticketKey`), so a guest on
 * another phone, or someone not signed in, can scan it. The file holds what the ticket shows.
 * Anyone else, a plan that does not exist and a plan with nothing settled all get the same 404,
 * so the address says nothing about a code.
 *
 * And only while the plan is current. Once someone has changed an answer or joined, the page
 * shows the result as "Best so far" and takes the button away until it is re-run; the address
 * typed by hand must not hand out that plan either.
 */
const notFound = () => new Response("Not found", { status: 404 });

export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const user = await currentUser();
  const key = new URL(request.url).searchParams.get("k");
  const event = user || key ? await getEventByCode(code) : null;
  if (!event || !event.date) return notFound();

  // A member, by their session. `current` is the page's own test for an out-of-date plan (`stale` in page.tsx).
  let result: StoredResult | null = null;
  let current = false;
  if (user) {
    try {
      result = await getResult(event.id, user.id);
      const members = await listMembers(event.id, user.id);
      current = members.every((m) => m.ready) && !(await canRerun(event.id, user.id));
    } catch (err) {
      if (!(err instanceof AccessError)) throw err;
    }
  }
  // Or the holder of the ticket, by its key: good for the result it was made from and no other.
  if (!result && key) {
    const ticket = await getTicketResult(event.id);
    if (ticket && isTicketKey(key, event.id, issuedAt(ticket.result))) ({ result, current } = ticket);
  }
  const proposal = result && result.status !== "no_deal" ? result.proposal : null;
  if (!result || !proposal || !current) return notFound();
  const place = result.places?.[proposal.restaurantId] ?? getRestaurant(proposal.restaurantId);
  if (!place) return notFound();

  // The same address the page builds its links from.
  const h = request.headers;
  const origin = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  const file = planCalendar({
    planId: event.id,
    title: event.title,
    date: event.date,
    startTime: proposal.slot,
    place: place.name,
    ...("address" in place && place.address ? { address: place.address } : {}),
    ...("mapsUrl" in place && place.mapsUrl ? { mapsUrl: place.mapsUrl } : {}),
    url: `${origin}/e/${code}`,
    decidedAt: issuedAt(result),
  });
  if (!file) return notFound();

  return new Response(file, {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `attachment; filename="${calendarFileName(event.title)}"`,
      // The plan can be re-run: a saved copy must not stand in for the current one.
      "cache-control": "private, no-store",
    },
  });
}
