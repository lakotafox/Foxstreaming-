/**
 * MegaCartoons' public cartoon catalog. Uses its ordinary browser page and
 * declared MP4, with exact series/year/episode matching and a <=1 KiB probe.
 * No saved cookies, access challenges, third-party embeds or bulk downloads.
 */
import { access } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Browser, BrowserServer } from 'playwright';
import { createLine, currentLane } from './lookup-lanes';

const SITE = 'https://www.megacartoons.net';
const MEDIA_HOST = 'ww.megacartoons.net';
const FUNNIER_SITE = 'https://www.funniermoments.net';
const FUNNIER_MEDIA_HOST = 'ww.funniermoments.net';
const TIMEOUT = 22_000;
// Year distinguishes original series from reboots with identical names.
const CATALOG: Record<string, [number, string]> = {
  'SpongeBob SquarePants': [1999, 'spongebob-squarepants'],
  'Baby Looney Tunes': [2002, 'baby-looney-tunes'],
  'Batman Beyond': [1999, 'batman-beyond'],
  'Batman: The Animated Series': [1992, 'batman-the-animated-series'],
  'Batman: The Brave and the Bold': [2008, 'batman-the-brave-and-the-bold'],
  'Be Cool, Scooby-Doo!': [2015, 'be-cool-scooby-doo'],
  'Ben 10': [2005, 'ben-10'],
  'Ben 10: Alien Force': [2008, 'ben-10-alien-force'],
  'Ben 10: Ultimate Alien': [2010, 'ben-10-ultimate-alien'],
  'Courage the Cowardly Dog': [1999, 'courage-the-cowardly-dog'],
  'Cow and Chicken': [1997, 'cow-and-chicken'],
  "Dexter's Laboratory": [1996, 'dexters-laboratory'],
  'Duck Dodgers': [2003, 'duck-dodgers'],
  'DuckTales': [2017, 'ducktales'], // Sister catalog FunnierMoments, not the 1987 original.
  "Foster's Home for Imaginary Friends": [2004, 'fosters-home-for-imaginary-friends'],
  'I Am Weasel': [1997, 'i-am-weasel'],
  'Johnny Bravo': [1997, 'johnny-bravo'],
  'Samurai Jack': [2001, 'samurai-jack'],
  'Scooby-Doo, Where Are You!': [1969, 'scooby-doo-where-are-you'],
  'Scooby-Doo! Mystery Incorporated': [2010, 'scooby-doo-mystery-incorporated'],
  'Spider-Man': [1994, 'spider-man-the-animated-series'],
  'Superman: The Animated Series': [1996, 'superman-the-animated-series'],
  'Teen Titans': [2003, 'teen-titans'],
  "The Avengers: Earth's Mightiest Heroes": [2010, 'the-avengers-earths-mightiest-heroes'],
  'The Batman': [2004, 'the-batman'],
  'The Looney Tunes Show': [2011, 'the-looney-tunes-show'],
  'The New Batman Adventures': [1997, 'the-new-batman-adventures'],
  'The Powerpuff Girls': [1998, 'the-powerpuff-girls'],
  'The Spectacular Spider-Man': [2008, 'the-spectacular-spider-man'],
  'The Tom and Jerry Show': [2014, 'the-tom-and-jerry-show'],
  'Tom and Jerry Tales': [2006, 'tom-and-jerry-tales'],
};

export interface MegaCartoonsStream {
  quality: string; title: string; url: string; type: 'mp4'; referer: string;
  headers: Record<string, string>; requiresSegmentProxy: false; status: 'working';
  language: 'en'; refreshBeforeUse: true;
}
export interface MegaCartoonsResult { success: boolean; sources: MegaCartoonsStream[]; error?: string }

export function normalizeCartoonTitle(title: string): string {
  return title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]/g, '');
}
export function cartoonSlug(title: string): string {
  return title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’']/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
export function matchCartoonSeries(name: string, year: number): string | undefined {
  return Object.entries(CATALOG).find(([title, [airYear]]) => year === airYear && normalizeCartoonTitle(title) === normalizeCartoonTitle(name))?.[1][1];
}
export function cartoonMediaUrl(raw: string, seriesSlug: string): URL {
  const mediaHost = seriesSlug === 'ducktales' ? FUNNIER_MEDIA_HOST : MEDIA_HOST;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.hostname !== mediaHost || url.username || url.password || url.port ||
      !url.pathname.startsWith(`/cartoons/${seriesSlug}/`) || !url.pathname.endsWith('.mp4') || url.search || url.hash ||
      /%|\.\./.test(url.pathname)) throw new Error('Unexpected cartoon media address');
  return url;
}
export function matchesCartoonPage(pageTitle: string, heading: string, series: string, episode: string): boolean {
  const aliases: Record<string, string> = { 'Spider-Man': 'Spider-Man: The Animated Series', 'Scooby-Doo, Where Are You!': 'Scooby Doo, Where Are You!' };
  const seriesName = aliases[series] || series;
  const identity = normalizeCartoonTitle(pageTitle);
  return [normalizeCartoonTitle(`${seriesName} - ${episode}`), normalizeCartoonTitle(`${episode} - ${seriesName}`)].includes(identity) &&
    normalizeCartoonTitle(heading) === normalizeCartoonTitle(episode);
}
function remaining(deadline: number, max = 6500): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('Cartoon resolution timed out');
  return Math.min(left, max);
}
function isPublic(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0)) &&
      !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && (b === 18 || b === 19));
  }
  return isIP(address) === 6 && !address.startsWith('::') && !/^(fc|fd|fe[89ab]|ff)/i.test(address);
}
async function bounded<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Cartoon resolution timed out')), milliseconds);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function verifyMp4(url: URL, headers: Record<string, string>, deadline: number): Promise<void> {
  const records = await bounded(lookup(url.hostname, { all: true }), remaining(deadline, 2500));
  if (!records.length || records.some(record => !isPublic(record.address))) throw new Error('Non-public cartoon media host');
  const record = records[0];
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(url, {
      headers: { ...headers, Range: 'bytes=0-1023' },
      lookup: (_host, options, callback) => {
        const done = callback as (...args: unknown[]) => void;
        if (options.all) done(null, [record]); else done(null, record.address, record.family);
      },
      signal: AbortSignal.timeout(remaining(deadline)),
    }, response => {
      if (response.statusCode !== 206 || !/^bytes 0-1023\/\d+$/.test(response.headers['content-range'] || '')) {
        response.destroy(); reject(new Error('Cartoon media did not honor its bounded range')); return;
      }
      const chunks: Buffer[] = []; let size = 0;
      response.on('data', (data: Buffer) => {
        const chunk = data.subarray(0, 1024 - size); chunks.push(chunk); size += chunk.length;
        if (size >= 1024) {
          response.destroy();
          const bytes = Buffer.concat(chunks);
          if (bytes.toString('ascii', 4, 8) !== 'ftyp') reject(new Error('Cartoon response was not MP4'));
          else resolve();
        }
      });
      response.on('end', () => { if (size < 1024) reject(new Error('Truncated cartoon sample')); });
      response.on('error', reject);
    });
    req.on('error', reject); req.end();
  });
}
async function metadata(path: string, deadline: number): Promise<any> {
  const key = process.env.NEXT_PUBLIC_TMDB_API_KEY;
  if (!key) throw new Error('TMDB metadata unavailable');
  const url = new URL(`https://api.themoviedb.org/3${path}`); url.searchParams.set('api_key', key); url.searchParams.set('language', 'en-US');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(remaining(deadline)) });
  if (!response.ok) throw new Error('TMDB episode unavailable');
  return response.json();
}
async function chromePath(): Promise<string | undefined> {
  const configured = process.env.FOXSTREAM_BROWSER_EXECUTABLE;
  if (configured) { await access(configured); return configured; }
  for (const file of process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    try { await access(file); return file; } catch { /* next installed browser */ }
  }
  return undefined;
}
const line = createLine();
const inFlight = new Map<string, Promise<MegaCartoonsResult>>();
async function resolveCartoon(tmdbId: string, season: number, episode: number, deadline: number): Promise<MegaCartoonsResult> {
  let browser: Browser | undefined; let server: BrowserServer | undefined;
  let hardStop: ReturnType<typeof setTimeout> | undefined;
  try {
    const [show, showEpisode] = await Promise.all([metadata(`/tv/${tmdbId}`, deadline), metadata(`/tv/${tmdbId}/season/${season}/episode/${episode}`, deadline)]);
    const seriesSlug = matchCartoonSeries(String(show.name || ''), Number(String(show.first_air_date).slice(0, 4)));
    if (!seriesSlug || typeof showEpisode.name !== 'string' || !showEpisode.name.trim() ||
        showEpisode.season_number !== season || showEpisode.episode_number !== episode) {
      return { success: false, sources: [], error: 'This episode is outside the verified MegaCartoons catalog' };
    }
    const site = seriesSlug === 'ducktales' ? FUNNIER_SITE : SITE;
    const brand = seriesSlug === 'ducktales' ? 'FunnierMoments' : 'MegaCartoons';
    const { chromium } = await import('playwright');
    server = await chromium.launchServer({ executablePath: await chromePath(), chromiumSandbox: true, headless: true, host: '127.0.0.1', timeout: remaining(deadline, 8000), env: Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])) });
    hardStop = setTimeout(() => { void server?.kill().catch(() => undefined); }, remaining(deadline, TIMEOUT));
    browser = await chromium.connect(server.wsEndpoint(), { timeout: remaining(deadline, 3000) });
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(remaining(deadline));
    context.on('page', popup => { if (popup !== page) void popup.close().catch(() => undefined); });
    await page.route('**/*', async route => {
      const req = route.request(); const url = new URL(req.url());
      // Only this catalog's page assets; abort video before it buffers a programme.
      if (url.protocol !== 'https:' || url.hostname !== new URL(site).hostname || req.resourceType() === 'media' || /\.(mp4|m3u8)(?:$|\?)/i.test(req.url())) {
        await route.abort().catch(() => undefined); return;
      }
      await route.continue().catch(() => undefined);
    });
    const episodeUrl = `${site}/${cartoonSlug(showEpisode.name)}/`;
    const response = await page.goto(episodeUrl, { waitUntil: 'domcontentloaded', timeout: remaining(deadline, 10000) });
    if (!response?.ok()) throw new Error('Cartoon episode page unavailable');
    const title = await page.title(); const heading = await page.locator('h1').first().textContent({ timeout: remaining(deadline, 2000) });
    if (!matchesCartoonPage(title, heading || '', show.name, showEpisode.name)) throw new Error('Cartoon episode identity did not match');
    // Read a declarative player URL, never evaluate provider scripts in Node.
    const scripts = await page.locator('script:not([src])').allTextContents();
    const match = scripts.join('\n').match(/\bfile\s*:\s*["'](https:\/\/ww\.(?:megacartoons|funniermoments)\.net\/cartoons\/[^"']+\.mp4)["']/);
    if (!match) throw new Error('Cartoon player has no MP4');
    const media = cartoonMediaUrl(match[1], seriesSlug);
    const headers = { Referer: episodeUrl, 'User-Agent': await page.evaluate(() => navigator.userAgent) };
    await verifyMp4(media, headers, deadline);
    return { success: true, sources: [{ quality: 'source', title: `${brand} — ${show.name}: ${showEpisode.name}`, url: media.href, type: 'mp4', referer: episodeUrl, headers, requiresSegmentProxy: false, status: 'working', language: 'en', refreshBeforeUse: true }] };
  } catch {
    return { success: false, sources: [], error: 'MegaCartoons did not provide a matching, verified episode' };
  } finally {
    if (hardStop) clearTimeout(hardStop);
    // Only this resolver's disposable browser process group; no broad process kill.
    if (server) await bounded(server.kill().catch(() => undefined), 1500).catch(() => undefined);
  }
}
export async function extractMegaCartoonsStreams(tmdbId: string, type: 'movie' | 'tv', season?: number, episode?: number): Promise<MegaCartoonsResult> {
  if (!/^\d+$/.test(tmdbId) || type !== 'tv' || !Number.isSafeInteger(season) || !Number.isSafeInteger(episode) || season! < 1 || episode! < 1) {
    return { success: false, sources: [], error: 'MegaCartoons supports numbered television episodes only' };
  }
  const key = `${currentLane()}:${tmdbId}:${season}:${episode}`;
  const existing = inFlight.get(key); if (existing) return existing;
  const deadline = Date.now() + TIMEOUT;
  const work = line.add<MegaCartoonsResult>(() => Date.now() >= deadline - 1500
    ? { success: false, sources: [], error: 'Cartoon resolver is busy; please retry' }
    : resolveCartoon(tmdbId, season!, episode!, deadline));
  const task: Promise<MegaCartoonsResult> = bounded(work, TIMEOUT + 1500).catch(() => ({
    success: false, sources: [], error: 'Cartoon resolver is busy; please retry',
  }));
  inFlight.set(key, task);
  try { return await task; } finally { inFlight.delete(key); }
}
