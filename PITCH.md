# SafePath: MVP and pitch notes (team PAN MAN)

## What is an MVP?
Minimum Viable Product = the smallest version that really does the one job that matters, so real people can try it and tell you if it is useful. It is not the finished product. Judges look for: a clear problem, a working core flow, and an honest list of what is next.

**Our MVP promise:** *a woman travelling in an Indian city can pick the safest route, book any ride app, and her family is alerted automatically if she goes quiet.*

Working today: accounts with phone OTP and bot protection, real database, ranked safe routes, fare estimates, carpool, live link, one-tap SOS, off-route check, automatic lost-contact SOS to the safety circle, profile and trip history.
Not built yet (say this proudly, it is the roadmap): real ride booking and payments, driver verification, SMS in production (needs paid Twilio + DLT), native app for background tracking, police integration, a trained safety model.

## "Uber, Ola and Rapido already exist. Why SafePath?"
1. **We do not compete with them, we sit on top of them.** They move you. We make the trip *safe*. Book on any app; SafePath runs alongside.
2. **Their safety tools are an afterthought.** Choosing the safest route (not the fastest), ranked green / orange / red from daylight, main roads, help points and community reports, is not what a ride app optimises. Their goal is the quickest pickup.
3. **Works for every way of travelling.** Walking, auto, bike, cab, the metro last mile. Ride apps only cover their own rides.
4. **Family stays in the loop with no app install** for them: a private link, and the server alerts them by itself if she goes silent (dead-man's switch).
5. **Women-first community layer.** Women-only carpool, reports from real verified accounts, help points (police, pharmacies, shops) along the way.
6. **Neutral.** If Uber, Ola or Rapido change, SafePath still works. It could even be a partner or plug-in for them.

One-line answer: *"Uber gets you a ride. SafePath gets you home safely, whichever app you use."*

## Likely questions
- **Is the fare real?** An estimate from a formula; we never claim a booking.
- **How do you stop fake accounts?** Phone OTP + honeypot + timing + proof-of-work + rate limits (+ Turnstile). See the in-app "How SafePath stops bots".
- **Why is the OTP on screen?** Demo mode, because SMS providers need paid setup and Indian DLT registration. One switch (Twilio keys) turns real SMS on.
- **Business model?** Free for riders; B2B for campuses, companies with night shifts, and ride-app / insurance partnerships; anonymised safety insights for cities.
- **Privacy?** Location is shared only while a trip is active, only through a private link; phone numbers are hidden in admin views.
- **What if the phone is off?** Web apps cannot run in the background; the server notices the silence after the set minutes and alerts. A native app is the next step.

## 3-minute demo script
1. Landing page, sign up with phone (show demo OTP and the bot-protection box).
2. Search Pune Station to Airport, show green/orange/red, prices, help-point symbols.
3. Pick a route, add Dad to the safety circle, Start trip: calm screen.
4. Open Profile and come back: everything is still there.
5. Show the live link on a second phone, press SOS.
6. Explain the lost-contact alert (set `LOST_CONTACT_MIN=1` before the demo to show it live).
7. Profile: trip saved. Admin page: usage numbers.

## Replit in plain words
Replit is an online computer that runs your project 24/7 and gives it a web address. **Files** = your code. **Run** = starts `node start.js`. **Secrets** = private settings (keys) that never go in GitHub. **Publish / Deploy** = gives a permanent https link (use this for judges, the dev preview link sleeps). **Git panel** = saves your code to GitHub. Data on Replit can reset when you republish, so add the two Supabase secrets to keep accounts and trips.

## How to show the "phone switched off" alert live
1. Secrets: `LOST_CONTACT_MIN=1`, `PUBLIC_URL=<your https link>`. Add Dad in Safety circle. Use a Reserved VM / always-on deployment (a sleeping server cannot run the timer).
2. Start a trip. Open the live link on a second device.
3. Demo tools > "Simulate phone switched off" (or really enable airplane mode).
4. In 1 to 1.5 minutes the live link turns red "We lost contact" and Profile > "Safety alerts sent" shows the text Dad receives. Real SMS needs Twilio keys.
