# FoxStream

## Quick Reference
- **Version**: 3.1.1
- **Ports**: Next.js=3006, Proxy=8787, RPI=3001
- **Stack**: Next.js 16 + React 19 + Electron + Tailwind + TypeScript strict
- **Provider chain**: RealDebrid → AnimeKai (anime) → VidSrc → Flixer → 1movies → Videasy
- **Transcode**: localhost:8787/transcode — FFmpeg copies video, AAC audio, frag MP4
- **Sync**: FLYX-XXXXXX-XXXXXX code + 6-word passphrase, CF D1 storage
- **Build**: `npm run build:mac` → Next.js build → electron-builder → DMG
- **CF Workers**: media-proxy (15+ routes), flyx-sync (D1), flyx-analytics (D1+Durable Objects)
- **Crypto**: AnimeKai (183 substitution tables), Flixer (WASM), MegaUp (XOR 521-byte keystream)
- **Protection modes**: none → basic → fortress → quantum → quantum-v2 → quantum-v3/paranoid
- **Design**: "2125 Futuristic" — neon colors, glassmorphism, 3D cards, View Transitions

## Gotchas
- Electron loads Next.js dev server on port 3006 (not 3000) from Application Support dir
- `preload.js` must be in `webPreferences` or it's never loaded
- Nested `<button>` elements are invalid HTML — use `<span role="button">`
- Torrentio titles contain audio codec info (DTS, AAC, AC3) — useful for filtering
- DTS/TrueHD/Atmos audio is browser-incompatible — need transcode for RD torrents
- RD `/streaming/transcode` often fails — can't rely on it alone
- Must kill old FoxStream process before launching new version (port conflicts)
- Version bump in BOTH `package.json` AND `main.js` (`currentVersion`) triggers fresh app copy
- `vlc://` protocol not registered on macOS — use `open -a VLC "url"` instead
- `window.open('vlc://')` doesn't work in Electron — need `shell.openExternal` via IPC
- MegaUp keystream is only 521 bytes — content beyond this won't decrypt
- Two duplicate `useDebounce` hooks exist (app/hooks/ and app/lib/hooks/)
- Two duplicate `AdminUser` types (analytics.ts and auth.ts) — potential conflict
- Episode regex bare number fallback can match wrong files (e.g., "720" in filename)
- Protection mode currently set to `"none"` in production
- CF observability disabled — was costing $400/month at $0.60/million events
- Flixer `bW90aGFmYWth` header (base64 "mothafaka") blocks requests — must NOT send
- MegaUp/hub26link/app28base CDN blocks Referer headers — must NOT send Referer
- CDN-Live honeypot: `flyx.m3u8` URL pattern explicitly blocked
- AnimeKai cipher non-linear for first 7 chars (0→0, 1→7, 2→11, 3→13, 4→15, 5→17, 6→19)
- ARM API uses `source=themoviedb` for movies but `source=tmdb` for TV (different params!)
- JWT_SECRET defaults to `'your-secret-key'` if env var not set — insecure in prod
- TMDB API key uses `NEXT_PUBLIC_` prefix — exposed to client bundle
- D1 `exec()` not available in Workers — use `prepare().run()` for DDL
- WASM must be bundled at build time in CF Workers — runtime fetch causes error
- Console.log stripped in production — only console.error and console.warn survive
- Sync codes are SHA-256 hashed with salt (`_flyx_sync_salt_v1`) before storage

## Provider Quirks
- **RealDebrid**: Torrentio search → RD cache check → instant or poll. Max 8 parallel. Transcode pref: HLS > DASH > liveMP4 > h264WebM > direct. Always delete torrent in finally block.
- **AnimeKai**: 183 substitution tables, position-dependent cipher. Passes malId with dummy TMDB ID '0'. Uses MegaUp CDN via residential proxy.
- **VidSrc**: Cloudflare Turnstile protection. Primary free provider.
- **Flixer**: WASM encryption in CF Worker. bW90aGFmYWth header BLOCKS requests. Origin/sec-fetch-* must NOT be sent. Server names: NATO → mythology.
- **1movies**: p.XXXXX.workers.dev CDN, requires residential proxy.
- **Videasy**: Multi-language (DE, IT, FR, ES, PT, HI, LA). Rate-limited 800-2000ms.
- **MegaUp**: XOR stream cipher, 521-byte keystream (fixed UA-based). Blocks Referer headers.
- **DLHD**: 850+ live channels, numeric IDs. PoW auth via WASM.
- **CDN-Live**: Channel IDs can include country codes with colon (e.g., "espn:us"). flyx.m3u8 = honeypot.
- **VIPRow**: Event-based (not channel-based). Skipped by channel router.

## CF Worker Routes (media-proxy)
- /stream/* — Anti-leech stream proxy (protection-mode dependent)
- /tv/* — DLHD live TV
- /dlhd/* — DLHD via Oxylabs residential
- /animekai/* — MegaUp CDN via RPI
- /flixer/* — WASM Flixer extraction
- /analytics/* — Presence/events/pageviews
- /tmdb/* — TMDB API proxy
- /cdn-live/* — CDN-Live.tv
- /ppv/* — PPV.to
- /viprow/* — VIPRow/Casthill
- /iptv/* — IPTV Stalker
- /v3/*, /v2/*, /quantum/* — Shield versions
- /init, /challenge — Session init, PoW
- /decode — Isolated decoder sandbox
- /health — Health + metrics

## Environment Secrets (wrangler secret put)
- RPI_PROXY_URL, RPI_PROXY_KEY — Residential proxy
- HETZNER_PROXY_URL, HETZNER_PROXY_KEY — Hetzner VPS (PPV.to)
- SIGNING_SECRET — Anti-leech token signing
- WATERMARK_SECRET — Video watermarking
- DATABASE_URL — Neon PostgreSQL
- TMDB_API_KEY — TMDB v3
- OXYLABS_USERNAME, OXYLABS_PASSWORD — Residential proxy alt
- KV namespaces: SESSION_KV, BLACKLIST_KV, STREAM_TOKENS

## localStorage Keys
flyx_user_id, flyx_watch_progress, flyx_watchlist, flyx_provider_settings,
flyx_player_preferences, flyx_viewing_history, flyx_last_sync, flyx_realdebrid_key,
flyx_recent_searches, flyx_sync_code, flyx_sync_passphrase, flyx-region,
vynx_subtitle_preferences, mobile-rotate-hint-seen, adminSettings, admin_preferences

## Key Files
- Electron main: electron-app/main.js
- Video player: app/components/player/VideoPlayer.tsx (~2000 lines)
- Mobile player: app/components/player/MobileVideoPlayer.tsx
- Stream extraction: app/api/stream/extract/route.ts
- RD extractor: app/lib/services/realdebrid-extractor.ts
- AnimeKai crypto: app/lib/animekai-crypto.ts
- MegaUp crypto: app/lib/megaup-crypto.ts
- Flixer proxy: cloudflare-proxy/src/flixer-proxy.ts
- CF Worker main: cloudflare-proxy/src/index.ts
- Error system: app/utils/errorHandling/
- Sync worker: cf-sync-worker/src/index.ts
- Analytics worker: cf-analytics-worker/src/index.ts
- TMDB service: app/lib/services/tmdb.ts
- MAL service: app/lib/services/mal.ts
- Gestures: app/hooks/useMobileGestures.ts, usePinchZoom.ts
- TV nav: app/hooks/useTVNavigation.ts
- Bot detection: app/lib/utils/phantom-shield.ts, bot-detection.ts
- Rate limiting: app/lib/utils/api-rate-limiter.ts

## Architecture Notes
- No external state libs (no zustand/Redux despite zustand in node_modules)
- ZERO React.memo — optimization opportunity for ContentCard, CategoryRow
- Cross-provider communication via SYNC_DATA_CHANGED_EVENT custom DOM events
- Root providers: Region → Analytics → Presence → Sync → Watchlist → TVNavigation
- Client caching: MemoryCache (100-entry LRU) → LocalStorageCache → CacheManager
- Server caching: Extract route LRU (500 entries, 15min TTL)
- 159 files with 'use client' directives
- Server/client boundary: page.tsx fetches → *PageClient.tsx handles interactivity
