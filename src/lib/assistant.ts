import { z } from "zod";
import { RUBRIC, TOOL, stateBlock, type PlanContext } from "./assistant-prompt";
import { MAX_OUTPUT_TOKENS, MAX_REPLY_CHARS } from "./chat-limits";
import { missingFields, type Pending, type MissingField } from "./constraints";
import {
  compactExcluded,
  compactScores,
  describeMatch,
  NEAR_SCORE,
  avoidedFor,
  excludedFor,
  findCuisine,
  leaningOf,
  findStyle,
  lowerBroadWish,
  matchCuisine,
  mergeScores,
  parentCuisine,
  scoresFor,
  type CuisineMatch,
} from "./cuisine-table";
import { enforceLimits, type ChatTurn } from "./extract";
import { ruleTurn } from "./extract-rules";
import { applyLegacyUpdate, toRulesView } from "./legacy-adapter";
import {
  MAX_ASSISTANT_TURNS,
  REQUIRED,
  answerProgress,
  VARIABLES,
  allowedToAsk,
  missingRequired,
  preferencesChanged,
  quickPlacesStatus,
  rideJustAsked,
  rideStatus,
  travelModeOf,
  timesIn,
  toRanges,
  type MemberState,
  type Variable,
  FEATURE_PHRASES,
  MODE_WORDS,
} from "./member-state";
import {
  DIETARY_NEEDS,
  LIMITS,
  MEALS,
  PRIORITY_DIMS,
  PersonPreferencesSchema,
  QUICK_PLACES,
  START_TIMES,
  STRENGTHS,
  STYLES,
  mealStartTimes,
  type NamedRestaurant,
  type DietaryNeed,
  type PersonPreferences,
  type StartTime,
  type Strength,
  type Style,
  FEATURES,
  type Feature,
} from "./optimizer-input";
import { recalled } from "./recall";
import type { Restaurant } from "./restaurants";
import { MAX_SEATS } from "./rides";
import { cleanPlaceName } from "./places";
import { centroid, TRAVEL_MODES, travelMinutes } from "./geo";
import { canLocate, resolveStart, startNotFound, startNotFoundKeeping } from "./start-point";
import { recordUsage, type Usage } from "./spend-context";

/**
 * One turn of the private chat (#83).
 *
 * With a key and budget for it, Claude reads the message and returns a tool call
 * (assistant-prompt.ts). Everything it returns is checked and expanded here before anything
 * is stored: meal words become start times, restaurant names are matched against this plan's
 * candidates, each block is validated on its own, and the conversation's bookkeeping (what
 * may be asked, how many replies are left) is updated by code.
 *
 * Without a key, when the call fails, or when the plan's daily model budget is spent, the
 * rule-based reader (extract-rules.ts) takes the turn. It is a safety net, not a second
 * assistant: it understands times, budgets, distances and a few diets, and none of the newer
 * things (strength, notes, named places). Its output goes through legacy-adapter.ts.
 */

export type AssistantTurn = {
  reply: string;
  state: MemberState;
  /** Whether what the person wants changed, as opposed to only the chat's bookkeeping. */
  changed: boolean;
  source: "llm" | "rules";
  /** The message was not about this plan: nothing was recorded and the reply is the fixed redirect. */
  offTopic?: true;
};

// ---------------------------------------------------------------------------------------
// What the model may send. Each block is parsed on its own, so one bad block never costs
// the person the rest of what they said.
// ---------------------------------------------------------------------------------------

const Clock = z.string().regex(/^\d{1,2}:\d{2}$/);
const TimeSpec = z
  .object({ meal: z.enum(MEALS).optional(), from: Clock.optional(), to: Clock.optional() })
  .refine((s) => s.meal !== undefined || s.from !== undefined || s.to !== undefined);
type TimeSpec = z.infer<typeof TimeSpec>;
const StrengthIn = z.enum(STRENGTHS).optional();
const Names = z.array(z.string().trim().min(1).max(LIMITS.nameChars));

const BLOCKS = {
  time: z.object({
    only: z.array(TimeSpec).optional(),
    unavailable: z.array(TimeSpec).optional(),
    preferred: z.array(TimeSpec).optional(),
    strength: StrengthIn,
  }),
  budget: z.object({ ideal: z.number().optional(), max: z.number().optional(), strength: StrengthIn }),
  travel: z.object({
    idealMin: z.number().optional(),
    maxMin: z.number().optional(),
    // How they get there. An unknown word is dropped rather than failing the whole block.
    mode: z.enum(TRAVEL_MODES).optional().catch(undefined),
    // The model often files the start under travel, where it belongs in its head. Taken from
    // either place: dropped here, the reply would say "measuring from the Quad" and nothing would be.
    startText: z.string().trim().min(2).max(120).optional().catch(undefined),
    strength: StrengthIn,
  }),
  startText: z.string().trim().min(2).max(120),
  dietary: z.array(z.enum(DIETARY_NEEDS)),
  nothingTheyCannotEat: z.boolean(),
  saidWhatTheyCannotEat: z.boolean(),
  cuisine: z.object({
    liked: z.array(z.string()).optional(),
    excluded: z.array(z.string()).optional(),
    // Food they would rather not have but would go along with: a wish, not a rule.
    avoided: z.array(z.string()).optional(),
    // For a wish about what the food is like ("comfort food"): the ordinary kinds of food the
    // model thinks come closest. Code keeps only the ones the table knows (see `suggested`).
    closest: z
      .array(z.object({ wish: z.string(), like: z.array(z.string()).max(6) }))
      .max(4)
      .optional(),
    strength: StrengthIn,
  }),
  // Words, like cuisine: code looks them up (cuisine-table.ts), the model does not classify them.
  style: z.object({
    wanted: z.array(z.string()).optional(),
    excluded: z.array(z.string()).optional(),
    strength: StrengthIn,
  }),
  // A closed list, so the model sorts what was said into it directly; anything else fails the
  // check and is dropped like any other bad block.
  features: z.object({
    needed: z.array(z.enum(FEATURES)).optional(),
    wanted: z.array(z.enum(FEATURES)).optional(),
    strength: StrengthIn,
  }),
  priority: z.array(z.enum(PRIORITY_DIMS)),
  quickPlaces: z.enum(QUICK_PLACES),
  // Carpooling (rides.ts). A number of seats out of range is dropped with the block, like any bad block.
  ride: z.object({ seats: z.number().int().min(0).max(MAX_SEATS).optional(), accepts: z.boolean().optional() }),
  wantedRestaurants: Names,
  excludedRestaurants: Names,
  notes: z.array(
    z.object({ type: z.enum(["allergy", "other"]), text: z.string().trim().min(1).max(LIMITS.noteChars) }),
  ),
} as const;
type BlockName = keyof typeof BLOCKS;
type Blocks = { [K in BlockName]?: z.infer<(typeof BLOCKS)[K]> };

function unwrapJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const ToolOutput = z.object({
  reply: z.string().trim().min(1),
  // Required: an answer that does not say whether the message was about the plan is not used
  // at all, and the rule-based reader, which cannot run tasks, takes the turn.
  onTopic: z.boolean(),
  asks: z.string().optional(),
  // Their answer to "is what I remember still right?" (recall.ts). Any other word is dropped.
  recall: z.string().optional().catch(undefined),
  // What of it no longer holds, in their words ("fish", "vegetarian", "car").
  recallExcept: z.array(z.string().max(60)).max(8).optional().catch(undefined),
  // The same slip as `update` below: a list sent as a string, or one name sent bare.
  // What they took back altogether ("I'm not vegetarian after all", "forget where I'm coming
  // from"). Words outside the list are dropped, not failed on.
  forget: z.array(z.string()).optional().catch(undefined),
  dontMind: z
    .preprocess((v) => {
      const x = unwrapJson(v);
      return typeof x === "string" ? [x] : x;
    }, z.array(z.string()))
    .optional(),
  // Now and then the model sends the whole update as a JSON string instead of an object.
  // That is the same answer in a different wrapper, so it is unwrapped, not thrown away.
  // An empty string (or "none") is the model saying there is nothing to record, which happens
  // on a question or an off-topic message: that is an empty update. Any other text still fails.
  update: z
    .preprocess(
      (raw) => {
        const value = unwrapJson(raw);
        return typeof value === "string" && /^\s*(?:none|null|nothing)?\s*$/i.test(value) ? {} : value;
      },
      z.record(z.string(), z.unknown()),
    )
    .optional(),
});
export type AssistantOutput = z.infer<typeof ToolOutput>;

/**
 * What the model recorded but put beside `update` instead of inside it ({reply, budget: …}).
 * Without this the turn would look fine and save nothing: the reply says "got it" and the
 * record stays empty. A block inside `update` wins over the same block outside it.
 */
export function liftMisplaced(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const stray = Object.keys(BLOCKS).filter((name) => name in raw);
  if (stray.length === 0) return input;
  const inside = unwrapJson(raw.update);
  const update =
    inside && typeof inside === "object" && !Array.isArray(inside) ? (inside as Record<string, unknown>) : {};
  return { ...raw, update: { ...Object.fromEntries(stray.map((name) => [name, raw[name]])), ...update } };
}

const uniq = <T>(xs: readonly T[]) => Array.from(new Set(xs));
const isVariable = (x: unknown): x is Variable => (VARIABLES as readonly unknown[]).includes(x);

// ---------------------------------------------------------------------------------------
// Expanding what the model sent
// ---------------------------------------------------------------------------------------

const padClock = (t: string) => t.padStart(5, "0");

/** The start times a meal word or clock range covers. Meal hours come from the table in code. */
export function expandTimes(specs: readonly TimeSpec[]): StartTime[] {
  const covered = new Set<StartTime>();
  for (const spec of specs) {
    const base: readonly StartTime[] = spec.meal ? mealStartTimes(spec.meal) : START_TIMES;
    for (const t of base)
      if ((!spec.from || t >= padClock(spec.from)) && (!spec.to || t <= padClock(spec.to))) covered.add(t);
  }
  return START_TIMES.filter((t) => covered.has(t));
}

/** The stored time block after a time update, null for "any time", or "invalid" if no time would be left. */
function timeBlock(
  existing: PersonPreferences["time"],
  given: NonNullable<Blocks["time"]>,
): PersonPreferences["time"] | null | "invalid" {
  let { only, preferred } = given;
  let strength: Strength = given.strength ?? existing?.strength ?? "mild";
  // "It has to be dinner" sent as a preference with strength must is a limit: treat it as one.
  if (strength === "must") {
    if (preferred && !only) [only, preferred] = [preferred, undefined];
    strength = "mild";
  }
  // "Only dinner" replaces what was there. Otherwise times they cannot make add up over the
  // conversation ("not lunch", then "not brunch" either), and a time they now say they would
  // like is taken back off the list ("actually lunch works").
  const blocked = new Set<StartTime>(only ? [] : timesIn(existing?.unavailable));
  if (!only && preferred) for (const t of expandTimes(preferred)) blocked.delete(t);
  // What this same message rules out wins over what it would like.
  for (const t of expandTimes(given.unavailable ?? [])) blocked.add(t);
  if (only) {
    const possible = expandTimes(only);
    for (const t of START_TIMES) if (!possible.includes(t)) blocked.add(t);
  }
  if (blocked.size === START_TIMES.length) return "invalid";
  const wanted = (preferred ? expandTimes(preferred) : timesIn(existing?.preferred)).filter((t) => !blocked.has(t));
  if (blocked.size === 0 && wanted.length === 0) return null;
  return {
    ...(blocked.size ? { unavailable: toRanges([...blocked]) } : {}),
    ...(wanted.length ? { preferred: toRanges(wanted) } : {}),
    strength,
  };
}

const DIET_WORDS: Record<string, DietaryNeed> = {
  vegetarian: "vegetarian",
  veggie: "vegetarian",
  素食: "vegetarian",
  吃素: "vegetarian",
  vegan: "vegan",
  纯素: "vegan",
  halal: "halal",
  清真: "halal",
};
/** A diet said as if it were a cuisine ("vegetarian food"): it belongs in `dietary`, where it filters. */
function dietWord(word: string): DietaryNeed | null {
  const w = word
    .trim()
    .toLowerCase()
    .replace(/\s*(food|cuisine|restaurants?|places?|菜|餐)$/, "");
  return DIET_WORDS[w] ?? null;
}

/** The words the model passed on for food and kind of place, as code understands them. */
type FoodWords = {
  liked: CuisineMatch[];
  excluded: CuisineMatch[];
  /** Food they would rather not have: lowers a place's score, never rules it out. */
  avoided: CuisineMatch[];
  styleWanted: Style[];
  styleExcluded: Style[];
  dietary: DietaryNeed[];
  /** Words the table does not have, with whether they were wanted. Kept as notes, never as scores. */
  unknown: { word: string; wanted: boolean }[];
  /**
   * A wish the table does not have, with the kinds of food the model said come closest, as far
   * as the table knows them. They count for less than food the person named (NEAR_SCORE).
   */
  suggested: { word: string; like: CuisineMatch[] }[];
};

/**
 * Look up every food and kind-of-place word in the table (cuisine-table.ts). The model only
 * passes on what the person said; what "Asian" covers, and whether "fast food" is a cuisine or
 * a kind of place, is decided here. A word filed under the wrong heading still lands in the
 * right one.
 */
function readFoodWords(cuisine: Blocks["cuisine"], style: Blocks["style"]): FoodWords {
  const out: FoodWords = {
    liked: [],
    excluded: [],
    avoided: [],
    styleWanted: [],
    styleExcluded: [],
    dietary: [],
    unknown: [],
    suggested: [],
  };
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  // What the model offers as closest to a wish is only ever looked up: a name the table does not
  // have is dropped, so the model cannot add a kind of food of its own. Only plain cuisines and
  // dishes count; another broad word or leaning would say nothing.
  const closestTo = (word: string): CuisineMatch[] => {
    const entry = (cuisine?.closest ?? []).find((c) => same(c.wish, word));
    const found = (entry?.like ?? []).flatMap((name) => {
      const m = findCuisine(name);
      return m && (m.level === "cuisine" || m.level === "dish") ? [m] : [];
    });
    return found.filter((m, i) => found.findIndex((x) => x.id === m.id) === i).slice(0, MAX_SUGGESTED);
  };
  // "Somewhere fancy", "a café": the word that matters is the last part.
  const bare = (w: string) => w.replace(/^(?:somewhere|some ?place|a place that is|an?|the|any)\s+/i, "");
  const asStyle = (w: string): Style | null =>
    (STYLES as readonly string[]).includes(w.toLowerCase())
      ? (w.toLowerCase() as Style)
      : (findStyle(w) ?? findStyle(bare(w)));
  const read = (words: readonly string[] | undefined, wanted: boolean, styleFirst: boolean) => {
    for (const raw of words ?? []) {
      const word = raw.trim();
      if (!word) continue;
      const food = findCuisine(word) ?? findCuisine(bare(word));
      const kind = asStyle(word);
      if (kind && (styleFirst || !food)) (wanted ? out.styleWanted : out.styleExcluded).push(kind);
      // "No spicy food" must not rule out every Thai, Indian, Korean and Mexican place: ruling
      // out is a hard rule, and a leaning is only a guess at where such food is found. It is
      // avoided instead, which costs those places points and keeps the person in.
      else if (food && !wanted && leaningOf(food)) out.avoided.push(food);
      else if (food) (wanted ? out.liked : out.excluded).push(food);
      else if (wanted && dietWord(word)) out.dietary.push(dietWord(word)!);
      else if (wanted && closestTo(word).length) out.suggested.push({ word, like: closestTo(word) });
      else out.unknown.push({ word, wanted });
    }
  };
  // A wish given only under `closest` is still a wish.
  const extra = (cuisine?.closest ?? [])
    .map((c) => c.wish)
    .filter((w) => !(cuisine?.liked ?? []).some((l) => same(l, w)));
  read([...(cuisine?.liked ?? []), ...extra], true, false);
  read(cuisine?.excluded, false, false);
  for (const raw of cuisine?.avoided ?? []) {
    const word = raw.trim();
    if (!word) continue;
    const food = findCuisine(word) ?? findCuisine(bare(word));
    if (food) out.avoided.push(food);
    else out.unknown.push({ word, wanted: false });
  }
  read(style?.wanted, true, true);
  read(style?.excluded, false, true);
  return out;
}

const isBroad = (m: CuisineMatch) => m.level === "group" || m.level === "region" || m.level === "leaning";

/** The most kinds of food kept for one wish the table does not have. */
const MAX_SUGGESTED = 5;

const plain = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * The candidate a typed restaurant name refers to: the same name, or failing that the one
 * candidate whose name contains it (or is contained in it). Ambiguous or unknown is null.
 * The model never supplies an id.
 */
export function matchRestaurant(name: string, pool: readonly Pick<Restaurant, "id" | "name">[]): string | null {
  const q = plain(name);
  if (!q) return null;
  const exact = pool.find((r) => plain(r.name) === q);
  if (exact) return exact.id;
  if (q.length < 3) return null;
  const partial = pool.filter((r) => {
    const n = plain(r.name);
    return n.length >= 3 && (n.includes(q) || q.includes(n));
  });
  return partial.length === 1 ? partial[0].id : null;
}

const keyOf = (r: NamedRestaurant) => r.id ?? `name:${r.name.toLowerCase()}`;
const without = (list: readonly NamedRestaurant[] | undefined, keys: Set<string>) =>
  (list ?? []).filter((r) => !keys.has(keyOf(r)));

/** How many letters to add, drop or change to turn one text into the other, counted up to `max` + 1. */
function typos(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/**
 * Whether a newly typed name is an earlier one typed again, correctly: "chef zhao kitch", then
 * "chef zhao kitchen" (#262). Kept tight, because two real places often differ by a word: the
 * names must have the same number of words, and either one finishes a word the other cut short
 * or, in a name of some length, they differ by a letter (two in a long one). "Thai Basil" and
 * "Thai Basil Kitchen" stay two.
 */
export function sameNameRetyped(a: string, b: string): boolean {
  const [x, y] = [plain(a), plain(b)];
  // "Zareens" and "Zareen's": the same letters, with or without the apostrophe.
  if (x === y || x.replace(/ /g, "") === y.replace(/ /g, "")) return true;
  if (Math.min(x.length, y.length) < 5 || x.split(" ").length !== y.split(" ").length) return false;
  // A number is never a slip of the hand: "Sushi 1" and "Sushi 2" are two places.
  const digits = (t: string) => t.replace(/\D+/g, " ").trim();
  if (digits(x) !== digits(y)) return false;
  if (x.startsWith(y) || y.startsWith(x)) return true;
  // Short names are too close to each other for this ("Pho Ha", "Pho Hoa").
  if (Math.min(x.length, y.length) < 8) return false;
  const allowed = Math.min(x.length, y.length) >= 12 ? 2 : 1;
  return typos(x, y, allowed) <= allowed;
}

const BARE_NUMBER = /^\W*\$?\s*(\d{1,4})\s*(dollars?|bucks|usd|min|mins|minutes?|m)?\W*$/i;

/**
 * A bare number can only answer the numeric question that was asked. If the model filed "20"
 * under the budget after the travel question (it has), put it where it belongs.
 */
function fileBareNumber(latest: string, lastAsked: Variable | null, blocks: Blocks): Blocks {
  const m = latest.match(BARE_NUMBER);
  if (!m || (lastAsked !== "budget" && lastAsked !== "travel")) return blocks;
  const n = Number(m[1]);
  const { budget, travel, ...rest } = blocks;
  if (lastAsked === "travel") return travel && !budget ? blocks : { ...rest, travel: { maxMin: n } };
  return budget && !travel ? blocks : { ...rest, budget: { max: n } };
}

/** The number in a message that is nothing but a number with no unit, unless a question about one was asked. */
function unclearNumber(latest: string, lastAsked: Variable | null): number | null {
  const m = latest.match(BARE_NUMBER);
  if (!m || m[2] || latest.includes("$")) return null;
  if (lastAsked === "budget" || lastAsked === "travel") return null;
  return Number(m[1]);
}

/** What the person is asked when their number could be either. */
export const whichNumber = (n: number) => `Is that ${n} minutes of travel, or $${n} a person?`;

// ---------------------------------------------------------------------------------------
// Applying a model turn
// ---------------------------------------------------------------------------------------

const QUESTION_END = /[?？]\s*["')\]]*$/;
// Chinese and Japanese sentences are not separated by spaces.
const SENTENCE_BREAK = /(?<=[.!?])\s+|(?<=[。！？])\s*/;

/** A reply with its questions taken out, for when the assistant has none left to ask. */
export function withoutQuestions(reply: string): string {
  const kept = reply.split(SENTENCE_BREAK).filter((sentence) => sentence.trim() && !QUESTION_END.test(sentence.trim()));
  return kept.join(" ").trim() || "Got it.";
}

const REQUIRED_WORDS: Record<MissingField, string> = {
  time: "what time works for you",
  diet: "whether there is anything you can't eat",
  budget: "your budget",
  distance: "how far you'd travel",
};

function closingLine(state: MemberState): string {
  const missing = missingRequired(state);
  return missing.length
    ? `Before you can finish I still need to know ${missing.map((m) => REQUIRED_WORDS[m]).join(" and ")}: just tell me.`
    : "You can add anything else, or press \"I'm done\" when you're finished.";
}

/** Words that show a question is about a variable, in the two languages the code can tell apart. */
const TOPIC_WORDS: Record<Variable, RegExp> = {
  time: /\b(what time|when|which day|lunch or dinner|available)\b|几点|什么时候|时间/i,
  budget: /\b(budget|spend|price|per person)\b|预算|人均|价位/i,
  travel: /\b(travel|far|distance|drive|walk|minutes away|commute)\b|多远|路程|距离|车程/i,
  diet: /\b(can(?:'|’)?t eat|cannot eat|allerg\w*|dietary|diet|avoid)\b|忌口|过敏|不能吃/i,
  cuisine: /\b(cuisine|kind of food|type of food|craving|in the mood for)\b|菜系|想吃什么|口味/i,
};

/** The variables a reply's questions mention besides the one it declared, among those it may ask. */
export function alsoAskedIn(reply: string, asked: Variable | null, allowed: Variable[]): Variable[] {
  if (!asked) return [];
  const questions = reply
    .split(SENTENCE_BREAK)
    .filter((sentence) => QUESTION_END.test(sentence.trim()))
    .join(" ");
  return allowed.filter((v) => v !== asked && TOPIC_WORDS[v].test(questions));
}

const OPEN_WORDS: Record<Variable, string> = {
  time: "what time works for you",
  diet: "anything you can't eat",
  budget: "a budget",
  travel: "how far you'd travel",
  cuisine: "food you're in the mood for",
};

/** One question about everything still open: "What about how far you'd travel, or food you're in the mood for?" */
function followUp(open: readonly Variable[]): string {
  if (open.length === 1) return open[0] === "budget" ? "Is there a budget you'd like to keep to?" : QUESTION[open[0]];
  const words = open.map((v) => OPEN_WORDS[v]);
  return `What about ${words.slice(0, -1).join(", ")} or ${words.at(-1)}?`;
}

/** A question about what the person cannot eat. Narrower than TOPIC_WORDS.diet: "anything you'd rather avoid?" can be about food. */
const ASKS_DIET = /\b(can(?:'|’)?t eat|cannot eat|allerg\w*|dietary|food restrictions?)\b|忌口|过敏|不能吃/i;

/**
 * The reply without a question about diet, once diet is answered. The model writes its reply
 * from the record as it was before this message, which still said diet was needed, so
 * "dinner after 7, vegetarian" could be met with "Got it. Is there anything you can't eat?"
 * while the page ticked diet off. A question that also asks about something still open is kept.
 */
export function withoutAnsweredDiet(reply: string, answered: readonly Variable[]): string {
  if (!answered.includes("diet")) return reply;
  const open = VARIABLES.filter((v) => v !== "diet" && !answered.includes(v));
  const sentences = reply.split(SENTENCE_BREAK).filter((sentence) => sentence.trim());
  const kept = sentences.filter((sentence) => {
    const text = sentence.trim();
    return !(QUESTION_END.test(text) && ASKS_DIET.test(text) && !open.some((v) => TOPIC_WORDS[v].test(text)));
  });
  return kept.length === sentences.length ? reply : kept.join(" ").trim() || "Got it.";
}

/** Count the reply, remember what it asked, and stop the questions once the cap is reached. */
function finishTurn(
  before: MemberState,
  after: MemberState,
  written: string,
  asks: Variable | null,
): { state: MemberState; reply: string } {
  // What is answered is not asked again; with no question left, the next open one is asked below.
  const reply = withoutAnsweredDiet(written, after.chat.answered);
  const capped = before.chat.turns >= MAX_ASSISTANT_TURNS;
  const allowed = allowedToAsk(before).filter((v) => !after.chat.answered.includes(v));
  // A question about something not on the list was not sanctioned: it is not recorded as asked.
  const asked = !capped && asks && allowed.includes(asks) ? asks : null;
  const state: MemberState = {
    ...after,
    chat: {
      ...after.chat,
      asked: asked ? uniq([...after.chat.asked, asked]) : after.chat.asked,
      // A follow-up about where they start or how they travel is not one of the listed topics,
      // but a short answer to it ("walking", "20") still has to be read as about travel.
      lastAsked: asked ?? (!capped && asks === "travel" && after.prefs.travel ? "travel" : null),
      alsoAsked: alsoAskedIn(reply, asked, allowed),
      turns: before.chat.turns + 1,
    },
  };
  if (capped) return { state, reply: `${withoutQuestions(reply)} ${closingLine(state)}` };
  // A reply that asks nothing left the person with no idea what to do next: "Got it, up to $50.
  // I'll do my best to keep to that." and then silence, with two of five still open. So when the
  // model asks nothing, code asks about what is still open, or says how to finish.
  // Not when it already says how to finish (the off-topic reply does), and never past the cap on
  // a reply's length.
  if (!/[?？]/.test(reply) && !/I(?:'|’)m done/i.test(reply)) {
    // One thing at a time: a required question that is still open comes first, by itself. Then
    // the optional ones together, once (#156): what was already asked and left unanswered is not
    // asked again, and the person is told how to finish instead.
    const steps = answerProgress(state).filter((step) => !step.done);
    const needed = steps.filter((step) => step.required).map((step) => step.topic);
    const open = needed.length
      ? needed.slice(0, 1)
      : steps.filter((step) => !state.chat.asked.includes(step.topic)).map((step) => step.topic);
    const next = open.length ? followUp(open) : closingLine(state);
    if (reply.length + 1 + next.length <= MAX_REPLY_CHARS) {
      const [first, ...rest] = open;
      return {
        state: open.length
          ? {
              ...state,
              chat: { ...state.chat, asked: uniq([...state.chat.asked, ...open]), lastAsked: first, alsoAsked: rest },
            }
          : state,
        reply: `${reply} ${next}`,
      };
    }
  }
  // Said by code, and only with a question about money: a model left to say it says it everywhere.
  const privately =
    asked === "budget" && !PRIVATE_ALREADY.test(reply)
      ? /[\u3400-\u9fff]/.test(reply)
        ? PRIVATE_NUMBER_ZH
        : PRIVATE_NUMBER
      : "";
  return { state, reply: reply + privately };
}

// ---------------------------------------------------------------------------------------
// Keeping the assistant to its one job (#84). These are enforced here, not asked of the model:
// the prompt says the same things, but a prompt is not a safeguard.
// ---------------------------------------------------------------------------------------

/** Shown in place of the model's text when a reply is too long and has no sentence to cut at. */
export const REPLY_TOO_LONG = "Got it.";

/**
 * The model's text, cut to MAX_REPLY_CHARS at a sentence boundary. An assistant that can say at
 * most a few sentences cannot be used to write an essay, whatever it was talked into.
 */
export function capReply(text: string): string {
  const reply = text.trim();
  if (reply.length <= MAX_REPLY_CHARS) return reply;
  let kept = "";
  for (const sentence of reply.split(SENTENCE_BREAK)) {
    const next = kept ? `${kept} ${sentence.trim()}` : sentence.trim();
    if (next.length > MAX_REPLY_CHARS) break;
    kept = next;
  }
  return kept || REPLY_TOO_LONG;
}

/** What the person sees instead of the model's text when their message was not about the plan. */
export const REDIRECT = "I can only help with this plan.";

/** The assistant's questions as written by code, for when the model's own words are not used. */
const QUESTION: Record<Variable, string> = {
  time: "What time on the day works for you?",
  budget: "What would you like to spend per person, and what is the most you'd go to? The number stays private.",
  travel: "How long a trip, one way, would you make?",
  diet: "Is there anything you can't eat?",
  cuisine: "What kind of food would you like?",
};

/**
 * An off-topic turn. Nothing the model returned is used: not its text, not anything it
 * recorded. The person gets the fixed redirect and the next question code allows, the reply
 * counts towards the cap like any other, and what they want is unchanged.
 */
function offTopicTurn(state: MemberState): AssistantTurn {
  const capped = state.chat.turns >= MAX_ASSISTANT_TURNS;
  const next = capped ? undefined : allowedToAsk(state)[0];
  // At the cap finishTurn adds the closing line itself.
  const reply = capped ? REDIRECT : `${REDIRECT} ${next ? QUESTION[next] : closingLine(state)}`;
  const done = finishTurn(state, state, reply, next ?? null);
  return { ...done, changed: false, source: "llm", offTopic: true };
}

/** Added to a reply that asks about budget, in the one other language the code can tell apart. */
export const PRIVATE_NUMBER = " (Your number stays private.)";
export const PRIVATE_NUMBER_ZH = "（这个数字只有你自己能看到。）";
const PRIVATE_ALREADY = /stays? private|is private|nobody else will see|只有你|保密/i;
const CANNOT_CHECK =
  /can(?:no|')t (?:be )?check|cannot (?:be )?check|not (?:be )?checked|unable to check|check with the (?:place|restaurant)|don'?t list allergens/i;

/**
 * How "there is nothing I can't eat" is confirmed (#157). Written by code: in a user test the
 * model answered a bare "No" with "You can't eat anything restricted", which reads as the opposite.
 */
export const NOTHING_OFF_LIMITS = "Got it: there's nothing you can't eat.";
/** A sentence that says, or can be read as saying, that the person cannot eat anything. */
const READS_AS_CANNOT_EAT =
  /\b(?:can(?:['’]|no)?t|can not)\s+eat\s+(?:any|every)thing\b|\b(?:any|every)thing\s+restricted\b|\bno(?:thing| food)s?\s+you\s+can\s+eat\b/i;
const CJK = /[\u3400-\u9fff]/;

/**
 * The reply for a message that said there is nothing they cannot eat. When that is all the
 * message said, the confirmation is code's sentence and only the model's question is kept.
 * Otherwise only a sentence that could be read the wrong way round is replaced.
 */
/**
 * "Tasty" and "nice ambience" are not kinds of food. A model that files them under cuisine used
 * to get them back as words the table does not know, and the person was told they could not be
 * looked for, one message after being told they would be. They are read as what they are.
 */
const QUALITY_WORDS: readonly [RegExp, Feature][] = [
  [
    /^(?:(?:something|somewhere|some ?place|food that(?: is|'s)|a place that(?: is|'s))\s+)?(?:really |very )?(?:good|great|nice|tasty|delicious|yummy|well[- ]?(?:rated|reviewed)|high(?:ly)?[- ]rated|popular)(?:\s+(?:food|place|places|restaurant|stuff|meal))?$|\b(?:tast(?:y|es? good)|delicious|yummy|good food|great food)\b|好吃|美味/i,
    "well_rated",
  ],
  [
    /\b(?:ambian\w*|ambien\w*|atmospher\w*|vibes?|cozy|cosy|aesthetic|pretty|beautiful|romantic|decor|interior|nice (?:place|setting|environment)|good environment)\b|环境|氛围/i,
    "atmosphere",
  ],
];
const qualityOf = (word: string): Feature | null => QUALITY_WORDS.find(([re]) => re.test(word.trim()))?.[1] ?? null;
/** Whether a note says nothing beyond such a wish ("Wants a place with good ambiance"), so the wish alone is kept. */
const FILLER =
  /\b(?:wants?|would like|likes?|prefers?|looking for|somewhere|some ?place|places?|restaurants?|food|with|that|is|has|have|an?|the|and|really|very|good|nice|great)\b/gi;
const onlyQuality = (text: string): boolean =>
  !/[a-z\u4e00-\u9fff]/i.test(
    QUALITY_WORDS.reduce((t, [re]) => t.replace(new RegExp(re.source, "gi"), " "), text).replace(FILLER, " "),
  );

/** "No allergies", written by the model as an allergy note. It is the answer "nothing", not a note. */
const NO_ALLERGY =
  /^(?:(?:no|none|not any|without(?: any)?|(?:i )?(?:do not|don'?t) have(?: any)?)\s*(?:known\s+)?(?:food\s+)?(?:allerg\w*|restrictions?|intolerances?)?|nothing|n\/a)[.!]?$/i;

function confirmNothingOffLimits(reply: string, onlyThat: boolean): string {
  if (CJK.test(reply)) return reply;
  const sentences = reply.split(SENTENCE_BREAK).filter((x) => x.trim());
  if (onlyThat) {
    const questions = sentences.filter((x) => QUESTION_END.test(x.trim()));
    return [NOTHING_OFF_LIMITS, ...questions].join(" ");
  }
  if (!READS_AS_CANNOT_EAT.test(reply)) return reply;
  let said = false;
  const kept = sentences.flatMap((x) => {
    if (!READS_AS_CANNOT_EAT.test(x)) return [x];
    if (said) return [];
    said = true;
    return [NOTHING_OFF_LIMITS];
  });
  return kept.join(" ");
}

/**
 * Apply what the model returned to the stored state. Pure: no network, no clock. Returns the
 * new state and the reply with any sentences code had to add (a block that could not be
 * recorded, a restaurant that is not a candidate, a note that cannot be checked).
 */
/**
 * A whole message that says "no preference": "I don't care", "dont really mind", "whatever",
 * "anything is fine", "doesn't matter", "up to you", "no preference". A longer message that
 * happens to contain the words ("I don't care about price, but no seafood") is not one.
 */
const SHRUG =
  /^\W*(?:(?:honestly|really|eh|meh|nah|no|idk)\W+)*(?:i\s+)?(?:(?:really\s+)?(?:do\s?n.?t|don|dont)\s+(?:really\s+)?(?:care|mind)|whatever(?:\s+works)?|any(?:thing)?(?:\s+(?:is\s+fine|works|goes))?|(?:it\s+)?does\s?n.?t\s+matter|up\s+to\s+you|no\s+preference|not\s+picky|either(?:\s+is\s+fine)?)\W*$/i;
export const isShrug = (message: string) => SHRUG.test(message.trim());

/** "No limit", said of whatever was just asked: "any", "anywhere", "no limit", "unlimited". */
const NO_LIMIT = /^\W*(?:any|anywhere|no\s+(?:limit|max(?:imum)?|cap)|unlimited|none)\W*$/i;
/** The same, naming what it is about, so it does not matter which question the code thinks was asked. */
const NO_LIMIT_ON: Partial<Record<Variable, RegExp>> = {
  travel:
    /^\W*(?:any\s+distance|anywhere(?:\s+is\s+fine)?|(?:the\s+)?distance\s+(?:does\s?n.?t|is\s?n.?t)\s+(?:matter|an?\s+(?:issue|problem))|however\s+far|no\s+(?:distance\s+limit|limit\s+on\s+distance))\W*$/i,
  budget:
    /^\W*(?:any\s+(?:budget|price|amount)|no\s+budget|(?:the\s+)?(?:price|budget|money|cost)\s+(?:does\s?n.?t|is\s?n.?t)\s+(?:matter|an?\s+(?:issue|problem|object))|money\s+is\s+no\s+object)\W*$/i,
  cuisine: /^\W*(?:any\s+(?:food|cuisine|kind)(?:\s+is\s+fine)?|any\s+kind\s+of\s+food)\W*$/i,
};

/** A message that speaks of quick counter places, or of wanting a sit-down restaurant instead. */
const SPEAKS_OF_QUICK_PLACES =
  /\b(?:juice\w*|smoothies?|a[cç]a[ií]|salad|bowls?|counter|grab[- ]and[- ]go|take[- ]?(?:out|away)|sit[- ]?down|(?:proper|real|actual) (?:restaurant|meal|dinner|lunch))\b/i;

/** A message that speaks of driving people somewhere or of getting a ride. */
const SPEAKS_OF_RIDES =
  /\b(?:rides?|carpool\w*|seats?|driv\w+|drive|car|lift|pick(?:ing)? (?:\w+ )?up|room for|uber|lyft|taxi)\b/i;
/** "I can take 2", "room for three more": an offer of seats, read by code as well as by the model. Not "take 20 minutes". */
const OFFERS_SEATS =
  /\b(?:take|drive|fit|bring|room for|space for|seats? for|pick(?:ing)? up)\s+(?:up to\s+)?(\d|one|two|three|four|five|six|seven)\b(?!\s*(?:minutes?|mins?\b|hours?|dollars?|bucks|pm\b|am\b|:|\$))/i;
const SEAT_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };
/** Said in so many words that the car is full. */
const NO_ROOM =
  /\b(?:no (?:room|space|seats?)|can(?:'|’)?t (?:take|drive|fit|bring)|cannot (?:take|drive)|(?:car|it)(?:'|’)?s full|full car)\b/i;
/** Said once when someone offers or asks for a ride without having been asked: the question itself says it otherwise. */
export const RIDE_NAMED =
  " (The plan will show the group who is driving and who rides with whom, by name, and a driver sees where to pick their riders up.)";

/**
 * What the model's answer does to the person's record. When their opening message offered back
 * what was remembered from an earlier plan (recall.ts) and this message says it is still right,
 * that is recorded first, and whatever the message itself says is then applied on top of it: so
 * "yes, but I'm not vegetarian any more" keeps the rest and drops the diet.
 */
export function applyAssistantOutput(
  state: MemberState,
  output: AssistantOutput,
  pool: readonly Pick<Restaurant, "id" | "name">[],
  latestMessage = "",
): { state: MemberState; reply: string; asks: Variable | null; startText?: string; dropped: string[] } {
  let start = recalled(state, latestMessage, output.recall, output.recallExcept);
  // Confirmed in this very message, which also says they are not driving this time: the
  // remembered car does not come along, whatever the model listed as changed.
  const mode = (output.update?.travel as { mode?: unknown } | undefined)?.mode;
  if (start !== state && start.recall?.status === "confirmed" && typeof mode === "string" && mode !== "drive") {
    const prefs = { ...start.prefs };
    if (!state.prefs.ride) delete prefs.ride;
    start = { ...start, prefs, travelMode: state.travelMode };
  }
  return applyOutput(start, output, pool, latestMessage);
}

function applyOutput(
  state: MemberState,
  output: AssistantOutput,
  pool: readonly Pick<Restaurant, "id" | "name">[],
  latestMessage = "",
): { state: MemberState; reply: string; asks: Variable | null; startText?: string; dropped: string[] } {
  const dropped: string[] = [];
  let blocks: Blocks = {};
  for (const name of Object.keys(BLOCKS) as BlockName[]) {
    const raw = output.update?.[name];
    // An empty string is the model's way of leaving a field out, not something that failed to record.
    if (raw === undefined || raw === null || raw === "") continue;
    const parsed = BLOCKS[name].safeParse(raw);
    if (parsed.success) (blocks as Record<string, unknown>)[name] = parsed.data;
    else dropped.push(name);
  }
  blocks = fileBareNumber(latestMessage, state.chat.lastAsked, blocks);
  // A number with no unit and no numeric question behind it could be dollars or minutes. It
  // records neither, and never replaces a figure they already gave: the person is asked.
  let unclear = unclearNumber(latestMessage, state.chat.lastAsked);
  // After the question about rides a bare number is how many people they can take, whatever the
  // model made of it: not dollars, not minutes, and nothing to ask about.
  const seatsSaid = rideJustAsked(state) ? /^\W*(\d)\W*$/.exec(latestMessage.trim()) : null;
  if (seatsSaid && Number(seatsSaid[1]) <= MAX_SEATS) {
    unclear = null;
    blocks = { ...blocks, ride: { seats: Number(seatsSaid[1]) } };
    delete blocks.budget;
    delete blocks.travel;
  }
  // After a question about time the number may simply be the hour: if the model read a time
  // from it, that stands, and only a budget or distance made out of it is dropped.
  const readAsTime = state.chat.lastAsked === "time" && blocks.time !== undefined;
  if (unclear !== null) {
    blocks = { ...blocks };
    delete blocks.budget;
    delete blocks.travel;
    if (readAsTime) unclear = null;
  }

  let prefs: PersonPreferences = state.prefs;
  const answered = new Set<Variable>(state.chat.answered);
  /** Store the first candidate that keeps the whole record valid; otherwise leave it and say so. */
  let travelMode = state.travelMode;
  const put = (key: keyof PersonPreferences, ...candidates: unknown[]): boolean => {
    for (const value of candidates) {
      const next: Record<string, unknown> = { ...prefs };
      if (value === undefined) delete next[key];
      else next[key] = value;
      const checked = PersonPreferencesSchema.safeParse(next);
      if (checked.success) {
        prefs = checked.data;
        return true;
      }
    }
    dropped.push(key);
    return false;
  };

  if (blocks.time) {
    const block = timeBlock(prefs.time, blocks.time);
    if (block === "invalid") dropped.push("time");
    else if (put("time", block ?? undefined)) answered.add("time");
  }

  if (blocks.budget) {
    const given = {
      ...(blocks.budget.ideal !== undefined ? { ideal: Math.round(blocks.budget.ideal) } : {}),
      ...(blocks.budget.max !== undefined ? { max: Math.round(blocks.budget.max) } : {}),
    };
    const merged = { ...(prefs.budget ?? {}), ...given };
    // A limit needs a number to be a limit: without a max it is a strong wish.
    const strengthFor = (b: { max?: number }): Strength => {
      const s = blocks.budget!.strength ?? prefs.budget?.strength ?? "mild";
      return s === "must" && b.max === undefined ? "strong" : s;
    };
    // What they say now wins over what they said before: if the two cannot both hold, keep the new one.
    if (put("budget", { ...merged, strength: strengthFor(merged) }, { ...given, strength: strengthFor(given) }))
      answered.add("budget");
  }

  if (blocks.travel) {
    const given = {
      ...(blocks.travel.idealMin !== undefined ? { idealMin: Math.round(blocks.travel.idealMin) } : {}),
      ...(blocks.travel.maxMin !== undefined ? { maxMin: Math.round(blocks.travel.maxMin) } : {}),
    };
    // How they travel is remembered even before there is a limit to attach it to.
    travelMode = blocks.travel.mode ?? travelMode;
    const mode = travelMode ? { mode: travelMode } : {};
    const merged = { ...(prefs.travel ?? {}), ...given, ...mode };
    const strengthFor = (b: { maxMin?: number }): Strength => {
      const s = blocks.travel!.strength ?? prefs.travel?.strength ?? "mild";
      return s === "must" && b.maxMin === undefined ? "strong" : s;
    };
    // "I'll be walking" with no number yet is not a limit: only the mode is kept.
    if (merged.idealMin === undefined && merged.maxMin === undefined) {
      /* nothing to store yet */
    } else if (
      put("travel", { ...merged, strength: strengthFor(merged) }, { ...given, ...mode, strength: strengthFor(given) })
    )
      answered.add("travel");
  }

  // Food and kind-of-place words are looked up before diet, because a diet is sometimes said as
  // a cuisine ("vegetarian food") and then belongs with the diets.
  const words = readFoodWords(blocks.cuisine, blocks.style);
  const isQualityNote = (n: { type: string; text: string }) => n.type === "other" && qualityOf(n.text) !== null;
  const qualities = uniq([
    ...words.unknown.flatMap((u) => (u.wanted && qualityOf(u.word) ? [qualityOf(u.word)!] : [])),
    ...(blocks.notes ?? []).filter(isQualityNote).map((n) => qualityOf(n.text)!),
  ]);
  words.unknown = words.unknown.filter((u) => !(u.wanted && qualityOf(u.word)));
  const diets = uniq([...(blocks.dietary ?? []), ...words.dietary]);
  // Diets add up ("vegetarian", later "and halal"), unless this message takes the old ones back.
  const keptDiets = (output.forget ?? []).includes("dietary") ? [] : (prefs.dietary ?? []);
  if (diets.length && put("dietary", uniq([...keptDiets, ...diets]))) answered.add("diet");
  // "No pork", said in passing before the question was ever asked, still answers it.
  // Not when what they said could not be recorded: the reply asks them to say it another way,
  // and the question stays open until they have.
  if ((blocks.nothingTheyCannotEat || blocks.saidWhatTheyCannotEat) && !dropped.includes("dietary"))
    answered.add("diet");

  if (words.liked.length || words.excluded.length || words.suggested.length || words.avoided.length) {
    // Food the model suggested for a wish counts as a near match, never as what was asked for.
    const suggestedScores = Object.fromEntries(
      words.suggested.flatMap((s) => s.like.map((m) => [m.id, NEAR_SCORE] as const)),
    );
    const likedScores = mergeScores(...words.liked.map(scoresFor), suggestedScores);
    const top = Object.keys(likedScores).filter((t) => likedScores[t] === 1);
    // What they say they want now wins over what they ruled out before, and over a ban in the same message.
    const wantedNow = (t: string) => top.includes(t) || top.some((x) => parentCuisine(x) === t);
    const banned = compactExcluded([
      ...(prefs.cuisine?.excluded ?? []).filter((t) => !wantedNow(t)),
      ...words.excluded.flatMap(excludedFor).filter((t) => !wantedNow(t)),
    ]);
    // A favourite named after a broad wish ("Asian", then "Korean most of all") keeps the rest wanted, lower.
    const narrow = words.liked.filter((m) => !isBroad(m));
    const before =
      narrow.length && narrow.length === words.liked.length
        ? lowerBroadWish(prefs.cuisine?.scores ?? {}, narrow)
        : (prefs.cuisine?.scores ?? {});
    // Food they would rather not have. What they ask for now wins over it, a ban outranks it,
    // and it takes a kind of food off the wish list if it was only there as a near match.
    const avoided = compactExcluded([
      ...(prefs.cuisine?.avoided ?? []).filter((t) => !wantedNow(t)),
      ...words.avoided.flatMap(avoidedFor).filter((t) => !wantedNow(t)),
    ]).filter((t) => !matchCuisine([t], { excluded: banned }).excluded);
    const scores = compactScores(
      Object.fromEntries(
        Object.entries(mergeScores(before, likedScores)).filter(([type]) => {
          const m = matchCuisine([type], { excluded: banned, avoided });
          return !m.excluded && !m.avoided;
        }),
      ),
    );
    // A kind of food cannot be both: a parent they avoid with a child they asked for keeps the child.
    const avoidedKept = avoided.filter((t) => !(t in scores));
    const block = {
      ...(Object.keys(scores).length ? { scores } : {}),
      ...(banned.length ? { excluded: banned } : {}),
      ...(avoidedKept.length ? { avoided: avoidedKept } : {}),
      strength: blocks.cuisine?.strength ?? prefs.cuisine?.strength ?? "mild",
    };
    // Being told what someone will not eat does not say what they would like. And a broad wish
    // ("Asian") leaves room for one question about a favourite, if cuisine was never asked.
    const onlyBroad = words.liked.length > 0 && words.liked.every(isBroad);
    const settles =
      state.chat.lastAsked === "cuisine" ||
      words.suggested.length > 0 ||
      (words.liked.length > 0 && !(onlyBroad && !state.chat.asked.includes("cuisine")));
    if (put("cuisine", block) && settles) answered.add("cuisine");
  } else if (state.chat.lastAsked === "cuisine" && words.unknown.some((u) => u.wanted)) {
    // They answered the question, with something that cannot be looked for. It is not asked again.
    answered.add("cuisine");
  }

  if (words.styleWanted.length || words.styleExcluded.length) {
    const wanted = uniq([
      ...(prefs.style?.wanted ?? []).filter((x) => !words.styleExcluded.includes(x)),
      ...words.styleWanted,
    ]);
    const excluded = uniq([
      ...(prefs.style?.excluded ?? []).filter((x) => !words.styleWanted.includes(x)),
      ...words.styleExcluded.filter((x) => !words.styleWanted.includes(x)),
    ]);
    if (wanted.length || excluded.length)
      put("style", {
        ...(wanted.length ? { wanted } : {}),
        ...(excluded.length ? { excluded } : {}),
        strength: blocks.style?.strength ?? prefs.style?.strength ?? "mild",
      });
  }

  // What the place should offer. Needing something outranks wanting it; neither is ever taken
  // back by a later message that only adds to the list.
  let featuresAdded: Feature[] = [];
  if (blocks.features?.needed?.length || blocks.features?.wanted?.length || qualities.length) {
    const needed = uniq([...(prefs.features?.needed ?? []), ...(blocks.features?.needed ?? [])]);
    const wanted = uniq([...(prefs.features?.wanted ?? []), ...(blocks.features?.wanted ?? []), ...qualities]).filter(
      (f) => !needed.includes(f),
    );
    const had = new Set([...(prefs.features?.needed ?? []), ...(prefs.features?.wanted ?? [])]);
    const ok = put("features", {
      ...(needed.length ? { needed } : {}),
      ...(wanted.length ? { wanted } : {}),
      strength: blocks.features?.strength ?? prefs.features?.strength ?? "mild",
    });
    if (ok) featuresAdded = [...needed, ...wanted].filter((f) => !had.has(f));
  }

  if (blocks.priority?.length) put("priority", uniq(blocks.priority));

  // Whether a juice bar or a salad-bowl counter is a meal to them (#289). A new answer replaces
  // the old one. Asking for lighter food is what makes the question due (member-state.ts); a
  // vegetarian or vegan diet does too, and that is read from the record itself.
  // The model's word is taken only where the person can have meant it: in the message after the
  // question, or one that speaks of such a place. Left to itself it read "any food" as a yes,
  // and the question was then never asked.
  if (blocks.quickPlaces && (state.chat.quickPlaces === "asking" || SPEAKS_OF_QUICK_PLACES.test(latestMessage)))
    put("quickPlaces", blocks.quickPlaces);
  // Rides, with the same care: taken in the message after the question, or one that speaks of
  // driving people or getting a ride. A driver does not also need a seat.
  // "I can take two" is read here as well, because it decides who gets a seat: the model has
  // been seen to answer it and record nothing.
  const offered = OFFERS_SEATS.exec(latestMessage);
  if (offered) blocks = { ...blocks, ride: { seats: SEAT_WORDS[offered[1].toLowerCase()] ?? Number(offered[1]) } };
  // "No room" has to be said, or be the answer to the question. "I have a car" is not an answer
  // to it: the model made 0 seats of that, and the driver was then never asked.
  if (blocks.ride?.seats === 0 && !rideJustAsked(state) && !NO_ROOM.test(latestMessage)) {
    const { accepts } = blocks.ride;
    blocks = { ...blocks, ride: accepts === undefined ? {} : { accepts } };
  }
  let rideNoted = false;
  if (
    blocks.ride &&
    (blocks.ride.seats !== undefined || blocks.ride.accepts !== undefined) &&
    (rideJustAsked(state) || offered !== null || SPEAKS_OF_RIDES.test(latestMessage))
  ) {
    const merged = { ...(prefs.ride ?? {}), ...blocks.ride };
    const driver = (merged.seats ?? 0) > 0 || (blocks.ride.seats === 0 && blocks.ride.accepts === undefined);
    const next = driver ? { seats: merged.seats ?? 0 } : { accepts: merged.accepts ?? false };
    // Anyone who drives others is driving, whatever else was understood.
    if (driver && (next.seats ?? 0) > 0) travelMode = "drive";
    // Told once that the plan names them: the first time anything about rides is recorded unasked.
    rideNoted = put("ride", next) && !rideJustAsked(state) && state.prefs.ride === undefined;
    if (driver && prefs.travel && prefs.travel.mode !== travelMode && travelMode)
      put("travel", { ...prefs.travel, mode: travelMode });
  }
  // A message that did not answer moves the question on: to its reminder, then to rest.
  const ride = state.chat.ride === "asking" ? "asked" : state.chat.ride === "reminding" ? "done" : state.chat.ride;
  const quickPlaces =
    state.chat.quickPlaces === "asking"
      ? "asked"
      : (state.chat.quickPlaces ?? (words.liked.some((m) => m.level === "leaning" && m.id === "light") ? "due" : null));

  // A name with no match yet is kept as it is and matched again once the plan's pool is complete
  // (pool-refresh.ts). The chat does not say "not found": at this point the pool is not final.
  const named = (names: readonly string[]) => names.map((name) => ({ name, id: matchRestaurant(name, pool) }));
  // Said by code, so a person who names a place knows it was taken as a place (#158).
  const placeNotes: string[] = [];
  for (const r of named(blocks.wantedRestaurants ?? [])) {
    const found = r.id ? pool.find((p) => p.id === r.id)?.name : undefined;
    // The model often says the name back itself; then the person already knows it was heard.
    if (output.reply.toLowerCase().includes((found ?? r.name).toLowerCase())) continue;
    placeNotes.push(
      found
        ? `("${found}" is one of this plan's places; I've marked it as somewhere you'd like to go.)`
        : `(I've noted "${r.name}" as a restaurant you'd like, and will check for it once your group's places are in.)`,
    );
  }
  if (blocks.wantedRestaurants?.length || blocks.excludedRestaurants?.length) {
    const wantedNew = named(blocks.wantedRestaurants ?? []);
    const excludedNew = named(blocks.excludedRestaurants ?? []).filter(
      (r) => !wantedNew.some((w) => keyOf(w) === keyOf(r)),
    );
    const touched = new Set([...wantedNew, ...excludedNew].map(keyOf));
    // A name that found no place, typed again with a letter put right, is the same wish: the
    // earlier spelling goes, instead of staying beside its correction as a second place (#262).
    const retyped = (old: NamedRestaurant) =>
      old.id === null && [...wantedNew, ...excludedNew].some((r) => sameNameRetyped(old.name, r.name));
    const kept = (list: readonly NamedRestaurant[] | undefined) => without(list, touched).filter((r) => !retyped(r));
    const wanted = [...kept(prefs.wantedRestaurants), ...wantedNew].slice(-LIMITS.namedRestaurants);
    const excluded = [...kept(prefs.excludedRestaurants), ...excludedNew].slice(-LIMITS.namedRestaurants);
    const next = { ...prefs, wantedRestaurants: wanted, excludedRestaurants: excluded };
    const checked = PersonPreferencesSchema.safeParse(next);
    if (checked.success) prefs = checked.data;
    else dropped.push("restaurants");
  }

  let allergyNoted = false;
  let otherNoted = false;
  // A food or kind of place the table does not have is kept in the person's own words, as a note:
  // it cannot change which places are picked, and the reply says so, but it is not thrown away.
  const unknownNotes = uniq([
    ...words.unknown.map((u) => `${u.wanted ? "Would like" : "Would rather not have"}: ${u.word}`),
    // The person's own words for a wish that was turned into kinds of food, so they can see it was heard.
    ...words.suggested.map((s) => `Would like: ${s.word}`),
  ]).map((text) => ({ type: "other" as const, text: text.slice(0, LIMITS.noteChars) }));
  if (blocks.notes?.length || unknownNotes.length) {
    const notes = [...(prefs.notes ?? [])];
    for (const note of blocks.notes ?? []) {
      if (note.type === "allergy" && NO_ALLERGY.test(note.text.trim())) {
        answered.add("diet");
        continue;
      }
      // Recorded above as something to look for. Words that add to it ("quiet and romantic") stay as a note.
      if (isQualityNote(note) && onlyQuality(note.text)) continue;
      if (notes.some((n) => n.text.toLowerCase() === note.text.toLowerCase())) continue;
      notes.push(note);
      if (note.type === "allergy") allergyNoted = true;
      else if (!isQualityNote(note)) otherNoted = true;
    }
    // The model often writes its own note for the same wish ("Wants a place with good ambiance").
    // One note per wish: the code's "Would like: good ambiance" is added only when no note
    // already has those words.
    const worded = (text: string) => text.slice(text.indexOf(": ") + 2).toLowerCase();
    for (const note of unknownNotes)
      if (!notes.some((n) => n.text.toLowerCase().includes(worded(note.text)))) notes.push(note);
    if (notes.length || prefs.notes) put("notes", notes.slice(-LIMITS.notes));
  }
  // An allergy answers "anything you can't eat?". So does a note or an excluded food given in reply to it.
  const saidWhatTheyAvoid =
    otherNoted || words.excluded.length > 0 || words.avoided.length > 0 || words.unknown.some((u) => !u.wanted);
  if (allergyNoted || (state.chat.lastAsked === "diet" && saidWhatTheyAvoid)) answered.add("diet");

  // "I don't mind" settles a question and changes nothing that is already recorded: a model
  // that lists it too freely ("the rest is fine") must not be able to wipe a rule.
  for (const v of output.dontMind ?? []) if (isVariable(v)) answered.add(v);
  // The model does not always list it. Someone asked "any food you're in the mood for?" who says
  // "I don't care" got "you're all set" back, and the question stayed open for good: 4 of 5.
  // So a message that is nothing but "I don't care" settles every optional question still open.
  // It does not depend on which one the code thinks was asked: the model's "anything else, like
  // a cuisine?" is often not recorded as a question about food. Not while a required question is
  // the one on the table, though: "I don't care" about the time is not an answer to the rest.
  // "Any distance" to "how long a trip would you make?" is an answer: no limit. The model said
  // "got it, distance doesn't matter" and listed nothing, so travel stayed open and "15 minutes at
  // most" was still offered under the chat. A message that names the thing settles that thing; a
  // bare "any" or "I don't care" settles the optional question that was just asked.
  for (const v of VARIABLES) if (NO_LIMIT_ON[v]?.test(latestMessage.trim())) answered.add(v);
  const justAsked = state.chat.lastAsked;
  if (justAsked && !REQUIRED.includes(justAsked) && (isShrug(latestMessage) || NO_LIMIT.test(latestMessage.trim())))
    answered.add(justAsked);
  const requiredOpen = REQUIRED.some((v) => !state.chat.answered.includes(v) && !answered.has(v));
  if (isShrug(latestMessage) && !requiredOpen) for (const v of VARIABLES) if (!REQUIRED.includes(v)) answered.add(v);
  const DROPS: Partial<Record<Variable, keyof PersonPreferences>> = {
    time: "time",
    budget: "budget",
    travel: "travel",
    cuisine: "cuisine",
  };
  // Taken back in so many words. A hard rule recorded by mistake would otherwise stay for good:
  // diets only ever grew, and a start point could be replaced but never removed.
  let forgetStart = false;
  for (const what of uniq(output.forget ?? [])) {
    if (what === "start") forgetStart = true;
    else if (what === "dietary" && !diets.length) put("dietary", undefined);
    else if (what === "features" && !blocks.features) put("features", undefined);
    else if (what === "style" && !blocks.style) put("style", undefined);
    else if (what === "ride" && !blocks.ride) put("ride", undefined);
    else if (isVariable(what) && DROPS[what] && !(DROPS[what]! in blocks)) {
      put(DROPS[what]!, undefined);
      if (what === "travel") travelMode = null;
      answered.add(what); // they have said what they think about it: it is not asked again
    }
  }

  // The cap is on the model's own text. The sentences below are written by code and are short.
  let reply = unclear !== null ? whichNumber(unclear) : capReply(output.reply);
  if (blocks.nothingTheyCannotEat) {
    const said = Object.entries(blocks).filter(
      ([, v]) => v !== undefined && v !== false && !(Array.isArray(v) && !v.length),
    );
    reply = confirmNothingOffLimits(reply, said.length === 1);
  }
  // A broad word: say what it was taken to mean, unless the model already listed it.
  const saidBroad = new Set<string>();
  // Several wishes about what the food is like share one sentence, so the reply stays short.
  const leanings: { leaning: string; meant: string }[] = [];
  for (const match of words.liked.filter(isBroad)) {
    if (saidBroad.has(match.id)) continue;
    saidBroad.add(match.id);
    const meant = describeMatch(match);
    const named = meant.split(", ").filter((label) => reply.toLowerCase().includes(label.toLowerCase())).length;
    const leaning = leaningOf(match);
    if (leaning) leanings.push({ leaning, meant });
    else if (named < 3) reply += ` (By ${match.label} I mean: ${meant}.)`;
  }
  // Not a refusal: say what the wish was turned into, so the person can correct it.
  if (leanings.length)
    reply += ` (Going by ${leanings.map((l) => l.leaning).join(" and ")}, I'll lean toward ${leanings.map((l) => l.meant).join("; ")}.)`;
  // "Nothing too spicy": the same guess, the other way round, and said as plainly.
  const away = uniq(words.avoided.filter((m) => leaningOf(m)).map((m) => m.id)).map((id) =>
    words.avoided.find((m) => m.id === id)!,
  );
  if (away.length)
    reply += ` (Going by ${away.map((m) => leaningOf(m)).join(" and ")}, I'll lean away from ${away.map(describeMatch).join("; ")}, without ruling those places out.)`;
  for (const s of words.suggested)
    reply += ` (For "${s.word}" I'll lean toward ${s.like.map((m) => m.label).join(", ")}. Tell me if that's off.)`;
  const quoted = (wanted: boolean) =>
    uniq(words.unknown.filter((u) => u.wanted === wanted).map((u) => `"${u.word}"`)).join(" or ");
  // A wish that leads nowhere is said once, with what the person can do next (#158).
  if (quoted(true))
    reply += ` (I've noted ${quoted(true)}. If a kind of food comes close to it, name it and I'll look for that too.)`;
  if (quoted(false)) reply += ` (I've noted ${quoted(false)}; it won't rule places out.)`;
  for (const line of uniq(placeNotes)) reply += ` ${line}`;
  // Offered or asked for without the question that says so: they are told their name goes in the plan.
  if (rideNoted) reply += RIDE_NAMED;
  // Said once, when something about the place itself is first recorded, as what will be done.
  // Only something they need comes with advice: Google does not answer it for every place, and
  // a place it says nothing about is not ruled out, so the one picked is worth a check.
  if (featuresAdded.length) {
    const needs = featuresAdded.some((f) => prefs.features?.needed?.includes(f));
    reply += ` (I'll look for places that ${featuresAdded.map((f) => FEATURE_PHRASES[f]).join(" and ")}.${needs ? " Google doesn't list this for every place, so it's worth confirming with the one we pick." : ""})`;
  }
  // A note beside a wish that was just taken up ("quiet and romantic") needs no second aside.
  if ((allergyNoted || (otherNoted && !featuresAdded.length)) && !CANNOT_CHECK.test(reply))
    // Still honest that it does not steer the choice (the tests hold that). The reason given is
    // the true one, that restaurants do not publish it, and an allergy comes with what to do.
    reply += allergyNoted
      ? " (Noted. Restaurants don't list allergens, so do check with the place before you order.)"
      : " (Noted for you. It won't change which places come up.)";
  if (dropped.length)
    reply += ` (I couldn't record what you said about ${uniq(dropped)
      .map((d) => (d === "dietary" ? "diet" : d))
      .join(" and ")}; could you say it another way?)`;

  return {
    state: {
      ...state,
      prefs,
      travelMode,
      ...(forgetStart && blocks.startText === undefined && blocks.travel?.startText === undefined
        ? { startPoint: null }
        : {}),
      chat: { ...state.chat, answered: [...answered], quickPlaces, ride },
    },
    reply,
    asks: isVariable(output.asks) ? output.asks : null,
    startText: blocks.startText ?? blocks.travel?.startText,
    dropped,
  };
}

// ---------------------------------------------------------------------------------------
// The two paths
// ---------------------------------------------------------------------------------------

async function callModel(
  history: ChatTurn[],
  state: MemberState,
  apiKey: string,
  plan?: PlanContext,
): Promise<AssistantOutput> {
  const model = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";
  const messages = history.slice(-20).map((t) => ({ role: t.role, content: t.content }));
  // The API requires the first message to be from the user.
  while (messages.length && messages[0].role !== "user") messages.shift();

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: `${RUBRIC}\n\n${stateBlock(state, plan)}`,
      tools: [TOOL],
      // Forcing the tool is the most reliable way to get structured output, but not every model
      // accepts it (claude-sonnet-5-5 answers 400). ANTHROPIC_TOOL_CHOICE=auto leaves the choice
      // to the model; the prompt still tells it to always call the tool.
      tool_choice: process.env.ANTHROPIC_TOOL_CHOICE === "auto" ? { type: "auto" } : { type: "tool", name: TOOL.name },
      messages,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}`);
  const data = (await res.json()) as { content?: { type: string; input?: unknown }[]; usage?: Usage };
  await recordUsage(data.usage);
  return ToolOutput.parse(liftMisplaced(data.content?.find((b) => b.type === "tool_use")?.input));
}

/** Resolve a start point the person named. The model only ever supplies the text. */
async function withStart(
  state: MemberState,
  reply: string,
  startText: string | undefined,
  pool: readonly Restaurant[],
): Promise<{ state: MemberState; reply: string }> {
  if (startText === undefined) return { state, reply };
  const resolved = await resolveStart({ startText }, reply, pool);
  if (resolved.update.startPoint)
    return { state: { ...state, startPoint: resolved.update.startPoint }, reply: resolved.reply };
  // The note says travel falls back to the plan's location. With an earlier start point on
  // record that is not what happens: the earlier one stays, and the person is told so.
  const kept = state.startPoint
    ? resolved.reply.replace(startNotFound(startText), startNotFoundKeeping(startText, state.startPoint.label))
    : resolved.reply;
  return { state, reply: kept };
}

/** A question in the reply about where the person starts from. */
const ASKS_START =
  /\b(?:where|which)\b[^.?!]*\b(?:coming from|start(?:ing)?|leav(?:e|ing) from|head(?:ing)? from|be (?:coming|walking|driving|travell?ing) from|from)\b[^.?!]*\?|从哪|出发/i;

/** What the person is told when they have a travel limit and nothing says where they start. */
export const startNote = (location: string | null) =>
  ` (I'm measuring that from ${location ? `the plan's location, ${location}` : "the plan's location"}. Tell me where you'll be coming from and I'll measure from there.)`;

/**
 * A travel limit only means something from a starting point. The prompt asks the model to find
 * out; this makes sure the person hears it once either way: if they gave a limit, no start is
 * known, this plan can measure from one, and the reply did not ask, code says what it is
 * measured from. Said once per person.
 */
function tellStart(
  turn: { state: MemberState; reply: string },
  namedStart: boolean,
  pool: readonly Restaurant[],
  plan?: PlanContext,
): { state: MemberState; reply: string } {
  const { state, reply } = turn;
  if (!state.prefs.travel || state.startPoint || state.chat.startTold || namedStart || !canLocate(pool)) return turn;
  const told = { ...state, chat: { ...state.chat, startTold: true } };
  if (ASKS_START.test(reply)) return { state: told, reply };
  const where = plan?.location ? cleanPlaceName(plan.location) : null;
  return { state: told, reply: reply + startNote(where) };
}

/** Asked by code, once, of someone who eats vegetarian or vegan or asked for lighter food (#289). */
export const QUICK_PLACES_QUESTION =
  " One more thing: would a quick counter place, like a juice bar or a salad-bowl spot, be okay for this meal, or should it be a sit-down restaurant?";
/** A question in the reply that is already about such places. */
const ASKS_QUICK_PLACES =
  /\b(?:juice|smoothie|a[cç]a[ií]|salad[- ]bowl|counter[- ](?:service|place|spot)s?|grab[- ]and[- ]go)\b[^.!?]*\?/i;

/**
 * Juice bars and salad counters come into a plan through a vegetarian diet or a wish for lighter
 * food, and whether one is a meal is the person's to say. So they are asked, once, in the reply
 * to the message that made it relevant: after whatever else the reply asks, so it does not cost
 * a message of its own. Not once the assistant's questions are used up. An answer is expected in
 * the next message only (`asking`, then `asked`); no answer means a juice bar is not a meal for
 * them (optimizer.ts).
 */
function askQuickPlaces(
  before: MemberState,
  turn: { state: MemberState; reply: string },
): { state: MemberState; reply: string } {
  const { state, reply } = turn;
  if (quickPlacesStatus(state) !== "ask") return turn;
  const asked: MemberState = { ...state, chat: { ...state.chat, quickPlaces: "asking" } };
  if (ASKS_QUICK_PLACES.test(reply)) return { state: asked, reply };
  if (before.chat.turns >= MAX_ASSISTANT_TURNS) return turn;
  return { state: asked, reply: reply + QUICK_PLACES_QUESTION };
}

/**
 * The question about rides, asked by code of everyone, once (rides.ts). Which part is asked
 * depends on what is known of how they travel. Each version says that the plan names people,
 * because answering it is what puts a name in the plan.
 */
const NAMED =
  " The plan shows the group who drives and who rides with whom, and a driver sees where to pick their riders up.";
export const RIDE_QUESTIONS = {
  /** Nothing known about how they travel. */
  full: ` One more thing: how are you getting there (walking, biking, driving, transit, Uber or Lyft)? If you're driving, how many people could you take; if not, would you take a ride from someone in the group?${NAMED}`,
  /** The reply already asks how they travel. */
  either: ` If you're driving, how many people could you take; if not, would you take a ride from someone in the group?${NAMED}`,
  driver: ` One more thing: since you're driving, could you give others in the group a ride, and how many?${NAMED}`,
  rider: ` One more thing: would you take a ride if someone in the group is driving?${NAMED}`,
} as const;
/**
 * The same question a second time, for someone whose next message did not answer it. Said once,
 * and as something they are free to leave: after it the question is not raised again, and they
 * count as not driving and not wanting a ride.
 */
export const RIDE_REMINDERS = {
  full: ` If you don't mind me asking once more, so nobody is left without a way there: how are you getting there, and could you drive others or would you take a ride? It's fine to skip this.${NAMED}`,
  driver: ` If you don't mind me asking once more: would you have room to give anyone in the group a ride, and for how many? It's fine to skip this.${NAMED}`,
  rider: ` If you don't mind me asking once more, so nobody is left without a way there: would you take a ride if someone in the group is driving? It's fine to skip this.${NAMED}`,
  /** The reply already asks how they travel. */
  either: ` And if you don't mind me asking once more: could you drive others, or would you take a ride from someone in the group? It's fine to skip this.${NAMED}`,
} as const;
/**
 * Added to the first ask for someone whose start is not known. Rides are matched by where
 * people start (rides.ts); an area is enough, and it is never shown to the group.
 */
export const RIDE_START_HINT =
  ' A rough starting area is enough to match rides, like "Stanford campus" or "downtown Palo Alto".';
/** A question in the reply that is already about giving or getting a ride. */
const ASKS_RIDE = /\b(?:rides?|carpool\w*|seats?|give \w+ a lift)\b[^.!?]*\?/i;
/** A question in the reply about how they travel. */
const ASKS_MODE =
  /\b(?:walking|driving|biking|transit)\b[^.!?]*\?|\bhow (?:are|will) you (?:be )?get(?:ting)?\b[^.!?]*\?|\bhow you(?:'re| are| will be) getting\b[^.!?]*\?/i;

/**
 * Whether the question, or its one reminder, was added to this reply. Only for a plan whose
 * places are on the map: on the made-up seed places every trip is a fixed number and a ride
 * changes nothing. Not once the assistant's questions are used up. An answer is expected in the
 * next message (`asking`, `reminding`).
 */
function askRide(
  before: MemberState,
  turn: { state: MemberState; reply: string },
  pool: readonly Restaurant[],
): { state: MemberState; reply: string; asked: boolean } {
  const { state, reply } = turn;
  const status = rideStatus(state);
  if ((status !== "ask" && status !== "remind") || !canLocate(pool)) return { ...turn, asked: false };
  // "Is that 20 minutes, or $20?" is code's own question and needs an answer by itself.
  if (/minutes of travel, or \$/.test(reply)) return { ...turn, asked: false };
  const remind = status === "remind";
  const asking: MemberState = { ...state, chat: { ...state.chat, ride: remind ? "reminding" : "asking" } };
  // The model asked in its own words. Its question does not say the plan names people; code adds that.
  if (ASKS_RIDE.test(reply))
    return { state: asking, reply: reply.includes(NAMED.trim()) ? reply : reply + NAMED, asked: true };
  if (before.chat.turns >= MAX_ASSISTANT_TURNS) return { ...turn, asked: false };
  const mode = travelModeOf(state);
  if (remind) {
    const again =
      mode === "drive"
        ? RIDE_REMINDERS.driver
        : mode
          ? RIDE_REMINDERS.rider
          : ASKS_MODE.test(reply)
            ? RIDE_REMINDERS.either
            : RIDE_REMINDERS.full;
    return { state: asking, reply: reply + again, asked: true };
  }
  const question =
    mode === "drive"
      ? RIDE_QUESTIONS.driver
      : mode
        ? RIDE_QUESTIONS.rider
        : ASKS_MODE.test(reply)
          ? RIDE_QUESTIONS.either
          : RIDE_QUESTIONS.full;
  // Not when the reply already asks where they are coming from.
  const hint = state.startPoint || ASKS_START.test(reply) ? "" : RIDE_START_HINT;
  return { state: asking, reply: reply + question + hint, asked: true };
}

/** What the person is told when even the nearest place is past their travel limit. */
export const reachNote = (minutes: number, how: string, from: string, limit: number) =>
  ` (The nearest places I have are about ${minutes} min ${how} from ${from}, more than the ${limit} you asked for. I'll pick the closest that suits the group, but it may go over.)`;

/**
 * A limit nothing can meet should be heard about now, not on the result page. When the limit,
 * the way of travelling or the start point has just changed, the nearest candidate is measured
 * the way the optimizer will measure it; if even that is over the limit, the reply says so.
 */
function tellReach(
  before: MemberState,
  turn: { state: MemberState; reply: string },
  pool: readonly Restaurant[],
): { state: MemberState; reply: string } {
  const { state, reply } = turn;
  const travel = state.prefs.travel;
  const limit = travel?.maxMin;
  if (!travel || limit === undefined) return turn;
  const same =
    JSON.stringify(before.prefs.travel) === JSON.stringify(travel) &&
    JSON.stringify(before.startPoint) === JSON.stringify(state.startPoint);
  const places = pool.flatMap((r) => (r.location ? [r.location] : []));
  const from = state.startPoint ?? centroid(places);
  if (same || !from || places.length === 0) return turn;
  const nearest = Math.min(...places.map((p) => travelMinutes(from, p, travel.mode)));
  if (nearest <= limit) return turn;
  const where = state.startPoint ? state.startPoint.label : "the plan's location";
  return { state, reply: reply + reachNote(nearest, MODE_WORDS[travel.mode ?? "drive"], where, limit) };
}

async function modelTurn(
  history: ChatTurn[],
  state: MemberState,
  pool: readonly Restaurant[],
  apiKey: string,
  plan?: PlanContext,
): Promise<AssistantTurn> {
  const latest = [...history].reverse().find((t) => t.role === "user")?.content ?? "";
  const output = await callModel(history, state, apiKey, plan);
  if (!output.onTopic) return offTopicTurn(state);
  const applied = applyAssistantOutput(state, output, pool, latest);
  const located = await withStart(applied.state, applied.reply, applied.startText, pool);
  const placed = tellReach(state, tellStart(located, applied.startText !== undefined, pool, plan), pool);
  // One of code's own questions to a reply: rides first, the counter-place question in a later one.
  const finished = finishTurn(state, placed.state, placed.reply, applied.asks);
  const rides = askRide(state, finished, pool);
  const done = rides.asked ? { state: rides.state, reply: rides.reply } : askQuickPlaces(state, finished);
  return { ...done, changed: preferencesChanged(state, done.state), source: "llm" };
}

/** The variable a rule-based reply asks about, from the old reader's own bookkeeping. */
const RULE_QUESTION: Partial<Record<MissingField | Pending, Variable>> = {
  time: "time",
  budget: "budget",
  vague_budget: "budget",
  distance: "travel",
  vague_distance: "travel",
  diet: "diet",
  cuisine: "cuisine",
};

/**
 * The safety net: the rule-based reader takes the turn. It keeps its own order of questions
 * (extract-rules.ts) and its output is converted by legacy-adapter.ts. The reply cap applies
 * to it like any other reply.
 */
export async function rulesTurn(
  history: ChatTurn[],
  state: MemberState,
  pool: readonly Restaurant[],
): Promise<AssistantTurn> {
  const latest = [...history].reverse().find((t) => t.role === "user")?.content ?? "";
  // A bare yes or no to "is what I remember still right?" is read by code (recall.ts), so it works here too.
  const started = recalled(state, latest);
  const current = toRulesView(started);
  const read = ruleTurn(latest, current, { askStart: canLocate(pool) });
  const limited = enforceLimits({ reply: read.reply, update: read.update, source: "rules" });
  const { update, reply } = await resolveStart(limited.update, limited.reply, pool);
  const after = applyLegacyUpdate(started, update);
  const view = toRulesView(after);
  const next = view.pending ?? missingFields(view)[0];
  const done = finishTurn(state, after, reply, (next && RULE_QUESTION[next]) ?? null);
  return { ...done, changed: preferencesChanged(state, done.state), source: "rules" };
}

export async function assistantTurn(
  history: ChatTurn[],
  state: MemberState,
  pool: readonly Restaurant[],
  /** false once the plan has used up its model budget for the day: the rule-based reader answers. */
  { allowLLM = true, plan }: { allowLLM?: boolean; plan?: PlanContext } = {},
): Promise<AssistantTurn> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (apiKey && allowLLM) {
    try {
      return await modelTurn(history, state, pool, apiKey, plan);
    } catch (err) {
      console.error("The assistant's model call failed, falling back to rules:", (err as Error).message);
    }
  }
  return rulesTurn(history, state, pool);
}
