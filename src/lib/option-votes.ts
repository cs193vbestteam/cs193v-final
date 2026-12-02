/**
 * Votes on the options of a plan, the parts the browser needs too: what an option is called, what
 * pressing a vote button does, and the order the list is shown in. Storage is in votes.ts.
 */

/** Up or down. A member has at most one of them on each option. */
export type Vote = 1 | -1;

/** How many members voted an option up and down. Never who. */
export type VoteCount = { up: number; down: number };

/** What one viewer is sent: the counts for every option, and their own votes. */
export type OptionVotes = { counts: Record<string, VoteCount>; mine: Record<string, Vote> };

export const NO_VOTES: OptionVotes = { counts: {}, mine: {} };

/** An option is a place at a time: the same key the list's tiles are keyed by. */
export function optionKey(p: { restaurantId: string; slot: string }): string {
  return `${p.restaurantId}-${p.slot}`;
}

/** Pressing the vote you already have takes it back; pressing the other one switches to it. */
export function nextVote(current: Vote | undefined, pressed: Vote): Vote | null {
  return current === pressed ? null : pressed;
}

export const netVotes = (c: VoteCount | undefined) => (c ? c.up - c.down : 0);

/**
 * The options with the most net votes (up minus down) first. Ties keep the order they came in,
 * which is best fit for the group first, so a list nobody has voted on is the optimizer's order.
 */
export function byVotes<T extends { key: string }>(items: T[], counts: Record<string, VoteCount>): T[] {
  return items
    .map((item, i) => ({ item, i, net: netVotes(counts[item.key]) }))
    .sort((a, b) => b.net - a.net || a.i - b.i)
    .map(({ item }) => item);
}

/** The viewer's vote on `key` set to `vote` (null takes it back), with the counts to match. */
export function withVote(votes: OptionVotes, key: string, vote: Vote | null): OptionVotes {
  const before = votes.mine[key];
  const count = { ...(votes.counts[key] ?? { up: 0, down: 0 }) };
  if (before === 1) count.up = Math.max(0, count.up - 1);
  if (before === -1) count.down = Math.max(0, count.down - 1);
  if (vote === 1) count.up++;
  if (vote === -1) count.down++;
  const mine = { ...votes.mine };
  if (vote === null) delete mine[key];
  else mine[key] = vote;
  return { counts: { ...votes.counts, [key]: count }, mine };
}
