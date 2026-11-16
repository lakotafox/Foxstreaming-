/**
 * Torrentio Search Service
 *
 * Torrentio provides a free API to search for torrents by IMDB ID.
 * Returns magnet links with quality information (4K, 1080p, 720p, etc.)
 *
 * Endpoint: https://torrentio.strem.fun/stream/{type}/{imdbId}.json
 */

interface TorrentioStream {
  name: string;
  title: string;
  infoHash: string;
  fileIdx?: number;
  behaviorHints?: {
    bingeGroup?: string;
    filename?: string;
  };
}

interface TorrentioResponse {
  streams?: TorrentioStream[];
}

export interface TorrentResult {
  name: string;
  title: string;
  infoHash: string;
  magnetLink: string;
  quality: '4K' | '2160p' | '1080p' | '720p' | '480p' | 'unknown';
  size?: string;
  seeders?: number;
  source?: string;
  fileIdx?: number;
  filename?: string;
  language?: string;
}

const TORRENTIO_BASE = 'https://torrentio.strem.fun';

// Quality detection patterns
const QUALITY_PATTERNS: { pattern: RegExp; quality: TorrentResult['quality'] }[] = [
  { pattern: /4k|2160p|uhd/i, quality: '4K' },
  { pattern: /1080p|full\s*hd|fhd/i, quality: '1080p' },
  { pattern: /720p|hd/i, quality: '720p' },
  { pattern: /480p|sd/i, quality: '480p' },
];

/**
 * Parse quality from torrent name/title
 */
function parseQuality(text: string): TorrentResult['quality'] {
  for (const { pattern, quality } of QUALITY_PATTERNS) {
    if (pattern.test(text)) {
      return quality;
    }
  }
  return 'unknown';
}

/**
 * Parse size from torrent title (e.g., "2.5 GB")
 */
function parseSize(text: string): string | undefined {
  const sizeMatch = text.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|TB))/i);
  return sizeMatch ? sizeMatch[1] : undefined;
}

/**
 * Parse seeders from torrent title (e.g., "👤 125")
 */
function parseSeeders(text: string): number | undefined {
  const seedersMatch = text.match(/👤\s*(\d+)/);
  return seedersMatch ? parseInt(seedersMatch[1], 10) : undefined;
}

/**
 * Parse source/tracker from torrent name (e.g., "[YTS]", "[RARBG]")
 */
function parseSource(text: string): string | undefined {
  const sourceMatch = text.match(/\[([^\]]+)\]/);
  return sourceMatch ? sourceMatch[1] : undefined;
}

/**
 * Detect language from torrent name/title.
 * Returns a short label: 'Multi', 'Dual', a language name, or 'en' as default.
 */
function parseLanguage(text: string): string {
  // Multi / Dual audio
  if (/\b(multi(?:[-. ]?(?:audio|lang|subs?))?)\b/i.test(text)) return 'Multi';
  if (/\b(dual[-. ]?audio|dual)\b/i.test(text)) return 'Dual';
  // Specific non-English languages
  if (/\b(german|deutsch|ger)\b/i.test(text)) return 'German';
  if (/\b(french|fran[cç]ais|fre|vff|vfq|truefrench)\b/i.test(text)) return 'French';
  if (/\b(spanish|espa[nñ]ol|spa|latino|lat)\b/i.test(text)) return 'Spanish';
  if (/\b(italian|italiano|ita)\b/i.test(text)) return 'Italian';
  if (/\b(portuguese|portugu[eê]s|por|ptbr)\b/i.test(text)) return 'Portuguese';
  if (/\b(russian|rus)\b/i.test(text)) return 'Russian';
  if (/\b(hindi|hin)\b/i.test(text)) return 'Hindi';
  if (/\b(japanese|jpn|jap)\b/i.test(text)) return 'Japanese';
  if (/\b(korean|kor)\b/i.test(text)) return 'Korean';
  if (/\b(chinese|chi|mandarin)\b/i.test(text)) return 'Chinese';
  if (/\b(arabic|ara)\b/i.test(text)) return 'Arabic';
  if (/\b(turkish|tur)\b/i.test(text)) return 'Turkish';
  if (/\b(polish|pol)\b/i.test(text)) return 'Polish';
  if (/\b(dutch|dut|nld)\b/i.test(text)) return 'Dutch';
  return 'en';
}

/**
 * Check if torrent has browser-incompatible audio (DTS, TrueHD, Atmos)
 * Returns true if audio is likely incompatible with browser playback
 */
export function hasIncompatibleAudio(text: string): boolean {
  return /\b(DTS[-. ]?HD|TrueHD|Atmos|DTS[-. ]?X|DTS)\b/i.test(text)
    && !/\b(AAC|AC3|EAC3|E-AC-3|DD[P+]?5\.1|DD[P+]?7\.1)\b/i.test(text);
}

/**
 * Check if torrent has browser-compatible audio (AAC, AC3, EAC3)
 */
export function hasCompatibleAudio(text: string): boolean {
  return /\b(AAC|AC3|EAC3|E-AC-3|DD[P+]?5\.1|DD[P+]?7\.1)\b/i.test(text);
}

/**
 * Pick the video file Torrentio listed for this title.
 * A collection torrent holds several films, so "the largest file" can be a different film.
 */
export function pickListedFile<T extends { id: number; path: string; bytes: number }>(
  videoFiles: T[],
  torrent: TorrentResult
): T | null {
  if (videoFiles.length <= 1) return videoFiles[0] || null;

  const baseName = (path: string) => (path.split('/').pop() || '').toLowerCase();
  const listedName = torrent.filename ? baseName(torrent.filename) : '';
  const byName = listedName ? videoFiles.find((f) => baseName(f.path) === listedName) : undefined;
  if (byName) return byName;

  // Real-Debrid numbers a torrent's files from 1, Torrentio from 0
  const byIndex = torrent.fileIdx !== undefined ? videoFiles.find((f) => f.id === torrent.fileIdx! + 1) : undefined;
  if (byIndex) return byIndex;

  // One main file plus samples or extras: the largest is the title. Several large files: no way to tell.
  const sorted = [...videoFiles].sort((a, b) => b.bytes - a.bytes);
  return sorted[1].bytes < sorted[0].bytes * 0.5 ? sorted[0] : null;
}

/**
 * Convert info hash to magnet link
 */
function infoHashToMagnet(infoHash: string, name?: string): string {
  const trackers = [
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://open.stealth.si:80/announce',
    'udp://tracker.torrent.eu.org:451/announce',
    'udp://tracker.bittor.pw:1337/announce',
    'udp://public.popcorn-tracker.org:6969/announce',
    'udp://tracker.dler.org:6969/announce',
    'udp://exodus.desync.com:6969',
    'udp://open.demonii.com:1337/announce',
  ];

  let magnet = `magnet:?xt=urn:btih:${infoHash}`;

  if (name) {
    magnet += `&dn=${encodeURIComponent(name)}`;
  }

  for (const tracker of trackers) {
    magnet += `&tr=${encodeURIComponent(tracker)}`;
  }

  return magnet;
}

/**
 * Search for torrents by IMDB ID
 *
 * @param imdbId - IMDB ID (e.g., "tt0111161")
 * @param type - Content type ("movie" or "series")
 * @param season - Season number (for series)
 * @param episode - Episode number (for series)
 * @returns Array of torrent results sorted by quality (4K first)
 */
export async function searchTorrentio(
  imdbId: string,
  type: 'movie' | 'series',
  season?: number,
  episode?: number
): Promise<TorrentResult[]> {
  // Build the URL
  let url = `${TORRENTIO_BASE}/stream/${type}/${imdbId}`;

  if (type === 'series' && season !== undefined && episode !== undefined) {
    url += `:${season}:${episode}`;
  }

  url += '.json';

  console.log(`[Torrentio] Searching: ${url}`);

  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      console.error(`[Torrentio] HTTP error: ${response.status}`);
      return [];
    }

    const data: TorrentioResponse = await response.json();

    if (!data.streams || data.streams.length === 0) {
      console.log('[Torrentio] No streams found');
      return [];
    }

    console.log(`[Torrentio] Found ${data.streams.length} streams`);

    // Parse and transform streams
    const results: TorrentResult[] = data.streams.map((stream) => {
      const combinedText = `${stream.name} ${stream.title}`;
      const quality = parseQuality(combinedText);
      const size = parseSize(stream.title);
      const seeders = parseSeeders(stream.title);
      const source = parseSource(stream.name);

      return {
        name: stream.name,
        title: stream.title,
        infoHash: stream.infoHash,
        magnetLink: infoHashToMagnet(
          stream.infoHash,
          stream.behaviorHints?.filename || stream.name
        ),
        quality,
        size,
        seeders,
        source,
        fileIdx: stream.fileIdx,
        filename: stream.behaviorHints?.filename,
        language: parseLanguage(combinedText),
      };
    });

    // Sort by quality (4K first, then 1080p, etc.) and seeders
    const qualityOrder: Record<TorrentResult['quality'], number> = {
      '4K': 0,
      '2160p': 0,
      '1080p': 1,
      '720p': 2,
      '480p': 3,
      unknown: 4,
    };

    results.sort((a, b) => {
      const qualityDiff = qualityOrder[a.quality] - qualityOrder[b.quality];
      if (qualityDiff !== 0) return qualityDiff;

      // If same quality, sort by seeders (higher is better)
      const seedersA = a.seeders || 0;
      const seedersB = b.seeders || 0;
      return seedersB - seedersA;
    });

    return results;
  } catch (error) {
    console.error('[Torrentio] Search error:', error);
    return [];
  }
}

/**
 * Get only 4K/high quality torrents
 */
export async function search4KTorrents(
  imdbId: string,
  type: 'movie' | 'series',
  season?: number,
  episode?: number
): Promise<TorrentResult[]> {
  const results = await searchTorrentio(imdbId, type, season, episode);

  // Filter for 4K and 1080p only
  return results.filter(
    (r) => r.quality === '4K' || r.quality === '2160p' || r.quality === '1080p'
  );
}

/**
 * Get the best quality torrent available
 */
export async function getBestTorrent(
  imdbId: string,
  type: 'movie' | 'series',
  season?: number,
  episode?: number
): Promise<TorrentResult | null> {
  const results = await searchTorrentio(imdbId, type, season, episode);

  if (results.length === 0) {
    return null;
  }

  // Results are already sorted by quality, return the first one
  return results[0];
}
