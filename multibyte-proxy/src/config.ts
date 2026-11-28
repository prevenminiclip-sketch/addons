export interface ProxyConfig {
  port: number;
  apiPassword: string;
  publicIp: string;
  publicUrl: string;
  socksProxy: string;

  // Multi-Connection Byte-Range Accelerator settings (Balanced Defaults)
  concurrency: number;          // Parallel TCP range connections per active stream (default 5)
  maxHostConcurrency: number;   // Max concurrent connections to a single upstream host (default 6)
  chunkSizeBytes: number;       // Aligned byte-range chunk size (default 4 MB)
  prefetchAheadChunks: number;  // Number of chunks to prefetch ahead of playback cursor (default 5)
  smallRangeThresholdBytes: number; // Requests <= this size bypass parallel fan-out (default 1 MB)
  maxRamBytes: number;          // Global shared RAM cache cap across all active streams (default 128 MB)
  chunkTtlMs: number;           // Cached chunk expiry (default 3 min)
  probeCacheTtlMs: number;      // Redirect + file size probe cache TTL (default 10 min)
  upstreamTimeoutMs: number;    // Per-chunk connect/header timeout (default 15s)
  stallTimeoutMs: number;       // Socket inactivity stall watchdog (default 15s)
  maxRetries: number;           // Per-chunk retry attempts on transient errors / 429 / 503 (default 3)

  // HLS Accelerator settings
  hlsPrefetchAhead: number;     // Upcoming HLS segments to prefetch in parallel (default 4)
  hlsMaxCacheItems: number;     // Max cached HLS segments in RAM (default 24)
  hlsTtlMs: number;             // HLS segment TTL (default 2 min)
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = parseInt(raw.trim(), 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function loadConfig(): ProxyConfig {
  const chunkSizeMb = envInt('PROXY_CHUNK_SIZE_MB', 4, 1, 16);
  const maxRamMb = envInt('PROXY_MAX_RAM_MB', 128, 32, 2048);
  const smallRangeKb = envInt('PROXY_SMALL_RANGE_KB', 1024, 64, 4096);
  const concurrency = envInt('PROXY_CONCURRENCY', 5, 1, 16);

  return {
    port: envInt('PORT', 8888, 1, 65535),
    apiPassword: (process.env.API_PASSWORD || process.env.PROXY_PASSWORD || '').trim(),
    publicIp: (process.env.PUBLIC_IP || '').trim(),
    publicUrl: (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    socksProxy: (process.env.SOCKS_PROXY || '').trim(),

    concurrency,
    maxHostConcurrency: envInt('PROXY_MAX_HOST_CONCURRENCY', Math.max(concurrency, 6), 1, 24),
    chunkSizeBytes: chunkSizeMb * 1024 * 1024,
    prefetchAheadChunks: envInt('PROXY_PREFETCH_CHUNKS', 5, 1, 16),
    smallRangeThresholdBytes: smallRangeKb * 1024,
    maxRamBytes: maxRamMb * 1024 * 1024,
    chunkTtlMs: envInt('PROXY_CHUNK_TTL_SEC', 180, 30, 1800) * 1000,
    probeCacheTtlMs: envInt('PROXY_PROBE_TTL_SEC', 600, 30, 3600) * 1000,
    upstreamTimeoutMs: envInt('PROXY_UPSTREAM_TIMEOUT_MS', 15000, 3000, 60000),
    stallTimeoutMs: envInt('PROXY_STALL_TIMEOUT_MS', 15000, 5000, 60000),
    maxRetries: envInt('PROXY_MAX_RETRIES', 3, 1, 6),

    hlsPrefetchAhead: envInt('HLS_PREFETCH_AHEAD', 4, 1, 10),
    hlsMaxCacheItems: envInt('HLS_MAX_CACHE_ITEMS', 24, 4, 100),
    hlsTtlMs: envInt('HLS_TTL_SEC', 120, 30, 600) * 1000,
  };
}
