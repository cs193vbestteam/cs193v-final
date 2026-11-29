"use client";

import { useRef } from "react";

/**
 * One of the buttons beside a settled plan, and the small window it opens: "Reserve", "Route".
 * The plan has four such buttons, one for each thing a person does with it (book a table, get
 * there, share it, see the other places), so the column stays the same length whatever a plan
 * has to offer; what is on offer is inside the window.
 *
 * A native <dialog>, like the plan's other windows: Escape and the backdrop close it, and so
 * does following one of its links, since that was what it was opened for.
 */
export function ActionWindow({
  label,
  testId,
  children,
}: {
  /** The button's words, and the window's heading. */
  label: string;
  testId?: string;
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = () => dialog.current?.close();
  return (
    <>
      <button
        type="button"
        className="btn-ghost btn-sm mt-3 w-full"
        data-testid={testId}
        onClick={() => dialog.current?.showModal()}
      >
        {label}
      </button>
      <dialog
        ref={dialog}
        aria-label={label}
        className="m-auto w-[min(24rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-0 text-ink backdrop:bg-ink/40"
        // A click on the backdrop lands on the dialog element itself; one on a link inside has done its job.
        onClick={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).closest("a")) close();
        }}
      >
        <div className="p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="font-serif text-2xl leading-tight">{label}</div>
            <button type="button" className="btn-ghost btn-sm shrink-0" onClick={close}>
              Close
            </button>
          </div>
          <div className="mt-3 text-sm text-ink-2">{children}</div>
        </div>
      </dialog>
    </>
  );
}

/** A link in such a window, as a button: the first one filled, the rest outlined. Opens outside this page. */
export function WindowLink({
  href,
  primary = false,
  download = false,
  children,
}: {
  href: string;
  primary?: boolean;
  /** A file to save (the calendar file) or a number to dial stays in this tab. */
  download?: boolean;
  children: React.ReactNode;
}) {
  const here = download || href.startsWith("tel:");
  return (
    <a
      className={`${primary ? "btn" : "btn-ghost"} w-full`}
      href={href}
      {...(download ? { download: true } : {})}
      {...(here ? {} : { target: "_blank", rel: "noopener noreferrer" })}
    >
      {children}
      {!here && <span className="sr-only"> (opens in a new tab)</span>}
    </a>
  );
}
