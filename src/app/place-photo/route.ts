import { placePhoto } from "@/lib/place-photo";
import { currentUser } from "@/lib/session";

/** One photo of a place, for someone signed in (lib/place-photo.ts). */
export async function GET(request: Request) {
  const user = await currentUser();
  return placePhoto(new URL(request.url).searchParams.get("name"), user?.id ?? null);
}
