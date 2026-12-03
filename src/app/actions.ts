"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ZodError, z } from "zod";
import { headers } from "next/headers";
import { AuthError, authenticate, checkIpLimit, createGuest, createUser, upgradeGuest } from "@/lib/auth";
import type { MissingField } from "@/lib/constraints";
import type { AnswerStep } from "@/lib/member-state";
import type { ChatTurn } from "@/lib/extract";
import {
  AccessError,
  DEFAULT_PLAN_SIZE,
  DecideAfterSchema,
  PlanSizeSchema,
  createEvent,
  deleteAccount,
  deletePlan,
  getEventByCode,
  joinEvent,
  leavePlan,
  negotiateWhenDue,
  removeMember,
  resetInviteCode,
  runNegotiation,
  sendMessage,
  setMaxMembers,
  setReady,
  planPulse,
  pickOption,
} from "@/lib/events";
import { SESSION_TOKEN, suggestLocations, type LocationSuggestion, type PickedPlace } from "@/lib/places";
import { hit, LIMITS, rateKey } from "@/lib/ratelimit";
import { planDateSchema } from "@/lib/plan-date";
import { DEFAULT_SCENARIO, ScenarioIdSchema, scenarioFor } from "@/lib/scenario";
import { planCodeFrom } from "@/lib/plan-code";
import { MEMORY_ITEMS, type MemoryItem } from "@/lib/memory";
import { forgetMemory } from "@/lib/memory-store";
import { currentUser, endSession, requireUser, startSession } from "@/lib/session";
import { safeNext } from "@/lib/redirect";
import { castVote, OptionKeySchema, VoteSchema } from "@/lib/votes";

export type FormState = { error?: string };

/** The client's IP. On Vercel the first x-forwarded-for entry is set by the platform. */
async function clientIp(): Promise<string> {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
}

function friendly(err: unknown): string {
  if (err instanceof ZodError) return err.issues[0]?.message ?? "Invalid input";
  if (err instanceof AuthError || err instanceof AccessError) return err.message;
  console.error(err);
  return "Something went wrong. Please try again.";
}

export async function signupAction(_: FormState, form: FormData): Promise<FormState> {
  try {
    await checkIpLimit("signup", await clientIp());
    const input = {
      email: String(form.get("email") ?? ""),
      displayName: String(form.get("displayName") ?? ""),
      password: String(form.get("password") ?? ""),
    };
    // A guest who signs up keeps their plans: the row they already have becomes the account.
    const guest = await currentUser();
    if (guest?.guest) {
      await upgradeGuest(guest.id, input);
      // The session is the same one, so nothing else tells the header it is no longer a guest's.
      revalidatePath("/", "layout");
    } else await startSession((await createUser(input)).id);
  } catch (err) {
    return { error: friendly(err) };
  }
  redirect(safeNext(form.get("next")));
}

export async function loginAction(_: FormState, form: FormData): Promise<FormState> {
  try {
    await checkIpLimit("login", await clientIp());
    const user = await authenticate({
      email: String(form.get("email") ?? ""),
      password: String(form.get("password") ?? ""),
    });
    await startSession(user.id);
  } catch (err) {
    return { error: friendly(err) };
  }
  redirect(safeNext(form.get("next")));
}

/** Shown for a code that leads nowhere. It does not say whether the code was close. */
const NO_SUCH_PLAN = "No plan has that code. Check it with whoever invited you.";

/**
 * Join a plan with its code and a name, without an account (#160). Every try counts against the
 * same per-network limit as signing up, whether or not the code exists, so this can neither be
 * used to make people without end nor to guess plan codes.
 */
export async function guestAction(_: FormState, form: FormData): Promise<FormState> {
  let code: string;
  try {
    const existing = await currentUser();
    if (!existing) await checkIpLimit("signup", await clientIp());
    const displayName = String(form.get("displayName") ?? "");
    if (!existing && !displayName.trim()) return { error: "Enter a name" };
    code = planCodeFrom(form.get("code"));
    if (!code || !(await getEventByCode(code))) return { error: NO_SUCH_PLAN };
    const user = existing ?? (await createGuest({ displayName }));
    if (!existing) await startSession(user.id);
    try {
      await joinEvent(code, user.id);
    } catch (err) {
      // A full plan: the plan page says so, and says what to do about it.
      if (!(err instanceof AccessError)) throw err;
    }
  } catch (err) {
    return { error: friendly(err) };
  }
  redirect(`/e/${code}`);
}

export async function logoutAction() {
  await endSession();
  redirect("/login");
}

/** The suggestion picked for the location, if the form says one was. createEvent checks the values. */
function pickedPlace(form: FormData): PickedPlace | null {
  const placeId = String(form.get("placeId") ?? "");
  if (!placeId) return null;
  return { placeId, sessionToken: String(form.get("placeSession") ?? "") || undefined };
}

const SuggestInput = z.object({
  input: z.string().trim().min(2).max(120),
  sessionToken: z.string().regex(SESSION_TOKEN),
});

/**
 * Google's suggestions for what is being typed into a new plan's location. Quietly empty when
 * there is no Places key, the person has asked for too many, or Google is unreachable: the
 * field still takes free text, which is looked up when the plan is created.
 */
export async function suggestLocationsAction(input: string, sessionToken: string): Promise<LocationSuggestion[]> {
  const user = await requireUser();
  const key = process.env.GOOGLE_PLACES_API_KEY?.trim();
  const parsed = SuggestInput.safeParse({ input, sessionToken });
  if (user.guest || !key || !parsed.success) return [];
  if (!(await hit(rateKey.suggest(user.id), LIMITS.suggestPerUser)).allowed) return [];
  try {
    return await suggestLocations(parsed.data.input, key, parsed.data.sessionToken);
  } catch (err) {
    console.error("Could not suggest locations:", (err as Error).message);
    return [];
  }
}

export async function createEventAction(_: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  // A guest cannot come back from another browser, so a plan they made could be left with nobody able to manage it.
  if (user.guest) return { error: "Guests can join plans. Create an account to start your own." };
  let code: string;
  try {
    const scenario = ScenarioIdSchema.parse(form.get("scenario") ?? DEFAULT_SCENARIO);
    // The form always sends a date; a request without one is refused here rather than defaulted.
    const date = planDateSchema().parse(String(form.get("date") ?? ""));
    code = (
      await createEvent(
        user.id,
        String(form.get("title") ?? ""),
        String(form.get("location") ?? ""),
        scenario,
        date,
        PlanSizeSchema.parse(form.get("maxMembers") ?? DEFAULT_PLAN_SIZE),
        DecideAfterSchema.parse(form.get("decideAfter") ?? 0),
        pickedPlace(form),
      )
    ).inviteCode;
  } catch (err) {
    return { error: friendly(err) };
  }
  redirect(`/e/${code}`);
}

export async function joinEventAction(code: string) {
  const user = await requireUser(`/e/${code}`);
  try {
    await joinEvent(code, user.id);
  } catch (err) {
    // A full plan or a replaced link: the page itself says which, so show it again rather than an error screen.
    if (!(err instanceof AccessError)) throw err;
  }
  revalidatePath(`/e/${code}`);
}

export type ChatState = {
  messages: ChatTurn[];
  summary: string[];
  missing: MissingField[];
  progress: AnswerStep[];
  error?: string;
};

export async function sendMessageAction(
  eventId: string,
  inviteCode: string,
  text: string,
): Promise<ChatState | { error: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    const { messages, constraints, scenario } = await sendMessage(eventId, user.id, text);
    revalidatePath(`/e/${inviteCode}`);
    const { describeConstraints, missingFields, answerProgress } = scenarioFor(scenario);
    return {
      messages,
      summary: describeConstraints(constraints),
      missing: missingFields(constraints),
      progress: answerProgress(constraints),
    };
  } catch (err) {
    return { error: friendly(err) };
  }
}

/** Shown to the person whose "I'm done" should have started a plan whose time was up, when it could not. */
const AUTO_FAILED = "You're marked done, but the plan couldn't be worked out just now. It will be tried again.";

export async function setReadyAction(
  eventId: string,
  inviteCode: string,
  ready: boolean,
): Promise<{ error?: string; notice?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  // A server action can be called with any JSON: the string "false" must not count as done.
  if (typeof ready !== "boolean") return { error: "Something went wrong. Please try again." };
  try {
    await setReady(eventId, user.id, ready);
  } catch (err) {
    return { error: friendly(err) };
  }
  // A plan whose time is already up is worked out as soon as a second person is done, and a full
  // plan as soon as its last person is. If that fails, being done still stands.
  let notice: string | undefined;
  if (ready) {
    try {
      await negotiateWhenDue(eventId, user.id);
    } catch (err) {
      console.error("Automatic negotiation failed:", (err as Error).message);
      notice = AUTO_FAILED;
    }
  }
  revalidatePath(`/e/${inviteCode}`);
  return notice ? { notice } : {};
}

export async function runNegotiationAction(eventId: string, inviteCode: string): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await runNegotiation(eventId, user.id);
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath(`/e/${inviteCode}`);
  return {};
}

/**
 * Likes one option on the plan's list (1), or takes the like back (null). Any member
 * may vote, guests included: they answered the same questions and the plan is theirs too.
 */
export async function voteOptionAction(
  eventId: string,
  inviteCode: string,
  key: string,
  vote: 1 | null,
): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await castVote(String(eventId), user.id, OptionKeySchema.parse(key), VoteSchema.parse(vote));
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath(`/e/${inviteCode}`);
  return {};
}

/** Creator only (checked in pickOption). Makes one of the options on the list the plan. */
export async function pickOptionAction(eventId: string, inviteCode: string, key: string): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await pickOption(String(eventId), user.id, OptionKeySchema.parse(key));
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath(`/e/${inviteCode}`);
  return {};
}

/** Creator only (checked in deletePlan). Removes the plan with everyone's chats and the result. */
export async function deletePlanAction(eventId: string, inviteCode: string): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await deletePlan(eventId, user.id);
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath("/");
  redirect("/");
}

/** Creator only (checked in removeMember). Takes someone else out of the plan, with their chat and constraints. */
export async function removeMemberAction(
  eventId: string,
  inviteCode: string,
  memberId: string,
): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await removeMember(eventId, user.id, memberId);
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath(`/e/${inviteCode}`);
  return {};
}

/** Creator only (checked in resetInviteCode). The old link stops working and the page moves to the new one. */
export async function resetInviteAction(eventId: string, inviteCode: string): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  let code: string;
  try {
    code = await resetInviteCode(eventId, user.id);
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath("/");
  redirect(`/e/${code}`);
}

/** Creator only (checked in setMaxMembers). Changes how many people fit in the plan. */
export async function setMaxMembersAction(
  eventId: string,
  inviteCode: string,
  maxMembers: number,
): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await setMaxMembers(eventId, user.id, maxMembers);
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath(`/e/${inviteCode}`);
  return {};
}

/** Removes the caller's own constraints and chat from a plan. */
export async function leavePlanAction(eventId: string, inviteCode: string): Promise<{ error?: string }> {
  const user = await requireUser(`/e/${inviteCode}`);
  try {
    await leavePlan(eventId, user.id);
  } catch (err) {
    return { error: friendly(err) };
  }
  revalidatePath("/");
  redirect("/");
}

/**
 * Forgets one thing remembered about the caller between plans, or all of it (memory.ts). Their
 * own memory only; anything that is not one of the listed things does nothing.
 */
export async function forgetMemoryAction(item: string): Promise<void> {
  const user = await requireUser("/account");
  if (item === "all" || (MEMORY_ITEMS as readonly string[]).includes(item))
    await forgetMemory(user.id, item as MemoryItem | "all");
  revalidatePath("/account");
}

/**
 * Deletes the caller's account and all their data. Asks for the password again first, except of
 * a guest: they never chose one, and the session they are here with is all there is to check.
 * For a guest this is also the only way to leave, since they have nothing to log back in with.
 */
export async function deleteAccountAction(_: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  if (!user.guest) {
    try {
      await authenticate({ email: user.email, password: String(form.get("password") ?? "") });
    } catch (err) {
      return { error: err instanceof AuthError ? "That password isn't right" : friendly(err) };
    }
  }
  try {
    await deleteAccount(user.id);
    await endSession();
  } catch (err) {
    return { error: friendly(err) };
  }
  redirect(user.guest ? "/" : "/signup");
}

/**
 * What the open plan page asks every few seconds (GroupActions.tsx): a short string that
 * differs when the page would. Null for someone signed out or not in the plan.
 */
export async function planPulseAction(eventId: string): Promise<string | null> {
  const user = await currentUser();
  if (!user || typeof eventId !== "string") return null;
  // Open pages ask this every few seconds, so this is also where a plan whose time is up gets
  // worked out: nothing else is running to notice the time. The same goes for a plan that became
  // full and done without anyone pressing "I'm done" last, when its creator lowered its size.
  try {
    await negotiateWhenDue(eventId, user.id);
  } catch (err) {
    if (!(err instanceof AccessError)) console.error("Timed plan failed:", (err as Error).message);
  }
  return planPulse(eventId, user.id);
}
