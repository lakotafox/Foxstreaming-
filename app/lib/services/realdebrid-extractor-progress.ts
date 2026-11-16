/**
 * Real-Debrid Stream Extractor with Progress Streaming
 *
 * Same as realdebrid-extractor.ts but with progress callbacks for SSE streaming.
 * This allows the frontend to show "Downloading: 45%..." and let user cancel.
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
import { searchTorrentio, TorrentResult, pickListedFile } from './torrentio-search';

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

interface ProgressData {
  torrentName?: string;
  status: string;
  progress: number;
  quality?: string;
  isCached?: boolean;
}

type ProgressCallback = (data: ProgressData) => void;
type CheckAborted = () => boolean;

// Maximum time to wait per torrent (removed hardcoded limit - user controls via cancel)
const MAX_POLL_TIME = 10 * 60 * 1000; // 10 minutes max (safety limit)

/**
 * Extract streams with progress reporting
 */
export async function extractRealDebridStreamsWithProgress(
  imdbId: string,
  _tmdbId: string, // Used for logging in production
  type: 'movie' | 'tv',
  apiKey: string,
  season?: number,
  episode?: number,
  onProgress?: ProgressCallback,
  checkAborted?: CheckAborted
): Promise<ExtractionResult> {
  const report = (data: ProgressData) => {
    if (onProgress && !checkAborted?.()) {
      onProgress(data);
    }
  };

  console.log(`[RealDebrid-Progress] Starting extraction for IMDB:${imdbId}`);
  report({ status: 'validating', progress: 0 });

  // Validate API key
  try {
    const userInfo = await validateApiKey(apiKey);
    console.log(`[RealDebrid-Progress] API key valid for: ${userInfo.username}`);
    report({ status: 'searching', progress: 5 });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid API key';
    return { success: false, sources: [], error: message };
  }

  // Check abort
  if (checkAborted?.()) {
    return { success: false, sources: [], error: 'Cancelled' };
  }

  // Search Torrentio
  const torrentType = type === 'tv' ? 'series' : 'movie';
  const torrents = await searchTorrentio(imdbId, torrentType, season, episode);

  if (torrents.length === 0) {
    return { success: false, sources: [], error: 'No torrents found' };
  }

  console.log(`[RealDebrid-Progress] Found ${torrents.length} torrents`);
  report({ status: 'found_torrents', progress: 10, torrentName: `Found ${torrents.length} torrents` });

  // Process torrents one by one (for cleaner progress reporting)
  // We try the best quality first and stop when we get a working stream
  const sources: StreamSource[] = [];
  const processedHashes = new Set<string>();

  for (let i = 0; i < Math.min(torrents.length, 5); i++) {
    const torrent = torrents[i];

    // Skip duplicates
    if (processedHashes.has(torrent.infoHash)) continue;
    processedHashes.add(torrent.infoHash);

    // Check abort
    if (checkAborted?.()) {
      break;
    }

    try {
      report({
        status: 'checking',
        progress: 15 + i * 10,
        quality: torrent.quality,
        torrentName: torrent.name.substring(0, 50),
      });

      const source = await processTorrentWithProgress(
        torrent,
        apiKey,
        season,
        episode,
        report,
        checkAborted
      );

      if (source) {
        sources.push(source);
        console.log(`[RealDebrid-Progress] Got source: ${source.quality}`);
        report({
          status: 'got_source',
          progress: 100,
          quality: source.quality,
          torrentName: torrent.name.substring(0, 50),
        });
        // Return first working source immediately
        break;
      }
    } catch (error) {
      console.error(`[RealDebrid-Progress] Torrent failed:`, error);
      // Continue to next torrent
    }
  }

  if (sources.length === 0) {
    return { success: false, sources: [], error: 'No working sources found' };
  }

  return { success: true, sources };
}

/**
 * Process a single torrent with progress reporting
 */
async function processTorrentWithProgress(
  torrent: TorrentResult,
  apiKey: string,
  season?: number,
  episode?: number,
  onProgress?: ProgressCallback,
  checkAborted?: CheckAborted
): Promise<StreamSource | null> {
  const report = (data: ProgressData) => {
    if (onProgress && !checkAborted?.()) {
      onProgress(data);
    }
  };

  // Check cache status
  let isCached = false;
  let cached: Record<string, any> = {};

  try {
    cached = await checkInstantAvailability(torrent.infoHash, apiKey);
    isCached = Object.keys(cached).length > 0;

    report({
      status: isCached ? 'cached' : 'not_cached',
      progress: 20,
      quality: torrent.quality,
      isCached,
      torrentName: torrent.name.substring(0, 50),
    });
  } catch {
    // Cache check failed, try magnet anyway
    report({
      status: 'cache_check_failed',
      progress: 20,
      quality: torrent.quality,
      torrentName: torrent.name.substring(0, 50),
    });
  }

  // Check abort
  if (checkAborted?.()) {
    return null;
  }

  let streamResult: StreamResult;

  if (isCached && Object.keys(cached).length > 0) {
    // FAST PATH: Instant streaming
    report({
      status: 'getting_stream',
      progress: 50,
      quality: torrent.quality,
      isCached: true,
      torrentName: '⚡ Instant stream!',
    });

    streamResult = await getStreamFromCached(torrent, cached, apiKey, season, episode);
  } else {
    // SLOW PATH: Need to download - show progress to user
    report({
      status: 'downloading',
      progress: 0,
      quality: torrent.quality,
      isCached: false,
      torrentName: `Downloading ${torrent.quality}...`,
    });

    streamResult = await getStreamFromMagnetWithProgress(
      torrent,
      apiKey,
      season,
      episode,
      report,
      checkAborted
    );
  }

  if (!streamResult.url) {
    return null;
  }

  // Build quality label
  let label = torrent.quality;
  if (torrent.size) {
    label += ` (${torrent.size})`;
  }

  return {
    quality: torrent.quality,
    title: `RD ${label}${torrent.source ? ` [${torrent.source}]` : ''}`,
    url: streamResult.url,
    directUrl: streamResult.url,
    type: streamResult.isHls ? 'hls' : 'mp4',
    requiresSegmentProxy: false,
    status: 'working',
    language: 'en',
    isPremium: true,
  };
}

/**
 * Get stream from cached torrent
 */
async function getStreamFromCached(
  torrent: TorrentResult,
  cached: Record<string, any>,
  apiKey: string,
  season?: number,
  episode?: number
): Promise<StreamResult> {
  const rdCached = cached.rd || cached;

  if (!rdCached || !Array.isArray(rdCached)) {
    throw new Error('Invalid cached data');
  }

  // Find video files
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
    throw new Error('No video file in cache');
  }

  // Find episode file, else the file Torrentio listed
  const listed = pickListedFile(videoFiles.map((f) => ({ id: f.id, path: f.filename, bytes: f.filesize })), torrent);
  let bestFile = listed ? videoFiles.find((f) => f.id === listed.id) : undefined;

  if (season !== undefined && episode !== undefined) {
    const filesForMatching = videoFiles.map((f) => ({
      id: f.id,
      path: f.filename,
      bytes: f.filesize,
    }));

    const episodeFile = findEpisodeFile(filesForMatching, season, episode);
    if (episodeFile) {
      bestFile = videoFiles.find((f) => f.id === episodeFile.id) || bestFile;
    }
  }

  if (!bestFile) {
    throw new Error('Cannot tell which file in the torrent is the requested title');
  }

  // Add magnet and get stream
  const magnetResult = await addMagnet(torrent.magnetLink, apiKey);
  const torrentId = magnetResult.id;

  try {
    await selectTorrentFiles(torrentId, bestFile.id.toString(), apiKey);
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const info = await getTorrentInfo(torrentId, apiKey);

    if (info.links && info.links.length > 0) {
      const unrestricted = await unrestrictLink(info.links[0], apiKey);
      return await getStreamUrl(unrestricted, apiKey);
    }

    throw new Error('No links available');
  } finally {
    try {
      await deleteTorrent(torrentId, apiKey);
    } catch {
      // Ignore
    }
  }
}

/**
 * Get stream from magnet with progress reporting
 */
async function getStreamFromMagnetWithProgress(
  torrent: TorrentResult,
  apiKey: string,
  season?: number,
  episode?: number,
  onProgress?: ProgressCallback,
  checkAborted?: CheckAborted
): Promise<StreamResult> {
  const report = (data: ProgressData) => {
    if (onProgress && !checkAborted?.()) {
      onProgress(data);
    }
  };

  const magnetResult = await addMagnet(torrent.magnetLink, apiKey);
  const torrentId = magnetResult.id;

  const startTime = Date.now();

  try {
    // Poll for status - NO HARDCODED TIMEOUT - user cancels when they want
    while (Date.now() - startTime < MAX_POLL_TIME) {
      // Check if user cancelled
      if (checkAborted?.()) {
        console.log('[RealDebrid-Progress] User cancelled');
        throw new Error('Cancelled by user');
      }

      const info = await getTorrentInfo(torrentId, apiKey);

      if (info.status === 'waiting_files_selection') {
        // Select files
        const videoFiles = info.files.filter((f) => isVideoFile(f.path));

        if (videoFiles.length > 0) {
          let selectedFile: { id: number; path: string; bytes: number } | null = null;

          if (season !== undefined && episode !== undefined) {
            selectedFile = findEpisodeFile(info.files, season, episode);
          }

          if (selectedFile) {
            await selectTorrentFiles(torrentId, selectedFile.id.toString(), apiKey);
          } else {
            const listed = pickListedFile(videoFiles, torrent);
            if (!listed) {
              throw new Error('Cannot tell which file in the torrent is the requested title');
            }
            await selectTorrentFiles(torrentId, listed.id.toString(), apiKey);
          }
        } else {
          await selectTorrentFiles(torrentId, 'all', apiKey);
        }

        report({
          status: 'downloading',
          progress: 0,
          quality: torrent.quality,
          isCached: false,
          torrentName: 'Starting download...',
        });
      } else if (info.status === 'downloading' || info.status === 'queued') {
        // IMPORTANT: Send progress to frontend!
        const progress = info.progress || 0;
        const seeders = info.seeders || 0;
        const speed = info.speed ? `${(info.speed / 1024 / 1024).toFixed(1)} MB/s` : '';

        report({
          status: 'downloading',
          progress,
          quality: torrent.quality,
          isCached: false,
          torrentName: `${progress}%${speed ? ` • ${speed}` : ''}${seeders ? ` • ${seeders} seeders` : ''}`,
        });

        console.log(`[RealDebrid-Progress] Downloading: ${progress}% (${seeders} seeders, ${speed})`);
      } else if (info.status === 'downloaded') {
        // Ready!
        report({
          status: 'processing',
          progress: 95,
          quality: torrent.quality,
          torrentName: 'Processing stream...',
        });

        if (info.links && info.links.length > 0) {
          const unrestricted = await unrestrictLink(info.links[0], apiKey);
          return await getStreamUrl(unrestricted, apiKey);
        }
      } else if (['error', 'magnet_error', 'virus', 'dead'].includes(info.status)) {
        throw new Error(`Torrent failed: ${info.status}`);
      }

      // Wait before next poll
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    throw new Error('Download timed out (10 min max)');
  } finally {
    try {
      await deleteTorrent(torrentId, apiKey);
    } catch {
      // Ignore
    }
  }
}

/**
 * Get stream URL from unrestricted link (with transcode fallbacks)
 */
async function getStreamUrl(
  unrestricted: { id: string; download: string; streamable?: number },
  apiKey: string
): Promise<StreamResult> {
  // Check if streamable (RD can't transcode DV/HDR)
  if (unrestricted.streamable === 1) {
    try {
      const streaming = await getStreamingTranscode(unrestricted.id, apiKey);

      // Try HLS first
      if (streaming.apple?.full) {
        return { url: streaming.apple.full, isHls: true };
      }

      // Try DASH
      if (streaming.dash?.full) {
        return { url: streaming.dash.full, isHls: false };
      }

      // Try liveMP4
      if (streaming.liveMP4?.full) {
        return { url: streaming.liveMP4.full, isHls: false };
      }

      // Try h264WebM
      if (streaming.h264WebM?.full) {
        return { url: streaming.h264WebM.full, isHls: false };
      }
    } catch {
      // Transcode failed, use direct link
    }
  }

  // Direct download fallback
  return { url: unrestricted.download, isHls: false };
}

/**
 * Check if filename is a video file
 */
function isVideoFile(filename: string): boolean {
  const videoExtensions = ['.mkv', '.mp4', '.avi', '.mov', '.wmv', '.webm', '.m4v'];
  const lower = filename.toLowerCase();
  return videoExtensions.some((ext) => lower.endsWith(ext));
}

/**
 * Find episode file by pattern matching
 */
function findEpisodeFile(
  files: Array<{ id: number; path: string; bytes: number }>,
  season: number,
  episode: number
): { id: number; path: string; bytes: number } | null {
  const patterns = [
    new RegExp(`S0*${season}E0*${episode}\\b`, 'i'),
    new RegExp(`${season}x0*${episode}\\b`, 'i'),
    new RegExp(`\\bE0*${episode}\\b`, 'i'),
    new RegExp(`Episode[\\s._-]*0*${episode}\\b`, 'i'),
    new RegExp(`\\b0*${episode}\\b`),
  ];

  const videoFiles = files.filter((f) => isVideoFile(f.path));

  for (const pattern of patterns) {
    const match = videoFiles.find((f) => pattern.test(f.path));
    if (match) {
      return match;
    }
  }

  return null;
}
