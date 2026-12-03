Three APIs we are paying for:
1. Claude api
2. Google Places: a geocode and nearby searches
3. Neon: for storage and compute

Limits:
Whole app:
1. 10 dollars for the whole app per month to avoid over cost.

Claude:
1. chat limitation: 30 messages per person per 10 mins, messages limited to 500 characters, replies at 400 characters, 512 tokens output per chat call
2. 300 chat calls per plan per day, everyone's chat is accumulated
3. each person is given 1 dollar per month for Claude, reset every calendar month. 1 dollar is about a thousand messages. It is 1/10 of the app total, so one person can't use up everyone's month.
4. Finding the plan is done by the optimizer in code, hard-coded,  so it calls no model and costs nothing. The app reuses rule-based code when a cap is hit.

Google places:
1. each plan makes 1 Places text search (to locate the plan) and 1 general nearby search when it is created. Once everyone finishes, 7 more searches max per plan. 20 places each at most, so 160 places max. All are Places API (New) calls.
2. place photos on the list of options: up to 3 per place, fetched only when someone opens the list, through the app so the key stays on the server. 200 per person per hour, and 1,000 for the whole app per 30 days (Google's free monthly allowance); past that the list shows no photos. The browser keeps each one for a day.
3. each person's trip time and distance to the places on a plan's list come from Google's Routes API (one route matrix call, up to 6 places). Kept on the server for 6 hours, 30 calls per person per hour, and 1,500 calls for the whole app per 30 days (about 9,000 elements, inside the free monthly allowance); past that no trip times are shown.
4. To control cost on the Google API side, we restricted the key to two APIs: Places API (New) and Routes API. So even if someone gained access to our API key, they could not do anything with it except make Places and Routes calls. Also, since I am still in the free trial period of Google Cloud, the quota for each API is capped and not editable. If we end up moving to a more official pipeline, we will set a specific daily quota for each API to control the cost. 
5. Furthermore, we set a usage alert in the Google Cloud console to catch unusual traffic early.

Accounts and logins (Neon):
1. 10 new accounts per IP per hour, 10 login attempts for each email, 50 for each IP per 15 minutes

Plan limits:
1. each person can only create 10 plans a day
2. each plan can be decided at most 6 times a day, and only after someone changes an answer. This doesn't cost model calls, but it limits re-runs
3. each plan has a member cap set by the creator 12cap.