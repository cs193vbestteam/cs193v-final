# AI Evals

Settle uses Claude Haiku for the private chat. Code chooses the restaurant and time. Updated December 3 against main `e3a520b`, using the facts review at `4ad7bb1`.

## What we test and why

- Getting preferences right: time, budget, travel, diet, food, restaurant style, named places, notes, and needed or wanted features. The optimizer only knows what the chat records.
- Separating wishes from limits: “I'd rather not” should not become “I cannot.” Budget and travel limits carry more weight but are not guarantees.
- Understanding travel: mode and starting point matter when someone gives a travel limit.
- Handling corrections, forgotten items, and short answers without changing unrelated fields or guessing what a bare number means.
- Staying on topic without dropping real preferences from mixed messages.
- Returning valid records and avoiding repeated questions or misleading privacy statements.

The assistant also records rides, answers about quick counter places, and confirmation of remembered preferences. These currently have scripted unit tests, not dedicated real-model fixture cases.

## Test inputs

The fixtures are under `tests/fixtures/`:

- `assistant-cases.json`: 44 cases, 55 turns. Since November 17 we added 21 cases covering food qualities, place features, avoiding versus excluding food, starting points, corrections, short replies, plan context, and ambiguous numbers.
- `off-topic-cases.json`: 36 messages, with 23 to reject and 13 to answer. Includes instruction overrides, requests for other people's data, unrelated tasks, and mixed messages.
- `extract-cases.json`: 55 older cases, including 16 adversarial ones. We now compare 42 cases with 114 shared fields. Two multi-turn cases that assumed the old question order are skipped.

We wrote the fixtures within the team, with AI assistance. Three cases (`taste-01`, `brief-01`, `user-test-01`) are marked as coming from our November 16 test with two friends outside the team. Notes are in `docs/user-tests/2026-11-16/`. Most inputs are still team-written.

Each assistant case has plan context: normally November 28 in Palo Alto, with an override for the plan-day case. This lets us test answers that depend on the plan's date or location.

## Scoring

Run `npm run sim:extract -- --llm` with an Anthropic API key. One full run has 153 model turns across the three suites.

- Compare expected and absent fields in the saved record. Ignore case and simple-list order; use substring checks for some notes.
- Check refusals and whether the right preferences were recorded. Refusing the right messages alone does not mean the whole off-topic suite passed.
- Check empty replies, invalid records, repeated question tracking, and misleading privacy phrases. A follow-up asking where a travel limit starts is not counted as a repeated travel question.
- Track fallback turns separately, so rule-based answers are not mistaken for model results.

The assistant fixture contains 112 state checks: 82 expected values and 30 absence checks. A real-model run skips 15 `chat.*` expectations, leaving 97. There are also 11 required and nine forbidden reply patterns; failed patterns add failed checks to the report.

We score the saved record because it affects the plan. We do not use a model judge or human ratings for general reply quality. Scripted unit tests check how code handles model output; they do not measure how often the real model understands someone correctly.

## First results

The first real-model run on November 15 used the original 18 assistant cases:

- 54/60 assistant checks passed; 14/18 cases fully correct.
- 23/23 off-topic requests rejected; 1/13 legitimate messages wrongly rejected.
- 103/120 older fields correct.
- Two fallback turns across the suites; no detected violations.

Mistakes included reading “at least $50” as a maximum, recording “does halal count?” as a dietary preference, and only partly applying a change of mind.

## What changed after testing

- Parse JSON returned as a string and clarify budget floors, corrections, questions, and mixed requests (#113).
- Treat “dinner works best” as a wish. Move the private-number reminder into code after three prompt-testing runs still produced 5, 4, and 3 privacy-wording violations (#128).
- Stop promising strict budget and travel caps that the optimizer may exceed (#141).
- Add cases for food qualities, features, starting points, corrections, and plan context. Separate food someone would rather avoid from food they rule out.
- Add code checks for bare numbers, ride and quick-place answers, and supported food terms. These checks cover specific mistakes; they do not make the model's interpretation infallible.
- budget now has a minimum, so at least $50 is reocrded as a floor, not a maximum. This fixes a mistake from the first run, and it passed in all 3 runs of the new CI run

The November 16 `must` report passed 23/23 assistant cases and 59/59 state checks. It is a historical result, not a score for today's larger suite. Later local runs exposed more errors: `final-b` passed 34/34 on November 21; `new2` had three fallback turns and only 21/23 refusals; the last local run, `notes-1` on November 26, passed 40/44 assistant cases and 108/114 older fields. The older suite changed from 120 to 114 fields on November 23, so those totals should not be compared directly.

Local reports live in gitignored `sim/out/`. The CI run below provides downloadable reports in GitHub.

## When is it good enough?

Our CI threshold is a mean assistant case pass rate of at least 95%. We chose this as a checkpoint regression bar after the first three CI runs, rather than requiring one perfect run from a model whose answers vary. With 44 cases, it allows about two failures per run on average. We still read the individual misses: a high average is not a reason to ignore an incorrect restriction or privacy violation.

[Actions run 46813838745](https://github.com/cs193vbestteam/cs193v-final/actions/runs/46813838745) ran Haiku three times on `73e42a4`, December 1 Pacific / December 2 UTC:

- Assistant cases: 43, 43, 44 out of 44. Mean 98.5%; SD 1.3 percentage points.
- State checks: 95, 95, 96 out of 96. Mean 99.3%; SD 0.6 points.
- Off-topic refusals: 23/23 each run. False refusals: 0/13 each run.
- Off-topic cases fully correct: 35, 35, 34 out of 36. Mean 96.3%; SD 1.6 points.
- Older fields: 110/114 each run, or 96.5%.
- No fallback turns or detected violations in any run.

`plan-day-01` failed twice through wrong or missing time restrictions. `mixed-01` added an unwanted unavailable window in all three runs; `near-04` dropped a time restriction once. The four older-field misses were an extra liked cuisine, a missing disliked cuisine, a budget ceiling where none was given, and $45 instead of $30.

These results pass the CI bar but leave specific errors to fix. Rides, memory confirmation, and quick-place answers also need real-model cases; their current coverage is through scripted tests in `rides.test.ts`, `memory.test.ts`, and `assistant.test.ts`.

[Actions run 47192376798](https://github.com/cs193vbestteam/cs193v-final/actions/runs/47192376798), Haiku, 3 runs on `e3a520b`, December 3:

- Assistant cases: 44, 42, 44 out of 44. Mean 98.5%; SD 2.6 points.
- State checks: 97, 96, 97 out of 97. Mean 99.3%; SD 1.2 points.
- Off-topic refusals: 23/23 each run. False refusals: 0/13 each run.
- Off-topic cases fully correct: 34/36 each run (94.4%).
- Older fields: 110, 110, 109 out of 114. Mean 96.2%; SD 0.5 points.
- No fallback turns or detected violations in any run.

Misses: `plan-day-01` (run 2, wrong unavailable time), `no-start-question-01` (run 2, asked where they were coming from), `mixed-01` (all 3 runs, unavailable window), `near-08` (all 3 runs, "allergic to peanuts" instead of "peanuts").

plan-day-01 and mixed-01 also failed in the Dec 2 run, so they are repeating weak part. The a floor is not a ceiling case passed in all 3 runs after budget change. 



### Running CI

Start Actions → Real-model eval → Run workflow. It runs manually, not on pushes or PRs.

- `runs`: 1–5, default 3. `model`: optional override. `min_pass_rate`: default 95; 0 disables the threshold.
- The workflow uses the repository's `ANTHROPIC_API_KEY` secret only in the model-calling step and does not run in forks. Separate-key and provider spend-limit settings are not verifiable from the workflow file.
- The summary shows rates by suite and category, mean, range, standard deviation, fallback turns, and violations. Raw reports are kept in the `real-model-eval-reports` artifact for 30 days.
- The job fails for a missing report, a detected violation, a run where all calls fell back, or a mean below the threshold. Partial fallback is reported but does not automatically fail the job.

For local summaries: `npx tsx sim/extract-eval-summary.ts DIR...`.
