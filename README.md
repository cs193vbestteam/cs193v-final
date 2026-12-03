# Settle

Group plans without the group-chat drama. Everyone tells **their own private assistant** their real constraints (budget, when they're free, what they won't eat, how far they'll travel). A program then scores every restaurant and start time against what each person said and picks the plan the most people can come to and that suits the group best. Nobody's numbers are shown. The group only sees the answer: *"Sat dinner · Olive Tree Mezze · ~$27/person · everyone can come."*

It covers one kind of plan: picking a restaurant and a start time for a meal on a day the plan's creator chooses.

For how the system is put together, what it stores and how private data is protected, see [TECHNICAL.md](TECHNICAL.md).

## See it live

**Live site:** https://cs193v-final.vercel.app

On the live site Claude reads each person's private chat, and code chooses the plan, with no model involved. Plans pick from real restaurants from Google Places near the location the creator gives.

To try the whole flow you need two people, or two browser windows:

1. Sign up and start a plan: a name, a date, a location (pick one of the suggestions as you type), the most people it can hold, and when to settle it. Leave "Settle the plan" on "When I say so". Copy the invite link.
2. Open the link in a private (incognito) window and join as a second person: sign up, or choose "Continue as a guest" and give only a name.
3. Tell each assistant something like `Dinner, under $40, up to 20 minutes away, no restrictions`. It may ask one or two more things, such as what kind of food you like; answer, or skip them. Press "I'm done" in both windows.
4. In the first window, the one that created the plan, press "Settle the plan".

The plan then appears in both windows without a reload: the place, the time, and up to five other options that anyone can like. The second person sees "Waiting for … to settle the plan" until step 4. If the creator picked a time under "Settle the plan" instead (30 minutes to 24 hours), the plan is worked out by itself once that time has passed and at least two people are done.

## Run your own copy

**You need** [Node.js](https://nodejs.org) 22.22.2 or newer on 22, or 24.15 or newer (`.nvmrc` says 24; with nvm, `nvm install && nvm use`). An older Node prints `EBADENGINE` warnings on `npm install`. Nothing else: no database to install and no API keys.

**1. Get the code and install it.**

```bash
git clone https://github.com/cs193vbestteam/cs193v-final.git
cd cs193v-final
npm install
```

**2. Make your settings file and an encryption key.**

```bash
cp .env.example .env.local
npm run gen-key
```

`npm run gen-key` prints a random key. Open `.env.local` and paste it after `ENCRYPTION_KEY=`.

**3. Start it.**

```bash
npm run dev
```

Open http://localhost:3000 and follow the four steps under [See it live](#see-it-live), with two browser windows.

That is a complete working copy. With no keys it stores its data in a local folder (`.pglite/`), reads the chat with a rule-based extractor instead of Claude, and offers 16 made-up restaurants. The location is optional then, and there are no suggestions, photos or trip times from Google. To see the plan-choosing code on real restaurant data without any keys, open http://localhost:3000/optimizer-demo: it runs nine recorded groups from three areas. That page exists only under `npm run dev`.

`npm run dev` is the way to run it locally. A production build (`npm run build && npm start`) refuses to use the local folder: every page returns an error until `DATABASE_URL` is a Postgres URL, or `:memory:` for a database that is gone when the server stops.

### Optional: Claude and real restaurants

Add either of these to `.env.local` and restart `npm run dev`.

| Variable | What it switches on | Where to get it |
|---|---|---|
| `ANTHROPIC_API_KEY` | Claude reads the private chat instead of the rule-based extractor. | [console.anthropic.com](https://console.anthropic.com) |
| `GOOGLE_PLACES_API_KEY` | A plan picks from real restaurants near its location (20 to start, up to 160 once everyone has said what they want), with their Google rating, address and a Maps link. Also: suggestions as the location is typed, photos of the options, and each person's trip time and distance to them. A plan then needs a location. | Google Cloud Console: enable **Places API (New)** and **Routes API**, create an API key, and restrict it to those two APIs. With only Places enabled everything works except trip times, which are then not shown. |

Both are paid services billed to whoever owns the key.

- **Google, to find restaurants:** a plan makes at most 9 search calls: one to find the location and one general search when it is created, then, when everyone is done chatting, one search for each diet, cuisine, kind of place or named restaurant somebody asked for (7 at most).
- **Google, besides that:** suggestions while the creator types the location; one lookup for each person who says where they are coming from; up to 3 photos for each option when someone opens the list; and one Routes call for each person's trip times to the options. [COST-CONTROLS.md](COST-CONTROLS.md) has the numbers.
- **Anthropic:** only the private chat calls a model. A plan is decided by code (`src/lib/optimizer.ts`).
- **Limits in the app** (`src/lib/spend.ts`, `src/lib/ratelimit.ts`): one person can create 10 plans a day, and a plan can be worked out 6 times a day. Once a person's chat has cost $1 in a calendar month, or the whole app $10, the rule-based code answers instead of Claude until the month ends (`LLM_MONTHLY_CAP_PER_USER_USD`, `LLM_MONTHLY_CAP_TOTAL_USD`). Photos (1,000) and route lookups (1,500) are capped for the whole app over 30 days; past a cap they are left out.

`.env.example` lists every setting with a comment, including the ones not mentioned here (the model and its prices, where the local database is kept).

These limits count what the app asked for. Also set a spend limit on the Anthropic account and a budget on the Google Cloud project, which hold even if the app's counting is wrong.

### Put your own copy online

1. **Database.** Create a free Postgres database at [Neon](https://neon.tech) and copy its connection string (it starts with `postgresql://`).
2. **Hosting.** Import this repository into [Vercel](https://vercel.com) as a new project.
3. **Environment variables.** In the Vercel project's settings, add:
   - `ENCRYPTION_KEY`: the output of `npm run gen-key`. Use a new one, not the one from your laptop.
   - `DATABASE_URL`: the Neon connection string.
   - `ANTHROPIC_API_KEY` and `GOOGLE_PLACES_API_KEY`, if you want Claude and real restaurants.
4. **Deploy,** then sign up on the deployed site to check it. The tables are created on the first request.

If something goes wrong:

- Every page returns an error and the logs say `DATABASE_URL is not set` or `is not a postgres:// or postgresql:// URL`: the variable is missing, is not enabled for that environment (Production and Preview each need one), or has a typo. The app refuses to start rather than keep data on a throwaway local disk.
- The logs say `DATABASE_URL asks for sslmode=...`: the connection string turns TLS off or skips checking the certificate. Use `sslmode=verify-full`, which is what the app uses for any database that is not on the same machine.
- A variable you added or changed has no effect: redeploy. Vercel does not apply it to a deployment that already exists.

Never change `ENCRYPTION_KEY` once there is real data: everything encrypted with the old key becomes unreadable. Never commit `.env.local` or any real key; `CONTRIBUTING.md` says what to do if one leaks.

Any Postgres and any Node host work the same way; Neon and Vercel are what we chose.

## Tests

```bash
npm test          # unit tests (Vitest)
npm run typecheck
npm run lint
npm run format:check
npm run test:e2e  # two people go from sign-up to a plan in a real browser (Playwright)
```

The browser tests need a one-time `npx playwright install chromium`. They build the app themselves and serve it on port 3210 with a database in memory, so they need no keys and do not touch `.pglite/`. CI runs all of these, a production build and a secret scan on every pull request (`.github/workflows/`).

None of the above calls a model. The assistant is also scored against the real model, which costs money and needs `ANTHROPIC_API_KEY`: `npm run sim:extract -- --llm` locally, or the hand-started "Real-model eval" workflow on GitHub. [AI-EVALS.md](AI-EVALS.md) describes both.

## How it works

The picture below is the whole flow. [TECHNICAL.md](TECHNICAL.md) is the plain-language overview.

```
 private chat (per person)          server                           group view
 ─────────────────────────   ──────────────────────────────   ────────────────────────
 "Sat night only, under $40, →  assistant → preferences JSON
  no spicy"                     (Claude or rule-based)
                                 │ AES-GCM encrypted in DB
                                 ▼
                             when everyone is done and the
                             creator settles the plan:
                             the optimizer scores every      →  "Everyone can come ✓"
                             restaurant × start time             or "Works for 3 of 4"
                             (code, no model)                    + up to 5 other places
```

## Reference

You do not need anything below to run Settle. It is here for readers who want to know what each part does and where it lives in the code.

### The parts, one by one

- **Elicitation** (`src/lib/assistant.ts`, `assistant-prompt.ts`, `member-state.ts`): the private chat. Claude lets the person say what they want in their own words and asks about what they left out (time, budget, travel, diet, cuisine), one question per reply and at most 10 replies, with rides asked last and only once; code decides which questions are still allowed. It records what the optimizer reads (`optimizer-input.ts`): what the person cannot do, what they would like, and how much each wish matters (`must`, `strong`, `mild`). Anything the model returns that does not fit that format is dropped. With no `ANTHROPIC_API_KEY`, or when a call fails or a spending limit is reached, a simpler rule-based reader (`extract-rules.ts`) answers instead.
- **Deciding a plan** (`src/lib/optimizer.ts`, `optimizer-source.ts`, `optimizer-handoff.ts`): when everyone is done and the creator presses "Settle the plan" (or the time the creator set has passed, or the plan is full and its last person is done), code scores every restaurant and start time against what each person's chat recorded. It picks the one the fewest people are kept out of, then the one that suits the group best. No model is involved. The group sees the place, the time, up to five other places and how many can come.
- **Candidates** (`src/lib/places.ts`, `pool.ts`): with `GOOGLE_PLACES_API_KEY`, real restaurants near the plan's location (opening hours → the start times a place can take on the plan's date, price level → $/person, distance → minutes); otherwise a seeded set. Nearby Search returns at most 20 places per call, so a plan starts with one general query and is widened once everyone is done chatting (`pool-extend.ts`, `pool-refresh.ts`): one more query per cuisine or kind of place somebody asked for, merged and de-duplicated by place id. Places whose food is none of the ten cuisines the earlier negotiation engine knew are in the pool too: the optimizer reads Google's own types. Places that are closed, or rated under 3.5 by 20 or more reviewers, are left out, and the mediator tries better-rated places first among otherwise similar ones: up to 160 places from at most 8 Nearby Search calls per plan. For free local development, `YELP_DATASET_DIR` can point at the Yelp Open Dataset instead (`yelp-pool.ts`; it only works under `npm run dev` and is ignored in production builds, see `sim/yelp/README.md`).
- **Per-person travel** (`src/lib/geo.ts`, `start-point.ts`, `optimizer-handoff.ts`): on a plan with real places, a person can say where they are coming from. The place is geocoded once and stored encrypted with their preferences. When the plan is decided it is turned into that person's travel minutes to each place; the start point itself is not in the optimizer's input and never reaches the group. Without a start point, or on the seed pool, travel is measured from the plan's location. With a Google key, the trip time and distance each person sees beside an option are Google's own, from the Routes API (`routes.ts`), for that person's eyes only; when Google cannot be asked, none is shown.
- **After the plan** (`src/lib/votes.ts`, `rides.ts`, `calendar.ts`, `share.ts`, `reserve.ts`): members can like the options, and the creator can make any option the plan. People who answered the question about rides are put in cars by name. The plan can be added to a calendar, shared as a ticket, and booked through the place's own page.
- **Guests and memory** (`src/lib/auth.ts`, `memory.ts`): someone can join with a plan code and a name, without an account. For people with an account, a few answers (diet, allergies, where they start, how they travel) are offered again on their next plan and can be forgotten on the account page.
- **Evaluation harness, for the earlier negotiation engine** (`sim/`, `npm run sim`): it measures the negotiation that decided plans before the optimizer, not the optimizer. 200 synthetic groups, brute-force no-privacy oracle, naive baseline, Nash / max-min ratios, leaked dimension names. See `sim/README.md` and `docs/evaluation.md`.
- **Evaluation on real reviewers, also for the earlier engine** (`sim/yelp/`, `npm run sim:yelp`): the same comparison with restaurants, personas and friend groups from the Yelp Open Dataset. The dataset is not in this repository: it is for educational, non-commercial use under Yelp's Dataset User Agreement and may not be redistributed. See `sim/yelp/README.md`.
- **Privacy:** private chat messages, constraints and emails are encrypted at rest (AES-256-GCM). Emails are looked up through an HMAC blind index. Passwords use bcrypt (salted, cost 12). Session cookies are random tokens, and only their SHA-256 hashes are stored.
- **Small groups** (`forGroupSize` in `src/lib/events.ts`): with two people every "anonymous" count would be the other person's answer, so a plan with fewer than three members stores and shows only the plan and the other places on the list, with no count of who can come. A plan only one of the two could come to is shown as no plan.
- **Abuse limits** (`src/lib/ratelimit.ts`): fixed-window counters in the database, so they hold across serverless instances. 30 chat messages per person per 10 minutes; 300 LLM calls per plan per day, after which replies come from the rule-based extractor; 10 sign-in attempts per email and 50 per IP per 15 minutes; 10 new accounts or guests per IP per hour; 6 runs of a plan per day; and the limits on Google's photos, routes and suggestions. Emails and IPs are stored only as HMACs.

### Project layout

```
src/
  app/                   Next.js App Router pages + server actions (actions.ts)
    e/[code]/page.tsx    plan page: private chat + group panel
    e/[code]/calendar.ics, t/[id]/calendar.ics  the plan as a calendar file: for a member, and for a ticket's holder
    login/, signup/, guest/  signing in, and joining with a plan code and a name
    account/, privacy/   what is remembered about you and deleting it; where your data goes
    place-photo/         a place's photo from Google, without showing the browser the key
    optimizer-demo/      development-only page: the optimizer on nine recorded groups
  components/            client components (chat, result card, auth form, buttons)
  lib/
    scenario.ts          what a group is deciding (today: a meal); the one place a new scenario plugs in
    assistant*.ts        the private chat: Claude fills in the preferences; the limits are kept in code
    extract*.ts          the rule-based reader, used with no key or past the spending caps
    member-state.ts      what is stored for each person
    cuisine-table.ts     cuisines and kinds of place in Google Places' vocabulary
    optimizer-input.ts   the format the optimizer reads: plan, person, restaurant
    optimizer-source.ts  loads a plan as the optimizer's input (the one place that reads everyone's preferences together)
    optimizer-handoff.ts builds that input and checks the result
    optimizer.ts         decides a plan: scores every place and start time (no model)
    places.ts, pool*.ts  Google Places adapter; the per-plan pool and its second round of searches
    opening-hours.ts     which start times a place can take on the plan's date
    routes.ts, trip.ts   each person's trip time and distance to the options (Google Routes API)
    rides.ts             who drives whom, for people who answered about rides
    votes.ts             likes on the options
    memory*.ts, recall.ts  what is remembered about a person between plans
    calendar.ts, share.ts, reserve.ts  the calendar file, the ticket's text, links to book
    restaurants.ts       seed pool (used when Places is off)
    spend.ts, ratelimit.ts  spending caps and abuse limits
    crypto.ts            AES-GCM, blind index, tokens
    auth.ts, session.ts
    db.ts, events.ts     Postgres schema + data access with membership checks
sim/                     synthetic-group evaluation of the negotiation; the optimizer's recorded cases
docs/                    evaluation.md (the evaluation chapter) and user-tests/ (notes from user tests)
tests/                   vitest suites
e2e/                     Playwright suites: the whole flow in a real browser
scripts/                 migrate-encryption.ts, which rewrites old rows in the current encryption format
```

Not part of the workflow above: the earlier negotiation engine. It no longer decides plans. Its files are kept because `npm run sim` and `docs/evaluation.md` measure it, and because the result card still shows plans it decided before the change.

```
src/lib/
    preferences.ts       hard and soft rules compiled from a person's constraints
    evaluate.ts          one person's verdict on a proposal: accept, reluctant or reject
    agent.ts, masked-sum.ts  a per-person assistant, and the masked comparison of finalists
    mediator.ts          proposes options from anonymous tallies
    negotiate.ts         the rounds, concessions and final pick
```

### Ideas for next steps

- Check the optimizer's weights against what real groups choose (`PROGRESS.md` has the plan)
- Decide a plan without the server reading everyone's preferences together, which `optimizer-source.ts` does today
- More kinds of plan: trips, roommate chores, splitting rent
