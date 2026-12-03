import { calendarFile, calendarNotFound } from "@/lib/calendar-file";
import { isTicketKey } from "@/lib/crypto";
import { getEventById, getTicketResult, issuedAt } from "@/lib/events";

/**
 * The settled plan as a calendar file, for whoever holds the plan's ticket: the code on the
 * ticket is this address with a key (`?k=`, crypto.ts `ticketKey`), so a guest on another phone,
 * or someone not signed in, can scan it.
 *
 * The address goes by the plan's id and not its invite code, and the file has no link back to
 * the plan: a ticket is a picture that gets passed on, and whoever is shown it must get the
 * place and the time, not the way into the plan. The id opens nothing by itself.
 *
 * The key is good for the result the ticket was made from and no other, and only while that
 * plan is current. A wrong key, a plan that does not exist, one with nothing settled and one
 * that is out of date all get the same 404.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const key = new URL(request.url).searchParams.get("k");
  const event = key ? await getEventById(id) : null;
  if (!event || !key) return calendarNotFound();
  const ticket = await getTicketResult(event.id);
  if (!ticket || !isTicketKey(key, event.id, issuedAt(ticket.result))) return calendarNotFound();
  return calendarFile(event, ticket.result, ticket.current);
}
