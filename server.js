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
const INDEX = read('index.html');
const STATIC = {
  '/manifest.webmanifest': ['application/manifest+json', read('manifest.webmanifest')],
  '/icon-192.png': ['image/png', read('icon-192.png')],
  '/icon-512.png': ['image/png', read('icon-512.png')],
  // lets Android open invite links in the app (App Links); fingerprint of the APK signing key
  '/.well-known/assetlinks.json': ['application/json', read('.well-known/assetlinks.json')],
};
// Single-file formats only, so no ffmpeg merge is needed: progressive mp4 first, then HLS.
const FORMAT = 'best[ext=mp4][vcodec!=none][acodec!=none][protocol^=http]/best[vcodec!=none][acodec!=none][protocol*=m3u8]/best[vcodec!=none][acodec!=none]/best';

// shortcut: rooms live in memory and vanish on restart; move to Redis to run several instances.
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
        ok({ title: info.title || url, page: url, direct: info.url, proxied: proxied(info.url, info.http_headers), hls });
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

async function youtube(id) {
  // oEmbed gives the title and says whether the owner allows embedding.
  const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`,
    { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (r && r.status === 401) throw new Error('Автор запретил смотреть это видео вне YouTube');
  if (r && (r.status === 404 || r.status === 400)) throw new Error('Видео на YouTube не найдено');
  const title = r && r.ok ? (await r.json().catch(() => ({}))).title : null;
  return { youtube: id, title: title || 'YouTube', page: `https://www.youtube.com/watch?v=${id}` };
}

// --- rooms: anyone may create a few; public ones are listed in the lobby ---
// A device is a random id kept in the browser (localStorage.dev); it is never shown to others,
// only its hash (pid). Owner rights, votes, kicks and limits hang on it.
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
const REASONS = ['Спам', 'Оскорбления', '18+', 'Авторские права', 'Другое'];
const pidOf = (dev) => crypto.createHash('sha256').update('wt:' + dev).digest('hex').slice(0, 10);
const devOf = (body) => (/^[a-f0-9]{32}$/.test(body.dev || '') ? body.dev : null);

// shortcut: a short list of Russian/English swear roots, so some slip through and rare clean words get starred;
// a maintained word list is the upgrade if public rooms grow.
const SWEAR = /(?<![а-яёa-z])(?:(?:на|по|ни|о|от|за|до|вы|у|при|раз|из|съ|въ)?(?:ху[йеёяию]|еб|ёб)[а-яё]*|бля[а-яё]*)|[а-яё]*(?:пизд|пидор|пидар|мудак|мудил|залуп|гандон|шлюх)[а-яё]*|(?<![a-z])(?:fuck|shit|bitch)[a-z]*/giu;
const censor = (s) => s.replace(SWEAR, (w) => w[0] + '*'.repeat(w.length - 1));
const clean = (s, n) => censor(String(s || '').replace(/\s+/g, ' ').trim().slice(0, n));

const reap = (id) => setTimeout(() => { const r = rooms.get(id); if (r && !r.clients.size) rooms.delete(id); }, EMPTY_MS).unref();
const json = (res, data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
const fail = (code, msg) => Object.assign(new Error(msg), { code });

function create(body, ip, res) {
  const dev = devOf(body);
  if (!dev) return send(res, 400, 'Обновите страницу');
  const all = [...rooms.values()];
  const [mineId, mine] = [...rooms].find(([, r]) => r.owner === dev) || [];
  if (mine) { // one room per device; the client may go there instead
    res.writeHead(409, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ room: mineId, error: `У вас уже есть комната «${mine.name}». Зайдите в неё или закройте её через «⋯», чтобы создать новую.` }));
  }
  if (rooms.size >= MAX_ROOMS || all.filter((r) => r.ip === ip).length >= MAX_PER_IP) return send(res, 429, 'Сервер переполнен, попробуйте позже');
  const id = crypto.randomBytes(6).toString('hex');
  rooms.set(id, {
    name: clean(body.name, 40) || 'Комната', public: !!body.public, remote: 'all', owner: dev, ip,
    video: null, playing: false, time: 0, at: Date.now(), v: 0,
    chat: [], clients: new Set(), queue: [], qid: 0, banned: new Set(), reports: new Set(), last: new Map(),
  });
  reap(id);
  json(res, { room: id });
}

const now = (r) => (r.playing ? r.time + (Date.now() - r.at) / 1000 : r.time);
const ownerHere = (r) => [...r.clients].some((c) => c.dev === r.owner);
const people = (r) => {
  const m = new Map();
  for (const c of r.clients) m.set(c.pid, { id: c.pid, name: c.name, voice: !!c.voice || !!(m.get(c.pid) || {}).voice });
  return [...m.values()];
};
const inVoice = (r) => new Set([...r.clients].filter((c) => c.voice).map((c) => c.pid));
const state = (r) => ({
  name: r.name, public: r.public, remote: r.remote, owner: pidOf(r.owner), ownerHere: ownerHere(r),
  video: r.video, playing: r.playing, time: now(r), viewers: people(r).length, people: people(r),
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
  if (r.banned.has(dev)) return send(res, 403, 'Вас удалили из этой комнаты');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  Object.assign(res, { dev, pid: pidOf(dev), name: clean(q.get('name'), 30) || 'Гость' });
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
    broadcast(r, 'state', state(r));
    if (!r.clients.size) reap(id);
  });
}

// Puts a video into the room: a YouTube id, a "site" page (sync only) or whatever yt-dlp finds.
async function loadInto(r, url, site) {
  let video;
  if (site) { // "any site" mode: everyone opens the page in the app; the server only keeps the room in sync
    let host;
    try { host = new URL(url).hostname; } catch {}
    if (!host || !/^https?:/i.test(url) || url.length > 2000) throw fail(400, 'Нужна ссылка на страницу, начиная с https://');
    video = { site: url, page: url, title: host };
  } else {
    const yt = youtubeId(url);
    try { video = yt ? await youtube(yt) : await resolve(await checkUrl(url)); } catch (e) { throw fail(422, e.message); }
  }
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
    await loadInto(r, top.url, top.site);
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

async function api(action, body, ip, res) {
  if (action === 'create') return create(body, ip, res);
  const dev = devOf(body);
  if (action === 'rooms') { // the lobby: public rooms with viewers, and this device's own rooms
    const q = String(body.q || '').toLowerCase().trim().slice(0, 50);
    const card = ([id, r]) => ({ room: id, name: r.name, viewers: people(r).length, title: r.video ? r.video.title : null, remote: r.remote, public: r.public });
    const all = [...rooms];
    return json(res, {
      public: all.filter(([, r]) => r.public && !r.hidden && r.clients.size && (!q || `${r.name} ${r.video ? r.video.title : ''}`.toLowerCase().includes(q)))
        .map(card).sort((a, b) => b.viewers - a.viewers).slice(0, 50),
      mine: dev ? all.filter(([, r]) => r.owner === dev).map(card) : [],
    });
  }
  const r = rooms.get(body.room);
  if (!r) return send(res, 404, 'Комната не найдена');
  if (!dev) return send(res, 400, 'Обновите страницу');
  if (r.banned.has(dev)) return send(res, 403, 'Вас удалили из этой комнаты');
  const owner = dev === r.owner;
  // "remote with the owner": only the owner controls playback, unless the owner has left
  const control = owner || r.remote === 'all' || !ownerHere(r);
  const name = clean(body.name, 30) || 'Гость';
  const ownerOnly = () => { if (!owner) send(res, 403, 'Это может только хозяин комнаты'); return !owner; };

  if (action === 'load') {
    if (!control) return send(res, 403, 'Управляет только хозяин. Предложите видео в очередь.');
    try { await loadInto(r, String(body.url || '').trim(), !!body.site); } catch (e) { return send(res, e.code || 500, e.message); }
    return send(res, 204);
  }
  if (action === 'state') {
    if (!control) return send(res, 403, 'Управляет только хозяин');
    const time = Number(body.time);
    if (!Number.isFinite(time) || time < 0) return send(res, 400, 'bad time');
    Object.assign(r, { playing: !!body.playing, time, at: Date.now() });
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
  } else if (action === 'voice') {
    const pid = pidOf(dev), on = !!body.on;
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
    if (body.public !== undefined) r.public = !!body.public;
    if (body.remote === 'all' || body.remote === 'host') r.remote = body.remote;
  } else if (action === 'kick') {
    if (ownerOnly()) return;
    for (const c of r.clients) if (c.pid === body.id && c.dev !== r.owner) { r.banned.add(c.dev); r.clients.delete(c); c.end('event: kicked\ndata: {}\n\n'); }
  } else if (action === 'close') {
    if (ownerOnly()) return;
    broadcast(r, 'closed', {});
    for (const c of r.clients) c.end();
    rooms.delete(body.room);
    return send(res, 204);
  } else if (action === 'report') {
    if (!REASONS.includes(body.reason)) return send(res, 400, 'bad reason');
    r.reports.add(dev);
    console.log('REPORT', JSON.stringify({ room: body.room, reason: body.reason, name: r.name, video: r.video && r.video.page, reports: r.reports.size }));
    if (r.reports.size >= REPORTS_TO_HIDE) r.hidden = true; // off the public list; the link still works
    return send(res, 204);
  } else if (action === 'suggest') {
    const url = String(body.url || '').trim();
    let host;
    try { host = new URL(url).hostname; } catch {}
    if (!host || !/^https?:/i.test(url) || url.length > 2000) return send(res, 400, 'Это не ссылка');
    if (r.queue.length >= 20) return send(res, 429, 'Очередь заполнена');
    if (r.queue.filter((q) => q.dev === dev).length >= 3) return send(res, 429, 'Можно предложить не больше трёх видео сразу');
    const yt = youtubeId(url);
    const title = yt ? (await youtube(yt).catch(() => ({ title: 'YouTube' }))).title : host;
    r.queue.push({ id: ++r.qid, url, site: !!body.site, title: clean(title, 120), by: name, dev, votes: new Set([dev]) });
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
      return await api(u.pathname.slice(5), body || {}, ip, res);
    }
    send(res, 404, 'not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, 'error');
  }
});

if (require.main === module) server.listen(PORT, () => console.log(`watch-together on :${PORT}`));
module.exports = { server, rewritePlaylist, proxied, unsign, isPrivate, youtubeId, censor };
