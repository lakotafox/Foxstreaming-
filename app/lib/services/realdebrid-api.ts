/**
 * Real-Debrid API Service
 *
 * Handles communication with the Real-Debrid API for:
 * - Validating API keys
 * - Unrestricting links (converting torrent/hoster links to direct streams)
 * - Managing transfers
 *
 * API Docs: https://api.real-debrid.com/
 */

const RD_API_BASE = 'https://api.real-debrid.com/rest/1.0';

interface RDUserInfo {
  id: number;
  username: string;
  email: string;
  points: number;
  locale: string;
  avatar: string;
  type: string;
  premium: number;
  expiration: string;
}

interface RDUnrestrictResult {
  id: string;
  filename: string;
  mimeType: string;
  filesize: number;
  link: string;
  host: string;
  chunks: number;
  crc: number;
  download: string;
  streamable: number;
}

interface RDAddMagnetResult {
  id: string;
  uri: string;
}

interface RDTorrentInfo {
  id: string;
  filename: string;
  original_filename: string;
  hash: string;
  bytes: number;
  original_bytes: number;
  host: string;
  split: number;
  progress: number;
  status: 'magnet_error' | 'magnet_conversion' | 'waiting_files_selection' | 'queued' | 'downloading' | 'downloaded' | 'error' | 'virus' | 'compressing' | 'uploading' | 'dead';
  added: string;
  files: Array<{
    id: number;
    path: string;
    bytes: number;
    selected: number;
  }>;
  links: string[];
  ended?: string;
  speed?: number;
  seeders?: number;
}

/**
 * Make an authenticated request to the Real-Debrid API
 */
async function rdFetch<T>(
  endpoint: string,
  apiKey: string,
  options: RequestInit = {}
): Promise<T> {
  const url = `${RD_API_BASE}${endpoint}`;

  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...options.headers,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    let errorMessage = `Real-Debrid API error: ${response.status}`;

    try {
      const errorJson = JSON.parse(errorText);
      if (errorJson.error) {
        errorMessage = errorJson.error;
      }
    } catch {
      // Use status text if JSON parsing fails
    }

    throw new Error(errorMessage);
  }

  // Handle empty responses (204 No Content) from endpoints like selectFiles, delete
  const contentLength = response.headers.get('content-length');
  if (response.status === 204 || contentLength === '0') {
    return {} as T;
  }

  const text = await response.text();
  if (!text || text.trim() === '') {
    return {} as T;
  }

  return JSON.parse(text) as T;
}

/**
 * Validate an API key by fetching user info
 * Returns user info if valid, throws error if invalid
 */
export async function validateApiKey(apiKey: string): Promise<RDUserInfo> {
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('API key is required');
  }

  try {
    const userInfo = await rdFetch<RDUserInfo>('/user', apiKey);

    // Check if premium is active
    if (userInfo.premium === 0) {
      throw new Error('Real-Debrid subscription has expired');
    }

    return userInfo;
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes('401') || error.message.includes('bad_token')) {
        throw new Error('Invalid API key');
      }
      throw error;
    }
    throw new Error('Failed to validate API key');
  }
}

/**
 * Unrestrict a link (convert hoster/torrent link to direct download)
 * This is the main function for getting streamable URLs
 */
export async function unrestrictLink(
  link: string,
  apiKey: string
): Promise<RDUnrestrictResult> {
  const formData = new URLSearchParams();
  formData.append('link', link);

  const result = await rdFetch<RDUnrestrictResult>('/unrestrict/link', apiKey, {
    method: 'POST',
    body: formData.toString(),
  });

  return result;
}

interface RDStreamingInfo {
  apple?: { full: string };
  dash?: { full: string };
  liveMP4?: { full: string };
  h264WebM?: { full: string };
}

/**
 * Get streaming transcoded links for a file
 * Returns HLS/DASH URLs that can be played in browser
 */
export async function getStreamingTranscode(
  fileId: string,
  apiKey: string
): Promise<RDStreamingInfo> {
  return rdFetch<RDStreamingInfo>(`/streaming/transcode/${fileId}`, apiKey);
}

/**
 * Add a magnet link for downloading
 * Returns the torrent ID which can be used to check status and get links
 */
export async function addMagnet(
  magnetLink: string,
  apiKey: string
): Promise<RDAddMagnetResult> {
  const formData = new URLSearchParams();
  formData.append('magnet', magnetLink);

  const result = await rdFetch<RDAddMagnetResult>('/torrents/addMagnet', apiKey, {
    method: 'POST',
    body: formData.toString(),
  });

  return result;
}

/**
 * Get info about a torrent by ID
 */
export async function getTorrentInfo(
  torrentId: string,
  apiKey: string
): Promise<RDTorrentInfo> {
  return rdFetch<RDTorrentInfo>(`/torrents/info/${torrentId}`, apiKey);
}

/**
 * Select files from a torrent to download
 * Pass 'all' to select all files, or comma-separated file IDs
 */
export async function selectTorrentFiles(
  torrentId: string,
  files: string | 'all',
  apiKey: string
): Promise<void> {
  const formData = new URLSearchParams();
  formData.append('files', files);

  await rdFetch(`/torrents/selectFiles/${torrentId}`, apiKey, {
    method: 'POST',
    body: formData.toString(),
  });
}

/**
 * Delete a torrent by ID
 */
export async function deleteTorrent(
  torrentId: string,
  apiKey: string
): Promise<void> {
  await rdFetch(`/torrents/delete/${torrentId}`, apiKey, {
    method: 'DELETE',
  });
}

/**
 * Get list of active and recently downloaded torrents
 */
export async function getTorrents(
  apiKey: string,
  offset = 0,
  limit = 50
): Promise<RDTorrentInfo[]> {
  return rdFetch<RDTorrentInfo[]>(
    `/torrents?offset=${offset}&limit=${limit}`,
    apiKey
  );
}

/**
 * Check if a torrent is already cached (instant availability)
 * Returns file info if cached, empty object if not
 */
export async function checkInstantAvailability(
  hash: string,
  apiKey: string
): Promise<Record<string, any>> {
  // API accepts multiple hashes, but we only need one
  const result = await rdFetch<Record<string, any>>(
    `/torrents/instantAvailability/${hash}`,
    apiKey
  );

  return result[hash] || {};
}

/**
 * Helper: Extract hash from magnet link
 */
export function extractHashFromMagnet(magnet: string): string | null {
  const match = magnet.match(/btih:([a-fA-F0-9]{40})/i);
  if (match) {
    return match[1].toLowerCase();
  }

  // Try base32 encoded hash
  const base32Match = magnet.match(/btih:([A-Z2-7]{32})/i);
  if (base32Match) {
    // Convert base32 to hex (simplified - may need proper base32 decoder)
    return base32Match[1].toLowerCase();
  }

  return null;
}

/**
 * Helper: Wait for a torrent to be ready (downloaded or cached)
 * Returns the torrent info with links when ready
 */
export async function waitForTorrent(
  torrentId: string,
  apiKey: string,
  maxWaitMs = 30000,
  pollIntervalMs = 1000
): Promise<RDTorrentInfo> {
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    const info = await getTorrentInfo(torrentId, apiKey);

    if (info.status === 'downloaded') {
      return info;
    }

    if (info.status === 'error' || info.status === 'magnet_error' || info.status === 'virus' || info.status === 'dead') {
      throw new Error(`Torrent failed: ${info.status}`);
    }

    if (info.status === 'waiting_files_selection') {
      // Select all video files
      const videoExtensions = ['.mkv', '.mp4', '.avi', '.mov', '.wmv', '.webm'];
      const videoFiles = info.files
        .filter((f) => videoExtensions.some((ext) => f.path.toLowerCase().endsWith(ext)))
        .map((f) => f.id);

      if (videoFiles.length > 0) {
        await selectTorrentFiles(torrentId, videoFiles.join(','), apiKey);
      } else {
        // No video files found, select all
        await selectTorrentFiles(torrentId, 'all', apiKey);
      }
    }

    // Wait before polling again
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error('Timeout waiting for torrent');
}
