"use client";

import { removeMemberAction, resetInviteAction } from "@/app/actions";
import { ConfirmAction } from "@/components/DangerActions";

type Props = {
  eventId: string;
  inviteCode: string;
  /** Everyone in the plan except the creator. */
  others: { userId: string; displayName: string }[];
};

/**
 * What only the plan's creator sees. An invite link gets forwarded, so the creator can take
 * someone out and replace the link (#119). How many people fit is not a choice (#337).
 */
export function CreatorControls({ eventId, inviteCode, others }: Props) {
  return (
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
  );
}
