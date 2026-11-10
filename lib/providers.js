'use strict';
/**
 * Server-side access to free OpenStreetMap-based services.
 * Doing this on the server (instead of in the browser) avoids CORS / ad-blocker /
 * missing User-Agent problems and lets us fall back between providers.
 *
 *   geocode   Photon (type-ahead, location-biased)  ->  Nominatim
 *   reverse   Photon                                 ->  Nominatim
 *   route     OSRM (routing.openstreetmap.de)        ->  OSRM demo server
 *   help      Overpass (police, hospitals, pharmacies, shops)
 *
 * Every function takes an optional fetchImpl so it can be unit-tested offline.
 */

const UA = 'SafePath/0.2 (CoNSTruct hackathon prototype)';
const INDIA_BBOX = [68.0, 6.0, 97.5, 37.5]; // minLon, minLat, maxLon, maxLat

async function getJson(url, opts = {}, timeoutMs = 9000, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    ...opts,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('upstream ' + res.status);
  return res.json();
}

// ---------------------------------------------------------------- cache
const cache = new Map();
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.exp) { cache.delete(key); return undefined; }
  return hit.val;
}
function cacheSet(key, val, ttlMs) {
  if (cache.size > 800) cache.delete(cache.keys().next().value);
  cache.set(key, { val, exp: Date.now() + ttlMs });
}

// ---------------------------------------------------------------- helpers
const inIndia = (lat, lng) =>
  lng >= INDIA_BBOX[0] && lng <= INDIA_BBOX[2] && lat >= INDIA_BBOX[1] && lat <= INDIA_BBOX[3];

const TYPE_LABEL = {
  station: 'Station', bus_station: 'Bus station', bus_stop: 'Bus stop', halt: 'Railway halt', aerodrome: 'Airport',
  university: 'University', college: 'College', school: 'School', hospital: 'Hospital', clinic: 'Clinic',
  pharmacy: 'Pharmacy', police: 'Police station', restaurant: 'Restaurant', cafe: 'Cafe', mall: 'Mall',
  supermarket: 'Supermarket', hotel: 'Hotel', hostel: 'Hostel', park: 'Park', place_of_worship: 'Place of worship',
  bank: 'Bank', atm: 'ATM', fuel: 'Fuel station', city: 'City', town: 'Town', village: 'Village',
  suburb: 'Area', neighbourhood: 'Neighbourhood', quarter: 'Area', locality: 'Locality',
  residential: 'Street', primary: 'Road', secondary: 'Road', tertiary: 'Road', road: 'Road',
  state: 'State', district: 'District', county: 'District', house: 'Address',
};
const typeLabel = (v) => (v && TYPE_LABEL[v]) || '';

const uniq = (arr) => {
  const seen = new Set();
  return arr.filter((x) => {
    const k = String(x).toLowerCase();
    if (!x || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

function fromPhoton(f) {
  const p = (f && f.properties) || {};
  const c = f && f.geometry && f.geometry.coordinates;
  if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return null;
  const lng = c[0];
  const lat = c[1];
  if (p.countrycode ? p.countrycode !== 'IN' : !inIndia(lat, lng)) return null;
  const street = [p.housenumber, p.street].filter(Boolean).join(' ');
  const name = p.name || street || p.district || p.city || p.state || '';
  if (!name) return null;
  const detail = uniq([
    p.name && street ? street : '',
    p.locality || p.suburb || p.district,
    p.city || p.county,
    p.state,
  ])
    .filter((x) => x.toLowerCase() !== name.toLowerCase())
    .join(', ');
  return { name, detail, type: typeLabel(p.osm_value) || typeLabel(p.type), lat, lng };
}

function fromNominatim(r) {
  const lat = Number(r.lat);
  const lng = Number(r.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const parts = String(r.display_name || '').split(',').map((x) => x.trim()).filter(Boolean);
  const name = r.name || parts[0] || '';
  if (!name) return null;
  const rest = parts.filter((x) => x.toLowerCase() !== name.toLowerCase() && x !== 'India' && !/^\d{6}$/.test(x));
  return { name, detail: rest.slice(0, 3).join(', '), type: typeLabel(r.type), lat, lng };
}

// ---------------------------------------------------------------- geocode
async function geocode({ q, lat, lng }, fetchImpl = fetch) {
  const query = String(q || '').trim().slice(0, 120);
  if (query.length < 2) return { source: 'none', results: [] };
  const biasOk = Number.isFinite(lat) && Number.isFinite(lng) && inIndia(lat, lng);
  const key = `g|${query.toLowerCase()}|${biasOk ? lat.toFixed(1) + ',' + lng.toFixed(1) : '-'}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  let out = null;
  try {
    let url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=12&lang=en&bbox=${INDIA_BBOX.join(',')}`;
    if (biasOk) url += `&lat=${lat.toFixed(4)}&lon=${lng.toFixed(4)}&location_bias_scale=0.4`;
    const data = await getJson(url, {}, 8000, fetchImpl);
    const results = uniq2((data.features || []).map(fromPhoton).filter(Boolean)).slice(0, 7);
    if (results.length) out = { source: 'photon', results };
  } catch (_) { /* fall through */ }

  if (!out) {
    try {
      let url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=0&limit=7&countrycodes=in&q=${encodeURIComponent(query)}`;
      if (biasOk) url += `&viewbox=${(lng - 1.5).toFixed(3)},${(lat + 1.5).toFixed(3)},${(lng + 1.5).toFixed(3)},${(lat - 1.5).toFixed(3)}`;
      const data = await getJson(url, {}, 8000, fetchImpl);
      const results = uniq2((Array.isArray(data) ? data : []).map(fromNominatim).filter(Boolean));
      out = { source: 'nominatim', results };
    } catch (_) {
      out = { source: 'error', results: [] };
    }
  }
  if (out.source !== 'error') cacheSet(key, out, 10 * 60e3);
  return out;
}

function uniq2(list) {
  const seen = new Set();
  return list.filter((r) => {
    const k = `${r.name.toLowerCase()}|${r.lat.toFixed(3)}|${r.lng.toFixed(3)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------------------------------------------------------------- reverse
async function reverse({ lat, lng }, fetchImpl = fetch) {
  const key = `r|${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  let out = null;
  try {
    const data = await getJson(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lng}&lang=en&limit=1`, {}, 7000, fetchImpl);
    const r = (data.features || []).map(fromPhoton).filter(Boolean)[0];
    if (r) out = { name: r.name, detail: r.detail };
  } catch (_) { /* fall through */ }
  if (!out) {
    try {
      const data = await getJson(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&lat=${lat}&lon=${lng}`, {}, 7000, fetchImpl);
      const r = fromNominatim({ ...data, name: data.name || (data.address && (data.address.road || data.address.suburb)) });
      if (r) out = { name: r.name, detail: r.detail };
    } catch (_) { /* give up */ }
  }
  out = out || { name: '', detail: '' };
  if (out.name) cacheSet(key, out, 60 * 60e3);
  return out;
}

// ---------------------------------------------------------------- routing
const ROUTERS = {
  walk: [
    { url: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot', approx: false },
    // Bike profile is a reasonable stand-in for walking if the foot server is down.
    { url: 'https://routing.openstreetmap.de/routed-bike/route/v1/bike', approx: true },
  ],
  drive: [
    { url: 'https://routing.openstreetmap.de/routed-car/route/v1/driving', approx: false },
    { url: 'https://router.project-osrm.org/route/v1/driving', approx: false },
  ],
};

async function route({ mode, points, alternatives }, fetchImpl = fetch) {
  const list = ROUTERS[mode];
  if (!list) throw Object.assign(new Error('Invalid mode'), { status: 400 });
  const path = points.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
  const qs = `overview=full&geometries=geojson&steps=true&alternatives=${alternatives ? 'true' : 'false'}`;
  const key = `rt|${mode}|${path}|${alternatives ? 1 : 0}`;
  const hit = cacheGet(key);
  if (hit) return hit; // same trip asked again (rescoring, retries, demo): answer instantly
  let lastErr = null;
  for (const r of list) {
    try {
      const data = await getJson(`${r.url}/${path}?${qs}`, {}, 14000, fetchImpl);
      if (data.code === 'Ok' && Array.isArray(data.routes) && data.routes.length) {
        const out = { provider: new URL(r.url).host, approx: r.approx, routes: data.routes };
        cacheSet(key, out, 10 * 60e3);
        return out;
      }
      lastErr = new Error(data.message || data.code || 'No route found');
      if (data.code === 'NoRoute') break; // other servers will say the same
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Routing failed');
}

// ---------------------------------------------------------------- help points
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const HELP_TYPES = new Set(['police', 'hospital', 'clinic', 'pharmacy', 'fuel']);

async function helpPoints({ s, w, n, e }, fetchImpl = fetch) {
  const box = `${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}`;
  const key = `h|${box}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const query =
    `[out:json][timeout:20];(` +
    `nwr["amenity"~"^(police|hospital|clinic|pharmacy|fuel)$"](${box});` +
    `nwr["shop"="convenience"](${box});` +
    `);out center tags 600;`;
  for (const url of OVERPASS) {
    try {
      const data = await getJson(
        url,
        { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query) },
        18000,
        fetchImpl
      );
      const points = (data.elements || [])
        .map((el) => ({ el, lat: Number.isFinite(el.lat) ? el.lat : el.center && el.center.lat, lon: Number.isFinite(el.lon) ? el.lon : el.center && el.center.lon }))
        .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon) && x.el.tags)
        .map(({ el, lat, lon }) => {
          const type = HELP_TYPES.has(el.tags.amenity) ? el.tags.amenity : el.tags.shop === 'convenience' ? 'convenience' : null;
          return type ? { lat, lng: lon, type, name: String(el.tags.name || '').slice(0, 80) } : null;
        })
        .filter(Boolean);
      const out = { points };
      cacheSet(key, out, 30 * 60e3);
      return out;
    } catch (_) { /* try next server */ }
  }
  return { points: null };
}

// ---------------------------------------------------------------- diagnostics
async function diagnose(fetchImpl = fetch) {
  const checks = {
    photon_search: 'https://photon.komoot.io/api/?q=pune&limit=1',
    nominatim_search: 'https://nominatim.openstreetmap.org/search?format=json&q=pune&limit=1',
    routing_walk: 'https://routing.openstreetmap.de/routed-foot/route/v1/foot/73.8743,18.5286;73.9197,18.5821?overview=false',
    routing_car: 'https://routing.openstreetmap.de/routed-car/route/v1/driving/73.8743,18.5286;73.9197,18.5821?overview=false',
    overpass: 'https://overpass-api.de/api/status',
    map_tiles: 'https://tile.openstreetmap.org/0/0/0.png',
  };
  const out = {};
  await Promise.all(
    Object.entries(checks).map(async ([name, url]) => {
      const t0 = Date.now();
      try {
        const res = await fetchImpl(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
        out[name] = { ok: res.ok, status: res.status, ms: Date.now() - t0 };
      } catch (e) {
        out[name] = { ok: false, error: String((e && e.message) || e).slice(0, 80), ms: Date.now() - t0 };
      }
    })
  );
  return out;
}

module.exports = {
  diagnose, geocode, reverse, route, helpPoints, fromPhoton, fromNominatim, inIndia, INDIA_BBOX };
