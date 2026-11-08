'use strict';
/**
 * SafePath server: zero dependencies (Node 18+).
 * Serves ./public and a small JSON API.
 *   GET  /api/health
 *   GET  /api/geocode      place search (India), location-biased
 *   GET  /api/reverse      coordinates -> place name
 *   POST /api/route        walking / driving routes (with provider fallback)
 *   GET  /api/help         police / pharmacies / shops near a bbox
 *   POST /api/score        score route alternatives
 *   POST /api/insights     AI (Claude) or rule-based advice
 *   GET  /api/reports      community reports (bbox)
 *   POST /api/reports      add a report
 *   POST /api/trips        start a live trip  -> { id, token }
 *   POST /api/trips/:id/location | /sos | /end   (token required)
 *   GET  /api/trips/:id    public view for trusted contacts
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { scoreRoutes, REPORT_CATEGORIES } = require('./lib/scoring');
const { getInsight } = require('./lib/insights');
const providers = require('./lib/providers');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const MAX_BODY = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------- storage ----------
let reports = [];
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  reports = JSON.parse(fs.readFileSync(REPORTS_FILE, 'utf8'));
  if (!Array.isArray(reports)) reports = [];
} catch (_) {
  reports = [];
}
let saveTimer = null;
function saveReports() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = REPORTS_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(reports), (err) => {
      if (!err) fs.rename(tmp, REPORTS_FILE, () => {});
    });
  }, 300);
}

const trips = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of trips) {
    const idle = now - (t.lastUpdate || t.startedAt);
    if ((t.status === 'ended' && now - t.endedAt > 2 * 3600e3) || idle > 12 * 3600e3) trips.delete(id);
  }
}, 10 * 60e3).unref();

// ---------- helpers ----------
const rateBuckets = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    rateBuckets.set(key, arr);
    return true;
  }
  arr.push(now);
  rateBuckets.set(key, arr);
  return false;
}
setInterval(() => rateBuckets.clear(), 3600e3).unref();

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  const payload = isObj ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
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
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const isLat = (v) => typeof v === 'number' && v >= -90 && v <= 90;
const isLng = (v) => typeof v === 'number' && v >= -180 && v <= 180;
const text = (v, n) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

function cleanCoords(arr, max) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const p of arr.slice(0, max)) {
    if (Array.isArray(p) && isLat(p[0]) && isLng(p[1])) out.push([p[0], p[1]]);
  }
  return out;
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (pathname === '/api/health' && method === 'GET') {
    return send(res, 200, {
      ok: true,
      claude: Boolean(process.env.ANTHROPIC_API_KEY),
      reports: reports.length,
      time: new Date().toISOString(),
    });
  }

  // ----- map services (proxied so the browser never talks to third parties directly) -----
  if (pathname === '/api/diag' && method === 'GET') {
    if (rateLimited('diag:' + clientIp(req), 6, 60e3)) return send(res, 429, { error: 'Try again in a minute' });
    return send(res, 200, { note: 'Can the SafePath server reach each free map service? ok:true is good.', checks: await providers.diagnose() });
  }

  if (pathname === '/api/geocode' && method === 'GET') {
    if (rateLimited('geo:' + clientIp(req), 90, 60e3)) return send(res, 429, { error: 'Too many searches. Slow down a little.' });
    const q = url.searchParams.get('q') || '';
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    return send(res, 200, await providers.geocode({ q, lat: url.searchParams.get('lat') === null ? NaN : lat, lng: url.searchParams.get('lng') === null ? NaN : lng }));
  }

  if (pathname === '/api/reverse' && method === 'GET') {
    if (rateLimited('rev:' + clientIp(req), 30, 60e3)) return send(res, 429, { error: 'Too many requests' });
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    if (!isLat(lat) || !isLng(lng) || url.searchParams.get('lat') === null) return send(res, 400, { error: 'Invalid location' });
    return send(res, 200, await providers.reverse({ lat, lng }));
  }

  if (pathname === '/api/route' && method === 'POST') {
    if (rateLimited('rte:' + clientIp(req), 40, 60e3)) return send(res, 429, { error: 'Too many route requests. Wait a moment.' });
    const b = await readJson(req);
    const mode = b.mode === 'drive' ? 'drive' : b.mode === 'walk' ? 'walk' : null;
    const pts = Array.isArray(b.points) ? b.points.slice(0, 4) : [];
    const points = pts
      .filter((p) => p && isLat(p.lat) && isLng(p.lng))
      .map((p) => ({ lat: p.lat, lng: p.lng }));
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
    if (rateLimited('hlp:' + clientIp(req), 30, 60e3)) return send(res, 429, { error: 'Too many requests' });
    const [s, w, n, e] = (url.searchParams.get('bbox') || '').split(',').map(Number);
    if (![s, w, n, e].every(Number.isFinite) || !isLat(s) || !isLat(n) || !isLng(w) || !isLng(e) || n <= s || e <= w)
      return send(res, 400, { error: 'Invalid bbox' });
    if (n - s > 0.6 || e - w > 0.6) return send(res, 200, { points: null, reason: 'area too large' });
    return send(res, 200, await providers.helpPoints({ s, w, n, e }));
  }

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
          ? r.steps.slice(0, 400).map((s) => ({
              name: text(s && s.name, 80),
              ref: text(s && s.ref, 20),
              distance: Number(s && s.distance) || 0,
            }))
          : undefined,
      });
    }
    const hour = Number(body.hour);
    return send(res, 200, {
      scores: scoreRoutes(routes, { hour: Number.isFinite(hour) ? hour : undefined, reports }),
    });
  }

  if (pathname === '/api/insights' && method === 'POST') {
    if (rateLimited('ins:' + clientIp(req), 30, 3600e3)) return send(res, 429, { error: 'Too many requests' });
    const b = await readJson(req);
    if (!Array.isArray(b.routes) || b.routes.length === 0 || b.routes.length > 5)
      return send(res, 400, { error: 'Provide 1-5 routes' });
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
        reportsNearby: Math.round(Number(r.breakdown && r.breakdown.reportsNearby) || 0),
        helpPoints:
          r.breakdown && r.breakdown.helpPoints != null ? Math.round(Number(r.breakdown.helpPoints) || 0) : null,
      },
    }));
    const insight = await getInsight({
      routes,
      from: text(b.from, 80),
      to: text(b.to, 80),
      mode: text(b.mode, 10),
      hour: Number.isFinite(Number(b.hour)) ? Number(b.hour) : new Date().getHours(),
    });
    return send(res, 200, insight);
  }

  if (pathname === '/api/reports' && method === 'GET') {
    const bbox = (url.searchParams.get('bbox') || '').split(',').map(Number);
    let list = reports;
    if (bbox.length === 4 && bbox.every(Number.isFinite)) {
      const [s, w, n, e] = bbox;
      list = reports.filter((r) => r.lat >= s && r.lat <= n && r.lng >= w && r.lng <= e);
    }
    return send(res, 200, {
      reports: list.slice(-300).map((r) => ({
        id: r.id,
        lat: r.lat,
        lng: r.lng,
        category: r.category,
        note: r.note,
        createdAt: r.createdAt,
      })),
    });
  }

  if (pathname === '/api/reports' && method === 'POST') {
    if (rateLimited('rep:' + clientIp(req), 10, 3600e3))
      return send(res, 429, { error: 'Report limit reached. Try again later.' });
    const b = await readJson(req);
    if (!isLat(b.lat) || !isLng(b.lng)) return send(res, 400, { error: 'Invalid location' });
    if (!REPORT_CATEGORIES.includes(b.category)) return send(res, 400, { error: 'Invalid category' });
    const report = {
      id: crypto.randomBytes(5).toString('hex'),
      lat: b.lat,
      lng: b.lng,
      category: b.category,
      note: text(b.note, 140),
      createdAt: Date.now(),
    };
    reports.push(report);
    if (reports.length > 5000) reports = reports.slice(-5000);
    saveReports();
    return send(res, 201, { report });
  }

  if (pathname === '/api/trips' && method === 'POST') {
    if (rateLimited('trip:' + clientIp(req), 20, 3600e3)) return send(res, 429, { error: 'Too many trips' });
    const b = await readJson(req);
    const id = crypto.randomBytes(6).toString('hex');
    const token = crypto.randomBytes(16).toString('hex');
    trips.set(id, {
      id,
      token,
      from: text(b.from, 80),
      to: text(b.to, 80),
      route: cleanCoords(b.route, 400) || [],
      status: 'active',
      startedAt: Date.now(),
      lastUpdate: null,
      endedAt: null,
      positions: [],
      sos: null,
    });
    return send(res, 201, { id, token });
  }

  const m = pathname.match(/^\/api\/trips\/([a-f0-9]{12})(?:\/(location|sos|end))?$/);
  if (m) {
    const trip = trips.get(m[1]);
    if (!trip) return send(res, 404, { error: 'Trip not found or expired' });

    if (!m[2] && method === 'GET') {
      return send(res, 200, {
        id: trip.id,
        from: trip.from,
        to: trip.to,
        route: trip.route,
        status: trip.status,
        startedAt: trip.startedAt,
        lastUpdate: trip.lastUpdate,
        endedAt: trip.endedAt,
        positions: trip.positions.slice(-100),
        sos: trip.sos,
        serverTime: Date.now(),
      });
    }

    if (method === 'POST' && m[2]) {
      const b = await readJson(req);
      const ok =
        typeof b.token === 'string' &&
        b.token.length === trip.token.length &&
        crypto.timingSafeEqual(Buffer.from(b.token), Buffer.from(trip.token));
      if (!ok) return send(res, 403, { error: 'Invalid token' });

      if (m[2] === 'location') {
        if (trip.status === 'ended') return send(res, 409, { error: 'Trip ended' });
        if (!isLat(b.lat) || !isLng(b.lng)) return send(res, 400, { error: 'Invalid location' });
        trip.positions.push({ lat: b.lat, lng: b.lng, t: Date.now() });
        if (trip.positions.length > 500) trip.positions.shift();
        trip.lastUpdate = Date.now();
        return send(res, 200, { ok: true, status: trip.status });
      }
      if (m[2] === 'sos') {
        if (trip.status === 'ended') return send(res, 409, { error: 'Trip ended' });
        trip.status = 'sos';
        trip.sos = {
          t: Date.now(),
          reason: text(b.reason, 60) || 'manual',
          lat: isLat(b.lat) ? b.lat : null,
          lng: isLng(b.lng) ? b.lng : null,
        };
        trip.lastUpdate = Date.now();
        return send(res, 200, { ok: true, status: trip.status });
      }
      if (m[2] === 'end') {
        trip.status = 'ended';
        trip.endedAt = Date.now();
        return send(res, 200, { ok: true, status: trip.status });
      }
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  return send(res, 404, { error: 'Not found' });
}

// ---------- static ----------
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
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

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`SafePath running on http://${HOST}:${PORT}  (Claude API: ${process.env.ANTHROPIC_API_KEY ? 'on' : 'off, using rule-based insights'})`);
  });
}

module.exports = { server };
