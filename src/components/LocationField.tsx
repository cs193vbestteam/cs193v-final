"use client";

import { useEffect, useId, useRef, useState } from "react";
import { suggestLocationsAction } from "@/app/actions";
import type { LocationSuggestion } from "@/lib/places";

/** A new autocomplete session: URL-safe and 32 characters, within Google's 36. */
const newSession = () => crypto.randomUUID().replace(/-/g, "");

/**
 * The plan's location, with Google's suggestions as it is typed, like the search box of a map.
 * Picking one sends its place id with the form, so the plan is searched exactly there (#329).
 * Typing on after a pick drops it. Free text still works: it is looked up when the plan is made.
 */
export function LocationField({
  value,
  onChange,
  suggest,
  required,
}: {
  value: string;
  onChange: (text: string) => void;
  /** Whether suggestions can be had here (a Google Places key). Without it this is a plain field. */
  suggest: boolean;
  required: boolean;
}) {
  const listId = useId();
  const [picked, setPicked] = useState<(LocationSuggestion & { session: string }) | null>(null);
  const [options, setOptions] = useState<LocationSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // One autocomplete session from the first keystroke to the plan being made with the pick.
  const session = useRef("");
  const asked = useRef(0);

  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  /** Ask for suggestions once typing pauses: each request is billed. */
  const lookUp = (typed: string) => {
    clearTimeout(timer.current);
    const ask = ++asked.current;
    const text = typed.trim();
    if (!suggest || text.length < 2) {
      setOptions([]);
      return;
    }
    timer.current = setTimeout(async () => {
      session.current ||= newSession();
      const found = await suggestLocationsAction(text, session.current).catch(() => []);
      if (ask !== asked.current) return; // a later keystroke has its own answer coming
      setOptions(found);
      setActive(-1);
    }, 250);
  };

  const choose = (s: LocationSuggestion) => {
    setPicked({ ...s, session: session.current });
    onChange(s.label);
    setOpen(false);
    setOptions([]);
    clearTimeout(timer.current);
    asked.current++;
  };
  const showing = open && options.length > 0;

  return (
    <div className="relative">
      <input
        id="plan-location"
        className="input"
        name="location"
        placeholder="e.g. Japantown, San Francisco"
        maxLength={120}
        autoComplete="off"
        value={value}
        required={required}
        role={suggest ? "combobox" : undefined}
        aria-autocomplete={suggest ? "list" : undefined}
        aria-expanded={suggest ? showing : undefined}
        aria-controls={suggest ? listId : undefined}
        aria-activedescendant={showing && active >= 0 ? `${listId}-${active}` : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          // A new search after a pick is a new session, as Google bills it.
          if (picked) session.current = "";
          setPicked(null);
          setOpen(true);
          lookUp(e.target.value);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (!showing) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const n = options.length;
            setActive((i) => (e.key === "ArrowDown" ? (i + 1) % n : i <= 0 ? n - 1 : i - 1));
          } else if (e.key === "Enter" && active >= 0 && active < options.length) {
            e.preventDefault();
            choose(options[active]);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      />
      {picked && <input type="hidden" name="placeId" value={picked.placeId} />}
      {picked && <input type="hidden" name="placeSession" value={picked.session} />}
      {suggest && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Suggested places"
          hidden={!showing}
          className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-2xl border border-line-strong bg-surface py-1 shadow-lg"
        >
          {options.map((s, i) => (
            <li
              key={s.placeId}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={`cursor-pointer px-4 py-2 text-sm ${i === active ? "bg-paper-2" : ""}`}
              // Before the input's blur closes the list.
              onMouseDown={(e) => {
                e.preventDefault();
                choose(s);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span className="text-ink">{s.main}</span>
              {s.secondary && <span className="ml-2 text-ink-3">{s.secondary}</span>}
            </li>
          ))}
        </ul>
      )}
      {picked && (
        <p className="mt-1.5 text-xs text-ink-3" aria-live="polite">
          Location confirmed on the map.
        </p>
      )}
    </div>
  );
}
