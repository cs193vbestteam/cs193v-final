# LLM Safety

Updated December 2 against main `d92134a`, using the facts review at `4ad7bb1`. The private chat assistant is the only active Anthropic call. Code chooses the plan and handles routes, rides, and group controls.

## What the assistant can read and send

- Untrusted input: the person's messages, the creator's plan location, and restaurant names that can appear in recent chat replies. Cleaning these strings reduces obvious attacks; it does not make them trusted instructions.
- Sensitive data: this person's chat, preferences, starting-point label, ride answers, and remembered preferences while a reuse offer is open. Other members' private records, account details, and application secrets are not added to the request.
- Communication: the reply goes back to the same authenticated user. The model has no browsing, database-query, messaging, or arbitrary HTTP tool. Its only tool, `record_preferences`, proposes data for the server to check.

Our boundary is that untrusted text cannot give the model access to other people's records or a general way to send private text elsewhere. We no longer describe every answer as private: structured ride answers are used in the group's named ride plan. That is a limited sharing path, handled by code, not a channel for publishing the assistant's reply or notes.

## Controls in code

- `sendMessageAction` gets identity from the session. `events.ts` checks plan membership and reads this person's messages and state. Guests also have a session and membership; they do not need an email or password to join.
- The request contains up to 20 recent messages, the person's state, plan date and location, and code-written status lines for travel, rides, quick places, and memory. The plan location and Google place names pass `cleanPlaceName`; the location is labelled as a fact, not an instruction. A cleaned restaurant name can re-enter the prompt through chat history.
- `assistant.ts` validates each update block with Zod. Code maps food words, times, and restaurant names. Suggested “closest” cuisines must be in the lookup table, with at most five kept. `forget` can remove only supported items.
- A bare number without a numeric question records nothing and gets a clarification. Code also handles some known model mistakes, such as misplaced update blocks, “no spicy” becoming an avoided food, and a corrected restaurant spelling replacing the old one.
- Ride and quick-place updates are accepted only after the relevant question or when the message actually mentions the topic. Recording zero seats needs the ride-question context or words saying there is no room. Code also reads explicit seat offers such as “I can take two.” The ride question warns that the plan names people.
- If `onTopic` is false, code drops the model's update and replaces the reply with a fixed refusal followed by an allowed question or closing line. Whether the flag is correct still depends on the model.
- Replies render as React text. Chat text and private notes are not copied into the public plan, and notes are not part of the optimizer's input schema.

## Sharing and outside requests

The group can see rides by name, option likes, and the creator's pick, as well as restaurants and times. The server attaches identities; the model does not choose a recipient or supply public explanatory text. A driver's route link includes riders' starting coordinates. This is a real exception to keeping starting points private, and the ride and privacy notices describe it.

The server can send starting-location text to Google for geocoding and requested restaurant names to Places Text Search. Other Google calls include plan-location autocomplete, food/diet searches, and Routes requests with coordinates. Endpoints and request types are fixed by code; there is no model-selected destination. These are still data disclosures, described in AI-CONSENT.md.

An incorrect model interpretation can still produce an incorrect ride answer or preference. The guards narrow when updates are accepted; they do not prove that every interpretation is right. Refusal scores alone are not evidence that all output paths are safe.

## Memory and limits

On “I'm done,” registered users' diet, allergies, food restrictions, starting point, travel mode, seats, and quick-place answer can be remembered in encrypted account storage. Code offers these in the next plan and applies them only after confirmation. Bare yes/no answers and partial confirmations are also handled by code. Guests have no cross-plan memory. Account controls let users forget remembered items.

Inputs are capped at 500 characters and model reply text at 400, before code-added notices. Model calls use at most 512 output tokens and a 15-second timeout. The conversation turn setting is now 10. Other defaults are 30 messages per person per 10 minutes, 300 model calls per plan per day, six planning runs per plan per day, and monthly model budgets of $1 per person and $10 for the app. Spending checks can switch chat to the rule-based fallback, which calls no model.

The old negotiation engine is not called by the current result flow. Repeated plans and extra accounts remain separate ways to infer preferences from outcomes; chat isolation does not remove that risk.
