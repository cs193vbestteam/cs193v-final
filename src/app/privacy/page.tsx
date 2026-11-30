import Link from "next/link";
import { ReturnLink } from "@/components/ReturnLink";

export const metadata = { title: "Privacy — Settle" };

/**
 * What happens to what people tell Settle (#111). The text follows AI-CONSENT.md, which records
 * what we found in Anthropic's policies; when that file changes, this page changes with it.
 * Public, so someone can read it before signing up.
 */

const POLICIES = {
  training: "https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training",
  retention: "https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data",
  api: "https://platform.claude.com/docs/en/manage-claude/api-and-data-retention",
};

function Outside({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a className="link" href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section data-arrive className="border-t border-line pt-8">
      <h2 className="font-serif text-2xl leading-tight sm:text-[1.75rem]">{title}</h2>
      <div className="mt-3 space-y-3 text-[0.9375rem] leading-relaxed text-ink-2">{children}</div>
    </section>
  );
}

function List({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="space-y-1.5">
      {items.map((item, i) => (
        <li key={i} className="flex gap-2.5">
          <span aria-hidden className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-ink-3" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

export default function PrivacyPage() {
  return (
    <div className="mx-auto mt-10 max-w-2xl sm:mt-16">
      {/* How much of the page has been read (PageMotion). It says nothing a screen reader needs. */}
      <div aria-hidden data-progress className="read-progress" />
      <ReturnLink label="Return to the home page" />
      <p className="eyebrow">Privacy</p>
      <h1 className="display mt-3 text-4xl sm:text-5xl">
        What happens to what you <em>tell us</em>.
      </h1>
      <p className="lede mt-5">
        Your group sees the plan, not your chat. If you answer about rides, the plan shows your name with your ride. An
        AI model reads your chat to turn it into preferences, and a program on our server uses everyone&apos;s
        preferences to pick the place and time.
      </p>

      <div className="mt-10 space-y-8">
        <Section title="What your group sees">
          <List
            items={[
              "The plan: the place, the time, and up to five other places that work.",
              "With three or more people, how many can come. Never who cannot, and never why.",
              "With two people, no count at all, because it would be the other person's answer.",
              "Everyone's name, and whether they are done talking to their assistant.",
              "Rides, by name, for the people who answered about them: who drives whom, who shares an Uber or Lyft, how many seats a driver has free, and who wanted a ride and has no seat.",
            ]}
          />
          <p>
            They never see your chat, your budget, when you are free, what you will not eat, or how far you will go.
          </p>
          <p>
            Rides are the one thing you tell your assistant that your group sees with your name on it. Your assistant
            says so when it asks how you are getting there. If you do not answer, the plan says nothing about how you
            travel. If you do, it shows your name with what you said: driving, riding with someone, or taking an Uber or
            Lyft. If you offered or asked for a ride and change your mind, tell your assistant and it is taken out the
            next time the plan is worked out.
          </p>
        </Section>

        <Section title="What the AI reads">
          <p>
            Your private chat is read by Claude, an AI model made by Anthropic. Each time you send a message, we send
            Anthropic:
          </p>
          <List
            items={[
              "Up to 20 of the most recent messages in your chat.",
              "The preferences already noted for you: budget, when you are free, diet, allergy notes, restaurants you named, how you are getting there, and what you said about rides.",
              "The plan's date and the area its creator typed in, and the words you used for where you are coming from.",
              "Our instructions to the assistant.",
            ]}
          />
          <p>
            We do not add your name, your email, your account, the invite link, or anything about the other people in
            the plan. But anything personal you type into the chat is sent as you typed it.
          </p>
          <p>The AI only reads your chat. It does not choose the plan: a program does that, with no AI involved.</p>
        </Section>

        <Section title="What Anthropic does with it">
          <List
            items={[
              <>
                It does not use what we send to train its models by default. Sending feedback to Anthropic can allow
                that, and Settle has no way to send any. <Outside href={POLICIES.training}>Training policy</Outside>
              </>,
              <>
                Its standard policy is to delete what we send within 30 days. Content flagged for breaking its rules can
                be kept for up to two years, safety scores for up to seven, and it keeps what the law requires.{" "}
                <Outside href={POLICIES.retention}>Retention policy</Outside>
              </>,
              <>
                We use the standard service, without an agreement for Anthropic to keep nothing. So we do not promise
                that your messages are deleted there straight away.{" "}
                <Outside href={POLICIES.api}>How the API handles data</Outside>
              </>,
            ]}
          />
        </Section>

        <Section title="Speaking instead of typing">
          <p>
            The microphone button in the chat is optional. If you use it, your browser turns what you say into text: in
            Chrome the sound goes to Google for that, in Safari to Apple. Settle never receives the sound. The text
            appears in the message box and goes nowhere until you press send; from there it is handled like anything you
            type.
          </p>
        </Section>

        <Section title="Places and starting points">
          <p>
            The area a plan&apos;s creator types in is sent to Google Places to find restaurants, letter by letter as
            they type, so that Google can suggest places. Once everyone is done, Google is also asked for the kinds of
            food and the diets the group mentioned, near that area. It is not told who asked for what, or how many
            people did.
          </p>
          <p>
            If you ask for a restaurant by name and it is not among the places already found, Google Places is asked for
            that name near the plan&apos;s area.
          </p>
          <p>
            If you tell your assistant where you are coming from, that text is sent to Google Places to find it on the
            map. The words you used for it, though not the point on the map, are also part of what the AI reads.
          </p>
          <p>
            To show you how long your own trip to each option is, Google&apos;s Routes service is sent the point you
            start from, or the plan&apos;s area if you gave none, together with where the options are and how you
            travel. It is not told who you are.
          </p>
          <p>
            Where you start is used to work out your trip and, if you answered about rides, to decide who rides with
            whom. It is not shown to your group, with one exception: if you ride in someone&apos;s car, that driver gets
            your starting point as a stop on their route, so they can pick you up. Your assistant says so when it asks
            about rides. Nobody else sees it. But people are put in the car that passes nearest to them, so who you ride
            with can suggest roughly where you are coming from. A wide area, such as &quot;Stanford campus&quot;, is
            enough for this; you do not need to give an address.
          </p>
        </Section>

        <Section title="What Settle keeps">
          <p>
            Your chats and preferences are stored encrypted in our database. Our server can decrypt them: it has to, to
            show you your own chat and to work out the plan. Your password is never stored, only a one-way fingerprint
            of it.
          </p>
          <p>
            When you press &ldquo;I&apos;m done&rdquo;, a few things about you, as opposed to that one meal, are kept
            for your next plan: what you cannot or will not eat, where you usually come from, how you usually travel,
            whether you have a car, and whether a quick counter place is fine. They are stored encrypted like the rest.
            Your next assistant shows them to you and asks whether they are still right before using any of them, and
            that offer is part of what the AI reads. Guests have nothing remembered.
          </p>
          <p>Nothing is deleted automatically yet. You can delete it yourself:</p>
          <List
            items={[
              "Leave a plan, and your chat and preferences for that plan are removed. What is remembered for next time stays.",
              <>
                See and forget what is remembered for next time, one thing or all of it, on the{" "}
                <Link href="/account" className="link">
                  account page
                </Link>
                .
              </>,
              "Delete a plan you created, and everyone's chats for it go with it.",
              <>
                Delete your account on the{" "}
                <Link href="/account" className="link">
                  account page
                </Link>
                , and everything stored about you is removed.
              </>,
            ]}
          />
        </Section>

        <Section title="What you cannot choose yet">
          <p>
            There is no way to use Settle without the AI reading your chat. If the AI is unavailable, a simpler reader
            made of fixed rules answers instead, but that is a fallback, not a setting you can pick.
          </p>
        </Section>
      </div>

      <div className="mt-12">
        <Link href="/" className="btn-ghost">
          Back to Settle
        </Link>
      </div>
    </div>
  );
}
