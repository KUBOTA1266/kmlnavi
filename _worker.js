// KMLナビ server (Cloudflare Pages, advanced mode).
// Static files come from the site; /api/* handles payment (Stripe), purchase codes and HERE (the key stays here).
//
// Environment variables (Cloudflare Pages > Settings > Variables and Secrets):
//   STRIPE_SECRET_KEY  Stripe secret key (sk_live_... / rk_live_...)
//   STRIPE_PRICE_NAVI  Stripe price id of 「KMLナビ プロ」 (price_...)
//   BINRAN_KEY         secret (base64, 32 bytes): unlocks the 道路情報便覧 data in /bn.dat (dfz・許可証, プロ版)
//   STRIPE_PRICE_PLUS  optional, Stripe price id of 「KMLナビ プロ＋」 (候補5本・高さ重さチェック). Not set = プロ＋ is not sold
//   HERE_API_KEY       HERE API key
//   LICENSE_SECRET     any long random text (signs the purchase codes)
//   TRIAL_DAYS         optional, free days for new subscribers (default 30)
//   FIRST_CHARGE_FROM  optional, no first charge before this time (default 2027-01-01T00:00:00+09:00)
//   FREE_DAILY         optional, HERE calls per day for free users (default 300)
//   OWNER_CODE         optional (secret), the owner's own code: always Pro, no payment (same idea as rigvant.com)
//   RESEND_API_KEY     optional (secret), resend.com: 「購入コードを忘れた」sends the code to the address it was bought with (free: 100 a day)
//   CF_EMAIL_TOKEN, CF_ACCOUNT_ID  instead of RESEND_API_KEY, Cloudflare Email Service (sending to anyone needs Workers Paid)
//   MAIL_FROM          optional, default "rigvant <info@rigvant.com>"
// Optional KV binding KN_KV: counts free HERE calls per day.
// Radio (無線): REALTIME_APP_ID (text) and REALTIME_APP_TOKEN (secret) from Cloudflare Realtime SFU. Optional TURN: TURN_KEY_ID (text) and TURN_KEY_API_TOKEN (secret). /api/rtc relays to the SFU, /api/radio keeps who is on and the groups (D1).
// Optional D1 binding KN_DB: positions of the devices that use OWNER_CODE and share their location while navigating
//   (POST /api/pos from app.html, GET /api/fleet for fleet.html; both only with OWNER_CODE). Tables are made on first use.

const STRIPE = 'https://api.stripe.com/v1/';
const OK_STATUS = ['active', 'trialing', 'past_due'];
const cache = new Map();
let bnKey = null, bnAll = null;   // 道路情報便覧: key and the whole /bn.dat, read once per isolate
// /bn.dat = [count][tile, offset, length]... then each tile encrypted on its own (12-byte IV + AES-GCM)
async function bnTile(env, origin, t) {
  if (!bnAll) {
    const r = await env.ASSETS.fetch(new Request(origin + '/bn.dat'));
    if (!r.ok || /html/.test(r.headers.get('content-type') || '')) return null;
    bnAll = new Uint8Array(await r.arrayBuffer());
  }
  const dv = new DataView(bnAll.buffer, bnAll.byteOffset, bnAll.byteLength), n = dv.getUint32(0, true);
  for (let i = 0; i < n; i++) {
    const o = 4 + i * 12;
    if (dv.getUint32(o, true) === t) { const s = dv.getUint32(o + 4, true); return bnAll.subarray(s, s + dv.getUint32(o + 8, true)); }
  }
  return null;
}   // per-isolate memo: price, subscription checks

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
}
function b64u(buf) {
  let s = ''; const a = new Uint8Array(buf);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return atob(s);
}
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u((await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))).slice(0, 18));
}
// purchase code = KN1.<subscription id>.<signature>
async function makeCode(env, subId) { return 'KN1.' + b64u(new TextEncoder().encode(subId)) + '.' + await hmac(env.LICENSE_SECRET, subId); }
async function readCode(env, code) {
  const m = /^KN1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(code || '').trim());
  if (!m || !env.LICENSE_SECRET) return null;
  let subId; try { subId = unb64u(m[1]); } catch (e) { return null; }
  if (!/^sub_[A-Za-z0-9]+$/.test(subId)) return null;
  const sig = await hmac(env.LICENSE_SECRET, subId);
  if (sig.length !== m[2].length) return null;
  let diff = 0; for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ m[2].charCodeAt(i);
  return diff === 0 ? subId : null;
}
async function stripe(env, path, params, method) {
  const opt = { method: method || (params ? 'POST' : 'GET'), headers: { authorization: 'Bearer ' + env.STRIPE_SECRET_KEY } };
  if (params) { opt.headers['content-type'] = 'application/x-www-form-urlencoded'; opt.body = new URLSearchParams(params).toString(); }
  const r = await fetch(STRIPE + path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('stripe ' + r.status)); e.status = r.status; throw e; }
  return j;
}
async function subInfo(env, subId, fresh) {
  const k = 'sub:' + subId, c = cache.get(k);
  if (!fresh && c && Date.now() - c.t < 10 * 60 * 1000) return c.v;
  const s = await stripe(env, 'subscriptions/' + encodeURIComponent(subId));
  const items = (s.items && s.items.data) || [];
  const has = (id) => !!id && items.some(it => it.price && it.price.id === id), ok = OK_STATUS.includes(s.status), plus = ok && has(env.STRIPE_PRICE_PLUS);
  const v = {
    paid: ok && (!env.STRIPE_PRICE_NAVI || has(env.STRIPE_PRICE_NAVI) || plus), plus, item: items[0] && items[0].id,
    status: s.status, until: (s.current_period_end || (items[0] && items[0].current_period_end) || 0) * 1000,
    trialEnd: (s.trial_end || 0) * 1000, cancelAtEnd: !!s.cancel_at_period_end, customer: s.customer
  };
  cache.set(k, { t: Date.now(), v });
  return v;
}
// ---------- payment that survives a Stripe hiccup, and the devices of a purchase code (D1 KN_DB) ----------
const LIC_KEEP = 7 * 24 * 3600000, DEV_MAX = 3, DEV_IDLE = 60 * 24 * 3600000;
let licReady = false;
async function licDb(env) {
  if (!env.KN_DB) return null;
  if (!licReady) {
    await env.KN_DB.batch([
      env.KN_DB.prepare('CREATE TABLE IF NOT EXISTS lic (sub TEXT PRIMARY KEY, v TEXT, t INTEGER)'),
      env.KN_DB.prepare('CREATE TABLE IF NOT EXISTS lic_dev (sub TEXT, dev TEXT, t INTEGER, off INTEGER DEFAULT 0, PRIMARY KEY (sub, dev))')
    ]);
    licReady = true;
  }
  return env.KN_DB;
}
// the subscription; when Stripe cannot be reached, what it was the last time it was checked (up to 7 days)
async function subInfoSafe(env, subId, fresh) {
  let v;
  try { v = await subInfo(env, subId, fresh); }
  catch (e) {
    if (e && e.status === 404) throw e;   // no such subscription: not a hiccup
    try {
      const db = await licDb(env), row = db && await db.prepare('SELECT v, t FROM lic WHERE sub = ?').bind(subId).first();
      if (row && Date.now() - row.t < LIC_KEEP) return Object.assign(JSON.parse(row.v), { stale: true });
    } catch (e2) {}
    const f = new Error('check_failed'); f.checkFailed = true; throw f;
  }
  try {
    const db = await licDb(env);
    if (db) {
      const row = await db.prepare('SELECT v, t FROM lic WHERE sub = ?').bind(subId).first(), js = JSON.stringify(v);
      if (!row || row.v !== js || Date.now() - row.t > 6 * 3600000)
        await db.prepare('INSERT INTO lic (sub, v, t) VALUES (?, ?, ?) ON CONFLICT(sub) DO UPDATE SET v = excluded.v, t = excluded.t').bind(subId, js, Date.now()).run();
    }
  } catch (e) {}
  return v;
}
// one purchase code works on up to 3 devices. A 4th device takes over from the one used least recently;
// that one stops until its user presses 「この端末で使う」 (take=1), so one code cannot quietly serve a whole company
async function devCheck(env, subId, dev, take) {
  dev = String(dev || '');
  if (!/^[A-Za-z0-9]{6,40}$/.test(dev)) return { ok: true };   // an old app without a device id: not counted
  let db; try { db = await licDb(env); } catch (e) { return { ok: true }; }
  if (!db) return { ok: true };
  const now = Date.now();
  try {
    const rows = (await db.prepare('SELECT dev, t, off FROM lic_dev WHERE sub = ?').bind(subId).all()).results || [];
    const me = rows.find((r) => r.dev === dev);
    if (me && me.off && !take) return { ok: false, moved: true };
    const live = rows.filter((r) => !r.off && r.dev !== dev && now - r.t < DEV_IDLE).sort((a, b) => a.t - b.t), st = [];
    if (!me || me.off || now - me.t > 3600000)
      st.push(db.prepare('INSERT INTO lic_dev (sub, dev, t, off) VALUES (?, ?, ?, 0) ON CONFLICT(sub, dev) DO UPDATE SET t = excluded.t, off = 0').bind(subId, dev, now));
    const over = Math.max(0, live.length - (DEV_MAX - 1));
    for (let i = 0; i < over; i++) st.push(db.prepare('UPDATE lic_dev SET off = 1 WHERE sub = ? AND dev = ?').bind(subId, live[i].dev));
    if (st.length) await db.batch(st);
    return { ok: true, kicked: over };
  } catch (e) { return { ok: true }; }
}
// ---------- 「購入コードを忘れた」: the code goes only to the address it was bought with ----------
const mailReady = (env) => !!(env.RESEND_API_KEY || (env.CF_EMAIL_TOKEN && env.CF_ACCOUNT_ID));
async function sendMail(env, to, subject, text) {
  const from = env.MAIL_FROM || 'rigvant <info@rigvant.com>';
  try {
    let r;
    if (env.RESEND_API_KEY)
      r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ from, to: [to], subject, text }) });
    else if (env.CF_EMAIL_TOKEN && env.CF_ACCOUNT_ID)
      r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(env.CF_ACCOUNT_ID) + '/email/sending/send', { method: 'POST', headers: { authorization: 'Bearer ' + env.CF_EMAIL_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ from: (from.match(/<([^>]+)>/) || [, from])[1], to, subject, text }) });
    else return false;
    if (!r.ok) console.log('mail failed', r.status, (await r.text()).slice(0, 300));
    return r.ok;
  } catch (e) { console.log('mail failed', String(e)); return false; }
}
// the KMLナビ subscriptions bought with an e-mail address (Checkout sessions; the customers list too when the key may read it)
async function naviSubsOfEmail(env, email) {
  const ids = new Set(); let ok = false;
  for (const m of [...new Set([email, email.toLowerCase()])]) {
    try { const cs = await stripe(env, 'checkout/sessions?limit=50&customer_details%5Bemail%5D=' + encodeURIComponent(m)); ok = true;
      for (const x of (cs.data || [])) if (x.subscription) ids.add(typeof x.subscription === 'string' ? x.subscription : x.subscription.id); } catch (e) {}
    try { const cu = await stripe(env, 'customers?limit=10&email=' + encodeURIComponent(m)); ok = true;
      for (const c of (cu.data || [])) { const ss = await stripe(env, 'subscriptions?status=all&limit=20&customer=' + encodeURIComponent(c.id)); for (const x of (ss.data || [])) ids.add(x.id); } } catch (e) {}
  }
  const subs = [];
  for (const id of ids) {
    try {
      const s2 = await stripe(env, 'subscriptions/' + encodeURIComponent(id)), items = (s2.items && s2.items.data) || [], has = (p) => !!p && items.some((it) => it.price && it.price.id === p);
      if ((s2.metadata && s2.metadata.app === 'kmlnavi') || has(env.STRIPE_PRICE_NAVI) || has(env.STRIPE_PRICE_PLUS)) subs.push({ s: s2, plus: has(env.STRIPE_PRICE_PLUS) });
    } catch (e) {}
  }
  return { ok, subs };
}
// a counter per day (D1): 3 mails a day per address, 20 a day per connection
async function dayCount(env, key, max) {
  const db = await licDb(env).catch(() => null); if (!db) return true;
  try {
    await db.prepare('CREATE TABLE IF NOT EXISTS fg (k TEXT PRIMARY KEY, n INTEGER, t INTEGER)').run();
    const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), k = day + ':' + key;
    const row = await db.prepare('SELECT n FROM fg WHERE k = ?').bind(k).first();
    if (row && row.n >= max) return false;
    await db.prepare('INSERT INTO fg (k, n, t) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1').bind(k, Date.now()).run();
    if (Math.random() < 0.05) await db.prepare('DELETE FROM fg WHERE t < ?').bind(Date.now() - 3 * 864e5).run();
    return true;
  } catch (e) { return true; }
}
// the owner's code (compared in constant time)
function isOwner(env, code) {
  const o = String(env.OWNER_CODE || '').trim(), c = String(code || '').trim();   // a pasted space or line break does not matter
  if (o.length < 8 || c.length !== o.length) return false;
  let d = 0; for (let i = 0; i < o.length; i++) d |= o.charCodeAt(i) ^ c.charCodeAt(i);
  return d === 0;
}
async function whoPaid(env, request) {
  if (isOwner(env, request.headers.get('x-kn-code'))) return { subId: 'owner', paid: true, plus: true, status: 'owner' };
  const subId = await readCode(env, request.headers.get('x-kn-code'));
  if (!subId) return null;
  let v;
  try { v = await subInfoSafe(env, subId); } catch (e) { return e && e.checkFailed ? { failed: true } : null; }   // failed: could not check (not "not paid")
  if (!v.paid) return null;
  const d = await devCheck(env, subId, request.headers.get('x-kn-dev'));
  if (!d.ok) return { moved: true };
  return { subId, ...v };
}
// for the paid features: could not check → 503, this device was taken over → 403, otherwise the payer or null
function paidGate(who) {
  if (who && who.failed) return json({ error: 'check_failed' }, 503);
  if (who && who.moved) return json({ error: 'moved' }, 403);
  return null;
}
function freeSide(who) { return who && (who.failed || who.moved) ? null : who; }
async function freeQuota(env, request) {
  if (!env.KN_KV) return true;
  const ip = request.headers.get('cf-connecting-ip') || 'x', day = new Date().toISOString().slice(0, 10), key = 'q:' + day + ':' + ip;
  const n = parseInt(await env.KN_KV.get(key) || '0', 10) + 1;
  await env.KN_KV.put(key, String(n), { expirationTtl: 2 * 86400 });
  return n <= (parseInt(env.FREE_DAILY || '300', 10));
}
function num(v, lo, hi) { const n = parseFloat(v); return isFinite(n) && n >= lo && n <= hi ? n : null; }
function ll(v) { const m = /^(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)$/.exec(String(v || '')); return m ? m[1] + ',' + m[2] : null; }

async function api(request, env, url) {
  const p = url.pathname, origin = url.origin;
  try {
    if (p === '/api/plan') {
      let c = cache.get('price');
      if (!c || Date.now() - c.t > 3600 * 1000) {
        const pr = await stripe(env, 'prices/' + encodeURIComponent(env.STRIPE_PRICE_NAVI));
        c = { t: Date.now(), v: { amount: pr.unit_amount, currency: pr.currency, interval: pr.recurring && pr.recurring.interval } };
        cache.set('price', c);
      }
      let plus = null;
      if (env.STRIPE_PRICE_PLUS) {
        let c2 = cache.get('price+');
        if (!c2 || Date.now() - c2.t > 3600 * 1000) {
          const p2 = await stripe(env, 'prices/' + encodeURIComponent(env.STRIPE_PRICE_PLUS));
          c2 = { t: Date.now(), v: { amount: p2.unit_amount, currency: p2.currency, interval: p2.recurring && p2.recurring.interval } };
          cache.set('price+', c2);
        }
        plus = c2.v;
      }
      return json({ ...c.v, plus, trialDays: parseInt(env.TRIAL_DAYS || '30', 10), here: !!env.HERE_API_KEY });
    }
    if (p === '/api/checkout' && request.method === 'POST') {
      const plusPlan = url.searchParams.get('plan') === 'plus' && !!env.STRIPE_PRICE_PLUS;
      const prm = {
        mode: 'subscription', 'line_items[0][price]': plusPlan ? env.STRIPE_PRICE_PLUS : env.STRIPE_PRICE_NAVI, 'line_items[0][quantity]': '1',
        success_url: origin + '/create.html?paid={CHECKOUT_SESSION_ID}', cancel_url: origin + '/create.html',
        locale: 'ja', allow_promotion_codes: 'true', 'metadata[app]': 'kmlnavi', 'subscription_data[metadata][app]': 'kmlnavi'
      };
      // free trial, but the first charge is never before FIRST_CHARGE_FROM (default 1 Jan 2027, Japan time),
      // so nobody who signs up in 2026 is billed in 2026
      const td = Math.max(0, parseInt(env.TRIAL_DAYS || '30', 10) || 0);
      const from = Date.parse(env.FIRST_CHARGE_FROM || '2027-01-01T00:00:00+09:00');
      let end = Date.now() + td * 86400000;
      if (isFinite(from) && end < from) end = from;
      if (end > Date.now() + 48 * 3600000) prm['subscription_data[trial_end]'] = String(Math.ceil(end / 1000));
      const s = await stripe(env, 'checkout/sessions', prm);
      return json({ url: s.url });
    }
    if (p === '/api/claim') {
      const id = url.searchParams.get('session_id') || '';
      if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return json({ error: 'bad_session' }, 400);
      const s = await stripe(env, 'checkout/sessions/' + encodeURIComponent(id));
      if (s.status !== 'complete' || !s.subscription || (s.metadata && s.metadata.app && s.metadata.app !== 'kmlnavi')) return json({ error: 'not_complete' }, 409);
      const subId = typeof s.subscription === 'string' ? s.subscription : s.subscription.id;
      const v = await subInfo(env, subId, true);
      return json({ code: await makeCode(env, subId), ...v, customer: undefined, item: undefined });
    }
    if (p === '/api/pos' || p === '/api/fleet' || p === '/api/ev') return fleet(request, env, url);
    if (p === '/api/turn-check') {   // only says whether the TURN key is in and works (no keys, no credentials are returned)
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ configured: false, ok: false });
      try {
        const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(env.TURN_KEY_ID) + '/credentials/generate-ice-servers', { method: 'POST', headers: { authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 60 }) });
        let j = {}; try { j = await r.json(); } catch (e) { j = {}; }
        const n = Array.isArray(j.iceServers) ? j.iceServers.length : 0;
        return json({ configured: true, ok: r.ok && n > 0, status: r.status });
      } catch (e) { return json({ configured: true, ok: false }); }
    }
    if (p === '/api/rtc' || p === '/api/radio') return radio(request, env, url);
    if (p === '/api/me' && isOwner(env, request.headers.get('x-kn-code'))) return json({ paid: true, plus: true, status: 'owner', owner: true });
    // 「購入コードを忘れた」: the same answer whether or not the address bought something
    if (p === '/api/forgot' && request.method === 'POST') {
      if (!mailReady(env) || !env.STRIPE_SECRET_KEY) return json({ error: 'no_mail' }, 503);
      const b = await request.json().catch(() => ({})), email = String(b.email || '').trim().slice(0, 120);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'bad_email' }, 400);
      if (!(await dayCount(env, 'e:' + email.toLowerCase(), 3)) || !(await dayCount(env, 'i:' + (request.headers.get('cf-connecting-ip') || '-'), 20))) return json({ ok: true });
      const { subs } = await naviSubsOfEmail(env, email), lines = [];
      for (const x of subs) {
        if (!OK_STATUS.includes(x.s.status)) continue;
        const code = await makeCode(env, x.s.id);
        lines.push((x.plus ? 'プロ＋' : 'プロ') + 'の購入コード：\n' + code + '\n\nこの端末で使う（押すだけで入ります）：\n' + url.origin + '/create.html#code=' + encodeURIComponent(code));
      }
      if (lines.length) await sendMail(env, email, '【rigvant】KMLナビの購入コード',
        'KMLナビの購入コードをお知らせします。\n\n' + lines.join('\n\n') + '\n\nリンクを押せない時は、ルートを作る画面の「くわしく」→「購入コードを入れる」に、コードを貼り付けてください。1つのコードで3台まで使えます。\n\nなくさないように、このメールを残しておいてください。\nこのメールに心当たりがないときは、何もしなくて大丈夫です。\n\nrigvant\n' + url.origin + '/');
      return json({ ok: true });
    }
    // owner: find the purchase codes of a customer by the e-mail address used to pay (a customer who lost the code)
    if (p === '/api/admin/find' && isOwner(env, request.headers.get('x-kn-code'))) {
      const raw = String(url.searchParams.get('email') || '').trim().slice(0, 120);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return json({ error: 'bad_email' }, 400);
      // the sign-ups (Checkout) with that address — the key can already read those; the customers list is tried too, when the key may read it
      const ids = new Set(), mails = [...new Set([raw, raw.toLowerCase()])];
      let okAny = false, lastErr = '';
      for (const m of mails) {
        try {
          const cs = await stripe(env, 'checkout/sessions?limit=50&customer_details%5Bemail%5D=' + encodeURIComponent(m)); okAny = true;
          for (const x of (cs.data || [])) if (x.subscription) ids.add(typeof x.subscription === 'string' ? x.subscription : x.subscription.id);
        } catch (e) { lastErr = e.message; }
        try {
          const cu = await stripe(env, 'customers?limit=10&email=' + encodeURIComponent(m)); okAny = true;
          for (const c of (cu.data || [])) {
            const ss = await stripe(env, 'subscriptions?status=all&limit=20&customer=' + encodeURIComponent(c.id));
            for (const x of (ss.data || [])) ids.add(x.id);
          }
        } catch (e) { lastErr = e.message; }
      }
      if (!okAny) return json({ error: 'stripe', message: lastErr }, 502);
      const out = [], db = await licDb(env).catch(() => null);
      {
        const subs = [];
        for (const id of ids) { try { subs.push(await stripe(env, 'subscriptions/' + encodeURIComponent(id))); } catch (e) {} }
        for (const s2 of subs) {
          const items = (s2.items && s2.items.data) || [], has = (id) => !!id && items.some((it) => it.price && it.price.id === id);
          if (!((s2.metadata && s2.metadata.app === 'kmlnavi') || has(env.STRIPE_PRICE_NAVI) || has(env.STRIPE_PRICE_PLUS))) continue;
          let devs = [];
          try { if (db) devs = (await db.prepare('SELECT t, off FROM lic_dev WHERE sub = ? ORDER BY t DESC').bind(s2.id).all()).results || []; } catch (e) {}
          out.push({ code: await makeCode(env, s2.id), sub: s2.id, status: s2.status, plus: has(env.STRIPE_PRICE_PLUS), created: (s2.created || 0) * 1000,
            devices: devs.map((d) => ({ t: d.t, off: !!d.off })) });
        }
      }
      return json({ email: raw, found: out });
    }
    // owner: forget the devices of a purchase code (the customer changed phones and is stopped everywhere)
    if (p === '/api/admin/resetdev' && request.method === 'POST' && isOwner(env, request.headers.get('x-kn-code'))) {
      const sub = String(url.searchParams.get('sub') || '');
      if (!/^sub_[A-Za-z0-9]+$/.test(sub)) return json({ error: 'bad_sub' }, 400);
      const db = await licDb(env);
      if (db) await db.prepare('DELETE FROM lic_dev WHERE sub = ?').bind(sub).run();
      return json({ ok: true });
    }
    if (p === '/api/me') {
      const subId = await readCode(env, request.headers.get('x-kn-code'));
      if (!subId) return json({ paid: false, error: 'bad_code' });
      let v;
      try { v = await subInfoSafe(env, subId, url.searchParams.get('fresh') === '1'); }
      catch (e) { if (e && e.checkFailed) return json({ error: 'check_failed' }, 503); throw e; }
      if (v.paid) {
        const d = await devCheck(env, subId, request.headers.get('x-kn-dev'), url.searchParams.get('take') === '1');
        if (!d.ok) return json({ paid: false, moved: true, error: 'moved' });
        if (d.kicked) v = { ...v, kicked: d.kicked };
      }
      return json({ ...v, customer: undefined, item: undefined });
    }
    // プロ → プロ＋ on the same subscription (the purchase code stays the same)
    if (p === '/api/upgrade' && request.method === 'POST') {
      if (!env.STRIPE_PRICE_PLUS) return json({ error: 'not_sold' }, 400);
      const subId = await readCode(env, request.headers.get('x-kn-code'));
      if (!subId) return json({ error: 'bad_code' }, 401);
      const v = await subInfo(env, subId, true);
      if (!v.paid || !v.item) return json({ error: 'not_paid' }, 402);
      if (!v.plus) await stripe(env, 'subscriptions/' + encodeURIComponent(subId), { 'items[0][id]': v.item, 'items[0][price]': env.STRIPE_PRICE_PLUS, proration_behavior: 'create_prorations' });
      const v2 = await subInfo(env, subId, true);
      return json({ ...v2, customer: undefined, item: undefined });
    }
    if (p === '/api/portal' && isOwner(env, request.headers.get('x-kn-code'))) return json({ error: 'owner' }, 400);
    if (p === '/api/portal' && request.method === 'POST') {
      const subId = await readCode(env, request.headers.get('x-kn-code'));
      if (!subId) return json({ error: 'bad_code' }, 401);
      const v = await subInfo(env, subId, true);
      const s = await stripe(env, 'billing_portal/sessions', { customer: v.customer, return_url: origin + '/create.html', locale: 'ja' });
      return json({ url: s.url });
    }
    if (p === '/api/here/route') {
      const q = url.searchParams, o = ll(q.get('origin')), d = ll(q.get('destination')), truck = q.get('mode') === 'truck';
      if (!o || !d) return json({ title: 'bad request' }, 400);
      const w0 = await whoPaid(env, request), g0 = truck ? paidGate(w0) : null;
      if (g0) return g0;
      const who = freeSide(w0);
      if (truck && !who) return json({ title: 'pro', error: 'pro_required' }, 402);
      if (!who && !(await freeQuota(env, request))) return json({ title: 'daily limit' }, 429);
      // alts = extra candidate lines: up to 2 for プロ (the app keeps the easiest), up to 4 (5 lines) for プロ＋ 「候補を5本探す」
      const na = q.get('alts') != null ? Math.max(0, Math.min(4, parseInt(q.get('alts'), 10) || 0)) : (q.get('alt') === '1' ? 2 : 0);
      if (truck && na > 2 && !(who && who.plus)) return json({ title: 'plus', error: 'plus_required' }, 402);
      let h = 'https://router.hereapi.com/v8/routes?origin=' + o + (q.get('oc') != null ? (((c) => Number.isFinite(c) ? ';course=' + (((c % 360) + 360) % 360) : '')(parseInt(q.get('oc'), 10))) : '') + '&destination=' + d + (q.get('dc') != null ? (((c) => Number.isFinite(c) ? ';course=' + (((c % 360) + 360) % 360) : '')(parseInt(q.get('dc'), 10))) : '') + '&return=polyline,actions,summary&spans=functionalClass&apiKey=' + encodeURIComponent(env.HERE_API_KEY);
      if (truck) {
        const L = num(q.get('L'), 2, 60), W = num(q.get('W'), 1, 8), H = num(q.get('H'), 1, 8), T = num(q.get('T'), 1, 500), trailer = q.get('veh') === 'trailer';
        h += '&transportMode=truck&vehicle[type]=' + (trailer ? 'tractor' : 'straightTruck') + (trailer ? '&vehicle[trailerCount]=1' : '');
        if (T) h += '&vehicle[grossWeight]=' + Math.round(T * 1000);
        if (H) h += '&vehicle[height]=' + Math.round(H * 100);
        if (W) h += '&vehicle[width]=' + Math.round(W * 100);
        if (L) h += '&vehicle[length]=' + Math.round(L * 100);
      } else h += '&transportMode=car';
      // big vehicles: no difficult turns or U-turns; 下道 (hw=0): no expressways or toll roads
      const feats = (truck && q.get('avoid') !== '0' ? ['difficultTurns', 'uTurns'] : []).concat(q.get('hw') === '0' ? ['controlledAccessHighway', 'tollRoad'] : []);
      if (feats.length) h += '&avoid[features]=' + feats.join(',');
      // 便覧 points the line must pass: "lat,lon" or "lat,lon,course" (the direction of the permit road there)
      const crs = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? ';course=' + (((n % 360) + 360) % 360) : ''; };
      // 上の道（高速・バイパス）か下道か、の点：その道の名前（on = origin, dn = destination）
      const nh = (v) => { const s2 = String(v || '').replace(/[;&!#?=,]/g, ' ').trim().slice(0, 60); return s2 ? ';nameHint=' + encodeURIComponent(s2) : ''; };
      if (q.get('on')) h = h.replace('&destination=', nh(q.get('on')) + '&destination=');
      if (q.get('dn')) h = h.replace(/&destination=[^&]*/, (m) => m + nh(q.get('dn')));
      const via = String(q.get('via') || '').split(';').map((s) => { const p = s.split(','); const v = ll(p[0] + ',' + p[1]); return v ? v + (p.length > 2 ? crs(p[2]) : '') : null; }).filter(Boolean).slice(0, 60);
      via.forEach((v) => { h += '&via=' + v + (q.get('stop') === '1' ? '' : '!passThrough=true'); });   // stop=1: a section per via point, so each stretch can be checked
      if (truck && na && !via.length) h += '&alternatives=' + na;
      const r = await fetch(h);
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }
    // 道路情報便覧 (intersection numbers and positions) for one area of 2x2 first meshes, プロ版 only. The files are kept encrypted
    if (p.startsWith('/api/bn/')) {
      const t = p.slice(8);
      if (!/^\d{4}$/.test(t)) return json({ error: 'bad_tile' }, 400);
      const w0 = await whoPaid(env, request), g0 = paidGate(w0);
      if (g0) return g0;
      if (!w0) return json({ error: 'pro_required' }, 402);
      if (!env.BINRAN_KEY) return json({ error: 'not_ready' }, 503);
      const buf = await bnTile(env, origin, +t);
      if (!buf) return new Response(null, { status: 204 });   // no roads there (sea)
      try {
        if (!bnKey) bnKey = await crypto.subtle.importKey('raw', Uint8Array.from(atob(env.BINRAN_KEY.trim()), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['decrypt']);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, bnKey, buf.slice(12));
        return new Response(plain, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, max-age=86400' } });
      } catch (e) { return new Response(null, { status: 204 }); }
    }
    if (p === '/api/here/discover') {
      const q = url.searchParams, at = ll(q.get('at')), text = String(q.get('q') || '').slice(0, 80);
      if (!at || !text) return json({ title: 'bad request' }, 400);
      if (!freeSide(await whoPaid(env, request)) && !(await freeQuota(env, request))) return json({ title: 'daily limit' }, 429);
      const r = await fetch('https://discover.search.hereapi.com/v1/discover?at=' + at + '&q=' + encodeURIComponent(text) + '&lang=ja&limit=12&in=countryCode:JPN&apiKey=' + encodeURIComponent(env.HERE_API_KEY));
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    return json({ error: 'server', message: String(e && e.message || e) }, e && e.status === 404 ? 404 : 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return api(request, env, url);
    if (url.pathname === '/bn.dat' || url.pathname.startsWith('/bn/')) return new Response('Not found', { status: 404 });   // only through /api/bn/
    return env.ASSETS.fetch(request);
  }
};

// ---------- fleet: where the owner's devices are, and their transport records (only with OWNER_CODE; D1 binding KN_DB) ----------
// tables: pos (latest position per device), trail (positions, 31 days), trips + ev (route, and when each turn/stop was passed, 1 year)
let fleetReady = false;
async function fleetInit(db) {
  if (fleetReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS pos (id TEXT PRIMARY KEY, name TEXT, lat REAL, lon REAL, spd REAL, hd REAL, acc REAL, route TEXT, off INTEGER, remain REAL, nav INTEGER, t INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS trail (id TEXT, lat REAL, lon REAL, off INTEGER, t INTEGER)'),
    db.prepare('CREATE INDEX IF NOT EXISTS trail_id_t ON trail (id, t)'),
    db.prepare('CREATE TABLE IF NOT EXISTS trips (trip TEXT PRIMARY KEY, dev TEXT, name TEXT, route TEXT, start INTEGER, end INTEGER, total REAL, pts TEXT, t INTEGER)'),
    db.prepare('CREATE INDEX IF NOT EXISTS trips_start ON trips (start)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ev (trip TEXT, seq INTEGER, kind TEXT, name TEXT, dir TEXT, lat REAL, lon REAL, s REAL, t INTEGER, PRIMARY KEY (trip, seq))')
  ]);
  try { await db.prepare('ALTER TABLE pos ADD COLUMN trip TEXT').run(); } catch (e) { /* already there */ }
  fleetReady = true;
}
const fnum = (v, lo, hi) => { v = Number(v); return isFinite(v) && v >= lo && v <= hi ? v : null; };
const fstr = (v, n) => String(v == null ? '' : v).slice(0, n);
const okId = (v) => /^[A-Za-z0-9_-]{8,60}$/.test(String(v || ''));
async function fleet(request, env, url) {
  if (!isOwner(env, request.headers.get('x-kn-code'))) return json({ error: 'owner_only' }, 403);
  const db = env.KN_DB;
  if (!db) return json({ error: 'no_db' }, 503);
  await fleetInit(db);
  const now = Date.now(), path = url.pathname;
  if (path === '/api/pos' || path === '/api/ev') {
    if (request.method !== 'POST') return json({ error: 'post_only' }, 405);
    let b = {};
    try { b = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    if (path === '/api/ev') return tripPost(db, b, now);
    const id = String(b.id || '');
    if (!okId(id)) return json({ error: 'bad_id' }, 400);
    if (b.stop) { await db.prepare('UPDATE pos SET nav = 0, t = ? WHERE id = ?').bind(now, id).run(); return json({ ok: true }); }
    const lat = fnum(b.lat, -90, 90), lon = fnum(b.lon, -180, 180);
    if (lat == null || lon == null) return json({ error: 'bad_pos' }, 400);
    const off = b.off ? 1 : 0, trip = okId(b.trip) ? String(b.trip) : null;
    if (trip) {   // the manager pressed 到着: tell the phone to end its guidance
      const tr = await db.prepare('SELECT end FROM trips WHERE trip = ?').bind(trip).first();
      if (tr && tr.end) { await db.prepare('UPDATE pos SET nav = 0, t = ? WHERE id = ?').bind(now, id).run(); return json({ ok: true, ended: true }); }
    }
    await db.batch([
      db.prepare('INSERT INTO pos (id, name, lat, lon, spd, hd, acc, route, off, remain, nav, t, trip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ' +
        'ON CONFLICT(id) DO UPDATE SET name = excluded.name, lat = excluded.lat, lon = excluded.lon, spd = excluded.spd, hd = excluded.hd, acc = excluded.acc, route = excluded.route, off = excluded.off, remain = excluded.remain, nav = 1, t = excluded.t, trip = excluded.trip')
        .bind(id, fstr(b.name, 30), lat, lon, fnum(b.spd, 0, 100), fnum(b.hd, 0, 360), fnum(b.acc, 0, 10000), fstr(b.route, 60), off, fnum(b.remain, 0, 1e7), now, trip),
      db.prepare('INSERT INTO trail (id, lat, lon, off, t) VALUES (?, ?, ?, ?, ?)').bind(id, lat, lon, off, now)
    ]);
    if (Math.random() < 0.02) await db.batch([
      db.prepare('DELETE FROM trail WHERE id = ? AND t < ?').bind(id, now - 31 * 86400e3),
      db.prepare('DELETE FROM pos WHERE t < ?').bind(now - 7 * 86400e3)
    ]);
    return json({ ok: true });
  }
  const q = url.searchParams;
  if (q.get('route')) {
    const r = await db.prepare('SELECT trip, pts FROM trips WHERE trip = ?').bind(q.get('route')).first();
    return json({ trip: q.get('route'), pts: r && r.pts ? JSON.parse(r.pts) : [] });
  }
  if (q.get('trail')) {
    const since = Number(q.get('since')) || now - 12 * 3600e3, until = Number(q.get('until')) || now;
    const r = await db.prepare('SELECT lat, lon, off, t FROM trail WHERE id = ? AND t >= ? AND t <= ? ORDER BY t').bind(q.get('trail'), since, until).all();
    return json({ now, trail: r.results || [] });
  }
  if (q.get('trips')) {
    const days = Math.min(400, Math.max(1, Number(q.get('trips')) || 60));
    const r = await db.prepare('SELECT trip, dev, name, route, start, end, total, (SELECT COUNT(*) FROM ev WHERE ev.trip = trips.trip AND kind = \'turn\') AS turns, (SELECT COUNT(*) FROM ev WHERE ev.trip = trips.trip AND kind = \'off\') AS offs FROM trips WHERE start > ? ORDER BY start DESC LIMIT 300').bind(now - days * 86400e3).all();
    return json({ now, trips: r.results || [] });
  }
  if (q.get('trip')) {
    const id = q.get('trip');
    const t = await db.prepare('SELECT * FROM trips WHERE trip = ?').bind(id).first();
    if (!t) return json({ error: 'not_found' }, 404);
    const e = await db.prepare('SELECT seq, kind, name, dir, lat, lon, s, t FROM ev WHERE trip = ? ORDER BY seq').bind(id).all();
    const until = (t.end || now) + 120e3, since = t.start - 60e3;
    const tr = await db.prepare('SELECT lat, lon, off, t FROM trail WHERE id = ? AND t >= ? AND t <= ? ORDER BY t').bind(t.dev, since, until).all();
    return json({ now, trip: Object.assign({}, t, { pts: t.pts ? JSON.parse(t.pts) : [] }), ev: e.results || [], trail: tr.results || [] });
  }
  if (q.get('arrive') && request.method === 'POST') {   // the manager records the arrival (written as such in the report)
    const id = q.get('arrive');
    const tr = await db.prepare('SELECT trip, dev, end FROM trips WHERE trip = ?').bind(id).first();
    if (!tr) return json({ error: 'not_found' }, 404);
    if (tr.end) return json({ ok: true, already: true });
    const p = await db.prepare('SELECT lat, lon, trip FROM pos WHERE id = ?').bind(tr.dev).first();
    const mx = await db.prepare('SELECT MAX(seq) AS m FROM ev WHERE trip = ?').bind(id).first();
    const here = p && p.trip === id;
    await db.batch([
      db.prepare('INSERT INTO ev (trip, seq, kind, name, dir, lat, lon, s, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, ((mx && mx.m) || 0) + 100000, 'arrive', '到着（管理者が記録）', '', here ? p.lat : null, here ? p.lon : null, null, now),
      db.prepare('UPDATE trips SET end = ? WHERE trip = ?').bind(now, id)
    ]);
    return json({ ok: true });
  }
  if (q.get('note') && request.method === 'POST') {   // a reason written to a ルート外 record (kept with the record, shown in the report)
    let b = {}; try { b = await request.json(); } catch (e) { b = {}; }
    const seq = Math.round(Number(b.seq)), text = fstr(String(b.text || '').trim(), 40);
    if (!isFinite(seq)) return json({ error: 'bad_seq' }, 400);
    await db.prepare("UPDATE ev SET name = ? WHERE trip = ? AND seq = ? AND kind IN ('off', 'back')")
      .bind(text ? 'ルートから外れた（理由：' + text + '）' : 'ルートから外れた', q.get('note'), seq).run();
    return json({ ok: true });
  }
  if (q.get('deltrip') && request.method === 'POST') {
    await db.batch([db.prepare('DELETE FROM ev WHERE trip = ?').bind(q.get('deltrip')), db.prepare('DELETE FROM trips WHERE trip = ?').bind(q.get('deltrip'))]);
    return json({ ok: true });
  }
  const r = await db.prepare('SELECT * FROM pos WHERE t > ? ORDER BY t DESC').bind(now - 24 * 3600e3).all();
  return json({ now, cars: r.results || [] });
}
async function tripPost(db, b, now) {
  const trip = String(b.trip || ''), dev = String(b.dev || '');
  if (!okId(trip) || !okId(dev)) return json({ error: 'bad_id' }, 400);
  const clampT = (t) => { t = Number(t); return isFinite(t) && Math.abs(t - now) < 3 * 86400e3 ? Math.round(t) : now; };
  const st = [];
  let pts = null;
  if (Array.isArray(b.pts)) pts = JSON.stringify(b.pts.slice(0, 2000).map((p) => [fnum(p && p[0], -90, 90), fnum(p && p[1], -180, 180)]).filter((p) => p[0] != null && p[1] != null));
  st.push(db.prepare('INSERT INTO trips (trip, dev, name, route, start, end, total, pts, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(trip) DO UPDATE SET name = excluded.name, route = excluded.route, end = COALESCE(excluded.end, trips.end), total = excluded.total, pts = COALESCE(excluded.pts, trips.pts), t = excluded.t')
    .bind(trip, dev, fstr(b.name, 30), fstr(b.route, 60), clampT(b.start), b.end ? clampT(b.end) : null, fnum(b.total, 0, 1e7), pts, now));
  (Array.isArray(b.ev) ? b.ev.slice(0, 60) : []).forEach((e) => {
    const seq = Math.round(Number(e && e.seq));
    if (!isFinite(seq) || seq < 1) return;
    const kind = ['start', 'turn', 'stop', 'off', 'back', 'arrive', 'end', 'gap', 'resume'].indexOf(e.kind) >= 0 ? e.kind : 'note';
    st.push(db.prepare('INSERT OR REPLACE INTO ev (trip, seq, kind, name, dir, lat, lon, s, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(trip, seq, kind, fstr(e.name, 40), fstr(e.dir, 10), fnum(e.lat, -90, 90), fnum(e.lon, -180, 180), fnum(e.s, -1e4, 1e7), clampT(e.t)));
    if (kind === 'arrive' || kind === 'end') st.push(db.prepare('UPDATE trips SET end = ? WHERE trip = ?').bind(clampT(e.t), trip));
  });
  await db.batch(st);
  if (Math.random() < 0.01) {
    const old = now - 400 * 86400e3;
    await db.batch([db.prepare('DELETE FROM ev WHERE trip IN (SELECT trip FROM trips WHERE start < ?)').bind(old), db.prepare('DELETE FROM trips WHERE start < ?').bind(old)]);
  }
  return json({ ok: true });
}

// ---------- radio (無線): relay to Cloudflare Realtime SFU, and who is on / groups (OWNER_CODE only) ----------
const RTC = 'https://rtc.live.cloudflare.com/v1/apps/';
const okSess = (v) => /^[A-Za-z0-9_-]{8,80}$/.test(String(v || ''));
const okTrack = (v) => /^[A-Za-z0-9_-]{1,40}$/.test(String(v || ''));
let radioReady = false;
async function radioInit(db) {
  if (radioReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS radio_m (dev TEXT PRIMARY KEY, name TEXT, session TEXT, admin INTEGER, t INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, t INTEGER)')
  ]);
  radioReady = true;
}
async function radioState(db, now) {
  const m = await db.prepare('SELECT dev, name, session, admin, t FROM radio_m WHERE t > ? ORDER BY admin DESC, name').bind(now - 60e3).all();
  const g = await db.prepare("SELECT v, t FROM kv WHERE k = 'groups'").first();
  let groups = [];
  try { groups = g && g.v ? JSON.parse(g.v) : []; } catch (e) { groups = []; }
  return { now, members: m.results || [], groups, rev: g ? g.t : 0 };
}
async function radio(request, env, url) {
  if (!isOwner(env, request.headers.get('x-kn-code'))) return json({ error: 'owner_only' }, 403);
  const now = Date.now();
  if (url.pathname === '/api/rtc') {
    if (!env.REALTIME_APP_ID || !env.REALTIME_APP_TOKEN) return json({ error: 'no_realtime' }, 503);
    if (request.method !== 'POST') return json({ error: 'post_only' }, 405);
    let b = {};
    try { b = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    const base = RTC + encodeURIComponent(env.REALTIME_APP_ID) + '/sessions/';
    const call = async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + env.REALTIME_APP_TOKEN, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      let j = {};
      try { j = await r.json(); } catch (e) { j = { errorCode: 'bad_reply' }; }
      return json(j, r.ok ? 200 : 502);
    };
    if (b.op === 'ice') {   // TURN for networks where the direct voice path (UDP) is blocked. TURN_KEY_ID (text) + TURN_KEY_API_TOKEN (secret)
      const stun = [{ urls: 'stun:stun.cloudflare.com:3478' }];
      if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ iceServers: stun, turn: false });
      try {
        const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(env.TURN_KEY_ID) + '/credentials/generate-ice-servers', { method: 'POST', headers: { authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 86400 }) });
        let j = {};
        try { j = await r.json(); } catch (e) { j = {}; }
        const list = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : [], clean = [];
        for (const s of list) {
          const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u) => typeof u === 'string' && !/:53(\?|$)/.test(u));   // port 53 is blocked by browsers
          if (urls.length) clean.push(Object.assign({}, s, { urls }));
        }
        if (!r.ok || !clean.length) return json({ iceServers: stun, turn: false, error: 'turn_failed' });
        return json({ iceServers: clean, turn: true });
      } catch (e) { return json({ iceServers: stun, turn: false, error: 'turn_failed' }); }
    }
    if (b.op === 'new') return call('POST', 'new');
    if (!okSess(b.session)) return json({ error: 'bad_session' }, 400);
    const sp = encodeURIComponent(b.session);
    if (b.op === 'tracks') {
      const q = b.body || {}, tracks = Array.isArray(q.tracks) ? q.tracks.slice(0, 30) : [];
      const clean = [];
      for (const t of tracks) {
        if (t.location === 'local' && okTrack(t.trackName) && t.mid != null) clean.push({ location: 'local', mid: String(t.mid).slice(0, 10), trackName: t.trackName });
        else if (t.location === 'remote' && okTrack(t.trackName) && okSess(t.sessionId)) clean.push({ location: 'remote', sessionId: t.sessionId, trackName: t.trackName });
      }
      if (!clean.length) return json({ error: 'no_tracks' }, 400);
      const body = { tracks: clean };
      if (q.sessionDescription && typeof q.sessionDescription.sdp === 'string' && q.sessionDescription.sdp.length < 60000) body.sessionDescription = { type: q.sessionDescription.type === 'answer' ? 'answer' : 'offer', sdp: q.sessionDescription.sdp };
      return call('POST', sp + '/tracks/new', body);
    }
    if (b.op === 'renego') {
      if (typeof b.sdp !== 'string' || b.sdp.length > 60000) return json({ error: 'bad_sdp' }, 400);
      return call('PUT', sp + '/renegotiate', { sessionDescription: { type: 'answer', sdp: b.sdp } });
    }
    if (b.op === 'close') {
      const mids = (Array.isArray(b.mids) ? b.mids : []).slice(0, 30).map((m) => ({ mid: String(m).slice(0, 10) }));
      if (!mids.length) return json({ error: 'no_tracks' }, 400);
      return call('PUT', sp + '/tracks/close', { tracks: mids, force: true });
    }
    return json({ error: 'bad_op' }, 400);
  }
  const db = env.KN_DB;
  if (!db) return json({ error: 'no_db' }, 503);
  await radioInit(db);
  if (request.method === 'GET') return json(await radioState(db, now));
  let b = {};
  try { b = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
  if (b.op === 'hello') {
    if (!okId(b.dev) || !okSess(b.session)) return json({ error: 'bad_id' }, 400);
    await db.prepare('INSERT INTO radio_m (dev, name, session, admin, t) VALUES (?, ?, ?, ?, ?) ON CONFLICT(dev) DO UPDATE SET name = excluded.name, session = excluded.session, admin = excluded.admin, t = excluded.t')
      .bind(String(b.dev), fstr(b.name, 30), String(b.session), b.admin ? 1 : 0, now).run();
    if (Math.random() < 0.05) await db.prepare('DELETE FROM radio_m WHERE t < ?').bind(now - 86400e3).run();
    return json(await radioState(db, now));
  }
  if (b.op === 'bye') {
    if (okId(b.dev)) await db.prepare('DELETE FROM radio_m WHERE dev = ?').bind(String(b.dev)).run();
    return json({ ok: true });
  }
  if (b.op === 'groups') {
    const seen = {}, out = [];
    (Array.isArray(b.groups) ? b.groups.slice(0, 20) : []).forEach((g, i) => {
      const mem = [];
      (Array.isArray(g.members) ? g.members.slice(0, 50) : []).forEach((m) => {
        if (!okId(m.dev) || seen[m.dev]) return;
        seen[m.dev] = 1; mem.push({ dev: String(m.dev), name: fstr(m.name, 30), role: m.role === 'talk' ? 'talk' : 'listen' });
      });
      out.push({ gid: okTrack(g.gid) ? g.gid : 'g' + (i + 1), name: fstr(g.name, 20) || (i + 1) + '班', members: mem });
    });
    await db.prepare("INSERT INTO kv (k, v, t) VALUES ('groups', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t").bind(JSON.stringify(out), now).run();
    return json(await radioState(db, now));
  }
  return json({ error: 'bad_op' }, 400);
}
