import { z } from "zod";
import { StartPointSchema } from "./constraints";
import { TRAVEL_MODES } from "./geo";
import { DIETARY_NEEDS, QUICK_PLACES } from "./optimizer-input";

/**
 * What is remembered about a person from one plan to the next, so they do not retype it.
 *
 * Only what is about the person and not about one dinner: what they cannot or will not eat,
 * where they usually come from, how they usually travel and whether they have a car. When they
 * are free, what they are in the mood for, their budget and the kind of place are about the
 * occasion and are asked every time.
 *
 * This file is only the shape. What goes into it and how it is offered back is recall.ts;
 * where it is kept is memory-store.ts.
 */
export const RememberedSchema = z.object({
  version: z.literal(1),
  /** Diets that restaurants are checked for. */
  dietary: z.array(z.enum(DIETARY_NEEDS)).optional(),
  /** They said there is nothing they cannot eat. Never together with a diet or an allergy. */
  nothingOffLimits: z.boolean().optional(),
  /** Allergy notes, in their words. */
  allergies: z.array(z.string().min(1).max(200)).max(10).optional(),
  /** Food they will not eat, and food they would rather not have: Google type names (cuisine-table.ts). */
  excluded: z.array(z.string()).max(64).optional(),
  avoided: z.array(z.string()).max(64).optional(),
  /** Where they usually come from. Found on the map once; not looked up again. */
  startPoint: StartPointSchema.optional(),
  travelMode: z.enum(TRAVEL_MODES).optional(),
  /** They have a car, and how many others they took last time (0: no room). */
  seats: z.number().int().min(0).max(7).optional(),
  /** Whether a quick counter place is a meal to them (#289). */
  quickPlaces: z.enum(QUICK_PLACES).optional(),
});
export type Remembered = z.infer<typeof RememberedSchema>;

/** The things a person can be shown, and can have forgotten, one at a time. */
export const MEMORY_ITEMS = [
  "diet",
  "allergies",
  "excluded",
  "avoided",
  "start",
  "travel",
  "car",
  "quickPlaces",
] as const;
export type MemoryItem = (typeof MEMORY_ITEMS)[number];

export const emptyMemory = (): Remembered => ({ version: 1 });

/** Read what was stored. Anything that no longer fits the shape is dropped, not failed on. */
export function parseMemory(raw: unknown): Remembered {
  const parsed = RememberedSchema.safeParse(raw);
  return parsed.success ? parsed.data : emptyMemory();
}
