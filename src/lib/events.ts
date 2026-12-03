import { z } from "zod";
import { MAX_MESSAGE_CHARS } from "./chat-limits";
import { db, dayOf } from "./db";
import { blindIndex, decrypt, decryptJson, decryptOrPlain, encrypt, encryptJson, scope } from "./crypto";
import {
  byJoinOrder,
  encryptStatus,
  newStatus,
  prefixed,
  readStatus,
  STATUS_COLUMNS,
  type MemberStatus,
} from "./member-status";
import type { MemberState } from "./member-state";
import type { ChatTurn } from "./extract";
import type { Proposal } from "./evaluate";
import type { NegotiationResult } from "./negotiate";
import { getMemory, neverRemembered, rememberEarlier, rememberFrom } from "./memory-store";
import { DEFAULT_TRAVEL_MODE } from "./geo";
import { routeMatrix } from "./routes";
import { tripFromRoute } from "./trip";
import type { Trip } from "./trip";
import { recallQuestion } from "./recall";
import { withWorkingWebsites } from "./reserve-check";
import { optionKey } from "./option-votes";
import type { Rides } from "./rides";
import { appleMapsRoute, googleMapsRoute, unplacedRiders } from "./route-links";
import { optimize } from "./optimizer";
import { checkResult, type OptimizerResult } from "./optimizer-handoff";
import { loadOptimizerInput } from "./optimizer-source";
import { planDateSchema, todayPacific } from "./plan-date";
import type { PickedPlace, SeedCause } from "./places";
import { poolForEvent, summarizePlaces, type PlaceSummary, type PoolSource } from "./pool";
import { newPoolMeta } from "./pool-extend";
import { refreshPool } from "./pool-refresh";
import { DEFAULT_SCENARIO, parseScenarioId, ScenarioIdSchema, scenarioFor, type ScenarioId } from "./scenario";
import { clearRateKey, hit, LIMITS, rateKey, waitText } from "./ratelimit";
import { canSpend, payerKey, withPayer } from "./spend";

/**
 * Data access for plans ("events"). Every function takes the acting userId explicitly
 * and checks membership, so authorization is testable without HTTP/cookies.
 */

/** Why the optimizer chose nothing (optimizer-handoff.ts). */
type OptimizerNoPlan = Extract<OptimizerResult, { restaurantId: null }>["reason"];

export class AccessError extends Error {}
/** Too many requests; the message is safe to show. */
export class RateLimitError extends AccessError {}
/** A plan's location gave no places to choose from; the message is safe to show. */
export class LocationError extends AccessError {}

function unsearchable(where: string, cause: SeedCause): string {
  if (cause === "not-found")
    return `We couldn't find "${where}" on the map. Try a neighbourhood and a city, like "Japantown, San Francisco".`;
  if (cause === "too-few")
    return `We found too few restaurants near "${where}" that are open on that date. Try a nearby area or another day.`;
  return "We couldn't look up restaurants just now. Please try again in a minute.";
}

export type EventSummary = {
  id: string;
  title: string;
  inviteCode: string;
  creatorId: string;
  decided: boolean;
  /** Set on the list of someone's plans: it was run, and no place and time worked. */
  stuck?: boolean;
  /** What the group is deciding. Plans stored before scenarios existed are meals. */
  scenario: ScenarioId;
  /** Where the plan happens, as typed by the creator. Public. */
  location: string | null;
  /** The day of the plan, YYYY-MM-DD, chosen by the creator. Public. Null only for plans stored before dates existed. */
  date: string | null;
  poolSource: PoolSource;
  poolSize: number;
  /** How many people the creator lets into the plan, themselves included. */
  maxMembers: number;
  /** When the plan works itself out from whoever is done, in ms. Null: only when the creator says so. */
  decideAt: number | null;
};
export type Member = { userId: string; displayName: string; ready: boolean };
/**
 * What the group sees. `memberNames` lets the UI name a reservation ("Sam: timing") without exposing ids;
 * `places` carries the public details of every restaurant the rounds mention, so results outlive the pool.
 */
export type StoredResult = Omit<NegotiationResult, "status"> & {
  /**
   * `partial` is the optimizer's alone: the closest plan there is, which a hard rule keeps at
   * least one person out of (`cannotCome`). `compromise` is the negotiation engine's alone.
   */
  status: NegotiationResult["status"] | "partial";
  /** What decided the plan. Absent on results the negotiation engine stored. */
  engine?: "optimizer";
  /**
   * Optimizer results: how many people a diet, a time or an exclusion keeps out of the plan. A
   * count and never who. Left out below `MIN_GROUP_FOR_DETAIL`, where it would name someone.
   */
  cannotCome?: number;
  /** Optimizer results: how many place-and-time options were scored. Public: the pool and the clock. */
  optionsScored?: number;
  /** Optimizer results with no plan: nothing is open that day, or every option keeps every person out. */
  noPlan?: OptimizerNoPlan;
  participants: number;
  memberNames: string[];
  places: Record<string, PlaceSummary>;
  decidedAt: number;
  /**
   * When the creator last chose one of the options as the plan instead of the optimizer's pick
   * (`pickOption`). Absent until they do. `decidedAt` stays the time the options were worked out,
   * which is what "has anyone changed since" is measured against.
   */
  pickedAt?: number;
  /**
   * "full": the round log with anonymous counts. "outcome": only the plan (or
   * that there is none) and how many rounds it took; see `forGroupSize`.
   */
  detail: "full" | "outcome";
  /** Rounds run. Kept on its own because `rounds` is empty when `detail` is "outcome". */
  roundCount: number;
  /**
   * The shortlist the group chooses from: up to SHORTLIST different places nobody rejects, best for
   * the group first; the first is `proposal`. `everyoneIn` says whether everyone fully accepts it or
   * it is a stretch for someone. In a group of two that would be the other person's answer, so it is
   * left out there. Absent on results stored before shortlists.
   */
  options?: { proposal: Proposal; everyoneIn?: boolean }[];
  /**
   * Who drives whom and who shares an Uber or Lyft, by name (rides.ts). The one part of a result
   * that says something a person told their assistant: only people who answered the question
   * about rides are in it, and that question tells them they will be named. Shown at any group
   * size for the same reason. Absent when nobody answered.
   */
  rides?: Rides<string>;
};

/** How many options a negotiation tries to end with. */
export const SHORTLIST = 6;

/**
 * The smallest group whose counts are anonymous. In a group of two every count
 * is about one identifiable person: each member knows their own answer, so
 * "1x reject, price" next to a $38 restaurant is the other person's ceiling.
 */
export const MIN_GROUP_FOR_DETAIL = 3;

/**
 * What a group of this size may see of a negotiation. Below
 * `MIN_GROUP_FOR_DETAIL` that is the outcome and the number of rounds only: no
 * per-option tallies, no dimension names, no conflicts, no named reservations,
 * no utility buckets, and no place other than the chosen one. Applied before a
 * result is stored and again when one is read, so results stored before this
 * rule existed are covered too.
 */
export function forGroupSize(result: StoredResult): StoredResult {
  const roundCount = result.roundCount ?? result.rounds.length;
  if (result.participants >= MIN_GROUP_FOR_DETAIL) return { ...result, detail: "full", roundCount };
  // A plan one of two can come to is, to each of them, a statement about the other. A pair is
  // told only that nothing works for both, which is also all they could act on.
  const kept = result.status !== "partial";
  const chosen = kept ? result.proposal?.restaurantId : undefined;
  // A pair still gets the shortlist, as places only: no counts, and not who is merely reluctant.
  const options = kept ? (result.options ?? []).map(({ proposal }) => ({ proposal })) : [];
  const listed = new Set([...(chosen ? [chosen] : []), ...options.map((o) => o.proposal.restaurantId)]);
  return {
    status: kept ? result.status : "no_deal",
    proposal: kept ? result.proposal : null,
    tally: null,
    rounds: [],
    concessionLevel: 0,
    finalists: [],
    reservations: [],
    conflicts: [],
    leakedDims: 0,
    participants: result.participants,
    memberNames: [],
    places: Object.fromEntries(Object.entries(result.places).filter(([id]) => listed.has(id))),
    ...(options.length ? { options } : {}),
    decidedAt: result.decidedAt,
    detail: "outcome",
    roundCount,
    ...(result.engine ? { engine: result.engine } : {}),
    ...(result.optionsScored !== undefined ? { optionsScored: result.optionsScored } : {}),
    // "Nothing is open" is about the places. "Nobody can come" would be about the other person.
    ...(result.noPlan === "no_candidates" ? { noPlan: result.noPlan } : {}),
    // Named by the people themselves (see `rides`), and only with a plan to ride to.
    ...(kept && result.rides ? { rides: result.rides } : {}),
    ...(result.pickedAt !== undefined ? { pickedAt: result.pickedAt } : {}),
  };
}

/**
 * When the plan as it stands was settled: the creator's choice of an option, or else the run.
 * A ticket's calendar key and the calendar file's version follow it, so choosing another option
 * retires the tickets for the old one and updates the event in calendars that have it.
 */
export function issuedAt(result: Pick<StoredResult, "decidedAt" | "pickedAt">): number {
  return result.pickedAt ?? result.decidedAt;
}

export const TitleSchema = z.string().trim().min(1, "Give your plan a name").max(80, "Name is too long");
export const LocationSchema = z.string().trim().max(120, "Location is too long");
// The cap keeps the chat to what it is for: a paragraph about a meal fits, an essay prompt does not (#84).
export const MessageSchema = z
  .string()
  .trim()
  .min(1)
  .max(
    MAX_MESSAGE_CHARS,
    `That message is too long for me (${MAX_MESSAGE_CHARS} characters at most). Could you say it more briefly?`,
  );

/**
 * How many people a plan takes. The creator picks the number when they start the plan and can
 * change it later; MAX_PLAN_SIZE is the most anyone can pick, so one forwarded link cannot fill a
 * plan with hundreds of accounts (#119).
 */
export const MIN_PLAN_SIZE = 2;
export const MAX_PLAN_SIZE = 20;
export const DEFAULT_PLAN_SIZE = 12;
export const PlanSizeSchema = z.coerce
  .number({ message: "Choose how many people can join" })
  .int("Choose a whole number of people")
  .min(MIN_PLAN_SIZE, `A plan needs room for at least ${MIN_PLAN_SIZE} people`)
  .max(MAX_PLAN_SIZE, `A plan can have ${MAX_PLAN_SIZE} people at most`);

const INVITE_ALPHABET = "0123456789";
/**
 * Six digits: read out like a phone code and typed on a number pad. That is a million codes, far
 * fewer than the letters-and-digits codes plans had before, so a code is checked against the plans
 * that exist before it is used, and every try at joining with one counts against a per-network
 * limit (guestAction). Plans made earlier keep the codes they have.
 */
export const INVITE_LENGTH = 6;
/** The longest code any plan has; older plans have eight letters and digits. */
export const MAX_INVITE_LENGTH = 8;
/**
 * A byte has 256 values and there are 10 digits, so `byte % 10` would pick 0 to 5 slightly more
 * often. Bytes past the last whole multiple of 10 are thrown away instead.
 */
export function newInviteCode(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  const usable = 256 - (256 % INVITE_ALPHABET.length);
  let code = "";
  while (code.length < INVITE_LENGTH) {
    for (const b of random(INVITE_LENGTH * 2)) {
      if (b < usable && code.length < INVITE_LENGTH) code += INVITE_ALPHABET[b % INVITE_ALPHABET.length];
    }
  }
  return code;
}

/** A plan's bookkeeping, encrypted in events.meta_enc. */
type PlanMeta = { createdAt: number; maxMembers: number; decideAt?: number | null };

/** How long after it is made a plan can work itself out, in minutes. 0: only when the creator says so. */
export const DECIDE_AFTER_MINUTES = [0, 30, 60, 180, 1440] as const;
export const DecideAfterSchema = z.coerce
  .number()
  .refine((n) => (DECIDE_AFTER_MINUTES as readonly number[]).includes(n), "Choose one of the listed times");

function readMeta(row: Record<string, unknown>): PlanMeta {
  const id = String(row.id);
  if (row.meta_enc) return decryptJson<PlanMeta>(String(row.meta_enc), scope.plan(id, "meta"));
  // Written before meta_enc existed.
  return { createdAt: Number(row.created_at ?? 0), maxMembers: Number(row.max_members ?? DEFAULT_PLAN_SIZE) };
}

/** The value stored in events.invite_code: a keyed hash, so the database alone can't join a plan. */
const inviteIndex = (code: string) => blindIndex(code, "invite");

/** A code no plan has yet. With short codes two plans can draw the same one; this draws again. */
async function unusedInviteCode(): Promise<string> {
  for (let tries = 0; tries < 8; tries++) {
    const code = newInviteCode();
    if (!(await getEventByCode(code))) return code;
  }
  throw new Error("Could not find an unused plan code");
}

/** A plan's shared fields are encrypted with that plan's own keys. */
function rowToEvent(row: Record<string, unknown>): EventSummary {
  const id = String(row.id);
  const meta = readMeta(row);
  // Counted as the current engine sees it: places it has no cuisine for are stored but not offered yet.
  const stored = row.pool_json
    ? (JSON.parse(decryptOrPlain(String(row.pool_json), scope.plan(id, "pool"))) as { cuisine?: unknown }[])
    : null;
  const pool = stored?.filter((p) => p.cuisine !== null) ?? null;
  const scenario = parseScenarioId(row.scenario);
  return {
    id,
    title: decryptOrPlain(String(row.title), scope.plan(id, "title")),
    inviteCode: row.invite_enc ? decrypt(String(row.invite_enc), scope.plan(id, "invite")) : String(row.invite_code),
    creatorId: String(row.creator_id),
    decided: row.result_json !== null && row.result_json !== undefined,
    scenario,
    location: row.location ? decryptOrPlain(String(row.location), scope.plan(id, "location")) : null,
    date: row.event_date ? decryptOrPlain(String(row.event_date), scope.plan(id, "date")) : null,
    poolSource: pool?.length ? ((row.pool_source as PoolSource) ?? "places") : "seed",
    poolSize: pool?.length ?? scenarioFor(scenario).seedPool.length,
    maxMembers: meta.maxMembers,
    decideAt: meta.decideAt ?? null,
  };
}

/**
 * Adds someone to a plan unless it is full. Someone already in it is left as they are. The
 * count and the insert are one statement, so two people taking the last place cannot both get it.
 */
async function addMember(event: Pick<EventSummary, "id" | "scenario" | "maxMembers">, userId: string) {
  const eventId = event.id;
  const scenario = scenarioFor(event.scenario);
  const client = await db();
  const now = Date.now();
  // What is remembered about them from an earlier plan is offered in the opening message, and
  // recorded only once they say it is still right (recall.ts). Read once, when they first join.
  const joining = !(await isMember(eventId, userId));
  const memory = joining ? await myMemory(userId) : null;
  if (joining) {
    await client.execute({
      sql: `INSERT INTO members (event_id, user_id, constraints_enc, ready, joined_at, status_enc)
            SELECT ?, ?, ?, 0, 0, ? WHERE (SELECT COUNT(*) FROM members WHERE event_id = ?) < ?
            ON CONFLICT DO NOTHING`,
      args: [
        eventId,
        userId,
        encryptJson(
          memory
            ? { ...scenario.emptyConstraints(), recall: { memory, status: "offered" } }
            : scenario.emptyConstraints(),
          scope.constraints(eventId, userId),
        ),
        encryptStatus(newStatus(now), eventId, userId),
        eventId,
        event.maxMembers,
      ],
    });
    if (!(await isMember(eventId, userId))) {
      throw new AccessError(
        `This plan is full: it has room for ${event.maxMembers} people. Whoever created it can make room.`,
      );
    }
  }
  const { rows } = await client.execute({
    sql: "SELECT COUNT(*) AS n FROM messages WHERE event_id = ? AND user_id = ?",
    args: [eventId, userId],
  });
  if (Number(rows[0].n) === 0)
    await addMessage(
      eventId,
      userId,
      "assistant",
      memory ? `${scenario.openingMessage} ${recallQuestion(memory)}` : scenario.openingMessage,
    );
}

export async function createEvent(
  userId: string,
  title: string,
  location: string | null = null,
  scenarioId: ScenarioId = DEFAULT_SCENARIO,
  /** The day of the plan. The create form always sends one; code that does not care gets today. */
  date: string = todayPacific(),
  /** How many people can join, the creator included. */
  maxMembers: number = DEFAULT_PLAN_SIZE,
  /** Minutes until the plan works itself out from whoever is done. 0: the creator starts it. */
  decideAfterMinutes: number = 0,
  /** The suggestion picked for `location` in the form, if one was. places.ts checks its values before use. */
  picked: PickedPlace | null = null,
): Promise<EventSummary> {
  const client = await db();
  const scenario = scenarioFor(ScenarioIdSchema.parse(scenarioId));
  const where = LocationSchema.parse(location ?? "") || null;
  const day = planDateSchema().parse(date);
  const name = TitleSchema.parse(title);
  const size = PlanSizeSchema.parse(maxMembers);
  const wait = DecideAfterSchema.parse(decideAfterMinutes);
  // Counted after the input checks, so a typo in the form doesn't use up one of the day's plans.
  const quota = await hit(rateKey.createPlan(userId), LIMITS.createPlanPerUser);
  if (!quota.allowed) {
    throw new RateLimitError(
      `You've created ${LIMITS.createPlanPerUser.max} plans today. You can create another ${waitText(quota.retryAfterMs)}.`,
    );
  }
  const pool = await scenario.resolvePool(where, day, where ? picked : null);
  // The seed is made-up places on the Stanford campus. A plan "near Japantown, San Francisco"
  // that fell back to it was decided by Stanford without a word: refuse it and say why instead.
  if (pool.source === "seed" && where && pool.cause !== "no-key") {
    console.info(`Plan not created: no places for its location (${pool.reason})`);
    throw new LocationError(unsearchable(where, pool.cause));
  }
  const now = Date.now();
  const restaurants = pool.source === "seed" ? null : pool.restaurants;
  const event: EventSummary = {
    id: crypto.randomUUID(),
    title: name,
    inviteCode: await unusedInviteCode(),
    creatorId: userId,
    decided: false,
    scenario: scenario.id,
    location: where,
    date: day,
    poolSource: pool.source,
    poolSize: restaurants?.filter((r) => r.cuisine !== null).length ?? scenario.seedPool.length,
    maxMembers: size,
    decideAt: wait > 0 ? now + wait * 60_000 : null,
  };
  if (pool.source === "seed" && where) console.info(`Plan ${event.id}: using seed pool (${pool.reason})`);
  await client.execute({
    sql: "INSERT INTO events (id, title, invite_code, invite_enc, creator_id, created_at, meta_enc, location, pool_json, pool_source, scenario, event_date, pool_meta, max_members) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    args: [
      event.id,
      encrypt(event.title, scope.plan(event.id, "title")),
      inviteIndex(event.inviteCode),
      encrypt(event.inviteCode, scope.plan(event.id, "invite")),
      userId,
      dayOf(now),
      encryptJson(
        { createdAt: now, maxMembers: size, decideAt: event.decideAt } satisfies PlanMeta,
        scope.plan(event.id, "meta"),
      ),
      where ? encrypt(where, scope.plan(event.id, "location")) : null,
      restaurants ? encryptJson(restaurants, scope.plan(event.id, "pool")) : null,
      pool.source,
      scenario.id,
      encrypt(day, scope.plan(event.id, "date")),
      // Only a Places pool can be widened later; it needs to know where it was searched from.
      pool.source === "places" ? encryptJson(newPoolMeta(pool.center), scope.plan(event.id, "pool_meta")) : null,
    ],
  });
  await addMember(event, userId);
  return event;
}

export async function getEventByCode(code: string): Promise<EventSummary | null> {
  const client = await db();
  const clean = code.trim().toLowerCase();
  // Codes made before invite_code held a hash are stored as they are. Only something shaped
  // like a code is looked up that way, so a hash copied out of the database is not a code.
  const legacy = /^[a-z0-9]{1,16}$/.test(clean) ? clean : null;
  const { rows } = await client.execute({
    sql: "SELECT * FROM events WHERE invite_code = ? OR invite_code = ?",
    args: [inviteIndex(clean), legacy ?? inviteIndex(clean)],
  });
  return rows[0] ? rowToEvent(rows[0] as Record<string, unknown>) : null;
}

/**
 * A plan by its id, for the address on a ticket (app/t/[id]/calendar.ics), which must not hold
 * the invite code: a ticket is a picture that gets passed on. The id is not a way in; every
 * action that takes one checks membership. Only something shaped like an id is looked up.
 */
export async function getEventById(id: string): Promise<EventSummary | null> {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT * FROM events WHERE id = ?", args: [id] });
  return rows[0] ? rowToEvent(rows[0] as Record<string, unknown>) : null;
}

export async function joinEvent(code: string, userId: string): Promise<EventSummary> {
  const event = await getEventByCode(code);
  if (!event) throw new AccessError("That invite link doesn't exist");
  await addMember(event, userId);
  return event;
}

/** How many people are in a plan. Shown to someone deciding whether to join, so it needs no membership. */
export async function countMembers(eventId: string): Promise<number> {
  const client = await db();
  const { rows } = await client.execute({
    sql: "SELECT COUNT(*) AS n FROM members WHERE event_id = ?",
    args: [eventId],
  });
  return Number(rows[0].n);
}

export async function isMember(eventId: string, userId: string): Promise<boolean> {
  const client = await db();
  const { rows } = await client.execute({
    sql: "SELECT 1 FROM members WHERE event_id = ? AND user_id = ?",
    args: [eventId, userId],
  });
  return rows.length > 0;
}

async function requireMember(eventId: string, userId: string) {
  if (!(await isMember(eventId, userId))) throw new AccessError("You're not part of this plan");
}

/** A run that found nothing is not a decided plan, and the list of plans should not call it one. */
function withStuck(event: EventSummary, row: Record<string, unknown>): EventSummary {
  if (!event.decided) return event;
  let stuck = false;
  try {
    const stored = JSON.parse(decryptOrPlain(String(row.result_json), scope.plan(event.id, "result")));
    stuck = stored?.status === "no_deal";
  } catch {
    // An unreadable result is listed as decided; the plan page is where it is dealt with.
  }
  return { ...event, stuck };
}

export async function listMyEvents(userId: string): Promise<EventSummary[]> {
  const client = await db();
  const { rows } = await client.execute({
    sql: `SELECT e.* FROM events e JOIN members m ON m.event_id = e.id WHERE m.user_id = ?`,
    args: [userId],
  });
  // Newest first. When each plan was made is encrypted, so the order is worked out here.
  return rows
    .map((r) => ({
      event: withStuck(rowToEvent(r as Record<string, unknown>), r as Record<string, unknown>),
      at: readMeta(r as Record<string, unknown>).createdAt,
    }))
    .sort((a, b) => b.at - a.at)
    .map((x) => x.event);
}

/** Group-visible member info: names and readiness only. Never constraints. */
export async function listMembers(eventId: string, viewerId: string): Promise<Member[]> {
  await requireMember(eventId, viewerId);
  const client = await db();
  const { rows } = await client.execute({
    sql: `SELECT m.user_id, u.display_name, ${prefixed("m", STATUS_COLUMNS)} FROM members m JOIN users u ON u.id = m.user_id
          WHERE m.event_id = ?`,
    args: [eventId],
  });
  const members = rows.map((r) => ({
    userId: String(r.user_id),
    // Each member's name opens with that member's own key.
    displayName: decryptOrPlain(String(r.display_name), scope.displayName(String(r.user_id))),
    status: readStatus(r, eventId, String(r.user_id)),
  }));
  return byJoinOrder(members).map(({ userId, displayName, status }) => ({ userId, displayName, ready: status.ready }));
}

async function addMessage(eventId: string, userId: string, role: ChatTurn["role"], content: string) {
  const client = await db();
  await client.execute({
    sql: "INSERT INTO messages (event_id, user_id, role, content_enc, created_at) VALUES (?, ?, ?, ?, ?)",
    args: [eventId, userId, role, encrypt(content, scope.chat(eventId, userId)), dayOf()],
  });
}

/** A user's own private chat. There is deliberately no way to read someone else's. */
export async function getMyMessages(eventId: string, userId: string): Promise<ChatTurn[]> {
  await requireMember(eventId, userId);
  const client = await db();
  const { rows } = await client.execute({
    sql: "SELECT role, content_enc FROM messages WHERE event_id = ? AND user_id = ? ORDER BY id",
    args: [eventId, userId],
  });
  return rows.map((r) => ({
    role: r.role as ChatTurn["role"],
    content: decrypt(String(r.content_enc), scope.chat(eventId, userId)),
  }));
}

/**
 * A member's stored constraints together with the scenario that defines them, their status, and
 * the plan's own day and place. One read, because a chat message needs all of it.
 */
async function loadConstraints(eventId: string, userId: string) {
  const client = await db();
  const { rows } = await client.execute({
    sql: `SELECT m.constraints_enc, e.scenario, e.location, e.event_date, ${prefixed("m", STATUS_COLUMNS)}
          FROM members m JOIN events e ON e.id = m.event_id
          WHERE m.event_id = ? AND m.user_id = ?`,
    args: [eventId, userId],
  });
  // No row means they are not in the plan: this read is also the membership check.
  const row = rows[0];
  if (!row) throw new AccessError("You're not part of this plan");
  const scenario = scenarioFor(parseScenarioId(row.scenario));
  return {
    scenario,
    constraints: scenario.parseConstraints(
      decryptJson(String(row.constraints_enc), scope.constraints(eventId, userId)),
    ),
    status: readStatus(row, eventId, userId),
    /** Told to the member's assistant (assistant-prompt.ts). */
    plan: {
      date: row.event_date ? decryptOrPlain(String(row.event_date), scope.plan(eventId, "date")) : null,
      location: row.location ? decryptOrPlain(String(row.location), scope.plan(eventId, "location")) : null,
    },
  };
}

export async function getMyConstraints(eventId: string, userId: string): Promise<MemberState> {
  return (await loadConstraints(eventId, userId)).constraints;
}

async function saveConstraints(
  eventId: string,
  userId: string,
  c: MemberState,
  ready: boolean,
  /** Whether what they want is different from before; only the chat can make it so. */
  changed = false,
  /** Their status as just read, when the caller has it; saves reading it again. */
  prev?: MemberStatus,
) {
  const client = await db();
  // `readyAt` is when they became ready and have stayed so: kept while they stay ready, set when
  // they become ready, cleared when they stop being ready. Changing your answers therefore gives
  // up your place in the order (optimizer.ts settles exact ties for whoever finished first).
  await client.execute({
    sql: `UPDATE members SET constraints_enc = ?, status_enc = ?, ready = 0, joined_at = 0,
            ready_at = NULL, changed_at = NULL
          WHERE event_id = ? AND user_id = ?`,
    args: [
      encryptJson(c, scope.constraints(eventId, userId)),
      encryptStatus(nextStatus(prev ?? (await memberStatus(eventId, userId)), ready, changed), eventId, userId),
      eventId,
      userId,
    ],
  });
}

async function memberStatus(eventId: string, userId: string): Promise<MemberStatus> {
  const client = await db();
  const { rows } = await client.execute({
    sql: `SELECT ${STATUS_COLUMNS} FROM members WHERE event_id = ? AND user_id = ?`,
    args: [eventId, userId],
  });
  if (!rows[0]) throw new AccessError("You're not part of this plan");
  return readStatus(rows[0], eventId, userId);
}

function nextStatus(prev: MemberStatus, ready: boolean, changed: boolean, now = Date.now()): MemberStatus {
  return {
    ready,
    joinedAt: prev.joinedAt,
    readyAt: !ready ? null : prev.ready && prev.readyAt !== null ? prev.readyAt : now,
    changedAt: changed ? now : prev.changedAt,
  };
}

export async function sendMessage(
  eventId: string,
  userId: string,
  text: string,
): Promise<{ messages: ChatTurn[]; constraints: MemberState; scenario: ScenarioId }> {
  const content = MessageSchema.parse(text);
  const { scenario, constraints: current, status, plan } = await loadConstraints(eventId, userId); // also checks membership
  const chat = await hit(rateKey.chat(userId), LIMITS.chatPerUser);
  if (!chat.allowed) {
    throw new RateLimitError(`You're sending messages very quickly. Please try again ${waitText(chat.retryAfterMs)}.`);
  }
  await addMessage(eventId, userId, "user", content);

  const [history, { restaurants }] = await Promise.all([getMyMessages(eventId, userId), poolForEvent(eventId)]);
  // Only count LLM calls when there is a key to spend; past the plan's daily budget, or past your
  // own monthly spending cap (or the app's), use the rules. Your chat is charged to you.
  const allowLLM =
    !process.env.ANTHROPIC_API_KEY ||
    ((await canSpend(userId)) && (await hit(rateKey.llm(eventId), LIMITS.llmPerPlan)).allowed);
  // Changing what you want un-readies you, so the group re-checks with fresh info. A reply that
  // only moves the conversation along (a question asked, a turn counted) does not.
  const {
    reply,
    constraints: next,
    changed,
  } = await withPayer(userId, () => scenario.chatTurn(history, current, restaurants, { allowLLM, plan }));
  // Their status was read with their constraints at the top; nothing else changes it in between
  // but their own "I'm done", which the page does not offer while a message is being sent.
  await saveConstraints(eventId, userId, next, status.ready && !changed, changed, status);
  await addMessage(eventId, userId, "assistant", reply);

  // What was read before the model call, plus its reply: the same list a fresh read would give.
  const messages: ChatTurn[] = [...history, { role: "assistant", content: reply }];
  return { messages, constraints: next, scenario: scenario.id };
}

export async function setReady(eventId: string, userId: string, ready: boolean): Promise<void> {
  const { scenario, constraints: c } = await loadConstraints(eventId, userId);
  const missing = scenario.missingFields(c);
  if (ready && missing.length > 0) {
    throw new AccessError("Tell your assistant a bit more first: it still needs " + missing.join(", "));
  }
  await saveConstraints(eventId, userId, c, ready);
  // Done: what this chat says about the person, as opposed to this dinner, is kept for their next plan.
  if (ready) {
    await catchUpMemory(userId);
    await rememberFrom(userId, c);
  }
}

/**
 * For someone who finished chats before anything was remembered (memory-store.ts): read the chats
 * they are done with, once, oldest first. Each is opened with their own key, as their own page
 * opens it. A chat that will not open is skipped; this never fails what it is part of.
 */
async function catchUpMemory(userId: string): Promise<void> {
  try {
    if (!(await neverRemembered(userId))) return;
    const client = await db();
    const { rows } = await client.execute({
      sql: `SELECT m.event_id, m.constraints_enc, e.scenario, ${prefixed("m", STATUS_COLUMNS)}
            FROM members m JOIN events e ON e.id = m.event_id WHERE m.user_id = ?`,
      args: [userId],
    });
    const finished = rows.flatMap((row) => {
      try {
        const eventId = String(row.event_id);
        const status = readStatus(row, eventId, userId);
        if (!status.ready) return [];
        const state = scenarioFor(parseScenarioId(row.scenario)).parseConstraints(
          decryptJson(String(row.constraints_enc), scope.constraints(eventId, userId)),
        );
        return [{ state, at: status.readyAt ?? 0 }];
      } catch {
        return [];
      }
    });
    finished.sort((a, b) => a.at - b.at);
    await rememberEarlier(
      userId,
      finished.map((f) => f.state),
    );
  } catch (err) {
    console.error("Could not read earlier chats for what to remember:", (err as Error).message);
  }
}

/** What is remembered about this person, their earlier finished chats included. Null for a guest or nothing. */
export async function myMemory(userId: string) {
  await catchUpMemory(userId);
  return getMemory(userId);
}

export const NOTHING_CHANGED =
  "Nobody has changed their answers since this plan was found, so running it again would give the same plan.";

/**
 * Where a plan stands for running it (#118). `changedSince` is whether anyone changed what they
 * want, or joined, after the stored result was made. Pressing "Change my answers" and "I'm done" again
 * changes nothing and does not count. Without a change, the answers are the ones the result was
 * made from, and the optimizer would return the same plan.
 */
async function runState(eventId: string) {
  const client = await db();
  const event = await client.execute({
    sql: "SELECT id, result_json, decided_at, creator_id, meta_enc, created_at, max_members FROM events WHERE id = ?",
    args: [eventId],
  });
  const row = event.rows[0];
  if (!row) throw new AccessError("That plan doesn't exist");
  const decided = row.result_json !== null && row.result_json !== undefined;
  // When the result was made is inside the (encrypted) result; decided_at is only set on older rows.
  const decidedAt = decided
    ? Number(
        row.decided_at ??
          (JSON.parse(decryptOrPlain(String(row.result_json), scope.plan(eventId, "result"))) as { decidedAt?: number })
            .decidedAt ??
          0,
      )
    : 0;
  const { rows } = await client.execute({
    sql: `SELECT user_id, ${STATUS_COLUMNS} FROM members WHERE event_id = ?`,
    args: [eventId],
  });
  const statuses = rows.map((m) => readStatus(m, eventId, String(m.user_id)));
  const lastChange = Math.max(0, ...statuses.map((st) => Math.max(st.changedAt ?? 0, st.joinedAt)));
  return {
    decided,
    creatorId: String(row.creator_id),
    decideAt: readMeta(row as Record<string, unknown>).decideAt ?? null,
    maxMembers: readMeta(row as Record<string, unknown>).maxMembers,
    members: statuses.length,
    ready: statuses.filter((st) => st.ready).length,
    changedSince: decided && lastChange > decidedAt,
  };
}

/**
 * A short string that changes whenever what the plan page shows could have changed: someone
 * joined, left, finished or changed an answer, the plan was found or cleared, its settings were
 * edited. The open page asks for this every few seconds and re-renders only when it differs,
 * instead of re-reading and decrypting everything each time.
 *
 * One query, nothing decrypted: every stored value is re-encrypted with a fresh nonce when it
 * is written, so a hash of the ciphertexts changes exactly when something was written. Null
 * for someone who is not in the plan.
 */
export async function planPulse(eventId: string, userId: string): Promise<string | null> {
  const client = await db();
  const { rows } = await client.execute({
    sql: `SELECT md5(coalesce(e.result_json, '') || coalesce(e.meta_enc, '') || e.title || coalesce(e.invite_code, '')) AS plan,
                 (SELECT md5(coalesce(string_agg(m.user_id || ':' || coalesce(m.status_enc, '') || ':' || coalesce(m.votes_enc, ''), ',' ORDER BY m.user_id), ''))
                    FROM members m WHERE m.event_id = e.id) AS people,
                 EXISTS (SELECT 1 FROM members m WHERE m.event_id = e.id AND m.user_id = ?) AS mine
          FROM events e WHERE e.id = ?`,
    args: [userId, eventId],
  });
  const row = rows[0];
  if (!row || !(row.mine === true || row.mine === "t" || row.mine === 1)) return null;
  return `${String(row.plan)}.${String(row.people)}`;
}

export const NOT_AN_OPTION = "That place is no longer one of the options";

/**
 * The creator makes one of the options on the list the plan (PlanOptions.tsx: "Go with this"),
 * for instance the one the group liked most. Every option on the list works for the same number
 * of people (optimizer.ts keeps only those), so the plan's status stays as it is. Who rides with
 * whom is worked out again for the new place. The options, their order and everyone's likes are
 * left as they are; running the plan again replaces the choice with the optimizer's.
 */
export async function pickOption(eventId: string, creatorId: string, key: string): Promise<StoredResult> {
  await requireCreator(eventId, creatorId, "choose where the group goes");
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT result_json FROM events WHERE id = ?", args: [eventId] });
  const raw = rows[0]?.result_json;
  if (!raw) throw new AccessError(NOT_AN_OPTION);
  const stored = upgradeResult(JSON.parse(decryptOrPlain(String(raw), scope.plan(eventId, "result"))));
  const option = stored.status === "no_deal" ? undefined : stored.options?.find((o) => optionKey(o.proposal) === key);
  if (!option) throw new AccessError(NOT_AN_OPTION);
  let rides = stored.rides;
  if (stored.rides) {
    const { places } = await poolForEvent(eventId);
    const place = places.find((p) => p.id === option.proposal.restaurantId);
    rides = (await loadOptimizerInput(eventId)).rides(place?.location ?? null);
  }
  const result: StoredResult = { ...stored, proposal: option.proposal, pickedAt: Date.now() };
  if (rides) result.rides = rides;
  else delete result.rides;
  await client.execute({
    sql: "UPDATE events SET result_json = ? WHERE id = ?",
    args: [encryptJson(result, scope.plan(eventId, "result")), eventId],
  });
  return forGroupSize(result);
}

/** Whether pressing "Re-run" would do anything: only once someone has changed an answer or joined. */
export async function canRerun(eventId: string, userId: string): Promise<boolean> {
  await requireMember(eventId, userId);
  const state = await runState(eventId);
  return state.decided && state.changedSince;
}

export async function runNegotiation(eventId: string, userId: string): Promise<StoredResult> {
  await requireMember(eventId, userId);
  const state = await runState(eventId);
  // The same checks decideAndStore makes, made first so a run that cannot start is not counted.
  if (state.ready < 2) throw new AccessError("At least 2 people need to be ready first");
  if (state.ready !== state.members) {
    throw new AccessError("Everyone who joined must be ready before finding a plan");
  }
  if (state.decided && !state.changedSince) throw new AccessError(NOTHING_CHANGED);
  // The first plan is the creator's call: they know whether everyone who is coming has joined.
  if (!state.decided && state.creatorId !== userId) throw new AccessError(CREATOR_STARTS);
  // One run at a time per plan. Two people pressing the button together would otherwise both
  // search Google and both write the pool, the later write undoing the earlier one's count.
  const lock = rateKey.running(eventId);
  if (!(await hit(lock, LIMITS.running)).allowed) throw new AccessError(ALREADY_RUNNING);
  try {
    return await countedRun(eventId);
  } finally {
    await clearRateKey(lock);
  }
}

/** Shown to a member who asks for the first plan; the page does not offer them the button. */
export const CREATOR_STARTS = "The person who started this plan finds the first plan.";

/** Shown to someone who presses the button while another member's run is still going. */
export const ALREADY_RUNNING = "The plan is being worked out right now. It will show up here in a moment.";

async function countedRun(eventId: string, readyOnly = false): Promise<StoredResult> {
  const quota = await hit(rateKey.runs(eventId), LIMITS.runsPerPlan);
  if (!quota.allowed) {
    throw new RateLimitError(
      `This plan has been worked out ${LIMITS.runsPerPlan.max} times today, which is the most allowed. You can run it again ${waitText(quota.retryAfterMs)}.`,
    );
  }
  return decideAndStore(eventId, readyOnly);
}

/**
 * Decides the plan with the optimizer (optimizer.ts) and stores what the group may see of it.
 *
 * No model is called and nothing is charged to anyone: the optimizer is code. This is the one
 * place besides the pool refresh where everyone's preferences are read together, through
 * `loadOptimizerInput`, and nothing of them is stored with the result: it holds the place, the
 * time, the other places on the list and one count.
 *
 * The function and `runNegotiation` keep the names the page and its actions already use; the
 * negotiation engine they are named after no longer decides plans (#130 removes it).
 */
async function decideAndStore(eventId: string, readyOnly = false): Promise<StoredResult> {
  const first = await loadOptimizerInput(eventId, readyOnly);
  if (first.ready < 2) throw new AccessError("At least 2 people need to be ready first");
  if (!readyOnly && first.ready !== first.members) {
    throw new AccessError("Everyone who joined must be ready before finding a plan");
  }
  // Everyone is done, so what the group wants is known: fetch the places for it before deciding (#101).
  const grew = await refreshPool(eventId);
  const { input, rides: ridesFor } = grew ? await loadOptimizerInput(eventId, readyOnly) : first;

  const picked = optimize(input);
  const problems = checkResult(input, picked);
  if (problems.length > 0) throw new Error(`The optimizer returned a result its input does not allow: ${problems[0]}`);

  const choices = picked.restaurantId === null ? [] : [picked, ...picked.alternatives];
  const proposals = choices.map((c) => ({ proposal: { restaurantId: c.restaurantId, slot: c.startTime } }));
  const cannotCome = choices[0]?.cannotCome;
  const { places } = await poolForEvent(eventId);
  // Who rides with whom is worked out for the place that was chosen (rides.ts). With no plan
  // there is nowhere to ride to.
  const chosenPlace = places.find((p) => p.id === picked.restaurantId);
  const rides = picked.restaurantId === null ? undefined : ridesFor(chosenPlace?.location ?? null);
  // Small groups store less: what the page must not show is never written (forGroupSize).
  const result = forGroupSize({
    status: cannotCome === undefined ? "no_deal" : cannotCome === 0 ? "agreed" : "partial",
    proposal: proposals[0]?.proposal ?? null,
    tally: null,
    rounds: [],
    concessionLevel: 0,
    finalists: [],
    reservations: [],
    conflicts: [],
    leakedDims: 0,
    ...(proposals.length ? { options: proposals } : {}),
    participants: input.people.length,
    memberNames: [],
    // A website that is gone is not offered as somewhere to book (reserve-check.ts).
    places: await withWorkingWebsites(
      summarizePlaces(
        places,
        choices.map((c) => c.restaurantId),
      ),
    ),
    decidedAt: Date.now(),
    detail: "full",
    roundCount: 0,
    engine: "optimizer",
    optionsScored: input.candidates.reduce(
      (n, r) => n + (r.openAt ?? []).filter((t) => input.plan.startTimes.includes(t)).length,
      0,
    ),
    ...(cannotCome !== undefined ? { cannotCome } : {}),
    ...(picked.restaurantId === null ? { noPlan: picked.reason } : {}),
    ...(rides ? { rides } : {}),
  });
  const client = await db();
  await client.execute({
    sql: "UPDATE events SET result_json = ?, decided_at = NULL WHERE id = ?",
    args: [encryptJson(result, scope.plan(eventId, "result")), eventId],
  });
  return result;
}

/**
 * Works the first plan out by itself, in two cases: the plan's time is up, and it is made from
 * whoever is done by then; or the plan is full and everyone in it is done, so there is nobody
 * left to wait for.
 *
 * Otherwise its creator presses the button: a plan with room left may still be joined. Nothing
 * runs before two people are done, so a plan whose time passed with one person waits for the
 * second. It never re-runs a plan that already has a result. Returns whether this call ran it.
 */
export async function negotiateWhenDue(eventId: string, userId: string, now = Date.now()): Promise<boolean> {
  await requireMember(eventId, userId);
  const state = await runState(eventId);
  if (state.decided || state.ready < 2) return false;
  const timeUp = state.decideAt !== null && now >= state.decideAt;
  const fullAndDone = state.members >= state.maxMembers && state.ready === state.members;
  if (!timeUp && !fullAndDone) return false;
  // Several open pages notice it at once. Counting is one atomic statement, so exactly one
  // of them takes the claim and runs; the others show the plan when it lands.
  const claim = rateKey.autoNegotiate(eventId);
  if (!(await hit(claim, LIMITS.autoNegotiate)).allowed) return false;
  const lock = rateKey.running(eventId);
  if (!(await hit(lock, LIMITS.running)).allowed) return false;
  try {
    // People who are not done are left out; when they finish, the plan can be run again.
    await countedRun(eventId, true);
  } catch (err) {
    await clearRateKey(claim); // a failed run must not block the next try
    throw err;
  } finally {
    await clearRateKey(lock);
  }
  return true;
}

/**
 * How long, and how far, the viewer's own trip is to each place on the plan's list, by place id:
 * for the plan's "Time to get there" and the list of options. Google's own figures (routes.ts),
 * from their start point (or the plan's location when they gave none) by their way of travelling
 * (by car when they did not say). Their own preferences and start point go to Google as a point
 * on the map and nothing else; nothing about anyone else, and nothing is stored with the plan.
 * A place Google gives no route to, or a lookup that cannot be made, is left out: no estimate is
 * shown in place of Google's figure.
 */
export async function myPlanTrips(eventId: string, userId: string, placeIds: string[]): Promise<Record<string, Trip>> {
  const { constraints } = await loadConstraints(eventId, userId); // also checks membership
  const { places, center } = await poolForEvent(eventId);
  const from = constraints.startPoint ?? center;
  const located = placeIds.flatMap((id) => {
    const place = places.find((p) => p.id === id);
    return place?.location ? [{ id, at: place.location }] : [];
  });
  if (!from || located.length === 0) return {};
  const mode = constraints.prefs.travel?.mode ?? DEFAULT_TRAVEL_MODE;
  const legs = await routeMatrix(
    userId,
    { lat: from.lat, lng: from.lng },
    located.map((p) => p.at),
    mode,
  );
  const out: Record<string, Trip> = {};
  located.forEach((p, i) => {
    const leg = legs?.[i];
    if (leg) out[p.id] = tripFromRoute(leg, mode);
  });
  return out;
}

/**
 * For the driver of a car in the plan's rides, and for nobody else: their route to the chosen
 * place with each rider's starting point, as links that open in Apple Maps or Google Maps
 * (route-links.ts). Null for a rider, for someone driving alone, and for a place not on the map.
 *
 * It follows the plan as it is stored and shown: the car is the one the result names this person
 * as the driver of, with those riders in that order. Only where each of them starts is read
 * afresh, and it goes to this one person: it is not part of the stored result, which the whole
 * group reads. A result stored before cars carried ids gives no route until the plan is re-run.
 */
export async function myDriverRoute(
  eventId: string,
  userId: string,
): Promise<{ apple: string; google: string; stops: string[]; unplaced: string[] } | null> {
  const result = await getResult(eventId, userId); // also checks membership
  if (!result?.proposal || result.status === "no_deal") return null;
  const car = result.rides?.cars.find((c) => c.driverId === userId);
  if (!car || car.riders.length === 0 || car.riderIds?.length !== car.riders.length) return null;
  const { places, source } = await poolForEvent(eventId);
  const place = places.find((p) => p.id === result.proposal!.restaurantId);
  if (!place?.location) return null;

  const startOf = async (id: string) => {
    try {
      const start = (await loadConstraints(eventId, id)).constraints.startPoint;
      return start ? { lat: start.lat, lng: start.lng } : null;
    } catch {
      // Someone who has since left the plan: still named in the stored rides, with nowhere to be picked up.
      return null;
    }
  };
  const route = {
    origin: await startOf(userId),
    stops: await Promise.all(car.riders.map(async (name, i) => ({ name, at: await startOf(car.riderIds![i]) }))),
  };
  const to = {
    name: place.name,
    ...(place.address ? { address: place.address } : {}),
    location: place.location,
    // A place found through Google carries Google's own id.
    ...(source === "places" ? { googlePlaceId: place.id } : {}),
  };
  return {
    apple: appleMapsRoute(route, to),
    google: googleMapsRoute(route, to),
    stops: route.stops.map((s) => s.name),
    unplaced: unplacedRiders(route),
  };
}

export async function getResult(eventId: string, userId: string): Promise<StoredResult | null> {
  await requireMember(eventId, userId);
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT result_json FROM events WHERE id = ?", args: [eventId] });
  const raw = rows[0]?.result_json;
  return raw
    ? forGroupSize(upgradeResult(JSON.parse(decryptOrPlain(String(raw), scope.plan(eventId, "result")))))
    : null;
}

/**
 * The result as a ticket's holder may have it: not for a member, so the caller must first have
 * checked the ticket's key (crypto.ts `isTicketKey`) against `decidedAt`. Only for the calendar
 * file, which holds what the ticket already shows. `current` is the page's own test for a plan
 * that is still the plan: everyone done, and nobody changed or joined since.
 */
export async function getTicketResult(eventId: string): Promise<{ result: StoredResult; current: boolean } | null> {
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT result_json FROM events WHERE id = ?", args: [eventId] });
  const raw = rows[0]?.result_json;
  if (!raw) return null;
  const result = forGroupSize(upgradeResult(JSON.parse(decryptOrPlain(String(raw), scope.plan(eventId, "result")))));
  const state = await runState(eventId);
  return { result, current: state.ready === state.members && !state.changedSince };
}

type LegacyTally = { yes: number; meh: number; no: number; reasons: Record<string, number> };
const isLegacyTally = (t: unknown): t is LegacyTally => !!t && typeof t === "object" && "yes" in (t as object);

type LegacyFinalist = { proposal: unknown; tally: unknown; relative?: number; nash?: number };

/**
 * Results stored before the masked final pick (#15) kept every finalist's
 * sorted buckets and Nash product. Only how the finalists compare is passed
 * on; the buckets are dropped here and never reach the page.
 */
function upgradeFinalists(raw: unknown): StoredResult["finalists"] {
  const list = (Array.isArray(raw) ? raw : []) as LegacyFinalist[];
  const best = Math.max(0, ...list.map((f) => f.nash ?? 0));
  return list.map((f) => ({
    proposal: f.proposal,
    tally: f.tally,
    relative: typeof f.relative === "number" ? f.relative : best > 0 ? Number(((f.nash ?? 0) / best).toFixed(6)) : 1,
  })) as StoredResult["finalists"];
}

/** Results stored before the utility-based protocol used yes/meh/no tallies. Map them so old plans still render. */
export function upgradeResult(raw: Record<string, unknown>): StoredResult {
  const fix = (t: unknown) =>
    isLegacyTally(t) ? { accept: t.yes, reluctant: t.meh, reject: t.no, dims: t.reasons ?? {}, rejectDims: {} } : t;
  const rounds = (
    (raw.rounds as { round: number; level?: number; proposals: { proposal: unknown; tally: unknown }[] }[]) ?? []
  ).map((r) => ({
    // Keep whatever else the round carries (a shortlist's later rounds are marked `exploring`).
    ...r,
    round: r.round,
    level: r.level ?? 0,
    proposals: r.proposals.map((p) => ({ ...p, tally: fix(p.tally) })),
  }));
  return {
    ...(raw as object),
    status: raw.status === "no_option" ? "no_deal" : raw.status,
    tally: fix(raw.tally),
    rounds,
    concessionLevel: (raw.concessionLevel as number) ?? 0,
    finalists: upgradeFinalists(raw.finalists),
    reservations: (raw.reservations as StoredResult["reservations"]) ?? [],
    conflicts: (raw.conflicts as StoredResult["conflicts"]) ?? [],
    leakedDims: (raw.leakedDims as number) ?? 0,
    memberNames: (raw.memberNames as string[]) ?? [],
    places: (raw.places as StoredResult["places"]) ?? {},
    detail: raw.detail === "outcome" ? "outcome" : "full",
    roundCount: (raw.roundCount as number) ?? rounds.length,
  } as StoredResult;
}

// ---------------------------------------------------------------------------
// Deletion (#5). Every statement is scoped by id, so nothing outside the plan or
// user being removed is touched. Each function is ordered so that a failure
// halfway leaves at most a cleared result behind, never another person's data.
//
// Decisions:
// - A decided plan is un-decided whenever someone leaves or deletes their account:
//   the stored result names every member, and the people left can simply run it again.
// - A plan whose creator leaves or deletes their account is handed over to the member
//   who joined earliest after them, so nobody else loses their chat. A plan with
//   nobody else in it is deleted.
// ---------------------------------------------------------------------------

async function creatorOf(eventId: string): Promise<string | null> {
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT creator_id FROM events WHERE id = ?", args: [eventId] });
  return rows[0] ? String(rows[0].creator_id) : null;
}

/**
 * Plans `userId` created (only `eventId`, if given) go to the earliest-joined other member;
 * the ones with no other member are deleted, which cascades to their members and messages.
 */
async function handOverOrDeleteCreated(userId: string, eventId?: string) {
  const client = await db();
  const onlyOne = eventId ? " AND id = ?" : "";
  const created = await client.execute({
    sql: `SELECT id FROM events WHERE creator_id = ?${onlyOne}`,
    args: eventId ? [userId, eventId] : [userId],
  });
  for (const e of created.rows) {
    const id = String(e.id);
    // Who joined when is encrypted (member-status.ts), so the earliest is found here, not in SQL.
    const { rows } = await client.execute({
      sql: `SELECT user_id, ${STATUS_COLUMNS} FROM members WHERE event_id = ? AND user_id <> ?`,
      args: [id, userId],
    });
    const next = byJoinOrder(
      rows.map((m) => ({ userId: String(m.user_id), status: readStatus(m, id, String(m.user_id)) })),
    )[0];
    if (next) {
      await client.execute({ sql: "UPDATE events SET creator_id = ? WHERE id = ?", args: [next.userId, id] });
    } else {
      await client.execute({ sql: "DELETE FROM events WHERE id = ? AND creator_id = ?", args: [id, userId] });
    }
  }
}

/** Deletes a plan with everyone's constraints, chats and the stored result. Creator only. */
export async function deletePlan(eventId: string, userId: string): Promise<void> {
  const creator = await creatorOf(eventId);
  if (!creator) throw new AccessError("That plan doesn't exist");
  if (creator !== userId) throw new AccessError("Only the person who created this plan can delete it");
  const client = await db();
  // members and messages go with it (ON DELETE CASCADE); deleted explicitly too, so this never depends on it.
  await client.execute({ sql: "DELETE FROM messages WHERE event_id = ?", args: [eventId] });
  await client.execute({ sql: "DELETE FROM members WHERE event_id = ?", args: [eventId] });
  await client.execute({ sql: "DELETE FROM events WHERE id = ? AND creator_id = ?", args: [eventId, userId] });
  await clearRateKey(rateKey.llm(eventId));
  await clearRateKey(rateKey.autoNegotiate(eventId));
  await clearRateKey(rateKey.runs(eventId));
}

/** Takes one member's constraints and private chat out of a plan and un-decides it. */
async function dropMember(eventId: string, userId: string) {
  const client = await db();
  await client.execute({
    sql: "UPDATE events SET result_json = NULL, decided_at = NULL WHERE id = ?",
    args: [eventId],
  });
  await client.execute({ sql: "DELETE FROM messages WHERE event_id = ? AND user_id = ?", args: [eventId, userId] });
  await client.execute({ sql: "DELETE FROM members WHERE event_id = ? AND user_id = ?", args: [eventId, userId] });
  // The plan without them is a different group: let it be found again as soon as everyone left is done.
  await clearRateKey(rateKey.autoNegotiate(eventId));
}

/** Removes one member's constraints and private chat from a plan and un-decides it. */
export async function leavePlan(eventId: string, userId: string): Promise<void> {
  await requireMember(eventId, userId);
  if ((await creatorOf(eventId)) === userId) await handOverOrDeleteCreated(userId, eventId);
  await dropMember(eventId, userId);
}

// ---------------------------------------------------------------------------
// What the creator controls (#119). An invite link gets forwarded, so the person who
// started the plan can take someone out, replace the link, and set how many people fit.
// ---------------------------------------------------------------------------

async function requireCreator(eventId: string, userId: string, what: string) {
  const creator = await creatorOf(eventId);
  if (!creator) throw new AccessError("That plan doesn't exist");
  if (creator !== userId) throw new AccessError(`Only the person who created this plan can ${what}`);
}

/**
 * Removes someone else from the plan, with their constraints and private chat, exactly as if
 * they had left. They can come back with the invite link, so replace the link too to keep them out.
 */
export async function removeMember(eventId: string, creatorId: string, memberId: string): Promise<void> {
  await requireCreator(eventId, creatorId, "remove someone");
  if (memberId === creatorId) throw new AccessError("To take yourself out, leave the plan instead");
  if (!(await isMember(eventId, memberId))) throw new AccessError("That person is not in this plan");
  await dropMember(eventId, memberId);
}

/** Replaces the invite link. The old one stops working; everyone already in the plan stays. */
export async function resetInviteCode(eventId: string, creatorId: string): Promise<string> {
  await requireCreator(eventId, creatorId, "replace the invite link");
  const code = await unusedInviteCode();
  const client = await db();
  await client.execute({
    sql: "UPDATE events SET invite_code = ?, invite_enc = ? WHERE id = ?",
    args: [inviteIndex(code), encrypt(code, scope.plan(eventId, "invite")), eventId],
  });
  return code;
}

/** Changes how many people fit. It cannot go below the number already in the plan. */
export async function setMaxMembers(eventId: string, creatorId: string, maxMembers: number): Promise<number> {
  await requireCreator(eventId, creatorId, "change how many people can join");
  const size = PlanSizeSchema.parse(maxMembers);
  const client = await db();
  const joined = await countMembers(eventId);
  if (size < joined) {
    throw new AccessError(
      `${joined} people are already in this plan. Remove someone first, or choose ${joined} or more.`,
    );
  }
  const { rows } = await client.execute({ sql: "SELECT * FROM events WHERE id = ?", args: [eventId] });
  const meta: PlanMeta = { ...readMeta(rows[0]), maxMembers: size };
  await client.execute({
    sql: "UPDATE events SET meta_enc = ?, max_members = 0 WHERE id = ?",
    args: [encryptJson(meta, scope.plan(eventId, "meta")), eventId],
  });
  return size;
}

/**
 * Deletes a user and everything stored about them: account (incl. encrypted email), sessions,
 * memberships, constraints and private chats. Their plans are handed over or deleted (see above).
 */
export async function deleteAccount(userId: string): Promise<void> {
  const client = await db();
  await client.execute({
    sql: "UPDATE events SET result_json = NULL, decided_at = NULL WHERE id IN (SELECT event_id FROM members WHERE user_id = ?)",
    args: [userId],
  });
  await handOverOrDeleteCreated(userId);
  await client.execute({ sql: "DELETE FROM messages WHERE user_id = ?", args: [userId] });
  await client.execute({ sql: "DELETE FROM members WHERE user_id = ?", args: [userId] });
  await client.execute({ sql: "DELETE FROM sessions WHERE user_id = ?", args: [userId] });
  await clearRateKey(rateKey.chat(userId));
  await clearRateKey(rateKey.createPlan(userId));
  await client.execute({ sql: "DELETE FROM llm_spend WHERE payer = ?", args: [payerKey(userId)] });
  await client.execute({ sql: "DELETE FROM users WHERE id = ?", args: [userId] });
}
