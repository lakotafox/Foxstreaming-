/** StreamingUnity's ordinary Vixcloud player. Catalogue identities are checked
 * against TMDB, including the selected TV episode. Only public, identity-format
 * AES-128 HLS is supported; no DRM, accounts, or license/challenge handling.
 */
import { access } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { createDecipheriv } from 'node:crypto';
import { Agent, fetch as publicFetch } from 'undici';
import type { BrowserServer, Request } from 'playwright';
import type { PublicPlayerResult } from './bounded-public-player-extractor';
import { createLine, currentLane } from './lookup-lanes';

const SITE = 'https://streamingunity.fun';
const PLAYER = 'https://vixcloud.cc';
const BUDGET_MS = 25_000;
const MAX_TEXT = 4 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0';
type Identity = { id: number; slug: string; episodeId?: number };
type AesKey = { url: string; iv: Buffer };
export interface UnityPlaylistTarget { url: string; variant: boolean; key?: AesKey }
const identities = new Map<string, { at: number; identity: Identity }>();
const line = createLine();
const inFlight = new Map<string, Promise<PublicPlayerResult>>();

function left(deadline: number, cap = 8000): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('StreamingUnity deadline exceeded');
  return Math.min(remaining, cap);
}

function publicAddress(address: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
      !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && (b === 168 || b === 0)) && !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 198 && (b === 18 || b === 19));
  }
  return /^[23][0-9a-f]{3}:/i.test(address) && !address.toLowerCase().startsWith('2001:db8:');
}

function safeUrl(raw: string, base?: string): URL {
  const url = new URL(raw, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.hostname.includes('.') || /\.(local|localhost|internal)$/i.test(url.hostname)) throw new Error('Unsupported public URL');
  return url;
}

/** TLS remains verified, with validated DNS answers pinned into the connection. */
async function readPublic(raw: string, headers: Record<string, string>, deadline: number, cap = MAX_TEXT, sample = false): Promise<Buffer> {
  const url = safeUrl(raw);
  if (process.env.FOXSTREAM_UNITY_DEBUG === '1') console.log('[Unity] read', url.hostname, sample ? 'sample' : 'metadata');
  const signal = AbortSignal.timeout(left(deadline));
  const records = await Promise.race([
    lookup(url.hostname, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('Public DNS timed out')), { once: true })),
  ]);
  if (!records.length || records.some(record => !publicAddress(record.address))) throw new Error('Address is not public');
  const dispatcher = new Agent({ connect: { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250, lookup: (_host, options, done) => {
    const matching = options.family ? records.filter(record => record.family === options.family) : records;
    if (!matching.length) { done(new Error('No matching public address'), []); return; }
    if (options.all) done(null, matching);
    else done(null, matching[0].address, matching[0].family);
  } } });
  try {
    const response = await publicFetch(url, { headers: sample ? { ...headers, Range: 'bytes=0-1023' } : headers,
      redirect: 'manual', signal: AbortSignal.timeout(left(deadline)), dispatcher });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Public source unavailable'); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Public source returned no body');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        if (!sample && size + value.length > cap) throw new Error('Public response exceeds cap');
        const chunk = sample ? value.subarray(0, cap - size) : value;
        chunks.push(chunk); size += chunk.length;
        if (sample && size >= cap) break;
      }
    } finally { await reader.cancel().catch(() => undefined); }
    return Buffer.concat(chunks);
  } finally { await dispatcher.destroy().catch(() => undefined); }
}

export function unityPageProps(html: string): Record<string, any> {
  const match = /\bdata-page=(["'])([\s\S]*?)\1/.exec(html);
  if (!match) throw new Error('Catalogue page is unavailable');
  const named: Record<string, string> = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
  const json = match[2].replace(/&(quot|apos|amp|lt|gt|#\d+|#x[0-9a-f]+);/gi, (_, name: string) => {
    if (name.startsWith('#x')) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith('#')) return String.fromCodePoint(parseInt(name.slice(1), 10));
    return named[name.toLowerCase()];
  });
  const page = JSON.parse(json);
  if (!page?.props || typeof page.props !== 'object') throw new Error('Catalogue has no metadata');
  return page.props;
}

export function unityEpisodeIdentity(props: Record<string, any>, tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Identity {
  const title = props.title;
  if (Number(title?.tmdb_id) !== Number(tmdbId) || title?.type !== type || !Number.isInteger(title?.id) || title.id <= 0 || typeof title.slug !== 'string') {
    throw new Error('Catalogue title does not match TMDB');
  }
  const identity: Identity = { id: title.id, slug: title.slug };
  if (type === 'tv') {
    const loaded = props.loadedSeason;
    const found = loaded?.episodes?.find((item: any) => item.number === episode && item.season_id === loaded.id);
    if (loaded?.number !== season || !Number.isInteger(found?.id) || found.id <= 0) throw new Error('Requested episode is unavailable');
    identity.episodeId = found.id;
  }
  return identity;
}

async function catalogueIdentity(tmdbId: string, type: 'movie' | 'tv', season: number | undefined, episode: number | undefined, deadline: number): Promise<Identity> {
  const headers = { 'User-Agent': USER_AGENT, Referer: SITE + '/' };
  const cacheKey = [tmdbId, type, season, episode].join(':');
  const cached = identities.get(cacheKey);
  if (cached && Date.now() - cached.at < 3600_000) return cached.identity;
  const apiKey = process.env.NEXT_PUBLIC_TMDB_API_KEY;
  if (!apiKey) throw new Error('TMDB metadata is not configured');
  const tmdb = new URL(`https://api.themoviedb.org/3/${type}/${tmdbId}`);
  tmdb.searchParams.set('api_key', apiKey);
  const details = JSON.parse((await readPublic(tmdb.href, { 'User-Agent': USER_AGENT }, deadline, 1024 * 1024)).toString('utf8'));
  const name = type === 'movie' ? details.title : details.name;
  if (typeof name !== 'string' || !name.trim()) throw new Error('TMDB title unavailable');
  const search = new URL('/en/search', SITE); search.searchParams.set('q', name);
  const props = unityPageProps((await readPublic(search.href, headers, deadline)).toString('utf8'));
  const candidates = (Array.isArray(props.titles) ? props.titles : []).filter((item: any) => item.type === type && Number.isInteger(item.id) && item.id > 0 && typeof item.slug === 'string');
  const normalized = (value: string) => value.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  candidates.sort((a: any, b: any) => Number(normalized(b.name || '') === normalized(name)) - Number(normalized(a.name || '') === normalized(name)));
  for (const candidate of candidates.slice(0, 3)) {
    const path = `/en/titles/${candidate.id}-${encodeURIComponent(candidate.slug)}${type === 'tv' ? `/season-${season}` : ''}`;
    const page = unityPageProps((await readPublic(new URL(path, SITE).href, headers, deadline)).toString('utf8'));
    if (Number(page.title?.tmdb_id) !== Number(tmdbId)) continue;
    const identity = unityEpisodeIdentity(page, tmdbId, type, season, episode);
    if (identities.size >= 200) identities.delete(identities.keys().next().value!);
    identities.set(cacheKey, { at: Date.now(), identity }); return identity;
  }
  throw new Error('No exact catalogue match');
}

function attributes(line: string): Record<string, string> {
  return Object.fromEntries([...line.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)].map(match => [match[1], match[2] ?? match[3]]));
}

export function unityPlaylistTarget(text: string, base: string): UnityPlaylistTarget {
  if (!text.trimStart().startsWith('#EXTM3U') || text.includes('#EXT-X-SESSION-KEY:')) throw new Error('Unsupported HLS');
  let variant = false; let sequence = BigInt(0); let key: AesKey | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const value = line.slice('#EXT-X-MEDIA-SEQUENCE:'.length);
      if (!/^\d{1,20}$/.test(value)) throw new Error('Invalid HLS sequence');
      sequence = BigInt(value);
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const values = attributes(line);
      if (values.METHOD === 'NONE') { key = undefined; continue; }
      if (values.METHOD !== 'AES-128' || (values.KEYFORMAT && values.KEYFORMAT !== 'identity')) throw new Error('DRM or unsupported HLS encryption');
      const url = safeUrl(values.URI, base);
      if (url.origin !== PLAYER || url.pathname !== '/storage/enc.key' || url.search) throw new Error('Unexpected public HLS key');
      const encoded = values.IV ? values.IV.replace(/^0x/i, '') : sequence.toString(16);
      if (!/^[0-9a-f]{1,32}$/i.test(encoded)) throw new Error('Invalid HLS IV');
      key = { url: url.href, iv: Buffer.from(encoded.padStart(32, '0'), 'hex') };
    }
    if (line && !line.startsWith('#')) return { url: safeUrl(line, base).href, variant, key };
  }
  throw new Error('Playlist has no programme media');
}

export function unityMediaSample(encrypted: Buffer, key?: Buffer, iv?: Buffer): boolean {
  let bytes = encrypted;
  if (key || iv) {
    if (key?.length !== 16 || iv?.length !== 16 || encrypted.length < 16 || encrypted.length % 16) return false;
    const cipher = createDecipheriv('aes-128-cbc', key, iv); cipher.setAutoPadding(false);
    bytes = Buffer.concat([cipher.update(encrypted), cipher.final()]);
  }
  return (bytes.length >= 377 && [0, 188, 376].every(index => bytes[index] === 0x47)) ||
    (bytes.length >= 12 && ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'emsg'].includes(bytes.toString('ascii', 4, 8)));
}

async function verifyMedia(raw: string, headers: Record<string, string>, deadline: number): Promise<void> {
  let current = raw;
  for (let depth = 0; depth < 3; depth++) {
    const next = unityPlaylistTarget((await readPublic(current, headers, deadline)).toString('utf8'), current);
    if (next.variant) { current = next.url; continue; }
    const key = next.key ? await readPublic(next.key.url, headers, deadline, 16) : undefined;
    const bytes = await readPublic(next.url, headers, deadline, 1024, true);
    if (!unityMediaSample(bytes, key, next.key?.iv)) throw new Error('Programme bytes failed verification');
    return;
  }
  throw new Error('Too many nested playlists');
}

async function executable(): Promise<string | undefined> {
  if (process.env.FOXSTREAM_BROWSER_EXECUTABLE) { await access(process.env.FOXSTREAM_BROWSER_EXECUTABLE); return process.env.FOXSTREAM_BROWSER_EXECUTABLE; }
  const paths = process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const path of paths) { try { await access(path); return path; } catch { /* Try next browser. */ } }
  return undefined;
}

async function resolve(tmdbId: string, type: 'movie' | 'tv', season: number | undefined, episode: number | undefined, deadline: number): Promise<PublicPlayerResult> {
  let server: BrowserServer | undefined; let timer: ReturnType<typeof setTimeout> | undefined;
  let browserDeadline: ReturnType<typeof setTimeout> | undefined;
  let phase = 'catalogue';
  const failure = (): PublicPlayerResult => ({ success: false, sources: [], error: 'StreamingUnity did not provide verified media before the deadline' });
  try {
    const identity = await catalogueIdentity(tmdbId, type, season, episode, deadline);
    phase = 'launch';
    const { chromium } = await import('playwright');
    server = await chromium.launchServer({ executablePath: await executable(), headless: true, chromiumSandbox: true, host: '127.0.0.1', timeout: left(deadline),
      env: Object.fromEntries(['HOME', 'PATH', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])) });
    browserDeadline = setTimeout(() => { void server?.kill().catch(() => undefined); }, left(deadline, BUDGET_MS));
    const browser = await chromium.connect(server.wsEndpoint(), { timeout: left(deadline, 3000) });
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage(); context.on('page', popup => { if (popup !== page) void popup.close().catch(() => undefined); });
    let finish!: (value: PublicPlayerResult) => void;
    const result = new Promise<PublicPlayerResult>(done => { finish = done; });
    timer = setTimeout(() => { finish(failure()); void server?.kill().catch(() => undefined); }, left(deadline, BUDGET_MS));
    let captured = false;
    const capture = async (request: Request) => {
      try {
        const incoming = await request.allHeaders();
        const headers = { 'User-Agent': incoming['user-agent'] || USER_AGENT, Referer: incoming.referer || PLAYER + '/' };
        if (new URL(headers.Referer).origin !== PLAYER) return;
        phase = 'media';
        await verifyMedia(request.url(), headers, deadline);
        finish({ success: true, sources: [{ quality: 'auto', title: 'StreamingUnity / Vixcloud (Original)', url: request.url(), type: 'hls',
          referer: headers.Referer, headers, requiresSegmentProxy: true, status: 'working', language: 'en', refreshBeforeUse: true }] });
      } catch (error) {
        if (process.env.FOXSTREAM_UNITY_DEBUG === '1') console.log('[Unity]', phase, error instanceof Error ? error.name : 'Error');
        finish(failure());
      }
    };
    await page.route('**/*', async route => {
      const request = route.request(); const url = new URL(request.url());
      if (url.origin === PLAYER && /^\/playlist\/\d+$/.test(url.pathname)) {
        if (!captured) { captured = true; void capture(request); }
        await route.abort().catch(() => undefined); return;
      }
      // Browser metadata/scripts only: no programme data or keys are buffered.
      if (url.protocol !== 'https:' || !['streamingunity.fun', 'vixcloud.cc'].includes(url.hostname) ||
          request.resourceType() === 'media' || url.pathname.endsWith('/enc.key') || /\.(m3u8|mpd|mp4|ts|m4s)(?:$|\?)/i.test(url.href)) {
        await route.abort().catch(() => undefined); return;
      }
      await route.continue().catch(() => undefined);
    });
    // This is the same public iframe used by /watch, retaining the site's own
    // embedding/referrer context without loading its redundant outer UI.
    const watch = new URL(`/en/iframe/${identity.id}`, SITE);
    if (identity.episodeId) watch.searchParams.set('episode_id', String(identity.episodeId));
    phase = 'player';
    await page.goto(watch.href, { waitUntil: 'commit', timeout: left(deadline, 12000) });
    return await result;
  } catch (error) {
    if (process.env.FOXSTREAM_UNITY_DEBUG === '1') console.log('[Unity]', phase, error instanceof Error ? error.name : 'Error');
    return failure();
  }
  finally {
    if (timer) clearTimeout(timer);
    if (browserDeadline) clearTimeout(browserDeadline);
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([server?.kill().catch(() => undefined), new Promise<void>(done => { cleanupTimer = setTimeout(done, 1500); })]); }
    finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
  }
}

export function extractStreamingUnityStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<PublicPlayerResult> {
  if (!/^\d{1,10}$/.test(tmdbId) || !['movie', 'tv'].includes(type) ||
      (type === 'tv' && (!Number.isInteger(season) || season! < 1 || !Number.isInteger(episode) || episode! < 1))) {
    return Promise.resolve({ success: false, sources: [], error: 'Invalid StreamingUnity programme identifier' });
  }
  const key = [currentLane(), tmdbId, type, season, episode].join(':');
  const existing = inFlight.get(key); if (existing) return existing;
  const deadline = Date.now() + BUDGET_MS;
  const task = line.add<PublicPlayerResult>(() => resolve(tmdbId, type, season, episode, deadline));
  inFlight.set(key, task);
  void task.finally(() => inFlight.delete(key)); return task;
}
