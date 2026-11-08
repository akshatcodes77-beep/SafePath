'use strict';
/**
 * SafePath route-safety scoring (MVP heuristic engine).
 *
 * This is deliberately simple and transparent. It does NOT claim a route is safe;
 * it gives an indicative score from signals we can actually observe today:
 *   - time of day (daylight / typical street activity)
 *   - share of the route on main roads (proxy for lighting + footfall)
 *   - community reports near the route (recency-weighted)
 *   - exposure (how long the trip takes compared with the fastest option)
 *   - help points (police, hospitals, pharmacies, shops) near the route
 *
 * The scoring interface (scoreRoute) is the seam where a trained model
 * (e.g. LightGBM + street-level imagery features) can replace the heuristics later.
 */

const EARTH_RADIUS_M = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

function haversine(a, b) {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Distance in metres from point p to segment a-b (all [lat, lng]). */
function pointToSegment(p, a, b) {
  const kx = Math.cos(toRad(p[0])) * ((EARTH_RADIUS_M * Math.PI) / 180);
  const ky = (EARTH_RADIUS_M * Math.PI) / 180;
  const bx = (b[1] - a[1]) * kx;
  const by = (b[0] - a[0]) * ky;
  const px = (p[1] - a[1]) * kx;
  const py = (p[0] - a[0]) * ky;
  const len2 = bx * bx + by * by;
  let t = len2 === 0 ? 0 : (px * bx + py * by) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - t * bx, py - t * by);
}

function distanceToRoute(point, coords) {
  if (!coords.length) return Infinity;
  if (coords.length === 1) return haversine(point, coords[0]);
  let best = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    const d = pointToSegment(point, coords[i], coords[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Severity weights for community report categories. Negative = reassuring. */
const REPORT_WEIGHTS = {
  harassment: 1.0,
  suspicious: 0.7,
  poorly_lit: 0.6,
  isolated: 0.5,
  other: 0.3,
  safe_spot: -0.3,
};
const REPORT_CATEGORIES = Object.keys(REPORT_WEIGHTS);

const MAIN_ROAD_RE =
  /(highway|expressway|bypass|ring road|main road|main rd|avenue|boulevard|\bnh[\s-]?\d|\bsh[\s-]?\d|\bmh[\s-]?\d)/i;

/** Share (0..1) of route distance on roads that look like main roads. null if unknown. */
function mainRoadShare(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let total = 0;
  let main = 0;
  for (const s of steps) {
    const d = Number(s && s.distance) || 0;
    if (d <= 0) continue;
    total += d;
    const name = String((s && s.name) || '');
    const ref = String((s && s.ref) || '');
    if (ref || MAIN_ROAD_RE.test(name)) main += d;
  }
  return total > 0 ? main / total : null;
}

/** Ambient daylight (0..1) and typical street activity (0..1) for an hour of day. */
function timeProfile(hour) {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  let daylight;
  if (h >= 7 && h < 17) daylight = 1;
  else if (h >= 17 && h < 19) daylight = 0.8;
  else if (h >= 19 && h < 21) daylight = 0.55;
  else if (h >= 5 && h < 7) daylight = 0.6;
  else daylight = 0.4;

  let activity;
  if (h >= 7 && h < 10) activity = 0.85;
  else if (h >= 10 && h < 17) activity = 0.75;
  else if (h >= 17 && h < 21) activity = 0.9;
  else if (h >= 21 && h < 23) activity = 0.5;
  else if (h >= 5 && h < 7) activity = 0.45;
  else activity = 0.2;

  return { daylight, activity };
}

function reportPenalty(coords, reports, now, radiusM = 120) {
  let penalty = 0;
  let count = 0;
  for (const r of reports) {
    const w = REPORT_WEIGHTS[r.category];
    if (w === undefined) continue;
    if (distanceToRoute([r.lat, r.lng], coords) > radiusM) continue;
    const ageDays = Math.max(0, (now - r.createdAt) / 86400000);
    const recency = Math.pow(0.5, ageDays / 45); // half-life 45 days
    penalty += w * recency;
    count++;
  }
  return { penalty: Math.max(0, penalty), count };
}

function labelFor(score) {
  if (score >= 75) return 'Safer';
  if (score >= 55) return 'Moderate';
  return 'Use caution';
}

/**
 * @param routes [{ id, coords:[[lat,lng]], distance(m), duration(s), steps? }]
 * @param ctx    { hour:number, reports:[{lat,lng,category,createdAt}], now?:number }
 */
function scoreRoutes(routes, ctx) {
  const now = ctx.now || Date.now();
  const hour = Number.isFinite(ctx.hour) ? ctx.hour : new Date(now).getHours();
  const reports = ctx.reports || [];
  const { daylight, activity } = timeProfile(hour);
  const minDuration = Math.min(...routes.map((r) => r.duration || Infinity));

  return routes.map((route) => {
    const share = mainRoadShare(route.steps);
    const shareKnown = share !== null;
    const s = shareKnown ? share : 0.5;

    const visibility = clamp(daylight + (1 - daylight) * s * 0.7, 0, 1);
    const act = clamp(activity * (0.55 + 0.45 * s), 0, 1);
    const detour = minDuration > 0 && route.duration ? route.duration / minDuration - 1 : 0;
    const exposure = clamp(1 - detour * 1.2, 0.3, 1);

    // Help points (police, hospitals, pharmacies, open shops) near the route.
    const helpKnown = Number.isFinite(route.helpPoints) && route.helpPoints >= 0;
    const km = Math.max((route.distance || 0) / 1000, 0.3);
    const support = helpKnown ? clamp(route.helpPoints / km / 3, 0, 1) : 0.5;

    const base = 0.35 * visibility + 0.3 * act + 0.2 * exposure + 0.15 * support;
    const { penalty, count } = reportPenalty(route.coords, reports, now);
    const multiplier = clamp(Math.exp(-0.35 * penalty), 0.3, 1);
    const score = Math.round(clamp(base * multiplier, 0, 1) * 100);

    const notes = [];
    if (daylight < 0.6) notes.push('Low daylight at this time of day.');
    if (shareKnown && s >= 0.5) notes.push('Large part of the route is on main roads.');
    if (shareKnown && s < 0.2) notes.push('Mostly smaller roads or lanes.');
    if (!shareKnown) notes.push('Road type data unavailable for this route.');
    if (count > 0 && penalty > 0.2) notes.push(`${count} community report(s) near this route.`);
    if (count > 0 && penalty <= 0.2) notes.push('Nearby community reports are mostly reassuring.');
    if (helpKnown && support >= 0.5) notes.push('Several help points (police, pharmacies, shops) are close to this route.');
    if (helpKnown && support < 0.15) notes.push('Few help points (police, pharmacies, shops) found near this route.');
    if (!helpKnown) notes.push('Help-point data unavailable for this route.');
    if (detour > 0.15) notes.push(`About ${Math.round(detour * 100)}% longer than the fastest option.`);

    const confidence = shareKnown && (count > 0 || reports.length > 0 || helpKnown) ? 'medium' : 'low';

    return {
      id: route.id,
      score,
      label: labelFor(score),
      confidence,
      breakdown: {
        visibility: Math.round(visibility * 100),
        activity: Math.round(act * 100),
        exposure: Math.round(exposure * 100),
        support: Math.round(support * 100),
        helpPoints: helpKnown ? route.helpPoints : null,
        reportsNearby: count,
        reportImpact: Math.round((1 - multiplier) * 100),
      },
      mainRoadShare: shareKnown ? Math.round(share * 100) : null,
      notes,
    };
  });
}

module.exports = {
  haversine,
  pointToSegment,
  distanceToRoute,
  mainRoadShare,
  timeProfile,
  scoreRoutes,
  labelFor,
  REPORT_CATEGORIES,
  REPORT_WEIGHTS,
};
