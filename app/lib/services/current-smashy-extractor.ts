/**
 * Smashy's current public player is AnyEmbed (verified November 2026).
 * Use the ordinary player in a throwaway browser. Stop before playback, retain
 * its signed playback URL, and independently verify HLS plus <= 1 KiB of media.
 * No guest cookies, account tokens or authorization headers leave the browser.
 */
import { access } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { Agent, fetch as pinnedFetch } from 'undici';
import type { BrowserServer, Request } from 'playwright';
import { isMediaSample, isPublicMediaAddress, playlistTarget } from './videasy-browser-extractor';
import { createLine, currentLane } from './lookup-lanes';

export interface CurrentSmashySource {
  quality: string;
  title: string;
  url: string;
  type: 'hls';
  referer: string;
  headers: Record<string, string>;
  requiresSegmentProxy: true;
  status: 'working';
  language: string;
  refreshBeforeUse: true;
  server?: string;
  downstreamHost?: string;
}
export interface CurrentSmashyResult { success: boolean; sources: CurrentSmashySource[]; error?: string }

const PLAYER = 'https://anyembed.xyz';
const DEADLINE_MS = 25_000;
const MAX_PLAYLIST_BYTES = 1024 * 1024;
const browserHosts = new Set(['anyembed.xyz', 'api.anyembed.xyz', 'api.themoviedb.org']);
const line = createLine();
const inFlight = new Map<string, Promise<CurrentSmashyResult>>();

function remaining(deadline: number, limit = 6500): number {
  const time = deadline - Date.now();
  if (time <= 0) throw new Error('Smashy resolution timed out');
  return Math.min(time, limit);
}

/** The current player wraps its HLS URL inside /api/proxy?url=... . */
export function isSmashyManifest(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return false;
    if (/\.m3u8$/i.test(url.pathname)) return true;
    if (!['/api/proxy', '/api/proxy/media'].includes(url.pathname)) return false;
    const inner = url.searchParams.get('url');
    return !!inner && /\.m3u8$/i.test(new URL(inner).pathname);
  } catch { return false; }
}

export function smashyDownstreamHost(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    return new URL(url.searchParams.get('url') || raw).hostname;
  } catch { return undefined; }
}

/** Long films can have multi-megabyte proxy playlists; verification only needs
 * the first complete URI and the tags (including encryption) preceding it. */
export function smashyPlaylistPrefix(text: string): string | undefined {
  if (!text.trimStart().startsWith('#EXTM3U')) return undefined;
  const firstUri = /(?:^|\n)[^#\s][^\r\n]*\r?\n/.exec(text);
  return firstUri ? text.slice(0, firstUri.index + firstUri[0].length) : undefined;
}

/** Preserve playback context only; browser credentials stay in its profile. */
export function smashyPlaybackHeaders(all: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { Referer: PLAYER + '/' };
  if (all['user-agent']) headers['User-Agent'] = all['user-agent'];
  try { if (all.referer && new URL(all.referer).origin === PLAYER) headers.Referer = all.referer; } catch { /* Default player origin. */ }
  return headers;
}

/** DNS is checked and pinned into this request, including every HLS child URL. */
async function mediaBytes(raw: string, headers: Record<string, string>, deadline: number, sample = false): Promise<Buffer> {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.includes('.') || /\.(local|localhost|internal)$/i.test(url.hostname)) {
    throw new Error('Unsupported Smashy media address');
  }
  const dnsTimer = AbortSignal.timeout(remaining(deadline));
  const records = await Promise.race([
    lookup(url.hostname, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => dnsTimer.addEventListener('abort', () => reject(new Error('DNS timeout')), { once: true })),
  ]);
  if (!records.length || records.some(record => !isPublicMediaAddress(record.address))) {
    throw new Error('Non-public Smashy media address');
  }
  const cap = sample ? 1024 : MAX_PLAYLIST_BYTES;
  const dispatcher = new Agent({ connect: {
    lookup: (_host, options, done) => {
      const matching = options.family ? records.filter(record => record.family === options.family) : records;
      if (!matching.length) { done(new Error('No matching public address'), []); return; }
      if (options.all) done(null, matching);
      else done(null, matching[0].address, matching[0].family);
    },
  } });
  try {
    const response = await pinnedFetch(url, {
      headers: sample ? { ...headers, Range: 'bytes=0-1023' } : headers,
      redirect: 'manual', signal: AbortSignal.timeout(remaining(deadline)), dispatcher,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Smashy media HTTP ${response.status}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Smashy returned an empty media response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (size < cap) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks);
        const chunk = value.subarray(0, cap - size);
        chunks.push(chunk); size += chunk.length;
        if (!sample) {
          const prefix = smashyPlaylistPrefix(Buffer.concat(chunks).toString('utf8'));
          if (prefix) return Buffer.from(prefix);
          if (value.length > chunk.length) throw new Error('Smashy playlist exceeds size limit');
        }
      }
      if (!sample) throw new Error('Smashy playlist exceeds size limit');
      return Buffer.concat(chunks);
    } finally { await reader.cancel().catch(() => undefined); }
  } finally { await dispatcher.destroy().catch(() => undefined); }
}

async function verifyMedia(url: string, headers: Record<string, string>, deadline: number): Promise<void> {
  let current = url;
  for (let depth = 0; depth < 3; depth++) {
    const text = (await mediaBytes(current, headers, deadline)).toString('utf8');
    const next = playlistTarget(text, current);
    if (next.variant) { current = next.url; continue; }
    // This provider sometimes labels valid TS bytes text/html. Verify bytes,
    // never accept a 200 HTML error page merely because it came from a proxy.
    if (!isMediaSample(await mediaBytes(next.url, headers, deadline, true))) {
      throw new Error('Smashy sample is not playable media');
    }
    return;
  }
  throw new Error('Smashy playlist nesting exceeds limit');
}

async function chromePath(): Promise<string | undefined> {
  if (process.env.FOXSTREAM_BROWSER_EXECUTABLE) {
    await access(process.env.FOXSTREAM_BROWSER_EXECUTABLE); return process.env.FOXSTREAM_BROWSER_EXECUTABLE;
  }
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const path of candidates) { try { await access(path); return path; } catch { /* Next installed browser. */ } }
  return undefined;
}

async function resolveInBrowser(tmdbId: string, type: 'movie' | 'tv', season: number | undefined, episode: number | undefined, deadline: number): Promise<CurrentSmashyResult> {
  let server: BrowserServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let browserDeadline: ReturnType<typeof setTimeout> | undefined;
  let phase = 'launch';
  try {
    const { chromium } = await import('playwright');
    server = await chromium.launchServer({
      executablePath: await chromePath(), headless: true, chromiumSandbox: true,
      host: '127.0.0.1', timeout: remaining(deadline, 8000),
      env: Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])),
    });
    // Cover context/page creation too: a wedged browser must not stall the queue.
    browserDeadline = setTimeout(() => { void server?.kill().catch(() => undefined); }, remaining(deadline, DEADLINE_MS));
    const browser = await chromium.connect(server.wsEndpoint(), { timeout: remaining(deadline, 3000) });
    phase = 'context';
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage();
    context.on('page', popup => { if (popup !== page) void popup.close().catch(() => undefined); });
    if (process.env.FOXSTREAM_SMASHY_DEBUG === '1') {
      page.on('response', response => {
        const url = new URL(response.url());
        if (url.origin === PLAYER && ['document', 'script'].includes(response.request().resourceType())) {
          console.log('[Smashy] player asset', response.request().resourceType(), response.status());
        }
      });
    }
    let finish!: (result: CurrentSmashyResult) => void;
    const result = new Promise<CurrentSmashyResult>(resolve => { finish = resolve; });
    const seen = new Set<string>();
    let pending = Promise.resolve();
    timer = setTimeout(() => finish({ success: false, sources: [], error: 'Smashy player did not produce verified media before the timeout' }), remaining(deadline, DEADLINE_MS));

    const capture = async (req: Request) => {
      const headers = smashyPlaybackHeaders(await req.allHeaders());
      try {
        await verifyMedia(req.url(), headers, deadline);
        // The displayed server label is diagnostic metadata, not proof of an
        // independent catalog. No credentials or source API body are read.
        const body = await page.locator('body').innerText({ timeout: remaining(deadline, 800) }).catch(() => '');
        const name = body.match(/Getting stream URL for ([A-Za-z0-9 _-]{1,40})/)?.[1]?.trim();
        finish({ success: true, sources: [{
          quality: 'auto', title: name ? `Smashy ${name}` : 'SmashyStream (AnyEmbed)',
          url: req.url(), type: 'hls', referer: headers.Referer, headers,
          requiresSegmentProxy: true, status: 'working', language: 'en', refreshBeforeUse: true,
          server: name, downstreamHost: smashyDownstreamHost(req.url()),
        }] });
      } catch (error) {
        if (process.env.FOXSTREAM_SMASHY_DEBUG === '1') {
          const detail = error instanceof Error && /^(Smashy|Vidy|Unsupported|Non-public|DNS) /.test(error.message) ? error.message : error instanceof Error ? error.name : 'Error';
          console.log('[Smashy] media verification failed:', detail);
        }
        /* The normal player may try another source before the deadline. */
      }
    };
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (isSmashyManifest(req.url())) {
        if (process.env.FOXSTREAM_SMASHY_DEBUG === '1') console.log('[Smashy] manifest captured', url.hostname);
        await route.abort().catch(() => undefined);
        if (!seen.has(req.url()) && seen.size < 3) {
          seen.add(req.url()); pending = pending.then(() => capture(req)).catch(() => undefined);
        }
        return;
      }
      if (url.protocol !== 'https:' || !browserHosts.has(url.hostname) || req.resourceType() === 'media') {
        await route.abort().catch(() => undefined); return;
      }
      // The player otherwise starts dozens of subtitle/profile requests before
      // playback. They are unrelated to resolving or verifying the stream.
      if (url.hostname === 'api.anyembed.xyz' && /^\/api\/(?:subs-proxy(?:\/|$)|user\/|view-count\/|skip-times(?:\/|$)|v1\/presence(?:\/|$))/.test(url.pathname)) {
        await route.abort().catch(() => undefined); return;
      }
      await route.continue().catch(() => undefined);
    });
    const path = type === 'movie' ? `tmdb-movie-${tmdbId}` : `tmdb-tv-${tmdbId}-${season}-${episode}`;
    phase = 'navigation';
    try {
      await page.goto(`${PLAYER}/embed/${path}`, { waitUntil: 'domcontentloaded', timeout: remaining(deadline, 12000) });
    } catch (error) {
      // A slow auxiliary player asset can delay DOMContentLoaded while the
      // ordinary player is already resolving media. Keep the original deadline.
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    }
    phase = 'media';
    return await result;
  } catch (error) {
    // Browser/fetch exceptions may contain signed URLs; return a fixed error.
    if (process.env.FOXSTREAM_SMASHY_DEBUG === '1') console.log('[Smashy]', phase, error instanceof Error ? error.name : 'Error');
    return { success: false, sources: [], error: 'Smashy player could not resolve a playable source' };
  } finally {
    if (timer) clearTimeout(timer);
    if (browserDeadline) clearTimeout(browserDeadline);
    const cleanup = server?.kill().catch(() => undefined);
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([cleanup, new Promise<void>(resolve => { cleanupTimer = setTimeout(resolve, 1500); })]); }
    finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
  }
}

/** One bounded, isolated browser at a time; duplicate requests share the work. */
export function extractCurrentSmashyStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<CurrentSmashyResult> {
  if (!/^\d{1,10}$/.test(tmdbId) || !['movie', 'tv'].includes(type) ||
      (type === 'tv' && (!Number.isInteger(season) || season! < 0 || !Number.isInteger(episode) || episode! < 1))) {
    return Promise.resolve({ success: false, sources: [], error: 'Invalid Smashy programme identifier' });
  }
  const key = [currentLane(), tmdbId, type, season, episode].join(':');
  const existing = inFlight.get(key);
  if (existing) return existing;
  const deadline = Date.now() + DEADLINE_MS;
  const task = line.add<CurrentSmashyResult>(() => Date.now() >= deadline
    ? { success: false, sources: [], error: 'Smashy resolver is busy; please retry' }
    : resolveInBrowser(tmdbId, type, season, episode, deadline));
  inFlight.set(key, task);
  void task.finally(() => inFlight.delete(key));
  return task;
}
