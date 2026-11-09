import assert from 'node:assert/strict';
import test from 'node:test';
import { publicPlayerAddress, publicPlayerPlaylist, publicPlayerSample, validPublicPlayerIdentity, verifyPublicPlayerMedia } from './bounded-public-player-extractor.ts';

test('public media guard excludes local, reserved and mapped addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.1.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '::1', '::ffff:8.8.8.8', 'fd00::1', 'fe80::1', '2001:db8::1']) assert.equal(publicPlayerAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(publicPlayerAddress(ip), true, ip);
});

test('programme fragments are checked, never merely the fMP4 init map', () => {
  const base = 'https://media.example/path/index.jpg';
  const parsed = publicPlayerPlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:8,\nseg.png\n', base);
  assert.deepEqual(parsed, { url: 'https://media.example/path/seg.png', variant: false });
  for (const text of ['<html>Challenge</html>', '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nseg.ts\n']) assert.throws(() => publicPlayerPlaylist(text, base));
});

test('MIME-disguised HLS is followed by contents and verifies actual MPEG-TS', async () => {
  const ts = Buffer.alloc(1024); ts[0] = ts[188] = ts[376] = 0x47;
  const payloads = new Map([
    ['https://media.example/master', Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nindex.jpg\n')],
    ['https://media.example/index.jpg', Buffer.from('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:8,\nfrag.png\n')],
    ['https://media.example/frag.png', ts],
  ]);
  const calls: Array<{ url: string; manifest: boolean }> = [];
  assert.equal(await verifyPublicPlayerMedia('https://media.example/master', {}, Date.now() + 1000, async (url, _headers, _deadline, manifest) => {
    calls.push({ url, manifest }); const payload = payloads.get(url); assert.ok(payload); return payload;
  }), 'hls');
  assert.equal(calls.at(-1)?.manifest, false);
  assert.equal(calls.some(call => call.url.endsWith('init.mp4')), false);
});

test('HTTP success, cover images and playlist-only output do not imply working video', async () => {
  assert.equal(publicPlayerSample(Buffer.from('<html>Access denied</html>')), false);
  assert.equal(publicPlayerSample(Buffer.from('ffd8ffe000104a4649460001', 'hex')), false);
  assert.equal(publicPlayerSample(Buffer.from('00000018737479706d73646800000000', 'hex')), true);
  await assert.rejects(verifyPublicPlayerMedia('https://media.example/master', {}, Date.now() + 1000, async (_url, _headers, _deadline, manifest) => Buffer.from(manifest ? '#EXTM3U\n#EXTINF:8,\nfrag.ts\n' : '<html>unavailable</html>')));
});

test('invalid identities fail before launching any browser', () => {
  assert.equal(validPublicPlayerIdentity('../token', 'movie'), false);
  assert.equal(validPublicPlayerIdentity('40075', 'tv', 1, 0), false);
  assert.equal(validPublicPlayerIdentity('40075', 'tv', NaN, 1), false);
  assert.equal(validPublicPlayerIdentity('40075', 'tv', 1, 1), true);
});
