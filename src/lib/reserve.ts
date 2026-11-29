/**
 * Where to book a table at a place on the plan.
 *
 * Google says whether a place takes reservations, and nothing about where to make one: there
 * is no booking link in its data, and neither OpenTable nor Resy can be asked for a
 * restaurant's page. Two ways round that were tried and dropped, because a link is only shown
 * when it is known to lead somewhere:
 *
 *   - Looking for a booking link on restaurants' own websites, on twenty real ones: the right
 *     link for two of the ten that take reservations, the wrong branch for a third, and half
 *     the sites refused to be read.
 *   - A search on OpenTable with the date and head count filled in: it works for a place that
 *     is on OpenTable and says "0 restaurants match" for one that is not, and OpenTable does
 *     not let a program find out which.
 *
 * So what is offered is what exists for certain: the place's Google Maps page (where Google's
 * own "Reserve a table" button is, when it has one), its own website, checked to be there when
 * the plan is decided (reserve-check.ts), and its phone number.
 *
 * A place Google says takes no reservations is walk-in only and gets none of these. Everything
 * here is public facts about the place and the plan.
 */

export type ReserveInput = {
  name: string;
  /** Google's answer: true, false, or null/undefined when it does not say. */
  reservable?: boolean | null;
  mapsUrl?: string;
  website?: string;
  phone?: string;
  /** How many people the table is for. */
  people?: number;
};

export type ReserveInfo =
  | { status: "walk_in" }
  | {
      /** `reservable`: Google says it takes reservations. `unknown`: Google does not say. */
      status: "reservable" | "unknown";
      maps?: string;
      website?: string;
      phone?: string;
      /** "Table for 5 · Sat, Dec 5 · 7:00 PM"-style facts are the caller's to word; this is the head count. */
      people?: number;
    };

const isWebLink = (url: string | undefined): url is string => !!url && /^https?:\/\/[^\s]+$/i.test(url);

/** What to offer for booking a place, or null when there is nothing to offer. */
export function reserveInfo(input: ReserveInput): ReserveInfo | null {
  if (input.reservable === false) return { status: "walk_in" };
  const website = isWebLink(input.website) ? input.website : undefined;
  const phone = input.phone?.trim() || undefined;
  if (input.reservable !== true) {
    // Google does not say: its own site and number are still how to find out, and nothing more is claimed.
    return website || phone
      ? { status: "unknown", ...(website ? { website } : {}), ...(phone ? { phone } : {}) }
      : null;
  }
  const maps = isWebLink(input.mapsUrl) ? input.mapsUrl : undefined;
  // Nothing to press: the place's features already say it takes reservations.
  if (!maps && !website && !phone) return null;
  return {
    status: "reservable",
    ...(maps ? { maps } : {}),
    ...(website ? { website } : {}),
    ...(phone ? { phone } : {}),
    ...(input.people && input.people > 0 ? { people: input.people } : {}),
  };
}

/** A phone number as a `tel:` link: digits and a leading plus only. Null when there is nothing to dial. */
export function telLink(phone: string): string | null {
  const digits = phone.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return digits.replace(/\D/g, "").length >= 7 ? `tel:${digits}` : null;
}
