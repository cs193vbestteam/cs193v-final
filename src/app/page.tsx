import { cookies } from "next/headers";
import Link from "next/link";
import { CreateEventForm } from "@/components/CreateEventForm";
import { Landing } from "@/components/Landing";
import { Opening } from "@/components/Opening";
import { DEFAULT_PLAN_SIZE, MAX_PLAN_SIZE, MIN_PLAN_SIZE, listMyEvents } from "@/lib/events";
import { OPENING_COOKIE } from "@/lib/opening";
import { formatPlanDate, latestPlanDate, todayPacific } from "@/lib/plan-date";
import { currentUser } from "@/lib/session";
import { yelpDatasetDir } from "@/lib/yelp-pool";

export default async function Home({ searchParams }: { searchParams: Promise<{ opening?: string }> }) {
  const user = await currentUser();
  if (!user) {
    // The opening plays once per browser session: after that the cookie is there and it is left out.
    // `/?opening` plays it again, for showing it to someone.
    const again = (await searchParams).opening !== undefined;
    const seen = !again && (await cookies()).has(OPENING_COOKIE);
    return (
      <>
        {!seen && <Opening />}
        <Landing />
      </>
    );
  }
  const events = await listMyEvents(user.id);
  const open = events.filter((e) => !e.decided || e.stuck).length;
  // Whether a plan can get real restaurants here decides what the form promises.
  const realPlaces = !!process.env.GOOGLE_PLACES_API_KEY?.trim() || !!yelpDatasetDir();
  return (
    <div className="mx-auto mt-10 max-w-3xl sm:mt-16">
      <div className="rise" style={{ "--d": "0.05s" } as React.CSSProperties}>
        <p className="eyebrow">
          {events.length ? "Welcome back" : "Welcome"}, {user.displayName}
        </p>
        <h1 className="display mt-3 text-5xl sm:text-6xl">
          What are we <em>actually</em> doing?
        </h1>
      </div>

      <section className="card rise mt-8" style={{ "--d": "0.15s" } as React.CSSProperties}>
        {user.guest ? (
          <p className="text-sm text-ink-2">
            You are here as a guest, and guests can join plans but not start them.{" "}
            <Link className="link text-ink" href="/signup">
              Add an email and password
            </Link>{" "}
            to start your own. The plans you have joined stay with you.
          </p>
        ) : (
          <CreateEventForm
            minDate={todayPacific()}
            maxDate={latestPlanDate()}
            sizes={Array.from({ length: MAX_PLAN_SIZE - MIN_PLAN_SIZE + 1 }, (_, i) => MIN_PLAN_SIZE + i)}
            defaultSize={DEFAULT_PLAN_SIZE}
            realPlaces={realPlaces}
            suggest={!!process.env.GOOGLE_PLACES_API_KEY?.trim()}
          />
        )}
      </section>

      {/* "Return" on a plan page lands here (e/[code]/page.tsx); the margin clears the top bar, which stays on screen. */}
      <section id="plans" className="mt-12 scroll-mt-24">
        <div data-arrive className="flex items-baseline justify-between border-b border-line pb-3">
          <h2 className="font-serif text-2xl">Your plans</h2>
          <span className="font-mono text-xs uppercase tracking-wider text-ink-3">
            {events.length} total{open ? ` · ${open} open` : ""}
          </span>
        </div>
        {events.length === 0 ? (
          <p data-arrive className="py-8 text-sm text-ink-3">
            Nothing yet. Your first plan will show up here.
          </p>
        ) : (
          <ul className="mt-5 grid gap-4 sm:grid-cols-2">
            {events.map((e, i) => (
              <li key={e.id} data-arrive>
                {/* Each plan is the ticket it was started as: ink once it is decided, paper while it is open. */}
                <Link
                  href={`/e/${e.inviteCode}`}
                  className="plan-stub spot"
                  data-decided={(e.decided && !e.stuck) || undefined}
                >
                  <span className="plan-stub-main">
                    <span className="plan-stub-eyebrow">
                      No. {String(events.length - i).padStart(2, "0")}
                      {e.date ? ` · ${formatPlanDate(e.date)}` : ""}
                    </span>
                    <span className="plan-stub-title">{e.title}</span>
                    {e.location && <span className="plan-stub-where">{e.location}</span>}
                  </span>
                  <span className="plan-stub-end">
                    <span className={`pill ${e.stuck ? "pill-seal" : e.decided ? "pill-moss" : "pill-amber"}`}>
                      {e.stuck ? "Stuck" : e.decided ? "Decided" : "Collecting"}
                    </span>
                    <span aria-hidden className="plan-stub-go">
                      →
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
