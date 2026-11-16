/**
 * Real-Debrid Stream Extractor
 *
 * Combines Torrentio search with Real-Debrid to provide premium 4K streams.
 *
 * Flow:
 * 1. Get IMDB ID for content (passed from frontend)
 * 2. Query Torrentio for available torrents
 * 3. Filter/sort by quality (4K first, then 1080p, etc.)
 * 4. Check if torrent is cached on Real-Debrid (instant availability)
 * 5. If cached: unrestrict link to get direct streaming URL
 * 6. If not cached: add magnet, wait for download, then unrestrict
 * 7. Return as StreamSource with quality label
 */

import {
  validateApiKey,
  addMagnet,
  getTorrentInfo,
  selectTorrentFiles,
  unrestrictLink,
  checkInstantAvailability,
  deleteTorrent,
  getStreamingTranscode,
} from './realdebrid-api';
import { searchTorrentio, TorrentResult, hasIncompatibleAudio, hasCompatibleAudio, pickListedFile } from './torrentio-search';

interface StreamSource {
  quality: string;
  title: string;
  url: string;
  directUrl?: string;
  type: 'hls' | 'mp4';
  referer?: string;
  requiresSegmentProxy: boolean;
  status?: 'working' | 'down' | 'unknown';
  language?: string;
  isPremium?: boolean;
}

interface StreamResult {
  url: string;
  isHls: boolean;
}

interface ExtractionResult {
  success: boolean;
  sources: StreamSource[];
  error?: string;
}

// Maximum number of sources to return
const MAX_SOURCES = 8;

// Timeout for waiting on non-cached torrents (ms). A cached torrent is ready in seconds; one that is not will not
// finish a film in a minute, and the whole lookup waits for the slowest torrent, so keep this well under callers' timeouts.
const TORRENT_TIMEOUT = 20000;

/**
 * Extract streams using Real-Debrid
 *
 * @param imdbId - IMDB ID (e.g., "tt0111161")
 * @param tmdbId - TMDB ID (for logging)
 * @param type - Content type ("movie" or "tv")
 * @param apiKey - Real-Debrid API key
 * @param season - Season number (for TV)
 * @param episode - Episode number (for TV)
 */
export async function extractRealDebridStreams(
  imdbId: string,
  tmdbId: string,
  type: 'movie' | 'tv',
  apiKey: string,
  season?: number,
  episode?: number
): Promise<ExtractionResult> {
  console.log(`[RealDebrid] Starting extraction for IMDB:${imdbId} TMDB:${tmdbId}`);

  // Validate API key first. A connection error (not a rejected key) is retried twice, so one
  // network blip does not turn into "no premium sources" for the whole lookup.
  for (let attempt = 1; ; attempt++) {
    try {
      const userInfo = await validateApiKey(apiKey);
      console.log(`[RealDebrid] API key valid for user: ${userInfo.username}`);
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid API key';
      const isNetworkError = error instanceof TypeError || /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network/i.test(message);
      if (isNetworkError && attempt < 3) {
        console.warn(`[RealDebrid] API key check: ${message}, retry ${attempt}/2`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      console.error(`[RealDebrid] API key validation failed: ${message}`);
      return { success: false, sources: [], error: message };
    }
  }

  // Search Torrentio for torrents
  const torrentType = type === 'tv' ? 'series' : 'movie';
  const torrents = await searchTorrentio(imdbId, torrentType, season, episode);

  if (torrents.length === 0) {
    console.log('[RealDebrid] No torrents found on Torrentio');
    return { success: false, sources: [], error: 'No torrents available' };
  }

  console.log(`[RealDebrid] Found ${torrents.length} torrents, processing in parallel`);

  const processedHashes = new Set<string>();
  const uniqueTorrents: typeof torrents = [];

  // Deduplicate torrents by hash
  for (const torrent of torrents.slice(0, MAX_SOURCES * 2)) {
    if (!processedHashes.has(torrent.infoHash)) {
      processedHashes.add(torrent.infoHash);
      uniqueTorrents.push(torrent);
    }
  }

  // Process ALL torrents in parallel and collect results as they complete
  const sources: StreamSource[] = [];

  await Promise.all(
    uniqueTorrents.slice(0, MAX_SOURCES).map(async (torrent) => {
      try {
        const source = await processTorrent(torrent, apiKey, season, episode);
        if (source) {
          sources.push(source);
          console.log(`[RealDebrid] Added source: ${source.quality} - ${source.title}`);
        }
      } catch (error) {
        console.error(`[RealDebrid] Failed to process torrent ${torrent.name}:`, error);
      }
    })
  );

  // Sort by quality (4K first, then 1080p, etc.)
  sources.sort((a, b) => {
    const qualityOrder: Record<string, number> = { '4K': 0, '2160p': 0, '1080p': 1, '720p': 2, '480p': 3 };
    const aOrder = qualityOrder[a.quality] ?? 4;
    const bOrder = qualityOrder[b.quality] ?? 4;
    return aOrder - bOrder;
  });

  if (sources.length === 0) {
    return { success: false, sources: [], error: 'No cached torrents available' };
  }

  console.log(`[RealDebrid] Returning ${sources.length} sources`);
  return { success: true, sources };
}

/**
 * Process a single torrent and return a stream source
 */
async function processTorrent(
  torrent: TorrentResult,
  apiKey: string,
  season?: number,
  episode?: number
): Promise<StreamSource | null> {
  console.log(`[RealDebrid] Processing: ${torrent.quality} - ${torrent.name}`);

  try {
    // Try to check instant availability (cached on Real-Debrid)
    // Note: RD sometimes disables this endpoint, so we catch errors and proceed anyway
    let isCached = false;
    let cached: Record<string, any> = {};

    try {
      cached = await checkInstantAvailability(torrent.infoHash, apiKey);
      isCached = Object.keys(cached).length > 0;
      console.log(`[RealDebrid] ${torrent.infoHash.substring(0, 8)}... cached: ${isCached}`);
    } catch (cacheErr) {
      // Cache API might be down - still try via magnet
      console.log(`[RealDebrid] Cache check failed, trying magnet: ${cacheErr instanceof Error ? cacheErr.message : cacheErr}`);
    }

    let streamResult: StreamResult;

    if (isCached && Object.keys(cached).length > 0) {
      // FAST PATH: Torrent is cached - instant streaming
      streamResult = await getStreamFromCached(torrent, cached, apiKey, season, episode);
    } else {
      // SLOW PATH: Try via magnet - might need to download
      streamResult = await getStreamFromMagnet(torrent, apiKey, season, episode);
    }

    if (!streamResult.url) {
      return null;
    }

    // Build quality label
    const qualityLabel = buildQualityLabel(torrent);

    // Log the stream type for debugging
    console.log(`[RealDebrid] Stream type: ${streamResult.isHls ? 'HLS' : 'MP4'}, URL: ${streamResult.url.substring(0, 80)}...`);

    const lang = torrent.language || 'en';
    const langSuffix = lang !== 'en' ? ` 🌐 ${lang}` : '';

    return {
      quality: torrent.quality,
      title: `RD ${qualityLabel}${langSuffix}${torrent.source ? ` [${torrent.source}]` : ''}`,
      url: streamResult.url,
      directUrl: streamResult.url,
      type: streamResult.isHls ? 'hls' : 'mp4',
      requiresSegmentProxy: false, // RD streams don't need our proxy
      status: 'working',
      language: lang,
      isPremium: true,
    };
  } catch (error) {
    console.error(`[RealDebrid] Error processing torrent:`, error);
    return null;
  }
}

/**
 * Get stream URL from cached torrent
 */
async function getStreamFromCached(
  torrent: TorrentResult,
  cached: Record<string, any>,
  apiKey: string,
  season?: number,
  episode?: number
): Promise<StreamResult> {
  // Cached data structure varies, try to find the best video file
  // Format: { "rd": [{ "file1": {...}, "file2": {...} }] }
  const rdCached = cached.rd || cached;

  if (!rdCached || !Array.isArray(rdCached)) {
    throw new Error('Invalid cached data structure');
  }

  // Collect all video files from cached data
  const videoFiles: Array<{ id: number; filename: string; filesize: number }> = [];

  for (const variant of rdCached) {
    for (const [fileId, fileInfo] of Object.entries(variant)) {
      const info = fileInfo as { filename?: string; filesize?: number };
      const filename = info.filename || '';

      if (isVideoFile(filename)) {
        videoFiles.push({
          id: parseInt(fileId, 10),
          filename,
          filesize: info.filesize || 0,
        });
      }
    }
  }

  if (videoFiles.length === 0) {
    throw new Error('No video file found in cached data');
  }

  // Try to find the specific episode file
  let bestFile: { id: number; filename: string; filesize: number } | null = null;

  if (season !== undefined && episode !== undefined) {
    // Convert to the format expected by findEpisodeFile
    const filesForMatching = videoFiles.map((f) => ({
      id: f.id,
      path: f.filename,
      bytes: f.filesize,
    }));

    const episodeFile = findEpisodeFile(filesForMatching, season, episode);
    if (episodeFile) {
      bestFile = videoFiles.find((f) => f.id === episodeFile.id) || null;
      if (bestFile) {
        console.log(`[RealDebrid] Selecting cached episode file: ${bestFile.filename}`);
      }
    }
  }

  // No episode match (or a film): take the file Torrentio listed
  if (!bestFile) {
    const listed = pickListedFile(videoFiles.map((f) => ({ id: f.id, path: f.filename, bytes: f.filesize })), torrent);
    bestFile = listed ? videoFiles.find((f) => f.id === listed.id) || null : null;
    if (!bestFile) {
      throw new Error('Cannot tell which file in the torrent is the requested title');
    }
    console.log(`[RealDebrid] Selecting listed file: ${bestFile.filename}`);
  }

  // Add magnet to get the link
  const magnetResult = await addMagnet(torrent.magnetLink, apiKey);
  const torrentId = magnetResult.id;

  try {
    // Select the specific file
    await selectTorrentFiles(torrentId, bestFile.id.toString(), apiKey);

    // Wait a moment for selection to process
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // Get torrent info to get the link
    const info = await getTorrentInfo(torrentId, apiKey);

    if (info.links && info.links.length > 0) {
      // Unrestrict the link to get file ID
      const unrestricted = await unrestrictLink(info.links[0], apiKey);

      // Check if file is streamable (RD can't transcode DV/HDR content)
      if (unrestricted.streamable === 1) {
        // Get streaming HLS URL - try multiple transcode options for audio compatibility
        try {
          const streaming = await getStreamingTranscode(unrestricted.id, apiKey);

          // Try HLS (Apple) first - best compatibility
          if (streaming.apple?.full) {
            console.log(`[RealDebrid] Got HLS stream: ${streaming.apple.full.substring(0, 60)}...`);
            return { url: streaming.apple.full, isHls: true };
          }

          // Try DASH as fallback
          if (streaming.dash?.full) {
            console.log(`[RealDebrid] Got DASH stream: ${streaming.dash.full.substring(0, 60)}...`);
            return { url: streaming.dash.full, isHls: false };
          }

          // Try liveMP4 (transcoded MP4 with compatible audio)
          if (streaming.liveMP4?.full) {
            console.log(`[RealDebrid] Got liveMP4 stream: ${streaming.liveMP4.full.substring(0, 60)}...`);
            return { url: streaming.liveMP4.full, isHls: false };
          }

          // Try h264WebM
          if (streaming.h264WebM?.full) {
            console.log(`[RealDebrid] Got h264WebM stream: ${streaming.h264WebM.full.substring(0, 60)}...`);
            return { url: streaming.h264WebM.full, isHls: false };
          }

          console.warn('[RealDebrid] No transcode options available, using direct link (audio may not work)');
        } catch (streamErr) {
          console.warn('[RealDebrid] Streaming transcode failed, using direct link (audio may not work):', streamErr);
        }
      } else {
        console.log(`[RealDebrid] File not streamable (DV/HDR content), using direct link (audio may not work in browser)`);
      }

      // Fallback to direct download - WARNING: audio codec may be incompatible
      console.log(`[RealDebrid] Using direct MP4 link: ${unrestricted.download.substring(0, 60)}...`);
      return { url: unrestricted.download, isHls: false };
    }

    throw new Error('No links available');
  } finally {
    // Clean up - delete the torrent
    try {
      await deleteTorrent(torrentId, apiKey);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Get stream URL by adding magnet and waiting for download
 */
async function getStreamFromMagnet(
  torrent: TorrentResult,
  apiKey: string,
  season?: number,
  episode?: number
): Promise<StreamResult> {
  console.log(`[RealDebrid] Adding magnet for non-cached torrent...`);

  const magnetResult = await addMagnet(torrent.magnetLink, apiKey);
  const torrentId = magnetResult.id;

  const startTime = Date.now();

  try {
    // Poll for status
    while (Date.now() - startTime < TORRENT_TIMEOUT) {
      const info = await getTorrentInfo(torrentId, apiKey);

      if (info.status === 'waiting_files_selection') {
        // Select video files
        const videoFiles = info.files
          .filter((f) => isVideoFile(f.path))
          .map((f) => f.id);

        if (videoFiles.length > 0) {
          // Try to find the specific episode file
          let selectedFile: { id: number; path: string; bytes: number } | null = null;

          if (season !== undefined && episode !== undefined) {
            selectedFile = findEpisodeFile(info.files, season, episode);
          }

          if (selectedFile) {
            console.log(`[RealDebrid] Selecting episode file: ${selectedFile.path}`);
            await selectTorrentFiles(torrentId, selectedFile.id.toString(), apiKey);
          } else {
            // No episode match (or a film): take the file Torrentio listed
            const listed = pickListedFile(info.files.filter((f) => isVideoFile(f.path)), torrent);
            if (!listed) {
              throw new Error('Cannot tell which file in the torrent is the requested title');
            }
            console.log(`[RealDebrid] Selecting listed file: ${listed.path}`);
            await selectTorrentFiles(torrentId, listed.id.toString(), apiKey);
          }
        } else {
          await selectTorrentFiles(torrentId, 'all', apiKey);
        }
      } else if (info.status === 'downloaded') {
        // Ready to get link
        if (info.links && info.links.length > 0) {
          const unrestricted = await unrestrictLink(info.links[0], apiKey);

          // Check if file is streamable (RD can't transcode DV/HDR content)
          if (unrestricted.streamable === 1) {
            // Get streaming HLS URL - try multiple transcode options for audio compatibility
            try {
              const streaming = await getStreamingTranscode(unrestricted.id, apiKey);

              // Try HLS (Apple) first - best compatibility
              if (streaming.apple?.full) {
                console.log(`[RealDebrid] Got HLS stream: ${streaming.apple.full.substring(0, 60)}...`);
                return { url: streaming.apple.full, isHls: true };
              }

              // Try DASH as fallback
              if (streaming.dash?.full) {
                console.log(`[RealDebrid] Got DASH stream: ${streaming.dash.full.substring(0, 60)}...`);
                return { url: streaming.dash.full, isHls: false };
              }

              // Try liveMP4 (transcoded MP4 with compatible audio)
              if (streaming.liveMP4?.full) {
                console.log(`[RealDebrid] Got liveMP4 stream: ${streaming.liveMP4.full.substring(0, 60)}...`);
                return { url: streaming.liveMP4.full, isHls: false };
              }

              // Try h264WebM
              if (streaming.h264WebM?.full) {
                console.log(`[RealDebrid] Got h264WebM stream: ${streaming.h264WebM.full.substring(0, 60)}...`);
                return { url: streaming.h264WebM.full, isHls: false };
              }

              console.warn('[RealDebrid] No transcode options available, using direct link (audio may not work)');
            } catch (streamErr) {
              console.warn('[RealDebrid] Streaming transcode failed, using direct link (audio may not work):', streamErr);
            }
          } else {
            console.log(`[RealDebrid] File not streamable (DV/HDR content), using direct link (audio may not work in browser)`);
          }

          // Fallback to direct download - WARNING: audio codec may be incompatible
          console.log(`[RealDebrid] Using direct MP4 link: ${unrestricted.download.substring(0, 60)}...`);
          return { url: unrestricted.download, isHls: false };
        }
      } else if (
        info.status === 'error' ||
        info.status === 'magnet_error' ||
        info.status === 'virus' ||
        info.status === 'dead'
      ) {
        throw new Error(`Torrent failed with status: ${info.status}`);
      }

      // Still downloading, wait and retry
      console.log(`[RealDebrid] Status: ${info.status}, progress: ${info.progress}%`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    throw new Error('Timeout waiting for torrent download');
  } finally {
    // Clean up - delete the torrent
    try {
      await deleteTorrent(torrentId, apiKey);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Check if a filename is a video file
 */
function isVideoFile(filename: string): boolean {
  const videoExtensions = ['.mkv', '.mp4', '.avi', '.mov', '.wmv', '.webm', '.m4v'];
  const lowerFilename = filename.toLowerCase();
  return videoExtensions.some((ext) => lowerFilename.endsWith(ext));
}

/**
 * Find the video file matching the requested episode
 * Looks for patterns like "E20", "S04E20", "Episode 20", etc.
 */
function findEpisodeFile(
  files: Array<{ id: number; path: string; bytes: number }>,
  season: number,
  episode: number
): { id: number; path: string; bytes: number } | null {
  // Patterns to match episode numbers in filenames
  const patterns = [
    new RegExp(`S0*${season}E0*${episode}\\b`, 'i'),      // S04E20, S4E20
    new RegExp(`${season}x0*${episode}\\b`, 'i'),         // 4x20
    new RegExp(`\\bE0*${episode}\\b`, 'i'),               // E20 (if season already filtered)
    new RegExp(`Episode[\\s._-]*0*${episode}\\b`, 'i'),   // Episode 20
    new RegExp(`\\b0*${episode}\\b`),                     // Just the number (last resort)
  ];

  const videoFiles = files.filter((f) => isVideoFile(f.path));

  for (const pattern of patterns) {
    const match = videoFiles.find((f) => pattern.test(f.path));
    if (match) {
      console.log(`[RealDebrid] Found episode file: ${match.path}`);
      return match;
    }
  }

  return null;
}

/**
 * Build a quality label for display
 */
function buildQualityLabel(torrent: TorrentResult): string {
  let label = torrent.quality;

  if (torrent.size) {
    label += ` (${torrent.size})`;
  }

  // Add audio codec warning/info
  const text = `${torrent.name} ${torrent.title}`;
  if (hasIncompatibleAudio(text)) {
    label += ' ⚠️ DTS';
  } else if (hasCompatibleAudio(text)) {
    label += ' ✓ AAC';
  }

  return label;
}

/**
 * Server-side function to validate Real-Debrid key
 * Used by the API route to validate without exposing the key client-side
 */
export async function validateRealDebridKey(
  apiKey: string
): Promise<{ valid: boolean; username?: string; premium?: boolean; error?: string }> {
  try {
    const userInfo = await validateApiKey(apiKey);
    return {
      valid: true,
      username: userInfo.username,
      premium: userInfo.premium > 0,
    };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'Validation failed',
    };
  }
}
