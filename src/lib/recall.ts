import { describeTypes, excludedFor, findCuisine } from "./cuisine-table";
import { MEMORY_ITEMS, emptyMemory, type MemoryItem, type Remembered } from "./memory";
import { MODE_WORDS, type MemberState } from "./member-state";
import { DIETARY_NEEDS, PersonPreferencesSchema, type DietaryNeed, type PersonPreferences } from "./optimizer-input";
import { RECALL_PREFIX } from "./recall-offer";

/**
 * Remembering a person between plans (memory.ts): what is taken from a finished chat, how it is
 * said back at the start of the next one, and what a "yes" does.
 *
 * Nothing remembered is ever put into a new plan silently. The assistant's opening message says
 * what it remembers and asks; only a yes records it (`recalled`). Until then it is an offer kept
 * beside the person's answers, and the plan treats them as having said nothing.
 */

// ---------------------------------------------------------------------------------------
// From a finished chat
// ---------------------------------------------------------------------------------------

/** What this chat says about the person that is worth keeping. Only what they actually said. */
export function remember(state: MemberState): Remembered {
  const { prefs, chat } = state;
  const out: Remembered = emptyMemory();
  const allergies = (prefs.notes ?? []).filter((n) => n.type === "allergy").map((n) => n.text);
  if (prefs.dietary?.length) out.dietary = [...prefs.dietary];
  if (allergies.length) out.allergies = allergies;
  if (chat.answered.includes("diet") && !out.dietary && !out.allergies) out.nothingOffLimits = true;
  if (prefs.cuisine?.excluded?.length) out.excluded = [...prefs.cuisine.excluded];
  if (prefs.cuisine?.avoided?.length) out.avoided = [...prefs.cuisine.avoided];
  if (state.startPoint) out.startPoint = state.startPoint;
  const mode = prefs.travel?.mode ?? state.travelMode;
  if (mode) out.travelMode = mode;
  if (prefs.ride?.seats !== undefined) out.seats = prefs.ride.seats;
  if (prefs.quickPlaces) out.quickPlaces = prefs.quickPlaces;
  return out;
}

/**
 * What is kept after a chat: the latest answer wins, thing by thing. Something this chat did not
 * touch stays as it was (a plan with no map never hears a start point, and must not erase one).
 * The diet question is one thing: once it is answered, the diet, the allergies and "nothing" are
 * all replaced together, so "I'm not vegetarian any more" is not undone by the old record.
 */
export function mergeMemory(before: Remembered, state: MemberState): Remembered {
  const now = remember(state);
  const out: Remembered = { ...before, version: 1 };
  if (state.chat.answered.includes("diet")) {
    delete out.dietary;
    delete out.allergies;
    delete out.nothingOffLimits;
  }
  // Food they ruled out is replaced whenever food came up at all, or a remembered list was confirmed.
  if (state.prefs.cuisine || state.recall?.status === "confirmed") {
    delete out.excluded;
    delete out.avoided;
  }
  if (state.prefs.ride) delete out.seats;
  return { ...out, ...now };
}

/** The same memory without one thing. */
export function forgetItem(memory: Remembered, item: MemoryItem): Remembered {
  const out = { ...memory };
  if (item === "diet") {
    delete out.dietary;
    delete out.nothingOffLimits;
  } else if (item === "allergies") delete out.allergies;
  else if (item === "excluded") delete out.excluded;
  else if (item === "avoided") delete out.avoided;
  else if (item === "start") delete out.startPoint;
  else if (item === "travel") delete out.travelMode;
  else if (item === "car") delete out.seats;
  else delete out.quickPlaces;
  return out;
}

// ---------------------------------------------------------------------------------------
// In words
// ---------------------------------------------------------------------------------------

const list = (xs: readonly string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

/** Each remembered thing, named and in words, for the person it is about. Nothing for what is not remembered. */
export function describeMemory(memory: Remembered): { item: MemoryItem; label: string; text: string }[] {
  const texts: Record<MemoryItem, string | null> = {
    diet: memory.dietary?.length ? list(memory.dietary) : memory.nothingOffLimits ? "nothing you can't eat" : null,
    allergies: memory.allergies?.length ? memory.allergies.join("; ") : null,
    excluded: memory.excluded?.length ? list(describeTypes(memory.excluded)) : null,
    avoided: memory.avoided?.length ? list(describeTypes(memory.avoided)) : null,
    start: memory.startPoint?.label ?? null,
    travel: memory.travelMode ? MODE_WORDS[memory.travelMode] : null,
    car:
      memory.seats === undefined
        ? null
        : memory.seats > 0
          ? `you drive, with room for ${memory.seats}`
          : "you drive, with no room for others",
    quickPlaces:
      memory.quickPlaces === "ok" ? "fine with you" : memory.quickPlaces === "no" ? "you'd rather sit down" : null,
  };
  const labels: Record<MemoryItem, string> = {
    diet: "Diet",
    allergies: "Allergies",
    excluded: "Won't eat",
    avoided: "Would rather not have",
    start: "Usually coming from",
    travel: "Usually travel",
    car: "Car",
    quickPlaces: "Quick counter places",
  };
  return MEMORY_ITEMS.flatMap((item) => (texts[item] ? [{ item, label: labels[item], text: texts[item]! }] : []));
}

export const hasMemory = (memory: Remembered | null | undefined): memory is Remembered =>
  !!memory && describeMemory(memory).length > 0;

/**
 * What the assistant adds to its opening message: what it remembers, and the question. Said by
 * code, so it is exactly what a yes will record.
 */
export function recallQuestion(memory: Remembered): string {
  const parts: string[] = [];
  if (memory.dietary?.length) parts.push(list(memory.dietary));
  else if (memory.nothingOffLimits) parts.push("nothing you can't eat");
  if (memory.allergies?.length) parts.push(`allergy: ${memory.allergies.join("; ")}`);
  if (memory.excluded?.length) parts.push(`no ${list(describeTypes(memory.excluded))}`);
  if (memory.avoided?.length) parts.push(`rather not ${list(describeTypes(memory.avoided))}`);
  if (memory.startPoint) parts.push(`coming from ${memory.startPoint.label}`);
  if (memory.seats !== undefined)
    parts.push(memory.seats > 0 ? `driving, with room for ${memory.seats}` : "driving, with no room for others");
  else if (memory.travelMode) parts.push(MODE_WORDS[memory.travelMode]);
  if (memory.quickPlaces)
    parts.push(memory.quickPlaces === "ok" ? "quick counter places are fine" : "a sit-down place");
  return `${RECALL_PREFIX}${parts.join("; ")}. Is that still right? Say yes, or tell me what changed.`;
}

// ---------------------------------------------------------------------------------------
// A yes
// ---------------------------------------------------------------------------------------

/** The person's answers with what was remembered recorded among them. What they said in this chat already stays. */
export function applyRemembered(state: MemberState, memory: Remembered): MemberState {
  const prefs: Record<string, unknown> = { ...state.prefs };
  const answered = new Set(state.chat.answered);
  if (memory.dietary?.length && !state.prefs.dietary?.length) prefs.dietary = memory.dietary;
  if (memory.allergies?.length) {
    const notes = [...(state.prefs.notes ?? [])];
    for (const text of memory.allergies)
      if (!notes.some((n) => n.text.toLowerCase() === text.toLowerCase())) notes.push({ type: "allergy", text });
    prefs.notes = notes.slice(-10);
  }
  if (memory.dietary?.length || memory.allergies?.length || memory.nothingOffLimits) answered.add("diet");
  if (memory.excluded?.length || memory.avoided?.length) {
    const cuisine = state.prefs.cuisine;
    const scored = Object.keys(cuisine?.scores ?? {});
    // What they asked for in this chat wins over a remembered "no".
    const fresh = (types: readonly string[] | undefined, taken: readonly string[]) =>
      (types ?? []).filter((t) => !scored.includes(t) && !taken.includes(t));
    const excluded = [...new Set([...(cuisine?.excluded ?? []), ...fresh(memory.excluded, [])])];
    const avoided = [...new Set([...(cuisine?.avoided ?? []), ...fresh(memory.avoided, excluded)])];
    prefs.cuisine = {
      ...(cuisine ?? { strength: "mild" }),
      ...(excluded.length ? { excluded } : {}),
      ...(avoided.length ? { avoided } : {}),
    };
  }
  let travelMode = state.travelMode ?? memory.travelMode ?? null;
  if (memory.seats !== undefined && !state.prefs.ride) {
    prefs.ride = { seats: memory.seats };
    travelMode = "drive";
  }
  if (travelMode && state.prefs.travel && !state.prefs.travel.mode)
    prefs.travel = { ...state.prefs.travel, mode: travelMode };
  if (memory.quickPlaces && !state.prefs.quickPlaces) prefs.quickPlaces = memory.quickPlaces;

  const checked = PersonPreferencesSchema.safeParse(prefs);
  // A record that no longer fits (a food type the table dropped) is not worth breaking the chat over.
  const next: PersonPreferences = checked.success ? checked.data : state.prefs;
  return {
    ...state,
    prefs: next,
    startPoint: state.startPoint ?? memory.startPoint ?? null,
    travelMode,
    chat: { ...state.chat, answered: checked.success ? [...answered] : state.chat.answered },
  };
}

/** A message that is nothing but a yes, or nothing but a no, to "is that still right?". */
const YES =
  /^\W*(?:yes|yep|yeah|yup|ya|correct|right|still right|that(?:'|’)?s right|all (?:good|correct|right)|same(?: as (?:before|last time))?|sure|ok(?:ay)?|sounds (?:good|right)|对|是的|没错)\W*$/i;
const NO = /^\W*(?:no|nope|none of (?:that|it)|not any ?more|forget (?:that|it|all of (?:that|it)))\W*$/i;

/** Words in a message that say most of it still holds, whatever else the message says. */
const MOSTLY_YES = /\b(?:yes|yep|yeah|same|still|the rest|except|apart from|other than|but)\b/i;

/**
 * What was remembered, less what the person says no longer holds, named in their words: a diet
 * ("vegetarian"), a food ("fish" takes seafood off both food lists), or one of the other things
 * ("car", "start", "allergies"). A word that names nothing is ignored.
 */
export function withoutExceptions(memory: Remembered, except: readonly string[] = []): Remembered {
  let out: Remembered = { ...memory };
  for (const raw of except) {
    const word = raw.trim().toLowerCase();
    if (!word) continue;
    if ((DIETARY_NEEDS as readonly string[]).includes(word)) {
      const dietary = (out.dietary ?? []).filter((d) => d !== (word as DietaryNeed));
      out = { ...out, dietary: dietary.length ? dietary : undefined };
    } else if (/\ballerg/.test(word)) out = forgetItem(out, "allergies");
    else if (/\b(?:car|seats?|driv\w*|rides?)\b/.test(word)) {
      out = forgetItem(out, "car");
      if (out.travelMode === "drive") out = forgetItem(out, "travel");
    } else if (/\b(?:start|starting|coming from|location|address|where)\b/.test(word)) out = forgetItem(out, "start");
    else if (/\b(?:travel|walk\w*|bik\w*|transit|uber|lyft)\b/.test(word)) out = forgetItem(out, "travel");
    else if (/\b(?:counter|juice|sit[- ]?down)\b/.test(word)) out = forgetItem(out, "quickPlaces");
    else {
      // "Fish" is how people say it; the table's word is seafood.
      const food = findCuisine(word) ?? (/\bfish\b/.test(word) ? findCuisine("seafood") : null);
      if (!food) continue;
      const types = new Set(excludedFor(food));
      const keep = (list: string[] | undefined) => {
        const left = (list ?? []).filter((t) => !types.has(t));
        return left.length ? left : undefined;
      };
      out = { ...out, excluded: keep(out.excluded), avoided: keep(out.avoided) };
    }
  }
  return out;
}

/**
 * The state after the person's answer to the offer, if this message is one. `said` is the
 * model's reading ("confirm" or "decline") and `except` what it heard no longer holds; a bare
 * yes or no is read here as well, so the rule-based reader, and a model that forgets to say,
 * still get it right. Anything else leaves the offer open.
 *
 * "All the same, but I'm biking this time" is a yes with one change. The model has called that
 * a no, which threw away the diet with the car: a decline is only taken when nothing in the
 * message says the rest still holds.
 */
export function recalled(state: MemberState, message: string, said?: string, except?: readonly string[]): MemberState {
  const offer = state.recall;
  if (!offer || offer.status !== "offered") return state;
  const read =
    said === "confirm" || said === "decline"
      ? said
      : YES.test(message)
        ? "confirm"
        : NO.test(message)
          ? "decline"
          : null;
  if (read === null) return state;
  const answer = read === "decline" && !NO.test(message) && MOSTLY_YES.test(message) ? "confirm" : read;
  if (answer === "decline") return { ...state, recall: { ...offer, status: "declined" } };
  return {
    ...applyRemembered(state, withoutExceptions(offer.memory, except)),
    recall: { ...offer, status: "confirmed" },
  };
}
