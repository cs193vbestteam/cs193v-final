"use client";

import { LocationField } from "@/components/LocationField";
import { useActionState, useState } from "react";
import { createEventAction } from "@/app/actions";
import { formatPlanDate } from "@/lib/plan-date";

/** `minDate` and `maxDate` (YYYY-MM-DD) come from the server, which checks the date again on submit. */
export function CreateEventForm({
  minDate,
  maxDate,
  realPlaces,
  suggest = false,
}: {
  minDate: string;
  maxDate: string;
  /** Whether a plan with a location gets real restaurants here. Decides what the form promises. */
  realPlaces: boolean;
  /** Whether Google can suggest places as the location is typed. */
  suggest?: boolean;
}) {
  const [state, action, pending] = useActionState(createEventAction, {});
  // Held here because the ticket beside the form shows them as they are typed, and because
  // React clears a form's own values after its action: a refused plan would lose everything.
  const [title, setTitle] = useState("");
  const [location, setLocation] = useState("");
  const [date, setDate] = useState(minDate);

  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date);

  return (
    <form action={action} className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-center lg:gap-10">
      <div className="space-y-6">
        <div>
          <label htmlFor="plan-title" className="label">
            Plan name
          </label>
          <input
            id="plan-title"
            className="input sm:text-base"
            name="title"
            placeholder="Saturday dinner with the crew"
            required
            maxLength={80}
            autoComplete="off"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        <div>
          <label htmlFor="plan-date" className="label">
            Date
          </label>
          <input
            id="plan-date"
            className="input sm:w-[11rem]"
            type="date"
            name="date"
            required
            min={minDate}
            max={maxDate}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>

        <div>
          <label htmlFor="plan-location" className="label">
            Near where{realPlaces ? "" : " (optional)"}
          </label>
          <LocationField value={location} onChange={setLocation} suggest={suggest} required={realPlaces} />
        </div>

        <div>
          <label htmlFor="plan-decide" className="label">
            Settle the plan
          </label>
          <select id="plan-decide" name="decideAfter" defaultValue="0" className="input">
            <option value="0">When I say so</option>
            <option value="30">In 30 minutes</option>
            <option value="60">In 1 hour</option>
            <option value="180">In 3 hours</option>
            <option value="1440">In 24 hours</option>
          </select>
        </div>

        {state.error && (
          <p role="alert" className="text-sm text-seal-ink">
            {state.error}
          </p>
        )}
      </div>

      {/* The plan as it will look, filled in as they type. A picture of the fields, so it is hidden from screen readers. */}
      <div className="mx-auto flex w-full max-w-[25rem] flex-col gap-5 lg:max-w-none">
        <div aria-hidden className="plan-ticket" data-tilt>
          <div className="plan-ticket-main">
            <p className="plan-ticket-eyebrow">Settle · your plan</p>
            <p className={`plan-ticket-title ${title.trim() ? "" : "opacity-45"}`}>{title.trim() || "Name it…"}</p>
            <dl className="plan-ticket-facts">
              <div>
                <dt>When</dt>
                <dd>{validDate ? formatPlanDate(date) : "Pick a day"}</dd>
              </div>
              <div>
                <dt>Where</dt>
                <dd>{location.trim() || "Add a place…"}</dd>
              </div>
            </dl>
          </div>
          <div className="plan-ticket-stub">
            {/* The six-digit code the plan gets once it is made. No size: a plan has no limit to choose (#337). */}
            <p className="plan-ticket-eyebrow">Code</p>
            <p className="mt-2 font-mono text-sm tracking-normal text-seal-bright">••• •••</p>
          </div>
        </div>
        <button className="btn btn-lg w-full" disabled={pending}>
          {pending ? "Creating…" : "Start a plan"}
          {!pending && <Arrow />}
        </button>
      </div>
    </form>
  );
}

function Arrow() {
  return (
    <svg aria-hidden width="14" height="14" viewBox="0 0 16 16" fill="none" className="-mr-1">
      <path
        d="M3 8h9M8.5 3.5 13 8l-4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
