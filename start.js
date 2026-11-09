'use strict';
// Entry point: connects the hosted database first when SUPABASE_URL / SUPABASE_SERVICE_KEY are set.
(async () => {
  const sb = require('./lib/supabase');
  if (sb.configured() && process.env.DB_ENGINE !== 'memory') {
    try {
      const store = await sb.connect();
      require('./lib/db').setRemote(store);
      console.log(`Supabase connected: ${store.rows.length} records loaded.`);
    } catch (e) {
      console.error('Supabase is configured but unreachable, using the local database instead:', e.message);
    }
  }
  require('./server').start();
})();
