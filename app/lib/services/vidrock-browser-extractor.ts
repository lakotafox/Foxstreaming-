import { queuedPublicPlayer, validPublicPlayerIdentity, type PublicPlayerResult } from './bounded-public-player-extractor';

/** VidRock's normal public player, with programme buffering stopped at the
 * manifest request. The site's own delivery URLs are retained unmodified.
 */
export function extractVidRockStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<PublicPlayerResult> {
  if (!validPublicPlayerIdentity(tmdbId, type, season, episode)) return Promise.resolve({ success: false, sources: [], error: 'Invalid VidRock programme identifier' });
  return queuedPublicPlayer(['vidrock', tmdbId, type, season, episode].join(':'), {
    name: 'VidRock (Original)', origin: 'https://vidrock.net',
    pagePath: type === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}/${season}/${episode}`,
    browserHosts: ['vidrock.net', 'api.themoviedb.org', 'stats.vidrock.to', 'sub.vdrk.site', 'cache.vdrk.site'],
    isMediaCandidate: url => url.hostname === 'belfast.armadilloscp.workers.dev' ||
      url.hostname.endsWith('.slowcloud.live') || url.hostname === 'nexcloud.live',
  });
}
