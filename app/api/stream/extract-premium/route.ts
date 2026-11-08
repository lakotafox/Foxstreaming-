/**
 * Premium Stream Extract API with Progress Streaming (SSE)
 *
 * This endpoint streams progress updates for Real-Debrid downloads
 * so the user can see "Downloading: 45%..." and cancel if they want.
 *
 * GET /api/stream/extract-premium?tmdbId=123&type=movie&rdKey=xxx
 * GET /api/stream/extract-premium?tmdbId=123&type=tv&season=1&episode=1&rdKey=xxx
 *
 * Returns Server-Sent Events:
 * - progress: { status: 'downloading', progress: 45 }
 * - source: { quality: '4K', url: '...' }
 * - error: { message: 'Failed' }
 * - done: { success: true, sources: [...] }
 */

import { NextRequest } from 'next/server';
import { extractRealDebridStreamsWithProgress } from '@/app/lib/services/realdebrid-extractor-progress';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Get IMDB ID from TMDB
async function getImdbId(tmdbId: string, type: 'movie' | 'tv'): Promise<string | null> {
  const apiKey = process.env.NEXT_PUBLIC_TMDB_API_KEY;
  if (!apiKey) return null;

  try {
    const response = await fetch(
      `https://api.themoviedb.org/3/${type}/${tmdbId}/external_ids?api_key=${apiKey}`
    );

    if (!response.ok) return null;

    const data = await response.json();
    return data.imdb_id || null;
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;

  const tmdbId = searchParams.get('tmdbId') || '';
  const type = searchParams.get('type') as 'movie' | 'tv';
  const season = searchParams.get('season') ? parseInt(searchParams.get('season')!) : undefined;
  const episode = searchParams.get('episode') ? parseInt(searchParams.get('episode')!) : undefined;
  const rdKey = searchParams.get('rdKey');

  // Validate required params
  if (!tmdbId || !rdKey || !type) {
    return new Response(
      JSON.stringify({ error: 'Missing required parameters: tmdbId, rdKey, type' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Create a ReadableStream for SSE
  const encoder = new TextEncoder();
  let isCancelled = false;

  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event: string, data: any) => {
        if (isCancelled) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // Controller might be closed
        }
      };

      try {
        // Send initial event
        sendEvent('progress', { status: 'looking_up', progress: 0, torrentName: 'Looking up IMDB ID...' });

        // Get IMDB ID from TMDB
        const imdbId = await getImdbId(tmdbId, type);
        if (!imdbId) {
          sendEvent('error', { message: 'Could not find IMDB ID for this content' });
          controller.close();
          return;
        }

        sendEvent('progress', { status: 'starting', progress: 5, torrentName: 'Searching for torrents...' });

        // Progress callback
        const onProgress = (progressData: {
          torrentName?: string;
          status: string;
          progress: number;
          quality?: string;
          isCached?: boolean;
        }) => {
          sendEvent('progress', progressData);
        };

        // Check if aborted
        const checkAborted = () => isCancelled;

        // Extract streams with progress
        const result = await extractRealDebridStreamsWithProgress(
          imdbId,
          tmdbId,
          type,
          rdKey,
          season,
          episode,
          onProgress,
          checkAborted
        );

        if (isCancelled) {
          sendEvent('cancelled', { message: 'Extraction cancelled by user' });
        } else if (result.success) {
          sendEvent('done', { success: true, sources: result.sources });
        } else {
          sendEvent('error', { message: result.error || 'No sources found' });
        }
      } catch (error) {
        sendEvent('error', { message: error instanceof Error ? error.message : 'Unknown error' });
      } finally {
        try {
          controller.close();
        } catch {
          // Already closed
        }
      }
    },
    cancel() {
      isCancelled = true;
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
