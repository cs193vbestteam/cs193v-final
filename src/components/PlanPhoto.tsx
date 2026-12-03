"use client";

import { useState } from "react";
import type { PlacePhoto } from "@/lib/restaurants";

/**
 * One photo of the place the plan settled on, beside its name. It comes through the app
 * (place-photo/route.ts), so the API key stays on the server. Under it, who took it and a way to
 * the photo on Google Maps, which is what Google asks of anyone showing its photos; a photo stored
 * before its own page was kept links to the place instead. A photo that cannot be had leaves
 * nothing behind.
 */
export function PlanPhoto({ photo, placeUrl }: { photo: PlacePhoto; placeUrl?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  const href = photo.source ?? placeUrl;
  const credit = `Photo: ${photo.by ?? "Google"}`;
  return (
    <figure className="plan-hero-photo" data-testid="plan-photo">
      {/* A plain image: next/image would fetch it again through the image optimizer, which is billed too. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`/place-photo?name=${encodeURIComponent(photo.name)}`}
        alt=""
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
      <figcaption>
        {href ? (
          <a href={href} target="_blank" rel="noopener noreferrer" className="link">
            {credit}
            <span className="sr-only"> (opens Google Maps in a new tab)</span>
          </a>
        ) : (
          credit
        )}
      </figcaption>
    </figure>
  );
}
