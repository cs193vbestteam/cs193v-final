import "server-only";
import { PHOTO_NAME } from "./places";
import { hit, LIMITS, rateKey } from "./ratelimit";

/**
 * One photo of a place, for the list of options (PlanOptions.tsx), served at
 * `/place-photo?name=places/…/photos/…` (app/place-photo/route.ts).
 *
 * The browser never sees the Places API key. This asks Google for the photo's address on its own
 * image server (`skipHttpRedirect`) and sends the browser there; the image itself carries no key.
 * Each answer from Google is billed, so only someone signed in may ask, each person a limited
 * number of times, and the whole app no more in 30 days than Google's free allowance. The browser
 * keeps the redirect for a day, so opening the list again costs nothing.
 *
 * Anything that goes wrong is the same 404, and the list just leaves that photo out.
 */
const none = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

/** Wide enough for a sharp thumbnail on a phone's screen. */
export const PHOTO_WIDTH_PX = 480;

export async function placePhoto(
  name: string | null,
  userId: string | null,
  key = process.env.GOOGLE_PLACES_API_KEY,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!name || !PHOTO_NAME.test(name) || !key || !userId) return none();
  if (!(await hit(rateKey.photos(userId), LIMITS.photosPerUser)).allowed) return none();
  if (!(await hit(rateKey.photosApp(), LIMITS.photosPerApp)).allowed) return none();
  try {
    const res = await fetcher(
      `https://places.googleapis.com/v1/${name}/media?maxWidthPx=${PHOTO_WIDTH_PX}&skipHttpRedirect=true`,
      { headers: { "X-Goog-Api-Key": key }, signal: AbortSignal.timeout(8_000) },
    );
    if (!res.ok) return none();
    const { photoUri } = (await res.json()) as { photoUri?: string };
    // Only ever to Google's own image server.
    if (!photoUri || !/^https:\/\/[a-z0-9-]+\.googleusercontent\.com\//i.test(photoUri)) return none();
    return new Response(null, {
      status: 302,
      headers: { Location: photoUri, "Cache-Control": "private, max-age=86400" },
    });
  } catch {
    return none();
  }
}
