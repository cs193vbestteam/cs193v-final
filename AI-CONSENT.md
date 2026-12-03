# AI Consent

Settle uses Anthropic's Claude API for the private chat. Code chooses the restaurant and time. Updated December 2 against main `d92134a`, using the facts review at `4ad7bb1`.

## What we learned from Anthropic's policies

The policy review below is from November 17. We have not rechecked the provider pages for this December update.

- Commercial API inputs and outputs are not used for training by default. Explicit feedback or opting in can allow training use. Settle has no feedback-sharing feature. [Training policy](https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training)
- The commercial retention policy said inputs and outputs are deleted within 30 days, with exceptions including policy enforcement and legal requirements. Flagged content could be kept for up to two years and safety classification scores for up to seven years. [Retention policy](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data)
- The API documentation used different wording: conversation content was not retained by default, except for certain models. We therefore did not promise immediate deletion. [API data handling](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)

The app uses the standard Messages API. The review does not verify the provider account's retention agreement or settings.

## What goes to Claude

Each request includes up to 20 recent messages, the person's recorded preferences, our instructions, and the plan's date and location. It also includes their starting-point label and status lines about rides and quick counter places. While a memory offer is open, it includes what was remembered from their earlier plans. That offer is also in the stored opening message.

Preferences can include budget, availability, diet, allergies, food and place preferences, named restaurants, travel mode, and ride answers. We do not add the user's account name, email, account ID, invite code, or other members' private records. Personal details typed into chat still go with the message. Stored starting coordinates are not added to the model prompt.

When you use the microphone, your browser handles speech recognition through its provider (Google in Chrome, Apple in Safari). Settle never receives the audio. The transcript appears in the message box for you to review or edit. Settle handles it like any other chat message once you press Send.

## What goes to Google

These are separate service calls, not additional AI calls:

- Plan-location text as it is typed, for autocomplete, and the chosen area for restaurant searches.
- Starting-location text, for geocoding.
- Names of requested restaurants that need a separate lookup.
- The group's requested food categories and diets, near the plan's area, without saying who requested them.
- The viewer's starting coordinates and restaurant coordinates, for Routes API travel estimates.

If people answer about rides, a driver's route link includes riders' starting coordinates. The ride plan also shows names. Chat and allergy notes are not published with it.

## How users are told

The chat has a notice available before typing. Its visible title is “Processed by Anthropic's Claude. Where your messages go.” Opening it shows:

Your messages and meal preferences are sent to Anthropic's Claude. Anthropic does not use API chats for training by default. Its standard retention policy is up to 30 days, with longer retention for flagged content or legal requirements. Your group sees the plan, not your chat. If you answer about rides, the plan shows your name with your ride.

It links to `/privacy`, which links to the provider policies and explains storage, rides, and deletion. This puts the explanation beside the chat instead of behind an agreement checkbox. The detailed text is collapsed by default, so users can miss it if they do not open the notice.

The chat opens on a greeting screen under the heading “Your private assistant.” The disclosure is below the message box.

Users cannot choose a non-AI chat mode. Automatic fallback after an error or spending limit is not an opt-out.

## Storage and memory

Chats and preferences are encrypted in Settle's database; the server can decrypt them. On “I'm done,” registered accounts can also keep diet, allergies, foods ruled out or avoided, starting point, travel mode, car seats, and the quick-place answer for later plans. Guests have no cross-plan memory.

When there are details to reuse, the greeting shows the confirmation offer before the user types their first message. It uses the same wording as the offer sent to Claude. Users can view and forget remembered details on `/account`.

Leaving a plan removes the person's records from that plan; deleting a plan removes its plan records. Neither clears account memory. Deleting the account removes its memory too. Records do not currently expire automatically.

The privacy page also explains how we use Google Routes, look up restaurants by name, and suggest locations as users type. Its list of what Claude receives includes the plan's date and location and the words the user used to describe where they are coming from.
