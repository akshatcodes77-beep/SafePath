'use strict';
/**
 * SafePath server: zero npm dependencies (Node 18+; SQLite storage needs Node 22.13+, otherwise a JSON file is used).
 *
 * Public:   GET /api/health /api/me /api/reports /api/trips/:id   POST /api/score /api/insights /api/events
 *           GET /api/geocode /api/reverse /api/help /api/diag     POST /api/route
 * Login:    GET /api/auth/challenge   POST /api/auth/otp/request /api/auth/otp/verify /api/auth/signup /api/auth/logout
 * Needs login: POST /api/reports /api/trips   GET/POST /api/contacts   DELETE /api/contacts/:id
 *           POST /api/carpool /api/carpool/search /api/carpool/:id/join|leave|cancel   GET /api/carpool/mine
 * Admin:    GET /api/admin/stats /api/admin/export   (needs ADMIN_KEY)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { scoreRoutes, REPORT_CATEGORIES } = require('./lib/scoring');
const { getInsight } = require('./lib/insights');
const providers = require('./lib/providers');
const { createDb } = require('./lib/db');
const { createAuth, twilioSend, HttpError, validPhone, cleanName, sha256hex } = require('./lib/auth');
const { estimateFares, matchOffers } = require('./lib/rides');
const { rateLimited } = require('./lib/ratelimit');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_BODY = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// ------------------------------------------------------------------ database
const db = createDb({ dir: DATA_DIR, engine: process.env.DB_ENGINE || 'auto' });
const auth = createAuth(db);

// One-time import of reports saved by older versions.
if (db.count('reports') === 0) {
  try {
    const old = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'reports.json'), 'utf8'));
    if (Array.isArray(old)) old.slice(-5000).forEach((r) => db.insert('reports', r));
  } catch (_) { /* nothing to import */ }
}
let reports = db.find('reports').sort((a, b) => a.createdAt - b.createdAt);

const trips = new Map(); // live trips: positions stay in memory, the rest is saved to the database
for (const t of db.find('trips', (x) => (x.status === 'active' || x.status === 'sos') && Date.now() - (x.lastUpdate || x.startedAt) < 12 * 3600e3)) {
  trips.set(t.id, { ...t, rehydrated: true, positions: t.lastPos ? [t.lastPos] : [] });
}
function saveTrip(t) {
  const { positions, ...doc } = t;
  db.insert('trips', doc);
  t.persistedAt = Date.now();
}
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of trips) {
    const idle = now - (t.lastUpdate || t.startedAt);
    if ((t.status === 'ended' && now - t.endedAt > 2 * 3600e3) || idle > 12 * 3600e3) trips.delete(id);
  }
}, 10 * 60e3).unref();

// ------------------------------------------- lost-contact watch (dead-man's switch)
// A live trip must check in (location or heartbeat). If it goes silent for LOST_CONTACT_MIN
// minutes the SERVER raises an SOS and messages the person's safety circle by itself.
const LOST_MS = (Number(process.env.LOST_CONTACT_MIN) || 8) * 60e3;
const smsReady = () => Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && (process.env.TWILIO_FROM || process.env.TWILIO_MESSAGING_SERVICE_SID));
let sendAlertSms = twilioSend; // replaceable in tests
const bootAt = Date.now();
const PUBLIC_URL = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');

async function notifyCircle(trip, reason) {
  const user = db.get('users', trip.userId);
  const contacts = db.find('contacts', (c) => c.userId === trip.userId);
  const who = (user && user.name) || 'Your contact';
  const link = `${PUBLIC_URL()}/track.html?id=${trip.id}`;
  const v = trip.vehicle || {};
  const VN = { bike: 'bike', auto: 'auto', cab_mini: 'cab', cab_sedan: 'cab' };
  const ride = [VN[v.type], v.number && String(v.number).toUpperCase(), v.driver && 'driver ' + v.driver].filter(Boolean).join(', ');
  const rideTxt = (ride ? ` Ride: ${ride}.` : '') + (v.rideLink ? ` Ride-app trip link: ${v.rideLink}` : '');
  const mins = Math.max(1, Math.round((Date.now() - (trip.lastUpdate || trip.startedAt)) / 60000));
  const msg = reason === 'lost'
    ? `SafePath ALERT: we lost contact with ${who} about ${mins} min ago.${rideTxt} Last known location: ${link} . If you cannot reach them, call 112.`
    : reason === 'arrived'
      ? `SafePath: ${who} has reached safely${trip.to ? ' (' + trip.to + ')' : ''}. Live sharing has stopped.`
      : `SafePath SOS: ${who} pressed SOS on their journey.${rideTxt} Live location: ${link} . Please call them, or 112.`;
  const sent = [];
  for (const c of contacts) {
    let status = 'logged';
    if (smsReady() || sendAlertSms !== twilioSend) {
      try { await sendAlertSms(c.phone, msg); status = 'sms_sent'; } catch (e) { status = 'sms_failed'; }
    }
    sent.push({ name: c.name, phone: String(c.phone).slice(-4).padStart(10, '*'), status });
  }
  const rec = db.insert('alerts', { tripId: trip.id, userId: trip.userId, reason, at: Date.now(), contacts: sent, message: msg });
  return rec;
}

async function sweepTrips(now = Date.now(), lostMs = LOST_MS) {
  const fired = [];
  for (const t of trips.values()) {
    if (t.status !== 'active' || t.autoSos) continue;
    const quiet = now - Math.max(t.lastUpdate || 0, t.lastSeen || 0, t.startedAt || 0);
    if (quiet < lostMs) continue;
    // after a server restart, give phones time to check in again before judging them
    if (t.rehydrated && !t.lastSeen && now - bootAt < lostMs) continue;
    t.autoSos = true;
    t.status = 'sos';
    t.sos = { t: now, reason: 'auto: lost contact', lat: t.lastPos ? t.lastPos.lat : null, lng: t.lastPos ? t.lastPos.lng : null };
    saveTrip(t);
    logEvent('sos', t.userId, null, { reason: 'lost_contact' });
    try { await notifyCircle(t, 'lost'); } catch (e) { console.error('alert failed', e.message); }
    fired.push(t.id);
  }
  return fired;
}
setInterval(() => { sweepTrips().catch(() => {}); }, 30e3).unref();

// -------------------------------------------------------------------- events
const CLIENT_EVENTS = new Set(['app_open', 'search', 'route_selected', 'ride_selected', 'share_live', 'carpool_view']);
let eventsSincePrune = 0;
function logEvent(type, userId, anon, props) {
  let p = props && typeof props === 'object' ? props : {};
  try { if (JSON.stringify(p).length > 400) p = {}; } catch (_) { p = {}; }
  db.insert('events', { ts: Date.now(), type, userId: userId || null, anon: typeof anon === 'string' ? anon.slice(0, 40) : null, props: p });
  if (++eventsSincePrune > 500) {
    eventsSincePrune = 0;
    if (db.count('events') > 60000) {
      const ts = [];
      db.scan('events', (e) => ts.push(e.ts));
      ts.sort((a, b) => a - b);
      const cutoff = ts[ts.length - 50000];
      db.prune('events', (e) => e.ts < cutoff);
    }
  }
}

// ------------------------------------------------------------------- helpers
function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      if (!String(req.headers['content-type'] || '').includes('application/json'))
        return reject(Object.assign(new Error('Content-Type must be application/json'), { status: 415 }));
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch (_) {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const isLat = (v) => typeof v === 'number' && v >= -90 && v <= 90;
const isLng = (v) => typeof v === 'number' && v >= -180 && v <= 180;
const text = (v, n) => String(v == null ? '' : v).replace(/[\r\n\t<>]+/g, ' ').trim().slice(0, n);

function cleanCoords(arr, max) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const p of arr.slice(0, max)) if (Array.isArray(p) && isLat(p[0]) && isLng(p[1])) out.push([p[0], p[1]]);
  return out;
}
function decimate(arr, max) {
  if (arr.length <= max) return arr;
  const out = [];
  for (let i = 0; i < max; i++) out.push(arr[Math.round((i * (arr.length - 1)) / (max - 1))]);
  return out;
}

// The last X-Forwarded-For entry is the one added by the host's proxy; earlier ones can be forged.
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : req.socket.remoteAddress || '';
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const currentUser = (req) => auth.getUserByToken(parseCookies(req).sp_session);
function requireUser(req) {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, 'Please log in to continue.');
  return u;
}
function sessionCookie(req, token, maxAgeSec) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  return `sp_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

function routeKm(route) {
  if (!Array.isArray(route) || route.length < 2) return 0;
  let m = 0;
  for (let i = 1; i < route.length; i++) {
    const [la1, lo1] = route[i - 1];
    const [la2, lo2] = route[i];
    const dLa = ((la2 - la1) * Math.PI) / 180;
    const dLo = ((lo2 - lo1) * Math.PI) / 180;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos((la1 * Math.PI) / 180) * Math.cos((la2 * Math.PI) / 180) * Math.sin(dLo / 2) ** 2;
    m += 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  return m / 1000;
}
const firstName = (n) => String(n || '').split(' ')[0] || 'Rider';
const maskPhone = (p) => (p ? `${p.slice(0, 2)}******${p.slice(-2)}` : '');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------------------------------------------------------------------- admin
function requireAdmin(req, url) {
  const key = process.env.ADMIN_KEY;
  if (!key) throw new HttpError(503, 'Admin is not set up. Add a secret named ADMIN_KEY (a long random password) and restart.');
  const given = req.headers['x-admin-key'] || url.searchParams.get('key') || '';
  if (rateLimited('adm:' + clientIp(req), 30, 60e3)) throw new HttpError(429, 'Too many attempts');
  if (!safeEq(given, key)) throw new HttpError(403, 'Wrong admin key.');
}

function computeStats() {
  const IST = 19800000;
  const day = (ts) => new Date(ts + IST).toISOString().slice(0, 10);
  const now = Date.now();
  const byDay = {};
  for (let i = 13; i >= 0; i--) {
    const d = day(now - i * 86400000);
    byDay[d] = { date: d, newUsers: 0, searches: 0, tripsStarted: 0, sos: 0, logins: 0 };
  }
  const events = {};
  const hours = Array(24).fill(0);
  const visitors = new Set();
  const active24 = new Set();
  const active7 = new Set();
  db.scan('events', (e) => {
    events[e.type] = (events[e.type] || 0) + 1;
    if (e.anon) visitors.add(e.anon);
    const d = byDay[day(e.ts)];
    if (d) {
      if (e.type === 'search') d.searches++;
      if (e.type === 'trip_start') d.tripsStarted++;
      if (e.type === 'sos') d.sos++;
      if (e.type === 'login') d.logins++;
    }
    if (e.type === 'search') hours[new Date(e.ts + IST).getUTCHours()]++;
    if (e.userId) {
      if (now - e.ts < 86400000) active24.add(e.userId);
      if (now - e.ts < 7 * 86400000) active7.add(e.userId);
    }
  });
  const recentUsers = [];
  db.scan('users', (u) => {
    const d = byDay[day(u.createdAt)];
    if (d) d.newUsers++;
    if (now - (u.lastLoginAt || 0) < 86400000) active24.add(u.id);
    if (now - (u.lastLoginAt || 0) < 7 * 86400000) active7.add(u.id);
    recentUsers.push({ name: u.name, phone: maskPhone(u.phone), joined: u.createdAt, lastLogin: u.lastLoginAt || null, womanSelfDeclared: Boolean(u.isWoman) });
  });
  recentUsers.sort((a, b) => b.joined - a.joined);
  let tripsEnded = 0;
  let tripsSos = 0;
  db.scan('trips', (t) => { if (t.status === 'ended') tripsEnded++; if (t.sos) tripsSos++; });
  let openRides = 0;
  let joins = 0;
  db.scan('carpools', (o) => { if (o.status === 'open') openRides++; joins += (o.riders || []).length; });
  return {
    engine: db.engine,
    generatedAt: Date.now(),
    timezone: 'IST',
    totals: {
      users: db.count('users'),
      visitorsSeen: visitors.size,
      activeUsers24h: active24.size,
      activeUsers7d: active7.size,
      searches: events.search || 0,
      rideSelections: events.ride_selected || 0,
      tripsStarted: events.trip_start || 0,
      tripsEnded,
      tripsWithSos: tripsSos,
      lostContactAlerts: db.count('alerts'),
      sosEvents: events.sos || 0,
      reports: db.count('reports'),
      trustedContacts: db.count('contacts'),
      carpoolOffers: events.carpool_post || 0,
      carpoolOpen: openRides,
      carpoolJoins: events.carpool_join || 0,
    },
    byDay: Object.values(byDay),
    searchesByHourIST: hours,
    events,
    recentUsers: recentUsers.slice(0, 25),
  };
}

function csvEscape(v) {
  const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows) {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [cols.join(','), ...rows.map((r) => cols.map((c) => csvEscape(r[c])).join(','))].join('\n');
}

// -------------------------------------------------------------------- carpool
const CARPOOL_VEHICLES = ['auto', 'cab_mini', 'cab_sedan']; // bikes carry one rider, so no sharing
function publicOffer(o, viewerId, extra = {}) {
  const isOwner = o.userId === viewerId;
  const mine = (o.riders || []).find((r) => r.userId === viewerId);
  const seatsLeft = o.seats - (o.riders || []).length;
  const owner = db.get('users', o.userId);
  return {
    id: o.id,
    ownerName: firstName(o.userName),
    isOwner,
    joined: Boolean(mine),
    from: o.from,
    to: o.to,
    route: o.route,
    departAt: o.departAt,
    seats: o.seats,
    seatsLeft,
    womenOnly: Boolean(o.womenOnly),
    vehicle: o.vehicle,
    fareTotal: o.fareTotal,
    status: o.status,
    riders: (o.riders || []).map((r) => ({
      name: firstName(r.name),
      pickup: isOwner ? r.pickup || null : null,
      phone: isOwner && r.sharePhone && owner ? r.phone || null : null,
    })),
    ownerPhone: (isOwner || mine) && o.sharePhone && owner ? owner.phone : null,
    ...extra,
  };
}
const placeOf = (p) =>
  p && isLat(p.lat) && isLng(p.lng) ? { name: text(p.name, 80), lat: p.lat, lng: p.lng } : null;

// ----------------------------------------------------------------------- API
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  const ip = clientIp(req);

  if (pathname === '/api/health' && method === 'GET') {
    return send(res, 200, {
      ok: true,
      claude: Boolean(process.env.ANTHROPIC_API_KEY),
      database: db.engine,
      otpMode: auth.config().otpMode,
      users: db.count('users'),
      reports: reports.length,
      time: new Date().toISOString(),
    });
  }

  // ---------- accounts ----------
  if (pathname === '/api/me' && method === 'GET') {
    const u = currentUser(req);
    return send(res, 200, { user: u ? auth.selfUser(u) : null, config: { ...auth.config(), publicUrl: PUBLIC_URL() } });
  }
  if (pathname === '/api/me' && method === 'PATCH') {
    const user = requireUser(req);
    const b = await readJson(req);
    return send(res, 200, { user: auth.updateProfile(user, b) });
  }
  if (pathname === '/api/me/password' && method === 'POST') {
    const user = requireUser(req);
    const b = await readJson(req);
    auth.setPassword(user, { password: b.password, current: b.current });
    logEvent('password_set', user.id, null, {});
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/me/summary' && method === 'GET') {
    const user = requireUser(req);
    const mine = db.find('trips', (t) => t.userId === user.id);
    const done = mine.filter((t) => t.status === 'ended');
    const trips = done.length;
    const km = Math.round(done.reduce((sum, t) => sum + routeKm(t.route), 0) * 10) / 10;
    const offered = db.count('carpools', (c) => c.userId === user.id);
    const joined = db.count('carpools', (c) => (c.riders || []).some((r) => r.userId === user.id));
    const contacts = db.count('contacts', (c) => c.userId === user.id);
    const reports = db.count('reports', (r) => r.userId === user.id);
    return send(res, 200, { trips, km, live: mine.filter((t) => t.status === 'active').length, rides: offered + joined, contacts, reports });
  }
  if (pathname === '/api/me/trips' && method === 'GET') {
    const user = requireUser(req);
    const list = db.find('trips', (t) => t.userId === user.id)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 10)
      .map((t) => ({
        id: t.id, from: t.from, to: t.to, status: t.status, startedAt: t.startedAt, endedAt: t.endedAt,
        vehicle: (t.vehicle && t.vehicle.type) || '', km: Math.round(routeKm(t.route) * 10) / 10, sos: Boolean(t.sos),
      }));
    return send(res, 200, { trips: list });
  }
  if (pathname === '/api/me/alerts' && method === 'GET') {
    const user = requireUser(req);
    const list = db.find('alerts', (a) => a.userId === user.id).sort((a, b) => b.at - a.at).slice(0, 10)
      .map((a) => ({ id: a.id, tripId: a.tripId, reason: a.reason, at: a.at, message: a.message, contacts: a.contacts }));
    return send(res, 200, { alerts: list });
  }
  if (pathname === '/api/auth/password/login' && method === 'POST') {
    const b = await readJson(req);
    const r = await auth.passwordLogin({ phone: b.phone, password: b.password, human: b.human }, ip);
    logEvent('login', r.user.id, null, { via: 'password' });
    return send(res, 200, { user: r.user }, { 'Set-Cookie': sessionCookie(req, r.token, Math.floor(auth.sessionTtlMs / 1000)) });
  }
  if (pathname === '/api/auth/challenge' && method === 'GET') return send(res, 200, auth.newChallenge(ip));
  if (pathname === '/api/auth/otp/request' && method === 'POST') {
    const b = await readJson(req);
    return send(res, 200, await auth.requestOtp({ phone: b.phone, human: b.human }, ip));
  }
  if (pathname === '/api/auth/otp/verify' && method === 'POST') {
    const b = await readJson(req);
    const r = auth.verifyOtp({ phone: b.phone, code: b.code }, ip);
    if (r.needsSignup) return send(res, 200, { needsSignup: true, ticket: r.ticket });
    logEvent('login', r.user.id, null, {});
    return send(res, 200, { user: r.user }, { 'Set-Cookie': sessionCookie(req, r.token, Math.floor(auth.sessionTtlMs / 1000)) });
  }
  if (pathname === '/api/auth/signup' && method === 'POST') {
    const b = await readJson(req);
    const pw = typeof b.password === 'string' ? b.password : '';
    if (pw && (pw.length < 8 || pw.length > 100)) return send(res, 400, { error: 'Use at least 8 characters for your password, or leave it empty.' });
    const r = auth.signup({ ticket: b.ticket, name: b.name, isWoman: b.isWoman }, ip);
    if (pw) auth.setPassword(db.get('users', r.user.id), { password: pw });
    logEvent('signup', r.user.id, null, { password: Boolean(pw) });
    return send(res, 201, { user: r.user }, { 'Set-Cookie': sessionCookie(req, r.token, Math.floor(auth.sessionTtlMs / 1000)) });
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    auth.destroySession(parseCookies(req).sp_session);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  // ---------- map services ----------
  if (pathname === '/api/diag' && method === 'GET') {
    if (rateLimited('diag:' + ip, 6, 60e3)) return send(res, 429, { error: 'Try again in a minute' });
    return send(res, 200, { note: 'Can the SafePath server reach each free map service? ok:true is good.', checks: await providers.diagnose() });
  }
  if (pathname === '/api/geocode' && method === 'GET') {
    if (rateLimited('geo:' + ip, 90, 60e3)) return send(res, 429, { error: 'Too many searches. Slow down a little.' });
    const lat = url.searchParams.get('lat') === null ? NaN : Number(url.searchParams.get('lat'));
    const lng = url.searchParams.get('lng') === null ? NaN : Number(url.searchParams.get('lng'));
    return send(res, 200, await providers.geocode({ q: url.searchParams.get('q') || '', lat, lng }));
  }
  if (pathname === '/api/reverse' && method === 'GET') {
    if (rateLimited('rev:' + ip, 30, 60e3)) return send(res, 429, { error: 'Too many requests' });
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    if (!isLat(lat) || !isLng(lng) || url.searchParams.get('lat') === null) return send(res, 400, { error: 'Invalid location' });
    return send(res, 200, await providers.reverse({ lat, lng }));
  }
  if (pathname === '/api/route' && method === 'POST') {
    if (rateLimited('rte:' + ip, 40, 60e3)) return send(res, 429, { error: 'Too many route requests. Wait a moment.' });
    const b = await readJson(req);
    const mode = b.mode === 'drive' ? 'drive' : b.mode === 'walk' ? 'walk' : null;
    const pts = Array.isArray(b.points) ? b.points.slice(0, 4) : [];
    const points = pts.filter((p) => p && isLat(p.lat) && isLng(p.lng)).map((p) => ({ lat: p.lat, lng: p.lng }));
    if (!mode || points.length < 2 || points.length !== pts.length) return send(res, 400, { error: 'Provide mode and 2-4 valid points' });
    try {
      return send(res, 200, await providers.route({ mode, points, alternatives: Boolean(b.alternatives) }));
    } catch (e) {
      const msg = /NoRoute|No route/i.test(e.message)
        ? 'No route found between these places. Try points closer to a road.'
        : 'The routing service is busy right now. Please try again in a moment.';
      return send(res, 502, { error: msg });
    }
  }
  if (pathname === '/api/help' && method === 'GET') {
    if (rateLimited('hlp:' + ip, 30, 60e3)) return send(res, 429, { error: 'Too many requests' });
    const [s, w, n, e] = (url.searchParams.get('bbox') || '').split(',').map(Number);
    if (![s, w, n, e].every(Number.isFinite) || !isLat(s) || !isLat(n) || !isLng(w) || !isLng(e) || n <= s || e <= w)
      return send(res, 400, { error: 'Invalid bbox' });
    if (n - s > 0.6 || e - w > 0.6) return send(res, 200, { points: null, reason: 'area too large' });
    return send(res, 200, await providers.helpPoints({ s, w, n, e }));
  }

  // ---------- scoring + advice ----------
  if (pathname === '/api/score' && method === 'POST') {
    const body = await readJson(req);
    if (!Array.isArray(body.routes) || body.routes.length === 0 || body.routes.length > 5)
      return send(res, 400, { error: 'Provide 1-5 routes' });
    const routes = [];
    for (const [i, r] of body.routes.entries()) {
      const coords = cleanCoords(r.coords, 600);
      if (!coords || coords.length < 2) return send(res, 400, { error: `Route ${i} has invalid coords` });
      routes.push({
        id: text(r.id || i, 20),
        coords,
        distance: Number(r.distance) || 0,
        duration: Number(r.duration) || 0,
        helpPoints:
          r.helpPoints === null || r.helpPoints === undefined || !Number.isFinite(Number(r.helpPoints))
            ? undefined
            : Math.max(0, Math.min(500, Math.round(Number(r.helpPoints)))),
        steps: Array.isArray(r.steps)
          ? r.steps.slice(0, 400).map((s) => ({ name: text(s && s.name, 80), ref: text(s && s.ref, 20), distance: Number(s && s.distance) || 0 }))
          : undefined,
      });
    }
    const hour = Number(body.hour);
    const h = Number.isFinite(hour) ? hour : undefined;
    const scores = scoreRoutes(routes, { hour: h, reports });
    const out = { scores };
    if (body.mode === 'drive') out.fares = routes.map((r) => estimateFares({ distanceM: r.distance, durationS: r.duration, hour: h === undefined ? new Date().getHours() : h }));
    return send(res, 200, out);
  }

  if (pathname === '/api/insights' && method === 'POST') {
    if (rateLimited('ins:' + ip, 30, 3600e3)) return send(res, 429, { error: 'Too many requests' });
    const b = await readJson(req);
    if (!Array.isArray(b.routes) || b.routes.length === 0 || b.routes.length > 5) return send(res, 400, { error: 'Provide 1-5 routes' });
    const routes = b.routes.map((r) => ({
      id: text(r.id, 20),
      name: text(r.name, 20),
      score: Math.round(Number(r.score) || 0),
      label: text(r.label, 20),
      durationMin: Math.round(Number(r.durationMin) || 0),
      distanceKm: Math.round((Number(r.distanceKm) || 0) * 10) / 10,
      mainRoadShare: r.mainRoadShare == null ? null : Math.round(Number(r.mainRoadShare) || 0),
      confidence: text(r.confidence, 10),
      notes: Array.isArray(r.notes) ? r.notes.slice(0, 4).map((n) => text(n, 120)) : [],
      breakdown: {
        reportsNearby: Math.round(Number((r.breakdown && r.breakdown.reportsNearby)) || 0),
        helpPoints: r.breakdown && r.breakdown.helpPoints != null ? Math.round(Number(r.breakdown.helpPoints) || 0) : null,
      },
    }));
    return send(res, 200, await getInsight({
      routes,
      from: text(b.from, 80),
      to: text(b.to, 80),
      mode: text(b.mode, 10),
      hour: Number.isFinite(Number(b.hour)) ? Number(b.hour) : new Date().getHours(),
    }));
  }

  // ---------- analytics ----------
  if (pathname === '/api/events' && method === 'POST') {
    if (rateLimited('evt:' + ip, 120, 60e3)) return send(res, 429, { error: 'Too many requests' });
    const b = await readJson(req);
    if (!CLIENT_EVENTS.has(b.type)) return send(res, 400, { error: 'Unknown event' });
    const u = currentUser(req);
    logEvent(b.type, u && u.id, b.anon, b.props);
    return send(res, 200, { ok: true });
  }

  // ---------- community reports ----------
  if (pathname === '/api/reports' && method === 'GET') {
    const bbox = (url.searchParams.get('bbox') || '').split(',').map(Number);
    let list = reports;
    if (bbox.length === 4 && bbox.every(Number.isFinite)) {
      const [s, w, n, e] = bbox;
      list = reports.filter((r) => r.lat >= s && r.lat <= n && r.lng >= w && r.lng <= e);
    }
    return send(res, 200, {
      reports: list.slice(-300).map((r) => ({ id: r.id, lat: r.lat, lng: r.lng, category: r.category, note: r.note, createdAt: r.createdAt })),
    });
  }
  if (pathname === '/api/reports' && method === 'POST') {
    const user = requireUser(req);
    if (rateLimited('rep:' + user.id, 10, 3600e3)) return send(res, 429, { error: 'Report limit reached. Try again later.' });
    const b = await readJson(req);
    if (!isLat(b.lat) || !isLng(b.lng)) return send(res, 400, { error: 'Invalid location' });
    if (!REPORT_CATEGORIES.includes(b.category)) return send(res, 400, { error: 'Invalid category' });
    const report = db.insert('reports', { lat: b.lat, lng: b.lng, category: b.category, note: text(b.note, 140), userId: user.id });
    reports.push(report);
    if (reports.length > 5000) {
      const drop = reports.splice(0, reports.length - 5000);
      drop.forEach((r) => db.remove('reports', r.id));
    }
    logEvent('report', user.id, null, { category: b.category });
    return send(res, 201, { report: { id: report.id, lat: report.lat, lng: report.lng, category: report.category, note: report.note, createdAt: report.createdAt } });
  }

  // ---------- trusted contacts ----------
  if (pathname === '/api/contacts' && method === 'GET') {
    const user = requireUser(req);
    const list = db.find('contacts', (c) => c.userId === user.id).sort((a, b) => a.createdAt - b.createdAt);
    return send(res, 200, { contacts: list.map((c) => ({ id: c.id, name: c.name, phone: c.phone })) });
  }
  if (pathname === '/api/contacts' && method === 'POST') {
    const user = requireUser(req);
    const b = await readJson(req);
    const name = cleanName(b.name);
    if (name.length < 1) return send(res, 400, { error: 'Enter a name.' });
    if (!validPhone(b.phone)) return send(res, 400, { error: 'Enter a valid 10-digit mobile number.' });
    const mine = db.find('contacts', (c) => c.userId === user.id);
    if (mine.length >= 5) return send(res, 400, { error: 'You can save up to 5 trusted contacts.' });
    if (mine.some((c) => c.phone === b.phone)) return send(res, 409, { error: 'That number is already saved.' });
    const c = db.insert('contacts', { userId: user.id, name, phone: b.phone });
    return send(res, 201, { contact: { id: c.id, name: c.name, phone: c.phone } });
  }
  const cm = pathname.match(/^\/api\/contacts\/([a-f0-9]{12})$/);
  if (cm && method === 'DELETE') {
    const user = requireUser(req);
    const c = db.get('contacts', cm[1]);
    if (!c || c.userId !== user.id) return send(res, 404, { error: 'Not found' });
    db.remove('contacts', c.id);
    return send(res, 200, { ok: true });
  }

  // ---------- carpool ----------
  if (pathname === '/api/carpool' && method === 'POST') {
    const user = requireUser(req);
    if (rateLimited('cpo:' + user.id, 10, 3600e3)) return send(res, 429, { error: 'Too many rides posted. Try again later.' });
    const b = await readJson(req);
    const from = placeOf(b.from);
    const to = placeOf(b.to);
    const route = cleanCoords(b.route, 400);
    const departAt = Number(b.departAt);
    const seats = Math.round(Number(b.seats));
    const now = Date.now();
    if (!from || !to || !route || route.length < 2) return send(res, 400, { error: 'Plan a route first.' });
    if (!(departAt > now - 5 * 60e3 && departAt < now + 48 * 3600e3)) return send(res, 400, { error: 'Choose a departure time within the next 48 hours.' });
    if (!(seats >= 1 && seats <= 3)) return send(res, 400, { error: 'Offer between 1 and 3 seats.' });
    if (!CARPOOL_VEHICLES.includes(b.vehicle)) return send(res, 400, { error: 'Carpooling is available for auto and cab rides only.' });
    if (b.womenOnly && !user.isWoman) return send(res, 403, { error: 'Women-only rides can be posted by members who marked this in their profile.' });
    if (db.count('carpools', (o) => o.userId === user.id && o.status === 'open') >= 3) return send(res, 400, { error: 'You already have 3 open rides. Cancel one first.' });
    const fareTotal = Math.max(0, Math.min(5000, Math.round(Number(b.fareTotal) || 0)));
    const o = db.insert('carpools', {
      userId: user.id, userName: user.name, from, to, route: decimate(route, 120), departAt, seats,
      riders: [], womenOnly: Boolean(b.womenOnly), sharePhone: Boolean(b.sharePhone),
      vehicle: text(b.vehicle, 20), fareTotal, status: 'open',
    });
    logEvent('carpool_post', user.id, null, { seats });
    return send(res, 201, { ride: publicOffer(o, user.id) });
  }
  if (pathname === '/api/carpool/search' && method === 'POST') {
    const user = requireUser(req);
    if (rateLimited('cps:' + user.id, 40, 60e3)) return send(res, 429, { error: 'Too many searches.' });
    const b = await readJson(req);
    const from = placeOf(b.from);
    const to = placeOf(b.to);
    const departAt = Number(b.departAt);
    if (!from || !to || !Number.isFinite(departAt)) return send(res, 400, { error: 'Provide from, to and departAt.' });
    const open = db.find('carpools', (o) => o.status === 'open');
    const matches = matchOffers(open, { userId: user.id, isWoman: user.isWoman, from, to, departAt });
    return send(res, 200, {
      matches: matches.slice(0, 10).map((m) =>
        publicOffer(m.offer, user.id, { pickupDistM: m.pickupDistM, dropDistM: m.dropDistM, timeDiffMin: m.timeDiffMin, farePerPerson: m.farePerPerson })
      ),
    });
  }
  if (pathname === '/api/carpool/mine' && method === 'GET') {
    const user = requireUser(req);
    const list = db.find('carpools', (o) => o.status === 'open' && (o.userId === user.id || (o.riders || []).some((r) => r.userId === user.id)));
    list.sort((a, b) => a.departAt - b.departAt);
    return send(res, 200, { rides: list.map((o) => publicOffer(o, user.id)) });
  }
  const cp = pathname.match(/^\/api\/carpool\/([a-f0-9]{12})\/(join|leave|cancel)$/);
  if (cp && method === 'POST') {
    const user = requireUser(req);
    const o = db.get('carpools', cp[1]);
    if (!o || o.status !== 'open') return send(res, 404, { error: 'This ride is no longer available.' });
    const riders = o.riders || [];
    if (cp[2] === 'cancel') {
      if (o.userId !== user.id) return send(res, 403, { error: 'Only the person who posted the ride can cancel it.' });
      db.update('carpools', o.id, { status: 'cancelled' });
      return send(res, 200, { ok: true });
    }
    if (cp[2] === 'leave') {
      db.update('carpools', o.id, { riders: riders.filter((r) => r.userId !== user.id) });
      return send(res, 200, { ok: true });
    }
    const b = await readJson(req);
    if (o.userId === user.id) return send(res, 400, { error: 'This is your own ride.' });
    if (riders.some((r) => r.userId === user.id)) return send(res, 409, { error: 'You already joined this ride.' });
    if (riders.length >= o.seats) return send(res, 409, { error: 'Sorry, this ride is full.' });
    if (o.womenOnly && !user.isWoman) return send(res, 403, { error: 'This is a women-only ride.' });
    if (rateLimited('cpj:' + user.id, 10, 3600e3)) return send(res, 429, { error: 'Too many join requests. Try again later.' });
    const updated = db.update('carpools', o.id, {
      riders: [...riders, { userId: user.id, name: user.name, pickup: placeOf(b.pickup), sharePhone: Boolean(b.sharePhone), phone: b.sharePhone ? user.phone : null, joinedAt: Date.now() }],
    });
    logEvent('carpool_join', user.id, null, {});
    return send(res, 200, { ride: publicOffer(updated, user.id) });
  }

  // ---------- live trips ----------
  if (pathname === '/api/trips' && method === 'POST') {
    const user = requireUser(req);
    if (rateLimited('trip:' + user.id, 20, 3600e3)) return send(res, 429, { error: 'Too many trips' });
    const b = await readJson(req);
    const id = crypto.randomBytes(6).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    const v = b.vehicle && typeof b.vehicle === 'object' ? b.vehicle : {};
    const trip = {
      id,
      tokenHash: sha256hex(token),
      userId: user.id,
      name: firstName(user.name),
      from: text(b.from, 80),
      to: text(b.to, 80),
      route: cleanCoords(b.route, 400) || [],
      vehicle: { type: text(v.type, 20), number: text(v.number, 20).toUpperCase(), driver: text(v.driver, 40), rideLink: /^https:\/\/[^\s<>"']{4,200}$/.test(String(v.rideLink || '')) ? String(v.rideLink) : '' },
      status: 'active',
      startedAt: Date.now(),
      lastUpdate: null,
      lastPos: null,
      endedAt: null,
      positions: [],
      sos: null,
    };
    trips.set(id, trip);
    saveTrip(trip);
    logEvent('trip_start', user.id, null, { vehicle: trip.vehicle.type });
    return send(res, 201, { id, token });
  }

  const m = pathname.match(/^\/api\/trips\/([a-f0-9]{12})(?:\/(location|heartbeat|sos|end))?$/);
  if (m) {
    const trip = trips.get(m[1]);
    if (!trip) {
      const old = db.get('trips', m[1]);
      if (old && !m[2] && method === 'GET') {
        return send(res, 200, { id: old.id, name: old.name, from: old.from, to: old.to, route: old.route, vehicle: old.vehicle, status: old.status, startedAt: old.startedAt, lastUpdate: old.lastUpdate, endedAt: old.endedAt, positions: old.lastPos ? [old.lastPos] : [], sos: old.sos, serverTime: Date.now() });
      }
      return send(res, 404, { error: 'Trip not found or expired' });
    }

    if (!m[2] && method === 'GET') {
      return send(res, 200, {
        id: trip.id, name: trip.name, from: trip.from, to: trip.to, route: trip.route, vehicle: trip.vehicle,
        status: trip.status, startedAt: trip.startedAt, lastUpdate: trip.lastUpdate, endedAt: trip.endedAt,
        positions: trip.positions.slice(-100), sos: trip.sos, serverTime: Date.now(),
      });
    }

    if (method === 'POST' && m[2]) {
      const b = await readJson(req);
      if (typeof b.token !== 'string' || !safeEq(sha256hex(b.token), trip.tokenHash)) return send(res, 403, { error: 'Invalid token' });

      if (m[2] === 'heartbeat') {
        if (trip.status === 'ended') return send(res, 409, { error: 'Trip ended' });
        trip.lastSeen = Date.now();
        return send(res, 200, { ok: true, status: trip.status });
      }
      if (m[2] === 'location') {
        if (trip.status === 'ended') return send(res, 409, { error: 'Trip ended' });
        if (!isLat(b.lat) || !isLng(b.lng)) return send(res, 400, { error: 'Invalid location' });
        const pos = { lat: b.lat, lng: b.lng, t: Date.now() };
        trip.positions.push(pos);
        if (trip.positions.length > 500) trip.positions.shift();
        trip.lastUpdate = pos.t;
        trip.lastSeen = pos.t;
        trip.lastPos = pos;
        if (pos.t - (trip.persistedAt || 0) > 15000) saveTrip(trip);
        return send(res, 200, { ok: true, status: trip.status });
      }
      if (m[2] === 'sos') {
        if (trip.status === 'ended') return send(res, 409, { error: 'Trip ended' });
        trip.status = 'sos';
        trip.sos = { t: Date.now(), reason: text(b.reason, 60) || 'manual', lat: isLat(b.lat) ? b.lat : null, lng: isLng(b.lng) ? b.lng : null };
        trip.lastUpdate = Date.now();
        saveTrip(trip);
        logEvent('sos', trip.userId, null, { reason: trip.sos.reason.startsWith('auto') ? 'auto' : 'manual' });
        if (!trip.notified) { trip.notified = true; notifyCircle(trip, 'sos').catch(() => {}); }
        return send(res, 200, { ok: true, status: trip.status, circleNotified: true });
      }
      if (m[2] === 'end') {
        const wasLive = trip.status !== 'ended';
        trip.status = 'ended';
        trip.endedAt = Date.now();
        saveTrip(trip);
        logEvent('trip_end', trip.userId, null, {});
        if (wasLive && !trip.arrivalSent) { trip.arrivalSent = true; notifyCircle(trip, 'arrived').catch(() => {}); }
        return send(res, 200, { ok: true, status: trip.status });
      }
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // ---------- admin ----------
  if (pathname === '/api/admin/stats' && method === 'GET') {
    requireAdmin(req, url);
    return send(res, 200, computeStats());
  }
  if (pathname === '/api/admin/export' && method === 'GET') {
    requireAdmin(req, url);
    const coll = url.searchParams.get('coll');
    if (!['users', 'events', 'reports', 'trips', 'carpools', 'contacts'].includes(coll)) return send(res, 400, { error: 'coll must be users, events, reports, trips, carpools or contacts' });
    let rows = db.find(coll);
    if (coll === 'trips') rows = rows.map(({ route, ...rest }) => rest);
    if (coll === 'carpools') rows = rows.map(({ route, ...rest }) => rest);
    if (url.searchParams.get('format') === 'csv') {
      return send(res, 200, toCsv(rows), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${coll}.csv"` });
    }
    return send(res, 200, { collection: coll, count: rows.length, rows });
  }

  return send(res, 404, { error: 'Not found' });
}

// -------------------------------------------------------------------- static
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/admin') rel = '/admin.html';
  if (rel === '/app') rel = '/app.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, url);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Server error' : err.message });
  }
});

function shutdown() {
  const done = () => { try { db.close(); } catch (_) {} process.exit(0); };
  try { Promise.resolve(db.flush()).then(done, done); setTimeout(done, 4000).unref(); } catch (_) { done(); }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function start() {
  server.listen(PORT, HOST, () => {
    const cfg = auth.config();
    console.log(`SafePath running on http://${HOST}:${PORT}`);
    console.log(`  database: ${db.engine}   phone codes: ${cfg.otpMode === 'demo' ? 'DEMO MODE (code shown on screen; add Twilio keys for real SMS)' : 'real SMS'}   Claude API: ${process.env.ANTHROPIC_API_KEY ? 'on' : 'off'}   admin: ${process.env.ADMIN_KEY ? 'on' : 'off (set ADMIN_KEY)'}`);
  });
}

if (require.main === module) start();

module.exports = { server, db, auth, start, sweepTrips, setSmsSender: (f) => { sendAlertSms = f; }, trips };
