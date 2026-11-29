"use client";

import { useRef } from "react";

/**
 * "Add to calendar" on a settled plan: one button that opens a small window with the calendars
 * to choose from. Apple gets a calendar file (calendar.ics/route.ts), which Outlook and most
 * other calendars open too; Google gets its own "new event" form, filled in, because Google
 * Calendar on the web cannot add an event from a file in one step.
 *
 * Both are plain links to what every member of the plan already sees. The window is a native
 * <dialog>, like the plan's other windows: Escape and the backdrop close it.
 */
export function AddToCalendar({ fileUrl, googleUrl }: { fileUrl: string; googleUrl: string | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = () => dialog.current?.close();
  return (
    <>
      <button type="button" className="btn-ghost btn-sm mt-3 w-full" onClick={() => dialog.current?.showModal()}>
        Add to calendar
      </button>
      <dialog
        ref={dialog}
        aria-label="Add to calendar"
        className="m-auto w-[min(24rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-0 text-ink backdrop:bg-ink/40"
        // A click on the backdrop lands on the dialog element itself; one inside lands on a child.
        onClick={(e) => e.target === e.currentTarget && close()}
      >
        <div className="p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="font-serif text-2xl leading-tight">Add to calendar</div>
            <button type="button" className="btn-ghost btn-sm shrink-0" onClick={close}>
              Close
            </button>
          </div>
          <div className="mt-4 grid gap-2">
            {/* Chosen: the window has done its job, whichever way the calendar opens. */}
            <a className="btn w-full" href={fileUrl} download onClick={close}>
              Apple Calendar
            </a>
            {googleUrl && (
              <a
                className="btn-ghost w-full"
                href={googleUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={close}
              >
                Google Calendar
              </a>
            )}
          </div>
          <p className="mt-3 text-center text-xs text-ink-3">
            Outlook and other calendars: choose Apple Calendar and open the file.
          </p>
        </div>
      </dialog>
    </>
  );
}
