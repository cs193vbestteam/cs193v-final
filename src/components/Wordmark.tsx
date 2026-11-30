import Link from "next/link";

/**
 * The Settle wordmark: a serif italic with the seal-coloured full stop. It leads to the first
 * page; for someone signed in, "/" is their plans, so theirs leads to /welcome.
 */
export function Wordmark({ className = "", signedIn = false }: { className?: string; signedIn?: boolean }) {
  return (
    <Link
      href={signedIn ? "/welcome" : "/"}
      aria-label="Settle home"
      className={`group inline-flex items-baseline gap-0.5 ${className}`}
    >
      <span className="font-serif text-[1.65rem] italic leading-none tracking-tight text-ink">Settle</span>
      <span
        aria-hidden
        className="mb-[1px] inline-block h-[0.42rem] w-[0.42rem] rounded-full bg-seal transition-transform duration-500 ease-out group-hover:scale-150"
      />
    </Link>
  );
}
