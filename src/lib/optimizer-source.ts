import "server-only";
import { decryptJson, decryptOrPlain, scope } from "./crypto";
import { db } from "./db";
import { byJoinOrder, prefixed, readStatus, STATUS_COLUMNS } from "./member-status";
import { assembleOptimizerInput, ridePeople, type OptimizerInput } from "./optimizer-handoff";
import { todayPacific } from "./plan-date";
import { poolForEvent } from "./pool";
import { hasRides, planRides, relabel, type Destination, type Rides } from "./rides";
import { scenarioFor } from "./scenario";

/**
 * Reads one plan out of storage as the optimizer's input (#107).
 *
 * This is the one place that decrypts everyone's preferences together, because the optimizer
 * is the one program that is meant to see them together. What it returns has no names, no
 * user ids, no chat text, no start points and no times of day (see optimizer-handoff.ts); it must only ever be
 * passed to the optimizer, never to a page or a log.
 *
 * `ready` and `members` are counts, so the caller can refuse to run before everyone is done.
 *
 * `rides` is the one thing here with names in it: who drives whom and who shares an Uber or
 * Lyft (rides.ts), for the plan the group sees. It is asked for once the place is chosen,
 * because who rides with whom depends on where the group is going; `null` is a place that is
 * not on the map. It names only people who answered their assistant's question about rides,
 * which tells them they will be named, and returns nothing when nobody did. Where anyone starts
 * from stays in here: what comes out is names in cars.
 * Each car also carries its driver's and riders' member ids, which every member of the plan
 * already has: they are what lets a driver be given their own route later (events.ts).
 */
export async function loadOptimizerInput(
  eventId: string,
  /** Leave out people who are not done: a plan whose time is up is decided from the rest. */
  readyOnly = false,
): Promise<{
  input: OptimizerInput;
  members: number;
  ready: number;
  rides: (place: Destination["place"] | null) => Rides | undefined;
}> {
  const client = await db();
  const event = await client.execute({
    sql: "SELECT location, event_date FROM events WHERE id = ?",
    args: [eventId],
  });
  if (event.rows.length === 0) throw new Error("No such plan");
  const { rows } = await client.execute({
    sql: `SELECT m.user_id, m.constraints_enc, u.display_name, ${prefixed("m", STATUS_COLUMNS)} FROM members m JOIN users u ON u.id = m.user_id WHERE m.event_id = ?`,
    args: [eventId],
  });
  if (rows.length === 0) throw new Error("The plan has no members");
  // In the order they joined, which is encrypted with each member's status (member-status.ts).
  const everyone = byJoinOrder(
    rows.map((row) => ({ row, userId: String(row.user_id), status: readStatus(row, eventId, String(row.user_id)) })),
  );
  const ordered = readyOnly ? everyone.filter((m) => m.status.ready) : everyone;
  const { places: restaurants, scenario, center } = await poolForEvent(eventId);
  const parse = scenarioFor(scenario).parseConstraints;
  const members = ordered.map(({ row, userId, status }) => {
    const state = parse(decryptJson(String(row.constraints_enc), scope.constraints(eventId, userId)));
    const finishedAt = status.ready && status.readyAt !== null ? status.readyAt : null;
    return {
      prefs: state.prefs,
      startPoint: state.startPoint,
      finishedAt,
      travelMode: state.travelMode,
      // Each member's name opens with that member's own key.
      name: decryptOrPlain(String(row.display_name), scope.displayName(userId)),
    };
  });
  // Each value opens only with this plan's key for that field (crypto.ts).
  const { location: loc, event_date: day } = event.rows[0];
  const location = loc ? decryptOrPlain(String(loc), scope.plan(eventId, "location")) : null;
  const date = day ? decryptOrPlain(String(day), scope.plan(eventId, "date")) : null;
  const input = assembleOptimizerInput({
    date: date ?? todayPacific(),
    location,
    restaurants,
    members,
    center,
  });
  const people = ridePeople(members);
  const rides = (place: Destination["place"] | null) => {
    const planned = planRides(people, place ? { place, center } : { center });
    const at = (id: string) => people.findIndex((p) => p.id === id);
    const named = relabel(planned, (id) => members[at(id)]?.name);
    // Every person has a name, so the cars line up one to one with the planned ones.
    named.cars.forEach((car, i) => {
      car.driverId = ordered[at(planned.cars[i].driver)]?.userId;
      car.riderIds = planned.cars[i].riders.map((id) => ordered[at(id)]?.userId ?? "");
    });
    return hasRides(named) ? named : undefined;
  };
  return { input, members: everyone.length, ready: everyone.filter((m) => m.status.ready).length, rides };
}
