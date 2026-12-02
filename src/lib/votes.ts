import { z } from "zod";
import { db } from "./db";
import { decryptJson, encryptJson, scope } from "./crypto";
import { AccessError, getResult } from "./events";
import { optionKey, type OptionVotes, type Vote, type VoteCount } from "./option-votes";

/**
 * Members vote the options of a plan up or down (PlanOptions.tsx). Each member's votes are one
 * value in their own row (members.votes_enc), encrypted with a key for that member in that plan
 * (crypto.ts `scope.votes`), so a copy of the database does not show who wanted what. The server
 * opens them only to count: a viewer is sent the counts and their own votes, never anyone else's.
 *
 * A vote is for a place at a time on the current list. When the plan is run again, votes on
 * options still on the list carry over; votes on options that left it stop counting, and are
 * dropped the next time that member votes.
 */

/** What a vote request may carry: a like, or null to take it back. Down votes are not offered (yet). */
export const VoteSchema = z.union([z.literal(1), z.null()]);
export const OptionKeySchema = z.string().min(1).max(200);

type MyVotes = Record<string, Vote>;

function readVotes(raw: unknown, eventId: string, userId: string): MyVotes {
  if (!raw) return {};
  const parsed = decryptJson<Record<string, unknown>>(String(raw), scope.votes(eventId, userId));
  const out: MyVotes = {};
  for (const [key, v] of Object.entries(parsed)) if (v === 1 || v === -1) out[key] = v;
  return out;
}

/** The options a member may vote on now: the shortlist of the current result. Checks membership. */
async function votableKeys(eventId: string, userId: string): Promise<string[]> {
  const result = await getResult(eventId, userId);
  if (!result?.proposal || result.status === "no_deal") return [];
  const listed = result.options?.length ? result.options.map((o) => o.proposal) : [result.proposal];
  return listed.map(optionKey);
}

/** The counts on every option on the list, and the viewer's own votes. For members only. */
export async function optionVotes(eventId: string, viewerId: string): Promise<OptionVotes> {
  const keys = new Set(await votableKeys(eventId, viewerId));
  const counts: Record<string, VoteCount> = {};
  const mine: MyVotes = {};
  if (keys.size === 0) return { counts, mine };
  const client = await db();
  const { rows } = await client.execute({
    sql: "SELECT user_id, votes_enc FROM members WHERE event_id = ? AND votes_enc IS NOT NULL",
    args: [eventId],
  });
  for (const row of rows) {
    const userId = String(row.user_id);
    for (const [key, vote] of Object.entries(readVotes(row.votes_enc, eventId, userId))) {
      if (!keys.has(key)) continue;
      const count = (counts[key] ??= { up: 0, down: 0 });
      if (vote === 1) count.up++;
      else count.down++;
      if (userId === viewerId) mine[key] = vote;
    }
  }
  return { counts, mine };
}

/**
 * Sets the member's vote on one option of the current list: up, down, or none. One vote per
 * member per option, so voting up replaces a down vote and the other way round.
 */
export async function castVote(eventId: string, userId: string, key: string, vote: Vote | null): Promise<void> {
  const keys = await votableKeys(eventId, userId);
  if (!keys.includes(key)) throw new AccessError("That option is no longer on the list");
  const client = await db();
  const { rows } = await client.execute({
    sql: "SELECT votes_enc FROM members WHERE event_id = ? AND user_id = ?",
    args: [eventId, userId],
  });
  const current = readVotes(rows[0]?.votes_enc, eventId, userId);
  // Only options still on the list are kept, so the stored value does not grow with every re-run.
  const next: MyVotes = {};
  for (const k of keys) if (current[k] && k !== key) next[k] = current[k];
  if (vote !== null) next[key] = vote;
  await client.execute({
    sql: "UPDATE members SET votes_enc = ? WHERE event_id = ? AND user_id = ?",
    args: [Object.keys(next).length ? encryptJson(next, scope.votes(eventId, userId)) : null, eventId, userId],
  });
}
