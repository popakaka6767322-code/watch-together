// watch-together: rooms with one synced video and a chat.
// No dependencies: Server-Sent Events push room state, POST requests change it,
// yt-dlp finds the video file behind a page link.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.PROXY_SECRET || crypto.randomBytes(32).toString('hex');
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1'; // local testing only
const read = (f) => fs.readFileSync(path.join(__dirname, 'public', f));
const INDEX = read('index.html'), ADMIN = read('admin.html'), RULES = read('rules.html').toString();
const ADMIN_KEY = process.env.ADMIN_KEY; // opens /admin; without it the page does not exist
const STATIC = {
  '/manifest.webmanifest': ['application/manifest+json', read('manifest.webmanifest')],
  '/icon-192.png': ['image/png', read('icon-192.png')],
  '/icon-512.png': ['image/png', read('icon-512.png')],
  // lets Android open invite links in the app (App Links); fingerprint of the APK signing key
  '/.well-known/assetlinks.json': ['application/json', read('.well-known/assetlinks.json')],
};
// Single-file formats only, so no ffmpeg merge is needed: progressive mp4 first, then HLS.
const FORMAT = 'best[ext=mp4][vcodec!=none][acodec!=none][protocol^=http]/best[vcodec!=none][acodec!=none][protocol*=m3u8]/best[vcodec!=none][acodec!=none]/best';

// shortcut: rooms live in this process (rooms.json carries them over a restart); move to Redis to run several instances.
const rooms = new Map();

// --- private network guard: links come from users, so never fetch internal addresses ---
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 127], ['fc00::', 7], ['fe80::', 10]]) blocked.addSubnet(a, p, 'ipv6');

function isPrivate(ip) {
  if (ALLOW_PRIVATE) return false;
  ip = ip.replace(/^::ffff:/i, '');
  return blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');
}

// Used as the `lookup` of every outgoing request, so a redirect or DNS trick cannot reach inside.
function safeLookup(host, opts, cb) {
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isPrivate(a.address))) return cb(new Error('private address'));
    opts.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family);
  });
}

function checkUrl(u) {
  let url;
  try { url = new URL(u); } catch { throw new Error('Это не ссылка'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Нужна ссылка http(s)');
  return new Promise((ok, fail) => safeLookup(url.hostname, {}, (e) => (e ? fail(new Error('Адрес недоступен')) : ok(url.href))));
}

// --- signed proxy links: the proxy only fetches what this server resolved itself ---
const sign = (d) => crypto.createHmac('sha256', SECRET).update(d).digest('base64url');
function proxied(u, headers) {
  const d = Buffer.from(JSON.stringify({ u, h: headers || {} })).toString('base64url');
  return `/p?d=${d}&s=${sign(d)}`;
}
function unsign(d, s) {
  const want = Buffer.from(sign(d || ''));
  const got = Buffer.from(String(s || ''));
  if (!d || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return JSON.parse(Buffer.from(d, 'base64url'));
}

// Point every URI in an HLS playlist back at the proxy, with the same headers.
function rewritePlaylist(text, base, headers) {
  const abs = (u) => proxied(new URL(u, base).href, headers);
  return text.split('\n').map((line) => {
    const l = line.trim();
    if (!l) return line;
    if (l.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${abs(u)}"`);
    return abs(l);
  }).join('\n');
}

function upstream(u, headers, hops = 0) {
  return new Promise((ok, fail) => {
    const lib = u.startsWith('https:') ? https : http;
    const req = lib.get(u, { headers, lookup: safeLookup, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) {
        res.resume();
        return upstream(new URL(res.headers.location, u).href, headers, hops + 1).then(ok, fail);
      }
      res.finalUrl = u;
      ok(res);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', fail);
  });
}

async function proxy(req, res, q) {
  const t = unsign(q.get('d'), q.get('s'));
  if (!t) return send(res, 403, 'bad signature');
  const headers = { ...t.h };
  if (req.headers.range) headers.Range = req.headers.range;
  let up;
  try { up = await upstream(t.u, headers); } catch { return send(res, 502, 'upstream failed'); }
  const type = up.headers['content-type'] || '';
  if (/mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(up.finalUrl)) {
    let body = '';
    up.setEncoding('utf8');
    for await (const c of up) { body += c; if (body.length > 5e6) return send(res, 502, 'playlist too big'); }
    res.writeHead(up.statusCode, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' });
    return res.end(rewritePlaylist(body, up.finalUrl, t.h));
  }
  const out = {};
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (up.headers[k]) out[k] = up.headers[k];
  res.writeHead(up.statusCode, out);
  up.pipe(res);
  res.on('close', () => up.destroy());
}

// --- what kind of video it is: decides who may see it and whether it may pass through this server ---
// Open rooms play only services that take pirated uploads down themselves; anything else is for one's own company.
const OPEN_KINDS = ['youtube', 'rutube', 'vk'], OPEN_HOSTS = ['youtube.com', 'youtu.be', 'rutube.ru', 'vk.com', 'vk.ru', 'vkvideo.ru'];
const RELAYED = ['rutube', 'vk', 'drive']; // other sites' video never goes through us: the viewer's own player fetches it or it does not play
const OPEN_ONLY = 'В открытой комнате можно смотреть только YouTube, Rutube и VK Видео.';
// By yt-dlp's extractor, not by the link: a redirect on vk.com to some other site must not pass as VK.
const kindOf = (extractor) => (/^(youtube|rutube|vk|googledrive)/i.exec(extractor || '') || ['other'])[0].toLowerCase().replace('googledrive', 'drive');
function hostIn(url, list) {
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  return list.some((x) => host === x || host.endsWith('.' + x));
}

// --- yt-dlp: page link -> playable file ---
function resolve(url) {
  return new Promise((ok, fail) => {
    execFile('yt-dlp', ['-J', '--no-playlist', '--no-warnings', '--js-runtimes', 'node', '--extractor-args', 'generic:impersonate', '-f', FORMAT, '--', url],
      { timeout: 90000, maxBuffer: 50 * 1024 * 1024 }, (err, out, stderr) => {
        if (err) {
          // yt-dlp's last ERROR line says why (unsupported site, blocked, login needed): show it.
          const why = String(stderr).trim().split('\n').filter((l) => l.startsWith('ERROR')).pop() || (err.killed ? 'timeout' : err.message);
          console.error('yt-dlp failed:', url, why);
          return fail(new Error('Не нашёл видео на этой странице. ' + why.slice(0, 300)));
        }
        const info = JSON.parse(out);
        if (!info.url) return fail(new Error('Не нашёл видео на этой странице'));
        const hls = /m3u8/.test(info.protocol || '') || /\.m3u8(\?|$)/.test(info.url);
        const kind = kindOf(info.extractor_key);
        ok({ title: info.title || url, page: url, kind, direct: info.url, proxied: RELAYED.includes(kind) ? proxied(info.url, info.http_headers) : null, hls });
      });
  });
}

// --- YouTube: played by its official embedded player, not downloaded ---
function youtubeId(link) {
  let u;
  try { u = new URL(link); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  const id = host === 'youtu.be' ? u.pathname.slice(1)
    : host === 'youtube.com' ? u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/) || [])[1]
    : null;
  return /^[\w-]{11}$/.test(id || '') ? id : null;
}

// --- Google Drive: a file's id, whatever the shape of the link ---
function driveId(link) {
  let u;
  try { u = new URL(link); } catch { return null; }
  if (u.hostname !== 'drive.google.com') return null;
  const id = (u.pathname.match(/^\/file\/(?:u\/\d+\/)?d\/([^/]+)/) || [])[1] || (/^\/(open|uc)$/.test(u.pathname) ? u.searchParams.get('id') : null);
  return /^[\w-]{15,100}$/.test(id || '') ? id : null;
}

async function youtube(id) {
  // oEmbed gives the title and says whether the owner allows embedding.
  const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`,
    { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (r && r.status === 401) throw new Error('Автор запретил смотреть это видео вне YouTube');
  if (r && (r.status === 404 || r.status === 400)) throw new Error('Видео на YouTube не найдено');
  const title = r && r.ok ? (await r.json().catch(() => ({}))).title : null;
  return { youtube: id, kind: 'youtube', title: title || 'YouTube', page: `https://www.youtube.com/watch?v=${id}` };
}

// --- what must survive a restart: friends, server-wide bans, blocked sites, reports, daily totals ---
// People are kept by pid (a hash), never by their secret device id.
// shortcut: one JSON file rewritten on every change; move to SQLite past a few thousand people.
const dataFile = (name) => process.env.DATA_DIR && path.join(process.env.DATA_DIR, name);
function loadData(name) {
  const file = dataFile(name);
  if (!file || !fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.error(`${name} is damaged, kept as ${name}.bad`, e);
    fs.renameSync(file, file + '.bad');
    return {};
  }
}
function saveData(name, text) {
  const file = dataFile(name);
  if (!file) return;
  try { // write aside, then swap, so a crash cannot leave half a file; only this user may read it
    fs.writeFileSync(file + '.tmp', text, { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  } catch (e) { console.error(`cannot save ${name}`, e); }
}
const db = { users: {}, banned: {}, sites: [], reports: [], stats: {}, contact: '', videos: [], ...loadData('db.json') };
const save = () => saveData('db.json', JSON.stringify(db));
const isBanned = (dev) => !!db.banned[pidOf(dev)];
const BANNED = 'Вас заблокировал администратор';
const isPid = (id) => /^[0-9a-f]{10}$/.test(id || '');
const userOf = (pid, name) => {
  const u = db.users[pid] || (db.users[pid] = { name: 'Гость', friends: [], asks: [] });
  if (name) u.name = name;
  return u;
};
const areFriends = (a, b) => !!db.users[a] && db.users[a].friends.includes(b);
const siteBlocked = (url) => hostIn(url, db.sites);
// One video whatever its link looks like, so a block is not dodged by copying the link another way.
// shortcut: the same film uploaded again is a new video; only comparing the content would catch that.
function videoKey(url) {
  const yt = youtubeId(url), drive = driveId(url);
  if (yt || drive) return yt ? 'youtube:' + yt : 'drive:' + drive;
  try { const u = new URL(url); return u.hostname.replace(/^(www|m)\./, '') + u.pathname.replace(/\/+$/, '') + u.search; } catch { return null; }
}
const videoBlocked = (url) => { const k = videoKey(url); return !!k && db.videos.some((v) => v.key === k); };
function count(what) { // totals per day only: no names, rooms or titles
  const day = new Date().toISOString().slice(0, 10), d = db.stats[day] || (db.stats[day] = {});
  d[what] = (d[what] || 0) + 1;
  for (const old of Object.keys(db.stats).sort().slice(0, -60)) delete db.stats[old];
  save();
}

// --- rooms: anyone may create one; open ones are listed in the lobby ---
// A device is a random id kept in the browser (localStorage.dev); it is never shown to others,
// only its hash (pid). Owner rights, votes, kicks and limits hang on it.
// The Android app sends a longer id made from the phone's own code for this app, so clearing the app's
// data or reinstalling does not shake off a ban (or lose friends). A browser has nothing like that, so
// open rooms are listed and made only in the app.
// shortcut: a hand-made client can send any id; signing in with an account is the upgrade if people do it.
const MAX_ROOMS = 50, MAX_PER_IP = 10, REPORTS_TO_HIDE = 3;
// An empty room waits this long before it is deleted: a reload, a dropped network or a phone
// switching apps must not kill it.
const EMPTY_MS = Number(process.env.EMPTY_MS) || 120e3;
// Voice chat: browsers talk to each other directly (WebRTC); the server only passes their offers along.
// Phones behind mobile NAT need a relay: coturn on this host (install.sh), with short-lived passwords.
const MAX_VOICE = 8; // everyone sends to everyone, so a call this size is the most a phone uplink carries well
const TURN_SECRET = process.env.TURN_SECRET, TURN_HOST = process.env.TURN_HOST;
function iceServers(pid) {
  const list = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (!TURN_SECRET || !TURN_HOST) return list;
  const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${pid}`; // coturn's use-auth-secret scheme
  const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  list.push({ urls: [`turn:${TURN_HOST}:3478?transport=udp`, `turn:${TURN_HOST}:3478?transport=tcp`], username, credential });
  return list;
}
const EMOJI = ['😂', '🔥', '❤️', '😱', '👏', '❄️'];
// Who may enter: anyone (and listed), the owner's friends, anyone with the link, or nobody new.
const ACCESS = ['open', 'friends', 'link', 'locked'];
const REASONS = ['Спам', 'Оскорбления', '18+', 'Авторские права', 'Другое'];
const pidOf = (dev) => crypto.createHash('sha256').update('wt:' + dev).digest('hex').slice(0, 10);
const devOf = (body) => (/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(body.dev || '') ? body.dev : null);
const isApp = (dev) => !!dev && dev.length === 64;
const APP_ONLY = 'Открытые комнаты работают в приложении «Вместе» для Android';

// shortcut: a short list of Russian/English swear roots, so some slip through and rare clean words get starred;
// a maintained word list is the upgrade if public rooms grow.
const SWEAR = /(?<![а-яёa-z])(?:(?:на|по|ни|о|от|за|до|вы|у|при|раз|из|съ|въ)?(?:ху[йеёяию]|еб|ёб)[а-яё]*|бля[а-яё]*)|[а-яё]*(?:пизд|пидор|пидар|мудак|мудил|залуп|гандон|шлюх)[а-яё]*|(?<![a-z])(?:fuck|shit|bitch)[a-z]*/giu;
const censor = (s) => s.replace(SWEAR, (w) => w[0] + '*'.repeat(w.length - 1));
const clean = (s, n) => censor(String(s || '').replace(/\s+/g, ' ').trim().slice(0, n));

const reap = (id) => setTimeout(() => { const r = rooms.get(id); if (r && !r.clients.size) rooms.delete(id); }, EMPTY_MS).unref();
const json = (res, data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
const fail = (code, msg) => Object.assign(new Error(msg), { code });

const newRoom = (fields) => ({
  name: 'Комната', access: 'open', remote: 'all', wait: true, owner: null, ip: '',
  video: null, playing: false, time: 0, at: Date.now(), v: 0,
  chat: [], clients: new Set(), queue: [], qid: 0, banned: new Set(), reports: new Set(), last: new Map(),
  members: new Set(), // let in already: a restricted room still takes them back after a network drop
  waiting: new Map(), // whose video is loading: pid -> { name, timer }; the room stands still meanwhile
  noWait: new Map(), // whom the room does not stop for now: pid -> until when
  ...fields,
});

// --- rooms over a restart (an update, a crash): saved every few seconds and on shutdown ---
// The file holds secret device ids: they are what makes the owner the owner.
let savedRooms = '';
function saveRooms() {
  const list = [...rooms].map(([id, r]) => {
    const { clients, last, waiting, noWait, busy, ...keep } = r;
    return [id, { ...keep, banned: [...r.banned], reports: [...r.reports], members: [...r.members], queue: r.queue.map((q) => ({ ...q, votes: [...q.votes] })),
      ...(waiting.size && { time: now(r), at: Date.now() }) }];
  });
  const text = JSON.stringify(list);
  if (text === savedRooms && !list.some(([, r]) => r.playing)) return; // a playing room moves on by the clock: keep the file's own time fresh
  savedRooms = text;
  saveData('rooms.json', JSON.stringify({ at: Date.now(), list }));
}
function restoreRooms({ at, list = [] }) {
  for (const [id, r] of list) {
    if (r.playing && Date.now() - at > 60e3) Object.assign(r, { playing: false, time: r.time + (at - r.at) / 1000 }); // long gone: nobody kept watching
    if (r.access === 'open' && r.video && !OPEN_KINDS.includes(r.video.kind)) r.access = 'link'; // saved by an older version
    rooms.set(id, newRoom({ ...r, banned: new Set(r.banned), reports: new Set(r.reports), members: new Set(r.members), queue: r.queue.map((q) => ({ ...q, votes: new Set(q.votes) })) }));
    reap(id); // people have the usual time to come back
  }
}

function create(body, ip, res) {
  const dev = devOf(body);
  if (!dev) return send(res, 400, 'Обновите страницу');
  if (isBanned(dev)) return send(res, 403, BANNED);
  const all = [...rooms.values()];
  const [mineId, mine] = [...rooms].find(([, r]) => r.owner === dev) || [];
  if (mine) { // one room per device; the client may go there instead
    res.writeHead(409, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ room: mineId, error: `У вас уже есть комната «${mine.name}». Зайдите в неё или закройте её через «⋯», чтобы создать новую.` }));
  }
  if (rooms.size >= MAX_ROOMS || all.filter((r) => r.ip === ip).length >= MAX_PER_IP) return send(res, 429, 'Сервер переполнен, попробуйте позже');
  const id = crypto.randomBytes(6).toString('hex');
  const access = ACCESS.includes(body.access) ? body.access : 'open';
  rooms.set(id, newRoom({ name: clean(body.name, 40) || 'Комната', access: access === 'open' && !isApp(dev) ? 'link' : access, owner: dev, ip }));
  count('rooms');
  reap(id);
  json(res, { room: id });
}

// Why this device may not be in the room, or null if it may.
function refusal(r, dev) {
  if (isBanned(dev)) return BANNED;
  if (r.banned.has(dev)) return 'Вас удалили из этой комнаты';
  if (dev === r.owner || r.members.has(dev) || r.access === 'open' || r.access === 'link') return null;
  if (r.access === 'friends') return areFriends(pidOf(r.owner), pidOf(dev)) ? null : 'Хозяин пускает только своих друзей';
  return 'Хозяин закрыл вход: новых людей комната не принимает';
}
function closeRoom(id, text) {
  const r = rooms.get(id);
  if (!r) return;
  broadcast(r, 'closed', { text });
  for (const c of r.clients) c.end();
  rooms.delete(id);
}
const now = (r) => (r.playing && !r.waiting.size ? r.time + (Date.now() - r.at) / 1000 : r.time);

// --- "wait for everyone": someone's video is loading, so the whole room stands still until it has loaded ---
// Not for long and not again and again, or one bad connection would spoil the film for all.
const WAIT_MS = Number(process.env.WAIT_MS) || 15e3;
function waitFor(r, pid, name) {
  if (!r.wait || !r.video || !r.playing || r.waiting.has(pid) || (r.noWait.get(pid) || 0) > Date.now() || people(r).length < 2) return;
  Object.assign(r, { time: now(r), at: Date.now() });
  const timer = setTimeout(() => { doneWaiting(r, pid); r.noWait.set(pid, Date.now() + WAIT_MS * 8); }, WAIT_MS).unref(); // did not make it: go on without them
  r.waiting.set(pid, { name, timer });
  broadcast(r, 'state', state(r));
}
function doneWaiting(r, pid) {
  const w = r.waiting.get(pid);
  if (!w) return;
  clearTimeout(w.timer);
  r.waiting.delete(pid);
  r.noWait.set(pid, Date.now() + WAIT_MS * 2);
  if (!r.waiting.size) r.at = Date.now(); // go on from where the room stopped
  broadcast(r, 'state', state(r));
}
function stopWaiting(r) { // a new video, or someone pressed play: nobody is waited for any more
  for (const w of r.waiting.values()) clearTimeout(w.timer);
  r.waiting.clear();
}
const ownerHere = (r) => [...r.clients].some((c) => c.dev === r.owner);
const people = (r) => {
  const m = new Map();
  for (const c of r.clients) m.set(c.pid, { id: c.pid, name: c.name, voice: !!c.voice || !!(m.get(c.pid) || {}).voice });
  return [...m.values()];
};
const inVoice = (r) => new Set([...r.clients].filter((c) => c.voice).map((c) => c.pid));
const state = (r) => ({
  name: r.name, access: r.access, remote: r.remote, owner: pidOf(r.owner), ownerHere: ownerHere(r),
  wait: r.wait, waiting: [...r.waiting].map(([id, w]) => ({ id, name: w.name })),
  video: r.video, playing: r.playing && !r.waiting.size, time: now(r), viewers: people(r).length, people: people(r),
});
const votes = (q) => q.votes.size;
const queueView = (r) => [...r.queue].sort((a, b) => votes(b) - votes(a) || a.id - b.id)
  .map((q) => ({ id: q.id, title: q.title, url: q.url, site: q.site, by: q.by, author: pidOf(q.dev), votes: [...q.votes].map(pidOf) }));
function broadcast(r, event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of r.clients) if (!c.writableEnded) c.write(msg); // a write after end would crash the server
}
const say = (r, text) => { const m = { name: '🎬', text }; r.chat.push(m); if (r.chat.length > 100) r.chat.shift(); broadcast(r, 'chat', [m]); };

function events(req, res, id, q) {
  const r = rooms.get(id), dev = devOf({ dev: q.get('dev') });
  if (!r) return send(res, 404, 'Комната не найдена');
  if (!dev) return send(res, 400, 'Обновите страницу');
  const no = refusal(r, dev);
  if (no) return send(res, 403, no);
  r.members.add(dev);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  Object.assign(res, { dev, pid: pidOf(dev), name: clean(q.get('name'), 30) || 'Гость' });
  if (db.users[res.pid] && db.users[res.pid].name !== res.name) { userOf(res.pid, res.name); save(); } // friends see the current name
  r.clients.add(res);
  res.write(`event: me\ndata: ${JSON.stringify({ id: res.pid, owner: dev === r.owner, ice: iceServers(res.pid) })}\n\n`);
  res.write(`event: chat\ndata: ${JSON.stringify(r.chat)}\n\n`);
  res.write(`event: queue\ndata: ${JSON.stringify(queueView(r))}\n\n`);
  broadcast(r, 'state', state(r));
  res.on('error', () => {}); // a viewer's broken connection must not take the server down
  const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 25000); // keeps proxies from closing the stream
  req.on('close', () => {
    clearInterval(ping);
    r.clients.delete(res);
    if (rooms.get(id) !== r) return;
    if (![...r.clients].some((c) => c.pid === res.pid)) doneWaiting(r, res.pid);
    broadcast(r, 'state', state(r));
    if (!r.clients.size) reap(id);
  });
}

// Puts a video into the room: a YouTube id, a "site" page (sync only) or whatever yt-dlp finds.
// A Drive file opens in Google's own player on every phone, like any site; "relay" asks for the old way,
// through this server: browsers have no built-in site player, and the owner may switch if Google's one fails.
async function loadInto(r, url, site, relay) {
  let video;
  const drive = driveId(url);
  if (videoBlocked(url)) throw fail(403, 'Это видео заблокировано администратором');
  if (siteBlocked(url)) throw fail(403, 'Этот сайт заблокирован администратором');
  if (r.access === 'open' && (site || !hostIn(url, OPEN_HOSTS))) throw fail(409, OPEN_ONLY);
  if (drive && !relay) {
    const key = new URL(url).searchParams.get('resourcekey'); // older files do not open without it
    const page = `https://drive.google.com/file/d/${drive}/preview${key ? '?resourcekey=' + encodeURIComponent(key) : ''}`;
    video = { site: page, page, title: 'Видео с Google Диска', kind: 'drive' };
  } else if (site && !drive) { // "any site" mode: everyone opens the page in the app; the server only keeps the room in sync
    let host;
    try { host = new URL(url).hostname; } catch {}
    if (!host || !/^https?:/i.test(url) || url.length > 2000) throw fail(400, 'Нужна ссылка на страницу, начиная с https://');
    video = { site: url, page: url, title: host, kind: 'site' };
  } else {
    const yt = youtubeId(url);
    try { video = yt ? await youtube(yt) : await resolve(await checkUrl(url)); } catch (e) { throw fail(422, e.message); }
  }
  if (r.access === 'open' && !OPEN_KINDS.includes(video.kind)) throw fail(409, OPEN_ONLY); // now that we know what it is, and the room may have been opened meanwhile
  count(video.kind);
  stopWaiting(r);
  Object.assign(r, { video: { ...video, v: ++r.v }, playing: false, time: 0, at: Date.now() });
  broadcast(r, 'state', state(r));
}

// The most-voted suggestion plays next; one at a time even if several viewers report the end.
async function playNext(r) {
  if (r.busy || !r.queue.length) return;
  const top = r.queue.reduce((a, b) => (votes(b) > votes(a) || (votes(b) === votes(a) && b.id < a.id) ? b : a));
  r.queue = r.queue.filter((q) => q !== top);
  broadcast(r, 'queue', queueView(r));
  r.busy = true;
  try {
    await loadInto(r, top.url, top.site, top.relay);
    r.playing = true; r.at = Date.now(); // the queue keeps going without anyone pressing play
    broadcast(r, 'state', state(r));
    say(r, `Включаем «${top.title}» (предложил ${top.by})`);
  } catch (e) {
    say(r, `Не получилось включить «${top.title}»: ${e.message.slice(0, 120)}`);
  } finally { r.busy = false; }
}

// Too many requests from one device in a short time (chat, reactions).
function tooFast(r, key, ms) {
  const t = Date.now(), last = r.last.get(key) || 0;
  if (t - last < ms) return true;
  r.last.set(key, t);
  if (r.last.size > 1000) r.last.clear();
  return false;
}

// --- friends: one asks, the other agrees; only someone in the same room can be asked, so ids cannot be spammed ---
function tellFriends(...pids) {
  for (const r of rooms.values()) for (const c of r.clients) if (pids.includes(c.pid) && !c.writableEnded) c.write('event: friends\ndata: {}\n\n');
}
function friend(body, dev, res) {
  const my = pidOf(dev), id = body.id, without = (list, x) => list.filter((y) => y !== x);
  if (!isPid(id) || id === my) return send(res, 400, 'bad id');
  const me = db.users[my], them = db.users[id];
  if (!body.on) { // unfriend, refuse a request or take back one's own
    if (me) { me.friends = without(me.friends, id); me.asks = without(me.asks, id); }
    if (them) { them.friends = without(them.friends, my); them.asks = without(them.asks, my); }
  } else if (areFriends(my, id)) return send(res, 204);
  else if (me && me.asks.includes(id)) {
    if (me.friends.length >= 200 || them.friends.length >= 200) return send(res, 429, 'Слишком много друзей');
    me.asks = without(me.asks, id); me.friends.push(id); them.friends.push(my);
  } else {
    const them = [...rooms.values()].filter((r) => [...r.clients].some((c) => c.dev === dev)).flatMap((r) => [...r.clients]).find((c) => c.pid === id);
    if (!them) return send(res, 403, 'В друзья можно добавить того, кто сейчас с вами в комнате');
    const u = userOf(id, them.name);
    if (u.asks.length >= 50) return send(res, 429, 'У этого человека слишком много запросов');
    userOf(my, clean(body.name, 30));
    if (!u.asks.includes(my)) u.asks.push(my);
  }
  save();
  tellFriends(my, id);
  send(res, 204);
}
function friendsOf(pid) {
  const u = db.users[pid] || { friends: [], asks: [] }, view = (id) => ({ id, name: (db.users[id] || {}).name || 'Гость' });
  return { friends: u.friends.map(view), asks: u.asks.map(view), sent: Object.keys(db.users).filter((id) => db.users[id].asks.includes(pid)) };
}

// --- /admin: reports, open rooms, bans, blocked sites ---
const digest = (x) => crypto.createHash('sha256').update(String(x)).digest();
function admin(req, body, res) {
  if (!ADMIN_KEY) return send(res, 404, 'not found');
  if (!crypto.timingSafeEqual(digest(req.headers['x-admin-key'] || ''), digest(ADMIN_KEY))) return send(res, 403, 'Неверный ключ');
  if (body.do === 'close') closeRoom(body.room, 'Комнату закрыл администратор.');
  else if (body.do === 'ban') {
    if (!isPid(body.id)) return send(res, 400, 'bad id');
    db.banned[body.id] = { name: clean(body.name, 30) || 'Гость', at: Date.now() };
    for (const [id, r] of [...rooms]) {
      if (pidOf(r.owner) === body.id) closeRoom(id, 'Комнату закрыл администратор.');
      else for (const c of r.clients) if (c.pid === body.id) { r.clients.delete(c); c.end(`event: closed\ndata: ${JSON.stringify({ text: BANNED })}\n\n`); }
    }
  } else if (body.do === 'unban') delete db.banned[body.id];
  else if (body.do === 'block') {
    let host;
    try { host = new URL(/^https?:/i.test(body.host) ? body.host : 'https://' + body.host).hostname.replace(/^www\./, ''); } catch {}
    if (!host || !host.includes('.')) return send(res, 400, 'Нужен адрес сайта, например example.com');
    if (!db.sites.includes(host)) db.sites.push(host);
    for (const [id, r] of [...rooms]) if (r.video && siteBlocked(r.video.page)) closeRoom(id, 'Комнату закрыл администратор: этот сайт заблокирован.');
  } else if (body.do === 'blockVideo') {
    const key = videoKey(body.url);
    if (!key) return send(res, 400, 'Это не ссылка на видео');
    if (!db.videos.some((v) => v.key === key)) db.videos.unshift({ key, title: clean(body.title, 120) || key, at: Date.now() });
    for (const [id, r] of [...rooms]) if (r.video && videoBlocked(r.video.page)) closeRoom(id, 'Комнату закрыл администратор: это видео заблокировано.');
  } else if (body.do === 'unblockVideo') db.videos = db.videos.filter((v) => v.key !== body.key);
  else if (body.do === 'unblock') db.sites = db.sites.filter((x) => x !== body.host);
  else if (body.do === 'done') { // looked into: the room, if still there, is listed again
    const rep = db.reports.find((x) => x.id === body.id), r = rep && !rep.about && rooms.get(rep.room);
    if (r) { r.hidden = false; r.reports.clear(); }
    if (rep) db.reports = db.reports.filter((x) => (rep.about ? x !== rep : x.about || x.room !== rep.room)); // room reports go together
  } else if (body.do === 'contact') { // shown to everyone on /rules
    const email = String(body.email || '').trim();
    if (email && !/^[^\s@<>"'&]{1,64}@[^\s@<>"'&]+\.[^\s@<>"'&]{2,}$/.test(email.slice(0, 200))) return send(res, 400, 'Это не похоже на адрес почты');
    db.contact = email.slice(0, 200);
  }
  if (body.do) save();
  const shown = [...rooms].filter(([, r]) => r.access === 'open' || r.reports.size); // private rooms stay private unless someone complains
  json(res, {
    total: rooms.size, reports: db.reports, sites: db.sites, videos: db.videos, contact: db.contact, stats: db.stats,
    banned: Object.entries(db.banned).map(([id, b]) => ({ id, ...b })).sort((a, b) => b.at - a.at),
    rooms: shown.map(([id, r]) => ({ room: id, name: r.name, access: r.access, hidden: !!r.hidden, reports: r.reports.size, title: r.video && r.video.title, page: r.video && r.video.page, people: peopleFor(r) })),
  });
}
const peopleFor = (r) => people(r).map((p) => ({ id: p.id, name: p.name, owner: p.id === pidOf(r.owner) }));

async function api(action, body, ip, res) {
  if (action === 'create') return create(body, ip, res);
  const dev = devOf(body);
  if (action === 'friends' || action === 'friend') {
    if (!dev) return send(res, 400, 'Обновите страницу');
    if (isBanned(dev)) return send(res, 403, BANNED);
    return action === 'friend' ? friend(body, dev, res) : json(res, friendsOf(pidOf(dev)));
  }
  if (action === 'rooms') {
    if (dev && isBanned(dev)) return send(res, 403, BANNED);
    // the lobby: open rooms with viewers (app only), friends' rooms, and this device's own
    const q = String(body.q || '').toLowerCase().trim().slice(0, 50);
    const card = ([id, r]) => ({ room: id, name: r.name, viewers: people(r).length, title: r.video ? r.video.title : null, remote: r.remote, access: r.access });
    const all = [...rooms], me = dev && pidOf(dev);
    const list = (f) => all.filter(([, r]) => r.clients.size && f(r)).map(card).sort((a, b) => b.viewers - a.viewers);
    const open = (r) => r.access === 'open' && !r.hidden && (!q || `${r.name} ${r.video ? r.video.title : ''}`.toLowerCase().includes(q));
    return json(res, {
      public: isApp(dev) ? list(open) : [],
      friends: me ? list((r) => (r.access === 'open' || r.access === 'friends') && areFriends(pidOf(r.owner), me)) : [],
      mine: dev ? all.filter(([, r]) => r.owner === dev).map(card) : [],
    });
  }
  const r = rooms.get(body.room);
  if (!r) return send(res, 404, 'Комната не найдена');
  if (!dev) return send(res, 400, 'Обновите страницу');
  const no = refusal(r, dev);
  if (no) return send(res, 403, no);
  const owner = dev === r.owner;
  // "remote with the owner": only the owner controls playback, unless the owner has left
  const control = owner || r.remote === 'all' || !ownerHere(r);
  const name = clean(body.name, 30) || 'Гость';
  const ownerOnly = () => { if (!owner) send(res, 403, 'Это может только хозяин комнаты'); return !owner; };

  if (action === 'load') {
    if (!control) return send(res, 403, 'Управляет только хозяин. Предложите видео в очередь.');
    try { await loadInto(r, String(body.url || '').trim(), !!body.site, !!body.relay); } catch (e) { return send(res, e.code || 500, e.message); }
    return send(res, 204);
  }
  if (action === 'state') {
    if (!control) return send(res, 403, 'Управляет только хозяин');
    const time = Number(body.time);
    if (!Number.isFinite(time) || time < 0) return send(res, 400, 'bad time');
    if (r.waiting.size && !body.playing) r.time = time; // a seek while waiting; the room still means to play
    else { stopWaiting(r); Object.assign(r, { playing: !!body.playing, time, at: Date.now() }); }
  } else if (action === 'chat') {
    const text = clean(body.text, 500);
    if (!text) return send(res, 400, 'empty');
    if (tooFast(r, 'c' + dev, 700)) return send(res, 429, 'Не так быстро');
    const msg = { name, text };
    r.chat.push(msg);
    if (r.chat.length > 100) r.chat.shift();
    broadcast(r, 'chat', [msg]);
    return send(res, 204);
  } else if (action === 'react') {
    if (!EMOJI.includes(body.e)) return send(res, 400, 'bad emoji');
    if (tooFast(r, 'r' + dev, 250)) return send(res, 429, 'Не так быстро');
    broadcast(r, 'react', { e: body.e, name });
    return send(res, 204);
  } else if (action === 'wait') { // this person's video is loading, or has loaded
    const pid = pidOf(dev);
    if (!body.on) doneWaiting(r, pid);
    else if ([...r.clients].some((c) => c.dev === dev)) waitFor(r, pid, name);
    return send(res, 204);
  } else if (action === 'voice') {
    const pid = pidOf(dev), on = !!body.on;
    if (on && r.access === 'open') return send(res, 403, 'В открытой комнате голосовой чат выключен'); // strangers, children among them, and nobody listening in
    if (on && !inVoice(r).has(pid) && inVoice(r).size >= MAX_VOICE) return send(res, 429, `В голосовом чате уже ${MAX_VOICE} человек`);
    for (const c of r.clients) if (c.dev === dev) c.voice = on;
    broadcast(r, 'state', state(r));
    return send(res, 204);
  } else if (action === 'signal') { // an offer, answer or network candidate for one other person in the call
    const from = pidOf(dev), voice = inVoice(r);
    if (!voice.has(from) || !voice.has(body.to) || from === body.to) return send(res, 409, 'not in voice');
    const msg = `event: signal\ndata: ${JSON.stringify({ from, data: body.data })}\n\n`;
    for (const c of r.clients) if (c.pid === body.to && c.voice && !c.writableEnded) c.write(msg);
    return send(res, 204);
  } else if (action === 'settings') {
    if (ownerOnly()) return;
    if (body.roomName !== undefined) r.name = clean(body.roomName, 40) || r.name; // body.name is the sender's nickname
    if (ACCESS.includes(body.access) && body.access !== r.access) {
      if (body.access === 'open') {
        if (!isApp(dev)) return send(res, 403, APP_ONLY);
        if (r.video && !OPEN_KINDS.includes(r.video.kind)) return send(res, 409, OPEN_ONLY + ' Сначала включите видео оттуда.');
        for (const c of r.clients) c.voice = false;
      }
      r.access = body.access;
      r.members = new Set([...r.clients].map((c) => c.dev)); // those inside stay; earlier visitors have to qualify again
    }
    if (typeof body.wait === 'boolean') {
      r.wait = body.wait;
      for (const pid of r.wait ? [] : [...r.waiting.keys()]) doneWaiting(r, pid);
    }
    if (body.remote === 'all' || body.remote === 'host') r.remote = body.remote;
  } else if (action === 'kick') {
    if (ownerOnly()) return;
    for (const c of r.clients) if (c.pid === body.id && c.dev !== r.owner) { r.banned.add(c.dev); r.clients.delete(c); c.end('event: kicked\ndata: {}\n\n'); }
  } else if (action === 'close') {
    if (ownerOnly()) return;
    closeRoom(body.room, 'Хозяин закрыл комнату.');
    return send(res, 204);
  } else if (action === 'report') {
    if (!REASONS.includes(body.reason)) return send(res, 400, 'bad reason');
    if (![...r.clients].some((c) => c.dev === dev)) return send(res, 403, 'Пожаловаться можно, пока вы в комнате');
    const about = body.id === undefined ? null : peopleFor(r).find((p) => p.id === body.id && p.id !== pidOf(dev)); // a person, or the room as a whole
    if (about === undefined) return send(res, 404, 'Этот человек уже вышел');
    if (about ? tooFast(r, `p${dev}${about.id}`, 3600e3) : r.reports.has(dev)) return send(res, 204); // one per person and room
    if (!about) r.reports.add(dev);
    db.reports.unshift({
      about,
      id: crypto.randomBytes(6).toString('hex'), at: Date.now(), room: body.room, name: r.name, reason: body.reason, access: r.access,
      title: r.video && r.video.title, page: r.video && r.video.page, people: peopleFor(r), chat: r.chat.slice(-10),
    });
    db.reports.length = Math.min(db.reports.length, 200);
    save();
    console.log('REPORT', JSON.stringify({ room: body.room, about: about && about.id, reason: body.reason, name: r.name, video: r.video && r.video.page, reports: r.reports.size }));
    if (r.reports.size >= REPORTS_TO_HIDE) r.hidden = true; // off the public list; the link still works
    return send(res, 204);
  } else if (action === 'suggest') {
    const url = String(body.url || '').trim();
    let host;
    try { host = new URL(url).hostname; } catch {}
    if (!host || !/^https?:/i.test(url) || url.length > 2000) return send(res, 400, 'Это не ссылка');
    if (r.queue.length >= 20) return send(res, 429, 'Очередь заполнена');
    if (r.queue.filter((q) => q.dev === dev).length >= 3) return send(res, 429, 'Можно предложить не больше трёх видео сразу');
    if (r.access === 'open' && (body.site || !hostIn(url, OPEN_HOSTS))) return send(res, 409, OPEN_ONLY);
    const yt = youtubeId(url);
    const title = yt ? (await youtube(yt).catch(() => ({ title: 'YouTube' }))).title : host;
    r.queue.push({ id: ++r.qid, url, site: !!body.site, relay: !!body.relay, title: clean(title, 120), by: name, dev, votes: new Set([dev]) });
    broadcast(r, 'queue', queueView(r));
    return send(res, 204);
  } else if (action === 'vote' || action === 'drop') {
    const q = r.queue.find((x) => x.id === body.id);
    if (!q) return send(res, 404, 'Уже нет в очереди');
    if (action === 'vote') { if (!q.votes.delete(dev)) q.votes.add(dev); }
    else if (owner || q.dev === dev) r.queue = r.queue.filter((x) => x !== q);
    else return send(res, 403, 'Убрать может автор или хозяин');
    broadcast(r, 'queue', queueView(r));
    return send(res, 204);
  } else if (action === 'next' || action === 'ended') {
    // "ended" comes from every viewer's player; only the current video's end counts
    if (!control || (action === 'ended' && !(r.video && r.video.v === Number(body.v)))) return send(res, 204);
    await playNext(r);
    return send(res, 204);
  } else return send(res, 404, 'not found');
  broadcast(r, 'state', state(r));
  send(res, 204);
}

function send(res, code, text = '') {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readJson(req) {
  return new Promise((ok, fail) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 10000) req.destroy(); });
    req.on('end', () => { try { ok(JSON.parse(s)); } catch (e) { fail(e); } });
    req.on('error', fail);
  });
}

const ROOM_ID = /^[a-z0-9]{4,16}$/i;
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(INDEX);
    }
    if (req.method === 'GET' && u.pathname === '/rules') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(RULES.replaceAll('{{contact}}', () => (db.contact ? `<a href="mailto:${db.contact}">${db.contact}</a>` : 'почта скоро появится здесь, а пока пользуйтесь кнопкой «Пожаловаться» в комнате')));
    }
    if (req.method === 'GET' && u.pathname === '/admin' && ADMIN_KEY) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      return res.end(ADMIN);
    }
    if (req.method === 'GET' && STATIC[u.pathname]) {
      res.writeHead(200, { 'Content-Type': STATIC[u.pathname][0], 'Cache-Control': 'max-age=86400' });
      return res.end(STATIC[u.pathname][1]);
    }
    if (req.method === 'GET' && u.pathname === '/events' && ROOM_ID.test(u.searchParams.get('room'))) return events(req, res, u.searchParams.get('room'), u.searchParams);
    if (req.method === 'GET' && u.pathname === '/p') return await proxy(req, res, u.searchParams);
    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      let body;
      try { body = await readJson(req); } catch { return send(res, 400, 'bad json'); }
      // Caddy in front sets X-Forwarded-For to the real client and drops any the client sent
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
      if (u.pathname === '/api/admin') return admin(req, body || {}, res);
      return await api(u.pathname.slice(5), body || {}, ip, res);
    }
    send(res, 404, 'not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, 'error');
  }
});

if (require.main === module) {
  restoreRooms(loadData('rooms.json'));
  setInterval(saveRooms, 5000).unref();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { saveRooms(); process.exit(0); }); // docker stop
  server.listen(PORT, () => console.log(`watch-together on :${PORT}`));
}
module.exports = { server, rewritePlaylist, proxied, unsign, isPrivate, youtubeId, censor, kindOf, driveId };
