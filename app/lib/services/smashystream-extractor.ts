/** Compatibility entry point for Smashy's current AnyEmbed public player. */
import { extractCurrentSmashyStreams, type CurrentSmashyResult, type CurrentSmashySource } from './current-smashy-extractor';

export const SMASHYSTREAM_ENABLED = true;
// Explicit diagnostics only until full proxy/download transport is reliable.
export const SMASHYSTREAM_AUTO_ENABLED = false;

export function extractSmashyStreamStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number, _imdbId?: string): Promise<CurrentSmashyResult> {
  return extractCurrentSmashyStreams(tmdbId, type, season, episode);
}

export async function fetchSmashyStreamSourceByName(sourceName: string, tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number, _imdbId?: string): Promise<CurrentSmashySource | null> {
  const result = await extractCurrentSmashyStreams(tmdbId, type, season, episode);
  // A named server must never silently return a different server.
  return result.sources.find(source => source.title === sourceName) || null;
}
