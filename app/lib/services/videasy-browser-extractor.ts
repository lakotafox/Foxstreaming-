/**
 * Current Videasy-family player (Vidy), verified 2026-11-07.
 * The former .net API is retired. Resolve through the ordinary public player in
 * an unmodified browser; never execute its JavaScript in the Node process.
 * Stop at its manifest request, then check the playlist and <=1 KiB media range.
 */
import { access } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Browser, BrowserServer, Request } from 'playwright';
import { createLine, currentLane } from './lookup-lanes';

export interface VidyStream {
  quality: string;
  title: string;
  url: string;
  type: 'hls';
  referer: string;
  headers: Record<string, string>;
  requiresSegmentProxy: boolean;
  status: 'working';
  language: string;
  refreshBeforeUse: true;
}
export interface VidyResult { success: boolean; sources: VidyStream[]; error?: string }
interface SharedLookup { task: Promise<VidyResult>; askers: number; cancel: AbortController }

const PLAYER = 'https://www.vidy.st';
const DEADLINE_MS = 25_000;
const MAX_PLAYLIST_BYTES = 1024 * 1024;
const MAX_CANDIDATES = 3;
const dubbedServers: Record<string, [string, string]> = {
  Munich: ['de', 'German'], Berlin: ['de', 'German'], Paris: ['fr', 'French'],
  Delhi: ['hi', 'Hindi'], Cancun: ['es', 'Spanish'],
};
const browserHosts = new Set(['vidy.st', 'www.vidy.st', 'api.wecollege.net', 'db.wecollege.net']);
const line = createLine();
const inFlight = new Map<string, SharedLookup>();
const cancelled = (): VidyResult => ({ success: false, sources: [], error: 'Vidy lookup was cancelled' });

export function isPublicMediaAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
      !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && (b === 168 || b === 0)) && !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 198 && (b === 18 || b === 19));
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    // Reject mapped addresses rather than inadvertently permitting private IPv4.
    return !lower.startsWith('::') && !/^(fc|fd|fe[89ab]|ff)/.test(lower);
  }
  return false;
}

async function publicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.includes('.') || /\.(local|localhost|internal)$/i.test(url.hostname)) {
    throw new Error('Provider returned an unsupported media address');
  }
  const records = await lookup(url.hostname, { all: true });
  if (!records.length || records.some(record => !isPublicMediaAddress(record.address))) {
    throw new Error('Provider returned a non-public media address');
  }
  return url;
}

function remaining(deadline: number, max = 6500): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('Vidy resolution timed out');
  return Math.min(max, left);
}

async function request(url: string, headers: Record<string, string>, deadline: number, range = false): Promise<Response> {
  await publicUrl(url);
  const response = await fetch(url, {
    headers: range ? { ...headers, Range: 'bytes=0-1023' } : headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(remaining(deadline)),
  });
  // Do not follow unknown redirects or retry access challenges.
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Vidy media returned HTTP ${response.status}`);
  }
  return response;
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty Vidy playlist');
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_PLAYLIST_BYTES) throw new Error('Vidy playlist exceeds size limit');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(chunks).toString('utf8');
}

export function playlistTarget(text: string, base: string): { url: string; variant: boolean } {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('Vidy did not return HLS');
  // Encrypted media is deliberately outside this local import adapter.
  if (/#EXT-X-KEY:(?![^\r\n]*METHOD=NONE)/.test(text) || /#EXT-X-SESSION-KEY:/.test(text)) {
    throw new Error('Encrypted Vidy media is unsupported');
  }
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const target = lines.find(line => line && !line.startsWith('#'));
  if (!target) throw new Error('Vidy playlist has no media');
  return { url: new URL(target, base).href, variant: lines.some(line => line.startsWith('#EXT-X-STREAM-INF:')) };
}

export function isMediaSample(bytes: Uint8Array): boolean {
  if (bytes.length >= 377 && [0, 188, 376].every(index => bytes[index] === 0x47)) return true;
  if (bytes.length < 12) return false;
  return ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'emsg'].includes(Buffer.from(bytes.subarray(4, 8)).toString('ascii'));
}

async function verifyMedia(url: string, headers: Record<string, string>, deadline: number): Promise<void> {
  let current = url;
  for (let depth = 0; depth < 3; depth++) {
    const text = await boundedText(await request(current, headers, deadline));
    const next = playlistTarget(text, current);
    if (next.variant) { current = next.url; continue; }
    const response = await request(next.url, headers, deadline, true);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty Vidy media sample');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (size < 1024) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value.subarray(0, 1024 - size);
        chunks.push(chunk); size += chunk.length;
      }
    } finally { await reader.cancel().catch(() => undefined); }
    if (!isMediaSample(Buffer.concat(chunks))) throw new Error('Vidy media sample is not playable video');
    return;
  }
  throw new Error('Vidy playlist nesting exceeds limit');
}

async function chromePath(): Promise<string | undefined> {
  const configured = process.env.FOXSTREAM_BROWSER_EXECUTABLE;
  if (configured) { await access(configured); return configured; }
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : process.platform === 'linux' ? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'] : [];
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; } catch { /* Try installed Playwright Chromium next. */ }
  }
  return undefined;
}

async function resolveInBrowser(tmdbId: string, type: 'movie' | 'tv', season: number | undefined, episode: number | undefined, preferredServer: string | undefined, cancel: AbortSignal): Promise<VidyResult> {
  const started = Date.now();
  const trace = (phase: string) => { if (process.env.FOXSTREAM_VIDY_DEBUG === '1') console.log('[Vidy]', phase, Date.now() - started); };
  const deadline = started + DEADLINE_MS;
  trace('start');
  let browser: Browser | undefined;
  let browserServer: BrowserServer | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { chromium } = await import('playwright');
    browserServer = await chromium.launchServer({ executablePath: await chromePath(), headless: true, chromiumSandbox: true, host: '127.0.0.1', timeout: remaining(deadline, 8000), env: Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])) });
    browser = await chromium.connect(browserServer.wsEndpoint(), { timeout: remaining(deadline, 3000) });
    trace('browser ready');
    const context = await browser.newContext({
      acceptDownloads: false,
      serviceWorkers: 'block',
      storageState: { cookies: [], origins: preferredServer ? [{ origin: PLAYER, localStorage: [{ name: 'vidy-favorite-provider', value: preferredServer.toUpperCase() }] }] : [] },
    });
    const page = await context.newPage();
    context.on('page', popup => { if (popup !== page) void popup.close().catch(() => undefined); });
    let activeServer = preferredServer || 'Miami';
    const seen = new Set<string>();
    let candidateCount = 0;
    let pending = Promise.resolve();
    let finish!: (result: VidyResult) => void;
    const result = new Promise<VidyResult>(resolve => { finish = resolve; });
    if (cancel.aborted) return cancelled();
    cancel.addEventListener('abort', () => { trace('cancelled'); finish(cancelled()); }, { once: true });
    timer = setTimeout(() => { trace('timeout'); finish({ success: false, sources: [], error: 'Vidy player did not produce verified media before the timeout' }); }, remaining(deadline, DEADLINE_MS));

    page.on('request', req => {
      const url = new URL(req.url());
      if (url.hostname === 'api.wecollege.net' && /^\/[^/]+\/sources$/.test(url.pathname)) {
        const server = url.pathname.split('/')[1];
        activeServer = server.charAt(0).toUpperCase() + server.slice(1);
      }
    });
    const capture = async (req: Request, sourceServer: string) => {
      const allHeaders = await req.allHeaders();
      const headers = {
        'User-Agent': allHeaders['user-agent'] || '',
        Referer: allHeaders.referer || PLAYER + '/',
      };
      if (!headers['User-Agent'] || new URL(headers.Referer).origin !== PLAYER) return;
      try {
        await verifyMedia(req.url(), headers, deadline);
        const [language, languageName] = dubbedServers[sourceServer] || ['en', 'Original'];
        finish({ success: true, sources: [{
          quality: 'auto', title: `Vidy ${sourceServer} (${languageName})`, url: req.url(), type: 'hls',
          referer: headers.Referer, headers, requiresSegmentProxy: true,
          status: 'working', language, refreshBeforeUse: true,
        }] });
      } catch {
        if (candidateCount >= MAX_CANDIDATES) finish({ success: false, sources: [], error: 'Vidy returned media that failed verification' });
      }
    };
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (/\.m3u8(?:$|\?)/i.test(req.url())) {
        // Aborting here prevents the browser from buffering any programme data.
        if (!seen.has(req.url()) && candidateCount < MAX_CANDIDATES) {
          seen.add(req.url()); candidateCount++;
          const sourceServer = activeServer;
          pending = pending.then(() => capture(req, sourceServer)).catch(() => undefined);
        }
        await route.abort().catch(() => undefined);
        return;
      }
      if (url.protocol !== 'https:' || !browserHosts.has(url.hostname) || req.resourceType() === 'media') {
        await route.abort().catch(() => undefined);
        return;
      }
      await route.continue().catch(() => undefined);
    });
    const path = type === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}/${season}/${episode}`;
    // A cancelled lookup must not wait for the page to load.
    await Promise.race([result, page.goto(PLAYER + path, { waitUntil: 'domcontentloaded', timeout: remaining(deadline, 12000) })]);
    trace('page ready');
    const resolved = await result;
    trace('resolution complete');
    return resolved;
  } catch (error) {
    // Error strings from browsers/fetch can contain signed URLs; keep the public error fixed.
    console.warn('[Vidy] Browser resolution failed:', error instanceof Error ? error.name : 'Error');
    return { success: false, sources: [], error: 'Vidy player could not resolve a playable source' };
  } finally {
    trace('closing');
    if (timer) clearTimeout(timer);
    // This throwaway profile has nothing to save. Kill its entire process group,
    // including renderers: graceful close can wait on upstream's hung API calls.
    const cleanup = browserServer?.kill().catch(() => undefined);
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Process-group termination is immediate; Playwright's temporary-profile
      // cleanup can take longer, so do not hold an HTTP response on disk cleanup.
      await Promise.race([cleanup, new Promise<void>(resolve => { cleanupTimer = setTimeout(resolve, 1500); })]);
    } finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
    trace('closed');
  }
}

/** A few ephemeral browsers at most (lookup-lanes.ts); identical simultaneous requests share work, which stops once every asker has left. */
export function extractCurrentVidyStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number, preferredServer?: string, signal?: AbortSignal): Promise<VidyResult> {
  if (!/^\d{1,10}$/.test(tmdbId) || !['movie', 'tv'].includes(type) ||
      (type === 'tv' && (!Number.isInteger(season) || season! < 0 || !Number.isInteger(episode) || episode! < 1))) {
    return Promise.resolve({ success: false, sources: [], error: 'Invalid Vidy programme identifier' });
  }
  const key = [currentLane(), tmdbId, type, season, episode, preferredServer].join(':');
  if (signal?.aborted) return Promise.resolve(cancelled());
  const lookup = inFlight.get(key) ?? startLookup(key, cancel => resolveInBrowser(tmdbId, type, season, episode, preferredServer, cancel));
  lookup.askers++;
  if (!signal) return lookup.task;
  return new Promise((resolve, reject) => {
    const leave = () => {
      resolve(cancelled());
      if (--lookup.askers > 0) return;
      // Forget it first, so a new asker starts afresh instead of joining a cancelled lookup.
      if (inFlight.get(key) === lookup) inFlight.delete(key);
      lookup.cancel.abort();
    };
    signal.addEventListener('abort', leave, { once: true });
    void lookup.task.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

function startLookup(key: string, resolve: (cancel: AbortSignal) => Promise<VidyResult>): SharedLookup {
  const queuedAt = Date.now();
  const cancel = new AbortController();
  const task = line.add<VidyResult>(() => {
    if (cancel.signal.aborted) return cancelled();
    if (Date.now() - queuedAt > DEADLINE_MS) return { success: false, sources: [], error: 'Vidy resolver is busy; please retry' };
    return resolve(cancel.signal);
  });
  const lookup: SharedLookup = { task, askers: 0, cancel };
  inFlight.set(key, lookup);
  void task.finally(() => { if (inFlight.get(key) === lookup) inFlight.delete(key); });
  return lookup;
}
