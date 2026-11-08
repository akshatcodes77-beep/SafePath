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
        throw new Error(msg);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }
  const postJson = (url, body, timeoutMs) =>
    fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);

  function setStatus(msg, kind) {
    const el = $('status');
    if (!msg) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  const scoreColor = (s) => (s >= 75 ? '#55bd83' : s >= 55 ? '#e8b84a' : '#ef6b6b');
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
    trip: null, // {id, token, active, watchId, lastPost}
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
    // Standard OpenStreetMap tiles (no API key). CSS makes them dark to match the page.
    const base = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      className: 'osm-dark',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    let tileErrors = 0;
    base.on('tileerror', () => {
      if (++tileErrors === 6) {
        map.removeLayer(base);
        L.tileLayer('https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png', {
          maxZoom: 19,
          subdomains: 'abc',
          className: 'osm-dark',
          attribution: '&copy; OpenStreetMap contributors',
        }).addTo(map);
      }
    });
    reportLayer = L.layerGroup().addTo(map);
    helpLayer = L.layerGroup().addTo(map);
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
          radius: 7, color: '#081511', weight: 2, fillColor: cat.color, fillOpacity: 0.95,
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

  async function getRoutes(a, b, mode) {
    let routes = await osrm(mode, [a, b], true);
    if (routes.length < 2) {
      // Many walking profiles return a single route. Ask for detours via side waypoints.
      const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
      const dLat = b.lat - a.lat;
      const dLng = (b.lng - a.lng) * Math.cos(toRad(mid.lat));
      const len = Math.hypot(dLat, dLng) || 1;
      const off = 0.22;
      const perp = [-dLng / len, dLat / len];
      const vias = [1, -1].map((sgn) => ({
        lat: mid.lat + sgn * perp[0] * len * off,
        lng: mid.lng + (sgn * perp[1] * len * off) / Math.cos(toRad(mid.lat)),
      }));
      const results = await Promise.allSettled(vias.map((v) => osrm(mode, [a, v, b], false)));
      results.forEach((r) => {
        if (r.status !== 'fulfilled') return;
        const cand = r.value[0];
        const tooLong = cand.distance > routes[0].distance * 1.8;
        const novel = routes.every((x) => meanDeviation(cand.coords, x.coords) > 60);
        if (!tooLong && novel) routes.push(cand);
      });
    }
    return routes.sort((a, b) => a.duration - b.duration).slice(0, 3);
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

  async function scoreRoutes() {
    const hour = state.meta.hour;
    const payload = {
      hour,
      routes: state.rawRoutes.map((r, i) => ({
        id: String(i),
        coords: decimate(r.coords, 300),
        distance: r.distance,
        duration: r.duration,
        steps: r.steps,
        helpPoints: r.helpPoints === undefined ? null : r.helpPoints,
      })),
    };
    const { scores } = await postJson('/api/score', payload);
    state.routes = state.rawRoutes.map((r, i) => ({ ...r, ...scores[i], name: routeName(i) }));
  }

  function drawRoutes() {
    state.layers.forEach((l) => l.remove());
    state.markers.forEach((l) => l.remove());
    state.layers = [];
    state.markers = [];
    if (!map) return;
    state.routes.forEach((r, i) => {
      const line = L.polyline(r.coords, { color: scoreColor(r.score), weight: 5, opacity: 0.6 }).addTo(map);
      line.on('click', () => selectRoute(i));
      state.layers.push(line);
    });
    styleLayers();
    const bounds = L.latLngBounds(state.routes.flatMap((r) => r.coords));
    map.fitBounds(bounds, { padding: [40, 40] });
    state.markers.push(
      L.circleMarker(state.routes[0].coords[0], { radius: 8, color: '#081511', weight: 3, fillColor: '#f3f8f4', fillOpacity: 1 })
        .addTo(map).bindTooltip('Start'),
      L.circleMarker(state.routes[0].coords.slice(-1)[0], { radius: 8, color: '#081511', weight: 3, fillColor: '#8ce0ae', fillOpacity: 1 })
        .addTo(map).bindTooltip('Destination')
    );
  }

  function styleLayers() {
    state.layers.forEach((l, i) => {
      const sel = i === state.selected;
      l.setStyle({ weight: sel ? 8 : 4, opacity: sel ? 1 : 0.5, dashArray: sel ? null : '2 8' });
      if (sel) l.bringToFront();
    });
  }

  function renderCards() {
    const fastest = state.routes.reduce((m, r, i, a) => (r.duration < a[m].duration ? i : m), 0);
    const best = state.routes.reduce((m, r, i, a) => (r.score > a[m].score ? i : m), 0);
    $('routes').innerHTML = state.routes
      .map((r, i) => {
        const bar = (label, v) =>
          `<div class="bar"><span>${label}</span><div class="bar-track"><div class="bar-fill" style="width:${v}%"></div></div><span>${v}</span></div>`;
        return `
        <button type="button" class="route-card${i === state.selected ? ' selected' : ''}" data-i="${i}">
          <div class="route-head">
            <span class="route-name">${esc(r.name)}</span>
            ${i === fastest ? '<span class="tag">Fastest</span>' : ''}
            ${i === best ? '<span class="tag best">Highest score</span>' : ''}
          </div>
          <div class="route-meta">${Math.max(1, Math.round(r.duration / 60))} min · ${(r.distance / 1000).toFixed(1)} km</div>
          <div class="score-row">
            <div class="score-ring" style="--c:${scoreColor(r.score)}">${r.score}</div>
            <div class="score-label">${esc(r.label)}<small>Confidence: ${esc(r.confidence)}</small></div>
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
      el.addEventListener('click', () => selectRoute(Number(el.dataset.i)))
    );
  }

  function selectRoute(i) {
    state.selected = i;
    styleLayers();
    $('routes').querySelectorAll('.route-card').forEach((el, k) => el.classList.toggle('selected', k === i));
    if (map) map.fitBounds(L.latLngBounds(state.routes[i].coords), { padding: [40, 40] });
    renderHelp();
    updateGoogleLink();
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
  const HELP_TYPES = {
    police: { icon: '🚓', label: 'Police station', plural: 'police stations' },
    hospital: { icon: '🏥', label: 'Hospital', plural: 'hospitals' },
    clinic: { icon: '🏥', label: 'Clinic', plural: 'clinics' },
    pharmacy: { icon: '💊', label: 'Pharmacy', plural: 'pharmacies' },
    fuel: { icon: '⛽', label: 'Fuel station', plural: 'fuel stations' },
    convenience: { icon: '🏪', label: 'Shop', plural: 'shops' },
  };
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
      `[out:json][timeout:20];(node["amenity"~"^(police|hospital|clinic|pharmacy|fuel)$"](${box});` +
      `node["shop"="convenience"](${box}););out body 500;`;
    for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
      try {
        const data = await fetchJson(
          url,
          { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) },
          20000
        );
        return (data.elements || [])
          .filter((el) => typeof el.lat === 'number' && typeof el.lon === 'number' && el.tags)
          .map((el) => {
            const type = el.tags.amenity || (el.tags.shop === 'convenience' ? 'convenience' : null);
            return HELP_TYPES[type] ? { lat: el.lat, lng: el.lon, type, name: String(el.tags.name || '').slice(0, 80) } : null;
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
    if (!route || route.helpPoints === undefined) { card.hidden = true; return; }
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
      li.textContent = `${HELP_TYPES[p.type].icon} ${p.name || HELP_TYPES[p.type].label}`;
      ul.append(li);
    });
    if (helpLayer && map) {
      near.forEach((p) => {
        const icon = L.divIcon({
          className: '',
          html: `<div class="help-pin">${HELP_TYPES[p.type].icon}</div>`,
          iconSize: [28, 28],
          iconAnchor: [14, 14],
        });
        L.marker([p.lat, p.lng], { icon, keyboard: false })
          .bindTooltip(p.name || HELP_TYPES[p.type].label)
          .addTo(helpLayer);
      });
    }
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
      radius: 8, color: '#081511', weight: 3, fillColor: key === 'start' ? '#f3f8f4' : '#8ce0ae', fillOpacity: 1,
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

  async function findRoutes(ev, opts) {
    if (ev && ev.preventDefault) ev.preventDefault();
    const sample = Boolean(opts && opts.sample);
    cancelPin();
    routeApprox = false;
    const startText = $('start').value.trim();
    const endText = $('destination').value.trim();
    if (!startText || !endText) { setStatus('Please enter both locations.', 'error'); return; }
    if (state.trip && state.trip.active) { setStatus('End your current journey before planning a new one.', 'error'); return; }

    const btn = $('find-btn');
    btn.disabled = true;
    $('routes').innerHTML = '';
    $('insight').hidden = true;
    $('trip-panel').hidden = true;
    $('help-card').hidden = true;
    $('gmaps-link').hidden = true;
    setStatus('Finding locations…');
    const mode = $('mode').value;

    try {
      const a = state.fixed.start || (await geocode(startText));
      const b = state.fixed.end || (await geocode(endText));
      if (haversine([a.lat, a.lng], [b.lat, b.lng]) < 50) throw new Error('Your start and destination are almost the same place. Please choose two different places.');
      if (!state.fixed.start) state.fixed.start = a;
      if (!state.fixed.end) state.fixed.end = b;

      setStatus('Finding routes…');
      let demo = false;
      try {
        state.rawRoutes = await getRoutes(a, b, mode);
      } catch (e) {
        // Made-up routes are only ever shown for the built-in sample journey, never for real places.
        if (!sample) throw e;
        state.rawRoutes = syntheticRoutes(a, b, mode);
        demo = true;
      }
      if (!demo) {
        if (startText !== 'My current location') addRecent({ name: startText, lat: a.lat, lng: a.lng });
        addRecent({ name: endText, lat: b.lat, lng: b.lng });
      }
      state.meta = { from: startText, to: endText, mode, hour: hourFromInput(), demo };
      state.selected = 0;

      state.help = [];
      state.rawRoutes.forEach((r) => { delete r.helpPoints; });
      if (!demo) {
        setStatus('Looking for police, pharmacies and shops near the routes…');
        const help = await fetchHelpPoints(state.rawRoutes);
        if (help) {
          state.help = help;
          state.rawRoutes.forEach((r) => {
            r.helpPoints = help.filter((p) => distanceToRoute([p.lat, p.lng], r.coords) <= HELP_RADIUS_M).length;
          });
        }
      }

      setStatus('Scoring routes…');
      await scoreRoutes();
      const best = state.routes.reduce((m, r, i, arr) => (r.score > arr[m].score ? i : m), 0);
      state.selected = best;
      drawRoutes();
      renderCards();
      renderHelp();
      updateGoogleLink();
      if (!state.trip || !state.trip.active) {
        setTripUi(false, 'Start the journey to share a live link with trusted contacts.', 'Not started');
      }
      $('trip-panel').hidden = false;
      if (demo) setStatus('Live routing is unavailable, so these are sample routes for demonstration only.', 'warn');
      else if (routeApprox) setStatus('Walking routes are approximate right now because the main routing server is busy.', 'warn');
      else setStatus('');
      loadReports();
      loadInsight();
    } catch (e) {
      setStatus(e.message || 'Something went wrong. Please try again.', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // -------------------------------------------------------- trusted contacts
  const CONTACT_KEY = 'safepath.contacts';
  function getContacts() {
    try { return JSON.parse(localStorage.getItem(CONTACT_KEY)) || []; } catch (_) { return []; }
  }
  function saveContacts(list) {
    try { localStorage.setItem(CONTACT_KEY, JSON.stringify(list)); } catch (_) {}
  }
  function renderContacts() {
    const list = getContacts();
    const ul = $('contact-list');
    ul.innerHTML = '';
    if (!list.length) {
      const li = document.createElement('li');
      li.className = 'muted small';
      li.textContent = 'No contacts yet. Add someone who should be alerted.';
      ul.append(li);
    }
    list.forEach((c, i) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `${c.name} · ${c.phone}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'link-button';
      del.textContent = 'Remove';
      del.addEventListener('click', () => {
        const l = getContacts();
        l.splice(i, 1);
        saveContacts(l);
        renderContacts();
      });
      li.append(label, del);
      ul.append(li);
    });
  }

  // ------------------------------------------------------------- live trip
  function trackUrl(id) { return `${location.origin}/track.html?id=${id}`; }

  function setTripUi(active, text, badge) {
    $('trip-start').hidden = active;
    $('trip-active').hidden = !active;
    $('trip-info').textContent = text;
    $('trip-badge').textContent = badge;
  }

  async function startTrip() {
    if (state.trip && state.trip.active) return true;
    const r = state.routes[state.selected];
    if (!r) return false;
    try {
      const out = await postJson('/api/trips', {
        from: state.meta.from, to: state.meta.to, route: decimate(r.coords, 300),
      });
      state.trip = { id: out.id, token: out.token, active: true, watchId: null, lastPost: 0 };
      $('share-link').value = trackUrl(out.id);
      setTripUi(true, 'Your trusted contacts can follow this link. Location is shared only while the journey is active.', 'Live');
      if (navigator.geolocation && !state.sim) {
        state.trip.watchId = navigator.geolocation.watchPosition(
          (p) => onPosition(p.coords.latitude, p.coords.longitude, false),
          () => setStatus('Location is off, so live tracking is paused. Allow location access, or use the demo tools.', 'warn'),
          { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 }
        );
      }
      return true;
    } catch (e) {
      setStatus('Could not start the journey: ' + e.message, 'error');
      return false;
    }
  }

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
    if (!trip || !trip.active) return;
    if (Date.now() - trip.lastPost > 2500) {
      trip.lastPost = Date.now();
      postJson(`/api/trips/${trip.id}/location`, { token: trip.token, lat, lng }).catch(() => {});
    }
    checkDeviation(lat, lng);
  }

  function checkDeviation(lat, lng) {
    const dev = state.deviation;
    const route = state.routes[state.selected];
    if (!route || dev.shown || Date.now() < dev.cooldownUntil) return;
    const d = distanceToRoute([lat, lng], route.coords);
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
    hideDeviationAlert(0);
    try { await postJson(`/api/trips/${trip.id}/end`, { token: trip.token }); } catch (_) {}
    setTripUi(false, "Journey ended. Glad you arrived. Sharing has stopped.", 'Ended');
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
  async function triggerSOS(reason) {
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
    const contacts = getContacts();
    if (!contacts.length) {
      const p = document.createElement('p');
      p.className = 'small muted';
      p.textContent = 'No trusted contacts saved. Use "Share via other apps" or call 112.';
      box.append(p);
    }
    contacts.forEach((c) => {
      let digits = c.phone.replace(/\D/g, '');
      if (digits.length === 10) digits = '91' + digits;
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
      sms.href = `sms:${c.phone.replace(/[^\d+]/g, '')}?body=${encodeURIComponent(lastSosMessage)}`;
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
    const route = state.routes[state.selected];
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
      await postJson('/api/reports', {
        lat: state.reportPos.lat, lng: state.reportPos.lng,
        category: $('report-category').value, note: $('report-note').value,
      });
      setReportMode(false);
      await loadReports();
      if (state.rawRoutes.length) {
        await scoreRoutes();
        drawRoutes();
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

    $('trip-start').addEventListener('click', startTrip);
    $('arrived-btn').addEventListener('click', endTrip);
    $('copy-link').addEventListener('click', async () => {
      const el = $('share-link');
      try { await navigator.clipboard.writeText(el.value); $('copy-link').textContent = 'Copied'; }
      catch (_) { el.select(); document.execCommand('copy'); $('copy-link').textContent = 'Copied'; }
      setTimeout(() => ($('copy-link').textContent = 'Copy'), 1500);
    });
    $('share-btn').addEventListener('click', () => {
      const url = $('share-link').value;
      const text = 'Follow my live journey on SafePath: ' + url;
      if (navigator.share) navigator.share({ title: 'My SafePath journey', text, url }).catch(() => {});
      else window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
    });

    $('sim-walk').addEventListener('click', () => simulate(false));
    $('sim-deviate').addEventListener('click', () => simulate(true));
    $('sim-stop').addEventListener('click', stopSim);

    $('sos-fab').addEventListener('click', () => triggerSOS('manual'));
    $('deviation-sos').addEventListener('click', () => triggerSOS('manual from alert'));
    $('deviation-ok').addEventListener('click', () => hideDeviationAlert(3 * 60 * 1000));
    $('sos-close').addEventListener('click', () => $('sos-dialog').close());
    $('sos-copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(lastSosMessage); $('sos-copy').textContent = 'Copied'; } catch (_) {}
      setTimeout(() => ($('sos-copy').textContent = 'Copy message'), 1500);
    });
    $('sos-share').addEventListener('click', () => {
      if (navigator.share) navigator.share({ text: lastSosMessage }).catch(() => {});
      else window.open('https://wa.me/?text=' + encodeURIComponent(lastSosMessage), '_blank', 'noopener');
    });

    $('contact-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = $('contact-name').value.trim();
      const phone = $('contact-phone').value.trim();
      if (!name || !phone) return;
      const list = getContacts();
      if (list.length >= 5) { setStatus('You can save up to 5 trusted contacts.', 'warn'); return; }
      list.push({ name, phone });
      saveContacts(list);
      $('contact-form').reset();
      renderContacts();
    });

    $('report-btn').addEventListener('click', () => setReportMode(!state.reportMode));
    $('report-cancel').addEventListener('click', () => setReportMode(false));
    $('report-submit').addEventListener('click', submitReport);

    renderContacts();
  }

  // Navigate to journey planner (used by the "Get Started" button)
  window.showDemo = function () {
    $('journey').scrollIntoView({ behavior: 'smooth' });
  };

  init();
  console.log('SafePath frontend loaded.');
})();
