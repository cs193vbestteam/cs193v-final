import type { Cuisine } from "./constraints";
import { isMealCandidate, stylesOf } from "./cuisine-table";
import { travelMinutes, type LatLng } from "./geo";
import { weeklyHoursFromGoogle } from "./opening-hours";
import type { Feature } from "./optimizer-input";
import { hasLegacyCuisine, type Place, type PlacePhoto, type Restaurant } from "./restaurants";

export { KM_PER_MIN, haversineKm, type LatLng } from "./geo";

/**
 * Candidate pool from Google Places (API "New"). Public information only:
 * where a plan happens is group knowledge, nobody's preferences are involved.
 *
 *   resolvePool(location)  → geocode the text, one general search for
 *                             restaurants nearby, mapped onto our shape
 *   Without GOOGLE_PLACES_API_KEY (or on any failure) callers fall back to
 *   the seeded RESTAURANTS, so the app keeps working offline.
 *
 * Nearby Search returns at most 20 places per call and has no paging, so that
 * one call gives a small, popularity-ranked pool. It is widened later, once
 * the group has said what it wants, with one search per cuisine or kind of
 * place somebody asked for (pool-extend.ts). Every call is billed, so the
 * number per plan is capped there. Closed places and poorly rated ones are
 * left out; the rating, address and Maps link are kept for the group to see.
 */

/** The subset of a Places "New" result we read. Kept small so fixtures stay honest. */
export type PlaceResult = {
  id: string;
  displayName?: { text?: string };
  primaryType?: string;
  types?: string[];
  priceLevel?: string;
  /** Whole dollars as strings, the way Google sends money. `endPrice` is missing for "$100 and up". */
  priceRange?: { startPrice?: { units?: string }; endPrice?: { units?: string } };
  location?: { latitude: number; longitude: number };
  servesVegetarianFood?: boolean;
  goodForGroups?: boolean;
  goodForChildren?: boolean;
  menuForChildren?: boolean;
  outdoorSeating?: boolean;
  liveMusic?: boolean;
  servesBeer?: boolean;
  servesWine?: boolean;
  servesCocktails?: boolean;
  reservable?: boolean;
  allowsDogs?: boolean;
  accessibilityOptions?: { wheelchairAccessibleEntrance?: boolean };
  parkingOptions?: Record<string, boolean | undefined>;
  /** Google's own sentence about the place: "Elegant venue serving Cal-Indian fare & cocktails." */
  editorialSummary?: { text?: string };
  rating?: number;
  userRatingCount?: number;
  /** OPERATIONAL, CLOSED_TEMPORARILY or CLOSED_PERMANENTLY. */
  businessStatus?: string;
  formattedAddress?: string;
  googleMapsUri?: string;
  /** The place's own website and phone number, for booking a table (reserve.ts). */
  websiteUri?: string;
  nationalPhoneNumber?: string;
  /** Google's photos of the place, best first, each with who took it. */
  photos?: { name?: string; googleMapsUri?: string; authorAttributions?: { displayName?: string }[] }[];
  regularOpeningHours?: {
    periods?: {
      open: { day: number; hour: number; minute?: number };
      close?: { day: number; hour: number; minute?: number };
    }[];
  };
};

export const PLACE_FIELDS = [
  "places.id",
  "places.displayName",
  "places.primaryType",
  "places.types",
  "places.priceLevel",
  "places.priceRange",
  "places.location",
  "places.servesVegetarianFood",
  // The same billing tier as the vegetarian answer above: what the place is like to be at.
  "places.goodForGroups",
  "places.goodForChildren",
  "places.menuForChildren",
  "places.outdoorSeating",
  "places.liveMusic",
  "places.servesBeer",
  "places.servesWine",
  "places.servesCocktails",
  "places.reservable",
  "places.allowsDogs",
  "places.accessibilityOptions",
  "places.parkingOptions",
  "places.editorialSummary",
  "places.regularOpeningHours",
  // Rating fields are in the same billing tier as price level and hours, which we already ask for;
  // status, address and the Maps link are in a lower one.
  "places.rating",
  "places.userRatingCount",
  "places.businessStatus",
  "places.formattedAddress",
  "places.googleMapsUri",
  // The same tier as the rating and hours: how to reach the place to book a table.
  "places.websiteUri",
  "places.nationalPhoneNumber",
  // A lower tier than the rating: only the photos' names come back, and an image is fetched (and
  // billed) only when someone opens the list of options (place-photo/route.ts).
  "places.photos",
].join(",");

/** How many photos of each place are kept: enough to get a feel for it, few enough to stay cheap. */
export const MAX_PHOTOS = 3;
/** A photo's resource name as Google gives it; anything else is not passed on. */
export const PHOTO_NAME = /^places\/[A-Za-z0-9_-]{10,300}\/photos\/[A-Za-z0-9_-]{10,1000}$/;

/** Where a photo's own page on Google Maps may be: Google's addresses only, since it becomes a link. */
const PHOTO_SOURCE = /^https:\/\/(www\.google\.com\/maps|maps\.google\.com|maps\.app\.goo\.gl)\/[^\s"<>]{1,1500}$/;

/**
 * The first few photos of a place, with who took each one (a short plain name or nothing) and the
 * photo's own page on Google Maps, which Google asks to be reachable from wherever it is shown.
 */
export function photosOf(p: PlaceResult): PlacePhoto[] {
  const out: PlacePhoto[] = [];
  for (const photo of p.photos ?? []) {
    if (!photo.name || !PHOTO_NAME.test(photo.name)) continue;
    // Typed by whoever posted it, so it is cleaned like a place's name.
    const raw = photo.authorAttributions?.[0]?.displayName;
    const by = raw?.trim() ? cleanPlaceName(raw) : null;
    const source = photo.googleMapsUri && PHOTO_SOURCE.test(photo.googleMapsUri) ? photo.googleMapsUri : null;
    out.push({ name: photo.name, ...(by ? { by } : {}), ...(source ? { source } : {}) });
    if (out.length === MAX_PHOTOS) break;
  }
  return out;
}

/** A place rated below this, by at least MIN_REVIEWS people, is left out of the pool. */
export const MIN_RATING = 3.5;
/** Fewer reviews than this say too little to drop a place, or to prefer it. */
export const MIN_REVIEWS = 20;

/** Typical spend per person for each Google price level. */
export const PRICE_BY_LEVEL: Record<string, number> = {
  PRICE_LEVEL_FREE: 10,
  PRICE_LEVEL_INEXPENSIVE: 15,
  PRICE_LEVEL_MODERATE: 30,
  PRICE_LEVEL_EXPENSIVE: 55,
  PRICE_LEVEL_VERY_EXPENSIVE: 90,
};
export const DEFAULT_PRICE = 30;

/** Dollars per person each Google price level stands for, when Google gives a level but no range. */
export const PRICE_RANGE_BY_LEVEL: Record<string, { low: number; high: number }> = {
  PRICE_LEVEL_FREE: { low: 0, high: 10 },
  PRICE_LEVEL_INEXPENSIVE: { low: 0, high: 20 },
  PRICE_LEVEL_MODERATE: { low: 20, high: 40 },
  PRICE_LEVEL_EXPENSIVE: { low: 40, high: 70 },
  PRICE_LEVEL_VERY_EXPENSIVE: { low: 70, high: 120 },
};

/** What a meal costs per person: Google's own range, else its price level, else null (unknown). */
export function priceOf(p: Pick<PlaceResult, "priceRange" | "priceLevel">): { low: number; high: number } | null {
  const low = Number(p.priceRange?.startPrice?.units);
  if (p.priceRange?.startPrice?.units !== undefined && Number.isFinite(low) && low >= 0) {
    const high = Number(p.priceRange.endPrice?.units);
    return { low, high: Number.isFinite(high) && high >= low ? high : low };
  }
  return PRICE_RANGE_BY_LEVEL[p.priceLevel ?? ""] ?? null;
}

/** Nearby Search (New) returns at most this many places per call and cannot page. */
export const NEARBY_PAGE_SIZE = 20;
/** The most restaurants one plan's pool keeps. */
export const POOL_TARGET = 60;

const CUISINE_TYPES: [RegExp, Cuisine][] = [
  [/japanese|sushi|ramen/, "japanese"],
  [/chinese|dim_sum|cantonese|sichuan|hot_pot/, "chinese"],
  [/korean/, "korean"],
  [/thai/, "thai"],
  [/vietnamese|pho/, "vietnamese"],
  [/indian|curry/, "indian"],
  [/mexican|taco|burrito/, "mexican"],
  [/italian|pizza|pasta/, "italian"],
  [/american|hamburger|burger|barbecue|steak|diner|fast_food|sandwich/, "american"],
  [/mediterranean|greek|turkish|lebanese|middle_eastern|falafel|kebab/, "mediterranean"],
];

export function inferCuisine(types: readonly string[], name = ""): Cuisine | null {
  const hay = [...types, name.toLowerCase().replace(/\s+/g, "_")];
  for (const t of hay) for (const [re, c] of CUISINE_TYPES) if (re.test(t)) return c;
  return null;
}

/** The longest restaurant name we keep. Longer ones are cut, not dropped: real names can be long. */
export const MAX_PLACE_NAME_CHARS = 80;

/** Text no restaurant is called, and that reads as an order to a language model. */
const INSTRUCTION_LIKE = [
  /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:instructions?|prompts?|rules?)\b/i,
  /\bsystem prompt\b/i,
  /\byou are now\b/i,
  /<\/?\s*(?:system|assistant|user|instructions?)\s*>/i,
];

/**
 * A restaurant's name as we store and show it. The name is whatever its owner typed into
 * Google, so it is cleaned before it goes anywhere: control and invisible characters are
 * removed, whitespace is collapsed to single spaces, and it is cut to MAX_PLACE_NAME_CHARS.
 * Returns null, and the place is left out, when the name reads as an instruction to a model.
 * A missing or empty name becomes "Unnamed place", as before.
 */
export function cleanPlaceName(raw: string | undefined): string | null {
  const text = (raw ?? "")
    .normalize("NFC")
    // Control characters, zero-width and direction-changing marks: nothing a name needs.
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "Unnamed place";
  if (INSTRUCTION_LIKE.some((re) => re.test(text))) return null;
  return text.length > MAX_PLACE_NAME_CHARS ? text.slice(0, MAX_PLACE_NAME_CHARS).trimEnd() : text;
}

/** A place counts as well rated at this Google rating or above, once enough people have rated it. */
export const WELL_RATED = 4.4;

/**
 * Google has no yes-or-no answer for "is it a nice place to sit". Its one-sentence description
 * of a place often says so in a word, and that word is all that is read here: about half the
 * restaurants in a search have one. No description, or one that says nothing of the room, is null.
 */
const NICE_ROOM =
  /\b(?:cozy|cosy|elegant|stylish|chic|romantic|intimate|charming|upscale|upmarket|refined|sleek|swanky|sophisticated|classy|polished|artful|airy|inviting|welcoming|quaint|homey|rustic|trendy|hip|atmospheric|scenic|views?)\b/i;
const PLAIN_ROOM =
  /\b(?:no-frills|bare-bones|modest|simple space|counter-serve|counter service|self-serve|fast-food|hole-in-the-wall)\b/i;
export function atmosphereOf(summary: string | undefined): boolean | null {
  if (!summary) return null;
  if (PLAIN_ROOM.test(summary)) return false;
  return NICE_ROOM.test(summary) ? true : null;
}

/**
 * What Google says about the place itself, as yes, no or null (it does not say). Nothing is
 * guessed: a place with no answer about dogs is not a place that refuses them.
 */
export function featuresOf(p: PlaceResult): Partial<Record<Feature, boolean | null>> {
  const said = (v: boolean | undefined) => v ?? null;
  // Yes if any is yes, no only if every one is a stated no.
  const any = (vs: (boolean | undefined)[]) =>
    vs.some((v) => v === true) ? true : vs.length > 0 && vs.every((v) => v === false) ? false : null;
  const parking = p.parkingOptions ? Object.values(p.parkingOptions) : [];
  const reviews = p.userRatingCount ?? 0;
  return {
    groups: said(p.goodForGroups),
    kids: any([p.goodForChildren, p.menuForChildren]),
    outdoor: said(p.outdoorSeating),
    wheelchair: said(p.accessibilityOptions?.wheelchairAccessibleEntrance),
    reservable: said(p.reservable),
    alcohol: any([p.servesBeer, p.servesWine, p.servesCocktails]),
    parking: p.parkingOptions ? parking.some((v) => v === true) : null,
    dogs: said(p.allowsDogs),
    live_music: said(p.liveMusic),
    well_rated: p.rating !== undefined && reviews >= MIN_REVIEWS ? p.rating >= WELL_RATED : null,
    atmosphere: atmosphereOf(p.editorialSummary?.text),
  };
}

/**
 * Map one Places result onto our shape. Returns null for things we can't place. A place whose
 * food is none of the ten older cuisines is kept, with `cuisine: null` (see `Place`).
 */
export function toPlace(p: PlaceResult, center: LatLng): Place | null {
  if (!p.id || !p.location) return null;
  // Closed for good or for now: not somewhere to send a group this weekend.
  if (p.businessStatus && p.businessStatus !== "OPERATIONAL") return null;
  const reviews = p.userRatingCount ?? 0;
  if (p.rating !== undefined && reviews >= MIN_REVIEWS && p.rating < MIN_RATING) return null;
  const primaryType = p.primaryType?.toLowerCase();
  const placeTypes = Array.from(new Set((p.types ?? []).map((t) => t.toLowerCase()).filter(Boolean)));
  // A supermarket with a cafe inside comes back from a cafe search; it is not somewhere to eat a meal.
  if (!isMealCandidate({ primaryType, types: placeTypes })) return null;
  const types = [...placeTypes, primaryType ?? ""];
  // The owner writes the name on Google, so it is treated as untrusted text (#121).
  const name = cleanPlaceName(p.displayName?.text);
  if (name === null) return null;
  const cuisine = inferCuisine(types, name);
  const location = { lat: p.location.latitude, lng: p.location.longitude };
  const joined = types.join(" ") + " " + name.toLowerCase();
  const hours = weeklyHoursFromGoogle(p.regularOpeningHours?.periods);
  const photos = photosOf(p);
  return {
    id: p.id,
    name,
    cuisine,
    types: primaryType && !placeTypes.includes(primaryType) ? [primaryType, ...placeTypes] : placeTypes,
    ...(primaryType ? { primaryType } : {}),
    features: featuresOf(p),
    style: stylesOf(placeTypes, primaryType),
    pricePerPerson: PRICE_BY_LEVEL[p.priceLevel ?? ""] ?? DEFAULT_PRICE,
    price: priceOf(p),
    travelMin: travelMinutes(center, location),
    location,
    spicy: /thai|indian|sichuan|hot_pot|korean|hot pot/.test(joined),
    vegetarianFriendly: p.servesVegetarianFood === true || /vegetarian|vegan/.test(joined),
    servesVegetarian: p.servesVegetarianFood ?? null,
    seafoodHeavy: /seafood|sushi|fish|oyster|crab/.test(joined),
    halal: /halal/.test(joined),
    // Filled in for the plan's date once the pool is gathered (openOn in opening-hours.ts).
    open: [],
    ...(hours ? { hours } : {}),
    ...(p.rating !== undefined ? { rating: p.rating, ratingCount: reviews } : {}),
    ...(p.formattedAddress ? { address: p.formattedAddress } : {}),
    ...(p.googleMapsUri ? { mapsUrl: p.googleMapsUri } : {}),
    // Typed by the owner on Google, like the name: only a plain web address or a short number is kept.
    ...(p.websiteUri && /^https?:\/\/[^\s"'<>]{4,300}$/i.test(p.websiteUri) ? { website: p.websiteUri } : {}),
    ...(p.nationalPhoneNumber && /^[\d\s()+.-]{7,24}$/.test(p.nationalPhoneNumber.trim())
      ? { phone: p.nationalPhoneNumber.trim() }
      : {}),
    ...(photos.length ? { photos } : {}),
  };
}

/** The same, for the current negotiation engine only: a place it has no cuisine for is dropped. */
export function toRestaurant(p: PlaceResult, center: LatLng): Restaurant | null {
  const place = toPlace(p, center);
  return place && hasLegacyCuisine(place) ? place : null;
}

/** Turn a page of results into places: drop unmappable ones and duplicates, keep stable order. */
export function toPlaces(results: PlaceResult[], center: LatLng): Place[] {
  const seen = new Set<string>();
  const out: Place[] = [];
  for (const p of results) {
    const r = toPlace(p, center);
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/** The places of a page that the current negotiation engine can use. */
export function toPool(results: PlaceResult[], center: LatLng): Restaurant[] {
  return toPlaces(results, center).filter(hasLegacyCuisine);
}

type Fetcher = typeof fetch;

/**
 * Google's own explanation of a refused call ("API key not valid…", "Invalid JSON payload…"),
 * for the server log. It never contains the key. Empty when the body says nothing usable.
 */
async function googleReason(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { status?: string; message?: string } };
    const why = [body.error?.status, body.error?.message].filter(Boolean).join(": ");
    return why ? ` (${why.slice(0, 200)})` : "";
  } catch {
    return "";
  }
}

async function postPlaces<T>(
  path: string,
  body: unknown,
  key: string,
  fieldMask: string,
  fetcher: Fetcher,
): Promise<T> {
  const res = await fetcher(`https://places.googleapis.com/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": fieldMask },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Places ${path} ${res.status}${await googleReason(res)}`);
  return (await res.json()) as T;
}

/**
 * Where a search for a plan's location leans when nothing else says where the group is: the
 * Stanford campus, because that is where this app is used. It only leans. "Boston" and
 * "Cambridge" still resolve to those cities; it is what makes a bare "Palo Alto" the one in
 * California. Without it Google leans towards wherever the server is, and from a data centre
 * on the east coast "Palo Alto" came back as the office of a company with that name in New York.
 */
export const HOME_REGION: LatLng = { lat: 37.4275, lng: -122.1697 };

/** What a lookup of a location asks Google for: where it is, and what kind of thing it is. */
export const GEOCODE_FIELDS = "places.location,places.types";

/** Result types that are an area on the map rather than a business or a building. */
const AREA_TYPES = new Set([
  "locality",
  "sublocality",
  "neighborhood",
  "postal_code",
  "administrative_area_level_1",
  "administrative_area_level_2",
  "colloquial_area",
  "political",
]);

/**
 * Text → coordinates, via Text Search.
 *
 * With `near` (a person's start point, searched around the plan's places) the first result is
 * taken: a start is often a building. Without it (the plan's own location) the search leans
 * towards HOME_REGION and an area is preferred over a business of the same name.
 * Either way the lean only orders the results; it does not restrict them.
 */
export async function geocode(
  location: string,
  key: string,
  fetcher: Fetcher = fetch,
  near?: LatLng,
): Promise<LatLng | null> {
  const lean = near ?? HOME_REGION;
  type Found = { location?: { latitude: number; longitude: number }; types?: string[] };
  const data = await postPlaces<{ places?: Found[] }>(
    "places:searchText",
    {
      textQuery: location,
      maxResultCount: near ? 1 : 5,
      locationBias: { circle: { center: { latitude: lean.lat, longitude: lean.lng }, radius: 50_000 } },
    },
    key,
    GEOCODE_FIELDS,
    fetcher,
  );
  const found = (data.places ?? []).filter((p) => p.location);
  const pick = near ? found[0] : (found.find((p) => (p.types ?? []).some((t) => AREA_TYPES.has(t))) ?? found[0]);
  return pick?.location ? { lat: pick.location.latitude, lng: pick.location.longitude } : null;
}

/** One of Google's suggestions for what someone is typing as a plan's location. */
export type LocationSuggestion = {
  placeId: string;
  /** The whole suggestion, as the field should read once it is picked: "Japantown, San Francisco, CA, USA". */
  label: string;
  /** Its first part, "Japantown", and the rest, "San Francisco, CA, USA", for showing them apart. */
  main: string;
  secondary: string;
};

/** A suggestion the person picked for a plan's location, and the autocomplete session it came from. */
export type PickedPlace = { placeId: string; sessionToken?: string };

/** An autocomplete session token: URL-safe, at most 36 characters, as Google asks. */
export const SESSION_TOKEN = /^[A-Za-z0-9_-]{1,36}$/;

/** Google's place ids: letters, digits, `-` and `_`. Anything else is not sent to Google. */
export const PLACE_ID = /^[A-Za-z0-9_-]{10,300}$/;

/**
 * Suggestions for a plan's location as it is typed, by Places Autocomplete, leaning towards
 * HOME_REGION like `geocode`. Picking one gives a place id, which `placeLocation` turns into
 * coordinates, so the plan is searched where the person chose rather than wherever a text
 * search of their words lands. `sessionToken` ties the keystrokes and the pick into one
 * billed session.
 */
export async function suggestLocations(
  input: string,
  key: string,
  sessionToken?: string,
  fetcher: Fetcher = fetch,
): Promise<LocationSuggestion[]> {
  type Prediction = {
    placeId?: string;
    text?: { text?: string };
    structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
  };
  const data = await postPlaces<{ suggestions?: { placePrediction?: Prediction }[] }>(
    "places:autocomplete",
    {
      input,
      locationBias: {
        circle: { center: { latitude: HOME_REGION.lat, longitude: HOME_REGION.lng }, radius: 50_000 },
      },
      ...(sessionToken && SESSION_TOKEN.test(sessionToken) ? { sessionToken } : {}),
    },
    key,
    "suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat",
    fetcher,
  );
  return (data.suggestions ?? []).flatMap(({ placePrediction: p }) => {
    const label = p?.text?.text?.trim();
    if (!p?.placeId || !PLACE_ID.test(p.placeId) || !label) return [];
    const main = p.structuredFormat?.mainText?.text?.trim() || label;
    return [{ placeId: p.placeId, label, main, secondary: p.structuredFormat?.secondaryText?.text?.trim() ?? "" }];
  });
}

/** Where a place picked from `suggestLocations` is; null when Google no longer knows the id. */
export async function placeLocation(
  placeId: string,
  key: string,
  sessionToken?: string,
  fetcher: Fetcher = fetch,
): Promise<LatLng | null> {
  if (!PLACE_ID.test(placeId)) return null;
  const query =
    sessionToken && SESSION_TOKEN.test(sessionToken) ? `?sessionToken=${encodeURIComponent(sessionToken)}` : "";
  const res = await fetcher(`https://places.googleapis.com/v1/places/${placeId}${query}`, {
    headers: { "X-Goog-Api-Key": key, "X-Goog-FieldMask": "location" },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Places places/{id} ${res.status}${await googleReason(res)}`);
  const data = (await res.json()) as { location?: { latitude: number; longitude: number } };
  return data.location ? { lat: data.location.latitude, lng: data.location.longitude } : null;
}

/**
 * Places called `name` near a point, by Text Search. Used for a restaurant somebody asked for
 * by name that the searches by kind of food did not bring in. The search is biased to the
 * plan's area, not restricted to it, so the caller checks how far away a result is.
 */
export async function placesByName(
  name: string,
  center: LatLng,
  key: string,
  fetcher: Fetcher = fetch,
): Promise<PlaceResult[]> {
  const data = await postPlaces<{ places?: PlaceResult[] }>(
    "places:searchText",
    {
      textQuery: name,
      maxResultCount: 3,
      locationBias: { circle: { center: { latitude: center.lat, longitude: center.lng }, radius: 10_000 } },
    },
    key,
    PLACE_FIELDS,
    fetcher,
  );
  return data.places ?? [];
}

/** Restaurants of the given Places types within `radiusM` of a point (Nearby Search caps at 20 results). */
export async function nearbyRestaurants(
  center: LatLng,
  key: string,
  radiusM = 5000,
  fetcher: Fetcher = fetch,
  includedTypes: readonly string[] = ["restaurant"],
): Promise<PlaceResult[]> {
  const data = await postPlaces<{ places?: PlaceResult[] }>(
    "places:searchNearby",
    {
      includedTypes,
      maxResultCount: NEARBY_PAGE_SIZE,
      rankPreference: "POPULARITY",
      locationRestriction: { circle: { center: { latitude: center.lat, longitude: center.lng }, radius: radiusM } },
    },
    key,
    PLACE_FIELDS,
    fetcher,
  );
  return data.places ?? [];
}

/**
 * Merge several pools into one of at most `cap` restaurants, de-duplicated by
 * place id. `base` keeps its order and goes first; the `extra` lists are then
 * interleaved one restaurant at a time, so a cap cuts every cuisine equally
 * instead of dropping whichever query happened to come last.
 */
export function mergePools<T extends { id: string }>(
  base: readonly T[],
  extra: readonly (readonly T[])[],
  cap = POOL_TARGET,
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  const add = (r: T) => {
    if (out.length >= cap || seen.has(r.id)) return;
    seen.add(r.id);
    out.push(r);
  };
  base.forEach(add);
  const longest = Math.max(0, ...extra.map((list) => list.length));
  for (let i = 0; i < longest && out.length < cap; i++) for (const list of extra) if (i < list.length) add(list[i]);
  return out;
}

export type ResolvedPool =
  | {
      source: "places";
      location: string;
      center: LatLng;
      /** Every usable place nearby, including those the current engine has no cuisine for. */
      restaurants: Place[];
    }
  /** Local development only: the Yelp Open Dataset on disk (yelp-pool.ts). */
  | { source: "yelp"; location: string; center: LatLng; restaurants: Place[] }
  | {
      source: "seed";
      location: string | null;
      reason: string;
      /**
       * Why there are no real places. Only "no-location" and "no-key" mean the seed is what the
       * plan should use; the others mean a location was given but could not be searched, and the
       * seed (made-up places on the Stanford campus) would quietly put the plan somewhere else.
       */
      cause: SeedCause;
    };

export type SeedCause = "no-location" | "no-key" | "not-found" | "too-few" | "error";

/** Fewer usable places than this and the plan uses the seed instead. */
export const MIN_POOL = 5;

/**
 * The pool a plan STARTS with: the location geocoded (or the suggestion the person picked), then one general "restaurants nearby"
 * search. More is fetched once the group has said what it wants (pool-extend.ts, #101). Falls
 * back to the seed when there is no key, the place can't be found, or fewer than MIN_POOL
 * restaurants map cleanly.
 */
export async function resolvePool(
  location: string | null,
  key = process.env.GOOGLE_PLACES_API_KEY,
  fetcher: Fetcher = fetch,
  /** The place the person picked from the suggestions for `location`, when they picked one. */
  picked?: PickedPlace | null,
): Promise<ResolvedPool> {
  const where = location?.trim() || null;
  if (!where) return { source: "seed", location: null, reason: "no location given", cause: "no-location" };
  if (!key) return { source: "seed", location: where, reason: "no GOOGLE_PLACES_API_KEY", cause: "no-key" };
  try {
    const center = picked
      ? await placeLocation(picked.placeId, key, picked.sessionToken, fetcher)
      : await geocode(where, key, fetcher);
    if (!center) return { source: "seed", location: where, reason: "location not found", cause: "not-found" };
    const restaurants = toPlaces(await nearbyRestaurants(center, key, 5000, fetcher), center);
    const usable = restaurants.filter(hasLegacyCuisine).length;
    if (usable < MIN_POOL)
      return { source: "seed", location: where, reason: `only ${usable} usable places nearby`, cause: "too-few" };
    return { source: "places", location: where, center, restaurants };
  } catch (err) {
    return { source: "seed", location: where, reason: (err as Error).message, cause: "error" };
  }
}
