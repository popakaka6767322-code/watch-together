process.env.EMPTY_MS = '100';
const test = require('node:test');
const assert = require('node:assert');
const { server, rewritePlaylist, proxied, unsign, isPrivate, youtubeId, censor } = require('../server');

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

test('public rooms: lobby, owner rights, remote, queue, kick, reports', async (t) => {
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const devs = { A: 'a'.repeat(32), B: 'b'.repeat(32), C: 'c'.repeat(32), D: 'd'.repeat(32) };
  const call = (a, b) => fetch(`${base}/api/${a}`, { method: 'POST', body: JSON.stringify(b) });
  const make = async (dev, b) => (await (await call('create', { dev, ...b })).json()).room;
  // a viewer: an open event stream plus helpers
  const join = async (room, who) => {
    const ac = new AbortController();
    const res = await fetch(`${base}/events?room=${room}&dev=${devs[who]}&name=${who}`, { signal: ac.signal });
    if (res.status !== 200) return { status: res.status };
    const reader = res.body.getReader();
    const v = { status: 200, seen: '', close: () => ac.abort(), post: (a, b) => call(a, { room, dev: devs[who], name: who, ...b }) };
    v.until = async (re) => { while (!re.test(v.seen)) { const c = await reader.read(); if (c.done) throw new Error('stream ended'); v.seen += new TextDecoder().decode(c.value); } };
    return v;
  };

  assert.strictEqual((await call('create', {})).status, 400); // no device id
  const room = await make(devs.A, { name: 'Кино   вечер', public: true });
  const again = await call('create', { dev: devs.A });
  assert.strictEqual(again.status, 409); // one room per device, and the answer names it
  assert.strictEqual((await again.json()).room, room);
  const priv = await make(devs.D, { name: 'тайная', public: false });

  const a = await join(room, 'A');
  await a.until(/"owner":true/);
  const d = await join(priv, 'D');
  let lobby = await (await call('rooms', { dev: devs.A })).json();
  assert.deepStrictEqual(lobby.public.map((x) => x.name), ['Кино вечер']); // private and empty rooms are not listed
  assert.strictEqual(lobby.mine.length, 1);
  assert.strictEqual((await (await call('rooms', { q: 'КИНО' })).json()).public.length, 1);
  assert.strictEqual((await (await call('rooms', { q: 'футбол' })).json()).public.length, 0);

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
  await b.until(/"name":"Кино ночью","public":true,"remote":"host"/); // the owner's nickname does not rename the room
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

  // three reports from different devices take the room off the public list
  for (const w of ['B', 'C', 'D']) assert.strictEqual((await call('report', { room, dev: devs[w], reason: 'Спам' })).status, w === 'C' ? 403 : 204);
  assert.strictEqual((await call('report', { room, dev: 'e'.repeat(32), reason: 'Спам' })).status, 204);
  lobby = await (await call('rooms', {})).json();
  assert.strictEqual(lobby.public.length, 0);

  // closing the room ends everyone's stream
  assert.strictEqual((await a2.post('close', {})).status, 204);
  await b.until(/event: closed/);
  assert.strictEqual((await join(room, 'B')).status, 404);
  for (const v of [b, a2]) v.close();
});
