import { calendarFileName, planCalendar } from "@/lib/calendar";
import { AccessError, canRerun, getEventByCode, getResult, listMembers } from "@/lib/events";
import { getRestaurant } from "@/lib/restaurants";
import { currentUser } from "@/lib/session";

/**
 * The settled plan as a calendar file, for "Add to calendar" on the plan page. A real URL, not
 * a file made in the browser: a phone opens it straight into its calendar.
 *
 * Only for a member of the plan, like the page itself. Anyone else, a plan that does not exist
 * and a plan with nothing settled all get the same 404, so the address says nothing about a code.
 *
 * And only while the plan is current. Once someone has changed an answer or joined, the page
 * shows the result as "Best so far" and takes the button away until it is re-run; the address
 * typed by hand must not hand out that plan either.
 */
const notFound = () => new Response("Not found", { status: 404 });

export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const user = await currentUser();
  const event = user ? await getEventByCode(code) : null;
  if (!user || !event || !event.date) return notFound();

  let result;
  try {
    result = await getResult(event.id, user.id);
  } catch (err) {
    if (err instanceof AccessError) return notFound();
    throw err;
  }
  const proposal = result && result.status !== "no_deal" ? result.proposal : null;
  if (!result || !proposal) return notFound();
  // The page's own test for an out-of-date plan (`stale` in page.tsx).
  const members = await listMembers(event.id, user.id);
  if (members.some((m) => !m.ready) || (await canRerun(event.id, user.id))) return notFound();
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
    decidedAt: result.decidedAt,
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
