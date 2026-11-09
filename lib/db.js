'use strict';
/**
 * SafePath database: a small document store with real persistence.
 *
 *   engine "sqlite"  -> data/safepath.db   (Node 22.13+ built-in SQLite, no install needed)
 *   engine "json"    -> data/safepath.json (automatic fallback on older Node versions)
 *   engine "memory"  -> nothing on disk    (used by tests)
 *
 * Collections: users, otps, sessions, contacts, reports, trips, carpools, events, meta.
 * All documents are kept in memory for fast reads and written through to disk on every
 * change, so data survives restarts. The same small API can later be backed by Postgres.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function openSqlite(file) {
  const { DatabaseSync } = require('node:sqlite'); // throws on Node versions without it
  const sql = new DatabaseSync(file);
  sql.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS docs (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (coll, id));' +
      'CREATE INDEX IF NOT EXISTS docs_coll ON docs (coll);'
  );
  const put = sql.prepare('INSERT OR REPLACE INTO docs (coll, id, data, updated_at) VALUES (?, ?, ?, ?)');
  const del = sql.prepare('DELETE FROM docs WHERE coll = ? AND id = ?');
  const rows = sql.prepare('SELECT coll, id, data FROM docs').all();
  return {
    name: 'sqlite',
    rows: rows.map((r) => [r.coll, r.id, JSON.parse(r.data)]),
    put: (coll, id, doc) => put.run(coll, id, JSON.stringify(doc), Date.now()),
    del: (coll, id) => del.run(coll, id),
    flush() {},
    close() { try { sql.close(); } catch (_) {} },
  };
}

function openJson(file, getAll) {
  let rows = [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [coll, docs] of Object.entries(raw)) for (const [id, doc] of Object.entries(docs)) rows.push([coll, id, doc]);
  } catch (_) { /* first run */ }
  let timer = null;
  const write = () => {
    clearTimeout(timer);
    timer = null;
    const out = {};
    for (const [coll, map] of getAll()) out[coll] = Object.fromEntries(map);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, file);
  };
  const schedule = () => { if (!timer) { timer = setTimeout(() => { try { write(); } catch (_) {} }, 250); timer.unref && timer.unref(); } };
  return { name: 'json', rows, put: schedule, del: schedule, flush: () => { if (timer) write(); }, close() { if (timer) write(); } };
}

let remoteStore = null;
/** Use a hosted store (see lib/supabase.js) instead of local files. Call before createDb(). */
function setRemote(store) { remoteStore = store; }

function createDb({ dir, name = 'safepath', engine = 'auto' } = {}) {
  const data = new Map(); // coll -> Map(id -> doc)
  const coll = (c) => { let m = data.get(c); if (!m) { m = new Map(); data.set(c, m); } return m; };

  let store = { name: 'memory', rows: [], put() {}, del() {}, flush() {}, close() {} };
  if (remoteStore && engine !== 'memory') {
    store = remoteStore;
  } else if (engine !== 'memory') {
    fs.mkdirSync(dir, { recursive: true });
    if (engine === 'auto' || engine === 'sqlite') {
      try { store = openSqlite(path.join(dir, name + '.db')); } catch (e) {
        if (engine === 'sqlite') throw e;
      }
    }
    if (store.name === 'memory') store = openJson(path.join(dir, name + '.json'), () => data);
  }
  for (const [c, id, doc] of store.rows) coll(c).set(id, doc);

  const clone = (d) => (d === undefined ? d : structuredClone(d));
  const newId = () => crypto.randomBytes(6).toString('hex');

  const db = {
    engine: store.name,
    insert(c, doc) {
      const id = doc.id || newId();
      const full = { ...doc, id, createdAt: doc.createdAt || Date.now() };
      coll(c).set(id, full);
      store.put(c, id, full);
      return clone(full);
    },
    get: (c, id) => clone(coll(c).get(id)),
    update(c, id, patch) {
      const cur = coll(c).get(id);
      if (!cur) return null;
      const next = { ...cur, ...patch, id };
      coll(c).set(id, next);
      store.put(c, id, next);
      return clone(next);
    },
    remove(c, id) {
      const had = coll(c).delete(id);
      if (had) store.del(c, id);
      return had;
    },
    find(c, pred) {
      const out = [];
      for (const d of coll(c).values()) if (!pred || pred(d)) out.push(clone(d));
      return out;
    },
    findOne(c, pred) {
      for (const d of coll(c).values()) if (pred(d)) return clone(d);
      return null;
    },
    count(c, pred) {
      if (!pred) return coll(c).size;
      let n = 0;
      for (const d of coll(c).values()) if (pred(d)) n++;
      return n;
    },
    /** Read-only iteration without copying (do not mutate documents). */
    scan(c, fn) { for (const d of coll(c).values()) fn(d); },
    /** Remove every matching document. Returns how many were removed. */
    prune(c, pred) {
      let n = 0;
      for (const [id, d] of [...coll(c).entries()]) if (pred(d)) { coll(c).delete(id); store.del(c, id); n++; }
      return n;
    },
    collections: () => [...data.keys()],
    flush: () => store.flush(),
    close: () => store.close(),
  };
  return db;
}

module.exports = { createDb, setRemote };
