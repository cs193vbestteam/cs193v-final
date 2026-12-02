"use client";

import { useState, useTransition } from "react";
import { removeMemberAction, resetInviteAction, setMaxMembersAction } from "@/app/actions";
import { ConfirmAction } from "@/components/DangerActions";

type Props = {
  eventId: string;
  inviteCode: string;
  /** Everyone in the plan except the creator. */
  others: { userId: string; displayName: string }[];
  /** How many people are in the plan now, the creator included. */
  joined: number;
  /** The creator's limit, or null for none. */
  maxMembers: number | null;
  /** The lowest limit a creator may set, and the most any plan takes. */
  minLimit: number;
  cap: number;
};

/**
 * What only the plan's creator sees. An invite link gets forwarded, so the creator can take
 * someone out, replace the link (#119), and limit how many people can join. Starting a plan asks
 * for no limit (#337); the creator can set one here once the plan exists.
 */
export function CreatorControls({ eventId, inviteCode, others, joined, maxMembers, minLimit, cap }: Props) {
  return (
    <div className="space-y-3">
      <GroupLimit
        eventId={eventId}
        inviteCode={inviteCode}
        joined={joined}
        maxMembers={maxMembers}
        minLimit={minLimit}
        cap={cap}
      />
      <details className="group">
        <summary className="link w-fit cursor-pointer list-none text-sm text-ink-2 [&::-webkit-details-marker]:hidden">
          Manage people and the invite link
        </summary>
        <div className="mt-3 space-y-4">
          <ConfirmAction
            label="Replace the invite link"
            title="Replace the invite link?"
            consequences={[
              "The link you shared stops working, for everyone who has it",
              "People already in the plan stay in it",
              "You will need to send the new link to anyone who has not joined yet",
            ]}
            confirmLabel="Replace link"
            action={() => resetInviteAction(eventId, inviteCode)}
          />

          {others.length > 0 && (
            <div>
              <p className="label">Remove someone</p>
              <ul className="mt-1 space-y-1.5">
                {others.map((m) => (
                  <li key={m.userId}>
                    <ConfirmAction
                      label={`Remove ${m.displayName}`}
                      title={`Remove ${m.displayName} from this plan?`}
                      consequences={[
                        `${m.displayName}'s private chat and constraints for this plan`,
                        "The current result, if there is one: the group will need to find a plan again",
                        "They can join again with the invite link, unless you replace it",
                      ]}
                      confirmLabel={`Remove ${m.displayName}`}
                      action={() => removeMemberAction(eventId, inviteCode, m.userId)}
                    />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

/** The creator's limit on how many people can join: none, or a number from what fits now up to the cap. */
function GroupLimit({ eventId, inviteCode, joined, maxMembers, minLimit, cap }: Omit<Props, "others">) {
  const [limit, setLimit] = useState<number | null>(maxMembers);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [pending, start] = useTransition();
  const lowest = Math.max(minLimit, joined);
  const choices = Array.from({ length: Math.max(0, cap - lowest + 1) }, (_, i) => lowest + i);

  return (
    <details className="group">
      <summary className="link w-fit cursor-pointer list-none text-sm text-ink-2 [&::-webkit-details-marker]:hidden">
        Set a group size limit
      </summary>
      <form
        className="mt-3 space-y-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            const res = await setMaxMembersAction(eventId, inviteCode, limit);
            setNote(
              res.error
                ? { text: res.error, error: true }
                : {
                    text: limit
                      ? `At most ${limit} people can join this plan.`
                      : `No limit: anyone with the link can join, up to ${cap} people.`,
                    error: false,
                  },
            );
          });
        }}
      >
        <label htmlFor="plan-limit" className="label">
          Group size limit
        </label>
        <div className="flex items-center gap-2">
          <select
            id="plan-limit"
            className="input !w-auto"
            value={limit ?? ""}
            onChange={(e) => {
              setLimit(e.target.value ? Number(e.target.value) : null);
              setNote(null);
            }}
          >
            <option value="">No limit</option>
            {choices.map((n) => (
              <option key={n} value={n}>
                {n} people
              </option>
            ))}
          </select>
          <button className="btn-ghost btn-sm" disabled={pending || limit === maxMembers}>
            {pending ? "Saving…" : "Save"}
          </button>
        </div>
        <p className="text-xs text-ink-3">
          {maxMembers
            ? `${joined} of ${maxMembers} places taken, you included.`
            : `${joined} in the plan, you included.`}
        </p>
        {note && (
          <p role={note.error ? "alert" : "status"} className={`text-sm ${note.error ? "text-seal-ink" : "text-moss"}`}>
            {note.text}
          </p>
        )}
      </form>
    </details>
  );
}
