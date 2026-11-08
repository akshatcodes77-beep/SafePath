# SafePath (CoNSTruct 2.0 MVP)

Safety-scored routes, live trip sharing and one-tap SOS for women travelling alone.

## Run it (Replit or your laptop)

Needs Node 18+. **No `npm install` is required** (there are no dependencies).

```
npm start
```

The server listens on `process.env.PORT` (Replit sets this) or `3000`, on `0.0.0.0`.
On Replit press **Run**, then open the Webview/Preview.

### Replit setup checklist
1. Create a Node.js Repl (or import the GitHub repo).
2. Make sure `.replit`, `package.json`, `server.js`, `lib/` and `public/` are all in the Repl root.
3. Press **Run**.
4. Optional: for real Claude advice, open **Tools -> Secrets** and add `ANTHROPIC_API_KEY`.
   Without it SafePath uses a rule-based explanation, so the demo never breaks.
   Never paste the key into code or commit it to GitHub.
5. Deploy (Publish) when ready and use that link for the milestone form.

## What works today
| Feature | How |
|---|---|
| Route alternatives on a map | Any place in India. OpenStreetMap routing (walk or auto/cab) through our server, Leaflet map with standard OSM tiles (no API key) |
| Safety score per route (0-100) | `lib/scoring.js`: time of day, main-road share, community reports, trip length. Transparent breakdown, never a guarantee |
| AI advice | Claude API (`lib/insights.js`) with automatic rule-based fallback |
| Place suggestions | Uber-style type-ahead (Photon, backup Nominatim): ranked near you, with place type icons, keyboard support, recent places and a "Use my current location" option |
| Pin on map | Tap the pin button, then tap the map, to set a start or destination when search can't find it |
| Help points | Police, hospitals, pharmacies, fuel stations and shops within 250 m of each route (OpenStreetMap Overpass) feed the score and show on the map |
| Open in Google Maps | One tap opens the selected route in Google Maps (no API key needed) |
| Community reports | Tap the map to report poorly lit / isolated / harassment / feels-safe spots. Reports change scores for nearby routes and fade over time |
| Live journey sharing | Share a link; trusted contacts see location, route and status on `/track.html` |
| Auto alert if you leave the route | 250 m off-route for two updates -> "Are you OK?" -> automatic SOS after 30 s |
| SOS | Floating button: call 112 / 1091, pre-filled WhatsApp/SMS to trusted contacts with location + live link |
| Demo tools | "Simulate walk" and "Simulate off-route" so judges can see tracking without walking |

## Honest limits (say these in the pitch, judges like it)
- The score is a **heuristic**, not yet the LightGBM + Mapillary model from the deck. `scoreRoutes()` in `lib/scoring.js` is the seam where that model plugs in.
- Browsers cannot send SMS/WhatsApp silently. The MVP opens a pre-filled message. Fully automatic alerts need Twilio / WhatsApp Business API.
- Trips and tracking live in server memory (cleared on restart). Reports are saved to `data/reports.json`.
- Walking companions and a verified-reports pipeline are roadmap items.
- Free public map/routing services are used, fine for a demo, not for production traffic.

## Project layout
```
server.js          HTTP server + API (no dependencies)
lib/providers.js   place search, routing and help-point lookups with provider fallback
lib/scoring.js     safety scoring engine
lib/insights.js    Claude advice + fallback
public/            index.html, script.js, style.css, track.html
test/run.js        npm test (32 checks)
```

## Demo script (2 minutes)
1. Click **Try a sample journey (Pune)** at 10 PM and look at the three routes.
2. Change travel time to 1 PM: scores rise. Explain why.
3. Add a trusted contact, tap **+ Report a spot** on a route, submit: the score drops live.
4. **Start journey**, open the share link in a second tab, run **Simulate off-route**.
5. Let the alert count down or press **Send SOS now**: second tab turns red.
