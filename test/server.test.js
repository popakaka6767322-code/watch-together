const fs = require('node:fs');
const path = require('node:path');
process.env.EMPTY_MS = '100';
process.env.WAIT_MS = '300';
process.env.ADMIN_KEY = 'secret-key';
process.env.DATA_DIR = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wt-'));
const test = require('node:test');
const assert = require('node:assert');
const { server, rewritePlaylist, proxied, unsign, isPrivate, youtubeId, censor, kindOf, driveId } = require('../server');

test('YouTube links of every shape give the video id', () => {
  for (const u of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1s', 'https://youtu.be/dQw4w9WgXcQ?si=x', 'https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ',
    'https://youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/live/dQw4w9WgXcQ', 'https://music.youtube.com/watch?v=dQw4w9WgXcQ']) assert.strictEqual(youtubeId(u), 'dQw4w9WgXcQ', u);
  for (const u of ['https://rutube.ru/video/abc/', 'https://www.youtube.com/@channel', 'https://notyoutube.com/watch?v=dQw4w9WgXcQ', 'nonsense']) assert.strictEqual(youtubeId(u), null, u);
});

test('proxy links are signed and cannot be forged', () => {
  const p = new URLSearchParams(proxied('https://cdn.example/v.mp4', { Referer: 'https://site.example/' }).split('?')[1]);
  assert.deepStrictEqual(unsign(p.get('d'), p.get('s')), { u: 'https://cdn.example/v.mp4', h: { Referer: 'https://site.example/' } });
  assert.strictEqual(unsign(p.get('d'), 'forged'), null);
  assert.strictEqual(unsign(Buffer.from('{"u":"http://169.254.169.254/"}').toString('base64url'), p.get('s')), null);
});

test('private addresses are blocked', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.ok(!isPrivate(ip), ip);
});

test('HLS playlists point back at the proxy', () => {
  const out = rewritePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\nseg1.ts\n\nhttps://other.example/seg2.ts', 'https://cdn.example/hls/index.m3u8', {});
  const links = [...out.matchAll(/\/p\?d=([^&]+)&s=([^"\n]+)/g)].map((m) => unsign(m[1], m[2]).u);
  assert.deepStrictEqual(links, ['https://cdn.example/hls/key.bin', 'https://cdn.example/hls/seg1.ts', 'https://other.example/seg2.ts']);
});

test('swear words are starred, ordinary words are not', () => {
  assert.strictEqual(censor('ну нахуй это, блять'), 'ну н**** это, б****');
  for (const w of ['застрахуйте', 'хлебать', 'небо', 'употребляю', 'сабля', 'спидометр', 'хурма', 'учебник']) assert.strictEqual(censor(w), w);
});

// a running server with helpers: call the API, create a room, sit in it as a viewer
async function start(t) {
  await new Promise((r) => server.listen(0, r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const devs = Object.fromEntries([...'ABCDEF'].map((x) => [x, x.toLowerCase().repeat(64)])); // the app's ids; a browser's are half as long
  const call = (a, b) => fetch(`${base}/api/${a}`, { method: 'POST', body: JSON.stringify(b) });
  const make = async (dev, b) => (await (await call('create', { dev, ...b })).json()).room;
  // a viewer: an open event stream plus helpers
  const join = async (room, who) => {
    const ac = new AbortController();
    const res = await fetch(`${base}/events?room=${room}&dev=${devs[who]}&name=${who}`, { signal: ac.signal });
    if (res.status !== 200) return { status: res.status, text: await res.text() };
    const reader = res.body.getReader();
    const v = { status: 200, seen: '', close: () => ac.abort(), post: (a, b) => call(a, { room, dev: devs[who], name: who, ...b }) };
    v.until = async (re) => { while (!re.test(v.seen)) { const c = await reader.read(); if (c.done) throw new Error('stream ended'); v.seen += new TextDecoder().decode(c.value); } };
    return v;
  };
  return { base, devs, call, make, join };
}

test('public rooms: lobby, owner rights, remote, queue, kick', async (t) => {
  const { devs, call, make, join } = await start(t);
  assert.strictEqual((await call('create', {})).status, 400); // no device id
  const room = await make(devs.A, { name: 'Кино   вечер' }); // open unless asked otherwise
  const again = await call('create', { dev: devs.A });
  assert.strictEqual(again.status, 409); // one room per device, and the answer names it
  assert.strictEqual((await again.json()).room, room);
  const priv = await make(devs.D, { name: 'тайная', access: 'link' });

  const a = await join(room, 'A');
  await a.until(/"owner":true/);
  const d = await join(priv, 'D');
  let lobby = await (await call('rooms', { dev: devs.A })).json();
  assert.deepStrictEqual(lobby.public.map((x) => x.name), ['Кино вечер']); // private and empty rooms are not listed
  assert.strictEqual(lobby.mine.length, 1);
  assert.strictEqual((await (await call('rooms', { dev: devs.D, q: 'КИНО' })).json()).public.length, 1);
  assert.strictEqual((await (await call('rooms', { dev: devs.D, q: 'футбол' })).json()).public.length, 0);

  // an empty room is deleted after a short wait, which frees its owner's slot
  d.close();
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual((await join(priv, 'D')).status, 404);
  assert.strictEqual((await call('create', { dev: devs.D })).status, 200);

  const b = await join(room, 'B');
  await b.until(/"viewers":2/);
  assert.strictEqual((await b.post('settings', { remote: 'host' })).status, 403); // only the owner
  assert.strictEqual((await a.post('settings', { remote: 'host' })).status, 204);
  assert.strictEqual((await a.post('settings', { roomName: 'Кино ночью' })).status, 204);
  assert.strictEqual((await a.post('settings', { access: 'link' })).status, 204); // open rooms take only a few services
  await b.until(/"name":"Кино ночью","access":"link","remote":"host"/); // the owner's nickname does not rename the room
  assert.strictEqual((await b.post('state', { playing: true, time: 5 })).status, 403);
  assert.strictEqual((await a.post('state', { playing: true, time: 42 })).status, 204);
  await b.until(/"playing":true,"time":4\d/);
  assert.strictEqual((await a.post('load', { url: 'javascript:alert(1)', site: true })).status, 400);
  assert.strictEqual((await a.post('load', { url: 'http://127.0.0.1/x' })).status, 422);
  assert.strictEqual((await a.post('state', { playing: true, time: -1 })).status, 400);

  // queue: suggestions sorted by votes, the winner plays when the current video ends
  assert.strictEqual((await b.post('suggest', { url: 'https://films.example/1', site: true })).status, 204);
  assert.strictEqual((await b.post('suggest', { url: 'https://films.example/2', site: true })).status, 204);
  await b.until(/"id":2/);
  const c = await join(room, 'C');
  assert.strictEqual((await c.post('vote', { id: 2 })).status, 204);
  await c.until(/"id":2,[^}]*"votes":\["[0-9a-f]+","[0-9a-f]+"\]\},\{"id":1/);
  assert.strictEqual((await c.post('drop', { id: 1 })).status, 403); // not the author
  assert.strictEqual((await a.post('ended', { v: 99 })).status, 204); // not the current video: ignored
  assert.match(c.seen, /"id":1/);
  assert.strictEqual((await a.post('next', {})).status, 204);
  await c.until(/"site":"https:\/\/films.example\/2"/);
  await c.until(/Включаем/);

  // chat: swearing starred, flooding refused; reactions only from the list
  assert.strictEqual((await c.post('chat', { text: 'ну нахуй' })).status, 204);
  await a.until(/ну н\*\*\*\*(?!\*)/);
  assert.strictEqual((await c.post('chat', { text: 'ещё' })).status, 429);
  assert.strictEqual((await c.post('react', { e: '🔥' })).status, 204);
  await a.until(/event: react\ndata: \{"e":"🔥","name":"C"\}/);
  assert.strictEqual((await c.post('react', { e: '<img>' })).status, 400);

  // voice: only people in the call can pass offers to each other, through the server
  const idOf = (v) => v.seen.match(/event: me\ndata: \{"id":"([0-9a-f]+)"/)[1];
  assert.match(a.seen, /"ice":\[\{"urls":"stun:/);
  assert.strictEqual((await a.post('signal', { to: idOf(b), data: { x: 1 } })).status, 409); // not in the call yet
  assert.strictEqual((await a.post('voice', { on: true })).status, 204);
  assert.strictEqual((await b.post('voice', { on: true })).status, 204);
  await a.until(/"voice":true[^]*"voice":true/);
  assert.strictEqual((await a.post('signal', { to: idOf(b), data: { sdp: 'offer' } })).status, 204);
  await b.until(new RegExp(`event: signal\ndata: \\{"from":"${idOf(a)}","data":\\{"sdp":"offer"\\}\\}`));
  assert.strictEqual((await b.post('voice', { on: false })).status, 204);
  assert.strictEqual((await a.post('signal', { to: idOf(b), data: {} })).status, 409); // b left the call

  // owner away: anyone may drive again
  a.close();
  await b.until(/"ownerHere":false/);
  assert.strictEqual((await b.post('state', { playing: false, time: 7 })).status, 204);

  // kick: the stream ends, and the device can neither come back nor act
  const a2 = await join(room, 'A');
  const cId = c.seen.match(/event: me\ndata: \{"id":"([0-9a-f]+)"/)[1];
  assert.strictEqual((await a2.post('kick', { id: cId })).status, 204);
  await c.until(/event: kicked/);
  assert.strictEqual((await join(room, 'C')).status, 403);
  assert.strictEqual((await c.post('chat', { text: 'я тут' })).status, 403);

  // closing the room ends everyone's stream
  assert.strictEqual((await a2.post('close', {})).status, 204);
  await b.until(/event: closed/);
  assert.strictEqual((await join(room, 'B')).status, 404);
  for (const v of [b, a2]) v.close();
});

test('who may enter, friends, and the admin page', async (t) => {
  const { base, devs, call, make, join } = await start(t);
  const idOf = async (v) => { await v.until(/event: me/); return v.seen.match(/event: me\ndata: \{"id":"([0-9a-f]+)"/)[1]; };
  const friends = async (who) => (await call('friends', { dev: devs[who] })).json();
  const room = await make(devs.A, { name: 'Зал' });
  const a = await join(room, 'A'), b = await join(room, 'B'), A = await idOf(a), B = await idOf(b);

  // friendship: only someone in the same room can be asked, and it starts when they agree
  assert.strictEqual((await call('friend', { dev: devs.C, id: A, on: true })).status, 403);
  assert.strictEqual((await call('friend', { dev: devs.B, id: B, on: true })).status, 400); // oneself
  assert.strictEqual((await b.post('friend', { id: A, on: true })).status, 204);
  await a.until(/event: friends/);
  assert.deepStrictEqual((await friends('A')).asks, [{ id: B, name: 'B' }]);
  assert.deepStrictEqual((await friends('B')), { friends: [], asks: [], sent: [A] });

  // only friends: those inside stay, a stranger is refused both the stream and the API, a friend enters
  const s = await join(room, 'C');
  assert.strictEqual((await b.post('settings', { access: 'friends' })).status, 403); // only the owner decides
  assert.strictEqual((await a.post('settings', { access: 'nonsense' })).status, 204); // ignored
  assert.strictEqual((await a.post('settings', { access: 'friends' })).status, 204);
  assert.strictEqual((await s.post('chat', { text: 'я ещё тут' })).status, 204);
  const no = await join(room, 'D');
  assert.deepStrictEqual([no.status, no.text], [403, 'Хозяин пускает только своих друзей']);
  assert.strictEqual((await call('chat', { room, dev: devs.D, text: 'пустите' })).status, 403);
  b.close();
  assert.strictEqual((await a.post('settings', { access: 'link' })).status, 204);
  await a.until(/"viewers":2,[^]*"viewers":2,/);
  assert.strictEqual((await a.post('settings', { access: 'friends' })).status, 204); // B has left and asked, but is not a friend yet
  assert.strictEqual((await join(room, 'B')).status, 403);
  assert.strictEqual((await a.post('friend', { id: B, on: true })).status, 204);
  assert.deepStrictEqual((await friends('B')).friends, [{ id: A, name: 'A' }]);
  assert.deepStrictEqual((await (await call('rooms', { dev: devs.B })).json()).friends.map((x) => x.name), ['Зал']);
  assert.deepStrictEqual((await (await call('rooms', { dev: devs.D })).json()).friends, []);
  const b2 = await join(room, 'B');
  assert.strictEqual(b2.status, 200);

  // locked: nobody new, friends included; whoever is inside may come back
  b2.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual((await a.post('settings', { access: 'locked' })).status, 204);
  assert.strictEqual((await join(room, 'B')).status, 403);
  s.close();
  assert.strictEqual((await join(room, 'C')).status, 200);
  assert.strictEqual((await call('friend', { dev: devs.B, id: A, on: false })).status, 204);
  assert.deepStrictEqual((await friends('A')).friends, []);

  // admin: only with the key
  const admin = async (body, key = 'secret-key') => { const r = await fetch(`${base}/api/admin`, { method: 'POST', headers: { 'x-admin-key': key }, body: JSON.stringify(body) }); return r.ok ? r.json() : r.status; };
  assert.strictEqual(await admin({}, 'wrong'), 403);
  assert.strictEqual(await admin({}, ''), 403);
  assert.strictEqual((await fetch(`${base}/admin`)).status, 200);
  let d = await admin({});
  assert.deepStrictEqual([d.rooms.length, d.total], [0, 1]); // a private room is not shown until someone complains
  const c = await join(room, 'C');
  await c.post('report', { reason: '18+' });
  d = await admin({});
  assert.deepStrictEqual([d.rooms[0].name, d.reports[0].reason, d.reports[0].chat[0].text], ['Зал', '18+', 'я ещё тут']);
  assert.ok(!JSON.stringify(d).includes(devs.A)); // secret device ids never leave the server

  // a blocked site cannot be opened, and rooms on it are closed
  assert.strictEqual((await a.post('settings', { access: 'link' })).status, 204);
  assert.strictEqual((await a.post('load', { url: 'https://www.bad.example/film', site: true })).status, 204);
  assert.strictEqual(await admin({ do: 'block', host: 'просто слово' }), 400);
  d = await admin({ do: 'block', host: 'https://www.bad.example/x' });
  assert.deepStrictEqual(d.sites, ['bad.example']);
  await a.until(/event: closed\ndata: [^\n]*сайт заблокирован/);
  const next = await make(devs.A, { access: 'link' }), a2 = await join(next, 'A'), c2 = await join(next, 'C');
  assert.strictEqual((await a2.post('load', { url: 'https://m.bad.example/film', site: true })).status, 403);
  assert.strictEqual((await a2.post('load', { url: 'https://notbad.example/film', site: true })).status, 204);

  // a ban ends the person's streams, closes their room, keeps them out everywhere and survives a restart
  await admin({ do: 'ban', id: A, name: 'A' });
  await c2.until(/event: closed/);
  assert.strictEqual((await call('create', { dev: devs.A })).status, 403);
  assert.strictEqual((await call('friends', { dev: devs.A })).status, 403);
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'db.json'), 'utf8'));
  assert.ok(saved.banned[A] && saved.sites.includes('bad.example') && saved.reports.length);
  await admin({ do: 'unban', id: A });
  assert.strictEqual((await call('create', { dev: devs.A })).status, 200);
  assert.strictEqual((await admin({ do: 'done', id: d.reports[0].id })).reports.some((x) => x.room === room), false);
});

test('the room waits for whoever is loading, but not for long and not again and again', async (t) => {
  const { devs, call, make, join } = await start(t);
  const room = await make(devs.B, { access: 'link' }), b = await join(room, 'B');
  await b.post('load', { url: 'https://films.example/1', site: true });
  await b.post('state', { playing: true, time: 100 });
  const last = async (v, re, act) => { v.seen = ''; if (act) await act(); await v.until(re); return JSON.parse(v.seen.match(/event: state\ndata: ([^\n]+)\n(?![^]*event: state)/)[1]); };
  await b.post('wait', { on: true }); // alone: nobody to wait with
  const e = await join(room, 'E');
  await e.until(/"viewers":2/);
  assert.match(e.seen, /"waiting":\[\],[^\n]*"playing":true/);

  let s = await last(b, /"waiting":\[\{"id"[^\n]*\n/, () => e.post('wait', { on: true }));
  assert.deepStrictEqual([s.playing, s.waiting[0].name], [false, 'E']);
  await new Promise((r) => setTimeout(r, 150));
  await b.post('state', { playing: false, time: 50 }); // a seek meanwhile moves the room and does not cancel the play
  s = await last(b, /"waiting":\[\],[^\n]*\n/, () => e.post('wait', { on: false }));
  assert.ok(s.playing && s.time >= 50 && s.time < 50.1, JSON.stringify(s)); // stood still while waiting

  await e.post('wait', { on: true }); // right again: not this time
  // someone else may; this one never reports back, so the room goes on by itself
  s = await last(e, /"waiting":\[\{"id":"[^"]+","name":"B"[^\n]*\n/, () => b.post('wait', { on: true }));
  assert.deepStrictEqual(s.waiting.map((w) => w.name), ['B']);
  s = await last(e, /"waiting":\[\],[^\n]*\n/);
  assert.strictEqual(s.playing, true);

  assert.strictEqual((await b.post('settings', { wait: false })).status, 204);
  await new Promise((r) => setTimeout(r, 650));
  await e.post('wait', { on: true }); // the owner turned it off
  await e.post('chat', { text: 'конец' });
  await b.until(/конец/);
  assert.ok(!/"waiting":\[\{/.test(b.seen.split('"wait":false').slice(1).join('')));
  for (const v of [b, e]) v.close();
});

test('rooms survive a restart: owner, access, video position, chat, queue', async (t) => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wt-')), port = 20000 + process.pid % 20000, base = `http://127.0.0.1:${port}`;
  let child;
  t.after(() => child.kill('SIGKILL'));
  const boot = () => new Promise((ok) => {
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: port, DATA_DIR: dir, EMPTY_MS: '60000' } });
    child.stdout.once('data', ok);
  });
  const stop = () => new Promise((ok) => { child.once('exit', ok); child.kill('SIGTERM'); });
  const dev = 'a'.repeat(32), other = 'b'.repeat(32);
  const call = (action, body) => fetch(`${base}/api/${action}`, { method: 'POST', body: JSON.stringify(body) });
  const first = async (room, who) => { // what a person gets on entering
    const ac = new AbortController(), res = await fetch(`${base}/events?room=${room}&dev=${who}&name=x`, { signal: ac.signal });
    if (res.status !== 200) return res.status;
    let seen = '';
    for await (const c of res.body) { seen += new TextDecoder().decode(c); if (/event: state\ndata: .*\n/.test(seen)) break; }
    ac.abort();
    return seen;
  };
  await boot();
  const { room } = await (await call('create', { dev, name: 'Долгая', access: 'link' })).json();
  await call('load', { room, dev, url: 'https://films.example/1', site: true });
  await call('state', { room, dev, playing: true, time: 1000 });
  await call('chat', { room, dev, name: 'A', text: 'помню' });
  await call('suggest', { room, dev, name: 'A', url: 'https://films.example/2', site: true });
  await call('settings', { room, dev, access: 'locked' });
  await stop();
  await boot();
  const seen = await first(room, dev), st = JSON.parse(seen.match(/event: state\ndata: (.*)\n/)[1]);
  assert.match(seen, /"owner":true/);
  assert.match(seen, /помню/);
  assert.match(seen, /event: queue\ndata: .*films\.example\/2.*/);
  assert.deepStrictEqual([st.name, st.access, st.playing, st.video.title], ['Долгая', 'locked', true, 'films.example']);
  assert.ok(st.time > 1000 && st.time < 1015, st.time);
  assert.strictEqual(await first(room, other), 403); // still locked

  // a server that was down for long: the film stands where it was, not hours later
  await stop();
  const file = path.join(dir, 'rooms.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(fs.statSync(file).mode & 0o77, 0); // it holds secret device ids
  saved.at -= 3600e3; saved.list[0][1].at -= 3600e3;
  fs.writeFileSync(file, JSON.stringify(saved));
  await boot();
  const later = JSON.parse((await first(room, dev)).match(/event: state\ndata: (.*)\n/)[1]);
  assert.strictEqual(later.playing, false);
  assert.ok(later.time > 1000 && later.time < 1015, later.time);
});

test('what a video is comes from the extractor, so a redirect cannot pose as a trusted service', () => {
  assert.deepStrictEqual(['Youtube', 'Rutube', 'RutubeEmbed', 'VK', 'GoogleDrive', 'Generic', 'NotVK', undefined].map(kindOf),
    ['youtube', 'rutube', 'rutube', 'vk', 'drive', 'other', 'other', 'other']);
});

test('open rooms: app only, trusted services only, no voice; reports, contact and totals', async (t) => {
  const { base, devs, call, make, join } = await start(t);
  const admin = async (body) => { const r = await fetch(`${base}/api/admin`, { method: 'POST', headers: { 'x-admin-key': 'secret-key' }, body: JSON.stringify(body) }); return r.ok ? r.json() : r.status; };
  const listed = async (dev) => (await (await call('rooms', { dev })).json()).public.length;
  const site = { url: 'https://films.example/1', site: true }, film = { url: 'https://youtu.be/dQw4w9WgXcQ' };

  // a browser neither makes nor lists open rooms, but a link lets it in
  devs.W = 'b'.repeat(32);
  const web = await make(devs.W, {}), w = await join(web, 'W');
  await w.until(/"access":"link"/);
  assert.strictEqual((await w.post('settings', { access: 'open' })).status, 403);
  const room = await make(devs.A, { name: 'Общая' }), a = await join(room, 'A'), b = await join(room, 'B');
  assert.deepStrictEqual([await listed(devs.W), await listed(devs.C)], [0, 1]);
  const w2 = await join(room, 'W');
  assert.strictEqual(w2.status, 200);

  // an open room refuses other sites, by load, queue or by opening a room that already plays one
  for (const [action, body] of [['load', site], ['load', { url: 'https://films.example/1' }], ['load', { url: 'https://drive.google.com/file/d/1/view' }], ['suggest', site], ['load', { url: 'https://rutube.ru.films.example/1' }]]) {
    assert.strictEqual((await a.post(action, body)).status, 409, JSON.stringify(body));
  }
  assert.strictEqual((await a.post('load', film)).status, 204);
  assert.strictEqual((await a.post('voice', { on: true })).status, 403);
  await a.post('settings', { access: 'link' });
  assert.strictEqual((await a.post('voice', { on: true })).status, 204);
  await b.until(/"voice":true/);
  assert.strictEqual((await a.post('load', site)).status, 204);
  assert.strictEqual((await a.post('settings', { access: 'open' })).status, 409);
  assert.strictEqual((await a.post('suggest', site)).status, 204);
  assert.strictEqual((await a.post('load', film)).status, 204);
  b.seen = '';
  assert.strictEqual((await a.post('settings', { access: 'open' })).status, 204); // opening ends the call
  await b.until(/"access":"open"[^\n]*"people":\[[^\n]*\n/);
  assert.ok(!/"access":"open"[^\n]*"voice":true/.test(b.seen));
  assert.strictEqual((await a.post('next', {})).status, 204); // queued while the room was private: refused, and said so
  await b.until(/Не получилось включить «films\.example»: В открытой комнате/);

  // a complaint about a person goes to the admin and does not hide the room; three about the room do
  const B = (await admin({})).rooms.find((r) => r.room === room).people.find((p) => p.name === 'B').id;
  assert.strictEqual((await a.post('report', { reason: 'Оскорбления', id: 'ffffffffff' })).status, 404);
  for (let i = 0; i < 3; i++) assert.strictEqual((await a.post('report', { reason: 'Оскорбления', id: B })).status, 204);
  let mine = (await admin({})).reports.filter((x) => x.room === room);
  assert.deepStrictEqual(mine.map((x) => x.about.name), ['B']); // once, however often it is sent
  assert.strictEqual((await call('report', { room, dev: devs.D, reason: 'Спам' })).status, 403); // not in the room
  const e = await join(room, 'E'), f = await join(room, 'F');
  for (const v of [b, b, b, e]) assert.strictEqual((await v.post('report', { reason: 'Спам' })).status, 204);
  assert.strictEqual(await listed(devs.C), 1);
  assert.strictEqual((await f.post('report', { reason: 'Спам' })).status, 204);
  assert.strictEqual(await listed(devs.C), 0);
  mine = (await admin({ do: 'done', id: (await admin({})).reports.find((x) => x.room === room && !x.about).id })).reports.filter((x) => x.room === room);
  assert.deepStrictEqual(mine.map((x) => x.about.name), ['B']); // the person's report is still to be looked into
  assert.strictEqual(await listed(devs.C), 1);

  // the address for complaints, shown on the rules page, cannot carry markup
  const rules = async () => (await fetch(`${base}/rules`)).text();
  assert.ok(!(await rules()).includes('{{'));
  for (const bad of ['просто слово', '"><script>@x.ru', 'a@b']) assert.strictEqual(await admin({ do: 'contact', email: bad }), 400);
  const d = await admin({ do: 'contact', email: 'help@example.com' });
  assert.match(await rules(), /mailto:help@example\.com/);
  const today = d.stats[new Date().toISOString().slice(0, 10)];
  assert.ok(today.rooms >= 2 && today.youtube >= 2 && today.site >= 1, JSON.stringify(d.stats));

  // banned: not even the list
  await admin({ do: 'ban', id: B, name: 'B' });
  assert.strictEqual((await call('rooms', { dev: devs.B })).status, 403);
  await admin({ do: 'unban', id: B });
  for (const v of [w, w2, a, e, f]) v.close();
});

test('Drive plays in its own player on each phone; one video can be blocked under any link', async (t) => {
  const id = '1RAGWRgzn85TXCaCk4gxnwF6TGUaZatzE';
  for (const u of [`/file/d/${id}/view?usp=sharing`, `/file/u/1/d/${id}/edit`, `/open?id=${id}`, `/uc?id=${id}&export=download`]) assert.strictEqual(driveId('https://drive.google.com' + u), id, u);
  for (const u of [`https://drive.google.com.evil.example/file/d/${id}/view`, `https://drive.google.com/drive/folders/${id}`, `https://drive.google.com/file/d/${encodeURIComponent('"><script>aaaaaaaaaaaaa')}/view`, 'x']) assert.strictEqual(driveId(u), null, u);

  const { base, devs, make, join } = await start(t);
  const admin = async (body) => (await fetch(`${base}/api/admin`, { method: 'POST', headers: { 'x-admin-key': 'secret-key' }, body: JSON.stringify(body) })).json();
  const room = await make(devs.D, { access: 'link' }), a = await join(room, 'D');
  assert.strictEqual((await a.post('load', { url: `https://drive.google.com/file/d/${id}/view?resourcekey=0-ab%26c` })).status, 204);
  await a.until(new RegExp(`"site":"https://drive\\.google\\.com/file/d/${id}/preview\\?resourcekey=0-ab%26c"[^\n]*"kind":"drive"`));
  assert.strictEqual((await a.post('settings', { access: 'open' })).status, 409); // still not for strangers

  const d = await admin({ do: 'blockVideo', url: `https://drive.google.com/open?id=${id}`, title: 'плохое' });
  await a.until(/event: closed\ndata: [^\n]*видео заблокировано/);
  const next = await make(devs.D, { access: 'link' }), a2 = await join(next, 'D');
  for (const how of [{}, { site: true }, { relay: true }]) assert.strictEqual((await a2.post('load', { url: `https://drive.google.com/uc?id=${id}`, ...how })).status, 403);
  assert.strictEqual((await a2.post('load', { url: `https://drive.google.com/file/d/${id}x/view` })).status, 204); // only that one
  await admin({ do: 'unblockVideo', key: d.videos[0].key });
  assert.strictEqual((await a2.post('load', { url: `https://drive.google.com/uc?id=${id}` })).status, 204);
  a2.close();
});
