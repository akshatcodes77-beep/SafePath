'use strict';
// Minimal test runner: node test/run.js
process.env.DB_ENGINE = 'memory';   // tests never touch real data
process.env.POW_BITS = '6';         // tiny bot puzzle so tests run fast
process.env.OTP_MODE = 'demo';
process.env.ADMIN_KEY = 'test-admin-key-123456';
delete process.env.TWILIO_ACCOUNT_SID;
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const sc = require('../lib/scoring');
const { ruleBasedInsight } = require('../lib/insights');

let passed = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ok  ', name); }
  catch (e) { failures.push(name); console.log('  FAIL', name, '\n      ', e.message); }
}

function line(lat0, lng0, lat1, lng1, n = 20) {
  return Array.from({ length: n + 1 }, (_, i) => [lat0 + ((lat1 - lat0) * i) / n, lng0 + ((lng1 - lng0) * i) / n]);
}

(async () => {
  console.log('scoring');
  await t('haversine ~111km per degree latitude', () => {
    const d = sc.haversine([0, 0], [1, 0]);
    assert(d > 110000 && d < 112000, d);
  });
  await t('pointToSegment perpendicular distance', () => {
    const d = sc.pointToSegment([18.5001, 73.85], [18.5, 73.8], [18.5, 73.9]);
    assert(d > 10 && d < 12, d); // 0.0001 deg lat ~ 11 m
  });
  await t('mainRoadShare detects refs and highway names', () => {
    const s = sc.mainRoadShare([
      { name: 'Nagar Road', ref: '', distance: 100 },
      { name: 'Pune-Nashik Highway', ref: '', distance: 100 },
      { name: '', ref: 'NH 48', distance: 200 },
      { name: 'Gali 4', ref: '', distance: 100 },
    ]);
    assert.strictEqual(Math.round(s * 100), 60);
    assert.strictEqual(sc.mainRoadShare([]), null);
  });
  await t('night scores lower than day for same route', () => {
    const r = [{ id: 'a', coords: line(18.5, 73.8, 18.52, 73.85), distance: 5000, duration: 3600, steps: [{ name: 'X', ref: '', distance: 5000 }] }];
    const day = sc.scoreRoutes(r, { hour: 13, reports: [] })[0].score;
    const night = sc.scoreRoutes(r, { hour: 2, reports: [] })[0].score;
    assert(day > night, `${day} vs ${night}`);
  });
  await t('main-road route beats lane route at night', () => {
    const coords = line(18.5, 73.8, 18.52, 73.85);
    const routes = [
      { id: 'main', coords, distance: 5000, duration: 3600, steps: [{ name: 'Ring Road', ref: '', distance: 5000 }] },
      { id: 'lane', coords, distance: 5000, duration: 3600, steps: [{ name: '', ref: '', distance: 5000 }] },
    ];
    const [m, l] = sc.scoreRoutes(routes, { hour: 22, reports: [] });
    assert(m.score > l.score, `${m.score} vs ${l.score}`);
  });
  await t('nearby harassment report lowers score; far report does not', () => {
    const coords = line(18.5, 73.8, 18.5, 73.85);
    const route = [{ id: 'a', coords, distance: 5000, duration: 3600, steps: [{ name: 'Ring Road', ref: '', distance: 5000 }] }];
    const none = sc.scoreRoutes(route, { hour: 20, reports: [] })[0].score;
    const near = sc.scoreRoutes(route, { hour: 20, reports: [{ lat: 18.5003, lng: 73.82, category: 'harassment', createdAt: Date.now() }] })[0];
    const far = sc.scoreRoutes(route, { hour: 20, reports: [{ lat: 18.6, lng: 73.82, category: 'harassment', createdAt: Date.now() }] })[0].score;
    assert(near.score < none, `${near.score} vs ${none}`);
    assert.strictEqual(far, none);
    assert.strictEqual(near.breakdown.reportsNearby, 1);
  });
  await t('old reports count less than fresh ones', () => {
    const coords = line(18.5, 73.8, 18.5, 73.85);
    const route = [{ id: 'a', coords, distance: 5000, duration: 3600, steps: [{ name: 'X', ref: '', distance: 5000 }] }];
    const mk = (ageDays) => sc.scoreRoutes(route, { hour: 20, reports: [{ lat: 18.5, lng: 73.82, category: 'harassment', createdAt: Date.now() - ageDays * 86400000 }] })[0].score;
    assert(mk(0) < mk(180), `${mk(0)} vs ${mk(180)}`);
  });
  await t('scores stay within 0..100 and labels are sane', () => {
    const coords = line(18.5, 73.8, 18.5, 73.85);
    const many = Array.from({ length: 50 }, () => ({ lat: 18.5, lng: 73.82, category: 'harassment', createdAt: Date.now() }));
    const s = sc.scoreRoutes([{ id: 'a', coords, distance: 1, duration: 1 }], { hour: 3, reports: many })[0];
    assert(s.score >= 0 && s.score <= 100);
    assert.strictEqual(s.label, 'Use caution');
    assert.strictEqual(sc.labelFor(90), 'Safer');
  });
  await t('more help points nearby raises score; unknown is neutral', () => {
    const coords = line(18.5, 73.8, 18.52, 73.85);
    const mk = (hp) => ({ id: 'a', coords, distance: 5000, duration: 3600, helpPoints: hp, steps: [{ name: 'Ring Road', ref: '', distance: 5000 }] });
    const none = sc.scoreRoutes([mk(0)], { hour: 22, reports: [] })[0];
    const many = sc.scoreRoutes([mk(30)], { hour: 22, reports: [] })[0];
    const unknown = sc.scoreRoutes([mk(undefined)], { hour: 22, reports: [] })[0];
    assert(many.score > none.score, `${many.score} vs ${none.score}`);
    assert(unknown.score > none.score && unknown.score < many.score, `${none.score} < ${unknown.score} < ${many.score}`);
    assert.strictEqual(unknown.breakdown.helpPoints, null);
    assert.strictEqual(many.breakdown.helpPoints, 30);
  });
  await t('rule-based insight mentions best route and disclaimer', () => {
    const txt = ruleBasedInsight({
      hour: 22,
      routes: [
        { id: '0', name: 'Route A', score: 60, durationMin: 10, notes: [] },
        { id: '1', name: 'Route B', score: 80, durationMin: 14, notes: ['Large part of the route is on main roads.'] },
      ],
    });
    assert(/Route B/.test(txt) && /guarantee/.test(txt) && /4 extra/.test(txt), txt);
  });

  console.log('providers (mocked network)');
  const prov = require('../lib/providers');
  const jsonRes = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
  const photonFeature = (name, lat, lng, extra = {}) => ({ geometry: { coordinates: [lng, lat] }, properties: { name, countrycode: 'IN', city: 'Pune', state: 'Maharashtra', ...extra } });

  await t('geocode: Photon results normalised, non-India dropped, biased by location', async () => {
    let seen = '';
    const f = async (url) => {
      seen = url;
      return jsonRes({ features: [
        photonFeature('Pune Junction', 18.5286, 73.8743, { osm_value: 'station', district: 'Camp' }),
        photonFeature('Pune Cafe', 40.7, -74.0, { countrycode: 'US' }),
        photonFeature('Pune Airport', 18.58, 73.92, { osm_value: 'aerodrome' }),
      ] });
    };
    const r = await prov.geocode({ q: 'pune unique1', lat: 18.5, lng: 73.8 }, f);
    assert.strictEqual(r.source, 'photon');
    assert.strictEqual(r.results.length, 2);
    assert.strictEqual(r.results[0].name, 'Pune Junction');
    assert.strictEqual(r.results[0].type, 'Station');
    assert(/Camp/.test(r.results[0].detail) && /Maharashtra/.test(r.results[0].detail), r.results[0].detail);
    assert(/lat=18\.5000&lon=73\.8000/.test(seen), seen);
  });
  await t('geocode: falls back to Nominatim when Photon fails', async () => {
    const f = async (url) => {
      if (/photon/.test(url)) throw new Error('down');
      return jsonRes([{ name: 'Dadar', display_name: 'Dadar, Mumbai, Maharashtra, 400014, India', lat: '19.0178', lon: '72.8478', type: 'suburb' }]);
    };
    const r = await prov.geocode({ q: 'dadar unique2' }, f);
    assert.strictEqual(r.source, 'nominatim');
    assert.strictEqual(r.results[0].name, 'Dadar');
    assert(!/India|400014/.test(r.results[0].detail), r.results[0].detail);
  });
  await t('geocode: results cached, errors not cached', async () => {
    let calls = 0;
    const ok = async () => { calls++; return jsonRes({ features: [photonFeature('Cache Place', 18.5, 73.8)] }); };
    await prov.geocode({ q: 'cache unique3' }, ok);
    await prov.geocode({ q: 'cache unique3' }, ok);
    assert.strictEqual(calls, 1);
    const bad = async () => { throw new Error('down'); };
    const e1 = await prov.geocode({ q: 'broken unique4' }, bad);
    assert.strictEqual(e1.source, 'error');
    const e2 = await prov.geocode({ q: 'broken unique4' }, ok);
    assert.strictEqual(e2.source, 'photon');
  });
  await t('geocode: short query returns nothing without calling out', async () => {
    const f = async () => { throw new Error('should not be called'); };
    assert.deepStrictEqual((await prov.geocode({ q: 'a' }, f)).results, []);
  });
  await t('reverse: returns a readable place', async () => {
    const f = async () => jsonRes({ features: [photonFeature('MG Road', 18.52, 73.87, { district: 'Camp' })] });
    const r = await prov.reverse({ lat: 18.52, lng: 73.87 }, f);
    assert.strictEqual(r.name, 'MG Road');
  });
  await t('route: falls back to second server; flags approximate walking', async () => {
    const urls = [];
    const f = async (url) => {
      urls.push(url);
      if (/routed-foot/.test(url)) throw new Error('down');
      return jsonRes({ code: 'Ok', routes: [{ distance: 1000, duration: 700, geometry: { coordinates: [[73, 18], [73.1, 18.1]] }, legs: [] }] });
    };
    const r = await prov.route({ mode: 'walk', points: [{ lat: 18, lng: 73 }, { lat: 18.1, lng: 73.1 }], alternatives: true }, f);
    assert.strictEqual(r.approx, true);
    assert(/routed-bike/.test(urls[1]), urls.join(' '));
    assert(/73\.00000,18\.00000;73\.10000,18\.10000/.test(urls[0]), urls[0]);
  });
  await t('route: driving uses car profile first; NoRoute stops early', async () => {
    let calls = 0;
    const f = async () => { calls++; return jsonRes({ code: 'NoRoute', message: 'Impossible route' }); };
    await assert.rejects(() => prov.route({ mode: 'drive', points: [{ lat: 18, lng: 73 }, { lat: 28, lng: 77 }] }, f));
    assert.strictEqual(calls, 1);
  });
  await t('helpPoints: parses Overpass elements, ignores untyped, null when all servers fail', async () => {
    const f = async () => jsonRes({ elements: [
      { lat: 18.5, lon: 73.8, tags: { amenity: 'police', name: 'Chowki' } },
      { lat: 18.5, lon: 73.8, tags: { shop: 'convenience' } },
      { lat: 18.5, lon: 73.8, tags: { amenity: 'bench' } },
      { lat: 18.5, lon: 73.8 },
    ] });
    const r = await prov.helpPoints({ s: 18.4, w: 73.7, n: 18.6, e: 73.9 }, f);
    assert.deepStrictEqual(r.points.map((p) => p.type), ['police', 'convenience']);
    const bad = async () => { throw new Error('down'); };
    assert.strictEqual((await prov.helpPoints({ s: 10.4, w: 70.7, n: 10.6, e: 70.9 }, bad)).points, null);
  });

  await t('diagnose reports ok/failed per service', async () => {
    const f = async (url) => {
      if (/photon/.test(url)) return { ok: false, status: 403 };
      if (/nominatim/.test(url)) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200 };
    };
    const d = await prov.diagnose(f);
    assert.strictEqual(d.photon_search.ok, false);
    assert.strictEqual(d.photon_search.status, 403);
    assert.strictEqual(d.nominatim_search.ok, false);
    assert(/ECONNREFUSED/.test(d.nominatim_search.error));
    assert.strictEqual(d.routing_walk.ok, true);
  });

  console.log('database');
  const { createDb } = require('../lib/db');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-test-'));
  for (const engine of ['sqlite', 'json']) {
    await t(`db (${engine}): data survives a restart, update/remove/prune work`, () => {
      let d;
      try { d = createDb({ dir: tmp, name: 'x-' + engine, engine }); } catch (e) { console.log('       (skipped: engine not available on this Node)'); return; }
      d.insert('users', { id: 'u1', name: 'A', phone: '9000000001' });
      d.insert('users', { id: 'u2', name: 'B' });
      d.update('users', 'u1', { name: 'A2' });
      d.remove('users', 'u2');
      d.insert('events', { id: 'e1', ts: 1 });
      d.insert('events', { id: 'e2', ts: 9 });
      assert.strictEqual(d.prune('events', (e) => e.ts < 5), 1);
      d.close();
      d = createDb({ dir: tmp, name: 'x-' + engine, engine });
      assert.strictEqual(d.engine, engine);
      assert.strictEqual(d.get('users', 'u1').name, 'A2');
      assert.strictEqual(d.get('users', 'u2'), null === d.get('users', 'u2') ? null : undefined);
      assert.strictEqual(d.count('events'), 1);
      d.close();
    });
  }
  await t('supabase store: loads rows, batches writes, deletes, retries after a failure', async () => {
    const sb = require('../lib/supabase');
    const table = new Map([['users\u0000u1', { coll: 'users', id: 'u1', data: { id: 'u1', name: 'Old' } }]]);
    let failNext = 0;
    const calls = [];
    const fakeFetch = async (url, opts = {}) => {
      const u = new URL(url);
      calls.push(opts.method || 'GET');
      const ok = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
      if (failNext > 0 && opts.method) { failNext--; return ok({ message: 'boom' }, 500); }
      if (!opts.method) return ok([...table.values()].slice(Number(u.searchParams.get('offset')), Number(u.searchParams.get('offset')) + 1000));
      if (opts.method === 'POST') { for (const r of JSON.parse(opts.body)) table.set(r.coll + '\u0000' + r.id, r); return ok([], 201); }
      if (opts.method === 'DELETE') {
        const coll = u.searchParams.get('coll').replace('eq.', '');
        const ids = u.searchParams.get('id').replace(/^in\.\(|\)$/g, '').split(',').map((x) => x.replace(/"/g, ''));
        ids.forEach((id) => table.delete(coll + '\u0000' + id));
        return ok([], 204);
      }
      return ok({}, 400);
    };
    const store = await sb.connect({ url: 'https://x.supabase.co', key: 'k', fetchImpl: fakeFetch, flushMs: 20 });
    assert.strictEqual(store.rows.length, 1);
    assert.strictEqual(store.rows[0][2].name, 'Old');
    const { createDb, setRemote } = require('../lib/db');
    setRemote(store);
    const d = createDb({ dir: os.tmpdir(), engine: 'auto' });
    setRemote(null);
    assert.strictEqual(d.engine, 'supabase');
    assert.strictEqual(d.get('users', 'u1').name, 'Old', 'existing rows are visible');
    d.insert('users', { id: 'u2', name: 'New' });
    d.update('users', 'u1', { name: 'Renamed' });
    d.insert('events', { id: 'e1', type: 'x' });
    d.remove('events', 'e1');
    failNext = 1; // first write attempt fails, the retry must succeed
    await new Promise((r) => setTimeout(r, 400));
    await store.flush();
    assert.strictEqual(table.get('users\u0000u2').data.name, 'New');
    assert.strictEqual(table.get('users\u0000u1').data.name, 'Renamed');
    assert(!table.has('events\u0000e1'), 'deleted rows are removed remotely');
    assert(calls.filter((c) => c === 'POST').length >= 2, 'retried after the failure');
  });
  await t('db: returned documents are copies (mutating them does not change the store)', () => {
    const d = createDb({ engine: 'memory' });
    d.insert('users', { id: 'u1', name: 'A' });
    const u = d.get('users', 'u1');
    u.name = 'HACKED';
    assert.strictEqual(d.get('users', 'u1').name, 'A');
  });

  console.log('rides');
  const rides = require('../lib/rides');
  await t('fares: ordered by vehicle, minimum fare applies, rush hour costs more', () => {
    const f = rides.estimateFares({ distanceM: 8000, durationS: 1500, hour: 13 });
    const byId = Object.fromEntries(f.map((x) => [x.id, x]));
    assert(byId.bike.typical < byId.auto.typical && byId.auto.typical < byId.cab_mini.typical && byId.cab_mini.typical < byId.cab_sedan.typical, JSON.stringify(f.map((x) => x.typical)));
    const tiny = rides.estimateFares({ distanceM: 100, durationS: 30, hour: 13 });
    assert.strictEqual(tiny.find((x) => x.id === 'cab_mini').typical, 80);
    const rush = rides.estimateFares({ distanceM: 8000, durationS: 1500, hour: 18 });
    assert(rush[2].typical > byId.cab_mini.typical && rush[2].busy === true);
    assert(byId.bike.low < byId.bike.typical && byId.bike.typical < byId.bike.high);
  });
  const offer = (over = {}) => ({ id: 'o1', userId: 'owner', status: 'open', departAt: Date.now() + 30 * 60e3, seats: 2, riders: [], womenOnly: false, fareTotal: 300, route: line(18.50, 73.80, 18.60, 73.90, 30), ...over });
  const rq = (over = {}) => ({ userId: 'rider', isWoman: false, departAt: Date.now() + 40 * 60e3, from: { lat: 18.502, lng: 73.802 }, to: { lat: 18.595, lng: 73.895 }, ...over });
  await t('carpool matching: same direction, near, on time, free seat', () => {
    const m = rides.matchOffers([offer()], rq());
    assert.strictEqual(m.length, 1);
    assert.strictEqual(m[0].farePerPerson, 150); // owner + me share 300
    assert(m[0].pickupDistM < 800 && m[0].timeDiffMin === 10);
  });
  await t('carpool matching rejects wrong direction, far points, wrong time, full, own, women-only', () => {
    const now = Date.now();
    assert.strictEqual(rides.matchOffers([offer()], rq({ from: { lat: 18.595, lng: 73.895 }, to: { lat: 18.502, lng: 73.802 } })).length, 0, 'reverse direction');
    assert.strictEqual(rides.matchOffers([offer()], rq({ from: { lat: 18.7, lng: 73.8 } })).length, 0, 'pickup too far');
    assert.strictEqual(rides.matchOffers([offer()], rq({ departAt: now + 3 * 3600e3 })).length, 0, 'time too far apart');
    assert.strictEqual(rides.matchOffers([offer({ riders: [{ userId: 'x' }, { userId: 'y' }] })], rq()).length, 0, 'full');
    assert.strictEqual(rides.matchOffers([offer()], rq({ userId: 'owner' })).length, 0, 'own ride');
    assert.strictEqual(rides.matchOffers([offer({ womenOnly: true })], rq()).length, 0, 'women-only for non-woman');
    assert.strictEqual(rides.matchOffers([offer({ womenOnly: true })], rq({ isWoman: true })).length, 1, 'women-only for woman');
    assert.strictEqual(rides.matchOffers([offer({ status: 'cancelled' })], rq()).length, 0, 'cancelled');
    assert.strictEqual(rides.matchOffers([offer({ departAt: now - 3600e3 })], rq({ departAt: now - 3600e3 })).length, 0, 'already left');
  });

  console.log('login (unit)');
  const authLib = require('../lib/auth');
  await t('phone numbers: exactly 10 digits starting 6-9', () => {
    for (const ok of ['9876543210', '6000000000', '7123456789', '8999999999']) assert(authLib.validPhone(ok), ok);
    for (const bad of ['987654321', '98765432101', '5876543210', '+919876543210', '98765 43210', 'abcdefghij', '', null, 9876543210]) assert(!authLib.validPhone(bad), String(bad));
  });
  await t('proof-of-work helper agrees with leadingZeroBits', () => {
    const nonce = authLib.solvePow('salt123', 10);
    assert(authLib.leadingZeroBits(authLib.sha256hex('salt123:' + nonce)) >= 10);
    assert.strictEqual(authLib.leadingZeroBits('0f'), 4);
    assert.strictEqual(authLib.leadingZeroBits('80'), 0);
    assert.strictEqual(authLib.leadingZeroBits('00'), 8);
  });

  console.log('server');
  // isolate data dir so tests never touch real reports
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, p, body, extra = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const hdrs = { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...extra };
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: hdrs }, (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (_) {}
          resolve({ status: res.statusCode, json, text: buf, headers: res.headers });
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });

  const { solvePow } = require('../lib/auth');
  const resetLimits = require('../lib/ratelimit').reset;
  async function loginAs(phone, name, extra = {}) {
    const ch = (await call('GET', '/api/auth/challenge')).json;
    const nonce = solvePow(ch.salt, ch.bits);
    const rq = await call('POST', '/api/auth/otp/request', { phone, human: { challengeId: ch.id, nonce, elapsed: 5000, website: '' } });
    assert.strictEqual(rq.status, 200, JSON.stringify(rq.json));
    const vr = await call('POST', '/api/auth/otp/verify', { phone, code: rq.json.demoCode });
    let res = vr;
    if (vr.json.needsSignup) res = await call('POST', '/api/auth/signup', { ticket: vr.json.ticket, name, ...extra });
    assert(res.status === 200 || res.status === 201, JSON.stringify(res.json));
    const ck = res.headers['set-cookie'][0].split(';')[0];
    return { cookie: ck, headers: { Cookie: ck }, user: res.json.user };
  }

  await t('GET / serves index.html', async () => {
    const r = await call('GET', '/');
    assert.strictEqual(r.status, 200);
    assert(/SafePath/.test(r.text) && /data-auth="signup"/.test(r.text) && /data-auth="login"/.test(r.text), 'landing page has Log in and Sign up');
    const app = await call('GET', '/app.html');
    assert(app.status === 200 && /script\.js/.test(app.text) && /auth\.js/.test(app.text), 'app page loads the app scripts');
  });
  await t('static assets served with right types', async () => {
    for (const [p, type] of [['/style.css', 'text/css'], ['/script.js', 'text/javascript'], ['/track.html', 'text/html']]) {
      const r = await call('GET', p);
      assert.strictEqual(r.status, 200, p);
      assert(r.headers['content-type'].startsWith(type), p + ' ' + r.headers['content-type']);
    }
  });
  await t('path traversal blocked', async () => {
    const r = await call('GET', '/..%2Fserver.js');
    assert(r.status === 403 || r.status === 404, r.status);
    assert(!/createServer/.test(r.text));
    const r2 = await call('GET', '/%2e%2e/%2e%2e/etc/passwd');
    assert(!/root:/.test(r2.text));
  });
  await t('health endpoint', async () => {
    const r = await call('GET', '/api/health');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
  });
  const routePayload = {
    hour: 22,
    routes: [
      { id: '0', coords: line(18.5, 73.8, 18.52, 73.85), distance: 5000, duration: 900, steps: [{ name: '', ref: '', distance: 5000 }] },
      { id: '1', coords: line(18.5, 73.8, 18.53, 73.85), distance: 5600, duration: 1000, steps: [{ name: 'Ring Road', ref: '', distance: 5600 }] },
    ],
  };
  let alice;
  await t('login: new user can sign up with phone code', async () => {
    alice = await loginAs('9876543210', 'Alice Test', { isWoman: true });
    assert.strictEqual(alice.user.name, 'Alice Test');
    assert.strictEqual(alice.user.phoneLast4, '3210');
    assert(!('phone' in alice.user), 'full phone must not be sent back');
  });
  await t('POST /api/score returns scores', async () => {
    const r = await call('POST', '/api/score', routePayload);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.scores.length, 2);
    assert(r.json.scores[1].score > r.json.scores[0].score);
  });
  await t('POST /api/score accepts helpPoints and ignores garbage', async () => {
    const mk = (hp) => ({ hour: 22, routes: [{ ...routePayload.routes[0], helpPoints: hp }] });
    const hi = (await call('POST', '/api/score', mk(40))).json.scores[0];
    const lo = (await call('POST', '/api/score', mk(0))).json.scores[0];
    const bad = await call('POST', '/api/score', mk('abc'));
    assert.strictEqual(bad.status, 200);
    assert(hi.score > lo.score, `${hi.score} vs ${lo.score}`);
  });
  await t('POST /api/score validates input', async () => {
    assert.strictEqual((await call('POST', '/api/score', { routes: [] })).status, 400);
    assert.strictEqual((await call('POST', '/api/score', { routes: [{ coords: [[999, 0], [0, 0]] }] })).status, 400);
  });
  await t('invalid JSON -> 400', async () => {
    const r = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/score', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.write('{bad'); req.end();
    });
    assert.strictEqual(r, 400);
  });
  await t('POST /api/insights falls back to rules without API key', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const scores = (await call('POST', '/api/score', routePayload)).json.scores;
    const r = await call('POST', '/api/insights', {
      from: 'A', to: 'B', mode: 'walk', hour: 22,
      routes: scores.map((s, i) => ({ ...s, name: 'Route ' + 'AB'[i], durationMin: 15 + i * 2, distanceKm: 5 })),
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.source, 'rules');
    assert(r.json.text.length > 40);
  });
  let reportId;
  await t('reports: create, list by bbox, affects score', async () => {
    const before = (await call('POST', '/api/score', routePayload)).json.scores[1].score;
    const c = await call('POST', '/api/reports', { lat: 18.515, lng: 73.826, category: 'harassment', note: 'test' }, alice.headers);
    assert.strictEqual(c.status, 201);
    reportId = c.json.report.id;
    const l = await call('GET', '/api/reports?bbox=18.4,73.7,18.6,73.9');
    assert(l.json.reports.some((r) => r.id === reportId));
    const l2 = await call('GET', '/api/reports?bbox=10,10,11,11');
    assert(!l2.json.reports.some((r) => r.id === reportId));
    const after = (await call('POST', '/api/score', routePayload)).json.scores;
    assert(after[0].breakdown.reportsNearby + after[1].breakdown.reportsNearby >= 1);
    assert(Math.min(after[0].score, after[1].score) <= before);
  });
  await t('reports validate category and location', async () => {
    assert.strictEqual((await call('POST', '/api/reports', { lat: 1, lng: 1, category: 'nope' }, alice.headers)).status, 400);
    assert.strictEqual((await call('POST', '/api/reports', { lat: 'x', lng: 1, category: 'other' }, alice.headers)).status, 400);
  });
  await t('trips: start, location, view, sos, end, token enforced', async () => {
    const s = await call('POST', '/api/trips', { from: 'A', to: 'B', route: line(18.5, 73.8, 18.52, 73.85), vehicle: { type: 'cab_mini', number: 'mh12 ab 1234', driver: 'Ramesh' } }, alice.headers);
    assert.strictEqual(s.status, 201);
    const { id, token } = s.json;
    assert.strictEqual((await call('POST', `/api/trips/${id}/location`, { token: 'f'.repeat(32), lat: 1, lng: 1 })).status, 403);
    assert.strictEqual((await call('POST', `/api/trips/${id}/location`, { token, lat: 18.5, lng: 73.8 })).status, 200);
    const v = await call('GET', `/api/trips/${id}`);
    assert.strictEqual(v.json.status, 'active');
    assert.strictEqual(v.json.positions.length, 1);
    assert(!('token' in v.json) && !('tokenHash' in v.json) && !('userId' in v.json), 'secrets must not leak');
    assert.strictEqual(v.json.vehicle.number, 'MH12 AB 1234');
    assert.strictEqual(v.json.name, 'Alice');
    assert.strictEqual((await call('POST', `/api/trips/${id}/sos`, { token, lat: 18.5, lng: 73.8, reason: 'manual' })).status, 200);
    assert.strictEqual((await call('GET', `/api/trips/${id}`)).json.status, 'sos');
    assert.strictEqual((await call('POST', `/api/trips/${id}/end`, { token })).status, 200);
    assert.strictEqual((await call('POST', `/api/trips/${id}/location`, { token, lat: 18.5, lng: 73.8 })).status, 409);
    assert.strictEqual((await call('GET', '/api/trips/abcabcabcabc')).status, 404);
  });
  await t('map proxy endpoints validate input before calling out', async () => {
    assert.strictEqual((await call('POST', '/api/route', { mode: 'fly', points: [] })).status, 400);
    assert.strictEqual((await call('POST', '/api/route', { mode: 'walk', points: [{ lat: 1, lng: 1 }] })).status, 400);
    assert.strictEqual((await call('POST', '/api/route', { mode: 'walk', points: [{ lat: 1, lng: 1 }, { lat: 'x', lng: 2 }] })).status, 400);
    assert.strictEqual((await call('GET', '/api/reverse?lat=abc&lng=1')).status, 400);
    assert.strictEqual((await call('GET', '/api/reverse')).status, 400);
    assert.strictEqual((await call('GET', '/api/help?bbox=1,2')).status, 400);
    const big = await call('GET', '/api/help?bbox=10,70,12,72');
    assert.strictEqual(big.status, 200);
    assert.strictEqual(big.json.points, null);
    const g = await call('GET', '/api/geocode?q=a');
    assert.strictEqual(g.status, 200);
    assert.deepStrictEqual(g.json.results, []);
  });
  console.log('server: login, bots, contacts, carpool, admin');
  const authHuman = async (over = {}) => {
    const ch = (await call('GET', '/api/auth/challenge')).json;
    return { challengeId: ch.id, nonce: authLib.solvePow(ch.salt, ch.bits), elapsed: 5000, website: '', ...over };
  };
  await t('profile: edit details, optional password, summary, password login', async () => {
    const u = await loginAs('9811122233', 'Prof Test');
    const me = (await call('GET', '/api/me', undefined, u.headers)).json.user;
    assert.strictEqual(me.phone, '9811122233');
    assert.strictEqual(me.hasPassword, false);
    let r = await call('PATCH', '/api/me', { name: 'Prof Renamed', email: 'prof@example.com', city: 'Pune', isWoman: true }, u.headers);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.user.name, 'Prof Renamed');
    assert.strictEqual(r.json.user.city, 'Pune');
    assert.strictEqual((await call('PATCH', '/api/me', { email: 'not-an-email' }, u.headers)).status, 400);
    assert.strictEqual((await call('PATCH', '/api/me', { name: 'x' }, u.headers)).status, 400);
    assert.strictEqual((await call('PATCH', '/api/me', { name: 'Anon' })).status, 401);
    // remembered: same cookie still identifies the person
    assert.strictEqual((await call('GET', '/api/me', undefined, u.headers)).json.user.name, 'Prof Renamed');
    // password
    assert.strictEqual((await call('POST', '/api/me/password', { password: 'short' }, u.headers)).status, 400);
    assert.strictEqual((await call('POST', '/api/me/password', { password: 'correct horse 42' }, u.headers)).status, 200);
    assert.strictEqual((await call('POST', '/api/me/password', { password: 'another pass 99' }, u.headers)).status, 403, 'changing needs current password');
    assert.strictEqual((await call('POST', '/api/me/password', { password: 'another pass 99', current: 'correct horse 42' }, u.headers)).status, 200);
    const stored = require('../server').db.findOne('users', (x) => x.phone === '9811122233');
    assert(stored.pw && !JSON.stringify(stored).includes('another pass 99'), 'only a hash is stored');
    const bad = await call('POST', '/api/auth/password/login', { phone: '9811122233', password: 'wrong password', human: await authHuman() });
    assert.strictEqual(bad.status, 401);
    const noUser = await call('POST', '/api/auth/password/login', { phone: '9811100000', password: 'whatever12', human: await authHuman() });
    assert.strictEqual(noUser.status, 401);
    assert.strictEqual(noUser.json.error, bad.json.error, 'same message for unknown number and wrong password');
    const botty = await call('POST', '/api/auth/password/login', { phone: '9811122233', password: 'another pass 99', human: { challengeId: 'x', nonce: 'y', elapsed: 5000, website: '' } });
    assert.strictEqual(botty.status, 400, 'password login also needs the bot check');
    const ok = await call('POST', '/api/auth/password/login', { phone: '9811122233', password: 'another pass 99', human: await authHuman() });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
    assert(ok.headers['set-cookie'][0].includes('HttpOnly'));
    let sm = (await call('GET', '/api/me/summary', undefined, u.headers)).json;
    assert(['trips', 'rides', 'contacts', 'reports', 'km'].every((k) => typeof sm[k] === 'number'));
    assert.strictEqual(sm.trips, 0);
    // a finished trip shows up on the profile
    const route = [[18.5286, 73.8743], [18.55, 73.89], [18.5821, 73.9197]];
    const tr = await call('POST', '/api/trips', { from: 'A place', to: 'B place', route, vehicle: { type: 'auto' } }, u.headers);
    assert.strictEqual(tr.status, 201, JSON.stringify(tr.json));
    sm = (await call('GET', '/api/me/summary', undefined, u.headers)).json;
    assert.strictEqual(sm.live, 1);
    assert.strictEqual(sm.trips, 0, 'a live trip is not "completed" yet');
    assert.strictEqual((await call('POST', `/api/trips/${tr.json.id}/end`, { token: tr.json.token })).status, 200);
    sm = (await call('GET', '/api/me/summary', undefined, u.headers)).json;
    assert.strictEqual(sm.trips, 1);
    assert(sm.km > 5 && sm.km < 15, 'distance from the route: ' + sm.km);
    const hist = (await call('GET', '/api/me/trips', undefined, u.headers)).json.trips;
    assert.strictEqual(hist.length, 1);
    assert(hist[0].status === 'ended' && hist[0].to === 'B place' && hist[0].vehicle === 'auto');
    assert.strictEqual((await call('GET', '/api/me/trips')).status, 401);
  });

  await t('login requires a valid 10-digit number', async () => {
    resetLimits();
    for (const phone of ['12345', '98765432101', '5876543210', '+919876543210', 'abc']) {
      const r = await call('POST', '/api/auth/otp/request', { phone, human: await authHuman() });
      assert.strictEqual(r.status, 400, phone + ' -> ' + r.status);
    }
  });
  await t('bots: no puzzle, wrong puzzle, honeypot, too fast and reused puzzle are all rejected', async () => {
    resetLimits();
    const phone = '9000000011';
    const bad = [
      { human: undefined },
      { human: { challengeId: 'nope', nonce: '1', elapsed: 5000, website: '' } },
      { human: await authHuman({ nonce: 'zzzzzzzzzzzz' }) },
      { human: await authHuman({ website: 'http://spam.example' }) },
      { human: await authHuman({ elapsed: 100 }) },
    ];
    for (const b of bad) assert.strictEqual((await call('POST', '/api/auth/otp/request', { phone, ...b })).status, 400);
    const good = await authHuman();
    assert.strictEqual((await call('POST', '/api/auth/otp/request', { phone, human: good })).status, 200);
    resetLimits();
    const reuse = await call('POST', '/api/auth/otp/request', { phone: '9000000012', human: good });
    assert.strictEqual(reuse.status, 400, 'a solved puzzle must work only once');
  });
  await t('otp: wrong codes are limited to 5, a code works once, resend cooldown', async () => {
    resetLimits();
    const phone = '9000000013';
    const r = await call('POST', '/api/auth/otp/request', { phone, human: await authHuman() });
    assert.strictEqual(r.status, 200);
    const cool = await call('POST', '/api/auth/otp/request', { phone, human: await authHuman() });
    assert.strictEqual(cool.status, 429, 'cooldown');
    const wrong = r.json.demoCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) assert.strictEqual((await call('POST', '/api/auth/otp/verify', { phone, code: wrong })).status, 400);
    assert.strictEqual((await call('POST', '/api/auth/otp/verify', { phone, code: wrong })).status, 429, '5th wrong try locks');
    assert.strictEqual((await call('POST', '/api/auth/otp/verify', { phone, code: r.json.demoCode })).status, 400, 'locked code is dead');
    resetLimits();
    const p2 = '9000000014';
    const r2 = await call('POST', '/api/auth/otp/request', { phone: p2, human: await authHuman() });
    const ok = await call('POST', '/api/auth/otp/verify', { phone: p2, code: r2.json.demoCode });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await call('POST', '/api/auth/otp/verify', { phone: p2, code: r2.json.demoCode })).status, 400, 'code reuse');
    assert.strictEqual((await call('POST', '/api/auth/otp/verify', { phone: p2, code: '12345' })).status, 400, 'must be 6 digits');
  });
  await t('signup needs a verified ticket and a name; returning users just log in', async () => {
    resetLimits();
    assert.strictEqual((await call('POST', '/api/auth/signup', { ticket: 'x.y.z', name: 'Eve' })).status, 400);
    const phone = '9000000015';
    const r = await call('POST', '/api/auth/otp/request', { phone, human: await authHuman() });
    const v = await call('POST', '/api/auth/otp/verify', { phone, code: r.json.demoCode });
    assert(v.json.needsSignup && !v.headers['set-cookie'], 'no session before signup');
    assert.strictEqual((await call('POST', '/api/auth/signup', { ticket: v.json.ticket, name: 'x' })).status, 400, 'name too short');
    const tampered = v.json.ticket.replace(/\.[0-9a-f]+$/, '.' + '0'.repeat(64));
    assert.strictEqual((await call('POST', '/api/auth/signup', { ticket: tampered, name: 'Eve' })).status, 400, 'forged ticket');
    const ok = await call('POST', '/api/auth/signup', { ticket: v.json.ticket, name: 'Eve <b>X</b>' });
    assert.strictEqual(ok.status, 201);
    assert(!/[<>]/.test(ok.json.user.name), ok.json.user.name);
    assert(/HttpOnly/.test(ok.headers['set-cookie'][0]) && /SameSite=Lax/.test(ok.headers['set-cookie'][0]));
    assert.strictEqual((await call('POST', '/api/auth/signup', { ticket: v.json.ticket, name: 'Eve2' })).status, 409, 'cannot sign up twice');
    resetLimits();
    const again = await loginAs(phone, 'ignored');
    assert.strictEqual(again.user.id, ok.json.user.id, 'same account on second login');
  });
  await t('session: /api/me, logout ends it, garbage cookie is ignored', async () => {
    const me = await call('GET', '/api/me', undefined, alice.headers);
    assert.strictEqual(me.json.user.name, 'Alice Test');
    assert.strictEqual(me.json.config.otpMode, 'demo');
    assert.strictEqual((await call('GET', '/api/me')).json.user, null);
    assert.strictEqual((await call('GET', '/api/me', undefined, { Cookie: 'sp_session=' + 'a'.repeat(64) })).json.user, null);
    resetLimits();
    const tmpUser = await loginAs('9000000016', 'Temp');
    assert.strictEqual((await call('POST', '/api/auth/logout', {}, tmpUser.headers)).status, 200);
    assert.strictEqual((await call('GET', '/api/me', undefined, tmpUser.headers)).json.user, null, 'old cookie is dead server-side');
  });
  await t('login is required for trips, reports, contacts and carpool', async () => {
    for (const [m, p, b] of [['POST', '/api/trips', {}], ['POST', '/api/reports', { lat: 1, lng: 1, category: 'other' }], ['GET', '/api/contacts'], ['POST', '/api/contacts', { name: 'A', phone: '9876500000' }], ['POST', '/api/carpool', {}], ['POST', '/api/carpool/search', {}], ['GET', '/api/carpool/mine']]) {
      assert.strictEqual((await call(m, p, b)).status, 401, m + ' ' + p);
    }
  });
  await t('JSON content-type is required for writes (CSRF guard)', async () => {
    const r = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/contacts', method: 'POST', headers: { 'Content-Type': 'text/plain', ...alice.headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.write('{"name":"A","phone":"9876500000"}'); req.end();
    });
    assert.strictEqual(r, 415);
  });
  await t('contacts: only valid 10-digit numbers, max 5, no duplicates, owner-only delete', async () => {
    for (const phone of ['98765', '98765432101', '5876543210', '+919876543210', 'abcdefghij']) {
      assert.strictEqual((await call('POST', '/api/contacts', { name: 'Dad', phone }, alice.headers)).status, 400, phone);
    }
    assert.strictEqual((await call('POST', '/api/contacts', { name: '', phone: '9876500001' }, alice.headers)).status, 400);
    const dad = await call('POST', '/api/contacts', { name: 'Dad', phone: '9876500001' }, alice.headers);
    assert.strictEqual(dad.status, 201);
    assert.strictEqual((await call('POST', '/api/contacts', { name: 'Dad again', phone: '9876500001' }, alice.headers)).status, 409);
    for (let i = 2; i <= 5; i++) assert.strictEqual((await call('POST', '/api/contacts', { name: 'C' + i, phone: '987650000' + i }, alice.headers)).status, 201);
    assert.strictEqual((await call('POST', '/api/contacts', { name: 'Six', phone: '9876500009' }, alice.headers)).status, 400, 'max 5');
    resetLimits();
    const mallory = await loginAs('9000000017', 'Mallory');
    assert.strictEqual((await call('DELETE', '/api/contacts/' + dad.json.contact.id, undefined, mallory.headers)).status, 404, 'cannot delete someone else\'s contact');
    assert.deepStrictEqual((await call('GET', '/api/contacts', undefined, mallory.headers)).json.contacts, []);
    assert.strictEqual((await call('DELETE', '/api/contacts/' + dad.json.contact.id, undefined, alice.headers)).status, 200);
    assert.strictEqual((await call('GET', '/api/contacts', undefined, alice.headers)).json.contacts.length, 4);
  });
  await t('score returns ride fares only for ride (drive) mode', async () => {
    const drive = await call('POST', '/api/score', { ...routePayload, mode: 'drive' });
    assert.strictEqual(drive.json.fares.length, 2);
    assert.strictEqual(drive.json.fares[0].length, 4);
    const walk = await call('POST', '/api/score', { ...routePayload, mode: 'walk' });
    assert(!('fares' in walk.json));
  });
  await t('carpool: post, find, join, full, leave, cancel, privacy', async () => {
    resetLimits();
    const owner = await loginAs('9000000021', 'Olivia Owner', { isWoman: true });
    const rider = await loginAs('9000000022', 'Rahul Rider');
    const rider2 = await loginAs('9000000023', 'Riya Rider', { isWoman: true });
    const when = Date.now() + 30 * 60e3;
    const post = await call('POST', '/api/carpool', {
      from: { name: 'College', lat: 18.5, lng: 73.8 }, to: { name: 'Airport', lat: 18.6, lng: 73.9 },
      route: line(18.5, 73.8, 18.6, 73.9, 30), departAt: when, seats: 1, fareTotal: 300, vehicle: 'cab_mini', sharePhone: true,
    }, owner.headers);
    assert.strictEqual(post.status, 201, JSON.stringify(post.json));
    const id = post.json.ride.id;
    assert.strictEqual(post.json.ride.ownerName, 'Olivia');
    const q = { from: { name: 'Near', lat: 18.502, lng: 73.802 }, to: { name: 'Near airport', lat: 18.595, lng: 73.895 }, departAt: when + 10 * 60e3 };
    const found = await call('POST', '/api/carpool/search', q, rider.headers);
    assert.strictEqual(found.json.matches.length, 1);
    assert.strictEqual(found.json.matches[0].farePerPerson, 150);
    assert.strictEqual(found.json.matches[0].ownerPhone, null, 'phone hidden until joined');
    assert.strictEqual((await call('POST', '/api/carpool/search', { ...q, from: q.to, to: q.from }, rider.headers)).json.matches.length, 0, 'wrong direction');
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/join', {}, owner.headers)).status, 400, 'own ride');
    const join = await call('POST', '/api/carpool/' + id + '/join', { pickup: { name: 'Gate 2', lat: 18.502, lng: 73.802 }, sharePhone: true }, rider.headers);
    assert.strictEqual(join.status, 200);
    assert.strictEqual(join.json.ride.ownerPhone, '9000000021', 'owner chose to share phone with riders');
    assert.strictEqual(join.json.ride.seatsLeft, 0);
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/join', {}, rider.headers)).status, 409, 'already joined');
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/join', {}, rider2.headers)).status, 409, 'full');
    assert.strictEqual((await call('POST', '/api/carpool/search', q, rider2.headers)).json.matches.length, 0, 'full rides are not offered');
    const mineOwner = (await call('GET', '/api/carpool/mine', undefined, owner.headers)).json.rides[0];
    assert.strictEqual(mineOwner.riders[0].name, 'Rahul');
    assert.strictEqual(mineOwner.riders[0].phone, '9000000022', 'rider chose to share their number');
    assert.strictEqual(mineOwner.riders[0].pickup.name, 'Gate 2');
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/cancel', {}, rider.headers)).status, 403, 'only owner cancels');
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/leave', {}, rider.headers)).status, 200);
    assert.strictEqual((await call('POST', '/api/carpool/search', q, rider2.headers)).json.matches.length, 1, 'seat is free again');
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/cancel', {}, owner.headers)).status, 200);
    assert.strictEqual((await call('POST', '/api/carpool/' + id + '/join', {}, rider2.headers)).status, 404, 'cancelled');
  });
  await t('carpool: women-only rides, validation and limits', async () => {
    resetLimits();
    const man = await loginAs('9000000024', 'Manish');
    const woman = await loginAs('9000000025', 'Wendy', { isWoman: true });
    const base = { from: { name: 'A', lat: 18.5, lng: 73.8 }, to: { name: 'B', lat: 18.6, lng: 73.9 }, route: line(18.5, 73.8, 18.6, 73.9, 30), departAt: Date.now() + 3600e3, seats: 2, fareTotal: 200, vehicle: 'auto' };
    assert.strictEqual((await call('POST', '/api/carpool', { ...base, womenOnly: true }, man.headers)).status, 403, 'men cannot post women-only rides');
    assert.strictEqual((await call('POST', '/api/carpool', { ...base, vehicle: 'bike' }, woman.headers)).status, 400, 'bikes cannot be shared');
    assert.strictEqual((await call('POST', '/api/carpool', { ...base, vehicle: undefined }, woman.headers)).status, 400, 'vehicle required');
    assert.strictEqual((await call('POST', '/api/carpool', { ...base, seats: 9 }, woman.headers)).status, 400);
    assert.strictEqual((await call('POST', '/api/carpool', { ...base, departAt: Date.now() + 10 * 86400000 }, woman.headers)).status, 400);
    assert.strictEqual((await call('POST', '/api/carpool', { ...base, route: [] }, woman.headers)).status, 400);
    const ride = await call('POST', '/api/carpool', { ...base, womenOnly: true }, woman.headers);
    assert.strictEqual(ride.status, 201);
    assert.strictEqual((await call('POST', '/api/carpool/' + ride.json.ride.id + '/join', {}, man.headers)).status, 403, 'men cannot join women-only');
    const q = { from: { lat: 18.502, lng: 73.802 }, to: { lat: 18.595, lng: 73.895 }, departAt: base.departAt };
    assert((await call('POST', '/api/carpool/search', q, man.headers)).json.matches.every((m) => !m.offer.womenOnly), 'women-only hidden from men');
    for (let i = 0; i < 2; i++) assert.strictEqual((await call('POST', '/api/carpool', base, woman.headers)).status, 201);
    assert.strictEqual((await call('POST', '/api/carpool', base, woman.headers)).status, 400, 'max 3 open rides');
  });
  await t('analytics: client events accepted, unknown ones rejected', async () => {
    resetLimits();
    assert.strictEqual((await call('POST', '/api/events', { type: 'search', anon: 'abc', props: { mode: 'walk' } })).status, 200);
    assert.strictEqual((await call('POST', '/api/events', { type: 'ride_selected', props: { v: 'bike' } }, alice.headers)).status, 200);
    assert.strictEqual((await call('POST', '/api/events', { type: 'trip_start' })).status, 400, 'server-only events cannot be forged');
    assert.strictEqual((await call('POST', '/api/events', { type: 'nope' })).status, 400);
  });
  await t('admin: needs the key; stats and CSV export work', async () => {
    resetLimits();
    const key = { 'x-admin-key': process.env.ADMIN_KEY };
    assert.strictEqual((await call('GET', '/api/admin/stats')).status, 403);
    assert.strictEqual((await call('GET', '/api/admin/stats', undefined, { 'x-admin-key': 'wrong' })).status, 403);
    const st = await call('GET', '/api/admin/stats', undefined, key);
    assert.strictEqual(st.status, 200);
    assert(st.json.totals.users >= 5, JSON.stringify(st.json.totals));
    assert(st.json.totals.searches >= 1 && st.json.totals.tripsStarted >= 1 && st.json.totals.sosEvents >= 1);
    assert(st.json.totals.trustedContacts >= 1 && st.json.totals.carpoolOffers >= 1 && st.json.totals.carpoolJoins >= 1);
    assert.strictEqual(st.json.byDay.length, 14);
    assert(st.json.recentUsers.every((u) => /^\d{2}\*{6}\d{2}$/.test(u.phone)), 'phones masked in stats');
    const csv = await call('GET', '/api/admin/export?coll=users&format=csv', undefined, key);
    assert.strictEqual(csv.status, 200);
    assert(/^id,/.test(csv.text) || /phone/.test(csv.text.split('\n')[0]));
    assert.strictEqual((await call('GET', '/api/admin/export?coll=otps', undefined, key)).status, 400, 'secrets collections are not exportable');
    const saved = process.env.ADMIN_KEY;
    delete process.env.ADMIN_KEY;
    assert.strictEqual((await call('GET', '/api/admin/stats', undefined, key)).status, 503, 'admin disabled without a key');
    process.env.ADMIN_KEY = saved;
  });
  await t('signup can set a password, and it works for the next login', async () => {
    const ch = (await call('GET', '/api/auth/challenge')).json;
    const nonce = solvePow(ch.salt, ch.bits);
    const rq = await call('POST', '/api/auth/otp/request', { phone: '9833300044', human: { challengeId: ch.id, nonce, elapsed: 5000, website: '' } });
    const vr = await call('POST', '/api/auth/otp/verify', { phone: '9833300044', code: rq.json.demoCode });
    const short = await call('POST', '/api/auth/signup', { ticket: vr.json.ticket, name: 'Tara', password: 'short' });
    assert.strictEqual(short.status, 400, 'short password rejected');
    const ok = await call('POST', '/api/auth/signup', { ticket: vr.json.ticket, name: 'Tara', password: 'tara-secret-9' });
    assert.strictEqual(ok.status, 201, 'ticket still valid after the rejected attempt: ' + JSON.stringify(ok.json));
    const login = await call('POST', '/api/auth/password/login', { phone: '9833300044', password: 'tara-secret-9', human: await authHuman() });
    assert.strictEqual(login.status, 200, JSON.stringify(login.json));
    const wrong = await call('POST', '/api/auth/password/login', { phone: '9833300044', password: 'not-the-password', human: await authHuman() });
    assert.strictEqual(wrong.status, 401);
  });
  await t('lost contact: server raises SOS and texts the safety circle by itself', async () => {
    const srv = require('../server');
    const sent = [];
    srv.setSmsSender(async (phone, msg) => { sent.push({ phone, msg }); });
    const u = await loginAs('9822200011', 'Meera');
    await call('POST', '/api/contacts', { name: 'Dad', phone: '9822200022' }, u.headers);
    const route = [[18.5286, 73.8743], [18.55, 73.89]];
    const tr = await call('POST', '/api/trips', { from: 'A', to: 'B', route }, u.headers);
    const id = tr.json.id, token = tr.json.token;
    assert.strictEqual((await call('POST', `/api/trips/${id}/heartbeat`, { token: 'wrong' })).status, 403);
    assert.strictEqual((await call('POST', `/api/trips/${id}/heartbeat`, { token })).status, 200);
    assert.deepStrictEqual(await srv.sweepTrips(Date.now() + 60e3), [], 'one quiet minute is fine');
    const fired = await srv.sweepTrips(Date.now() + 20 * 60e3);
    assert(fired.includes(id), 'trip flagged after long silence');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].phone, '9822200022');
    assert(/lost contact/.test(sent[0].msg) && sent[0].msg.includes(id));
    assert.deepStrictEqual(await srv.sweepTrips(Date.now() + 40 * 60e3), [], 'only alerts once');
    assert.strictEqual(sent.length, 1);
    const view = (await call('GET', `/api/trips/${id}`)).json;
    assert.strictEqual(view.status, 'sos');
    assert(/lost contact/.test(view.sos.reason));
    assert(srv.db.count('alerts', (a) => a.tripId === id) === 1);
    // an ended trip never alerts; a manual SOS texts the circle too
    const t2 = await call('POST', '/api/trips', { from: 'A', to: 'B', route }, u.headers);
    await call('POST', `/api/trips/${t2.json.id}/end`, { token: t2.json.token });
    assert.deepStrictEqual(await srv.sweepTrips(Date.now() + 99 * 60e3), []);
    const t3 = await call('POST', '/api/trips', { from: 'A', to: 'B', route }, u.headers);
    await call('POST', `/api/trips/${t3.json.id}/sos`, { token: t3.json.token, reason: 'manual' });
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(sent.length, 3, 'arrival text for t2 + manual SOS text for t3');
    // arrival check-in with driver details, and the owner can read the alert log
    const t4 = await call('POST', '/api/trips', { from: 'A', to: 'Koregaon Park', route, vehicle: { type: 'cab_mini', number: 'mh12 ab 1234', driver: 'Ramesh' } }, u.headers);
    const before = sent.length;
    await call('POST', `/api/trips/${t4.json.id}/end`, { token: t4.json.token });
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(sent.length, before + 1);
    assert(/reached safely/.test(sent[sent.length - 1].msg) && sent[sent.length - 1].msg.includes('Koregaon Park'));
    await call('POST', `/api/trips/${t4.json.id}/end`, { token: t4.json.token });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(sent.length, before + 1, 'arrival text is sent once');
    const t5 = await call('POST', '/api/trips', { from: 'A', to: 'B', route, vehicle: { type: 'cab_mini', number: 'mh12 ab 1234', driver: 'Ramesh' } }, u.headers);
    await srv.sweepTrips(Date.now() + 30 * 60e3);
    assert(/MH12 AB 1234/.test(sent[sent.length - 1].msg) && /Ramesh/.test(sent[sent.length - 1].msg), 'vehicle details are in the alert');
    const al = (await call('GET', '/api/me/alerts', undefined, u.headers)).json.alerts;
    assert(al.length >= 3 && al[0].message && Array.isArray(al[0].contacts));
    assert.strictEqual((await call('GET', '/api/me/alerts')).status, 401);
    const t6 = await call('POST', '/api/trips', { from: 'A', to: 'B', route, vehicle: { type: 'auto', rideLink: 'https://m.uber.com/ul/?x=1' } }, u.headers);
    assert.strictEqual((await call('GET', `/api/trips/${t6.json.id}`)).json.vehicle.rideLink, 'https://m.uber.com/ul/?x=1');
    const t7 = await call('POST', '/api/trips', { from: 'A', to: 'B', route, vehicle: { type: 'auto', rideLink: 'javascript:alert(1)' } }, u.headers);
    assert.strictEqual((await call('GET', `/api/trips/${t7.json.id}`)).json.vehicle.rideLink, '', 'only https links accepted');
    srv.setSmsSender(require('../lib/auth').twilioSend);
  });
  await t('health shows database engine and phone-code mode', async () => {
    const h = (await call('GET', '/api/health')).json;
    assert.strictEqual(h.database, 'memory');
    assert.strictEqual(h.otpMode, 'demo');
  });
  await t('unknown API route -> 404', async () => {
    assert.strictEqual((await call('GET', '/api/nope')).status, 404);
  });

  server.close();
  // clean up test report so it doesn't pollute real data
  try {
    const f = path.join(__dirname, '..', 'data', 'reports.json');
    setTimeout(() => { try { fs.unlinkSync(f); } catch (_) {} process.exit(failures.length ? 1 : 0); }, 600);
  } catch (_) {}
  console.log(`\n${passed} passed, ${failures.length} failed`);
})();
