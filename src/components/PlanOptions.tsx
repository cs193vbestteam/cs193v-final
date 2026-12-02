"use client";

import { useOptimistic, useRef, useState, useTransition } from "react";
import { voteOptionAction } from "@/app/actions";
import { byVotes, nextVote, NO_VOTES, withVote, type OptionVotes, type Vote, type VoteCount } from "@/lib/option-votes";
import type { ReserveInfo } from "@/lib/reserve";
import { ReserveLinks, TO_RESERVE } from "./ReserveLinks";

/** One option on the shortlist, as the group may see it: public facts about the place and nothing about people. */
export type OptionTile = {
  key: string;
  name: string;
  when: string;
  cuisine: string;
  pricePerPerson: number;
  travelMin?: number;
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
export type Voting = { eventId: string; inviteCode: string; votes: OptionVotes };

function Arrow({ up }: { up: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d={up ? "M3.5 10 8 5.5l4.5 4.5" : "M3.5 6 8 10.5 12.5 6"} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Up and down for one option, each with how many members pressed it. Never who: the counts are all
 * anyone is sent. The viewer's own vote is the pressed button.
 */
function VoteButtons({
  name,
  count,
  mine,
  busy,
  onVote,
}: {
  name: string;
  count: VoteCount | undefined;
  mine: Vote | undefined;
  busy: boolean;
  onVote: (pressed: Vote) => void;
}) {
  const base =
    "flex min-h-9 min-w-12 items-center justify-center gap-1 rounded-lg border px-2 font-mono text-sm tabular-nums transition-colors disabled:cursor-wait";
  return (
    <div className="flex shrink-0 flex-col gap-1.5" role="group" aria-label={`Votes for ${name}`}>
      <button
        type="button"
        aria-pressed={mine === 1}
        aria-label={`Vote ${name} up, ${count?.up ?? 0} so far`}
        disabled={busy}
        onClick={() => onVote(1)}
        className={`${base} ${mine === 1 ? "border-moss bg-moss text-surface" : "border-line-strong text-ink-2 hover:border-moss hover:text-moss"}`}
      >
        <Arrow up />
        {count?.up ?? 0}
      </button>
      <button
        type="button"
        aria-pressed={mine === -1}
        aria-label={`Vote ${name} down, ${count?.down ?? 0} so far`}
        disabled={busy}
        onClick={() => onVote(-1)}
        className={`${base} ${mine === -1 ? "border-seal-ink bg-seal-ink text-surface" : "border-line-strong text-ink-2 hover:border-seal-ink hover:text-seal-ink"}`}
      >
        <Arrow up={false} />
        {count?.down ?? 0}
      </button>
    </div>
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
 * The plan as a pop-out: a button on the page, and a window listing every option on the shortlist,
 * one tile each. The window is a native <dialog>, so Escape and the backdrop close it and the page
 * behind it cannot be clicked while it is open.
 *
 * With `voting`, each member can vote each option up or down, and the list is ordered by net votes,
 * best fit for the group first among equals. A vote shows at once and is then saved; the page is
 * re-rendered with everyone's counts when the server has it.
 */
export function PlanOptions({ tiles, sentence, voting }: { tiles: OptionTile[]; sentence?: string; voting?: Voting }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [votes, showVote] = useOptimistic(
    voting?.votes ?? NO_VOTES,
    (state, { key, vote }: { key: string; vote: Vote | null }) => withVote(state, key, vote),
  );
  const [busy, startVote] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (tiles.length === 0) return null;

  const vote = (key: string, pressed: Vote) => {
    if (!voting) return;
    const next = nextVote(votes.mine[key], pressed);
    setError(null);
    startVote(async () => {
      showVote({ key, vote: next });
      const res = await voteOptionAction(voting.eventId, voting.inviteCode, key, next);
      if (res.error) setError(res.error);
    });
  };
  // Each tile keeps where the optimizer put it (`fit`), so the best fit is still named after votes move it.
  const fitted = tiles.map((t, fit) => ({ ...t, fit }));
  const ordered = voting ? byVotes(fitted, votes.counts) : fitted;
  const anyVotes = Object.values(votes.counts).some((c) => c.up + c.down > 0);
  return (
    <>
      {/* One of the outlined buttons beside a settled plan (ResultCard.tsx), all the same size. */}
      <button type="button" className="btn-ghost btn-sm mt-3 w-full" onClick={() => dialog.current?.showModal()}>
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
                  : `${tiles.length} places that work for the group, ${anyVotes ? "most votes first" : "best fit first"}.`}
              </p>
              {voting && (
                <p className="mt-1 text-xs text-ink-3">
                  Vote each place up or down. Everyone sees the counts, never who voted.
                </p>
              )}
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
                className={`rounded-xl border p-4 ${i === 0 ? "border-moss/30 bg-moss-soft" : "border-line"} rise`}
                style={{ "--d": `${i * 0.06}s` } as React.CSSProperties}
              >
                <div className="flex items-start gap-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-3">
                      <div className="font-mono text-[0.75rem] uppercase tracking-wider text-ink-3">
                        {t.fit === 0 ? `${i + 1} · Best fit` : `${i + 1}`}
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
                      <li className="option-fact">{t.when.split(" · ").pop()}</li>
                      <li className="option-fact">~${t.pricePerPerson}/person</li>
                      {t.travelMin !== undefined && <li className="option-fact">{t.travelMin} min away</li>}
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
                  </div>
                  {voting && (
                    <VoteButtons
                      name={t.name}
                      count={votes.counts[t.key]}
                      mine={votes.mine[t.key]}
                      busy={busy}
                      onVote={(pressed) => vote(t.key, pressed)}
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
