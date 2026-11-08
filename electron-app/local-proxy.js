/**
 * Local Proxy Server for FoxStream Electron App
 *
 * Lightweight Express server that replaces wrangler dev for local use.
 * Handles CORS, sets proper headers, and proxies requests to CDNs.
 */

const http = require('http');
const https = require('https');
const url = require('url');
const { spawn } = require('child_process');

const PORT = process.env.PROXY_PORT || 8787;

// Track active transcode process (only one at a time)
let activeTranscode = null;

// CORS headers
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, HEAD',
  'Access-Control-Allow-Headers': 'Range, Content-Type, X-Request-ID, Authorization, Referer, Origin',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
  'Access-Control-Max-Age': '86400',
};

// Create server
const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  // Health check
  if (pathname === '/health') {
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'healthy', port: PORT }));
    return;
  }

  // Stream proxy - /stream?url=<encoded_url>
  if (pathname === '/stream' || pathname.startsWith('/stream/')) {
    const targetUrl = parsedUrl.query.url;

    if (!targetUrl) {
      res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing url parameter' }));
      return;
    }

    try {
      await proxyRequest(targetUrl, req, res, parsedUrl.query.referer);
    } catch (err) {
      console.error('[Proxy] Error:', err.message);
      res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Generic proxy - extract URL from path
  // Format: /proxy?url=<encoded_url> or /<encoded_url>
  if (pathname === '/proxy' || pathname.startsWith('/proxy/')) {
    const targetUrl = parsedUrl.query.url;

    if (!targetUrl) {
      res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing url parameter' }));
      return;
    }

    try {
      await proxyRequest(targetUrl, req, res, parsedUrl.query.referer);
    } catch (err) {
      console.error('[Proxy] Error:', err.message);
      res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // HLS segment proxy - /hls?url=<segment_url>&referer=<referer>
  if (pathname === '/hls' || pathname.startsWith('/hls/')) {
    const targetUrl = parsedUrl.query.url;
    const referer = parsedUrl.query.referer;

    if (!targetUrl) {
      res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing url parameter' }));
      return;
    }

    try {
      await proxyRequest(targetUrl, req, res, referer);
    } catch (err) {
      console.error('[Proxy] HLS Error:', err.message);
      res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Transcode endpoint - /transcode?url=<stream_url>&start=<seconds>
  // Re-encodes audio to AAC while copying video stream (fixes DTS/TrueHD/Atmos)
  if (pathname === '/transcode') {
    const targetUrl = parsedUrl.query.url;
    const startTime = parsedUrl.query.start || '0';

    if (!targetUrl) {
      res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing url parameter' }));
      return;
    }

    console.log(`[Transcode] Starting: ${targetUrl.substring(0, 80)}... from ${startTime}s`);

    // Kill any existing transcode for cleanup
    if (activeTranscode) {
      try { activeTranscode.kill('SIGKILL'); } catch {}
      activeTranscode = null;
    }

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel', 'warning',
    ];

    // Add seek position if not starting from beginning
    if (parseFloat(startTime) > 0) {
      ffmpegArgs.push('-ss', startTime);
    }

    ffmpegArgs.push(
      '-i', targetUrl,
      '-c:v', 'copy',        // Copy video as-is (no re-encoding)
      '-c:a', 'aac',         // Transcode audio to AAC
      '-b:a', '192k',        // Good audio quality
      '-ac', '2',            // Stereo (universal compatibility)
      '-movflags', 'frag_keyframe+empty_moov+faststart',
      '-f', 'mp4',           // Output fragmented MP4
      'pipe:1'               // Pipe to stdout
    );

    const ffmpeg = spawn('ffmpeg', ffmpegArgs);
    activeTranscode = ffmpeg;

    let headersSent = false;
    let ffmpegError = '';

    ffmpeg.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      ffmpegError += msg + '\n';
      console.log(`[Transcode:ffmpeg] ${msg}`);
    });

    ffmpeg.stdout.on('data', (chunk) => {
      if (!headersSent) {
        res.writeHead(200, {
          ...corsHeaders,
          'Content-Type': 'video/mp4',
          'Transfer-Encoding': 'chunked',
          'Cache-Control': 'no-cache',
        });
        headersSent = true;
      }
      res.write(chunk);
    });

    ffmpeg.on('close', (code) => {
      console.log(`[Transcode] FFmpeg exited with code ${code}`);
      if (activeTranscode === ffmpeg) activeTranscode = null;

      if (!headersSent && code !== 0) {
        res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'FFmpeg failed', details: ffmpegError.substring(0, 500) }));
      } else {
        res.end();
      }
    });

    ffmpeg.on('error', (err) => {
      console.error(`[Transcode] FFmpeg spawn error: ${err.message}`);
      if (activeTranscode === ffmpeg) activeTranscode = null;
      if (!headersSent) {
        res.writeHead(500, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `FFmpeg not found: ${err.message}` }));
      } else {
        res.end();
      }
    });

    // If client disconnects, kill ffmpeg
    req.on('close', () => {
      if (ffmpeg && !ffmpeg.killed) {
        console.log('[Transcode] Client disconnected, killing FFmpeg');
        ffmpeg.kill('SIGKILL');
        if (activeTranscode === ffmpeg) activeTranscode = null;
      }
    });

    return;
  }

  // 404 for unknown routes
  res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found', path: pathname }));
});

/**
 * Proxy a request to the target URL
 */
function proxyRequest(targetUrl, clientReq, clientRes, referer) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(targetUrl);
      const isHttps = parsed.protocol === 'https:';
      const lib = isHttps ? https : http;

      // Build headers
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity', // Don't ask for compression
        'Connection': 'keep-alive',
      };

      // Add referer if provided
      if (referer) {
        headers['Referer'] = referer;
        try {
          headers['Origin'] = new URL(referer).origin;
        } catch {}
      }

      // Forward range header for video seeking
      if (clientReq.headers.range) {
        headers['Range'] = clientReq.headers.range;
      }

      const options = {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: clientReq.method,
        headers,
        timeout: 30000,
      };

      console.log(`[Proxy] ${clientReq.method} ${targetUrl.substring(0, 80)}...`);

      const proxyReq = lib.request(options, (proxyRes) => {
        // Build response headers
        const responseHeaders = { ...corsHeaders };

        // Forward content headers
        const forwardHeaders = [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
          'cache-control',
          'etag',
          'last-modified',
        ];

        for (const header of forwardHeaders) {
          if (proxyRes.headers[header]) {
            responseHeaders[header] = proxyRes.headers[header];
          }
        }

        // Handle redirects
        if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
          const redirectUrl = proxyRes.headers.location;
          console.log(`[Proxy] Redirect ${proxyRes.statusCode} -> ${redirectUrl.substring(0, 60)}...`);

          // Follow redirect
          proxyRequest(redirectUrl, clientReq, clientRes, referer)
            .then(resolve)
            .catch(reject);
          return;
        }

        clientRes.writeHead(proxyRes.statusCode, responseHeaders);
        proxyRes.pipe(clientRes);

        proxyRes.on('end', resolve);
        proxyRes.on('error', reject);
      });

      proxyReq.on('error', (err) => {
        console.error(`[Proxy] Request error: ${err.message}`);
        reject(err);
      });

      proxyReq.on('timeout', () => {
        proxyReq.destroy();
        reject(new Error('Request timeout'));
      });

      // For POST requests, pipe the body
      if (clientReq.method === 'POST') {
        clientReq.pipe(proxyReq);
      } else {
        proxyReq.end();
      }

    } catch (err) {
      reject(err);
    }
  });
}

// Start server
server.listen(PORT, () => {
  console.log(`[LocalProxy] Running on http://localhost:${PORT}`);
  console.log(`[LocalProxy] Health check: http://localhost:${PORT}/health`);
});

// Handle shutdown
process.on('SIGTERM', () => {
  console.log('[LocalProxy] Shutting down...');
  if (activeTranscode) { try { activeTranscode.kill('SIGKILL'); } catch {} }
  server.close(() => process.exit(0));
});

process.on('SIGINT', () => {
  console.log('[LocalProxy] Shutting down...');
  if (activeTranscode) { try { activeTranscode.kill('SIGKILL'); } catch {} }
  server.close(() => process.exit(0));
});
