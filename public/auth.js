// SafePath - accounts: log in / sign up with a phone number + one-time code.
// Bot checks: hidden honeypot field, a small proof-of-work puzzle solved in the background,
// and (when configured on the server) a Cloudflare Turnstile captcha. All are verified on the server.
// Exposes window.SP for the rest of the app.

(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------ helpers
  async function api(method, url, body, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
    try {
      const res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
        signal: ctrl.signal,
      });
      let data = {};
      try { data = await res.json(); } catch (_) { /* empty body */ }
      if (!res.ok) {
        const err = new Error(data.error || 'Request failed (' + res.status + ')');
        err.status = res.status;
        throw err;
      }
      return data;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('The request took too long. Please try again.');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // Indian mobile numbers: exactly 10 digits, starting with 6-9.
  const validPhone = (d) => /^[6-9]\d{9}$/.test(d);
  function normalizePhone(raw) {
    let d = String(raw == null ? '' : raw).replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2); // +91 98765 43210
    else if (d.length === 11 && d.startsWith('0')) d = d.slice(1); // 098765 43210
    else if (d.length === 13 && d.startsWith('091')) d = d.slice(3);
    return d.slice(0, 10);
  }
  function phoneProblem(d) {
    if (!d) return 'Enter your 10-digit mobile number.';
    if (!/^[6-9]/.test(d)) return 'Indian mobile numbers start with 6, 7, 8 or 9.';
    if (d.length < 10) return `Enter all 10 digits (${d.length}/10).`;
    return '';
  }
  /** Make an <input> accept only a 10-digit number (handles typing, pasting and +91 prefixes). */
  function bindPhone(input, onChange) {
    input.setAttribute('inputmode', 'numeric');
    input.removeAttribute('maxlength'); // the script below keeps it to 10 digits, so pasted "+91 98765 43210" still works
    const apply = (raw) => {
      const d = normalizePhone(raw);
      if (input.value !== d) input.value = d;
      if (onChange) onChange(d);
    };
    input.addEventListener('beforeinput', (e) => {
      // block letters and symbols as they are typed
      if (e.data && e.inputType === 'insertText' && /\D/.test(e.data)) {
        e.preventDefault();
        if (e.data.length > 1) apply(e.data); // autofill / long text with spaces or +91
      }
    });
    input.addEventListener('input', () => apply(input.value));
    input.addEventListener('paste', (e) => {
      const text = (e.clipboardData || window.clipboardData || {}).getData
        ? (e.clipboardData || window.clipboardData).getData('text')
        : '';
      if (!text) return;
      e.preventDefault();
      apply(text);
    });
  }

  // Small synchronous SHA-256 (the proof-of-work needs tens of thousands of hashes and must also
  // work on plain http:// pages where crypto.subtle is unavailable). Input must be ASCII.
  const sha = (() => {
    const K = new Uint32Array(64);
    const H0 = new Uint32Array(8);
    const primes = [];
    for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
    const frac = (x) => Math.floor((x - Math.floor(x)) * 4294967296) >>> 0;
    primes.forEach((p, i) => { K[i] = frac(Math.cbrt(p)); if (i < 8) H0[i] = frac(Math.sqrt(p)); });
    const w = new Int32Array(64);
    return function sha256hex(str) {
      const len = str.length;
      const blocks = ((len + 9 + 63) >> 6);
      const words = new Int32Array(blocks * 16);
      for (let i = 0; i < len; i++) words[i >> 2] |= (str.charCodeAt(i) & 255) << (24 - (i & 3) * 8);
      words[len >> 2] |= 0x80 << (24 - (len & 3) * 8);
      words[blocks * 16 - 1] = len * 8;
      let h0 = H0[0], h1 = H0[1], h2 = H0[2], h3 = H0[3], h4 = H0[4], h5 = H0[5], h6 = H0[6], h7 = H0[7];
      for (let b = 0; b < blocks; b++) {
        for (let i = 0; i < 16; i++) w[i] = words[b * 16 + i];
        for (let i = 16; i < 64; i++) {
          const a = w[i - 15], c = w[i - 2];
          const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
          const s1 = ((c >>> 17) | (c << 15)) ^ ((c >>> 19) | (c << 13)) ^ (c >>> 10);
          w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
        }
        let a = h0, bb = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
          const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
          const ch = (e & f) ^ (~e & g);
          const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
          const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
          const mj = (a & bb) ^ (a & c) ^ (bb & c);
          const t2 = (S0 + mj) | 0;
          h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
        }
        h0 = (h0 + a) | 0; h1 = (h1 + bb) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
        h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
      }
      return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
    };
  })();

  function leadingZeroBits(hex) {
    let bits = 0;
    for (const ch of hex) {
      const v = parseInt(ch, 16);
      if (v === 0) { bits += 4; continue; }
      bits += Math.clz32(v) - 28;
      break;
    }
    return bits;
  }
  async function solvePow(salt, bits) {
    for (let n = 0; ; n++) {
      const nonce = n.toString(36);
      if (leadingZeroBits(sha(salt + ':' + nonce)) >= bits) return nonce;
      if (n % 2000 === 1999) await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
    }
  }
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // ------------------------------------------------------------------- state
  const SP = {
    user: null,
    config: { otpMode: 'demo', turnstileSiteKey: '' },
    api,
    validPhone,
    normalizePhone,
    phoneProblem,
    bindPhone,
    sha256hex: sha,
    _listeners: [],
    onUser(fn) { SP._listeners.push(fn); },
  };
  function setUser(u) {
    SP.user = u;
    renderAccount();
    SP._listeners.forEach((fn) => { try { fn(u); } catch (e) { console.error(e); } });
  }

  // Anonymous usage counts (no personal data): helps the team see what is used.
  let anon = '';
  try {
    anon = localStorage.getItem('safepath.anon') || '';
    if (!anon) { anon = Math.random().toString(36).slice(2, 12); localStorage.setItem('safepath.anon', anon); }
  } catch (_) { anon = 'x' + Math.random().toString(36).slice(2, 10); }
  SP.track = (type, props) => { api('POST', '/api/events', { type, anon, props: props || {} }, 5000).catch(() => {}); };

  SP.toast = (msg) => {
    let t = document.getElementById('toast');
    if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
    t.innerHTML = '<span class="tick">\u2713</span><span></span>';
    t.lastChild.textContent = msg;
    t.hidden = false;
    t.classList.remove('show');
    void t.offsetWidth;
    t.classList.add('show');
    clearTimeout(SP._toastT);
    SP._toastT = setTimeout(() => { t.classList.remove('show'); t.hidden = true; }, 2600);
  };

  // ------------------------------------------------------------ account menu
  function renderAccount() {
    const u = SP.user;
    if ($('auth-btn')) $('auth-btn').hidden = Boolean(u);
    if (!$('account')) return;
    $('account').hidden = !u;
    if (u) {
      $('account-btn').textContent = (u.name || '?').trim().charAt(0).toUpperCase() || '?';
      $('account-name').textContent = u.name;
      $('account-sub').textContent = '+91 ******' + u.phoneLast4;
    } else closeMenu();
  }
  function closeMenu() {
    if (!$('account-menu')) return;
    $('account-menu').hidden = true;
    $('account-btn').setAttribute('aria-expanded', 'false');
  }

  // -------------------------------------------------------------- login dialog
  const dlg = $('auth-dialog');
  let usePw = false; // log in with a password instead of a code
  let pendingResolvers = [];
  let phone = '';
  let ticket = '';
  let shownAt = 0;
  let turnstileToken = '';
  let turnstileWidget = null;
  let resendTimer = null;
  let mode = 'any'; // 'login' | 'signup' | 'any' (which button opened the dialog)
  const PAGE = document.body.dataset.page || '';

  const show = (el, on) => { el.hidden = !on; };
  function err(id, msg) { const el = $(id); el.textContent = msg || ''; el.hidden = !msg; }
  function step(name) {
    show($('auth-phone-form'), name === 'phone');
    show($('auth-otp-form'), name === 'otp');
    show($('auth-name-form'), name === 'name');
    if (name === 'phone') applyMode();
    else $('auth-title').textContent = name === 'name' ? 'Create your account' : 'Verify your number';
    if (name === 'phone') shownAt = Date.now();
    const focus = { phone: 'auth-phone', otp: 'auth-otp', name: 'auth-name' }[name];
    setTimeout(() => $(focus).focus(), 50);
  }
  function resolveAll(ok) {
    const list = pendingResolvers;
    pendingResolvers = [];
    list.forEach((r) => r(ok));
  }
  function applyMode() {
    $('auth-title').textContent = mode === 'login' ? 'Welcome back' : mode === 'signup' ? 'Create your account' : 'Log in or sign up';
    const sw = $('auth-switch');
    sw.hidden = mode === 'any';
    sw.textContent = mode === 'login' ? 'New to SafePath? Sign up' : 'Already have an account? Log in';
    setPwMode(false);
  }
  function setPwMode(on) {
    usePw = on;
    $('auth-pass-wrap').hidden = !on;
    $('auth-usepw').textContent = on ? 'Use a code instead' : 'Use my password instead';
    $('auth-phone-btn').textContent = on ? 'Log in' : 'Send code';
    if (on) setTimeout(() => $('auth-pass').focus(), 30);
  }
  function openDialog(reason, m) {
    mode = m || 'any';
    applyMode();
    $('auth-reason').textContent = reason || '';
    $('auth-reason').hidden = !reason;
    ['auth-phone-err', 'auth-otp-err', 'auth-name-err'].forEach((id) => err(id, ''));
    $('auth-otp').value = '';
    ticket = '';
    step('phone');
    if (!dlg.open) { if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); }
    loadTurnstile();
  }
  function closeDialog() {
    clearInterval(resendTimer);
    if (dlg.open) dlg.close();
    resolveAll(Boolean(SP.user));
  }
  /** Resolves true once the person is logged in, false if they close the dialog. */
  SP.requireLogin = (reason) => {
    if (SP.user) return Promise.resolve(true);
    return new Promise((resolve) => { pendingResolvers.push(resolve); openDialog(reason); });
  };

  function loadTurnstile() {
    const key = SP.config.turnstileSiteKey;
    if (!key) return;
    const render = () => {
      if (!window.turnstile) return;
      if (turnstileWidget !== null) { try { window.turnstile.reset(turnstileWidget); } catch (_) {} turnstileToken = ''; return; }
      turnstileWidget = window.turnstile.render('#turnstile-box', {
        sitekey: key,
        callback: (t) => { turnstileToken = t; },
        'expired-callback': () => { turnstileToken = ''; },
        'error-callback': () => { turnstileToken = ''; },
      });
    };
    if (window.turnstile) { render(); return; }
    if (document.getElementById('turnstile-script')) return;
    const s = document.createElement('script');
    s.id = 'turnstile-script';
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = render;
    document.head.append(s);
  }

  function startResendCountdown(seconds) {
    const btn = $('auth-resend');
    let left = seconds;
    clearInterval(resendTimer);
    btn.disabled = true;
    btn.textContent = `Resend code in ${left}s`;
    resendTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearInterval(resendTimer); btn.disabled = false; btn.textContent = 'Resend code'; }
      else btn.textContent = `Resend code in ${left}s`;
    }, 1000);
  }

  async function sendCode() {
    err('auth-phone-err', '');
    const d = normalizePhone($('auth-phone').value);
    const problem = phoneProblem(d);
    if (problem || !validPhone(d)) { err('auth-phone-err', problem || 'Enter a valid 10-digit number.'); return false; }
    if (SP.config.turnstileSiteKey && !turnstileToken) { err('auth-phone-err', 'Please complete the check above.'); return false; }
    if (usePw && !$('auth-pass').value) { err('auth-phone-err', 'Enter your password, or use a code instead.'); return false; }
    const btn = $('auth-phone-btn');
    const idle = usePw ? 'Log in' : 'Send code';
    btn.disabled = true;
    btn.textContent = 'Checking…';
    try {
      const ch = await api('GET', '/api/auth/challenge');
      const nonce = await solvePow(ch.salt, ch.bits);
      const elapsed = Date.now() - shownAt;
      if (elapsed < 1500) await wait(1500 - elapsed); // a human needs a moment to type a number
      if (usePw) {
        const pr = await api('POST', '/api/auth/password/login', {
          phone: d, password: $('auth-pass').value,
          human: { challengeId: ch.id, nonce, elapsed: Date.now() - shownAt, website: $('auth-website').value, turnstile: turnstileToken },
        });
        $('auth-pass').value = '';
        finishLogin(pr.user, false);
        return true;
      }
      btn.textContent = 'Sending code…';
      const r = await api('POST', '/api/auth/otp/request', {
        phone: d,
        human: {
          challengeId: ch.id, nonce, elapsed: Date.now() - shownAt,
          website: $('auth-website').value, turnstile: turnstileToken,
        },
      });
      phone = d;
      $('auth-otp-to').textContent = '+91 ' + d.slice(0, 5) + ' ' + d.slice(5);
      const demo = Boolean(r.demoCode);
      show($('auth-demo'), demo);
      if (demo) $('auth-demo-code').textContent = r.demoCode;
      startResendCountdown(30);
      step('otp');
      return true;
    } catch (e) {
      err('auth-phone-err', e.message);
      if (window.turnstile && turnstileWidget !== null) { try { window.turnstile.reset(turnstileWidget); } catch (_) {} turnstileToken = ''; }
      return false;
    } finally {
      btn.disabled = false;
      btn.textContent = idle;
    }
  }

  async function verifyCode() {
    err('auth-otp-err', '');
    const code = $('auth-otp').value.replace(/\D/g, '');
    if (code.length !== 6) { err('auth-otp-err', 'Enter the 6-digit code.'); return; }
    const btn = $('auth-otp-btn');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/auth/otp/verify', { phone, code });
      if (r.needsSignup) {
        ticket = r.ticket;
        $('auth-new-note').textContent = mode === 'login' ? 'We did not find an account for this number, so let us create one.' : 'Create your account.';
        step('name');
        return;
      }
      finishLogin(r.user, false);
    } catch (e) {
      err('auth-otp-err', e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function createAccount() {
    err('auth-name-err', '');
    const name = $('auth-name').value.trim();
    if (name.length < 2) { err('auth-name-err', 'Please enter your name.'); return; }
    const newpw = $('auth-newpass') ? $('auth-newpass').value : '';
    if (newpw && newpw.length < 8) { err('auth-name-err', 'Use at least 8 characters for your password, or leave it empty.'); return; }
    const btn = $('auth-name-btn');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/auth/signup', { ticket, name, isWoman: $('auth-woman').checked, password: newpw || undefined });
      finishLogin(r.user, true);
    } catch (e) {
      err('auth-name-err', e.message);
    } finally {
      btn.disabled = false;
    }
  }

  function finishLogin(user, isNew) {
    clearInterval(resendTimer);
    setUser(user);
    if (dlg.open) dlg.close();
    resolveAll(true);
    SP.track(isNew ? 'signup_done' : 'login_done');
    SP.toast((isNew ? 'Welcome, ' : 'Welcome back, ') + String(user.name).split(' ')[0]);
    if (PAGE === 'landing') setTimeout(() => { location.href = '/app.html'; }, 900);
  }

  async function logout() {
    closeMenu();
    try { await api('POST', '/api/auth/logout', {}); } catch (_) { /* cookie may already be gone */ }
    setUser(null);
    if (PAGE === 'app') location.href = '/';
  }

  // -------------------------------------------------------------------- init
  function init() {
    if ($('auth-phone-form')) {
      bindPhone($('auth-phone'), () => err('auth-phone-err', ''));
      $('auth-phone-form').addEventListener('submit', (e) => { e.preventDefault(); sendCode(); });
      $('auth-otp-form').addEventListener('submit', (e) => { e.preventDefault(); verifyCode(); });
      $('auth-name-form').addEventListener('submit', (e) => { e.preventDefault(); createAccount(); });
      $('auth-otp').addEventListener('input', () => {
        const el = $('auth-otp');
        el.value = el.value.replace(/\D/g, '').slice(0, 6);
        if (el.value.length === 6) verifyCode();
      });
      $('auth-demo-code').addEventListener('click', () => { $('auth-otp').value = $('auth-demo-code').textContent; verifyCode(); });
      $('auth-resend').addEventListener('click', () => { $('auth-phone').value = phone; step('phone'); sendCode(); });
      $('auth-change').addEventListener('click', () => { clearInterval(resendTimer); step('phone'); });
      $('auth-x').addEventListener('click', closeDialog);
      dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(); });
      if ($('auth-btn')) $('auth-btn').addEventListener('click', () => openDialog(''));
      document.querySelectorAll('[data-auth]').forEach((b) => b.addEventListener('click', () => openDialog('', b.dataset.auth)));
      $('auth-usepw').addEventListener('click', () => { err('auth-phone-err', ''); setPwMode(!usePw); });
      $('auth-switch').addEventListener('click', () => { mode = mode === 'login' ? 'signup' : 'login'; applyMode(); });
    }
    if ($('logout-btn')) $('logout-btn').addEventListener('click', logout);
    if ($('account-btn')) {
      $('account-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        const open = $('account-menu').hidden;
        $('account-menu').hidden = !open;
        $('account-btn').setAttribute('aria-expanded', String(open));
      });
      document.addEventListener('click', (e) => { if (!$('account').contains(e.target)) closeMenu(); });
    }

    SP.ready = api('GET', '/api/me')
      .then((r) => {
        SP.config = r.config || SP.config;
        if ($('demo-pill')) $('demo-pill').hidden = SP.config.otpMode !== 'demo';
        setUser(r.user || null);
        // landing page is for visitors; the app is for people who are logged in
        if (PAGE === 'landing' && r.user && !/[?&]stay/.test(location.search)) location.replace('/app.html');
        if (PAGE === 'app' && !r.user) location.replace('/');
      })
      .catch(() => { setUser(null); });
  }

  window.SP = SP;
  init();
})();
