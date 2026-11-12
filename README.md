# SafePath

Women-first travel safety: safety-scored routes (green = safest, orange = next, red = least safe), bike / auto / cab fare estimates, carpooling for autos and cabs, live location sharing with your safety circle, SOS, and community reports.
Built for CoNSTruct 2.0 (team PAN MAN). Zero npm dependencies: `npm start` is all you need.

## What is inside

| Feature | How it works |
|---|---|
| Landing page + dark mode | `/` is the landing page with separate Log in / Sign up (both by phone number). After login you land in the app at `/app.html`; logged-out visitors are sent back to `/`. The moon / sun button switches dark mode (remembered). |
| Profile + remember me | `/profile.html`: edit name, email, city, set an optional password (scrypt-hashed), see your activity. Login lasts 30 days on a device (HttpOnly cookie; the session is stored in the database, so it survives server restarts). |
| Accounts | Phone number + one-time code (OTP). No passwords. Sessions are HttpOnly cookies, stored hashed. |
| Bot protection | Honeypot, timing, proof-of-work, rate limits, optional Cloudflare Turnstile (see below). |
| Database | Every user, contact, trip, carpool ride, report and event is stored. SQLite file by default, **Supabase (hosted Postgres)** when you add two secrets. |
| Route safety | Heuristic 0-100 score (daylight, main roads, detour, help points, reports). Ranked: safest green, next orange, last red. |
| Book in your app | Under the prices: Uber (opens with pickup and drop filled in), Ola and Rapido open their sites. SafePath never takes the booking; you book there, then tap Start safe trip so family can follow. |
| Prices | Bike / Auto / Cab Mini / Cab Sedan estimates under every route (distance, time, rush hour / night). **Estimates, not bookings.** |
| Carpool | Auto and cab rides only. Matches same direction, both ends within 800 m of the route, leaving within 45 min, free seat. Women-only rides for members who self-declare. |
| Journey mode | Starting a trip opens a calm "Relax, we are here" screen (breathing animation, live-share status, SOS). Route watch only arms once you are actually on your route, so no false alarms. Finished trips are saved to your profile with distance and history. |
| Safety circle | Contacts saved in the database. "Share live" starts a private trip link and opens WhatsApp / SMS pre-filled. |
| Lost-contact SOS | While a journey is live the phone checks in every 45 s (and sends its location). If the server hears nothing for `LOST_CONTACT_MIN` minutes (default 8) it raises an **SOS by itself** and texts everyone in the safety circle with the last known location (real SMS needs Twilio; without it the alert is recorded and shown on the live link). A manual SOS texts the circle too. Alerts fire once per trip; after a server restart trips get a grace period. |
| Arrival check-in | When she ends a trip the safety circle gets "reached safely". Alert and SOS texts include the ride (vehicle type, number plate, driver). Every alert, and the exact text sent, is listed on the profile page ("Safety alerts sent"). |
| SOS siren | Pressing SOS starts a loud two-tone siren, vibration and a flashing screen until stopped. |
| Demo: phone off | Demo tools > "Simulate phone switched off" stops all check-ins so you can show the server's lost-contact SOS on one laptop (set `LOST_CONTACT_MIN=1`). |
| Live tracking like a maps app | The live link's dot glides to each new position and the map follows it (drag to stop, "Follow her again" to resume). On the rider's screen the map follows her too, with a "Follow me" button. |
| Arrival detection | Within ~100 m of the destination (two readings), the app asks "You've arrived. End trip?" and one tap ends it and texts the circle. It never ends silently. |
| Share links | Links use `PUBLIC_URL` (your published address). On localhost the app warns that the link will not open on other phones. Optional field: paste the Uber / Ola / Rapido share-trip link and it goes into the family link and alert texts. |
| Password at signup | The sign-up form offers an optional password (8+ characters, stored only as a salted scrypt hash). Next time, "Use my password instead" logs in without a code; the phone code always still works. |
| Remembers your screen | Going to Profile and back (or reloading) restores your places, ranked routes, chosen route, vehicle, tab and any live journey. Ending the trip clears it. |
| Help-point symbols | Police, hospital / clinic, pharmacy, fuel and shop badges are drawn all along every route (brighter on the chosen one), with a legend. Data: OpenStreetMap. |
| Speed | Both places searched at once; routes and detours requested in parallel; **routes and prices appear first**, police / pharmacy scoring refines in the background; results cached 10 min (changing only the time is instant). |

## Run it

```
npm start          # http://localhost:3000
npm test           # 58 backend tests
```

On Replit press Run. After changing code: Stop, Run.

## Secrets (Replit: Tools > Secrets)

| Secret | What for | Needed? |
|---|---|---|
| `ADMIN_KEY` | opens `/admin` (accounts, usage, CSV export). Pick a long random value. | recommended |
| `SESSION_SECRET` | signs login codes; any long random string | recommended |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | store everything in your Supabase project | optional |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM` (or `TWILIO_MESSAGING_SERVICE_SID`) | send real SMS codes | optional |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | Cloudflare captcha | optional |
| `ANTHROPIC_API_KEY` | AI advice text (otherwise rule-based) | optional |
| `LOST_CONTACT_MIN` | minutes of silence before the server auto-raises SOS (default 8) | optional |
| `PUBLIC_URL` | your site address, e.g. `https://safepath.yourname.replit.app` (used in alert texts) | recommended |
| `OTP_MODE=demo` | force demo codes even if Twilio keys exist | optional |

Without Twilio keys the app runs in **demo mode**: the login code is shown on screen, labelled "Demo mode", and the nav bar shows a "Demo mode" pill. This is for judges and testing. It is never presented as real SMS.

## Supabase (real hosted database)

1. supabase.com > your project > **SQL Editor** > run:
```sql
create table if not exists docs (
  coll text not null,
  id text not null,
  data jsonb not null,
  updated_at bigint not null,
  primary key (coll, id)
);
alter table docs enable row level security;  -- no policies: the public key can read nothing
grant usage on schema public to service_role;  -- new Supabase projects need this, or the server gets "permission denied"
grant all on table public.docs to service_role;
```
2. Project Settings > API: copy the **Project URL** and the **service_role** key.
3. Replit Secrets: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`. Keep the service key secret: never put it in code or the browser.
4. Run. The console prints `Supabase connected: N records loaded.` and `/api/health` shows `"database":"supabase"`.

Reads are served from memory; every change is written to Supabase in small batches (retried if the network drops). If Supabase is unreachable at start, the app falls back to the local database and says so.
Local engine: SQLite needs Node 22.13+; on older Node a JSON file is used automatically (`/api/health` tells you which). On Replit's published (autoscale) apps local files may reset on redeploy, which is why Supabase is recommended for the live demo.

## How SafePath stops bots (for the judges)

```
REQUEST CODE (phone number entered)
 1. HONEYPOT    hidden field "website"; humans never see it. Filled -> reject.
 2. TIMING      form sent < 1.2 s after it opened -> reject.
 3. PROOF OF WORK
      server -> random salt + difficulty (16 bits)
      browser: find nonce where SHA256(salt:nonce) starts with 16 zero bits (~65k tries)
      server : verifies with ONE hash. Each puzzle works once, expires in 5 min.
      A phone solves it in a blink; a bot firing thousands of requests pays for each.
 4. RATE LIMITS per IP, 3 codes / 10 min per phone number, 30 s resend wait.
 5. (optional) Cloudflare Turnstile token verified server-side.
VERIFY CODE
 6. Code = 6 random digits, stored only as a keyed hash (HMAC), expires in 5 min,
    one use, destroyed after 5 wrong tries.
 7. New number -> short-lived signed ticket -> name step -> account created.
 8. Session = random 256-bit token in an HttpOnly cookie; server stores only its hash.
 9. API calls must be JSON (blocks cross-site form posts).
```

Phone numbers: exactly 10 digits starting 6-9 (the input strips everything else and understands pasted `+91 98765 43210`); validated again on the server.

## Honest limits
- Lost-contact alerts: a website cannot run when a phone is locked or offline, so the app keeps the screen awake and checks in; if the phone dies or loses signal for the full threshold, the server alerts. It cannot tell a dead battery from danger, so a false alarm is possible. Texts need Twilio.

* Fares are estimates from a formula. SafePath does not dispatch drivers or take payments.
* Carpool is member-to-member matching; women-only is self-declared. Meet in public places.
* Real SMS needs a provider. Twilio trial accounts only text verified numbers, and sending to India needs DLT registration for production.
* Safety scores are a heuristic. The trained model (LightGBM / street imagery) from the proposal is future work.
* Map data is OpenStreetMap; coverage varies.

## Layout

```
start.js            entry point (connects Supabase first if configured)
server.js           HTTP API + static files
lib/db.js           document store (memory + SQLite / JSON / Supabase)
lib/supabase.js     Supabase REST store
lib/auth.js         OTP login, bot checks, sessions
lib/rides.js        fare estimates + carpool matching
lib/scoring.js      route safety score
lib/providers.js    geocoding / routing / help points (OpenStreetMap services)
lib/insights.js     AI advice (Claude) with rule-based fallback
public/             index.html, style.css, auth.js, script.js, track.html, admin.html
test/run.js         backend tests
```
