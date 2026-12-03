import { beforeEach, describe, expect, it } from "vitest";
import { resetDbForTests } from "@/lib/db";
import { placePhoto } from "@/lib/place-photo";
import { MAX_PHOTOS, PLACE_FIELDS, photosOf, toPlace } from "@/lib/places";
import { hit, LIMITS, rateKey } from "@/lib/ratelimit";

/** A place's photos on the list of options: a few kept from the search, each fetched through the app. */

const NAME = "places/ChIJabcdefghij/photos/AUc7tXVabcdefghij";
const GOOGLE_IMAGE = "https://lh3.googleusercontent.com/place-photos/abc=s480";

function google(photoUri: string | undefined = GOOGLE_IMAGE, ok = true) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(ok ? { name: NAME, photoUri } : { error: {} }), { status: ok ? 200 : 403 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe("photos kept from a search", () => {
  it("keeps a photo's page on Google Maps, and nothing that is not Google's", () => {
    const source = "https://www.google.com/maps/place//data=!3m4!1e2!3m2!1sAUc7tXV!2e10";
    expect(photosOf({ id: "x", photos: [{ name: NAME, googleMapsUri: source }] })).toEqual([{ name: NAME, source }]);
    for (const bad of ["https://evil.example/maps/x", "javascript:alert(1)", "http://www.google.com/maps/x"])
      expect(photosOf({ id: "x", photos: [{ name: NAME, googleMapsUri: bad }] })).toEqual([{ name: NAME }]);
  });

  it("asks for them, and keeps the first few with who took each one", () => {
    expect(PLACE_FIELDS).toContain("places.photos");
    const photos = Array.from({ length: 6 }, (_, i) => ({
      name: `${NAME}${i}`,
      authorAttributions: [{ displayName: `Taker ${i}` }],
    }));
    expect(photosOf({ id: "x", photos })).toEqual(
      photos.slice(0, MAX_PHOTOS).map((p, i) => ({ name: p.name, by: `Taker ${i}` })),
    );
  });

  it("drops a name that is not a photo's and an attribution that is not a plain name", () => {
    expect(
      photosOf({ id: "x", photos: [{ name: "https://evil.example/x" }, { name: NAME, authorAttributions: [{}] }] }),
    ).toEqual([{ name: NAME }]);
  });

  it("puts them on the place", () => {
    const place = toPlace(
      {
        id: "p1",
        displayName: { text: "Rangoon Ruby" },
        primaryType: "burmese_restaurant",
        types: ["burmese_restaurant", "restaurant"],
        location: { latitude: 37.44, longitude: -122.16 },
        photos: [{ name: NAME }],
      },
      { lat: 37.44, lng: -122.16 },
    );
    expect(place?.photos).toEqual([{ name: NAME }]);
  });
});

describe("a photo through the app", () => {
  beforeEach(async () => {
    await resetDbForTests();
  });

  it("sends the browser to Google's image, with the key only on the server's request", async () => {
    const { fetcher, calls } = google();
    const res = await placePhoto(NAME, "user-1", "SECRET", fetcher);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(GOOGLE_IMAGE);
    expect(res.headers.get("Location")).not.toContain("SECRET");
    expect(calls[0].url).toBe(`https://places.googleapis.com/v1/${NAME}/media?maxWidthPx=480&skipHttpRedirect=true`);
    expect(calls[0].headers["X-Goog-Api-Key"]).toBe("SECRET");
  });

  it("is nothing for someone signed out, a bad name, no key, or an answer that is not Google's image", async () => {
    const { fetcher, calls } = google();
    expect((await placePhoto(NAME, null, "SECRET", fetcher)).status).toBe(404);
    expect((await placePhoto("places/x/../../v1/places:searchText", "u", "SECRET", fetcher)).status).toBe(404);
    expect((await placePhoto(NAME, "u", undefined, fetcher)).status).toBe(404);
    expect(calls).toHaveLength(0);
    expect((await placePhoto(NAME, "u", "SECRET", google("https://evil.example/x.jpg").fetcher)).status).toBe(404);
    expect((await placePhoto(NAME, "u", "SECRET", google(undefined, false).fetcher)).status).toBe(404);
  });

  it("stops once the app has used its month of photos, before asking Google", async () => {
    for (let i = 0; i < LIMITS.photosPerApp.max; i++) await hit(rateKey.photosApp(), LIMITS.photosPerApp);
    const { fetcher, calls } = google();
    expect((await placePhoto(NAME, "user-2", "SECRET", fetcher)).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});
