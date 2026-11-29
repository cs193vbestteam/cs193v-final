import { telLink, type ReserveInfo } from "@/lib/reserve";

/**
 * What a place offers beside its Google Maps page for booking a table (reserve.ts): its own
 * website and its phone number, each only when it exists. Or that it is walk-in only. The Maps
 * link itself is the tile's and the plan's own ("Open in Google Maps to reserve"), so it is not
 * repeated here. The same for everyone in the group: public facts about the place.
 *
 * No hooks, so it renders on the plan card (server) and inside the options window (client) alike.
 */
export function ReserveLinks({ info, className = "" }: { info: ReserveInfo; className?: string }) {
  if (info.status === "walk_in")
    return (
      <p className={`text-sm text-ink-3 ${className}`} data-testid="reserve">
        Walk-in only: Google says it takes no reservations.
      </p>
    );
  if (!info.website && !info.phone) return null;
  const tel = info.phone ? telLink(info.phone) : null;
  return (
    <div className={`flex flex-wrap items-baseline gap-x-3 text-sm text-ink-2 ${className}`} data-testid="reserve">
      <span>{info.status === "reservable" ? "Or book direct:" : "To ask about a table:"}</span>
      {info.website && (
        <a href={info.website} target="_blank" rel="noopener noreferrer" className="py-1 underline">
          Website
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      )}
      {info.phone &&
        (tel ? (
          <a href={tel} className="py-1 underline">
            {info.phone}
          </a>
        ) : (
          <span>{info.phone}</span>
        ))}
    </div>
  );
}

/** The words after "Open in Google Maps" for a place that takes reservations: Google's Reserve button is on that page. */
export const TO_RESERVE = " to reserve";
