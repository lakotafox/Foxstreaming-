import assert from 'node:assert/strict';
import test from 'node:test';
import { extractCurrentSmashyStreams, isSmashyManifest, smashyDownstreamHost, smashyPlaybackHeaders, smashyPlaylistPrefix } from './current-smashy-extractor';

test('captures both ordinary HLS and the signed AnyEmbed proxy wrapper', () => {
  const wrapped = 'https://api.anyembed.xyz/api/proxy?url=' + encodeURIComponent('https://cdn.example/video/master.m3u8?signature=example');
  assert.equal(isSmashyManifest(wrapped), true);
  assert.equal(isSmashyManifest('https://cdn.example/master.m3u8?signature=example'), true);
  assert.equal(smashyDownstreamHost(wrapped), 'cdn.example');
  for (const url of ['https://api.anyembed.xyz/api/v1/stream/10331', 'http://cdn.example/master.m3u8', 'https://api.anyembed.xyz/api/proxy?url=invalid', 'https://cdn.example/segment.ts', 'https://example.com/search?url=https://cdn.example/master.m3u8']) {
    assert.equal(isSmashyManifest(url), false, url);
  }
});

test('long proxy manifests stop at a complete first URI, preserving preceding tags', () => {
  const first = '#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:6,\nhttps://example.test/api/proxy?url=first.ts\n';
  assert.equal(smashyPlaylistPrefix(first + '#EXTINF:6,\nsecond.ts\n'.repeat(100_000)), first);
  assert.equal(smashyPlaylistPrefix(first.slice(0, -1)), undefined);
  assert.equal(smashyPlaylistPrefix('<html>Access denied</html>\n'), undefined);
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=123\nvariant.m3u8\n';
  assert.equal(smashyPlaylistPrefix(master + 'second.m3u8\n'), master);
});

test('only playback context is retained, never guest/account credentials', () => {
  const all = { 'user-agent': 'test browser', referer: 'https://anyembed.xyz/embed/tmdb-movie-10331', origin: 'https://anyembed.xyz', cookie: 'private', authorization: 'private', 'x-api-key': 'private' };
  assert.deepEqual(smashyPlaybackHeaders(all), { 'User-Agent': 'test browser', Referer: all.referer });
  assert.deepEqual(smashyPlaybackHeaders({ referer: 'https://unrelated.example/', origin: 'https://unrelated.example/' }), { Referer: 'https://anyembed.xyz/' });
  assert.deepEqual(smashyPlaybackHeaders({ referer: 'invalid' }), { Referer: 'https://anyembed.xyz/' });
});

test('invalid programme identifiers never start the browser', async () => {
  for (const args of [['../secret', 'movie'], ['40075', 'tv', 1, 0], ['40075', 'tv', NaN, 1], ['40075', 'tv', 1.5, 1]] as const) {
    const result = await extractCurrentSmashyStreams(...args);
    assert.equal(result.success, false);
    assert.equal(result.sources.length, 0);
  }
});
