const test = require('node:test');
const assert = require('node:assert');
process.env.ROOM_PASSWORD = 'secret';
const { server, rewritePlaylist, proxied, unsign, isPrivate, youtubeId } = require('../server');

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

test('rooms need the password to create, and state and chat reach every viewer', async (t) => {
  await new Promise((r) => server.listen(0, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const create = (password) => fetch(`${base}/api/create`, { method: 'POST', body: JSON.stringify({ password }) });
  assert.strictEqual((await create('wrong')).status, 403);
  const { room } = await (await create('secret')).json();
  assert.strictEqual((await fetch(`${base}/events?room=nosuchroom`)).status, 404);
  const ac = new AbortController();
  const res = await fetch(`${base}/events?room=${room}`, { signal: ac.signal });
  const reader = res.body.getReader();
  let seen = '';
  const until = async (re) => { while (!re.test(seen)) seen += new TextDecoder().decode((await reader.read()).value); };
  await until(/event: state/);
  const post = (a, b) => fetch(`${base}/api/${a}`, { method: 'POST', body: JSON.stringify({ room, ...b }) });
  assert.strictEqual((await post('state', { playing: true, time: 42 })).status, 204);
  assert.strictEqual((await post('load', { url: 'javascript:alert(1)', site: true })).status, 400);
  assert.strictEqual((await post('load', { url: 'https://films.example/watch/1', site: true })).status, 204);
  await until(/"site":"https:\/\/films.example\/watch\/1"[^}]*"title":"films.example"/);
  await until(/"playing":true,"time":4\d/);
  assert.strictEqual((await post('chat', { name: 'A', text: 'привет' })).status, 204);
  await until(/привет/);
  assert.strictEqual((await post('state', { playing: true, time: -1 })).status, 400);
  assert.strictEqual((await post('load', { url: 'http://127.0.0.1/x' })).status, 422);
  ac.abort();
});
