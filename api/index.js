// Accounts, saved headbops, tips. Needs a Redis database connected in Vercel (REDIS_URL or Upstash).
const crypto = require('crypto');
// also works if Vercel added a prefix to the variable names (e.g. STORAGE_KV_REST_API_URL)
const env = (...ends) => { for (const e of ends) { const k = Object.keys(process.env).find(n => n.endsWith(e)); if (k) return process.env[k]; } };
const URL_ = env('KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL');
const TOKEN = env('KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN');

// A plain REDIS_URL connection string also works (the "Redis" database in Vercel's marketplace)
const REDIS_URL = env('REDIS_URL');
let client;
async function tcp(cmd) {
  if (!client) {
    const c = require('redis').createClient({ url: REDIS_URL, socket: { connectTimeout: 5000, reconnectStrategy: false } });
    c.on('error', e => { console.error(e.message); client = null; });
    client = c.connect().then(() => c).catch(e => { client = null; throw e; });
  }
  return (await client).sendCommand(cmd.map(String));
}

async function db(...cmd) {
  if (!URL_ || !TOKEN) return tcp(cmd);
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
const hash = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const fail = (msg, code = 400) => { const e = new Error(msg); e.code = code; throw e; };
async function limit(key, max, secs) {
  const n = await db('INCR', key);
  if (n === 1) await db('EXPIRE', key, secs);
  if (n > max) fail('Too many tries. Wait a while and try again.', 429);
}
async function session(user) {
  const t = crypto.randomBytes(32).toString('hex');
  await db('SET', 's:' + t, user, 'EX', 60 * 60 * 24 * 90);
  return t;
}
const COINS = ['Bitcoin', 'Litecoin', 'Solana'];
const MAX_SAVES = 10;

const ops = {
  // who is on the site: every open page checks in, and counts for 70 seconds
  async online(b) {
    const id = String(b.id || ''), now = Date.now();
    if (!/^[a-z0-9]{8,32}$/.test(id)) fail('Unknown request.');
    await db('ZADD', 'online', now, id);
    await db('ZREMRANGEBYSCORE', 'online', '-inf', now - 70000);
    return Number(await db('ZCARD', 'online'));
  },
  async signup(b, ip) {
    const name = String(b.name || '').trim().slice(0, 40);
    const user = String(b.username || '').trim().toLowerCase();
    const pw = String(b.password || '');
    if (!name) fail('Type your name.');
    if (!/^[a-z0-9_]{3,20}$/.test(user)) fail('Username: 3 to 20 letters, numbers or _.');
    if (pw.length < 8 || pw.length > 200) fail('Password needs at least 8 characters.');
    await limit('rl:signup:' + ip, 30, 3600);
    const salt = crypto.randomBytes(16).toString('hex');
    const rec = JSON.stringify({ name, salt, hash: await hash(pw, salt) });
    if (await db('SET', 'u:' + user, rec, 'NX') !== 'OK') fail('That username is taken.');
    return { token: await session(user), username: user, name };
  },
  async login(b, ip) {
    const user = String(b.username || '').trim().toLowerCase();
    await limit('rl:login:' + user + ':' + ip, 10, 900);
    const raw = await db('GET', 'u:' + user);
    const u = raw && JSON.parse(raw);
    if (!u || await hash(String(b.password || ''), u.salt) !== u.hash) fail('Wrong username or password.');
    return { token: await session(user), username: user, name: u.name };
  },
  async me(b, ip, user) { return { username: user, name: JSON.parse(await db('GET', 'u:' + user)).name }; },
  async logout(b) { await db('DEL', 's:' + b.token); return true; },

  async save(b, ip, user) {
    const { photo, pts, outline } = b;
    if (typeof photo !== 'string' || !photo.startsWith('data:image/jpeg;base64,') || !pts) fail('Nothing to save.');
    const rec = JSON.stringify({ photo, pts, outline: outline || null });
    if (rec.length > 900000) fail('This photo is too big to save.');
    if (await db('HLEN', 'h:' + user) >= MAX_SAVES) fail('You have ' + MAX_SAVES + ' saved. Delete one first.');
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    await db('HSET', 'h:' + user, id, rec);
    return { id };
  },
  async ids(b, ip, user) { return (await db('HKEYS', 'h:' + user)).sort().reverse(); },
  async get(b, ip, user) {
    const rec = await db('HGET', 'h:' + user, String(b.id));
    return rec ? { id: String(b.id), ...JSON.parse(rec) } : null;
  },
  async delete(b, ip, user) { await db('HDEL', 'h:' + user, String(b.id)); return true; },

  async tip(b, ip, user) {
    const txid = String(b.txid || '').trim();
    if (!COINS.includes(b.coin)) fail('Pick a coin.');
    if (!/^[A-Za-z0-9]{40,100}$/.test(txid)) fail('That doesn’t look like a transaction ID.');
    await limit('rl:tip:' + user, 10, 3600);
    if (!await db('HSETNX', 'tips', txid, JSON.stringify({ user, coin: b.coin, status: 'pending', at: new Date().toISOString() }))) fail('That transaction was already sent in.');
    return true;
  },
  async board() {
    const r = await db('ZRANGE', 'board', 0, 9, 'REV', 'WITHSCORES');
    const out = [];
    for (let i = 0; i < r.length; i += 2) out.push({ username: r[i], eur: Number(r[i + 1]) });
    return out;
  },

  // owner only
  async pending() {
    const r = await db('HGETALL', 'tips');
    const out = [];
    for (let i = 0; i < r.length; i += 2) { const t = JSON.parse(r[i + 1]); if (t.status === 'pending') out.push({ txid: r[i], ...t }); }
    return out;
  },
  async decide(b) {
    const raw = await db('HGET', 'tips', String(b.txid));
    const t = raw && JSON.parse(raw);
    if (!t || t.status !== 'pending') fail('Already handled.');
    const eur = Number(b.eur) || 0;
    if (eur < 0 || eur > 100000) fail('Bad amount.');
    t.status = eur > 0 ? 'confirmed' : 'rejected';
    t.eur = eur;
    await db('HSET', 'tips', String(b.txid), JSON.stringify(t));
    if (eur > 0) await db('ZINCRBY', 'board', eur, t.user);
    return true;
  }
};
const OPEN = ['signup', 'login', 'board', 'online'];
const OWNER = ['pending', 'decide'];

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method !== 'POST') fail('Not allowed.', 405);
    if (!(URL_ && TOKEN) && !REDIS_URL) fail('The database is not connected yet.', 503);
    const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const op = String(b.op);
    if (!Object.prototype.hasOwnProperty.call(ops, op)) fail('Unknown request.');
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    let user = null;
    if (OWNER.includes(op)) {
      await limit('rl:admin:' + ip, 60, 900);
      const key = process.env.ADMIN_KEY || '';
      if (key.length < 12 || b.key !== key) fail('Wrong owner key.', 401);
    } else if (!OPEN.includes(op)) {
      user = /^[a-f0-9]{64}$/.test(b.token || '') && await db('GET', 's:' + b.token);
      if (!user) fail('Please log in again.', 401);
    }
    res.status(200).json({ data: await ops[op](b, ip, user) });
  } catch (e) {
    if (!e.code) console.error(e);
    res.status(e.code || 500).json({ error: e.code ? e.message : 'Something went wrong. Try again.' });
  }
};
