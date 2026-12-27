/**
 * Study Buddy — Aditya × Satyam  (study sync for 2 friends)
 * Zero dependencies. Pure Node.js HTTP + SSE.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
// Mobile-friendly: files repo ke root me hain (phone se GitHub upload aasan rahe)
const PUBLIC = ROOT;
const DENY = new Set([
  'server.js', 'package.json', 'package-lock.json', 'render.yaml', 'Dockerfile',
  'README.md', 'DEPLOY.md', 'MOBILE-DEPLOY.md', 'padhaibuddy.zip', '.gitignore',
  '.dockerignore', 'android', 'data', 'node_modules', '.build', '.git', 'PadhaiBuddy.apk',
]);
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

/* ---------------- storage ---------------- */
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { rooms: {} };
try {
  if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
} catch (e) {
  console.error('db read failed, starting fresh', e.message);
}
if (!db.rooms) db.rooms = {};

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 1));
      fs.renameSync(DB_FILE + '.tmp', DB_FILE);
    } catch (e) {
      console.error('save failed', e.message);
    }
  }, 30);
}

/* ---------------- web push (optional) ---------------- */
let webpush = null;
let vapid = null;
try {
  webpush = require('web-push');
  const file = path.join(DATA_DIR, 'vapid.json');
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    vapid = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else if (fs.existsSync(file)) {
    vapid = JSON.parse(fs.readFileSync(file, 'utf8'));
  } else {
    vapid = webpush.generateVAPIDKeys();
    fs.writeFileSync(file, JSON.stringify(vapid));
  }
  webpush.setVapidDetails(
    'mailto:' + (process.env.VAPID_EMAIL || 'hello@padhaibuddy.app'),
    vapid.publicKey,
    vapid.privateKey
  );
  console.log('Web push ready ✔');
} catch (e) {
  console.warn('Web push OFF (npm install web-push missing): ' + e.message);
}

function sendPush(code, toUser, title, body) {
  if (!webpush) return;
  const room = db.rooms[code];
  if (!room || !room.push || !room.push[toUser]) return;
  const payload = JSON.stringify({ title, body, url: '/' });
  const subs = room.push[toUser].slice();
  subs.forEach((sub) => {
    webpush.sendNotification(sub, payload, { TTL: 3600, urgency: 'high' }).catch((err) => {
      const st = err && err.statusCode;
      console.warn('push failed', st, err && err.message);
      if (st === 404 || st === 410) {
        room.push[toUser] = room.push[toUser].filter((x) => x.endpoint !== sub.endpoint);
        save();
      }
    });
  });
}

/* ---------------- helpers ---------------- */
const uid = (n = 10) => crypto.randomBytes(16).toString('hex').slice(0, n);

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do {
    c = Array.from({ length: 5 }, () => A[Math.floor(Math.random() * A.length)]).join('');
  } while (db.rooms[c]);
  return c;
}

const todayStr = (d = new Date()) => {
  // local date of the server -> we instead trust client "date" strings where needed
  const t = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return t.toISOString().slice(0, 10);
};

const clean = (s, max = 120) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);

function newRoom(nameA, nameB) {
  const code = makeCode();
  db.rooms[code] = {
    code,
    createdAt: Date.now(),
    users: {
      A: { name: clean(nameA, 18) || 'Aditya', emoji: '🦁', bio: '' },
      B: { name: clean(nameB, 18) || 'Satyam', emoji: '🐧', bio: '' },
    },
    tasks: [],
    feed: [],
    messages: [],
    push: { A: [], B: [] },
    seen: { A: Date.now(), B: 0 },
  };
  return db.rooms[code];
}

function addFeed(room, user, type, text) {
  room.feed.unshift({ id: uid(8), user, type, text, at: Date.now() });
  room.feed = room.feed.slice(0, 40);
}

function statsFor(room, user, date) {
  const mine = room.tasks.filter((t) => t.user === user);
  const today = mine.filter((t) => t.date === date);
  const doneToday = today.filter((t) => t.done).length;
  const doneAll = mine.filter((t) => t.done).length;
  // streak: consecutive days (going back from date) having >=1 done task
  const doneDates = new Set(mine.filter((t) => t.done).map((t) => t.date));
  let streak = 0;
  const d = new Date(date + 'T00:00:00');
  while (doneDates.has(todayStr(d))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }
  return {
    todayTotal: today.length,
    todayDone: doneToday,
    doneAll,
    totalAll: mine.length,
    streak,
    percent: today.length ? Math.round((doneToday / today.length) * 100) : 0,
    studying: today.find((t) => !t.done) || null,
  };
}

function migrate(room) {
  if (!room.messages) room.messages = [];
  if (!room.push) room.push = { A: [], B: [] };
  if (!room.seen) room.seen = { A: 0, B: 0 };
  ['A', 'B'].forEach((u) => {
    if (!room.users[u]) room.users[u] = { name: u === 'A' ? 'Aditya' : 'Satyam', emoji: u === 'A' ? '🦁' : '🐧', bio: '' };
    if (typeof room.users[u].bio !== 'string') room.users[u].bio = '';
  });
  (room.tasks || []).forEach((t) => { if (typeof t.revising !== 'boolean') t.revising = false; });
  return room;
}

function publicState(room, forUser, date) {
  migrate(room);
  const other = forUser === 'A' ? 'B' : 'A';
  if (!room.seen) room.seen = { A: 0, B: 0 };
  room.seen[forUser] = Date.now();
  return {
    seen: room.seen,
    pushOn: !!webpush,
    code: room.code,
    now: Date.now(),
    date,
    users: room.users,
    tasks: room.tasks.slice(-600),   // saare missions (date ke hisaab se hide nahi hote)
    feed: room.feed.slice(0, 20),
    messages: (room.messages || []).slice(-80),
    stats: {
      me: statsFor(room, forUser, date),
      them: statsFor(room, other, date),
    },
  };
}

/* ---------------- SSE ---------------- */
const clients = new Map(); // res -> {code, userId, date}

function broadcast(code) {
  for (const [res, meta] of clients) {
    if (meta.code !== code) continue;
    const room = db.rooms[code];
    if (!room) continue;
    const payload = `event: state\ndata: ${JSON.stringify(publicState(room, meta.userId, meta.date))}\n\n`;
    try { res.write(payload); } catch (_) { clients.delete(res); }
  }
}

setInterval(() => {
  const touched = new Set();
  for (const [res, meta] of clients) {
    try { res.write(': ping\n\n'); } catch (_) { clients.delete(res); continue; }
    const room = db.rooms[meta.code];
    if (room) {
      if (!room.seen) room.seen = { A: 0, B: 0 };
      room.seen[meta.userId] = Date.now();
      touched.add(meta.code);
    }
  }
  touched.forEach((c) => broadcast(c));
}, 25000).unref();

/* ---------------- http ---------------- */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (_) { resolve({}); }
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath.split('?')[0]);
  if (p === '/') p = '/index.html';
  const first = p.split('/').filter(Boolean)[0] || '';
  if (DENY.has(first)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  const file = path.join(PUBLIC, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('no'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  /* ---- SSE stream ---- */
  if (p === '/api/stream') {
    const code = (url.searchParams.get('code') || '').toUpperCase();
    const userId = url.searchParams.get('userId') === 'B' ? 'B' : 'A';
    const date = url.searchParams.get('date') || todayStr();
    const room = db.rooms[code];
    if (!room) return json(res, 404, { error: 'room not found' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 2000\n\n');
    res.write(`event: state\ndata: ${JSON.stringify(publicState(room, userId, date))}\n\n`);
    clients.set(res, { code, userId, date });
    req.on('close', () => clients.delete(res));
    return;
  }

  /* ---- create room ---- */
  if (p === '/api/room' && req.method === 'POST') {
    const b = await readBody(req);
    const room = newRoom(b.name, b.friendName);
    addFeed(room, 'A', 'join', `${room.users.A.name} ne room banaya 🎉`);
    save();
    return json(res, 200, { code: room.code, userId: 'A' });
  }

  /* ---- join room ---- */
  if (p === '/api/join' && req.method === 'POST') {
    const b = await readBody(req);
    const code = clean(b.code, 6).toUpperCase();
    const room = db.rooms[code];
    if (!room) return json(res, 404, { error: 'Code galat hai. Dobara check karo.' });
    const name = clean(b.name, 18);
    migrate(room);
    if (name) room.users.B.name = name;
    if (b.friendName) room.users.A.name = clean(b.friendName, 18);
    addFeed(room, 'B', 'join', `${room.users.B.name} room me aa gaya 🎉`);
    sendPush(room.code, 'A', '🎉 Dost aa gaya!', `${room.users.B.name} tumhare room me join kar gaya hai.`);
    save();
    broadcast(code);
    return json(res, 200, { code, userId: 'B' });
  }

  /* ---- push: public key ---- */
  if (p === '/api/push/key') {
    return json(res, 200, { publicKey: vapid ? vapid.publicKey : null, enabled: !!webpush });
  }

  /* ---- push: subscribe ---- */
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    if (!room.push) room.push = { A: [], B: [] };
    const sub = b.subscription;
    if (!sub || !sub.endpoint) return json(res, 400, { error: 'bad subscription' });
    const list = room.push[me].filter((x) => x.endpoint !== sub.endpoint);
    list.push({ endpoint: sub.endpoint, keys: sub.keys, at: Date.now() });
    room.push[me] = list.slice(-5);
    save();
    return json(res, 200, { ok: true, count: room.push[me].length });
  }

  /* ---- push: test ---- */
  if (p === '/api/push/test' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    const other = me === 'A' ? 'B' : 'A';
    sendPush(room.code, me, '🔔 Test notification', 'Sab sahi chal raha hai! Ab dost ki padhai ka alert bhi aayega.');
    return json(res, 200, { ok: true, other });
  }

  /* ---- backup export ---- */
  if (p === '/api/export') {
    const code = (url.searchParams.get('code') || '').toUpperCase();
    const room = db.rooms[code];
    if (!room) return json(res, 404, { error: 'room not found' });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="padhaibuddy-${code}-${todayStr()}.json"`,
    });
    return res.end(JSON.stringify({ exportedAt: new Date().toISOString(), room }, null, 2));
  }

  /* ---- backup import ---- */
  if (p === '/api/import' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const src = (b.data && b.data.room) || b.data;
    if (!src || !Array.isArray(src.tasks)) return json(res, 400, { error: 'Backup file galat hai' });
    const have = new Set(room.tasks.map((t) => t.id));
    let added = 0;
    src.tasks.forEach((t) => {
      if (!t || !t.id || have.has(t.id)) return;
      room.tasks.push({
        id: t.id, user: t.user === 'B' ? 'B' : 'A',
        title: clean(t.title, 90), subject: clean(t.subject, 24) || 'General',
        date: clean(t.date, 10), done: !!t.done, createdAt: t.createdAt || Date.now(), doneAt: t.doneAt || null,
      });
      have.add(t.id);
      added++;
    });
    if (Array.isArray(src.feed)) {
      const fhave = new Set(room.feed.map((f) => f.id));
      src.feed.forEach((f) => { if (f && f.id && !fhave.has(f.id)) room.feed.push(f); });
      room.feed.sort((a, b2) => b2.at - a.at);
      room.feed = room.feed.slice(0, 40);
    }
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true, added });
  }

  /* ---- room restore (server reset ke baad phone se data wapas) ---- */
  if (p === '/api/restore' && req.method === 'POST') {
    const b = await readBody(req);
    const code = clean(b.code, 8).toUpperCase();
    const snap = b.snapshot || {};
    if (!/^[A-Z0-9]{4,8}$/.test(code)) return json(res, 400, { error: 'bad code' });
    const me = b.userId === 'B' ? 'B' : 'A';

    let room = db.rooms[code];
    const created = !room;
    if (!room) {
      room = {
        code,
        createdAt: Date.now(),
        users: {
          A: { name: clean(snap.users && snap.users.A && snap.users.A.name, 18) || 'Aditya',
               emoji: clean(snap.users && snap.users.A && snap.users.A.emoji, 4) || '🦁' },
          B: { name: clean(snap.users && snap.users.B && snap.users.B.name, 18) || 'Satyam',
               emoji: clean(snap.users && snap.users.B && snap.users.B.emoji, 4) || '🐧' },
        },
        tasks: [], feed: [], push: { A: [], B: [] }, seen: { A: 0, B: 0 },
      };
      db.rooms[code] = room;
    }

    const have = new Set(room.tasks.map((t) => t.id));
    let added = 0;
    (Array.isArray(snap.tasks) ? snap.tasks : []).forEach((t) => {
      if (!t || !t.id || have.has(t.id)) return;
      room.tasks.push({
        id: clean(t.id, 16),
        user: t.user === 'B' ? 'B' : 'A',
        title: clean(t.title, 90),
        subject: clean(t.subject, 24) || 'General',
        date: clean(t.date, 10),
        done: !!t.done,
        createdAt: Number(t.createdAt) || Date.now(),
        doneAt: t.doneAt ? Number(t.doneAt) : null,
      });
      have.add(t.id);
      added++;
    });

    if (Array.isArray(snap.feed)) {
      const fhave = new Set(room.feed.map((f) => f.id));
      snap.feed.forEach((f) => { if (f && f.id && !fhave.has(f.id)) room.feed.push(f); });
      room.feed.sort((a, b2) => b2.at - a.at);
      room.feed = room.feed.slice(0, 40);
    }

    if (added > 0 || created) {
      addFeed(room, me, 'restore', `${room.users[me].name} ka data backup se restore hua ♻️ (${added} mission)`);
    }
    save();
    broadcast(code);
    return json(res, 200, { ok: true, created, added });
  }

  /* ---- state ---- */
  if (p === '/api/state') {
    const code = (url.searchParams.get('code') || '').toUpperCase();
    const userId = url.searchParams.get('userId') === 'B' ? 'B' : 'A';
    const date = url.searchParams.get('date') || todayStr();
    const room = db.rooms[code];
    if (!room) return json(res, 404, { error: 'room not found' });
    return json(res, 200, publicState(room, userId, date));
  }

  /* ---- profile / names / emoji ---- */
  if (p === '/api/profile' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    if (b.name) room.users[me].name = clean(b.name, 18);
    if (b.emoji) room.users[me].emoji = clean(b.emoji, 4);
    if (typeof b.bio === 'string') room.users[me].bio = clean(b.bio, 80);
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true });
  }

  /* ---- add task ---- */
  if (p === '/api/task' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    const title = clean(b.title, 90);
    if (!title) return json(res, 400, { error: 'Kuch likho to sahi 😅' });
    const task = {
      id: uid(12),
      user: me,
      title,
      subject: clean(b.subject, 24) || 'General',
      date: clean(b.date, 10) || todayStr(),
      done: false,
      createdAt: Date.now(),
      doneAt: null,
    };
    room.tasks.push(task);
    addFeed(room, me, 'add', `${room.users[me].name} ne naya mission set kiya: ${task.title}`);
    const other = me === 'A' ? 'B' : 'A';
    sendPush(room.code, other, `📌 ${room.users[me].name} ka naya mission`,
      `${task.title} (${task.subject}) — abhi padhne wala hai!`);
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true, task });
  }

  /* ---- toggle task (tick) ---- */
  if (p === '/api/task/toggle' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    const task = room.tasks.find((t) => t.id === clean(b.taskId, 16));
    if (!task) return json(res, 404, { error: 'task not found' });
    if (task.user !== me) return json(res, 403, { error: 'Dost ka task tick nahi kar sakte 😄' });
    task.done = !!b.done;
    task.doneAt = task.done ? Date.now() : null;
    addFeed(
      room,
      me,
      task.done ? 'done' : 'undo',
      task.done
        ? `${room.users[me].name} ne complete kiya: ${task.title} ✅`
        : `${room.users[me].name} ne un-tick kiya: ${task.title}`
    );
    if (task.done) {
      const otherU = me === 'A' ? 'B' : 'A';
      sendPush(room.code, otherU, `🎉 ${room.users[me].name} ne complete kar liya!`,
        `${task.title} (${task.subject}) — ab tumhari baari 💪`);
    }
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true, task });
  }

  /* ---- delete task ---- */
  if (p === '/api/task/delete' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    const i = room.tasks.findIndex((t) => t.id === clean(b.taskId, 16) && t.user === me);
    if (i === -1) return json(res, 404, { error: 'task not found' });
    room.tasks.splice(i, 1);
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true });
  }

  /* ---- chat ---- */
  if (p === '/api/chat' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    migrate(room);
    const me = b.userId === 'B' ? 'B' : 'A';
    const text = clean(b.text, 300);
    if (!text) return json(res, 400, { error: 'kuch likho' });
    const msg = { id: uid(10), user: me, text, at: Date.now() };
    room.messages.push(msg);
    room.messages = room.messages.slice(-200);
    const other = me === 'A' ? 'B' : 'A';
    sendPush(room.code, other, `💬 ${room.users[me].name}`, text.length > 90 ? text.slice(0, 90) + '…' : text);
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true, message: msg });
  }

  /* ---- revision mode (chapter complete ke baad revision) ---- */
  if (p === '/api/task/revise' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    const task = room.tasks.find((t) => t.id === clean(b.taskId, 16));
    if (!task) return json(res, 404, { error: 'task not found' });
    if (task.user !== me) return json(res, 403, { error: 'Dost ka mission tum nahi badal sakte 😄' });
    task.revising = !!b.revising;
    task.revisedAt = task.revising ? Date.now() : null;
    // ek time pe ek hi revision
    if (task.revising) {
      room.tasks.forEach((t) => { if (t !== task && t.user === me && t.revising) { t.revising = false; t.revisedAt = null; } });
    }
    const other = me === 'A' ? 'B' : 'A';
    if (task.revising) {
      addFeed(room, me, 'revise', `${room.users[me].name} revision kar raha hai: ${task.title} 🔁`);
      sendPush(room.code, other, `🔁 ${room.users[me].name} revision kar raha hai`, `${task.title} (${task.subject})`);
    } else {
      addFeed(room, me, 'todo', `${room.users[me].name} ne revision rok diya: ${task.title}`);
    }
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true, task });
  }

  /* ---- nudge (poke your friend) ---- */
  if (p === '/api/nudge' && req.method === 'POST') {
    const b = await readBody(req);
    const room = db.rooms[clean(b.code, 6).toUpperCase()];
    if (!room) return json(res, 404, { error: 'room not found' });
    const me = b.userId === 'B' ? 'B' : 'A';
    addFeed(room, me, 'nudge', `${room.users[me].name} ne dost ko jhatka diya: "Padh le bhai! 📚"`);
    const otherN = me === 'A' ? 'B' : 'A';
    sendPush(room.code, otherN, `📣 ${room.users[me].name} ka jhatka`, 'Padh le bhai! 📚 Aaj ka mission baaki hai.');
    save();
    broadcast(room.code);
    return json(res, 200, { ok: true });
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'unknown endpoint' });

  return serveStatic(req, res, req.url);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Study Buddy chal raha hai → http://0.0.0.0:${PORT}`);
});
