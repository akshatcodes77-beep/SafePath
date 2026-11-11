// SafePath profile page.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const SP = window.SP;

  function countUp(el, to) {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || to === 0) { el.textContent = to; return; }
    const t0 = performance.now();
    const dur = 700;
    (function tick(now) {
      const k = Math.min(1, (now - t0) / dur);
      el.textContent = Math.round(to * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(tick);
    })(t0);
  }
  const toast = (msg) => SP.toast(msg);

  function fill(u) {
    $('p-avatar').textContent = (u.name || '?').trim().charAt(0).toUpperCase();
    $('p-name').textContent = u.name;
    const fmt = u.phone ? '+91 ' + u.phone.slice(0, 5) + ' ' + u.phone.slice(5) : '';
    $('p-phone').textContent = fmt;
    $('p-phone2').textContent = fmt;
    $('p-since').textContent = u.createdAt ? 'Member since ' + new Date(u.createdAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) : '';
    $('p-fname').value = u.name || '';
    $('p-email').value = u.email || '';
    $('p-city').value = u.city || '';
    $('p-woman').checked = Boolean(u.isWoman);
    $('pw-badge').textContent = u.hasPassword ? 'Set' : 'Not set';
    $('pw-badge').classList.toggle('live', u.hasPassword);
    $('pw-current-wrap').hidden = !u.hasPassword;
    $('pw-btn').textContent = u.hasPassword ? 'Change password' : 'Set password';
  }

  const VEH = { bike: '🏍️ Bike', auto: '🛺 Auto', cab_mini: '🚗 Cab Mini', cab_sedan: '🚙 Cab Sedan' };
  function renderTrips(list) {
    const ul = $('p-trips');
    if (!list.length) return;
    ul.textContent = '';
    list.forEach((t, i) => {
      const li = document.createElement('li');
      li.className = 'trip-item';
      li.style.setProperty('--i', i);
      const top = document.createElement('div');
      top.className = 'trip-top';
      const title = document.createElement('strong');
      title.textContent = t.to ? `${t.from || 'Start'} → ${t.to}` : 'Live location share';
      const chip = document.createElement('span');
      const live = t.status === 'active';
      chip.className = 'chip ' + (live ? 'women' : 'you');
      chip.textContent = live ? 'Live' : t.sos ? 'Completed · SOS sent' : 'Completed ✓';
      top.append(title, chip);
      const sub = document.createElement('div');
      sub.className = 'muted small';
      const when = new Date(t.startedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      const mins = t.endedAt ? Math.max(1, Math.round((t.endedAt - t.startedAt) / 60000)) : 0;
      sub.textContent = [when, t.km ? t.km + ' km' : '', mins ? mins + ' min' : '', VEH[t.vehicle] || ''].filter(Boolean).join(' · ');
      li.append(top, sub);
      ul.append(li);
    });
  }

  async function init() {
    await SP.ready;
    if (!SP.user) { location.replace('/'); return; }
    fill(SP.user);
    SP.api('GET', '/api/me/summary').then((s) => {
      countUp($('s-trips'), s.trips); countUp($('s-rides'), s.rides); countUp($('s-contacts'), s.contacts);
      countUp($('s-km'), Math.round(s.km));
      if (s.km && s.km < 10) setTimeout(() => { $('s-km').textContent = s.km.toFixed(1); }, 800);
    }).catch(() => {});
    SP.api('GET', '/api/me/alerts').then((d) => {
      const ul = $('p-alerts');
      if (!d.alerts.length) return;
      ul.textContent = '';
      const NAME = { lost: 'Lost contact (automatic)', sos: 'SOS', arrived: 'Arrived safely' };
      d.alerts.forEach((a) => {
        const li = document.createElement('li');
        li.className = 'trip-item';
        const top = document.createElement('div'); top.className = 'trip-top';
        const t = document.createElement('strong'); t.textContent = NAME[a.reason] || a.reason;
        const c = document.createElement('span'); c.className = 'chip ' + (a.reason === 'arrived' ? 'you' : 'women');
        c.textContent = a.contacts.length ? a.contacts.map((x) => x.name + (x.status === 'sms_sent' ? ' ✓ texted' : x.status === 'sms_failed' ? ' ✗ failed' : ' · logged')).join(', ') : 'No contacts in circle';
        top.append(t, c);
        const sub = document.createElement('div'); sub.className = 'muted small';
        sub.textContent = new Date(a.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' · ' + a.message;
        li.append(top, sub); ul.append(li);
      });
    }).catch(() => {});
    SP.api('GET', '/api/me/trips').then((d) => renderTrips(d.trips)).catch(() => {});

    $('p-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('p-err');
      err.hidden = true;
      try {
        const r = await SP.api('PATCH', '/api/me', {
          name: $('p-fname').value, email: $('p-email').value, city: $('p-city').value, isWoman: $('p-woman').checked,
        });
        SP.user = r.user;
        fill(r.user);
        toast('Profile saved');
        const b = $('p-saved'); b.hidden = false; setTimeout(() => { b.hidden = true; }, 2500);
      } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    });

    $('pw-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msg = $('pw-msg');
      msg.hidden = true;
      try {
        await SP.api('POST', '/api/me/password', { password: $('pw-new').value, current: $('pw-current').value });
        $('pw-new').value = ''; $('pw-current').value = '';
        SP.user = Object.assign({}, SP.user, { hasPassword: true });
        fill(SP.user);
        toast('Password saved');
      } catch (ex) { msg.textContent = ex.message; msg.hidden = false; }
    });

    $('go-circle').addEventListener('click', () => { location.href = '/app.html#circle'; });
    $('p-logout').addEventListener('click', async () => {
      try { await SP.api('POST', '/api/auth/logout', {}); } catch (_) {}
      location.href = '/';
    });
  }
  init();
})();
