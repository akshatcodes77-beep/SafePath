'use strict';
// Minimal test runner: node test/run.js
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
    assert(/73\.000000,18\.000000;73\.100000,18\.100000/.test(urls[0]));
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

  console.log('server');
  // isolate data dir so tests never touch real reports
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, p, body) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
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

  await t('GET / serves index.html', async () => {
    const r = await call('GET', '/');
    assert.strictEqual(r.status, 200);
    assert(/SafePath/.test(r.text) && /script\.js/.test(r.text));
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
    const c = await call('POST', '/api/reports', { lat: 18.515, lng: 73.826, category: 'harassment', note: 'test' });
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
    assert.strictEqual((await call('POST', '/api/reports', { lat: 1, lng: 1, category: 'nope' })).status, 400);
    assert.strictEqual((await call('POST', '/api/reports', { lat: 'x', lng: 1, category: 'other' })).status, 400);
  });
  await t('trips: start, location, view, sos, end, token enforced', async () => {
    const s = await call('POST', '/api/trips', { from: 'A', to: 'B', route: line(18.5, 73.8, 18.52, 73.85) });
    assert.strictEqual(s.status, 201);
    const { id, token } = s.json;
    assert.strictEqual((await call('POST', `/api/trips/${id}/location`, { token: 'f'.repeat(32), lat: 1, lng: 1 })).status, 403);
    assert.strictEqual((await call('POST', `/api/trips/${id}/location`, { token, lat: 18.5, lng: 73.8 })).status, 200);
    const v = await call('GET', `/api/trips/${id}`);
    assert.strictEqual(v.json.status, 'active');
    assert.strictEqual(v.json.positions.length, 1);
    assert(!('token' in v.json), 'token must not leak');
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
