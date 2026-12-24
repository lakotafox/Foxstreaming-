/**
 * Videasy compatibility entry point. Its former .net infrastructure was retired
 * in September 2026. Current public Vidy playback is resolved and checked in an
 * isolated browser; retired Neon/Yoru endpoints are never tried for minutes.
 */
import { extractCurrentVidyStreams } from './videasy-browser-extractor';
import type { VidyResult, VidyStream } from './videasy-browser-extractor';

export const LANGUAGE_NAMES: Record<string, string> = {
  en: 'Original', de: 'German', fr: 'French', hi: 'Hindi', es: 'Spanish',
};
const SERVERS = [
  ['Miami', 'en'], ['Boise', 'en'], ['Nashville', 'en'], ['Chicago', 'en'],
  ['Vegas', 'en'], ['Reno', 'en'], ['Oakland', 'en'], ['Seattle', 'en'],
  ['Phoenix', 'en'], ['Atlanta', 'en'], ['Portland', 'en'], ['Austin', 'en'],
  ['Dallas', 'en'], ['Munich', 'de'], ['Berlin', 'de'], ['Paris', 'fr'],
  ['Delhi', 'hi'], ['Cancun', 'es'],
];
export const VIDEASY_SOURCES = SERVERS.map(([name, language], priority) => ({
  name, endpoint: name.toLowerCase(), language, languageName: LANGUAGE_NAMES[language],
  priority: priority + 1, movieOnly: false,
}));

async function getSeasonFirstEpisode(tmdbId: string, seasonNumber: number): Promise<number> {
  try {
    const apiKey = process.env.NEXT_PUBLIC_TMDB_API_KEY;
    if (!apiKey) return 1;

    const url = `https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}?api_key=${apiKey}`;
    
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(url, {
      signal: controller.signal,
      next: { revalidate: 86400 },
    });

    clearTimeout(timeoutId);

    if (!response.ok) return 1;

    const data = await response.json();
    
    // Get the first episode's episode_number
    if (data.episodes && data.episodes.length > 0) {
      const firstEpNum = data.episodes[0].episode_number;
      console.log(`[Videasy] Season ${seasonNumber} first episode number: ${firstEpNum}`);
      return firstEpNum;
    }
    
    return 1;
  } catch {
    return 1;
  }
}


async function relativeEpisode(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<number | undefined> {
  if (type !== 'tv' || season === undefined || episode === undefined) return episode;
  const first = await getSeasonFirstEpisode(tmdbId, season);
  return first > 1 && episode >= first ? episode - first + 1 : episode;
}

export async function extractVideasyStreams(
  tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number,
  _includeAllLanguages: boolean = true, signal?: AbortSignal
): Promise<VidyResult> {
  return extractCurrentVidyStreams(tmdbId, type, season, await relativeEpisode(tmdbId, type, season, episode), undefined, signal);
}

export async function fetchVideasySourceByName(
  sourceName: string, tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number, signal?: AbortSignal
): Promise<VidyStream | null> {
  const plainName = sourceName.replace(/^Vidy /, '').split(' (')[0];
  const server = VIDEASY_SOURCES.find(source => source.name === plainName);
  if (!server) return null;
  const result = await extractCurrentVidyStreams(tmdbId, type, season,
    await relativeEpisode(tmdbId, type, season, episode), server.name, signal);
  return result.sources[0] || null;
}
