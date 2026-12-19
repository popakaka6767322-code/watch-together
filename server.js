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
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || ''; // empty: anyone may create rooms (local use)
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

// --- rooms: created with the password, joined by anyone who has the link ---
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
const reap = (id) => setTimeout(() => { const r = rooms.get(id); if (r && !r.clients.size) rooms.delete(id); }, 3600e3).unref();

function create(body, res) {
  if (ROOM_PASSWORD && !crypto.timingSafeEqual(hash(body.password || ''), hash(ROOM_PASSWORD))) return send(res, 403, 'Неверный пароль');
  const id = crypto.randomBytes(6).toString('hex');
  rooms.set(id, { video: null, playing: false, time: 0, at: Date.now(), chat: [], clients: new Set(), v: 0 });
  reap(id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ room: id }));
}
const now = (r) => (r.playing ? r.time + (Date.now() - r.at) / 1000 : r.time);
const state = (r) => ({ video: r.video, playing: r.playing, time: now(r), viewers: r.clients.size });
function broadcast(r, event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of r.clients) c.write(msg);
}

function events(req, res, id) {
  const r = rooms.get(id);
  if (!r) return send(res, 404, 'Комната не найдена');
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  r.clients.add(res);
  res.write(`event: chat\ndata: ${JSON.stringify(r.chat)}\n\n`);
  broadcast(r, 'state', state(r));
  const ping = setInterval(() => res.write(': ping\n\n'), 25000); // keeps proxies from closing the stream
  req.on('close', () => {
    clearInterval(ping);
    r.clients.delete(res);
    broadcast(r, 'state', state(r));
    if (!r.clients.size) reap(id);
  });
}

async function api(action, body, res) {
  if (action === 'create') return create(body, res);
  const r = rooms.get(body.room);
  if (!r) return send(res, 404, 'Комната не найдена');
  if (action === 'load') {
    let video;
    const url = String(body.url || '').trim(), yt = youtubeId(url);
    if (body.site) { // "any site" mode: everyone opens the page in the app; the server only keeps the room in sync
      let host;
      try { host = new URL(url).hostname; } catch {}
      if (!host || !/^https?:/i.test(url) || url.length > 2000) return send(res, 400, 'Нужна ссылка на страницу, начиная с https://');
      video = { site: url, page: url, title: host };
    } else try { video = yt ? await youtube(yt) : await resolve(await checkUrl(url)); } catch (e) { return send(res, 422, e.message); }
    Object.assign(r, { video: { ...video, v: ++r.v }, playing: false, time: 0, at: Date.now() });
  } else if (action === 'state') {
    const time = Number(body.time);
    if (!Number.isFinite(time) || time < 0) return send(res, 400, 'bad time');
    Object.assign(r, { playing: !!body.playing, time, at: Date.now() });
  } else if (action === 'chat') {
    const msg = { name: String(body.name || 'Гость').slice(0, 30), text: String(body.text || '').slice(0, 500) };
    if (!msg.text.trim()) return send(res, 400, 'empty');
    r.chat.push(msg);
    if (r.chat.length > 100) r.chat.shift();
    broadcast(r, 'chat', [msg]);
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
    if (req.method === 'GET' && u.pathname === '/events' && ROOM_ID.test(u.searchParams.get('room'))) return events(req, res, u.searchParams.get('room'));
    if (req.method === 'GET' && u.pathname === '/p') return await proxy(req, res, u.searchParams);
    if (req.method === 'POST' && u.pathname.startsWith('/api/')) {
      let body;
      try { body = await readJson(req); } catch { return send(res, 400, 'bad json'); }
      return await api(u.pathname.slice(5), body, res);
    }
    send(res, 404, 'not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, 'error');
  }
});

if (require.main === module) server.listen(PORT, () => console.log(`watch-together on :${PORT}`));
module.exports = { server, rewritePlaylist, proxied, unsign, isPrivate, youtubeId };
