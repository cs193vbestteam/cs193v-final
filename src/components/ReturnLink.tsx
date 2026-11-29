import Link from "next/link";

/**
 * The way back from a page, under the wordmark where it is looked for (#299). Every page a person
 * goes into has one, in the same place, so it never has to be hunted for.
 *
 * `label` is what a screen reader hears: the word "Return" alone does not say where to.
 */
export function ReturnLink({
  href = "/",
  label,
  className = "mb-4",
}: {
  href?: string;
  label: string;
  className?: string;
}) {
  return (
    <div className={`rise ${className}`}>
      <Link href={href} className="btn-ghost btn-sm" aria-label={label}>
        <span aria-hidden>←</span> Return
      </Link>
    </div>
  );
}
