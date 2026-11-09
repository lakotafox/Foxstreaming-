import { queuedPublicPlayer, validPublicPlayerIdentity, type PublicPlayerResult } from './bounded-public-player-extractor';

/** FMHY Cinejoy's current ordinary Nebula server; verified 2026-11-08.
 * Its HLS/fragment MIME types can be images; verification inspects the bytes.
 */
export function extractCinejoyStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<PublicPlayerResult> {
  if (!validPublicPlayerIdentity(tmdbId, type, season, episode)) return Promise.resolve({ success: false, sources: [], error: 'Invalid Cinejoy programme identifier' });
  return queuedPublicPlayer(['cinejoy', tmdbId, type, season, episode].join(':'), {
    name: 'Cinejoy Nebula (Original)', origin: 'https://cinejoy.pk',
    pagePath: type === 'movie' ? `/watch/movie/${tmdbId}` : `/watch/tv/${tmdbId}/${season}/${episode}`,
    browserHosts: ['cinejoy.pk', 'api.wing.st', 'subs.wing.st', 'api.themoviedb.org'],
    isMediaCandidate: url => url.hostname === 'nebula.bright67.online',
    prepare: async page => {
      await page.getByRole('button', { name: 'Servers', exact: true }).click({ timeout: 8000 });
      await page.getByRole('button', { name: 'Nebula', exact: true }).click({ timeout: 4000 });
    },
  });
}
