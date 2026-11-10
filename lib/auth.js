'use strict';
/**
 * SafePath authentication: phone number + one-time code (OTP), no passwords.
 *
 * Bot protection (layered, works with no outside account):
 *   1. proof-of-work puzzle (the browser must spend ~1 s of CPU per code request)
 *   2. hidden honeypot field + minimum time on the form
 *   3. rate limits per IP, per phone number and per code (max 5 wrong tries)
 *   4. optional Cloudflare Turnstile captcha (set TURNSTILE_SITE_KEY + TURNSTILE_SECRET)
 *
 * SMS delivery:
 *   - Twilio when TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or
 *     TWILIO_MESSAGING_SERVICE_SID) are set.
 *   - Otherwise DEMO mode: the code is returned to the page so the app can be shown without
 *     an SMS provider. Never run demo mode for real users.
 */
const crypto = require('crypto');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const PHONE_RE = /^[6-9]\d{9}$/; // Indian mobile numbers: exactly 10 digits, starting 6-9
const validPhone = (p) => typeof p === 'string' && PHONE_RE.test(p);
const cleanName = (n) =>
  String(n == null ? '' : n)
    .replace(/[\u0000-\u001f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');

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

/** Node-side puzzle solver (used by tests; the browser has its own copy). */
function solvePow(salt, bits) {
  for (let n = 0; ; n++) if (leadingZeroBits(sha256hex(`${salt}:${n.toString(36)}`)) >= bits) return n.toString(36);
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function twilioSend(phone, text) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const body = new URLSearchParams({ To: '+91' + phone, Body: text });
  if (process.env.TWILIO_MESSAGING_SERVICE_SID) body.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);
  else body.set('From', process.env.TWILIO_FROM);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('sms http ' + res.status);
}

function createAuth(db, opts = {}) {
  const powBits = opts.powBits !== undefined ? opts.powBits : Number(process.env.POW_BITS) || 16;
  const otpTtlMs = opts.otpTtlMs || 5 * 60e3;
  const sessionTtlMs = 30 * 24 * 3600e3;
  const limiter = opts.rateLimited || require('./ratelimit').rateLimited;
  const now = opts.now || (() => Date.now());
  const sendSms = opts.sendSms || twilioSend;
  const challenges = new Map();

  let cachedSecret = null;
  function secret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    if (cachedSecret) return cachedSecret;
    let m = db.get('meta', 'secret');
    if (!m) m = db.insert('meta', { id: 'secret', value: crypto.randomBytes(32).toString('hex') });
    cachedSecret = m.value;
    return cachedSecret;
  }
  const hmac = (s) => crypto.createHmac('sha256', secret()).update(s).digest('hex');

  function smsConfigured() {
    return Boolean(
      process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN &&
        (process.env.TWILIO_FROM || process.env.TWILIO_MESSAGING_SERVICE_SID)
    );
  }
  function otpMode() {
    if (opts.otpMode) return opts.otpMode;
    if (process.env.OTP_MODE === 'demo') return 'demo';
    return smsConfigured() ? 'sms' : 'demo';
  }
  const config = () => ({ otpMode: otpMode(), turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || '' });

  const publicUser = (u) => ({
    id: u.id, name: u.name, phoneLast4: u.phone.slice(-4), isWoman: Boolean(u.isWoman),
    email: u.email || '', city: u.city || '', hasPassword: Boolean(u.pw), createdAt: u.createdAt,
  });

  // ------------------------------------------------------------- bot checks
  function newChallenge(ip) {
    if (limiter('chal:' + ip, 60, 3600e3)) throw new HttpError(429, 'Too many requests. Please wait a bit.');
    const t = now();
    for (const [id, c] of challenges) if (c.exp < t) challenges.delete(id);
    if (challenges.size > 5000) challenges.delete(challenges.keys().next().value);
    const id = crypto.randomBytes(8).toString('hex');
    const salt = crypto.randomBytes(16).toString('hex');
    challenges.set(id, { salt, exp: t + 5 * 60e3 });
    return { id, salt, bits: powBits };
  }

  async function checkHuman(h, ip) {
    const fail = (msg) => new HttpError(400, msg || 'We could not verify you are human. Please try again.');
    h = h || {};
    if (h.website) throw fail(); // honeypot: real users never see this field
    if (!(Number(h.elapsed) >= 1200)) throw fail('Please take a moment and try again.');
    const c = challenges.get(h.challengeId);
    challenges.delete(h.challengeId); // each puzzle works once
    if (!c || c.exp < now()) throw fail('Verification expired. Please try again.');
    if (typeof h.nonce !== 'string' || !/^[0-9a-z]{1,16}$/.test(h.nonce)) throw fail();
    if (leadingZeroBits(sha256hex(`${c.salt}:${h.nonce}`)) < powBits) throw fail();
    if (process.env.TURNSTILE_SECRET) {
      let ok = false;
      try {
        const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ secret: process.env.TURNSTILE_SECRET, response: String(h.turnstile || ''), remoteip: ip || '' }),
          signal: AbortSignal.timeout(8000),
        });
        ok = Boolean((await res.json()).success);
      } catch (_) { ok = false; }
      if (!ok) throw fail('Captcha check failed. Please try again.');
    }
  }

  // ------------------------------------------------------------------- OTP
  async function requestOtp({ phone, human }, ip) {
    if (!validPhone(phone)) throw new HttpError(400, 'Enter a valid 10-digit mobile number.');
    if (limiter('otpip:' + ip, 12, 3600e3)) throw new HttpError(429, 'Too many attempts from this device. Try again later.');
    await checkHuman(human, ip);
    const t = now();
    const cur = db.get('otps', phone);
    if (cur && t - cur.sentAt < 30000) {
      throw new HttpError(429, `Please wait ${Math.ceil((30000 - (t - cur.sentAt)) / 1000)}s before asking for another code.`);
    }
    if (limiter('otpph:' + phone, 3, 10 * 60e3)) throw new HttpError(429, 'Too many codes requested for this number. Try again in a few minutes.');

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    db.insert('otps', { id: phone, phone, hash: hmac(`otp:${phone}:${code}`), expiresAt: t + otpTtlMs, attempts: 0, sentAt: t });

    const mode = otpMode();
    if (mode === 'sms') {
      try {
        await sendSms(phone, `${code} is your SafePath verification code. It expires in 5 minutes. Do not share it with anyone.`);
      } catch (e) {
        db.remove('otps', phone);
        throw new HttpError(502, 'We could not send the SMS right now. Please try again.');
      }
      return { ok: true, expiresIn: Math.round(otpTtlMs / 1000), mode };
    }
    console.log(`[auth] DEMO MODE: code for ${phone.slice(0, 2)}******${phone.slice(-2)} is ${code}`);
    return { ok: true, expiresIn: Math.round(otpTtlMs / 1000), mode, demoCode: code };
  }

  function verifyOtp({ phone, code }, ip) {
    if (!validPhone(phone) || !/^\d{6}$/.test(String(code))) throw new HttpError(400, 'Enter the 6-digit code.');
    if (limiter('otpv:' + ip, 40, 3600e3)) throw new HttpError(429, 'Too many attempts. Try again later.');
    const t = now();
    const rec = db.get('otps', phone);
    if (!rec || rec.expiresAt < t) {
      if (rec) db.remove('otps', phone);
      throw new HttpError(400, 'That code has expired. Please request a new one.');
    }
    if (!safeEqual(hmac(`otp:${phone}:${code}`), rec.hash)) {
      const attempts = rec.attempts + 1;
      if (attempts >= 5) {
        db.remove('otps', phone);
        throw new HttpError(429, 'Too many wrong codes. Please request a new code.');
      }
      db.update('otps', phone, { attempts });
      throw new HttpError(400, `Incorrect code. ${5 - attempts} ${5 - attempts === 1 ? 'try' : 'tries'} left.`);
    }
    db.remove('otps', phone); // a code works once
    const user = db.findOne('users', (u) => u.phone === phone);
    if (user) {
      const updated = db.update('users', user.id, { lastLoginAt: t });
      return { user: publicUser(updated), token: createSession(user.id), isNew: false };
    }
    const exp = t + 10 * 60e3;
    return { needsSignup: true, ticket: `${phone}.${exp}.${hmac(`ticket:${phone}:${exp}`)}` };
  }

  function signup({ ticket, name, isWoman }, ip) {
    const parts = String(ticket || '').split('.');
    const [phone, exp, sig] = parts;
    if (parts.length !== 3 || !validPhone(phone) || !(Number(exp) > now()) || !safeEqual(hmac(`ticket:${phone}:${exp}`), sig || '')) {
      throw new HttpError(400, 'Your verification expired. Please start again.');
    }
    if (limiter('signup:' + ip, 10, 3600e3)) throw new HttpError(429, 'Too many sign-ups from this device.');
    const clean = cleanName(name);
    if (clean.length < 2) throw new HttpError(400, 'Please enter your name.');
    if (db.findOne('users', (u) => u.phone === phone)) throw new HttpError(409, 'An account with this number already exists. Please log in.');
    const user = db.insert('users', { phone, name: clean, isWoman: Boolean(isWoman), lastLoginAt: now() });
    return { user: publicUser(user), token: createSession(user.id), isNew: true };
  }

  // The owner may see their own full number (profile page); login responses only carry the last 4 digits.
  const selfUser = (u) => ({ ...publicUser(u), phone: u.phone });

  // ------------------------------------------------------------- profile
  const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
  function updateProfile(user, { name, email, city, isWoman }) {
    const patch = {};
    if (name !== undefined) {
      const n = cleanName(name);
      if (n.length < 2) throw new HttpError(400, 'Please enter your name.');
      patch.name = n;
    }
    if (email !== undefined) {
      const e = String(email).trim().slice(0, 120);
      if (e && !EMAIL_RE.test(e)) throw new HttpError(400, 'That email address does not look right.');
      patch.email = e;
    }
    if (city !== undefined) patch.city = cleanName(city).slice(0, 40);
    if (isWoman !== undefined) patch.isWoman = Boolean(isWoman);
    return selfUser(db.update('users', user.id, patch));
  }

  // Optional password (the phone code always works too). scrypt = slow, salted hash.
  const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
  function setPassword(user, { password, current }) {
    const pw = String(password || '');
    if (pw.length < 8 || pw.length > 100) throw new HttpError(400, 'Use at least 8 characters for your password.');
    if (user.pw) {
      if (limiter('pwchg:' + user.id, 6, 600e3)) throw new HttpError(429, 'Too many attempts. Try again later.');
      if (!checkPw(user, current)) throw new HttpError(403, 'Your current password is not right.');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    db.update('users', user.id, { pw: { salt, hash: hashPw(pw, salt) } });
    return true;
  }
  function checkPw(user, pw) {
    if (!user || !user.pw) { hashPw(String(pw || ''), 'x'.repeat(32)); return false; } // same cost either way
    return safeEqual(hashPw(String(pw || ''), user.pw.salt), user.pw.hash);
  }
  async function passwordLogin({ phone, password, human }, ip) {
    if (!validPhone(phone)) throw new HttpError(400, 'Enter a valid 10-digit mobile number.');
    if (limiter('pwip:' + ip, 30, 3600e3) || limiter('pwph:' + phone, 6, 600e3)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes, or log in with a code.');
    await checkHuman(human, ip);
    const user = db.findOne('users', (u) => u.phone === phone);
    if (!checkPw(user, password)) throw new HttpError(401, 'Wrong number or password. You can also log in with a code.');
    const updated = db.update('users', user.id, { lastLoginAt: now() });
    return { user: publicUser(updated), token: createSession(user.id) };
  }

  // -------------------------------------------------------------- sessions
  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    db.insert('sessions', { id: sha256hex(token), userId, expiresAt: now() + sessionTtlMs });
    return token;
  }
  function getUserByToken(token) {
    if (!token || typeof token !== 'string' || token.length !== 64) return null;
    const id = sha256hex(token);
    const s = db.get('sessions', id);
    if (!s) return null;
    if (s.expiresAt < now()) { db.remove('sessions', id); return null; }
    const user = db.get('users', s.userId);
    return user || null;
  }
  function destroySession(token) {
    if (token && typeof token === 'string') db.remove('sessions', sha256hex(token));
  }
  function cleanup() {
    const t = now();
    db.prune('otps', (o) => o.expiresAt < t);
    db.prune('sessions', (s) => s.expiresAt < t);
  }
  const timer = setInterval(cleanup, 3600e3);
  timer.unref && timer.unref();

  return { config, newChallenge, requestOtp, verifyOtp, signup, updateProfile, setPassword, passwordLogin, getUserByToken, destroySession, publicUser, selfUser, cleanup, sessionTtlMs };
}

module.exports = { createAuth, twilioSend, HttpError, validPhone, cleanName, sha256hex, leadingZeroBits, solvePow };
