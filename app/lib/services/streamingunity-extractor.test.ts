import assert from 'node:assert/strict';
import test from 'node:test';
import { createCipheriv } from 'node:crypto';
import { extractStreamingUnityStreams, unityEpisodeIdentity, unityMediaSample, unityPageProps, unityPlaylistTarget } from './streamingunity-extractor.ts';

test('catalogue HTML metadata is parsed without evaluating remote JavaScript', () => {
  const props = unityPageProps('<div data-page="{&quot;props&quot;:{&quot;title&quot;:{&quot;name&quot;:&quot;Sinners &amp; Saints&quot;}}}"></div>');
  assert.equal(props.title.name, 'Sinners & Saints');
  assert.throws(() => unityPageProps('<html>Challenge</html>'));
});

test('exact TMDB, season and episode identity are required', () => {
  const props = { title: { id: 4937, slug: 'severance', type: 'tv', tmdb_id: 95396 }, loadedSeason: { id: 2249, number: 1, episodes: [{ id: 30088, number: 1, season_id: 2249 }] } };
  assert.deepEqual(unityEpisodeIdentity(props, '95396', 'tv', 1, 1), { id: 4937, slug: 'severance', episodeId: 30088 });
  for (const args of [['40075', 'tv', 1, 1], ['95396', 'tv', 2, 1], ['95396', 'tv', 1, 2], ['95396', 'movie']] as const) assert.throws(() => unityEpisodeIdentity(props, ...args));
});

test('public identity AES-128 is recognized; DRM and unexpected keys are rejected', () => {
  const base = 'https://vixcloud.cc/playlist/123';
  const prefix = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:42\n';
  const target = unityPlaylistTarget(prefix + '#EXT-X-KEY:METHOD=AES-128,URI="/storage/enc.key"\n#EXTINF:6,\nhttps://media.example/segment.html\n', base);
  assert.equal(target.variant, false);
  assert.equal(target.key?.url, 'https://vixcloud.cc/storage/enc.key');
  assert.equal(target.key?.iv.toString('hex'), '0000000000000000000000000000002a');
  for (const tag of ['METHOD=SAMPLE-AES,URI="/storage/enc.key"', 'METHOD=AES-128,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://license"', 'METHOD=AES-128,URI="https://keys.example/key"', 'METHOD=AES-128,URI="/storage/enc.key",IV=oops']) {
    assert.throws(() => unityPlaylistTarget(prefix + '#EXT-X-KEY:' + tag + '\nseg.html\n', base));
  }
  assert.throws(() => unityPlaylistTarget('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES\nseg.ts\n', base));
});

test('only a real programme fragment passes the decrypted-byte check', () => {
  const key = Buffer.alloc(16, 9), iv = Buffer.alloc(16, 3), clear = Buffer.alloc(1024);
  clear[0] = clear[188] = clear[376] = 0x47;
  const cipher = createCipheriv('aes-128-cbc', key, iv); cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(clear), cipher.final()]);
  assert.equal(unityMediaSample(encrypted, key, iv), true);
  assert.equal(unityMediaSample(encrypted, Buffer.alloc(16, 8), iv), false);
  assert.equal(unityMediaSample(Buffer.from('<html>Unavailable</html>')), false);
  assert.equal(unityMediaSample(encrypted.subarray(0, 1023), key, iv), false);
});

test('invalid IDs fail before network or browser work', async () => {
  for (const args of [['../secret', 'movie'], ['95396', 'tv', 1, 0], ['95396', 'tv', 1.5, 1]] as const) {
    const result = await extractStreamingUnityStreams(...args); assert.equal(result.success, false); assert.deepEqual(result.sources, []);
  }
});
