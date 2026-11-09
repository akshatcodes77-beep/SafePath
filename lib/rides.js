'use strict';
/**
 * Fare estimates and carpool matching (pure functions, easy to test).
 *
 * IMPORTANT: fares are ESTIMATES from a transparent formula (base + per km + per minute,
 * minimum fare, time-of-day multiplier). SafePath does not dispatch drivers or take payment:
 * riders book with the app of their choice and use SafePath to travel with live sharing.
 */

const VEHICLES = [
  { id: 'bike', name: 'Bike', icon: '🏍️', seats: 1, base: 15, perKm: 5.5, perMin: 0.5, min: 25, speed: 0.85 },
  { id: 'auto', name: 'Auto', icon: '🛺', seats: 3, base: 25, perKm: 11, perMin: 0.8, min: 40, speed: 1.1 },
  { id: 'cab_mini', name: 'Cab Mini', icon: '🚗', seats: 4, base: 40, perKm: 13, perMin: 1.2, min: 80, speed: 1 },
  { id: 'cab_sedan', name: 'Cab Sedan', icon: '🚙', seats: 4, base: 55, perKm: 16, perMin: 1.5, min: 110, speed: 1 },
];

const round5 = (n) => Math.max(5, Math.round(n / 5) * 5);

function surge(hour) {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if ((h >= 8 && h < 10) || (h >= 17 && h < 21)) return 1.2; // office rush
  if (h >= 23 || h < 5) return 1.25; // late night
  return 1;
}

function estimateFares({ distanceM, durationS, hour }) {
  const km = Math.max(0, Number(distanceM) || 0) / 1000;
  const min = Math.max(0, Number(durationS) || 0) / 60;
  const mult = surge(Number.isFinite(hour) ? hour : 12);
  return VEHICLES.map((v) => {
    const typical = round5(Math.max(v.min, v.base + v.perKm * km + v.perMin * min) * mult);
    return {
      id: v.id,
      name: v.name,
      icon: v.icon,
      seats: v.seats,
      etaMin: Math.max(1, Math.round(min * v.speed)),
      typical,
      low: round5(typical * 0.9),
      high: round5(typical * 1.1),
      busy: mult > 1,
    };
  });
}

// ------------------------------------------------------------------ geometry
const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

/** Closest point on a polyline: { dist (m), pos (segment index + fraction) }. */
function project(p, coords) {
  const kx = Math.cos(toRad(p[0])) * ((R * Math.PI) / 180);
  const ky = (R * Math.PI) / 180;
  let best = { dist: Infinity, pos: 0 };
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const bx = (b[1] - a[1]) * kx;
    const by = (b[0] - a[0]) * ky;
    const px = (p[1] - a[1]) * kx;
    const py = (p[0] - a[0]) * ky;
    const len2 = bx * bx + by * by;
    let t = len2 === 0 ? 0 : (px * bx + py * by) / len2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(px - t * bx, py - t * by);
    if (d < best.dist) best = { dist: d, pos: i + t };
  }
  return best;
}

const MATCH_RADIUS_M = 800;
const MATCH_WINDOW_MS = 45 * 60e3;

/**
 * Which posted rides could this rider join?
 * Same direction (pickup before drop-off along the route), both ends near the route,
 * leaving within 45 minutes, a free seat, and women-only rides only for self-declared women.
 */
function matchOffers(offers, req, now = Date.now()) {
  const out = [];
  for (const o of offers) {
    if (o.status !== 'open') continue;
    if (o.userId === req.userId) continue;
    if (o.departAt < now - 15 * 60e3) continue;
    const seatsLeft = o.seats - (o.riders || []).length;
    if (seatsLeft <= 0) continue;
    if ((o.riders || []).some((r) => r.userId === req.userId)) continue;
    if (o.womenOnly && !req.isWoman) continue;
    const timeDiff = Math.abs(o.departAt - req.departAt);
    if (timeDiff > MATCH_WINDOW_MS) continue;
    if (!Array.isArray(o.route) || o.route.length < 2) continue;
    const pick = project([req.from.lat, req.from.lng], o.route);
    const drop = project([req.to.lat, req.to.lng], o.route);
    if (pick.dist > MATCH_RADIUS_M || drop.dist > MATCH_RADIUS_M) continue;
    if (!(pick.pos < drop.pos - 0.01)) continue;
    out.push({
      offer: o,
      seatsLeft,
      pickupDistM: Math.round(pick.dist),
      dropDistM: Math.round(drop.dist),
      timeDiffMin: Math.round(timeDiff / 60000),
      farePerPerson: o.fareTotal ? round5(o.fareTotal / ((o.riders || []).length + 2)) : null,
    });
  }
  out.sort((a, b) => a.timeDiffMin - b.timeDiffMin || a.pickupDistM + a.dropDistM - (b.pickupDistM + b.dropDistM));
  return out;
}

module.exports = { VEHICLES, estimateFares, surge, project, matchOffers, MATCH_RADIUS_M, MATCH_WINDOW_MS };
