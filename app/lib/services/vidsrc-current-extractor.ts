/** Current VidSrc player protocol. All session tokens come from the public
 * player pages; no challenge, account, or media DRM is bypassed. */
import { Worker } from 'node:worker_threads';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';

const BASE = 'https://vidsrc.sh';
export const VIDSRC_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

type Json = Record<string, any>;
export type CurrentVidSrcSource = {
  quality: string; title: string; url: string; type: 'hls'; referer: string;
  headers: Record<string, string>; requiresSegmentProxy: boolean;
  status: 'working'; refreshBeforeUse: true;
};

// The only caller input is a numeric title/episode identity. Every subsequent
// URL comes from that title's trusted VidSrc descriptor/config/source response.
// Pool domains rotate by title; validate and pin their public DNS addresses
// instead of maintaining an incomplete list of individual CDN names.
export function validateVidSrcProviderUrl(value: string | URL, base?: string | URL): URL {
  let url: URL;
  try { url = new URL(value, base); } catch { throw new Error('Invalid VidSrc provider URL'); }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const explicitPort = typeof value === 'string' && /^https:\/\/[^/?#]*:\d+(?:[/?#]|$)/i.test(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || explicitPort || url.href.length > 16384 ||
      isIP(hostname) || !hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal|lan|localdomain|home|test|invalid)$/.test(hostname) || hostname === 'home.arpa' || hostname.endsWith('.home.arpa')) {
    throw new Error('VidSrc advertised an unsupported provider URL');
  }
  url.hash = '';
  return url;
}
const providerUrl = validateVidSrcProviderUrl;

export function isPublicVidSrcAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (isIP(address) === 6) {
    const [first, second] = address.split(':').map(part => Number.parseInt(part || '0', 16));
    return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff &&
      !(first === 0x2001 && (second < 0x200 || second === 0xdb8));
  }
  return false;
}

export function vidSrcSourceApi(config: Json, metadata: Json, type: 'movie' | 'tv', season?: number, episode?: number): URL {
  const sourceApi = providerUrl(config.api || config.streamBase);
  const advertised = metadata.data?.stream_urls_api_host;
  if (advertised !== undefined && advertised !== null && advertised !== '') {
    if (typeof advertised !== 'string' || !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(advertised)) throw new Error('Invalid VidSrc pool hostname');
    const pool = providerUrl(`https://${advertised}/`);
    sourceApi.hostname = pool.hostname;
  }
  if (type === 'tv') {
    sourceApi.searchParams.set('season', String(season));
    sourceApi.searchParams.set('episode', String(episode));
    // The normal player distinguishes an episode metadata request from media
    // with this flag. Without it, HTTP 200 contains no stream_urls field.
    sourceApi.searchParams.set('stream_urls', '');
  }
  sourceApi.searchParams.set('api_token', config.apiToken);
  return sourceApi;
}

function pageConfig(html: string, name: 'CFG' | 'CONFIG'): Json {
  if (/class=["'][^"']*cf-turnstile|data-sitekey=|turnstile\.render\(/i.test(html)) {
    throw new Error('VidSrc requires an interactive challenge');
  }
  const match = html.match(new RegExp(`window\\.${name}\\s*=\\s*(\\{[\\s\\S]*?\\});`));
  if (!match) throw new Error('VidSrc player format changed');
  const value = JSON.parse(match[1]);
  if (!value || typeof value !== 'object') throw new Error('Invalid VidSrc player configuration');
  return value;
}

// Only this fixed local wrapper runs as JavaScript. The fetched module is WASM
// with zero imports: no filesystem, process, network, or Node objects reach it.
// A worker provides a hard execution deadline for malformed provider modules.
const DECODER_PROGRAM = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const mod = await WebAssembly.compile(workerData.wasm);
  if (WebAssembly.Module.imports(mod).length) throw new Error('Decoder imports are forbidden');
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports;
  if (!(ex.memory instanceof WebAssembly.Memory) || typeof ex.alloc !== 'function' || typeof ex.decrypt !== 'function') throw new Error('Invalid decoder exports');
  const bytes = new Uint8Array(workerData.cipher);
  const ptr = ex.alloc(bytes.length);
  if (!Number.isInteger(ptr) || ptr < 0 || ptr + bytes.length > ex.memory.buffer.byteLength) throw new Error('Invalid decoder allocation');
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  const size = ex.decrypt(ptr, bytes.length);
  if (!Number.isInteger(size) || size < 0 || size > 262144 || ptr + 12 + size > ex.memory.buffer.byteLength) throw new Error('Invalid decoder result');
  parentPort.postMessage({ value: new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr + 12, size)) });
})().catch(error => parentPort.postMessage({ error: error.message }));
`;

export function decodeVidSrcEnvelope(wasm: Uint8Array, encoded: string): Promise<string[]> {
  if (!wasm.length || wasm.length > 65_536 || encoded.length > 350_000) return Promise.reject(new Error('VidSrc decoder payload exceeds limits'));
  const cipher = Uint8Array.from(Buffer.from(encoded, 'base64'));
  if (cipher.length < 12) return Promise.reject(new Error('Invalid VidSrc envelope'));
  return new Promise((resolve, reject) => {
    const worker = new Worker(DECODER_PROGRAM, {
      eval: true, execArgv: [], env: {}, workerData: { wasm, cipher },
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    });
    let settled = false;
    const finish = (error?: Error, value?: string[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error); else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error('VidSrc decoder timed out')), 3000);
    worker.once('message', (message: { error?: string; value?: string }) => {
      if (message.error || typeof message.value !== 'string') finish(new Error(message.error || 'Invalid VidSrc decoder response'));
      else finish(undefined, message.value.split('\n').filter(Boolean).slice(0, 8));
    });
    worker.once('error', error => finish(error instanceof Error ? error : new Error('VidSrc decoder failed')));
    worker.once('exit', () => { if (!settled) finish(new Error('VidSrc decoder stopped')); });
  });
}

export async function extractCurrentVidSrcStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<{ success: boolean; sources: CurrentVidSrcSource[]; error?: string }> {
  if (!/^\d{1,10}$/.test(tmdbId) || !['movie', 'tv'].includes(type) || (type === 'tv' && (!Number.isInteger(season) || season! < 1 || !Number.isInteger(episode) || episode! < 1))) {
    return { success: false, sources: [], error: 'Invalid VidSrc content identity' };
  }
  const overall = AbortSignal.timeout(30_000);
  const dnsCache = new Map<string, Promise<LookupAddress[]>>();
  async function read(input: string | URL, referer?: string, limit = 1_048_576, redirects = 0): Promise<Uint8Array> {
    const url = providerUrl(input);
    const signal = AbortSignal.any([overall, AbortSignal.timeout(7000)]);
    let addressesPromise = dnsCache.get(url.hostname);
    if (!addressesPromise) {
      addressesPromise = lookup(url.hostname, { all: true, verbatim: true });
      dnsCache.set(url.hostname, addressesPromise);
    }
    const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
      const abort = () => reject(new Error('VidSrc network request timed out'));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      addressesPromise!.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, () => { signal.removeEventListener('abort', abort); reject(new Error('VidSrc provider DNS is unavailable')); });
    });
    if (!addresses.length || addresses.some(item => !isPublicVidSrcAddress(item.address))) throw new Error('VidSrc provider did not resolve to a public address');
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const request = httpsRequest(url, {
        headers: { 'User-Agent': VIDSRC_USER_AGENT, 'Accept-Encoding': 'identity', ...(referer ? { Referer: referer } : {}) },
        signal, agent: false,
        // Pin the already-validated DNS answer while retaining the original
        // hostname for TLS/SNI, so a second DNS lookup cannot reach a private IP.
        lookup: (_hostname, options, callback) => {
          const selected = options.family ? addresses.filter(item => item.family === options.family) : addresses;
          if (!selected.length) { callback(new Error('No supported public address'), '', 4); return; }
          if (options.all) callback(null, selected as any);
          else callback(null, selected[0].address, selected[0].family);
        },
      }, resolve);
      request.once('error', () => reject(new Error(signal.aborted ? 'VidSrc network request timed out' : 'VidSrc network request failed')));
      request.end();
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode!)) {
      const location = response.headers.location; response.destroy();
      if (!location || redirects >= 3) throw new Error('VidSrc provider redirect limit exceeded');
      return read(providerUrl(location, url), referer, limit, redirects + 1);
    }
    if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) { response.destroy(); throw new Error(`VidSrc upstream returned HTTP ${response.statusCode}`); }
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') { response.destroy(); throw new Error('Unsupported VidSrc response encoding'); }
    if (Number(response.headers['content-length']) > limit) { response.destroy(); throw new Error('VidSrc response exceeds size limit'); }
    const parts: Uint8Array[] = []; let size = 0;
    try {
      for await (const value of response) {
        size += value.byteLength;
        if (size > limit) throw new Error('VidSrc response exceeds size limit');
        parts.push(value);
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'VidSrc response exceeds size limit') throw error;
      throw new Error(signal.aborted ? 'VidSrc network request timed out' : 'VidSrc provider response was interrupted');
    } finally { response.destroy(); }
    const result = new Uint8Array(size); let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
    return result;
  }
  const text = async (url: string | URL, ref?: string, limit?: number) => new TextDecoder().decode(await read(url, ref, limit));
  const json = async (url: string | URL, ref?: string): Promise<Json> => JSON.parse(await text(url, ref));
  try {
    const embed = `${BASE}/embed/${type}/${tmdbId}${type === 'tv' ? `/${season}/${episode}` : ''}`;
    const outer = await text(embed);
    const frameTag = outer.match(/<iframe\b[^>]*\bid=["']player_iframe["'][^>]*>/i)?.[0];
    const descriptorPath = frameTag?.match(/\bdata-api=["']([^"']+)/i)?.[1]?.replaceAll('&amp;', '&');
    if (!descriptorPath) throw new Error('VidSrc player descriptor is missing');
    const descriptor = await json(providerUrl(descriptorPath, BASE));
    if (typeof descriptor.src !== 'string') throw new Error('VidSrc player is unavailable');
    const landingUrl = providerUrl(descriptor.src);
    const referer = `${landingUrl.origin}/`;
    const landing = pageConfig(await text(landingUrl, `${BASE}/`), 'CFG');
    const metadata = await json(providerUrl(landing.metaApi, landingUrl));
    const config = pageConfig(await text(providerUrl(landing.playerUrl, landingUrl), referer), 'CONFIG');
    if (config.rateLimited) throw new Error('VidSrc requested a cooldown; try again later');
    if (typeof config.apiToken !== 'string' || !config.apiToken) throw new Error('VidSrc did not grant a playback session');
    const sourceApi = vidSrcSourceApi(config, metadata, type, season, episode);
    const payload = await json(sourceApi, referer);
    if (String(payload.status_code || payload.status || '200') !== '200') throw new Error('VidSrc has no stream for this title');
    let streams: unknown = payload.data?.stream_urls;
    if (typeof streams === 'string' && payload.vs) {
      const wasm = typeof payload.vs.wasm_url === 'string'
        ? await read(providerUrl(payload.vs.wasm_url), undefined, 65_536)
        : typeof payload.vs.wasm === 'string' ? Uint8Array.from(Buffer.from(payload.vs.wasm, 'base64')) : null;
      if (!wasm) throw new Error('VidSrc decoder is unavailable');
      streams = await decodeVidSrcEnvelope(wasm, streams);
    }
    if (!Array.isArray(streams) || !streams.length) throw new Error('VidSrc returned no source URLs');
    const tokens = new Map<string, string>();
    let lastError = 'No playable VidSrc manifest';
    for (const raw of streams.slice(0, 3)) {
      if (typeof raw !== 'string') continue;
      try {
        const candidate = providerUrl(raw);
        let token = tokens.get(candidate.origin);
        if (token === undefined) {
          const tokenUrl = new URL('/generate.php', candidate); tokenUrl.searchParams.set('api_token', config.apiToken);
          const body = (await text(tokenUrl, referer, 16_384)).trim();
          token = body;
          try { const value = JSON.parse(body); token = typeof value === 'string' ? value : value.token || value.data || value.string || value.result || ''; } catch { /* Plain tokens are supported by the player. */ }
          if (typeof token !== 'string' || !token || token.length > 8192 || /[<>\s]/.test(token)) throw new Error('VidSrc did not grant a media token');
          tokens.set(candidate.origin, token);
        }
        const media = providerUrl(raw.replaceAll('__TOKEN__', encodeURIComponent(token)));
        if (!raw.includes('__TOKEN__')) media.searchParams.set('token', token);
        const manifest = await text(media, referer, 65_536);
        if (!manifest.trimStart().startsWith('#EXTM3U')) throw new Error('VidSrc returned an invalid HLS manifest');
        return { success: true, sources: [{ quality: 'auto', title: 'VidSrc Current', url: media.href, type: 'hls', referer,
          headers: { 'User-Agent': VIDSRC_USER_AGENT, Referer: referer }, requiresSegmentProxy: true, status: 'working', refreshBeforeUse: true }] };
      } catch (error) { lastError = error instanceof Error ? error.message : 'VidSrc media is unavailable'; }
    }
    throw new Error(lastError);
  } catch (error) {
    return { success: false, sources: [], error: error instanceof Error ? error.message : 'Current VidSrc provider failed' };
  }
}
