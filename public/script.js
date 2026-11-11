// SafePath - frontend
// Map + routing: Leaflet, OpenStreetMap (Nominatim geocoding, OSRM routing).
// Scoring, AI advice, reports and live trips: the SafePath server (/api/*).

(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- helpers
  const esc = (v) =>
    String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));

  const toRad = (d) => (d * Math.PI) / 180;
  function haversine(a, b) {
    const R = 6371000;
    const dLat = toRad(b[0] - a[0]);
    const dLng = toRad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function pointToSegment(p, a, b) {
    const kx = Math.cos(toRad(p[0])) * ((6371000 * Math.PI) / 180);
    const ky = (6371000 * Math.PI) / 180;
    const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky;
    const px = (p[1] - a[1]) * kx, py = (p[0] - a[0]) * ky;
    const len2 = bx * bx + by * by;
    let t = len2 === 0 ? 0 : (px * bx + py * by) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - t * bx, py - t * by);
  }
  function distanceToRoute(p, coords) {
    let best = Infinity;
    for (let i = 0; i < coords.length - 1; i++) best = Math.min(best, pointToSegment(p, coords[i], coords[i + 1]));
    return coords.length === 1 ? haversine(p, coords[0]) : best;
  }
  function decimate(coords, max) {
    if (coords.length <= max) return coords;
    const out = [];
    const step = (coords.length - 1) / (max - 1);
    for (let i = 0; i < max; i++) out.push(coords[Math.round(i * step)]);
    return out;
  }
  function resampleByDistance(coords, n) {
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
    const total = cum[cum.length - 1] || 1;
    const out = [];
    let j = 1;
    for (let k = 0; k < n; k++) {
      const target = (total * k) / (n - 1);
      while (j < cum.length - 1 && cum[j] < target) j++;
      const seg = cum[j] - cum[j - 1] || 1;
      const t = Math.max(0, Math.min(1, (target - cum[j - 1]) / seg));
      out.push([
        coords[j - 1][0] + (coords[j][0] - coords[j - 1][0]) * t,
        coords[j - 1][1] + (coords[j][1] - coords[j - 1][1]) * t,
      ]);
    }
    return out;
  }
  function meanDeviation(a, b) {
    const pts = decimate(a, 25);
    return pts.reduce((s, p) => s + distanceToRoute(p, b), 0) / pts.length;
  }

  async function fetchJson(url, opts = {}, timeoutMs = 12000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: ctrl.signal });
      if (!res.ok) {
        let msg = 'Request failed (' + res.status + ')';
        try { msg = (await res.json()).error || msg; } catch (_) {}
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  const postJson = (url, body, timeoutMs) =>
    fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  // Run a request that needs an account; if the session is missing, ask the person to log in and retry once.
  async function authed(fn, reason) {
    try { return await fn(); } catch (e) {
      if (e.status === 401 && (await SP.requireLogin(reason))) return fn();
      throw e;
    }
  }

  function setBusy(on) { const p = $('progress'); if (p) p.hidden = !on; }

  function setStatus(msg, kind) {
    const el = $('status');
    if (!msg) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  // Route colours follow the ranking: safest = green, next = orange, least safe = red.
  const RANK_COLORS = ['#06a557', '#f08a00', '#d93025'];
  const RANK_WORDS = ['Safest', 'Next best', 'Least safe'];
  function rankOf(i) {
    const order = state.routes.map((_, k) => k).sort((x, y) => state.routes[y].score - state.routes[x].score || x - y);
    return order.indexOf(i);
  }
  const routeColor = (i) => RANK_COLORS[Math.min(rankOf(i), 2)];
  const CATEGORY = {
    harassment: { label: 'Harassment', color: '#ef6b6b' },
    suspicious: { label: 'Suspicious activity', color: '#f08a5d' },
    poorly_lit: { label: 'Poorly lit', color: '#e8b84a' },
    isolated: { label: 'Isolated / empty', color: '#c792ea' },
    other: { label: 'Other', color: '#9aa7a0' },
    safe_spot: { label: 'Feels safe', color: '#55bd83' },
  };

  // ------------------------------------------------------------------ state
  const state = {
    fixed: { start: null, end: null }, // coordinates known without geocoding
    rawRoutes: [],
    routes: [], // raw + score
    selected: 0,
    layers: [],
    markers: [],
    help: [], // help points (police, pharmacies, ...) near the routes
    meta: null, // {from, to, mode, hour, demo}
    follow: true,
    trip: null, // {id, token, active, watchId, lastPost}
    enter: false, // true while the first results animate in
    run: 0, // increases with every search, so slow answers from an older search are ignored
    userPicked: false,
    helpDone: false,
    fares: null, // per route: list of vehicle fare estimates (ride mode)
    vehicle: 'cab_mini',
    contacts: [],
    lastPos: null,
    userMarker: null,
    sim: null,
    reportMode: false,
    reportPos: null,
    reportPin: null,
    pinTarget: null, // 'start' | 'end' while the user is choosing a point on the map
    pinMarkers: { start: null, end: null },
    bias: null, // last known user location, used to rank place suggestions
    deviation: { strikes: 0, shown: false, timer: null, cooldownUntil: 0 },
  };

  // -------------------------------------------------------------------- map
  let map = null;
  let reportLayer = null;
  let helpLayer = null;
  if (window.L) {
    map = L.map('map').setView([20.5937, 78.9629], 5);
    // Standard OpenStreetMap tiles (no API key).
    const base = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    let tileErrors = 0;
    base.on('tileerror', () => {
      if (++tileErrors === 6) {
        map.removeLayer(base);
        L.tileLayer('https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', {
          maxZoom: 19,
          subdomains: 'abc',
              attribution: '&copy; OpenStreetMap contributors',
        }).addTo(map);
      }
    });
    reportLayer = L.layerGroup().addTo(map);
    helpLayer = L.layerGroup().addTo(map);
    // dragging the map pauses auto-follow; the button turns it back on
    const rc = document.createElement('button');
    rc.type = 'button'; rc.className = 'small-button recenter'; rc.textContent = '◎ Follow me'; rc.hidden = true;
    $('map').append(rc);
    rc.addEventListener('click', () => { state.follow = true; rc.hidden = true; if (state.lastPos) map.panTo([state.lastPos.lat, state.lastPos.lng]); });
    map.on('dragstart', () => { if (state.trip && state.trip.active) { state.follow = false; rc.hidden = false; } });
    // The map sits in a sticky, flexible container: make sure Leaflet knows its real size.
    setTimeout(() => map.invalidateSize(), 300);
    window.addEventListener('load', () => map.invalidateSize());
    window.addEventListener('resize', () => map.invalidateSize());

    let moveTimer = null;
    map.on('moveend', () => {
      clearTimeout(moveTimer);
      moveTimer = setTimeout(loadReports, 400);
    });
    map.on('click', (e) => {
      if (state.pinTarget) { placePin(e.latlng.lat, e.latlng.lng); return; }
      if (!state.reportMode) return;
      state.reportPos = { lat: e.latlng.lat, lng: e.latlng.lng };
      if (state.reportPin) state.reportPin.remove();
      state.reportPin = L.marker(e.latlng).addTo(map);
      $('report-pos').textContent = `Selected: ${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
    });
  } else {
    setStatus('The map library could not load. Check your internet connection and refresh.', 'error');
  }

  async function loadReports() {
    if (!map || map.getZoom() < 11) { if (reportLayer) reportLayer.clearLayers(); return; }
    const b = map.getBounds();
    try {
      const data = await fetchJson(`/api/reports?bbox=${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}`);
      reportLayer.clearLayers();
      data.reports.forEach((r) => {
        const cat = CATEGORY[r.category] || CATEGORY.other;
        const m = L.circleMarker([r.lat, r.lng], {
          radius: 7, color: '#fff', weight: 2, fillColor: cat.color, fillOpacity: 0.95,
        });
        const box = document.createElement('div');
        const t = document.createElement('strong');
        t.textContent = cat.label;
        const when = document.createElement('div');
        const days = Math.max(0, Math.round((Date.now() - r.createdAt) / 86400000));
        when.textContent = days === 0 ? 'Reported today' : `Reported ${days} day(s) ago`;
        box.append(t, when);
        if (r.note) { const n = document.createElement('div'); n.textContent = r.note; box.append(n); }
        m.bindPopup(box);
        m.addTo(reportLayer);
      });
    } catch (_) { /* reports are optional */ }
  }

  // ------------------------------------------------------- geocode / routes
  // Place search goes through our server (/api/geocode): Photon first, Nominatim as backup.
  function biasPoint() {
    if (state.lastPos) return state.lastPos;
    if (state.bias) return state.bias;
    if (map && map.getZoom() >= 8) { const c = map.getCenter(); return { lat: c.lat, lng: c.lng }; }
    return null;
  }
  // --- Direct (browser -> OpenStreetMap services) fallbacks. They are used when the SafePath
  // server cannot reach the services itself, which happens on some cloud hosts whose shared
  // addresses are blocked by the free services. Your own browser is usually not blocked.
  function photonToPlace(f) {
    const p = (f && f.properties) || {};
    const c = f && f.geometry && f.geometry.coordinates;
    if (!c || (p.countrycode && p.countrycode !== 'IN')) return null;
    const street = [p.housenumber, p.street].filter(Boolean).join(' ');
    const name = p.name || street || p.district || p.city || p.state;
    if (!name) return null;
    const detail = [...new Set([p.name && street ? street : '', p.locality || p.suburb || p.district, p.city || p.county, p.state].filter(Boolean))]
      .filter((x) => x.toLowerCase() !== name.toLowerCase())
      .join(', ');
    return { name, detail, type: '', lat: c[1], lng: c[0] };
  }
  function nominatimToPlace(r) {
    const parts = String(r.display_name || '').split(',').map((x) => x.trim()).filter(Boolean);
    const name = r.name || parts[0];
    if (!name || !Number.isFinite(+r.lat) || !Number.isFinite(+r.lon)) return null;
    const rest = parts.filter((x) => x.toLowerCase() !== name.toLowerCase() && x !== 'India' && !/^\d{6}$/.test(x));
    return { name, detail: rest.slice(0, 3).join(', '), type: '', lat: +r.lat, lng: +r.lon };
  }
  async function directSearch(q, b) {
    try {
      let url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=12&lang=en&bbox=68,6,97.5,37.5`;
      if (b) url += `&lat=${b.lat.toFixed(4)}&lon=${b.lng.toFixed(4)}&location_bias_scale=0.4`;
      const d = await fetchJson(url, {}, 9000);
      const out = (d.features || []).map(photonToPlace).filter(Boolean).slice(0, 7);
      if (out.length) return out;
    } catch (_) { /* try Nominatim */ }
    const d = await fetchJson(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=7&countrycodes=in&q=${encodeURIComponent(q)}`, {}, 9000);
    return (Array.isArray(d) ? d : []).map(nominatimToPlace).filter(Boolean);
  }
  async function reverseName(lat, lng) {
    try {
      const r = await fetchJson(`/api/reverse?lat=${lat.toFixed(5)}&lng=${lng.toFixed(5)}`, {}, 8000);
      if (r.name) return r;
    } catch (_) { /* try direct */ }
    try {
      const d = await fetchJson(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&lat=${lat}&lon=${lng}`, {}, 8000);
      const place = nominatimToPlace({ ...d, name: d.name || (d.address && (d.address.road || d.address.suburb)) });
      if (place) return { name: place.name, detail: place.detail };
    } catch (_) { /* label is optional */ }
    return { name: '', detail: '' };
  }

  async function searchPlaces(q) {
    const b = biasPoint();
    let url = '/api/geocode?q=' + encodeURIComponent(q);
    if (b) url += `&lat=${b.lat.toFixed(4)}&lng=${b.lng.toFixed(4)}`;
    try {
      const data = await fetchJson(url, {}, 12000);
      if (data.source !== 'error') return data.results || [];
    } catch (_) { /* fall through to direct */ }
    return directSearch(q, b);
  }
  async function geocode(q) {
    const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) return { lat: +m[1], lng: +m[2] };
    const results = await searchPlaces(q);
    if (!results.length) throw new Error(`Couldn't find "${q}". Pick a suggestion from the list, add the city name, or use the pin button to choose on the map.`);
    return { lat: results[0].lat, lng: results[0].lng };
  }

  function parseOsrm(r) {
    const steps = [];
    (r.legs || []).forEach((l) =>
      (l.steps || []).forEach((s) => steps.push({ name: s.name || '', ref: s.ref || '', distance: s.distance || 0 }))
    );
    return {
      coords: r.geometry.coordinates.map((c) => [c[1], c[0]]),
      distance: r.distance,
      duration: r.duration,
      steps,
    };
  }

  let routeApprox = false; // true when a backup routing server (less exact for walking) was used
  const DIRECT_ROUTERS = {
    walk: [
      { url: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot', approx: false },
      { url: 'https://routing.openstreetmap.de/routed-bike/route/v1/bike', approx: true },
    ],
    drive: [
      { url: 'https://routing.openstreetmap.de/routed-car/route/v1/driving', approx: false },
      { url: 'https://router.project-osrm.org/route/v1/driving', approx: false },
    ],
  };
  async function osrm(mode, pts, alternatives) {
    let serverErr;
    try {
      const data = await postJson('/api/route', { mode, points: pts, alternatives }, 40000);
      if (data.approx) routeApprox = true;
      return data.routes.map(parseOsrm);
    } catch (e) {
      if (/No route found/i.test(e.message)) throw e; // a real answer, not a connection problem
      serverErr = e;
    }
    // The server could not reach a routing service: ask from this browser instead.
    const path = pts.map((p) => `${p.lng},${p.lat}`).join(';');
    for (const r of DIRECT_ROUTERS[mode]) {
      try {
        const data = await fetchJson(
          `${r.url}/${path}?overview=full&geometries=geojson&steps=true&alternatives=${alternatives ? 'true' : 'false'}`,
          {}, 15000
        );
        if (data.code === 'Ok' && data.routes && data.routes.length) {
          if (r.approx) routeApprox = true;
          return data.routes.map(parseOsrm);
        }
        if (data.code === 'NoRoute') throw new Error('No route found between these places. Try points closer to a road.');
      } catch (e) {
        if (/No route found/i.test(e.message)) throw e;
      }
    }
    throw serverErr;
  }

  function detourVias(a, b) {
    const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
    const dLat = b.lat - a.lat;
    const dLng = (b.lng - a.lng) * Math.cos(toRad(mid.lat));
    const len = Math.hypot(dLat, dLng) || 1;
    const off = 0.22;
    const perp = [-dLng / len, dLat / len];
    return [1, -1].map((sgn) => ({
      lat: mid.lat + sgn * perp[0] * len * off,
      lng: mid.lng + (sgn * perp[1] * len * off) / Math.cos(toRad(mid.lat)),
    }));
  }

  // Alternatives: the routing server's own alternatives first; if there is only one route,
  // two detours via side waypoints. For walking (which rarely returns alternatives) the detour
  // requests are started at the same time as the main request, so nothing waits in a queue.
  async function getRoutes(a, b, mode) {
    const startVias = () => detourVias(a, b).map((v) => osrm(mode, [a, v, b], false).then((r) => r[0], () => null));
    const early = mode === 'walk' ? startVias() : null;
    const routes = await osrm(mode, [a, b], true);
    if (routes.length < 2) {
      const cands = await Promise.all(early || startVias());
      cands.forEach((cand) => {
        if (!cand) return;
        const tooLong = cand.distance > routes[0].distance * 1.8;
        const novel = routes.every((x) => meanDeviation(cand.coords, x.coords) > 60);
        if (!tooLong && novel) routes.push(cand);
      });
    }
    return routes.sort((x, y) => x.duration - y.duration).slice(0, 3);
  }

  function syntheticRoutes(a, b, mode) {
    const speed = mode === 'walk' ? 1.4 : 8;
    const shares = [0.7, 0.4, 0.15];
    const bulges = [0.02, 0.16, -0.2];
    const dLat = b.lat - a.lat;
    const dLng = b.lng - a.lng;
    const list = bulges.map((bulge, i) => {
      const coords = [];
      for (let k = 0; k <= 40; k++) {
        const t = k / 40;
        const w = Math.sin(Math.PI * t) * bulge;
        coords.push([a.lat + dLat * t - dLng * w, a.lng + dLng * t + dLat * w]);
      }
      let dist = 0;
      for (let k = 1; k < coords.length; k++) dist += haversine(coords[k - 1], coords[k]);
      return {
        coords, distance: dist, duration: dist / speed,
        steps: [
          { name: 'Main Road', ref: '', distance: dist * shares[i] },
          { name: '', ref: '', distance: dist * (1 - shares[i]) },
        ],
      };
    });
    return list.sort((x, y) => x.duration - y.duration);
  }

  // -------------------------------------------------------- render results
  function routeName(i) { return 'Route ' + String.fromCharCode(65 + i); }

  // Returns false when a newer search replaced the routes while the server was working.
  async function scoreRoutes() {
    const raw = state.rawRoutes;
    const payload = {
      hour: state.meta.hour,
      mode: state.meta.mode,
      routes: raw.map((r, i) => ({
        id: String(i),
        coords: decimate(r.coords, 300),
        distance: r.distance,
        duration: r.duration,
        steps: r.steps,
        helpPoints: r.helpPoints === undefined ? null : r.helpPoints,
      })),
    };
    const out = await postJson('/api/score', payload);
    if (raw !== state.rawRoutes) return false;
    state.routes = raw.map((r, i) => ({ ...r, ...out.scores[i], name: routeName(i) }));
    state.fares = out.fares || null;
    return true;
  }

  function drawRoutes(fit) {
    state.layers.forEach((l) => l.remove());
    state.markers.forEach((l) => l.remove());
    state.layers = [];
    state.markers = [];
    if (!map) return;
    state.routes.forEach((r, i) => {
      const line = L.polyline(r.coords, { color: routeColor(i), weight: 5, opacity: 0.6 }).addTo(map);
      line.on('click', () => selectRoute(i, true));
      state.layers.push(line);
    });
    styleLayers();
    if (fit !== false) map.fitBounds(L.latLngBounds(state.routes.flatMap((r) => r.coords)), { padding: [40, 40] });
    state.markers.push(
      L.circleMarker(state.routes[0].coords[0], { radius: 8, color: '#000', weight: 3, fillColor: '#fff', fillOpacity: 1 })
        .addTo(map).bindTooltip('Pickup'),
      L.circleMarker(state.routes[0].coords.slice(-1)[0], { radius: 8, color: '#fff', weight: 3, fillColor: '#000', fillOpacity: 1 })
        .addTo(map).bindTooltip('Destination')
    );
  }
  // Re-colour the lines after a re-score without moving the map.
  function recolor() {
    state.layers.forEach((l, i) => { if (state.routes[i]) l.setStyle({ color: routeColor(i) }); });
  }

  function styleLayers() {
    state.layers.forEach((l, i) => {
      const sel = i === state.selected;
      l.setStyle({ weight: sel ? 8 : 4, opacity: sel ? 1 : 0.5, dashArray: sel ? null : '2 8' });
      if (sel) l.bringToFront();
    });
  }

  // Bike / auto / cab estimates shown right under each route (ride mode).
  function priceStrip(i) {
    const fr = state.meta && state.meta.mode === 'drive' && state.fares && state.fares[i];
    if (!fr) return '';
    return `<div class="price-strip">${fr.map((f) => `<span title="${esc(f.name)} estimate">${esc(f.icon)} ₹${f.typical}</span>`).join('')}<em>estimate</em></div>`;
  }

  function renderCards() {
    const fastest = state.routes.reduce((m, r, i, a) => (r.duration < a[m].duration ? i : m), 0);
    const best = state.routes.reduce((m, r, i, a) => (r.score > a[m].score ? i : m), 0);
    $('routes').innerHTML = state.routes
      .map((r, i) => {
        const bar = (label, v) =>
          `<div class="bar"><span>${label}</span><div class="bar-track"><div class="bar-fill" style="width:${v}%"></div></div><span>${v}</span></div>`;
        return `
        <button type="button" class="route-card${i === state.selected ? ' selected' : ''}${state.helpDone ? '' : ' score-pending'}${state.enter ? ' enter' : ''}" data-i="${i}" style="--i:${i}">
          <div class="route-head">
            <span class="route-name">${esc(r.name)}</span>
            ${i === fastest ? '<span class="tag">Fastest</span>' : ''}
            <span class="tag rank${Math.min(rankOf(i), 2)}">${RANK_WORDS[Math.min(rankOf(i), 2)]}</span>
          </div>
          <div class="route-meta">${Math.max(1, Math.round(r.duration / 60))} min · ${(r.distance / 1000).toFixed(1)} km</div>
          ${priceStrip(i)}
          <div class="score-row">
            <div class="score-ring" style="--c:${routeColor(i)}">${r.score}</div>
            <div class="score-label">${esc(r.label)}<small>${state.helpDone ? 'Confidence: ' + esc(r.confidence) : 'Checking police, shops &amp; pharmacies nearby…'}</small></div>
          </div>
          <div class="bars">
            ${bar('Visibility', r.breakdown.visibility)}
            ${bar('Activity', r.breakdown.activity)}
            ${bar('Exposure', r.breakdown.exposure)}
            ${bar('Help nearby', r.breakdown.support)}
          </div>
          <ul class="notes">${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
        </button>`;
      })
      .join('');
    $('routes').querySelectorAll('.route-card').forEach((el) =>
      el.addEventListener('click', () => selectRoute(Number(el.dataset.i), true))
    );
  }

  function selectRoute(i, byUser) {
    state.selected = i;
    if (byUser) { state.userPicked = true; SP.track('route_selected', { i, mode: state.meta && state.meta.mode }); }
    styleLayers();
    $('routes').querySelectorAll('.route-card').forEach((el, k) => el.classList.toggle('selected', k === i));
    if (map) map.fitBounds(L.latLngBounds(state.routes[i].coords), { padding: [40, 40] });
    renderHelp();
    updateGoogleLink();
    renderVehicles();
    renderCpTrip();
    saveSession();
  }

  // ---------------------------------------------------- Google Maps deep link
  function updateGoogleLink() {
    const a = $('gmaps-link');
    const r = state.routes[state.selected];
    if (!r) { a.hidden = true; return; }
    const pt = (c) => `${c[0].toFixed(6)},${c[1].toFixed(6)}`;
    const mid = resampleByDistance(r.coords, 5).slice(1, 4).map(pt).join('|');
    const travel = state.meta && state.meta.mode === 'drive' ? 'driving' : 'walking';
    a.href =
      'https://www.google.com/maps/dir/?api=1' +
      `&origin=${encodeURIComponent(pt(r.coords[0]))}` +
      `&destination=${encodeURIComponent(pt(r.coords[r.coords.length - 1]))}` +
      `&waypoints=${encodeURIComponent(mid)}&travelmode=${travel}`;
    a.hidden = false;
  }

  // ------------------------------------------------- help points (Overpass)
  // small badge icons (inline SVG, no image downloads): colour + shape make each type recognisable on the map
  const svgBadge = (bg, glyph) => `<svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="${bg}"/>${glyph}</svg>`;
  const ICONS = {
    police: svgBadge('#1d4ed8', '<path d="M12 4.5l5.5 2v4.6c0 3.4-2.3 6.2-5.5 7.4-3.2-1.2-5.5-4-5.5-7.4V6.5z" fill="#fff"/><path d="M12 8l1 2.1 2.3.3-1.7 1.6.4 2.3-2-1.1-2 1.1.4-2.3-1.7-1.6 2.3-.3z" fill="#1d4ed8"/>'),
    hospital: svgBadge('#dc2626', '<rect x="10.2" y="5.5" width="3.6" height="13" rx=".8" fill="#fff"/><rect x="5.5" y="10.2" width="13" height="3.6" rx=".8" fill="#fff"/>'),
    clinic: svgBadge('#e11d74', '<rect x="10.2" y="5.5" width="3.6" height="13" rx=".8" fill="#fff"/><rect x="5.5" y="10.2" width="13" height="3.6" rx=".8" fill="#fff"/>'),
    pharmacy: svgBadge('#059669', '<g transform="rotate(-45 12 12)"><rect x="5" y="8.6" width="14" height="6.8" rx="3.4" fill="#fff"/><path d="M12 8.6h3.6a3.4 3.4 0 010 6.8H12z" fill="#a7f3d0"/></g>'),
    fuel: svgBadge('#ea580c', '<rect x="7" y="5.5" width="6.6" height="13" rx="1.2" fill="#fff"/><rect x="8.3" y="7" width="4" height="3.2" fill="#ea580c"/><path d="M14.4 9l2.6 2v5a1 1 0 002 0v-6l-2.2-2.2" fill="none" stroke="#fff" stroke-width="1.4"/>'),
    convenience: svgBadge('#7c3aed', '<path d="M6.5 9h11l-.9 9.2H7.4z" fill="#fff"/><path d="M9.3 9V8a2.7 2.7 0 015.4 0v1" fill="none" stroke="#fff" stroke-width="1.5"/>'),
  };
  const HELP_TYPES = {
    police: { icon: '🚓', label: 'Police station', plural: 'police stations' },
    hospital: { icon: '🏥', label: 'Hospital', plural: 'hospitals' },
    clinic: { icon: '🏥', label: 'Clinic', plural: 'clinics' },
    pharmacy: { icon: '💊', label: 'Pharmacy', plural: 'pharmacies' },
    fuel: { icon: '⛽', label: 'Fuel station', plural: 'fuel stations' },
    convenience: { icon: '🏪', label: 'Shop', plural: 'shops' },
  };
  Object.keys(HELP_TYPES).forEach((k) => { HELP_TYPES[k].svg = ICONS[k]; });
  const HELP_RADIUS_M = 250;

  async function fetchHelpPoints(routes) {
    const all = routes.flatMap((r) => r.coords);
    const pad = 0.003;
    const south = Math.min(...all.map((c) => c[0])) - pad;
    const north = Math.max(...all.map((c) => c[0])) + pad;
    const west = Math.min(...all.map((c) => c[1])) - pad;
    const east = Math.max(...all.map((c) => c[1])) + pad;
    if (north - south > 0.6 || east - west > 0.6) return null; // too large for the free service
    try {
      const data = await fetchJson(`/api/help?bbox=${south},${west},${north},${east}`, {}, 30000);
      if (Array.isArray(data.points)) return data.points;
    } catch (_) { /* try directly from the browser */ }
    const box = `${south.toFixed(5)},${west.toFixed(5)},${north.toFixed(5)},${east.toFixed(5)}`;
    const query =
      `[out:json][timeout:20];(nwr["amenity"~"^(police|hospital|clinic|pharmacy|fuel)$"](${box});` +
      `nwr["shop"="convenience"](${box}););out center tags 600;`;
    for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter']) {
      try {
        const data = await fetchJson(
          url,
          { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) },
          20000
        );
        return (data.elements || [])
.map((el) => ({ el, lat: typeof el.lat === 'number' ? el.lat : el.center && el.center.lat, lon: typeof el.lon === 'number' ? el.lon : el.center && el.center.lon }))
          .filter((x) => typeof x.lat === 'number' && typeof x.lon === 'number' && x.el.tags)
          .map(({ el, lat, lon }) => {
            const type = el.tags.amenity || (el.tags.shop === 'convenience' ? 'convenience' : null);
            return HELP_TYPES[type] ? { lat, lng: lon, type, name: String(el.tags.name || '').slice(0, 80) } : null;
          })
          .filter(Boolean);
      } catch (_) { /* next server */ }
    }
    return null;
  }

  function helpNear(route) {
    return state.help.filter((p) => distanceToRoute([p.lat, p.lng], route.coords) <= HELP_RADIUS_M);
  }

  function renderHelp() {
    const card = $('help-card');
    if (helpLayer) helpLayer.clearLayers();
    const route = state.routes[state.selected];
    if (!route) { card.hidden = true; return; }
    if (route.helpPoints === undefined) {
      if (!state.helpDone) { card.hidden = true; return; }
      card.hidden = false;
      $('help-summary').innerHTML = 'Could not load police stations and pharmacies right now (the free map data server is busy). <button type="button" class="link-button" id="help-retry">Try again</button>';
      $('help-list').innerHTML = '';
      const lg = $('help-legend'); if (lg) lg.innerHTML = '';
      $('help-retry').addEventListener('click', async () => {
        $('help-summary').textContent = 'Loading help points…';
        const h = await fetchHelpPoints(state.rawRoutes).catch(() => null);
        if (h) { applyHelp(h); try { await scoreRoutes(); } catch (_) {} recolor(); styleLayers(); renderCards(); }
        renderHelp();
      });
      return;
    }
    const near = helpNear(route);
    card.hidden = false;
    const counts = {};
    near.forEach((p) => { counts[p.type] = (counts[p.type] || 0) + 1; });
    const parts = Object.keys(counts).map((t) => `${counts[t]} ${counts[t] === 1 ? HELP_TYPES[t].label.toLowerCase() : HELP_TYPES[t].plural}`);
    $('help-summary').textContent = near.length
      ? `Within ${HELP_RADIUS_M} m of ${route.name}: ${parts.join(', ')}. Shops and fuel stations may be closed late at night.`
      : `No police stations, pharmacies or shops found within ${HELP_RADIUS_M} m of ${route.name}. Stay on busier roads if you can.`;
    const ul = $('help-list');
    ul.innerHTML = '';
    near.slice(0, 6).forEach((p) => {
      const li = document.createElement('li');
      li.innerHTML = `<i class="lg-ic">${HELP_TYPES[p.type].svg}</i>`;
      li.append(document.createTextNode(' ' + (p.name || HELP_TYPES[p.type].label)));
      ul.append(li);
    });
    if (helpLayer && map) {
      // symbols appear all along every route; the ones on the chosen route are brighter and larger
      const onSel = new Set(near.map((p) => p.lat + ',' + p.lng + p.type));
      const seen = new Set();
      state.routes.forEach((r) => {
        helpNear(r).forEach((p) => {
          const k = p.lat + ',' + p.lng + p.type;
          if (seen.has(k)) return;
          seen.add(k);
          const sel = onSel.has(k);
          const icon = L.divIcon({
            className: '',
            html: `<div class="help-pin ${sel ? 'sel' : 'dim'} t-${p.type}">${HELP_TYPES[p.type].svg}</div>`,
            iconSize: sel ? [30, 30] : [22, 22],
            iconAnchor: sel ? [15, 15] : [11, 11],
          });
          L.marker([p.lat, p.lng], { icon, keyboard: false, zIndexOffset: sel ? 500 : 0 })
            .bindTooltip(`${HELP_TYPES[p.type].label}${p.name ? ': ' + p.name : ''}`)
            .addTo(helpLayer);
        });
      });
    }
    renderHelpLegend(near);
  }

  function renderHelpLegend(near) {
    let lg = $('help-legend');
    if (!lg) { lg = document.createElement('div'); lg.id = 'help-legend'; lg.className = 'help-legend'; $('help-card').append(lg); }
    const types = [...new Set(state.help.map((p) => p.type))];
    lg.innerHTML = types.map((t) => `<span class="lg-item"><i class="lg-ic">${HELP_TYPES[t].svg}</i>${HELP_TYPES[t].label}</span>`).join('');
  }

  // ------------------------------------------------ place suggestions (Uber/Rapido style)
  const RECENT_KEY = 'safepath.recent';
  function getRecents() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch (_) { return []; }
  }
  function addRecent(place) {
    try {
      if (!place.name || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) return;
      const list = getRecents().filter((p) => p.name !== place.name);
      list.unshift({ name: place.name, detail: place.detail || '', lat: place.lat, lng: place.lng });
      localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 5)));
    } catch (_) {}
  }

  const TYPE_ICON = {
    Station: '🚉', 'Bus station': '🚌', 'Bus stop': '🚏', 'Railway halt': '🚉', Airport: '✈️', University: '🎓', College: '🎓',
    School: '🏫', Hospital: '🏥', Clinic: '🏥', Pharmacy: '💊', 'Police station': '🚓', Restaurant: '🍽️', Cafe: '☕',
    Mall: '🛍️', Supermarket: '🛒', Hotel: '🏨', Hostel: '🏨', Park: '🌳', 'Place of worship': '🛕', Bank: '🏦', ATM: '🏧',
    'Fuel station': '⛽',
  };

  function attachAutocomplete(input, key) {
    const wrap = input.closest('.form-group');
    const list = document.createElement('ul');
    list.className = 'suggest';
    list.hidden = true;
    list.setAttribute('role', 'listbox');
    wrap.append(list);
    let timer = null;
    let seq = 0;
    let entries = [];
    let active = -1;

    const hide = () => { list.hidden = true; list.innerHTML = ''; entries = []; active = -1; };
    const highlight = (i) => {
      active = i;
      [...list.children].forEach((li, k) => li.classList.toggle('active', k === i));
      const li = list.children[i];
      if (li && li.scrollIntoView) li.scrollIntoView({ block: 'nearest' });
    };
    function choose(e) {
      hide();
      if (e.action === 'locate') { useCurrentLocation(); return; }
      input.value = e.name;
      state.fixed[key] = { lat: e.lat, lng: e.lng };
      addRecent(e);
      setStatus('');
    }
    function render(items, emptyText) {
      list.innerHTML = '';
      entries = items;
      active = -1;
      if (!items.length) {
        if (!emptyText) { hide(); return; }
        const li = document.createElement('li');
        li.className = 'suggest-empty';
        li.textContent = emptyText;
        list.append(li);
        list.hidden = false;
        return;
      }
      items.forEach((e, i) => {
        const li = document.createElement('li');
        li.setAttribute('role', 'option');
        const icon = document.createElement('span');
        icon.className = 'suggest-icon';
        icon.textContent = e.icon || TYPE_ICON[e.type] || '📍';
        const text = document.createElement('span');
        text.className = 'suggest-text';
        const title = document.createElement('strong');
        title.textContent = e.name;
        text.append(title);
        if (e.detail) { const d = document.createElement('small'); d.textContent = e.detail; text.append(d); }
        li.append(icon, text);
        if (e.type) { const t = document.createElement('span'); t.className = 'suggest-type'; t.textContent = e.type; li.append(t); }
        // mousedown (not click) so the input keeps focus until we have chosen
        li.addEventListener('mousedown', (ev) => { ev.preventDefault(); choose(e); });
        li.addEventListener('mouseenter', () => highlight(i));
        list.append(li);
      });
      list.hidden = false;
    }

    function showDefaults() {
      const items = [];
      if (key === 'start') items.push({ action: 'locate', icon: '🎯', name: 'Use my current location', detail: 'Uses your device GPS' });
      getRecents().forEach((r) => items.push({ ...r, icon: '🕘', type: 'Recent' }));
      render(items);
    }

    input.addEventListener('focus', () => { if (!input.value.trim()) showDefaults(); });
    input.addEventListener('input', () => {
      state.fixed[key] = null;
      clearTimeout(timer);
      const q = input.value.trim();
      if (!q) { showDefaults(); return; }
      if (q.length < 2) { hide(); return; }
      timer = setTimeout(async () => {
        const mine = ++seq;
        try {
          const results = await searchPlaces(q);
          if (mine !== seq || document.activeElement !== input) return;
          render(results, 'No matches yet. Try adding the city, or use the pin button to choose on the map.');
        } catch (_) {
          if (mine === seq) render([], 'Search is unavailable right now. Use the pin button to choose on the map.');
        }
      }, 250);
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { hide(); return; }
      if (list.hidden || !entries.length) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); highlight((active + 1) % entries.length); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); highlight((active - 1 + entries.length) % entries.length); }
      else if (ev.key === 'Enter' && active >= 0) { ev.preventDefault(); choose(entries[active]); }
    });
    input.addEventListener('blur', () => setTimeout(hide, 150));
  }

  // ------------------------------------------------ current location
  function getPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject({ code: 0 });
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
        (err) => reject(err),
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
      );
    });
  }
  function locationError(err) {
    const inFrame = window.self !== window.top;
    if (inFrame) return 'Location is blocked inside the Replit preview pane. Click "Open in new tab" above the preview, then try again.';
    switch (err && err.code) {
      case 1: return 'Location permission is blocked. Click the lock icon next to the web address, set Location to Allow, then reload. On a Mac also check System Settings > Privacy & Security > Location Services > your browser.';
      case 2: return 'Your device could not work out its location. Turn on Location Services, or choose your starting point with the pin button.';
      case 3: return 'Finding your location took too long. Try again, or choose your starting point with the pin button.';
      default: return 'This browser cannot share its location. Type your starting point, or use the pin button.';
    }
  }
  async function useCurrentLocation() {
    setStatus('Getting your location… allow the browser prompt if it appears.');
    try {
      const pos = await getPosition();
      const point = { lat: pos.lat, lng: pos.lng };
      state.fixed.start = point;
      state.bias = point;
      $('start').value = 'My current location';
      if (map) { map.setView([pos.lat, pos.lng], 15); setUserMarker(pos.lat, pos.lng); }
      setStatus('');
      try {
        const r = await reverseName(pos.lat, pos.lng);
        if (r.name && state.fixed.start === point) $('start').value = r.detail ? `${r.name}, ${r.detail.split(',')[0]}` : r.name;
      } catch (_) { /* the label is a nicety */ }
    } catch (err) {
      setStatus(locationError(err), 'error');
    }
  }

  // ------------------------------------------------ choose a point on the map
  function cancelPin() {
    state.pinTarget = null;
    const el = $('map');
    if (el) el.classList.remove('pinning');
  }
  function startPin(key) {
    if (!map) { setStatus('The map is not available.', 'error'); return; }
    if (state.pinTarget === key) { cancelPin(); setStatus(''); return; }
    setReportMode(false);
    state.pinTarget = key;
    $('map').classList.add('pinning');
    $('map').scrollIntoView({ behavior: 'smooth', block: 'center' });
    setStatus(key === 'start' ? 'Tap the map to set your starting point.' : 'Tap the map to set your destination.');
  }
  async function placePin(lat, lng) {
    const key = state.pinTarget;
    cancelPin();
    if (!key) return;
    const point = { lat, lng };
    state.fixed[key] = point;
    const input = $(key === 'start' ? 'start' : 'destination');
    input.value = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    if (state.pinMarkers[key]) state.pinMarkers[key].remove();
    state.pinMarkers[key] = L.circleMarker([lat, lng], {
      radius: 8, color: key === 'start' ? '#000' : '#fff', weight: 3, fillColor: key === 'start' ? '#fff' : '#000', fillOpacity: 1,
    }).addTo(map).bindTooltip(key === 'start' ? 'Start' : 'Destination');
    setStatus('Point set. Looking up the place name…');
    try {
      const r = await reverseName(lat, lng);
      if (r.name && state.fixed[key] === point) input.value = r.detail ? `${r.name}, ${r.detail.split(',')[0]}` : r.name;
    } catch (_) { /* coordinates are fine as a label */ }
    setStatus('');
  }

  async function loadInsight() {
    const box = $('insight');
    box.hidden = false;
    $('insight-text').textContent = 'Analysing your options…';
    $('insight-badge').textContent = '';
    try {
      const out = await postJson('/api/insights', {
        from: state.meta.from,
        to: state.meta.to,
        mode: state.meta.mode,
        hour: state.meta.hour,
        routes: state.routes.map((r) => ({
          id: r.id, name: r.name, score: r.score, label: r.label, confidence: r.confidence,
          durationMin: Math.round(r.duration / 60), distanceKm: r.distance / 1000,
          mainRoadShare: r.mainRoadShare, notes: r.notes, breakdown: r.breakdown,
        })),
      });
      $('insight-text').textContent = out.text;
      $('insight-badge').textContent = out.source === 'claude' ? 'Claude AI' : 'Rule-based';
    } catch (e) {
      $('insight-text').textContent = 'Advice is unavailable right now. Compare the scores above.';
    }
  }

  function hourFromInput() {
    const v = $('travel-time').value || '12:00';
    const [h, m] = v.split(':').map(Number);
    return h + (m || 0) / 60;
  }

  // ------------------------------------------------------------ ride options
  function renderVehicles() {
    const box = $('ride-options');
    const fares = state.meta && state.meta.mode === 'drive' && state.fares && state.fares[state.selected];
    $('vehicle-fields').hidden = !fares;
    if (!fares) { box.hidden = true; return; }
    box.hidden = false;
    if (!fares.some((f) => f.id === state.vehicle)) state.vehicle = 'cab_mini';
    const list = $('vehicle-list');
    list.innerHTML = '';
    fares.forEach((f, idx) => {
      const b = el('button', 'vehicle' + (f.id === state.vehicle ? ' selected' : ''));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(f.id === state.vehicle));
      const main = el('div', 'vehicle-main');
      main.append(el('strong', '', f.name), el('small', '', `${f.etaMin} min · ${f.seats} ${f.seats === 1 ? 'seat' : 'seats'}`));
      // carpooling is for autos and cabs only (a bike carries one rider)
      if (f.id !== 'bike') main.append(el('small', 'carpool-hint', `🤝 Carpool ≈ ₹${Math.max(5, Math.round(f.typical / 2 / 5) * 5)} each`));
      const price = el('div', 'vehicle-price', '₹' + f.typical);
      price.append(el('small', '', `₹${f.low}–${f.high}`));
      b.append(el('div', 'vehicle-icon', f.icon), main, price);
      b.style.setProperty('--i', idx);
      if (state.enter) b.classList.add('enter');
      b.addEventListener('click', () => {
        state.vehicle = f.id;
        SP.track('ride_selected', { v: f.id });
        renderVehicles();
        saveSession();
      });
      list.append(b);
    });
    updateBookLinks();
    const busy = fares.some((f) => f.busy);
    $('fare-note').textContent =
      'Estimated from distance, time and time of day' + (busy ? ' (busy hours cost more)' : '') +
      '. This is not a booking: book with your ride app, then start a safe trip here to share it live.';
  }

  // Opens the ride apps. Uber supports a documented "universal link" with pickup and drop-off;
  // for Ola and Rapido we open their booking sites (no public pre-fill link we can rely on).
  function updateBookLinks() {
    const r = state.routes[state.selected];
    if (!r || !state.meta) return;
    const a = r.coords[0];
    const b = r.coords[r.coords.length - 1];
    const e = encodeURIComponent;
    const f = (n) => Number(n).toFixed(6);
    $('book-uber').href =
      `https://m.uber.com/ul/?action=setPickup&pickup%5Blatitude%5D=${f(a[0])}&pickup%5Blongitude%5D=${f(a[1])}&pickup%5Bnickname%5D=${e(state.meta.from.slice(0, 60))}` +
      `&dropoff%5Blatitude%5D=${f(b[0])}&dropoff%5Blongitude%5D=${f(b[1])}&dropoff%5Bnickname%5D=${e(state.meta.to.slice(0, 60))}`;
    $('book-ola').href =
      `https://book.olacabs.com/?serviceType=p2p&lat=${f(a[0])}&lng=${f(a[1])}&pickup=${e(state.meta.from.slice(0, 60))}` +
      `&drop_lat=${f(b[0])}&drop_lng=${f(b[1])}&drop=${e(state.meta.to.slice(0, 60))}`;
    $('book-rapido').href = 'https://www.rapido.bike/';
  }

  const routeCache = new Map(); // routes + help points per journey, so changing only the time is instant
  const CACHE_MS = 10 * 60e3;
  const cacheKey = (a, b, mode) => `${mode}|${a.lat.toFixed(5)},${a.lng.toFixed(5)}|${b.lat.toFixed(5)},${b.lng.toFixed(5)}`;
  function remember(key, val) {
    routeCache.set(key, { ...val, t: Date.now() });
    if (routeCache.size > 12) routeCache.delete(routeCache.keys().next().value);
  }
  function applyHelp(help) {
    if (!help) return;
    state.help = help;
    state.rawRoutes.forEach((r) => {
      r.helpPoints = help.filter((p) => distanceToRoute([p.lat, p.lng], r.coords) <= HELP_RADIUS_M).length;
    });
  }
  const bestIndex = () => state.routes.reduce((m, r, i, arr) => (r.score > arr[m].score ? i : m), 0);

  // Second stage: runs in the background while the person already sees routes and prices.
  async function refineWithHelp(run, key, helpPromise) {
    let help = null;
    try { help = await helpPromise; } catch (_) { /* scores stay provisional */ }
    if (run !== state.run) return;
    if (help) { const e = routeCache.get(key); if (e) e.help = help; }
    applyHelp(help);
    state.helpDone = true;
    try { if (help) await scoreRoutes(); } catch (_) { /* keep the first scores */ }
    if (run !== state.run) return;
    if (!state.userPicked) state.selected = bestIndex();
    recolor();
    styleLayers();
    renderCards();
    renderHelp();
    updateGoogleLink();
    renderVehicles();
    setBusy(false);
    loadInsight();
  }

  async function findRoutes(ev, opts) {
    if (ev && ev.preventDefault) ev.preventDefault();
    const sample = Boolean(opts && opts.sample);
    cancelPin();
    routeApprox = false;
    const startText = $('start').value.trim();
    const endText = $('destination').value.trim();
    if (!startText || !endText) { setStatus('Please enter both locations.', 'error'); return; }

    const run = ++state.run;
    const btn = $('find-btn');
    btn.disabled = true;
    $('routes').innerHTML = '<div class="skeleton" style="--i:0"></div><div class="skeleton" style="--i:1"></div><div class="skeleton" style="--i:2"></div>';
    $('insight').hidden = true;
    $('trip-panel').hidden = true;
    $('help-card').hidden = true;
    $('ride-options').hidden = true;
    $('gmaps-link').hidden = true;
    setStatus('Finding locations…');
    setBusy(true);
    const mode = $('mode').value;
    SP.track('search', { mode });

    try {
      // both places are looked up at the same time
      const [a, b] = await Promise.all([
        state.fixed.start || geocode(startText),
        state.fixed.end || geocode(endText),
      ]);
      if (run !== state.run) return;
      if (haversine([a.lat, a.lng], [b.lat, b.lng]) < 50) throw new Error('Your pickup and destination are almost the same place. Please choose two different places.');
      if (!state.fixed.start) state.fixed.start = a;
      if (!state.fixed.end) state.fixed.end = b;

      const key = cacheKey(a, b, mode);
      let entry = routeCache.get(key);
      if (entry && Date.now() - entry.t > CACHE_MS) { routeCache.delete(key); entry = null; }
      let demo = false;
      if (entry) {
        state.rawRoutes = entry.routes.map((r) => ({ ...r }));
        routeApprox = entry.approx;
      } else {
        setStatus('Finding routes…');
        try {
          state.rawRoutes = await getRoutes(a, b, mode);
        } catch (e) {
          // Made-up routes are only ever shown for the built-in sample journey, never for real places.
          if (!sample) throw e;
          state.rawRoutes = syntheticRoutes(a, b, mode);
          demo = true;
        }
        if (run !== state.run) return;
        if (!demo) remember(key, { routes: state.rawRoutes.map((r) => ({ ...r })), approx: routeApprox, help: undefined });
      }
      if (!demo) {
        if (startText !== 'My current location') addRecent({ name: startText, lat: a.lat, lng: a.lng });
        addRecent({ name: endText, lat: b.lat, lng: b.lng });
      }
      state.meta = { from: startText, to: endText, mode, hour: hourFromInput(), demo };
      state.selected = 0;
      state.userPicked = false;
      state.help = [];
      state.rawRoutes.forEach((r) => { delete r.helpPoints; });

      // help points (police, pharmacies, shops) are fetched in the background, in parallel with scoring
      const helpKnown = entry && entry.help ? entry.help : null;
      if (helpKnown) applyHelp(helpKnown);
      state.helpDone = demo || Boolean(helpKnown);
      const helpPromise = state.helpDone ? null : fetchHelpPoints(state.rawRoutes);

      setStatus('Scoring routes…');
      if (!(await scoreRoutes())) return;
      if (run !== state.run) return;
      state.selected = bestIndex();
      state.enter = true;
      drawRoutes(true);
      renderCards();
      renderHelp();
      updateGoogleLink();
      renderVehicles();
      renderCpTrip();
      state.enter = false;
      if (!state.trip || !state.trip.active) {
        setTripUi(false, 'Start the journey to share a live link with people you trust.', 'Not started');
      }
      $('trip-panel').hidden = false;
      if (state.trip && state.trip.active) setStatus('Your live journey is still being shared. Comparing routes does not affect it. Tap "End trip" when you arrive.', '');
      else if (demo) setStatus('Live routing is unavailable, so these are sample routes for demonstration only.', 'warn');
      else if (routeApprox) setStatus('Walking routes are approximate right now because the main routing server is busy.', 'warn');
      else setStatus('');
      btn.disabled = false;
      loadReports();
      saveSession();
      if (helpPromise) refineWithHelp(run, key, helpPromise);
      else { setBusy(false); loadInsight(); }
    } catch (e) {
      if (run === state.run) { setBusy(false); $('routes').innerHTML = ''; setStatus(e.message || 'Something went wrong. Please try again.', 'error'); }
    } finally {
      if (run === state.run) btn.disabled = false;
    }
  }

  // ------------------------------------------------- safety circle (contacts)
  const CONTACT_KEY = 'safepath.contacts'; // old versions kept contacts on the device only
  async function migrateOldContacts() {
    try {
      const old = JSON.parse(localStorage.getItem(CONTACT_KEY) || 'null');
      if (!Array.isArray(old) || !old.length) return;
      for (const c of old.slice(0, 5)) {
        const p = SP.normalizePhone(c && c.phone);
        if (c && c.name && SP.validPhone(p)) { try { await SP.api('POST', '/api/contacts', { name: c.name, phone: p }); } catch (_) { /* skip */ } }
      }
      localStorage.removeItem(CONTACT_KEY);
    } catch (_) { /* nothing to migrate */ }
  }
  async function loadContacts() {
    if (!SP.user) { state.contacts = []; renderContacts(); renderShareTargets(); return; }
    try {
      await migrateOldContacts();
      state.contacts = (await SP.api('GET', '/api/contacts')).contacts || [];
    } catch (_) { /* keep what we have */ }
    renderContacts();
    renderShareTargets();
  }

  function renderContacts() {
    const ul = $('contact-list');
    ul.innerHTML = '';
    $('contact-form').hidden = !SP.user;
    if (!SP.user) {
      const li = el('li', 'muted small', 'Log in to save people who should get your live location and SOS alerts. ');
      const b = el('button', 'small-button primary', 'Log in');
      b.type = 'button';
      b.addEventListener('click', () => SP.requireLogin('Log in to build your safety circle.'));
      li.append(b);
      ul.append(li);
      return;
    }
    if (!state.contacts.length) ul.append(el('li', 'muted small', 'No one yet. Add Dad, Mum, a friend: anyone who should know you are safe.'));
    state.contacts.forEach((c) => {
      const li = el('li');
      const info = el('div', 'contact-info');
      info.append(el('strong', '', c.name), el('small', 'muted', '+91 ' + c.phone.slice(0, 5) + ' ' + c.phone.slice(5)));
      const actions = el('div', 'contact-actions');
      const share = el('button', 'small-button primary', 'Share live');
      share.type = 'button';
      share.title = 'Share your live location with ' + c.name;
      share.addEventListener('click', () => shareLive(c));
      const del = el('button', 'link-button', 'Remove');
      del.type = 'button';
      del.addEventListener('click', async () => {
        try { await SP.api('DELETE', '/api/contacts/' + c.id); } catch (e) { setStatus(e.message, 'error'); return; }
        state.contacts = state.contacts.filter((x) => x.id !== c.id);
        renderContacts();
        renderShareTargets();
      });
      actions.append(share, del);
      li.append(info, actions);
      ul.append(li);
    });
  }

  async function addContact(e) {
    e.preventDefault();
    const err = $('contact-error');
    err.hidden = true;
    const name = $('contact-name').value.trim();
    const phone = SP.normalizePhone($('contact-phone').value);
    const problem = !name ? 'Enter a name.' : SP.phoneProblem(phone);
    if (problem) { err.textContent = problem; err.hidden = false; return; }
    if (state.contacts.length >= 5) { err.textContent = 'You can save up to 5 trusted contacts.'; err.hidden = false; return; }
    try {
      const d = await authed(() => SP.api('POST', '/api/contacts', { name, phone }), 'Log in to save contacts.');
      state.contacts.push(d.contact);
      $('contact-form').reset();
      renderContacts();
      renderShareTargets();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  }

  function waLink(phone, text) { return `https://wa.me/91${phone}?text=${encodeURIComponent(text)}`; }
  function smsLink(phone, text) { return `sms:+91${phone}?body=${encodeURIComponent(text)}`; }
  function shareMessage(url) {
    const who = SP.user ? SP.user.name : 'I';
    return `${who} is sharing a live journey with you on SafePath. Follow here: ${url}`;
  }

  // One row per contact with WhatsApp / SMS buttons, shown once a trip is live.
  function renderShareTargets(hotId) {
    const box = $('share-targets');
    box.innerHTML = '';
    if (!state.trip || !state.trip.active) return;
    const text = shareMessage(trackUrl(state.trip.id));
    if (!state.contacts.length) {
      const p = el('p', 'muted small', 'You have no saved contacts yet. ');
      const b = el('button', 'link-button', 'Add one in the Safety circle tab');
      b.type = 'button';
      b.addEventListener('click', () => showTab('circle'));
      p.append(b);
      box.append(p);
      return;
    }
    state.contacts.forEach((c) => {
      const row = el('div', 'share-target' + (c.id === hotId ? ' hot' : ''));
      row.append(el('strong', '', c.name));
      const acts = el('div', 'button-row');
      acts.style.marginTop = '0';
      const wa = el('a', 'small-button primary', 'WhatsApp');
      wa.href = waLink(c.phone, text);
      wa.target = '_blank';
      wa.rel = 'noopener';
      wa.addEventListener('click', () => SP.track('share_live', { via: 'whatsapp' }));
      const sms = el('a', 'small-button', 'SMS');
      sms.href = smsLink(c.phone, text);
      sms.addEventListener('click', () => SP.track('share_live', { via: 'sms' }));
      acts.append(wa, sms);
      row.append(acts);
      box.append(row);
    });
  }

  // "Share live" on a contact: start a trip if none is running, then show that contact's send buttons.
  async function shareLive(contact) {
    if (!(state.trip && state.trip.active)) {
      if (!(await startTrip({ standalone: !state.routes.length }))) return;
    }
    hideCalm(); // the person came here to send the link, so show the send buttons
    showTab('ride');
    $('trip-panel').hidden = false;
    renderShareTargets(contact.id);
    $('trip-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // --------------------------------------------------------------- carpool
  function departTimestamp() {
    const [h, m] = ($('travel-time').value || '12:00').split(':').map(Number);
    const d = new Date();
    d.setHours(h, m || 0, 0, 0);
    if (d.getTime() < Date.now() - 5 * 60e3) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  function cpPlan() {
    const r = state.routes[state.selected];
    if (!r || !state.meta) return null;
    const first = r.coords[0];
    const last = r.coords[r.coords.length - 1];
    return {
      from: { name: state.meta.from, lat: first[0], lng: first[1] },
      to: { name: state.meta.to, lat: last[0], lng: last[1] },
      departAt: departTimestamp(),
      route: decimate(r.coords, 120),
      r,
    };
  }
  function renderCpTrip() {
    const p = $('cp-trip');
    const plan = cpPlan();
    p.hidden = false;
    if (!plan) { p.textContent = 'No trip yet. Plan one on the Ride tab, then come back here.'; return; }
    const day = new Date(plan.departAt).toDateString() === new Date().toDateString() ? 'today' : 'tomorrow';
    p.textContent = `${plan.from.name} → ${plan.to.name} · ${day} ${fmtTime(plan.departAt)}`;
  }

  function rideCard(r, kind) {
    const card = el('div', 'cp-card');
    const head = el('div', 'row');
    const title = el('h4', '', `${r.from.name || 'Start'} → ${r.to.name || 'Destination'}`);
    head.append(title);
    if (kind === 'match' && r.farePerPerson) head.append(el('span', 'cp-price', '≈ ₹' + r.farePerPerson));
    card.append(head);
    const when = new Date(r.departAt);
    const dayLabel = when.toDateString() === new Date().toDateString() ? 'Today' : 'Tomorrow';
    const meta = [`${dayLabel} ${fmtTime(r.departAt)}`];
    if (kind === 'match') meta.push(`${r.timeDiffMin} min from your time`);
    meta.push(`${r.seatsLeft} of ${r.seats} seats free`);
    card.append(el('div', 'muted small', meta.join(' · ')));
    const chips = el('div');
    chips.style.margin = '6px 0';
    if (r.womenOnly) chips.append(el('span', 'chip women', 'Women only'));
    if (r.isOwner) chips.append(el('span', 'chip you', 'You are offering'));
    else if (r.joined) chips.append(el('span', 'chip you', 'You joined'));
    if (r.vehicle) chips.append(el('span', 'chip', r.vehicle.replace('_', ' ')));
    if (chips.childNodes.length) card.append(chips);
    if (!r.isOwner) card.append(el('div', 'small', 'Offered by ' + r.ownerName));
    if (kind === 'match') card.append(el('div', 'muted small', `Pickup ${r.pickupDistM} m from your start · drop-off ${r.dropDistM} m from your destination`));
    if (r.ownerPhone) {
      const a = el('a', 'small', '📞 ' + r.ownerPhone);
      a.href = 'tel:+91' + r.ownerPhone;
      card.append(a);
    }
    if (r.isOwner && r.riders.length) {
      const ul = el('ul', 'notes');
      r.riders.forEach((rd) => ul.append(el('li', '', rd.name + (rd.phone ? ' · ' + rd.phone : '') + (rd.pickup ? ' · pickup ' + rd.pickup.name : ''))));
      card.append(ul);
    }
    return card;
  }

  async function cpSearch() {
    const out = $('cp-results');
    out.innerHTML = '';
    const plan = cpPlan();
    if (!plan) { out.append(el('p', 'muted small', 'Plan a trip on the Ride tab first.')); return; }
    const btn = $('cp-search-btn');
    btn.disabled = true;
    try {
      const d = await authed(
        () => SP.api('POST', '/api/carpool/search', { from: plan.from, to: plan.to, departAt: plan.departAt }),
        'Log in to find and join shared rides.'
      );
      SP.track('carpool_view', { n: d.matches.length });
      if (!d.matches.length) {
        out.append(el('p', 'muted small', 'No one is going your way at this time yet. Offer your own seats below, or try a different time.'));
      }
      d.matches.forEach((m) => {
        const card = rideCard(m, 'match');
        const join = el('button', 'small-button primary', 'Request to join');
        join.type = 'button';
        join.style.marginTop = '8px';
        join.addEventListener('click', async () => {
          join.disabled = true;
          try {
            await SP.api('POST', `/api/carpool/${m.id}/join`, { pickup: plan.from, sharePhone: $('cp-join-phone').checked });
            setStatus('You joined the ride. Check "My shared rides" for details.', '');
            await cpSearch();
            await loadMine();
          } catch (e) { setStatus(e.message, 'error'); join.disabled = false; }
        });
        card.append(join);
        out.append(card);
      });
    } catch (e) {
      if (e.status !== 401) out.append(el('p', 'field-error', e.message));
    } finally {
      btn.disabled = false;
    }
  }

  async function loadMine() {
    const box = $('cp-mine');
    box.innerHTML = '';
    if (!SP.user) { box.append(el('p', 'muted small', 'Log in to see your shared rides.')); return; }
    try {
      const d = await SP.api('GET', '/api/carpool/mine');
      if (!d.rides.length) box.append(el('p', 'muted small', 'Nothing yet.'));
      d.rides.forEach((r) => {
        const card = rideCard(r, 'mine');
        const btn = el('button', 'small-button ghost', r.isOwner ? 'Cancel this ride' : 'Leave this ride');
        btn.type = 'button';
        btn.style.marginTop = '8px';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try { await SP.api('POST', `/api/carpool/${r.id}/${r.isOwner ? 'cancel' : 'leave'}`, {}); await loadMine(); }
          catch (e) { setStatus(e.message, 'error'); btn.disabled = false; }
        });
        card.append(btn);
        box.append(card);
      });
    } catch (_) { box.append(el('p', 'muted small', 'Could not load your rides.')); }
  }

  async function offerRide(e) {
    e.preventDefault();
    const plan = cpPlan();
    if (!plan) { setStatus('Plan a trip on the Ride tab first, then offer your seats.', 'warn'); showTab('ride'); return; }
    const fares = state.fares && state.fares[state.selected];
    const f = fares && fares.find((x) => x.id === state.vehicle);
    if (!f || f.id === 'bike') {
      setStatus('Carpooling is available for auto and cab rides only. Plan a ride, choose Auto or a Cab, then offer your seats.', 'warn');
      showTab('ride');
      return;
    }
    try {
      await authed(
        () => SP.api('POST', '/api/carpool', {
          from: plan.from, to: plan.to, route: plan.route, departAt: plan.departAt,
          seats: Number($('cp-seats').value), womenOnly: $('cp-women').checked, sharePhone: $('cp-phone').checked,
          vehicle: f ? f.id : '', fareTotal: f ? f.typical : 0,
        }),
        'Log in to offer seats.'
      );
      SP.track('carpool_post');
      setStatus('Your ride is posted. Matching riders can now find it.', '');
      await loadMine();
    } catch (ex) { setStatus(ex.message, 'error'); }
  }

  // ---------------------------------------------------------------- tabs
  function showTab(name) {
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.dataset.tab === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    ['ride', 'carpool', 'circle'].forEach((n) => { $('pane-' + n).hidden = n !== name; });
    if (name === 'carpool') { renderCpTrip(); loadMine(); }
    saveSession();
    if (name === 'circle') loadContacts();
  }

  // ------------------------------------------------------------- live trip
  const isLocalHost = () => /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(location.hostname);
  function trackUrl(id) {
    const pub = SP.config && SP.config.publicUrl;
    return `${pub || location.origin}/track.html?id=${id}`;
  }
  function warnIfLocal() {
    const pub = SP.config && SP.config.publicUrl;
    let w = $('local-warn');
    const bad = !pub && isLocalHost();
    if (!bad) { if (w) w.hidden = true; return; }
    if (!w) { w = document.createElement('p'); w.id = 'local-warn'; w.className = 'local-warn'; $('share-link').closest('.share-row').before(w); }
    w.hidden = false;
    w.textContent = 'Heads up: this link says localhost, which only works on this computer. Publish the site (and set PUBLIC_URL) so your family can open it on their phones.';
  }

  function setTripUi(active, text, badge) {
    $('trip-start').hidden = active;
    $('trip-active').hidden = !active;
    $('trip-info').textContent = text;
    $('trip-badge').textContent = badge;
    $('trip-badge').classList.toggle('live', active);
  }

  async function startTrip(opts) {
    if (state.trip && state.trip.active) return true;
    const standalone = Boolean(opts && opts.standalone);
    const r = state.routes[state.selected];
    if (!standalone && !r) return false;
    if (!(await SP.requireLogin('Log in so only you can start a live link, and your contacts can follow it.'))) return false;
    const vehicle = !standalone && state.meta && state.meta.mode === 'drive'
      ? { type: state.vehicle || '', number: $('veh-number').value, driver: $('veh-driver').value, rideLink: $('veh-link').value.trim() }
      : undefined;
    try {
      const out = await postJson('/api/trips', {
        from: standalone ? 'My live location' : state.meta.from,
        to: standalone ? '' : state.meta.to,
        route: standalone ? [] : decimate(r.coords, 300),
        vehicle,
      });
      // the trip remembers its own route, so planning other journeys never disturbs a live one
      state.follow = true;
      state.trip = { id: out.id, token: out.token, active: true, watchId: null, lastPost: 0, route: standalone ? null : r.coords, armed: false };
      $('share-link').value = trackUrl(out.id);
      warnIfLocal();
      $('trip-panel').hidden = false;
      setTripUi(true, 'Only people you send the link to can follow this. Location is shared only while the journey is active.', 'Live');
      renderShareTargets();
      showCalm();
      beginWatching();
      saveSession();
      return true;
    } catch (e) {
      setStatus('Could not start the journey: ' + e.message, 'error');
      return false;
    }
  }

  // keeps the phone checking in with the server; if it ever goes silent the server alerts the safety circle itself
  let hbTimer = null, wakeLock = null;
  function beginWatching() {
    const trip = state.trip;
    if (!trip || !trip.active || trip.silenced) return;
    if (navigator.geolocation && !state.sim && trip.watchId === null) {
      trip.watchId = navigator.geolocation.watchPosition(
        (p) => onPosition(p.coords.latitude, p.coords.longitude, false),
        () => setStatus('Location is off, so live tracking is paused. Allow location access, or use the demo tools.', 'warn'),
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
      );
    }
    const beat = () => { if (state.trip && state.trip.active) postJson(`/api/trips/${state.trip.id}/heartbeat`, { token: state.trip.token }).catch(() => {}); };
    beat();
    clearInterval(hbTimer);
    hbTimer = setInterval(beat, 45000);
    holdScreenAwake();
  }
  async function holdScreenAwake() {
    try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (_) { wakeLock = null; }
  }
  // demo: behave exactly like a phone that died or lost signal (no more location or check-ins)
  function simulatePhoneOff() {
    const t = state.trip;
    if (!t || !t.active) { setStatus('Start a journey first, then simulate the phone switching off.', 'warn'); return; }
    stopSim();
    if (t.watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(t.watchId);
    t.watchId = null;
    t.silenced = true;
    stopWatching();
    hideCalm();
    setStatus('Phone "switched off": no more location or check-ins are sent. Watch the live link: the server will raise the SOS itself after the lost-contact time (about 1 to 8 minutes depending on LOST_CONTACT_MIN). Do not reload this page.', 'warn');
  }
  function stopWatching() {
    clearInterval(hbTimer); hbTimer = null;
    try { if (wakeLock) wakeLock.release(); } catch (_) {}
    wakeLock = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.trip && state.trip.active && !state.trip.silenced) { holdScreenAwake(); postJson(`/api/trips/${state.trip.id}/heartbeat`, { token: state.trip.token }).catch(() => {}); }
  });

  // ------------------------------------------- remember my screen (profile -> back to app)
  const SESS_KEY = 'safepath.session';
  const TRIP_KEY = 'safepath.trip';
  let restoring = false;
  function saveSession() {
    if (restoring) return;
    try {
      const snap = {
        start: $('start').value, end: $('destination').value, mode: $('mode').value, time: $('travel-time').value,
        fixed: state.fixed, selected: state.selected, picked: state.userPicked,
        vehicle: state.vehicle || '', hasResults: Boolean(state.routes && state.routes.length && state.meta && !state.meta.demo),
        tab: (document.querySelector('.tab.active') || {}).dataset ? document.querySelector('.tab.active').dataset.tab : 'ride',
        at: Date.now(),
      };
      sessionStorage.setItem(SESS_KEY, JSON.stringify(snap));
      const t = state.trip;
      if (t && t.active) {
        localStorage.setItem(TRIP_KEY, JSON.stringify({ id: t.id, token: t.token, route: t.route ? decimate(t.route, 300) : null, armed: t.armed, calm: !$('calm').hidden, u: SP.user ? SP.user.id : null }));
      } else localStorage.removeItem(TRIP_KEY);
    } catch (_) { /* storage blocked: the app still works, it just will not remember */ }
  }
  async function restoreSession() {
    let snap = null, saved = null;
    try { snap = JSON.parse(sessionStorage.getItem(SESS_KEY) || 'null'); saved = JSON.parse(localStorage.getItem(TRIP_KEY) || 'null'); } catch (_) {}
    restoring = true;
    try {
      // a journey that is still running comes back exactly as it was
      if (saved && saved.id && saved.token) {
        let live = false;
        try { const tr = await SP.api('GET', `/api/trips/${saved.id}`); live = tr.status === 'active' || tr.status === 'sos'; } catch (_) { live = false; }
        if (live) {
          state.trip = { id: saved.id, token: saved.token, active: true, watchId: null, lastPost: 0, route: saved.route, armed: Boolean(saved.armed) };
          $('share-link').value = trackUrl(saved.id);
          $('trip-panel').hidden = false;
          setTripUi(true, 'Only people you send the link to can follow this. Location is shared only while the journey is active.', 'Live');
          renderShareTargets();
          if (saved.calm) showCalm();
          beginWatching();
        } else { try { localStorage.removeItem(TRIP_KEY); } catch (_) {} }
      }
      if (!snap) return;
      if (snap.start) $('start').value = snap.start;
      if (snap.end) $('destination').value = snap.end;
      if (snap.time) $('travel-time').value = snap.time;
      if (snap.mode) { const seg = document.querySelector(`.seg[data-mode="${snap.mode}"]`); if (seg) seg.click(); }
      state.fixed = snap.fixed && typeof snap.fixed === 'object' ? { start: snap.fixed.start || null, end: snap.fixed.end || null } : state.fixed;
      if (snap.tab && snap.tab !== 'ride') showTab(snap.tab);
      if (snap.hasResults && snap.start && snap.end) {
        restoring = false;
        await findRoutes(null, {});
        restoring = true;
        if (state.routes && state.routes.length) {
          if (snap.vehicle && state.vehicle !== snap.vehicle) { state.vehicle = snap.vehicle; renderVehicles(); }
          if (Number.isInteger(snap.selected) && snap.selected < state.routes.length && snap.selected !== state.selected) selectRoute(snap.selected, Boolean(snap.picked));
        }
      }
    } finally { restoring = false; saveSession(); }
  }
  window.addEventListener('pagehide', saveSession);
  window.addEventListener('beforeunload', saveSession);

  function setUserMarker(lat, lng) {
    if (!map) return;
    if (!state.userMarker) {
      state.userMarker = L.circleMarker([lat, lng], {
        radius: 9, color: '#ffffff', weight: 3, fillColor: '#3b82f6', fillOpacity: 1,
      }).addTo(map).bindTooltip('You');
    } else state.userMarker.setLatLng([lat, lng]);
  }

  function onPosition(lat, lng, fromSim) {
    if (state.sim && !fromSim) return; // ignore real GPS while simulating
    state.lastPos = { lat, lng, t: Date.now() };
    setUserMarker(lat, lng);
    const trip = state.trip;
    if (trip && trip.active && state.follow && map) map.panTo([lat, lng], { animate: true, duration: 1 });
    checkArrival(lat, lng);
    if (!trip || !trip.active) return;
    if (Date.now() - trip.lastPost > 2500) {
      trip.lastPost = Date.now();
      postJson(`/api/trips/${trip.id}/location`, { token: trip.token, lat, lng }).catch(() => {});
    }
    checkDeviation(lat, lng);
  }

  // "You've arrived": within ~100 m of the destination on two readings in a row, ask (never end silently)
  function checkArrival(lat, lng) {
    const t = state.trip;
    if (!t || !t.active || !t.route || !t.route.length || t.arriveDismissed || t.silenced) return;
    const end = t.route[t.route.length - 1];
    if (haversine([lat, lng], end) <= 100) {
      t.nearEnd = (t.nearEnd || 0) + 1;
      if (t.nearEnd >= 2 && $('arrive-prompt').hidden) {
        $('arrive-prompt').hidden = false;
        hideCalm();
        if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
      }
    } else t.nearEnd = 0;
  }

  function checkDeviation(lat, lng) {
    const dev = state.deviation;
    const route = state.trip && state.trip.active && state.trip.route ? { coords: state.trip.route } : null;
    if (!route || dev.shown || Date.now() < dev.cooldownUntil) return;
    const d = distanceToRoute([lat, lng], route.coords);
    // Route watch starts only once the person has actually joined the route, so being far away
    // (for example testing from home) never raises a false alarm or an automatic SOS.
    if (!state.trip.armed) {
      if (d > 400) return;
      state.trip.armed = true;
      renderCalm();
    }
    dev.strikes = d > 250 ? dev.strikes + 1 : 0;
    if (dev.strikes >= 2) showDeviationAlert();
  }

  function showDeviationAlert() {
    const dev = state.deviation;
    dev.shown = true;
    let left = 30;
    $('deviation-count').textContent = left;
    $('deviation-alert').hidden = false;
    dev.timer = setInterval(() => {
      left -= 1;
      $('deviation-count').textContent = left;
      if (left <= 0) triggerSOS('auto: left planned route');
    }, 1000);
  }
  function hideDeviationAlert(cooldownMs) {
    const dev = state.deviation;
    clearInterval(dev.timer);
    dev.shown = false;
    dev.strikes = 0;
    dev.cooldownUntil = Date.now() + (cooldownMs || 0);
    $('deviation-alert').hidden = true;
  }

  async function endTrip() {
    const trip = state.trip;
    if (!trip) return;
    stopSim();
    if (trip.watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(trip.watchId);
    trip.active = false;
    stopWatching();
    saveSession();
    hideDeviationAlert(0);
    try { await postJson(`/api/trips/${trip.id}/end`, { token: trip.token }); } catch (_) {}
    setTripUi(false, "Journey ended. Glad you arrived. Sharing has stopped. It is saved in your profile.", 'Ended');
    renderShareTargets();
    hideCalm();
    $('arrive-prompt').hidden = true;
    SP.toast('Trip completed and saved to your profile');
  }

  // ------------------------------------------------- calm "journey mode" screen
  function renderCalm() {
    const t = state.trip;
    if (!t || !t.active) return;
    const n = state.contacts.length;
    $('calm-share').textContent = n
      ? `📍 Your live location is shared with ${n} ${n === 1 ? 'person' : 'people'} you trust`
      : '📍 Live link ready. Add people to your safety circle to send it to them';
    $('calm-watch').textContent = !t.route
      ? '👀 Live location sharing is on'
      : t.armed
        ? '👀 Route watch is on: we will check in if you drift off your route'
        : '👀 Route watch starts as soon as you are on your route';
  }
  function showCalm() {
    renderCalm();
    $('calm').hidden = false;
    document.body.classList.add('calm-open');
  }
  function hideCalm() {
    $('calm').hidden = true;
    document.body.classList.remove('calm-open');
  }

  // ------------------------------------------------------------------- SOS
  function quickPosition() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 6000, maximumAge: 30000 }
      );
    });
  }

  let lastSosMessage = '';
  // loud two-tone siren (Web Audio) with a flashing screen, until the person stops it
  let sirenCtx = null, sirenTimer = null;
  function startSiren() {
    $('siren').hidden = false;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      sirenCtx = sirenCtx || new AC();
      if (sirenCtx.state === 'suspended') sirenCtx.resume();
      const osc = sirenCtx.createOscillator();
      const gain = sirenCtx.createGain();
      osc.type = 'square';
      gain.gain.value = 0.25;
      osc.connect(gain); gain.connect(sirenCtx.destination);
      osc.start();
      let hi = false;
      const flip = () => { hi = !hi; osc.frequency.setValueAtTime(hi ? 960 : 640, sirenCtx.currentTime); };
      flip();
      sirenTimer = { osc, iv: setInterval(flip, 450) };
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]);
    } catch (_) { /* silent fallback: the screen still flashes */ }
  }
  function stopSiren() {
    $('siren').hidden = true;
    if (sirenTimer) { clearInterval(sirenTimer.iv); try { sirenTimer.osc.stop(); } catch (_) {} sirenTimer = null; }
    if (navigator.vibrate) navigator.vibrate(0);
  }

  async function triggerSOS(reason) {
    startSiren();
    hideDeviationAlert(5 * 60 * 1000);
    const pos = state.lastPos || (await quickPosition());
    const trip = state.trip && state.trip.active ? state.trip : null;
    if (trip) {
      postJson(`/api/trips/${trip.id}/sos`, {
        token: trip.token, reason, lat: pos ? pos.lat : null, lng: pos ? pos.lng : null,
      }).catch(() => {});
      $('trip-badge').textContent = 'SOS sent';
    }
    const parts = ['SOS! I need help.'];
    parts.push(pos ? `My location: https://maps.google.com/?q=${pos.lat.toFixed(6)},${pos.lng.toFixed(6)}` : 'My location is unavailable.');
    if (trip) parts.push(`Live trip: ${trackUrl(trip.id)}`);
    parts.push('(sent via SafePath)');
    lastSosMessage = parts.join(' ');

    $('sos-where').textContent = pos
      ? 'Your location is attached to the message below.'
      : 'Could not get your location. Tell your contacts where you are.';
    const box = $('sos-contacts');
    box.innerHTML = '';
    const contacts = state.contacts;
    if (!contacts.length) {
      const p = document.createElement('p');
      p.className = 'small muted';
      p.textContent = 'No one in your safety circle yet. Use "Share via other apps" or call 112.';
      box.append(p);
    }
    contacts.forEach((c) => {
      const digits = '91' + c.phone;
      const row = document.createElement('div');
      row.className = 'button-row wrap';
      const wa = document.createElement('a');
      wa.className = 'small-button';
      wa.target = '_blank';
      wa.rel = 'noopener';
      wa.href = `https://wa.me/${digits}?text=${encodeURIComponent(lastSosMessage)}`;
      wa.textContent = `WhatsApp ${c.name}`;
      const sms = document.createElement('a');
      sms.className = 'small-button';
      sms.href = smsLink(c.phone, lastSosMessage);
      sms.textContent = 'SMS';
      row.append(wa, sms);
      box.append(row);
    });
    const dlg = $('sos-dialog');
    if (!dlg.open) { if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); }
  }

  // -------------------------------------------------------- demo simulation
  function stopSim() {
    if (state.sim) { clearInterval(state.sim); state.sim = null; }
  }
  async function simulate(deviate) {
    const route = state.trip && state.trip.active && state.trip.route ? { coords: state.trip.route } : state.routes[state.selected];
    if (!route) { setStatus('Find routes first.', 'error'); return; }
    stopSim();
    if (!(await startTrip())) return;
    const trip = state.trip;
    if (trip.watchId !== null && navigator.geolocation) { navigator.geolocation.clearWatch(trip.watchId); trip.watchId = null; }
    const pts = resampleByDistance(route.coords, 80);
    let i = 0;
    state.deviation.cooldownUntil = 0;
    state.sim = setInterval(() => {
      if (i >= pts.length) { stopSim(); return; }
      let p = pts[i++];
      if (deviate && i > 25) {
        // step ~450 m sideways, perpendicular to the direction of travel
        const q = pts[Math.min(i, pts.length - 1)];
        const dLat = q[0] - p[0] || 1e-6;
        const dLng = (q[1] - p[1]) * Math.cos(toRad(p[0]));
        const len = Math.hypot(dLat, dLng) || 1;
        p = [p[0] + (-dLng / len) * 0.004, p[1] + (dLat / len) * 0.004 / Math.cos(toRad(p[0]))];
      }
      onPosition(p[0], p[1], true);
    }, 700);
  }

  // ---------------------------------------------------------------- reports
  function setReportMode(on) {
    if (on) cancelPin();
    state.reportMode = on;
    $('report-box').hidden = !on;
    $('report-btn').textContent = on ? 'Cancel report' : '+ Report a spot';
    if (!on) {
      state.reportPos = null;
      if (state.reportPin) { state.reportPin.remove(); state.reportPin = null; }
      $('report-pos').textContent = 'No spot selected yet.';
      $('report-note').value = '';
    }
  }
  async function submitReport() {
    if (!state.reportPos) { $('report-pos').textContent = 'Tap the map to choose a spot first.'; return; }
    try {
      await authed(() => postJson('/api/reports', {
        lat: state.reportPos.lat, lng: state.reportPos.lng,
        category: $('report-category').value, note: $('report-note').value,
      }), 'Log in to report a spot.');
      setReportMode(false);
      await loadReports();
      if (state.rawRoutes.length) {
        await scoreRoutes();
        drawRoutes(false);
        renderCards();
        loadInsight();
        setStatus('Thanks. Your report is included and scores were updated.', '');
      } else setStatus('Thanks. Your report helps others plan safer journeys.', '');
    } catch (e) {
      $('report-pos').textContent = e.message;
    }
  }

  // ------------------------------------------------------------------- init
  function init() {
    const now = new Date();
    $('travel-time').value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    $('journey-form').addEventListener('submit', findRoutes);
    attachAutocomplete($('start'), 'start');
    attachAutocomplete($('destination'), 'end');

    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
    document.querySelectorAll('.seg').forEach((s) =>
      s.addEventListener('click', () => {
        $('mode').value = s.dataset.mode;
        document.querySelectorAll('.seg').forEach((x) => x.classList.toggle('active', x === s));
        $('find-btn').textContent = s.dataset.mode === 'drive' ? 'See routes & prices' : 'Find safer routes';
      })
    );

    $('use-location').addEventListener('click', useCurrentLocation);
    $('pin-start').addEventListener('click', () => startPin('start'));
    $('pin-end').addEventListener('click', () => startPin('end'));

    $('sample-btn').addEventListener('click', () => {
      $('start').value = 'Pune Railway Station';
      $('destination').value = 'Pune International Airport';
      state.fixed.start = { lat: 18.5286, lng: 73.8743 };
      state.fixed.end = { lat: 18.5821, lng: 73.9197 };
      findRoutes(null, { sample: true });
    });

    $('trip-start').addEventListener('click', () => startTrip());
    $('calm-open').addEventListener('click', showCalm);
    $('calm-hide').addEventListener('click', hideCalm);
    $('calm-send').addEventListener('click', () => {
      hideCalm();
      showTab('ride');
      renderShareTargets();
      $('share-targets').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    $('calm-end').addEventListener('click', endTrip);
    $('calm-sos').addEventListener('click', () => { hideCalm(); triggerSOS('manual'); });
    ['uber', 'ola', 'rapido'].forEach((app) => $('book-' + app).addEventListener('click', () => SP.track('book_click', { app })));
    $('book-copy').addEventListener('click', async () => {
      const m = state.meta;
      if (!m) return;
      const text = `Pickup: ${m.from}\nDrop: ${m.to}`;
      try { await navigator.clipboard.writeText(text); SP.toast('Pickup and drop copied'); }
      catch (_) { setStatus(text.replace('\n', ' · '), ''); }
    });
    $('arrived-btn').addEventListener('click', endTrip);
    $('copy-link').addEventListener('click', async () => {
      const input = $('share-link');
      try { await navigator.clipboard.writeText(input.value); $('copy-link').textContent = 'Copied'; }
      catch (_) { input.select(); document.execCommand('copy'); $('copy-link').textContent = 'Copied'; }
      setTimeout(() => ($('copy-link').textContent = 'Copy'), 1500);
    });
    $('share-btn').addEventListener('click', () => {
      const url = $('share-link').value;
      const text = shareMessage(url);
      if (navigator.share) navigator.share({ title: 'My SafePath journey', text, url }).catch(() => {});
      else window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
    });
    $('veh-number').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9 -]/g, ''); });

    $('sim-walk').addEventListener('click', () => simulate(false));
    $('sim-deviate').addEventListener('click', () => simulate(true));
    $('sim-stop').addEventListener('click', stopSim);

    $('arrive-end').addEventListener('click', () => { $('arrive-prompt').hidden = true; endTrip(); });
    $('arrive-keep').addEventListener('click', () => { $('arrive-prompt').hidden = true; if (state.trip) { state.trip.arriveDismissed = true; } });
    $('siren-stop').addEventListener('click', stopSiren);
    $('sim-off').addEventListener('click', simulatePhoneOff);
    $('sos-fab').addEventListener('click', () => triggerSOS('manual'));
    $('deviation-sos').addEventListener('click', () => triggerSOS('manual from alert'));
    $('deviation-ok').addEventListener('click', () => hideDeviationAlert(3 * 60 * 1000));
    $('sos-close').addEventListener('click', () => { stopSiren(); $('sos-dialog').close(); });
    $('sos-stop-alarm').addEventListener('click', stopSiren);
    $('sos-copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(lastSosMessage); $('sos-copy').textContent = 'Copied'; } catch (_) {}
      setTimeout(() => ($('sos-copy').textContent = 'Copy message'), 1500);
    });
    $('sos-share').addEventListener('click', () => {
      if (navigator.share) navigator.share({ text: lastSosMessage }).catch(() => {});
      else window.open('https://wa.me/?text=' + encodeURIComponent(lastSosMessage), '_blank', 'noopener');
    });

    SP.bindPhone($('contact-phone'), () => { $('contact-error').hidden = true; });
    $('contact-form').addEventListener('submit', addContact);

    $('cp-search-btn').addEventListener('click', cpSearch);
    $('cp-offer-form').addEventListener('submit', offerRide);

    $('report-btn').addEventListener('click', async () => {
      if (state.reportMode) { setReportMode(false); return; }
      if (await SP.requireLogin('Log in to report a spot. Accounts keep reports trustworthy.')) setReportMode(true);
    });
    $('report-cancel').addEventListener('click', () => setReportMode(false));
    $('report-submit').addEventListener('click', submitReport);

    // people, rides and contacts depend on who is logged in
    SP.onUser((u) => {
      $('cp-women-wrap').hidden = !(u && u.isWoman);
      if (!u) { $('cp-women').checked = false; state.contacts = []; }
      renderContacts();
      loadContacts();
      if (!$('pane-carpool').hidden) loadMine();
    });
    renderContacts();
    renderCpTrip();
    if (location.hash === '#circle') showTab('circle');
    SP.track('app_open');
    ['start', 'destination', 'travel-time'].forEach((id) => $(id).addEventListener('change', saveSession));
    SP.ready.then(() => restoreSession()).catch(() => restoreSession());
  }

  init();
  console.log('SafePath frontend loaded.');
})();
