import assert from 'node:assert/strict';
import test from 'node:test';
import { extractCurrentVidyStreams, isMediaSample, isPublicMediaAddress, playlistTarget } from './videasy-browser-extractor.ts';

test('only publicly routable media addresses pass the local-network guard', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.1.2', '192.168.1.1', '169.254.169.254', '100.100.1.1', '::1', '::ffff:127.0.0.1', 'fd12::1', 'fe80::1', '224.0.0.1']) {
    assert.equal(isPublicMediaAddress(ip), false, ip);
  }
  for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicMediaAddress(ip), true, ip);
});

test('HLS parsing resolves relative variants and media without confusing init maps', () => {
  assert.deepEqual(playlistTarget('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n720/index.m3u8\n', 'https://media.example/main.m3u8'), {
    url: 'https://media.example/720/index.m3u8', variant: true,
  });
  assert.deepEqual(playlistTarget('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nseg-001.m4s\n', 'https://media.example/720/index.m3u8'), {
    url: 'https://media.example/720/seg-001.m4s', variant: false,
  });
});

test('HTML, empty manifests and encrypted streams are rejected', () => {
  for (const body of ['<html>Access denied</html>', '#EXTM3U\n', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\nseg.ts\n', '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES\nseg.ts\n']) {
    assert.throws(() => playlistTarget(body, 'https://media.example/master.m3u8'));
  }
  assert.equal(playlistTarget('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\nseg.ts\n', 'https://media.example/m.m3u8').variant, false);
});

test('a successful HTTP response must contain actual TS or MP4 bytes', () => {
  assert.equal(isMediaSample(Buffer.from('<html>Not found</html>')), false);
  assert.equal(isMediaSample(Buffer.from('error')), false);
  assert.equal(isMediaSample(Buffer.from('000015886d6f6f66000000106d666864', 'hex')), true);
  const transport = new Uint8Array(1024); transport[0] = transport[188] = transport[376] = 0x47;
  assert.equal(isMediaSample(transport), true);
  transport[376] = 0; assert.equal(isMediaSample(transport), false);
});

test('invalid programme identifiers fail before launching a browser', async () => {
  for (const args of [['../secret', 'movie'], ['1018', 'tv', 1, 0], ['1018', 'tv', NaN, 1], ['1018', 'tv', 1.5, 1]] as const) {
    const result = await extractCurrentVidyStreams(...args);
    assert.equal(result.success, false); assert.equal(result.sources.length, 0);
  }
});
