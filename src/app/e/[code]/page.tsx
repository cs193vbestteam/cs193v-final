import { cache } from "react";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { ActionWindow, WindowLink } from "@/components/ActionWindow";
import { Avatar } from "@/components/Avatar";
import { PlanDangerZone } from "@/components/DangerActions";
import { AutoRefresh, CopyInvite, NegotiateButton, ShareMessage } from "@/components/GroupActions";
import { Countdown } from "@/components/Countdown";
import { CreatorControls } from "@/components/CreatorControls";
import { PlanCode } from "@/components/CodeSlots";
import { NotifyToggle, PlanReadyWatcher } from "@/components/NotifyToggle";
import { PrivateChat } from "@/components/PrivateChat";
import { ResultCard } from "@/components/ResultCard";
import { ReturnLink } from "@/components/ReturnLink";
import { joinEventAction } from "@/app/actions";
import {
  MAX_PLAN_SIZE,
  MIN_PLAN_SIZE,
  canRerun,
  countMembers,
  getEventByCode,
  getMyConstraints,
  myPlanTrips,
  getMyMessages,
  getResult,
  isMember,
  issuedAt,
  listMembers,
  myDriverRoute,
  planPulse,
} from "@/lib/events";
import { avatarFor, groupAvatars } from "@/lib/avatar";
import { PlanAvatar } from "@/components/HeaderAvatar";
import { googleCalendarUrl } from "@/lib/calendar";
import { ticketKey } from "@/lib/crypto";
import { formatPlanDate, formatWhen } from "@/lib/plan-date";
import { clockLabel } from "@/lib/constraints";
import { ShareTicket } from "@/components/ShareTicket";
import { getRestaurant } from "@/lib/restaurants";
import { scenarioFor } from "@/lib/scenario";
import { nudgeMessage, resultMessage } from "@/lib/share";
import { currentUser, requireUser } from "@/lib/session";
import { optionVotes } from "@/lib/votes";

// Finding a plan can make a few LLM calls per round (agents + mediator); give it room on Vercel.
export const maxDuration = 60;

/** Read once per request: the tab's title and the page both need the plan, and reading it decrypts its pool. */
const eventByCode = cache(getEventByCode);

/** The tab is named after the plan, for people who are signed in; the plan's name is on the invitation anyway. */
export async function generateMetadata({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const event = (await currentUser()) ? await eventByCode(code) : null;
  return { title: event ? `${event.title} — Settle` : "Plan — Settle" };
}

export default async function EventPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const user = await requireUser(`/e/${code}`);
  const event = await eventByCode(code);
  if (!event) notFound();

  if (!(await isMember(event.id, user.id))) {
    const full = (await countMembers(event.id)) >= event.maxMembers;
    return (
      <>
        <ReturnLink label="Return to the home page" className="" />
        <div className="mx-auto mt-16 max-w-lg text-center sm:mt-24">
          <p className="eyebrow rise">You&apos;ve been invited to</p>
          <h1 className="display rise mt-4 text-5xl sm:text-6xl" style={{ "--d": "0.08s" } as React.CSSProperties}>
            {event.title}
          </h1>
          {full ? (
            <p
              role="status"
              className="rise mx-auto mt-8 max-w-md rounded-xl border border-line-strong px-4 py-4 text-sm text-ink-2"
              style={{ "--d": "0.24s" } as React.CSSProperties}
            >
              <strong className="font-medium text-ink">This plan is full.</strong> It has room for {event.maxMembers}{" "}
              people and all the places are taken. Whoever created it can make room; ask them, then open this link
              again.
            </p>
          ) : (
            <form
              action={joinEventAction.bind(null, code)}
              className="rise mt-8"
              style={{ "--d": "0.24s" } as React.CSSProperties}
            >
              <button className="btn px-8">Join plan</button>
            </form>
          )}
        </div>
      </>
    );
  }

  // The pulse is read first: if something changes while the rest loads, the page's pulse is
  // the older one and the next check re-renders, rather than the change being missed.
  const pulse = await planPulse(event.id, user.id);
  const [members, messages, constraints, result] = await Promise.all([
    listMembers(event.id, user.id),
    getMyMessages(event.id, user.id),
    getMyConstraints(event.id, user.id),
    getResult(event.id, user.id),
  ]);
  const [rerunnable, votes] = result
    ? await Promise.all([canRerun(event.id, user.id), optionVotes(event.id, user.id)])
    : [true, null];
  const { describeConstraints, missingFields, answerProgress } = scenarioFor(event.scenario);
  const me = members.find((m) => m.userId === user.id)!;
  // `members` comes in join order, which is what keeps each person's animal the same on every visit.
  const avatars = groupAvatars(members.map((m) => m.userId));
  const readyCount = members.filter((m) => m.ready).length;
  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
  const planUrl = `${origin}/e/${code}`;
  // How long, and how far, this person's own trip is to each place on the list: for their eyes
  // only, never in the shared result.
  const myTrips =
    result?.proposal && result.status !== "no_deal" && result.engine === "optimizer"
      ? await myPlanTrips(
          event.id,
          user.id,
          (result.options?.length ? result.options : [{ proposal: result.proposal }]).map(
            (o) => o.proposal.restaurantId,
          ),
        )
      : {};
  // For someone driving others: their own route, with where each rider starts. Theirs alone, and
  // only asked for when the plan has a car with riders in it at all.
  const driving =
    result?.proposal && result.status !== "no_deal" && result.rides?.cars.some((c) => c.riders.length > 0)
      ? await myDriverRoute(event.id, user.id)
      : null;
  const chosen =
    result?.proposal && result.status !== "no_deal"
      ? (result.places?.[result.proposal.restaurantId] ?? getRestaurant(result.proposal.restaurantId))
      : undefined;
  const chosenAddress = chosen && "address" in chosen ? chosen.address : undefined;
  // A result is only as good as the answers it was made from. Once someone is not done again
  // (they changed something, or joined afterwards) it is shown as out of date until it is re-run (#140).
  // That lasts until the re-run itself: being done again does not make the old plan current.
  const stale =
    result && (readyCount < members.length || rerunnable)
      ? members.length > result.participants
        ? "joined"
        : "changed"
      : null;
  const shareResult =
    !stale && result?.proposal && chosen
      ? resultMessage({
          title: event.title,
          place: chosen.name,
          ...(chosenAddress ? { address: chosenAddress } : {}),
          when: formatWhen(event.date, result.proposal.slot),
          url: planUrl,
        })
      : null;
  // The creator can nudge while the group is still collecting; a count only, never who.
  const nudge =
    !result && event.creatorId === user.id && members.length >= 2 && readyCount < members.length
      ? nudgeMessage({ title: event.title, ready: readyCount, members: members.length, url: planUrl })
      : null;
  const status = stale
    ? { label: "Best so far", cls: "pill-amber" }
    : result
      ? result.status === "agreed"
        ? { label: "Decided", cls: "pill-moss" }
        : result.status === "compromise"
          ? { label: "Compromise", cls: "pill-amber" }
          : result.status === "partial"
            ? { label: "Not everyone", cls: "pill-amber" }
            : { label: "Stuck", cls: "pill-seal" }
      : readyCount === members.length && members.length >= 2
        ? // Not "everyone": more people can still join, up to the plan's size. Only those here are counted.
          { label: `${readyCount} done`, cls: "pill-moss" }
        : { label: "Collecting", cls: "pill-amber" };

  // For someone who is done: whether anything is left for them, and what the group is waiting for (#153).
  const waiting = members.length - readyCount;
  const isCreator = event.creatorId === user.id;
  const creatorName = members.find((m) => m.userId === event.creatorId)?.displayName ?? "the organizer";
  const others = `${waiting} other ${waiting === 1 ? "person" : "people"}`;
  const next = !me.ready
    ? null
    : result && !stale
      ? result.status === "no_deal"
        ? { text: "No plan works yet. Change an answer to try again.", href: "#plan", link: "See why" }
        : { text: "The plan is ready.", href: "#plan", link: "See the plan" }
      : members.length < 2
        ? // Alone in the plan: the invite link sits right beside the chat, and "The plan" says one more person is needed.
          null
        : waiting > 0
          ? {
              text: `Waiting for ${others} to finish.`,
            }
          : result
            ? { text: "Everyone is done. The plan can be updated.", href: "#plan", link: "Re-run it" }
            : isCreator
              ? { text: "Everyone is done.", href: "#plan", link: "Settle the plan" }
              : { text: `Waiting for ${creatorName} to settle the plan.` };

  const googleCalendar =
    shareResult && result?.proposal && chosen && event.date
      ? googleCalendarUrl({
          planId: event.id,
          title: event.title,
          date: event.date,
          startTime: result.proposal.slot,
          place: chosen.name,
          ...("address" in chosen && chosen.address ? { address: chosen.address } : {}),
          ...("mapsUrl" in chosen && chosen.mapsUrl ? { mapsUrl: chosen.mapsUrl } : {}),
          url: planUrl,
          decidedAt: issuedAt(result),
        })
      : null;
  // What the ticket shows is what the plan card shows to everyone: nothing of anyone's own answers.
  const share = shareResult && result?.proposal && chosen && (
    <>
      <ShareTicket
        message={shareResult}
        ticket={{
          title: event.title,
          place: chosen.name,
          ...(chosenAddress ? { address: chosenAddress } : {}),
          // With a date the plan can go in a calendar, and the ticket's code is its calendar file:
          // the key lets whoever holds the ticket fetch it without signing in (t/[id]/calendar.ics).
          // A ticket is passed around, so its code never holds the invite code: the calendar
          // address goes by the plan's id, and a plan with no date gets the front page.
          url: event.date ? `${origin}/t/${event.id}/calendar.ics?k=${ticketKey(event.id, issuedAt(result))}` : origin,
          calendar: !!event.date,
          date: event.date ? formatPlanDate(event.date) : "",
          time: clockLabel(result.proposal.slot),
          cost: `~$${chosen.pricePerPerson}/person`,
          kind: ("kind" in chosen && chosen.kind) || chosen.cuisine || "restaurant",
        }}
      />
      {/* The plan in the person's own calendar: a calendar file, which Apple Calendar and Outlook open,
          and Google Calendar's own form, filled in. Only for a plan with a date. */}
      {event.date && (
        <ActionWindow label="Add to calendar" testId="plan-calendar">
          <div className="grid gap-2">
            <WindowLink href={`/e/${code}/calendar.ics`} primary download>
              Apple Calendar
            </WindowLink>
            {googleCalendar && <WindowLink href={googleCalendar}>Google Calendar</WindowLink>}
          </div>
          <p className="mt-3 text-center text-xs text-ink-3">Outlook and other calendars open the Apple file.</p>
        </ActionWindow>
      )}
    </>
  );
  const rerun = (
    <NegotiateButton
      eventId={event.id}
      inviteCode={code}
      readyCount={readyCount}
      memberCount={members.length}
      decided={!!result}
      noPlan={result?.status === "no_deal"}
      canRerun={rerunnable}
      isCreator={isCreator}
    />
  );
  // A settled plan needs no more invitations on show; they stay one click away.
  const settled = !!result && !stale;
  const invite = (
    <>
      <CopyInvite url={planUrl} primary={members.length < 2} />
      <div className="mt-3 text-center">
        <p className="eyebrow">Plan code</p>
        <div className="mt-2">
          <PlanCode code={code} />
        </div>
      </div>
    </>
  );

  return (
    <div className="mt-6 sm:mt-10">
      <AutoRefresh eventId={event.id} pulse={pulse} />
      <PlanReadyWatcher eventId={event.id} title={event.title} ready={!!result} />
      {/* The header shows the same animal as the group list does for this person. */}
      <PlanAvatar name={avatars.get(user.id) ?? avatarFor(user.id)} />
      {/* Back to the list of your plans (#299): under the wordmark, where a way back is looked for.
          It goes to the list itself, which is below the form on the home page. */}
      <ReturnLink href="/#plans" label="Return to your plans" />
      <div className="rise flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-line pb-5">
        <div className="min-w-0">
          {/* Once there is a plan, the place is the headline and the plan's own name steps back. */}
          <h1 className={`display break-words ${result ? "text-3xl sm:text-4xl" : "text-4xl sm:text-5xl"}`}>
            {event.title}
          </h1>
        </div>
        <div className="flex items-center gap-3">
          <span className={`pill ${status.cls}`}>{status.label}</span>
        </div>
      </div>

      {/* Once there is a plan it is the first thing on the page. In the side column, below the group,
          a tester did not notice it had arrived (#154). */}
      {result && (
        // Settles back as the page scrolls on to the chat and the group (PageMotion). Its own wrapper:
        // the section inside is held by its entrance.
        <div data-recede="page">
          <section
            id="plan"
            aria-labelledby="plan-heading"
            className="plan-hero rise sealed-trace mt-6 scroll-mt-24"
            data-tone={chosen && !stale ? "ink" : "paper"}
            style={{ "--d": "0.06s" } as React.CSSProperties}
          >
            {/* The one dark block on the page: where, when and what it costs, then what to do with it. */}
            <h2 id="plan-heading" className="plan-hero-label">
              The plan
            </h2>
            <ResultCard
              result={result}
              date={event.date}
              stale={stale}
              trips={myTrips}
              route={driving}
              lateJoiner={stale === "joined" && !me.ready}
              actions={share}
              rerun={rerun}
              voting={
                votes
                  ? { eventId: event.id, inviteCode: code, votes, isCreator: event.creatorId === user.id }
                  : undefined
              }
            />
          </section>
        </div>
      )}

      {/* On a narrow screen the chat fills the window and the group is under it. Who is done, and the
          step that is this person's to take, are said above the chat so neither is out of sight. */}
      <div
        className="rise mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 lg:hidden"
        data-testid="group-strip"
      >
        <a href="#group" className="flex min-h-6 items-center gap-2.5 text-sm text-ink-2">
          <span className="flex -space-x-1.5">
            {members.map((m) => (
              <Avatar key={m.userId} name={avatars.get(m.userId) ?? avatarFor(m.userId)} size={24} ready={m.ready} />
            ))}
          </span>
          <span>
            {readyCount} of {members.length} done
          </span>
        </a>
        {/* A settled plan is already the first thing on the page; only a step still to take is offered here. */}
        {!settled && next?.href && next.link && (
          <a href={next.href} className="btn btn-sm">
            {next.link}
          </a>
        )}
      </div>

      <div className="mt-3 grid gap-5 lg:mt-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        {/* Beside the group and the plan, the chat is exactly as tall as the two of them together. */}
        <div
          className="rise lg:relative lg:min-h-[max(34rem,min(46rem,calc(100dvh-16rem)))]"
          style={{ "--d": "0.1s" } as React.CSSProperties}
        >
          <PrivateChat
            eventId={event.id}
            inviteCode={code}
            name={user.displayName}
            initialMessages={messages}
            initialSummary={describeConstraints(constraints)}
            initialMissing={missingFields(constraints)}
            initialProgress={answerProgress(constraints)}
            ready={me.ready}
            lastOne={!result && members.length >= 2 && members.every((m) => m.ready || m.userId === user.id)}
            next={next}
          />
        </div>
        <aside className="space-y-5">
          <section id="group" data-arrive className="card scroll-mt-24">
            <h2 className="font-serif text-xl">The group</h2>
            {/* The list below shows who is in; the count is read out for those who cannot glance at it. */}
            <p className="sr-only">
              {members.length} joined · limit {event.maxMembers}
            </p>
            <ul className="mt-3 divide-y divide-line">
              {members.map((m) => (
                <li key={m.userId} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Avatar name={avatars.get(m.userId) ?? avatarFor(m.userId)} ready={m.ready} />
                    <span className="truncate">
                      {m.displayName}
                      {m.userId === user.id && <span className="text-ink-3"> (you)</span>}
                    </span>
                  </span>
                  <span
                    className={`font-mono text-[0.75rem] uppercase tracking-wider ${m.ready ? "text-moss" : "text-ink-3"}`}
                  >
                    {m.ready ? "done" : "chatting…"}
                  </span>
                </li>
              ))}
            </ul>
            {settled ? (
              <details className="group mt-3 border-t border-line pt-3">
                <summary className="flex cursor-pointer list-none items-center justify-between text-sm [&::-webkit-details-marker]:hidden">
                  <span className="link">Invite someone else</span>
                  <span aria-hidden className="text-ink-3 transition-transform duration-300 group-open:rotate-180">
                    ↓
                  </span>
                </summary>
                <div className="mt-4">{invite}</div>
              </details>
            ) : (
              <div className="mt-4">{invite}</div>
            )}
            {nudge && (
              <div className="mt-2">
                <ShareMessage label="Nudge the group" message={nudge} />
              </div>
            )}
            {/* What is rarely needed sits behind one word: the creator's controls, leaving, deleting. */}
            <details className="more mt-4 border-t border-line pt-3">
              <summary>More</summary>
              <div className="mt-3 space-y-3">
                {event.creatorId === user.id && (
                  <div>
                    <CreatorControls
                      eventId={event.id}
                      inviteCode={code}
                      others={members
                        .filter((m) => m.userId !== user.id)
                        .map((m) => ({ userId: m.userId, displayName: m.displayName }))}
                      joined={members.length}
                      maxMembers={event.maxMembers}
                      minSize={MIN_PLAN_SIZE}
                      maxSize={MAX_PLAN_SIZE}
                    />
                  </div>
                )}
                <div>
                  <PlanDangerZone
                    eventId={event.id}
                    inviteCode={code}
                    isCreator={event.creatorId === user.id}
                    title={event.title}
                    nextOwner={members.find((m) => m.userId !== user.id)?.displayName}
                  />
                </div>
              </div>
            </details>
          </section>

          {!result && (
            <section id="plan" data-arrive className="card scroll-mt-24">
              <h2 className="font-serif text-xl">The plan</h2>
              <p className="mt-3 rounded-xl border border-dashed border-line-strong px-4 py-5 text-center text-sm text-ink-3">
                {members.length < 2
                  ? "Invite at least one more person."
                  : readyCount < members.length
                    ? "Waiting for everyone to finish."
                    : isCreator
                      ? "Everyone is done."
                      : `Waiting for ${creatorName} to settle the plan.`}
                {event.decideAt !== null && (
                  <span className="mt-1 block font-mono text-xs uppercase tracking-wider">
                    <Countdown until={event.decideAt} unfinished={!me.ready} />
                  </span>
                )}
              </p>
              <div className="mt-4 text-center">
                <NotifyToggle eventId={event.id} />
              </div>
              <div className="mt-4">{rerun}</div>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
