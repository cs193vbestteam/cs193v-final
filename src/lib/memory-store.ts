import "server-only";
import { decryptJson, encryptJson, scope } from "./crypto";
import { db } from "./db";
import { emptyMemory, parseMemory, type MemoryItem, type Remembered } from "./memory";
import type { MemberState } from "./member-state";
import { forgetItem, hasMemory, mergeMemory } from "./recall";

/**
 * Where what is remembered about a person is kept (memory.ts): one encrypted value on their own
 * row, opened with their own key. A guest has none: there is no account to remember against, and
 * a guest who never comes back would leave it behind.
 *
 * It is written when they press "I'm done", read when they join their next plan, shown and
 * forgotten on the account page, and deleted with the account.
 *
 * Someone who finished their chats before this existed has nothing written yet (NULL). Their
 * finished chats are read once, the first time it matters (events.ts: myMemory), so the account
 * page does not say "nothing yet" to a person who has pressed "I'm done" many times.
 */

/** What is remembered about this person, or null for a guest, an unknown user, or nothing yet. */
export async function getMemory(userId: string): Promise<Remembered | null> {
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT is_guest, memory_enc FROM users WHERE id = ?", args: [userId] });
  const row = rows[0];
  if (!row || Number(row.is_guest ?? 0) === 1 || !row.memory_enc) return null;
  try {
    const memory = parseMemory(decryptJson(String(row.memory_enc), scope.memory(userId)));
    return hasMemory(memory) ? memory : null;
  } catch {
    // A value that will not open is treated as nothing remembered, never as a reason to fail a chat.
    return null;
  }
}

async function write(userId: string, memory: Remembered): Promise<void> {
  const client = await db();
  await client.execute({
    sql: "UPDATE users SET memory_enc = ? WHERE id = ? AND is_guest = 0",
    // Always a value, even when nothing is left: NULL means their chats have never been looked at
    // (rememberEarlier below), and something they asked to be forgotten must not come back from those.
    args: [encryptJson(memory, scope.memory(userId)), userId],
  });
}

/** Keep what this finished chat says about the person, on top of what was kept before. Never for a guest. */
export async function rememberFrom(userId: string, state: MemberState): Promise<void> {
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT is_guest FROM users WHERE id = ?", args: [userId] });
  if (!rows[0] || Number(rows[0].is_guest ?? 0) === 1) return;
  await write(userId, mergeMemory((await getMemory(userId)) ?? emptyMemory(), state));
}

/** Forget one remembered thing, or all of it. */
export async function forgetMemory(userId: string, item: MemoryItem | "all"): Promise<void> {
  const before = await getMemory(userId);
  if (!before) return;
  await write(userId, item === "all" ? emptyMemory() : forgetItem(before, item));
}

/** True for an account whose chats have never been looked at: nothing written, not even an empty value. */
export async function neverRemembered(userId: string): Promise<boolean> {
  const client = await db();
  const { rows } = await client.execute({ sql: "SELECT is_guest, memory_enc FROM users WHERE id = ?", args: [userId] });
  const row = rows[0];
  return !!row && Number(row.is_guest ?? 0) !== 1 && !row.memory_enc;
}

/**
 * Keep what these finished chats say, oldest first so the latest answer wins. Written even when
 * they say nothing, so it is done once.
 */
export async function rememberEarlier(userId: string, finished: readonly MemberState[]): Promise<void> {
  if (!(await neverRemembered(userId))) return;
  await write(
    userId,
    finished.reduce((memory, state) => mergeMemory(memory, state), emptyMemory()),
  );
}
