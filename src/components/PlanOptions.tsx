"use client";

import { useLayoutEffect, useOptimistic, useRef, useState, useTransition } from "react";
import { pickOptionAction, voteOptionAction } from "@/app/actions";
import { byVotes, nextVote, NO_VOTES, withVote, type OptionVotes, type Vote } from "@/lib/option-votes";
import { MOTION_OK } from "@/lib/motion";
import { tripMiles, tripTime, type Trip } from "@/lib/trip";
import type { ReserveInfo } from "@/lib/reserve";
import type { PlacePhoto } from "@/lib/restaurants";
import { ReserveLinks, TO_RESERVE } from "./ReserveLinks";

/** One option on the shortlist, as the group may see it: public facts about the place and nothing about people. */
export type OptionTile = {
  key: string;
  name: string;
  /** When it starts, only where that is not the plan's own time: the same time on every tile says nothing. */
  when?: string;
  cuisine: string;
  pricePerPerson: number;
  travelMin?: number;
  /** The viewer's own trip there, how far and how long. Theirs alone: worked out for them on the server. */
  trip?: Trip;
  /** A few of the place's photos on Google. */
  photos?: PlacePhoto[];
  rating?: number;
  ratingCount?: number;
  address?: string;
  mapsUrl?: string;
  /** False when it is a stretch for someone. Left out for a group of two. */
  everyoneIn?: boolean;
  /** How to book a table there, or that it is walk-in only (reserve.ts). */
  reserve?: ReserveInfo;
};

/** What the list needs to let this viewer vote: which plan, and the counts and their own votes now. */
export type Voting = {
  eventId: string;
  inviteCode: string;
  votes: OptionVotes;
  /** The creator may make any option the plan ("Go with this"). */
  isCreator?: boolean;
};

const motionOk = () => typeof window !== "undefined" && window.matchMedia(MOTION_OK).matches;
/** The site's settling ease (--ease-out-expo in globals.css). */
const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";

/**
 * A like for one option, with how many members liked it. Never who: the count is all anyone is
 * sent. Pressed when the viewer liked it; pressing again takes the like back.
 */
function LikeButton({
  name,
  count,
  liked,
  busy,
  onLike,
}: {
  name: string;
  count: number;
  liked: boolean;
  busy: boolean;
  onLike: () => void;
}) {
  const icon = useRef<SVGSVGElement>(null);
  const press = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (motionOk()) {
      // A like pops the button and makes the heart beat; taking it back only dips the button.
      e.currentTarget.animate(
        liked
          ? [{ transform: "scale(1)" }, { transform: "scale(0.9)" }, { transform: "scale(1)" }]
          : [
              { transform: "scale(1)" },
              { transform: "scale(1.18)" },
              { transform: "scale(0.96)" },
              { transform: "scale(1)" },
            ],
        { duration: liked ? 220 : 420, easing: "ease-out" },
      );
      if (!liked)
        icon.current?.animate(
          [
            { transform: "scale(1)" },
            { transform: "scale(1.35)", offset: 0.3 },
            { transform: "scale(0.9)", offset: 0.6 },
            { transform: "scale(1)" },
          ],
          { duration: 520, easing: "ease-out" },
        );
    }
    onLike();
  };
  return (
    <button
      type="button"
      aria-pressed={liked}
      aria-label={`Like ${name}, ${count} so far`}
      disabled={busy}
      onClick={press}
      className={`flex min-h-9 min-w-12 shrink-0 items-center justify-center gap-1 rounded-lg border px-2 font-mono text-sm tabular-nums transition-colors disabled:cursor-wait ${liked ? "border-moss bg-moss text-surface" : "border-line-strong text-ink-2 hover:border-moss hover:text-moss"}`}
    >
      <svg
        ref={icon}
        aria-hidden
        viewBox="0 0 24 24"
        className="h-4 w-4"
        fill={liked ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {/* A heart. */}
        <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
      </svg>
      {count}
    </button>
  );
}

/**
 * The flag of the country a cuisine is named after, to scan the list by (#161). Only where the
 * cuisine names one country: "Mediterranean" or "restaurant" gets no flag rather than a wrong one.
 */
const FLAGS: [RegExp, string][] = [
  [/\bmexican\b/, "🇲🇽"],
  [/\bitalian\b/, "🇮🇹"],
  [/\bjapanese\b/, "🇯🇵"],
  [/\bkorean\b/, "🇰🇷"],
  [/\bchinese\b/, "🇨🇳"],
  [/\bthai\b/, "🇹🇭"],
  [/\bvietnamese\b/, "🇻🇳"],
  [/\bindian\b/, "🇮🇳"],
  [/\bamerican\b/, "🇺🇸"],
  [/\bfrench\b/, "🇫🇷"],
  [/\bgreek\b/, "🇬🇷"],
  [/\bspanish\b/, "🇪🇸"],
  [/\bturkish\b/, "🇹🇷"],
  [/\blebanese\b/, "🇱🇧"],
  [/\bbrazilian\b/, "🇧🇷"],
  [/\bindonesian\b/, "🇮🇩"],
];
function flagFor(kind: string): string | null {
  const words = kind.toLowerCase();
  return FLAGS.find(([pattern]) => pattern.test(words))?.[1] ?? null;
}

/**
 * A few photos of a place, side by side, with who took them, as Google asks. Each comes through
 * the app (place-photo/route.ts), so the API key stays on the server; a photo that cannot be had
 * is left out, and with none left the strip goes.
 */
function PlacePhotos({ photos }: { photos: PlacePhoto[] }) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const shown = photos.filter((p) => !failed.has(p.name));
  if (shown.length === 0) return null;
  const by = [...new Set(shown.flatMap((p) => (p.by ? [p.by] : [])))];
  return (
    <div className="mb-3">
      <div className="grid grid-cols-3 gap-1.5">
        {shown.map((p) => (
          // A plain image: next/image would fetch it again through the image optimizer, which is billed too.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={p.name}
            src={`/place-photo?name=${encodeURIComponent(p.name)}`}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            className="aspect-[4/3] w-full rounded-lg bg-paper-2 object-cover"
            onError={() => setFailed((was) => new Set(was).add(p.name))}
          />
        ))}
      </div>
      <p className="mt-1 truncate text-[0.6875rem] text-ink-3">
        Photos: Google{by.length ? ` · ${by.join(", ")}` : ""}
      </p>
    </div>
  );
}

/**
 * The plan as a pop-out: a button on the page, and a window listing every option on the shortlist,
 * one tile each. The window is a native <dialog>, so Escape and the backdrop close it and the page
 * behind it cannot be clicked while it is open.
 *
 * With `voting`, each member can like each option, and the list is ordered by likes, best fit for
 * the group first among equals. A like shows at once and is then saved; the page is
 * re-rendered with everyone's counts when the server has it.
 */
export function PlanOptions({
  tiles,
  sentence,
  voting,
  planKey,
}: {
  tiles: OptionTile[];
  sentence?: string;
  voting?: Voting;
  /** The option that is the plan now: the optimizer's pick, or the one the creator went with. */
  planKey?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [votes, showVote] = useOptimistic(
    voting?.votes ?? NO_VOTES,
    (state, { key, vote }: { key: string; vote: Vote | null }) => withVote(state, key, vote),
  );
  const [busy, startVote] = useTransition();
  const [picking, startPick] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Once the order has changed, tiles are moved, not brought in: `.rise` would start over on a moved node.
  const [reordered, setReordered] = useState(false);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const tops = useRef(new Map<string, number>());
  // FLIP: a tile whose place on the list changed slides from where it was to where it is now, and
  // one that climbs is lifted above the others while it passes them.
  useLayoutEffect(() => {
    const animate = motionOk();
    for (const [key, el] of rows.current) {
      // A closed dialog lays nothing out: forget where tiles were, so opening it moves nothing.
      if (el.offsetParent === null) {
        tops.current.delete(key);
        continue;
      }
      // offsetTop, not the box on screen: scrolling the list between renders is not a move.
      const top = el.offsetTop;
      const before = tops.current.get(key);
      tops.current.set(key, top);
      if (!animate || before === undefined) continue;
      const delta = before - top;
      if (Math.abs(delta) < 1) continue;
      const up = delta > 0;
      el.animate(
        up
          ? [
              { transform: `translateY(${delta}px) scale(1)`, boxShadow: "0 0 0 rgba(0,0,0,0)", zIndex: 1 },
              {
                transform: `translateY(${delta * 0.4}px) scale(1.02)`,
                boxShadow: "0 12px 28px rgba(0,0,0,0.12)",
                zIndex: 1,
                offset: 0.45,
              },
              { transform: "translateY(0) scale(1)", boxShadow: "0 0 0 rgba(0,0,0,0)", zIndex: 1 },
            ]
          : [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
        { duration: up ? 1000 : 850, easing: EASE_OUT },
      );
    }
  });
  /** Where every tile is now, so the next render can slide each from here (FLIP's "first"). */
  const measure = () => {
    for (const [key, el] of rows.current) if (el.offsetParent !== null) tops.current.set(key, el.offsetTop);
  };
  if (tiles.length === 0) return null;

  const pick = (key: string) => {
    if (!voting?.isCreator) return;
    setError(null);
    startPick(async () => {
      const res = await pickOptionAction(voting.eventId, voting.inviteCode, key);
      if (res.error) return setError(res.error);
      // Back to the page, where the plan card now shows the place they went with.
      dialog.current?.close();
      document.getElementById("plan")?.scrollIntoView({ behavior: motionOk() ? "smooth" : "auto", block: "start" });
    });
  };
  const like = (key: string) => {
    if (!voting) return;
    const next = nextVote(votes.mine[key], 1) === 1 ? 1 : null;
    setError(null);
    measure();
    setReordered(true);
    startVote(async () => {
      showVote({ key, vote: next });
      const res = await voteOptionAction(voting.eventId, voting.inviteCode, key, next);
      if (res.error) setError(res.error);
    });
  };
  // Each tile keeps where the optimizer put it (`fit`), so the best fit is still named after votes move it.
  const fitted = tiles.map((t, fit) => ({ ...t, fit }));
  // Ordered by likes alone: down votes are not offered, so none count.
  const likes = Object.fromEntries(Object.entries(votes.counts).map(([k, c]) => [k, { up: c.up, down: 0 }]));
  const ordered = voting ? byVotes(fitted, likes) : fitted;
  // The plan is the first tile unless told otherwise (results without a plan key, the demo).
  const current = planKey ?? tiles[0]?.key;
  // The option the group likes more than the plan, if one does: the creator's "Go with this" stands out on it.
  const leader =
    ordered[0] && ordered[0].key !== current && (likes[ordered[0].key]?.up ?? 0) > (likes[current]?.up ?? 0)
      ? ordered[0].key
      : null;
  return (
    <>
      {/* One of the outlined buttons beside a settled plan (ResultCard.tsx), all the same size. */}
      <button
        type="button"
        className="btn-ghost btn-sm mt-3 w-full"
        onClick={() => {
          dialog.current?.showModal();
          measure();
        }}
      >
        {tiles.length === 1 ? "See the plan" : `See all ${tiles.length} options`}
      </button>
      <dialog
        ref={dialog}
        aria-label="The plan"
        className="m-auto w-[min(34rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-0 text-ink backdrop:bg-ink/40"
        // A click on the backdrop lands on the dialog element itself; one inside lands on a child.
        onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}
      >
        <div className="max-h-[85vh] overflow-y-auto p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="font-serif text-2xl leading-tight">The plan</div>
              <p className="mt-1 text-sm text-ink-2">
                {tiles.length === 1
                  ? "One place works for the group."
                  : `${tiles.length} places that work for the group, best fit first.`}
              </p>
            </div>
            <button type="button" className="btn-ghost btn-sm shrink-0" onClick={() => dialog.current?.close()}>
              Close
            </button>
          </div>
          {error && (
            <p role="alert" className="mt-3 text-sm text-seal-ink">
              {error}
            </p>
          )}
          <ol className="mt-4 space-y-3">
            {ordered.map((t, i) => (
              <li
                key={t.key}
                ref={(el) => {
                  if (el) rows.current.set(t.key, el);
                  else rows.current.delete(t.key);
                }}
                className={`rounded-xl border p-4 relative transition-colors duration-500 ${t.key === current ? "border-moss/30 bg-moss-soft" : "border-line bg-surface"} ${reordered ? "" : "rise"}`}
                style={{ "--d": `${i * 0.06}s` } as React.CSSProperties}
              >
                {t.photos?.length ? <PlacePhotos photos={t.photos} /> : null}
                <div className="flex items-start gap-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-3">
                      <div className="font-mono text-[0.75rem] uppercase tracking-wider text-ink-3">
                        {`${i + 1}${t.fit === 0 ? " · Best fit" : t.key === current ? " · The plan" : ""}`}
                      </div>
                      {t.everyoneIn === true && (
                        <div className="font-mono text-[0.75rem] uppercase tracking-wider text-moss">
                          Everyone&apos;s in
                        </div>
                      )}
                      {t.everyoneIn === false && (
                        <div className="font-mono text-[0.75rem] uppercase tracking-wider text-amber-ink">
                          A stretch for some
                        </div>
                      )}
                    </div>
                    <div className="mt-0.5 font-serif text-2xl leading-tight">{t.name}</div>
                    {/* One fact to a chip, so the eye can run down a column of times or of costs. */}
                    <ul className="mt-2 flex flex-wrap gap-1.5">
                      {t.when && <li className="option-fact">{t.when.split(" · ").pop()}</li>}
                      {t.trip ? (
                        // This viewer's own trip: nobody else is sent it.
                        <li className="option-fact">
                          {tripMiles(t.trip)} · {tripTime(t.trip)}
                        </li>
                      ) : (
                        t.travelMin !== undefined && <li className="option-fact">{t.travelMin} min away</li>
                      )}
                      <li className="option-fact">~${t.pricePerPerson}/person</li>
                      <li className="option-fact">
                        {flagFor(t.cuisine) && (
                          <span aria-hidden className="mr-1">
                            {flagFor(t.cuisine)}
                          </span>
                        )}
                        {t.cuisine}
                      </li>
                      {t.rating !== undefined && (
                        <li className="option-fact">
                          ★ {t.rating.toFixed(1)}
                          {t.ratingCount ? ` (${t.ratingCount.toLocaleString("en-US")})` : ""}
                          <span className="sr-only"> on Google</span>
                        </li>
                      )}
                    </ul>
                    {(t.address || (t.mapsUrl && /^https:\/\//.test(t.mapsUrl))) && (
                      <div className="mt-2 flex flex-wrap items-baseline gap-x-3 text-sm text-ink-2">
                        {t.address && <span>{t.address}</span>}
                        {t.mapsUrl && /^https:\/\//.test(t.mapsUrl) && (
                          // Where Google's own "Reserve a table" button is, for a place that takes reservations.
                          <span>
                            <a href={t.mapsUrl} target="_blank" rel="noopener noreferrer" className="py-1 underline">
                              Open in Google Maps
                            </a>
                            {t.reserve?.status === "reservable" && TO_RESERVE}
                          </span>
                        )}
                      </div>
                    )}
                    {t.reserve && <ReserveLinks info={t.reserve} className="mt-1" />}
                    {voting?.isCreator && t.key !== current && (
                      <button
                        type="button"
                        disabled={picking}
                        onClick={() => pick(t.key)}
                        className={`${t.key === leader ? "btn" : "btn-ghost"} btn-sm mt-3 disabled:cursor-wait`}
                      >
                        Go with this
                      </button>
                    )}
                  </div>
                  {voting && (
                    <LikeButton
                      name={t.name}
                      count={votes.counts[t.key]?.up ?? 0}
                      liked={votes.mine[t.key] === 1}
                      busy={busy}
                      onLike={() => like(t.key)}
                    />
                  )}
                </div>
                {t.fit === 0 && sentence && <p className="mt-2 text-sm italic text-ink-2">{sentence}</p>}
              </li>
            ))}
          </ol>
        </div>
      </dialog>
    </>
  );
}
