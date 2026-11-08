import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateVidSrcProviderUrl, isPublicVidSrcAddress, vidSrcSourceApi,
  decodeVidSrcEnvelope, extractCurrentVidSrcStreams,
} from '../app/lib/services/vidsrc-current-extractor.ts';

test('provider-issued rotating CDN URLs are accepted without a per-title domain list', () => {
  for (const host of ['amberandaria.space', 'juniperandjuniper.space', 'ivoryinksandiron.space', 'pebblebeachpottery.space', 'new-pool.example.org']) {
    assert.equal(validateVidSrcProviderUrl(`https://${host}/master.m3u8?token=session`).hostname, host);
  }
  assert.equal(validateVidSrcProviderUrl('/player', 'https://vidsrc.sh/embed/').href, 'https://vidsrc.sh/player');
  for (const value of ['http://vidsrc.sh/', 'file:///etc/passwd', 'https://user:password@vidsrc.sh/', 'https://example.org:8443/', 'https://example.org:443/', 'https://127.0.0.1/', 'https://2130706433/', 'https://8.8.8.8/', 'https://[::1]/', 'https://localhost/', 'https://router.local/', 'https://x.internal/', 'https://home.arpa/', 'https://x.home.arpa/']) {
    assert.throws(() => validateVidSrcProviderUrl(value), undefined, value);
  }
});

test('DNS validation rejects private, mapped, reserved and non-address answers', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '104.18.1.23', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicVidSrcAddress(ip), true, ip);
  for (const ip of ['127.0.0.1', '10.2.3.4', '172.16.1.1', '172.31.2.3', '192.168.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.254', '0.0.0.0', '198.18.0.1', '192.0.2.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::', '3fff::1', 'not-an-ip']) assert.equal(isPublicVidSrcAddress(ip), false, ip);
});

test('TV requests include stream_urls flag and preserve exact season/episode identity', () => {
  const config = { streamBase: 'https://data.vidsrc.sh/api.php?type=tv&tmdb=40075', apiToken: 'fixture-token' };
  const url = vidSrcSourceApi(config, { data: { stream_urls_api_host: 'oakenorchard.space' } }, 'tv', 2, 7);
  assert.equal(url.origin, 'https://oakenorchard.space'); assert.equal(url.pathname, '/api.php');
  assert.equal(url.searchParams.get('type'), 'tv'); assert.equal(url.searchParams.get('tmdb'), '40075');
  assert.equal(url.searchParams.get('season'), '2'); assert.equal(url.searchParams.get('episode'), '7');
  assert.equal(url.searchParams.has('stream_urls'), true); assert.equal(url.searchParams.get('api_token'), 'fixture-token');
  const movie = vidSrcSourceApi({ api: 'https://data.vidsrc.sh/api.php?type=movie&tmdb=10331&stream_urls', apiToken: 'fixture-token' }, {}, 'movie');
  assert.equal(movie.searchParams.has('stream_urls'), true); assert.equal(movie.searchParams.has('season'), false);
  for (const host of ['127.0.0.1', 'localhost', 'user:pass@example.org', 'evil.example/path', 'evil.example:443', 'https://evil.example', 'evil.example?secret']) {
    assert.throws(() => vidSrcSourceApi(config, { data: { stream_urls_api_host: host } }, 'tv', 1, 1));
  }
});

test('invalid caller identities and oversized decoder envelopes fail before network/worker execution', async () => {
  assert.equal((await extractCurrentVidSrcStreams('https://example.org', 'movie')).success, false);
  assert.equal((await extractCurrentVidSrcStreams('1', 'tv', 1, 0)).success, false);
  assert.equal((await extractCurrentVidSrcStreams('1', 'tv', 1, 1.5)).success, false);
  await assert.rejects(decodeVidSrcEnvelope(new Uint8Array(65537), 'x'.repeat(30)), /limits/);
  await assert.rejects(decodeVidSrcEnvelope(new Uint8Array([1]), 'a'), /Invalid VidSrc envelope/);
});
