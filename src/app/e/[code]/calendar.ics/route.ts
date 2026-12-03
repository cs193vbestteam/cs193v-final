import { calendarFile, calendarNotFound } from "@/lib/calendar-file";
import { isTicketKey } from "@/lib/crypto";
import { AccessError, canRerun, getEventByCode, getResult, getTicketResult, issuedAt, listMembers } from "@/lib/events";
import type { StoredResult } from "@/lib/events";
import { currentUser } from "@/lib/session";

/**
 * The settled plan as a calendar file, for "Add to calendar" on the plan page. A real URL, not
 * a file made in the browser: a phone opens it straight into its calendar.
 *
 * For a member of the plan, like the page itself. Anyone else, a plan that does not exist and a
 * plan with nothing settled all get the same 404, so the address says nothing about a code.
 *
 * And only while the plan is current. Once someone has changed an answer or joined, the page
 * shows the result as "Best so far" and takes the button away until it is re-run; the address
 * typed by hand must not hand out that plan either.
 *
 * A ticket's holder has an address of their own, which does not hold the invite code
 * (app/t/[id]/calendar.ics). Tickets made before that address existed carry this one with a key
 * (`?k=`); a good key is sent on to the new address, so those tickets still work.
 */
export async function GET(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const user = await currentUser();
  const key = new URL(request.url).searchParams.get("k");
  const event = user || key ? await getEventByCode(code) : null;
  if (!event || !event.date) return calendarNotFound();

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
  if (!result && key) {
    const ticket = await getTicketResult(event.id);
    if (!ticket || !isTicketKey(key, event.id, issuedAt(ticket.result))) return calendarNotFound();
    return new Response(null, {
      status: 307,
      headers: { location: `/t/${event.id}/calendar.ics?k=${encodeURIComponent(key)}`, "cache-control": "no-store" },
    });
  }

  // The same address the page builds its links from.
  const h = request.headers;
  const origin = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  return calendarFile(event, result, current, `${origin}/e/${code}`);
}
