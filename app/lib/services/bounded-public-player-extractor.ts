/** Resolve an ordinary public player without buffering a programme in Chrome.
 * Only a manifest and <=1 KiB of actual programme media are verified. No account,
 * challenge solving, remote JS in Node, or encrypted-media handling is involved.
 */
import { access } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import type { BrowserServer, Page, Request } from 'playwright';
import { createLine, currentLane } from './lookup-lanes';

export interface PublicPlayerSource {
  quality: string; title: string; url: string; type: 'hls' | 'mp4';
  referer: string; headers: Record<string, string>; requiresSegmentProxy: true;
  status: 'working'; language: 'en'; refreshBeforeUse: true;
}
export interface PublicPlayerResult { success: boolean; sources: PublicPlayerSource[]; error?: string }
export interface PublicPlayerConfig {
  name: string; origin: string; pagePath: string; browserHosts: readonly string[];
  isMediaCandidate: (url: URL, resourceType: string) => boolean;
  prepare?: (page: Page) => Promise<void>;
}
const DEADLINE_MS = 25_000;
const MAX_MANIFEST = 1024 * 1024;

export function publicPlayerAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
      !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && (b === 168 || b === 0)) && !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 198 && (b === 18 || b === 19));
  }
  return isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !address.toLowerCase().startsWith('2001:db8:');
}

function mediaUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.includes('.') || /\.(localhost|local|internal)$/i.test(url.hostname)) {
    throw new Error('Unsupported public media address');
  }
  return url;
}

export function publicPlayerSample(bytes: Uint8Array): boolean {
  if (bytes.length >= 377 && [0, 188, 376].every(index => bytes[index] === 0x47)) return true;
  return bytes.length >= 12 && ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'emsg']
    .includes(Buffer.from(bytes.subarray(4, 8)).toString('ascii'));
}

export function publicPlayerPlaylist(text: string, base: string): { url: string; variant: boolean } {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  if (/#EXT-X-KEY:(?![^\r\n]*METHOD=NONE)/.test(text) || /#EXT-X-SESSION-KEY:/.test(text)) {
    throw new Error('Encrypted media is unsupported');
  }
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const target = lines.find(line => line && !line.startsWith('#'));
  if (!target) throw new Error('Playlist contains no programme media');
  // EXT-X-MAP is deliberately not sufficient: verify a real programme fragment.
  return { url: mediaUrl(new URL(target, base).href).href, variant: lines.some(line => line.startsWith('#EXT-X-STREAM-INF:')) };
}

function remaining(deadline: number, maximum = 8000): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('Public player resolution timed out');
  return Math.min(left, maximum);
}

type MediaReader = (url: string, headers: Record<string, string>, deadline: number, manifest: boolean) => Promise<Buffer>;

const readMedia: MediaReader = async (raw, headers, deadline, manifest) => {
  const url = mediaUrl(raw);
  const signal = AbortSignal.timeout(remaining(deadline));
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(new Error('Media DNS timed out'));
    signal.addEventListener('abort', abort, { once: true });
    lookup(url.hostname, { all: true, verbatim: true }).then(value => {
      signal.removeEventListener('abort', abort); resolve(value);
    }, () => { signal.removeEventListener('abort', abort); reject(new Error('Media DNS unavailable')); });
  });
  if (!addresses.length || addresses.some(item => !publicPlayerAddress(item.address))) throw new Error('Media address is not public');
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const request = httpsRequest(url, {
      headers: { ...headers, 'Accept-Encoding': 'identity', ...(!manifest ? { Range: 'bytes=0-1023' } : {}) },
      signal, agent: false,
      lookup: (_hostname, options, callback) => {
        const selected = options.family ? addresses.filter(item => item.family === options.family) : addresses;
        if (!selected.length) { callback(new Error('No supported public address'), '', 4); return; }
        if (options.all) callback(null, selected as any);
        else callback(null, selected[0].address, selected[0].family);
      },
    }, resolve);
    request.once('error', () => reject(new Error('Public media request failed')));
    request.end();
  });
  if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy(); throw new Error('Public media returned an unsuccessful response');
  }
  if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
    response.destroy(); throw new Error('Unexpected media encoding');
  }
  const limit = manifest ? MAX_MANIFEST : 1024;
  if (manifest && Number(response.headers['content-length']) > limit) {
    response.destroy(); throw new Error('Manifest exceeds limit');
  }
  const parts: Uint8Array[] = []; let size = 0;
  try {
    for await (const value of response) {
      if (manifest && size + value.byteLength > limit) throw new Error('Manifest exceeds limit');
      const chunk = value.subarray(0, limit - size);
      parts.push(chunk); size += chunk.length;
      if (!manifest && size >= limit) break;
    }
  } finally { response.destroy(); }
  return Buffer.concat(parts);
};

export async function verifyPublicPlayerMedia(url: string, headers: Record<string, string>, deadline: number, reader: MediaReader = readMedia): Promise<'hls' | 'mp4'> {
  let current = url; let hls = false; let expectingFragment = false;
  for (let depth = 0; depth < 4; depth++) {
    const sample = await reader(current, headers, deadline, false);
    // Several real providers label HLS as JPEG/PNG and omit file extensions.
    // Identify contents instead of trusting MIME or URL suffixes.
    if (!expectingFragment && sample.toString('utf8').trimStart().startsWith('#EXTM3U')) {
      const manifest = (await reader(current, headers, deadline, true)).toString('utf8');
      const next = publicPlayerPlaylist(manifest, current);
      hls = true; current = next.url; expectingFragment = !next.variant; continue;
    }
    if (!publicPlayerSample(sample)) throw new Error('Media response is not playable programme data');
    return hls ? 'hls' : 'mp4';
  }
  throw new Error('Playlist nesting exceeds limit');
}

async function chromePath(): Promise<string | undefined> {
  if (process.env.FOXSTREAM_BROWSER_EXECUTABLE) { await access(process.env.FOXSTREAM_BROWSER_EXECUTABLE); return process.env.FOXSTREAM_BROWSER_EXECUTABLE; }
  const paths = process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of paths) { try { await access(candidate); return candidate; } catch { /* Try next installed browser. */ } }
  return undefined;
}

export async function resolvePublicPlayer(config: PublicPlayerConfig, deadline = Date.now() + DEADLINE_MS): Promise<PublicPlayerResult> {
  const fail = (reason: string): PublicPlayerResult => ({ success: false, sources: [], error: `${config.name}: ${reason}` });
  let server: BrowserServer | undefined; let timer: ReturnType<typeof setTimeout> | undefined;
  let phase = 'launch';
  try {
    const { chromium } = await import('playwright');
    server = await chromium.launchServer({ executablePath: await chromePath(), headless: true, chromiumSandbox: true,
      host: '127.0.0.1', timeout: remaining(deadline), env: Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])) });
    const browser = await chromium.connect(server.wsEndpoint(), { timeout: remaining(deadline, 3000) });
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage();
    context.on('page', popup => { if (popup !== page) void popup.close().catch(() => undefined); });
    const hosts = new Set(config.browserHosts);
    const seen = new Set<string>(); let pending = Promise.resolve(); let finish!: (value: PublicPlayerResult) => void;
    const resolved = new Promise<PublicPlayerResult>(resolve => { finish = resolve; });
    timer = setTimeout(() => {
      finish(fail('no verified programme media before timeout'));
      // Also interrupt a pending page navigation/menu action at the deadline.
      void server?.kill().catch(() => undefined);
    }, remaining(deadline, DEADLINE_MS));
    const capture = async (req: Request) => {
      const received = await req.allHeaders();
      const headers: Record<string, string> = { 'User-Agent': received['user-agent'] || '', Referer: received.referer || config.origin + '/' };
      if (!headers['User-Agent'] || new URL(headers.Referer).origin !== config.origin) return;
      try {
        const type = await verifyPublicPlayerMedia(req.url(), headers, deadline);
        finish({ success: true, sources: [{ quality: 'auto', title: config.name, url: req.url(), type,
          referer: headers.Referer, headers, requiresSegmentProxy: true, status: 'working', language: 'en', refreshBeforeUse: true }] });
      } catch (error) {
        if (process.env.FOXSTREAM_PUBLIC_PLAYER_DEBUG === '1') console.log('[Public player]', config.name, 'candidate rejected', error instanceof Error ? error.message : 'Error');
      }
    };
    await page.route('**/*', async route => {
      const req = route.request(); const url = new URL(req.url());
      if (url.protocol === 'https:' && config.isMediaCandidate(url, req.resourceType())) {
        if (!seen.has(req.url()) && seen.size < 3) {
          seen.add(req.url()); pending = pending.then(() => capture(req)).catch(() => undefined);
        }
        await route.abort().catch(() => undefined); return;
      }
      if (url.protocol !== 'https:' || !hosts.has(url.hostname) || req.resourceType() === 'media' || /\.(m3u8|mpd|m4s|ts|mp4)(?:$|\?)/i.test(url.href)) {
        await route.abort().catch(() => undefined); return;
      }
      await route.continue().catch(() => undefined);
    });
    phase = 'navigation';
    await page.goto(config.origin + config.pagePath, { waitUntil: 'domcontentloaded', timeout: remaining(deadline, 12000) });
    phase = 'prepare';
    if (config.prepare) await config.prepare(page);
    phase = 'media';
    return await resolved;
  } catch (error) {
    if (process.env.FOXSTREAM_PUBLIC_PLAYER_DEBUG === '1') console.log('[Public player]', config.name, phase, error instanceof Error ? error.name : 'Error');
    return fail('public player could not resolve playable media');
  }
  finally {
    if (timer) clearTimeout(timer);
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([server?.kill().catch(() => undefined), new Promise<void>(resolve => { cleanupTimer = setTimeout(resolve, 1500); })]); }
    finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
  }
}

/** Bound browser concurrency and coalesce identical requests across both adapters. */
const line = createLine();
const inFlight = new Map<string, Promise<PublicPlayerResult>>();
export function queuedPublicPlayer(name: string, config: PublicPlayerConfig): Promise<PublicPlayerResult> {
  const key = `${currentLane()}:${name}`, existing = inFlight.get(key); if (existing) return existing;
  const started = Date.now();
  const task = line.add<PublicPlayerResult>(() => Date.now() - started > DEADLINE_MS
    ? { success: false, sources: [], error: `${config.name}: resolver busy; retry shortly` }
    : resolvePublicPlayer(config, started + DEADLINE_MS));
  inFlight.set(key, task);
  void task.finally(() => inFlight.delete(key)); return task;
}

export function validPublicPlayerIdentity(id: string, type: 'movie' | 'tv', season?: number, episode?: number): boolean {
  return /^\d{1,10}$/.test(id) && ['movie', 'tv'].includes(type) &&
    (type !== 'tv' || (Number.isInteger(season) && season! >= 0 && Number.isInteger(episode) && episode! > 0));
}
