'use strict';
/**
 * Optional hosted database: Supabase (Postgres) through its REST API, no npm package needed.
 *
 * Set SUPABASE_URL (https://xxxx.supabase.co) and SUPABASE_SERVICE_KEY (the "service_role" key,
 * kept secret in Replit Secrets, never in the browser). Create the table once with the SQL in
 * README.md. On start-up every row is loaded into memory (fast reads); every change is written
 * to Supabase in small batches, with retries if the network blips.
 */
const configured = () => Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY);

async function connect({ url, key, fetchImpl = fetch, flushMs = 400 } = {}) {
  url = String(url || process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  key = key || process.env.SUPABASE_SERVICE_KEY;
  // legacy service_role keys are JWTs (sent as Bearer too); new sb_secret_ keys go in the apikey header only
  const headers = key.startsWith('eyJ') ? { apikey: key, Authorization: 'Bearer ' + key } : { apikey: key };
  const call = async (path, opts = {}) => {
    const res = await fetchImpl(url + '/rest/v1/' + path, { ...opts, headers: { ...headers, ...(opts.headers || {}) }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res;
  };

  // ---- load everything once
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const res = await call(`docs?select=coll,id,data&order=coll.asc,id.asc&limit=1000&offset=${offset}`);
    const page = await res.json();
    for (const r of page) rows.push([r.coll, r.id, typeof r.data === 'string' ? JSON.parse(r.data) : r.data]);
    if (page.length < 1000) break;
  }

  // ---- write-behind queue: latest change per document wins
  const pending = new Map(); // "coll\u0000id" -> doc | null (null = delete)
  let timer = null;
  let running = null;
  let failures = 0;
  const keyOf = (c, id) => c + '\u0000' + id;

  async function drain() {
    if (!pending.size) return;
    const batch = [...pending.entries()];
    for (const [k, v] of batch) if (pending.get(k) === v) pending.delete(k);
    const ups = [];
    const dels = new Map(); // coll -> [ids]
    for (const [k, doc] of batch) {
      const [c, id] = k.split('\u0000');
      if (doc) ups.push({ coll: c, id, data: doc, updated_at: Date.now() });
      else { if (!dels.has(c)) dels.set(c, []); dels.get(c).push(id); }
    }
    try {
      for (let i = 0; i < ups.length; i += 400) {
        await call('docs?on_conflict=coll,id', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(ups.slice(i, i + 400)),
        });
      }
      for (const [c, ids] of dels) {
        for (let i = 0; i < ids.length; i += 100) {
          const list = ids.slice(i, i + 100).map((x) => `"${x}"`).join(',');
          await call(`docs?coll=eq.${encodeURIComponent(c)}&id=in.(${encodeURIComponent(list)})`, { method: 'DELETE' });
        }
      }
      failures = 0;
    } catch (e) {
      // put back anything that has not been replaced meanwhile, then retry later
      for (const [k, v] of batch) if (!pending.has(k)) pending.set(k, v);
      if (failures++ === 0) console.error('[supabase] write failed, will retry:', e.message);
      throw e;
    }
  }
  function schedule(ms) {
    if (timer) return;
    timer = setTimeout(async () => {
      timer = null;
      running = drain().catch(() => {});
      await running;
      if (pending.size) schedule(Math.min(30000, flushMs * 2 ** Math.min(failures, 6)));
    }, ms === undefined ? flushMs : ms);
    timer.unref && timer.unref();
  }

  return {
    name: 'supabase',
    rows,
    put(c, id, doc) { pending.set(keyOf(c, id), doc); schedule(); },
    del(c, id) { pending.set(keyOf(c, id), null); schedule(); },
    async flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (running) await running;
      try { await drain(); } catch (_) { /* reported above */ }
    },
    close() {},
  };
}

module.exports = { configured, connect };
