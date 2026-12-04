import * as http from 'http';
import { URL } from 'url';
import { ProxyConfig } from './config';
import { fetchUpstream, UpstreamResponse } from './upstream';

export interface ProbeMetadata {
  originalUrl: string;
  finalUrl: string;
  resolvedRequestHeaders: Record<string, string>;
  totalSize: number;         // -1 if unknown
  acceptsRanges: boolean;
  contentType: string;
  etag?: string;
  lastModified?: string;
  isHls: boolean;
  isDash: boolean;
  probedAt: number;
}

export interface ActiveStreamMetrics {
  id: string;
  host: string;
  filename: string;
  mode: 'multi-range' | 'small-range' | 'direct-passthrough';
  totalSize: number;
  bytesSent: number;
  startedAt: number;
  lastActivityAt: number;
  speedBytesPerSec: number;
  concurrency: number;
  cacheHits: number;
  chunksFetched: number;
}

export interface ByteRangeMetrics {
  activeStreams: ActiveStreamMetrics[];
  totalStreamsServed: number;
  totalBytesServed: number;
  cacheUsedBytes: number;
  cacheMaxBytes: number;
  cacheEntries: number;
  cacheHits: number;
  cacheMisses: number;
  cacheEvictions: number;
  probeCacheEntries: number;
  hostConcurrency: Record<string, { target: number; inFlight: number; backoffs: number }>;
}

interface CachedChunk {
  data: Buffer;
  fetchedAt: number;
}

interface HostState {
  targetConcurrency: number;
  inFlight: number;
  backoffs: number;
  lastBackoffAt: number;
  cleanStreak: number;
  waiters: Array<() => void>;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, ETag',
  'Access-Control-Allow-Private-Network': 'true',
};

function guessMimeType(urlStr: string, filenameHint?: string): string {
  const probe = (filenameHint || urlStr).toLowerCase().split('?')[0];
  if (probe.endsWith('.mkv')) return 'video/x-matroska';
  if (probe.endsWith('.mp4') || probe.endsWith('.m4v')) return 'video/mp4';
  if (probe.endsWith('.webm')) return 'video/webm';
  if (probe.endsWith('.avi')) return 'video/x-msvideo';
  if (probe.endsWith('.mov')) return 'video/quicktime';
  if (probe.endsWith('.ts') || probe.endsWith('.m2ts')) return 'video/mp2t';
  if (probe.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (probe.endsWith('.mpd')) return 'application/dash+xml';
  return 'video/mp4';
}

function parseContentRangeTotal(header?: string): number {
  if (!header) return -1;
  // Format: "bytes 0-0/123456789" or "bytes 0-99/*"
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(header);
  if (!m) return -1;
  const total = parseInt(m[1], 10);
  return Number.isFinite(total) && total >= 0 ? total : -1;
}

export interface ParsedByteRange {
  start: number;
  end: number;
  isOpenEnded: boolean;
  isPartialRequest: boolean;
  invalid?: boolean;
}

export function parseRangeHeader(
  rangeHeader: string | undefined,
  totalSize: number
): ParsedByteRange {
  if (!rangeHeader) {
    return {
      start: 0,
      end: Math.max(0, totalSize - 1),
      isOpenEnded: true,
      isPartialRequest: false,
    };
  }

  // Only handle single-range bytes requests; take first range if comma-separated
  const match = /^bytes=(\d*)-(\d*)/i.exec(rangeHeader.trim());
  if (!match) {
    return {
      start: 0,
      end: Math.max(0, totalSize - 1),
      isOpenEnded: true,
      isPartialRequest: false,
    };
  }

  const startStr = match[1];
  const endStr = match[2];

  if (!startStr && !endStr) {
    return { start: 0, end: 0, isOpenEnded: false, isPartialRequest: true, invalid: true };
  }

  let start: number;
  let end: number;
  let isOpenEnded = false;

  if (!startStr && endStr) {
    // Suffix byte range: bytes=-65536 (last N bytes, e.g. MKV Cues / MP4 moov atom)
    const suffixLen = parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { start: 0, end: 0, isOpenEnded: false, isPartialRequest: true, invalid: true };
    }
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = parseInt(startStr, 10);
    if (endStr) {
      end = Math.min(parseInt(endStr, 10), totalSize - 1);
    } else {
      end = totalSize - 1;
      isOpenEnded = true;
    }
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    start > end
  ) {
    return { start: 0, end: 0, isOpenEnded: false, isPartialRequest: true, invalid: true };
  }

  return { start, end, isOpenEnded, isPartialRequest: true };
}

function writeWithBackpressure(
  res: http.ServerResponse,
  data: Buffer,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return Promise.resolve(false);
  }
  const ok = res.write(data);
  if (ok) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (val: boolean) => {
      if (settled) return;
      settled = true;
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      signal.removeEventListener('abort', onClose);
      resolve(val);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);

    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
    signal.addEventListener('abort', onClose, { once: true });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Request aborted'));
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Request aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Bounded LRU RAM Cache shared across all active streams.
 * Prevents OOM on Raspberry Pi / NAS / low-RAM Docker hosts.
 */
class BoundedChunkCache {
  private map = new Map<string, CachedChunk>();
  private currentBytes = 0;
  public hits = 0;
  public misses = 0;
  public evictions = 0;

  constructor(private readonly maxBytes: number, private readonly ttlMs: number) {}

  public get(key: string): Buffer | null {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }
    if (Date.now() - entry.fetchedAt > this.ttlMs) {
      this.delete(key);
      this.misses++;
      return null;
    }
    // Refresh LRU recency
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry.data;
  }

  public has(key: string): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (Date.now() - entry.fetchedAt > this.ttlMs) {
      this.delete(key);
      return false;
    }
    return true;
  }

  public set(key: string, data: Buffer): void {
    if (data.byteLength > this.maxBytes) return;

    if (this.map.has(key)) {
      this.delete(key);
    }

    // Evict oldest entries until we fit inside maxBytes
    while (this.currentBytes + data.byteLength > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (!oldestKey) break;
      this.delete(oldestKey);
      this.evictions++;
    }

    this.map.set(key, { data, fetchedAt: Date.now() });
    this.currentBytes += data.byteLength;
  }

  public delete(key: string): void {
    const existing = this.map.get(key);
    if (existing) {
      this.currentBytes -= existing.data.byteLength;
      this.map.delete(key);
    }
  }

  public getStats() {
    return {
      usedBytes: this.currentBytes,
      maxBytes: this.maxBytes,
      entries: this.map.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

/**
 * Per-host adaptive concurrency semaphore.
 * Automatically steps down parallel connections on HTTP 429/503/connection resets
 * (protecting Easynews and rate-limited CDNs) and gently recovers after clean chunks.
 */
class HostConcurrencyController {
  private hosts = new Map<string, HostState>();

  constructor(
    private readonly defaultConcurrency: number,
    private readonly maxHostConcurrency: number
  ) {}

  private getState(host: string): HostState {
    const key = host.toLowerCase();
    let state = this.hosts.get(key);
    if (!state) {
      state = {
        targetConcurrency: Math.min(this.defaultConcurrency, this.maxHostConcurrency),
        inFlight: 0,
        backoffs: 0,
        lastBackoffAt: 0,
        cleanStreak: 0,
        waiters: [],
      };
      this.hosts.set(key, state);
    }
    return state;
  }

  public getTargetConcurrency(host: string): number {
    return this.getState(host).targetConcurrency;
  }

  public async acquire(host: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('Request aborted');
    const state = this.getState(host);

    if (state.inFlight < state.targetConcurrency) {
      state.inFlight++;
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let done = false;
      const wake = () => {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        state.inFlight++;
        resolve();
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        const idx = state.waiters.indexOf(wake);
        if (idx >= 0) state.waiters.splice(idx, 1);
        reject(new Error('Request aborted'));
      };
      state.waiters.push(wake);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  public release(host: string): void {
    const state = this.getState(host);
    state.inFlight = Math.max(0, state.inFlight - 1);
    while (state.inFlight < state.targetConcurrency && state.waiters.length > 0) {
      const next = state.waiters.shift();
      if (next) next();
    }
  }

  public reportRateLimit(host: string): void {
    const state = this.getState(host);
    state.backoffs++;
    state.lastBackoffAt = Date.now();
    state.cleanStreak = 0;
    const prev = state.targetConcurrency;
    state.targetConcurrency = Math.max(1, Math.floor(state.targetConcurrency / 2));
    if (state.targetConcurrency !== prev) {
      console.warn(
        `[Adaptive Backoff] ${host} rate-limited/throttled; stepping concurrency ${prev} -> ${state.targetConcurrency}`
      );
    }
  }

  public reportSuccess(host: string): void {
    const state = this.getState(host);
    if (state.targetConcurrency < this.defaultConcurrency) {
      state.cleanStreak++;
      if (state.cleanStreak >= 12 && Date.now() - state.lastBackoffAt > 30000) {
        state.targetConcurrency = Math.min(this.defaultConcurrency, state.targetConcurrency + 1);
        state.cleanStreak = 0;
        console.log(
          `[Adaptive Recovery] ${host} healthy; restoring concurrency -> ${state.targetConcurrency}`
        );
      }
    }
  }

  public getSnapshot(): Record<string, { target: number; inFlight: number; backoffs: number }> {
    const out: Record<string, { target: number; inFlight: number; backoffs: number }> = {};
    for (const [host, st] of this.hosts.entries()) {
      out[host] = {
        target: st.targetConcurrency,
        inFlight: st.inFlight,
        backoffs: st.backoffs,
      };
    }
    return out;
  }
}

export class ByteRangeAccelerator {
  private readonly chunkCache: BoundedChunkCache;
  private readonly probeCache = new Map<string, ProbeMetadata>();
  private readonly hostController: HostConcurrencyController;
  private readonly activeStreams = new Map<string, ActiveStreamMetrics>();
  private streamSeq = 0;
  private totalStreamsServed = 0;
  private totalBytesServed = 0;

  constructor(private readonly config: ProxyConfig) {
    this.chunkCache = new BoundedChunkCache(config.maxRamBytes, config.chunkTtlMs);
    this.hostController = new HostConcurrencyController(
      config.concurrency,
      config.maxHostConcurrency
    );
  }

  /**
   * Probe an upstream URL to resolve redirects, check byte-range support,
   * detect HLS manifests, and determine exact file size.
   */
  public async probe(
    originalUrl: string,
    requestHeaders: Record<string, string> = {},
    filenameHint?: string,
    forceRefresh = false,
    signal?: AbortSignal
  ): Promise<ProbeMetadata> {
    const now = Date.now();
    if (!forceRefresh) {
      const cached = this.probeCache.get(originalUrl);
      if (cached && now - cached.probedAt < this.config.probeCacheTtlMs) {
        return cached;
      }
    }

    // Fast static check for obvious HLS / DASH manifests
    const cleanPath = originalUrl.split('?')[0].toLowerCase();
    if (cleanPath.endsWith('.m3u8') || cleanPath.endsWith('.mpd')) {
      const isDash = cleanPath.endsWith('.mpd');
      const meta: ProbeMetadata = {
        originalUrl,
        finalUrl: originalUrl,
        resolvedRequestHeaders: requestHeaders,
        totalSize: -1,
        acceptsRanges: false,
        contentType: isDash ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
        isHls: !isDash,
        isDash,
        probedAt: now,
      };
      this.probeCache.set(originalUrl, meta);
      return meta;
    }

    // Primary probe: GET Range: bytes=0-0 (1-byte ranged GET proves 206 support + total size + redirect chain)
    const probeHeaders: Record<string, string> = {
      ...requestHeaders,
      Range: 'bytes=0-0',
    };

    let res: UpstreamResponse;
    try {
      res = await fetchUpstream(originalUrl, {
        method: 'GET',
        headers: probeHeaders,
        timeoutMs: this.config.upstreamTimeoutMs,
        socksProxy: this.config.socksProxy || undefined,
        signal,
      });
    } catch (err) {
      // Fallback to HEAD if ranged GET failed
      res = await fetchUpstream(originalUrl, {
        method: 'HEAD',
        headers: requestHeaders,
        timeoutMs: this.config.upstreamTimeoutMs,
        socksProxy: this.config.socksProxy || undefined,
        signal,
      });
    }

    // If upstream rejected Range: bytes=0-0 with 416/400/405, fallback to HEAD
    if (res.status === 416 || res.status === 400 || res.status === 405) {
      res.destroy();
      res = await fetchUpstream(originalUrl, {
        method: 'HEAD',
        headers: requestHeaders,
        timeoutMs: this.config.upstreamTimeoutMs,
        socksProxy: this.config.socksProxy || undefined,
        signal,
      });
    }

    if (!res.ok && res.status !== 206) {
      const status = res.status;
      res.destroy();
      const err: any = new Error(`Upstream returned HTTP ${status}`);
      err.upstreamStatus = status;
      throw err;
    }

    const rawCt = ((res.headers['content-type'] as string) || '').toLowerCase();
    const finalUrl = res.url || originalUrl;
    const isHls =
      rawCt.includes('mpegurl') ||
      finalUrl.split('?')[0].toLowerCase().endsWith('.m3u8');
    const isDash =
      !isHls &&
      (rawCt.includes('dash+xml') || finalUrl.split('?')[0].toLowerCase().endsWith('.mpd'));

    let totalSize = -1;
    let acceptsRanges = false;

    if (res.status === 206) {
      acceptsRanges = true;
      totalSize = parseContentRangeTotal(res.headers['content-range'] as string | undefined);
    } else if (res.status === 200) {
      const cl = res.headers['content-length'];
      if (cl) {
        const parsedCl = parseInt(String(cl), 10);
        if (Number.isFinite(parsedCl) && parsedCl >= 0) totalSize = parsedCl;
      }
      const ar = String(res.headers['accept-ranges'] || '').toLowerCase();
      acceptsRanges = ar === 'bytes';
    }

    // Drain or destroy probe body immediately without downloading the whole file
    res.destroy();

    let contentType = (res.headers['content-type'] as string) || '';
    if (!contentType || contentType.includes('octet-stream') || contentType.includes('binary')) {
      contentType = guessMimeType(finalUrl, filenameHint);
    }

    // Strip the temporary Range header from resolvedRequestHeaders
    const cleanResolvedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.resolvedRequestHeaders)) {
      if (k.toLowerCase() !== 'range') {
        cleanResolvedHeaders[k] = v;
      }
    }

    const meta: ProbeMetadata = {
      originalUrl,
      finalUrl,
      resolvedRequestHeaders: cleanResolvedHeaders,
      totalSize,
      acceptsRanges,
      contentType,
      etag: res.headers['etag'] as string | undefined,
      lastModified: res.headers['last-modified'] as string | undefined,
      isHls,
      isDash,
      probedAt: now,
    };

    // Keep probe cache bounded
    if (this.probeCache.size >= 500) {
      const oldest = this.probeCache.keys().next().value;
      if (oldest) this.probeCache.delete(oldest);
    }
    this.probeCache.set(originalUrl, meta);
    return meta;
  }

  /**
   * Handle an incoming HTTP GET/HEAD proxy request for a progressive media file.
   * Returns 'DELEGATE_HLS' if the target turns out to be an HLS manifest.
   */
  public async handleStreamRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetUrl: string,
    requestHeaders: Record<string, string> = {},
    responseHeaders: Record<string, string> = {},
    filenameHint?: string
  ): Promise<'HANDLED' | 'DELEGATE_HLS' | 'DELEGATE_DASH'> {
    const abortController = new AbortController();
    const onClientClose = () => {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
    };
    req.on('close', onClientClose);
    res.on('close', onClientClose);

    try {
      const meta = await this.probe(
        targetUrl,
        requestHeaders,
        filenameHint,
        false,
        abortController.signal
      );

      if (meta.isHls) {
        req.removeListener('close', onClientClose);
        res.removeListener('close', onClientClose);
        return 'DELEGATE_HLS';
      }
      if (meta.isDash) {
        req.removeListener('close', onClientClose);
        res.removeListener('close', onClientClose);
        return 'DELEGATE_DASH';
      }

      const rangeHeader = req.headers['range'] as string | undefined;

      // HEAD request: respond instantly from probe metadata
      if (req.method === 'HEAD') {
        const headers: Record<string, string | number> = {
          ...CORS_HEADERS,
          ...responseHeaders,
          'Content-Type': meta.contentType,
          'Accept-Ranges': meta.acceptsRanges ? 'bytes' : 'none',
        };
        if (meta.etag) headers['ETag'] = meta.etag;
        if (meta.lastModified) headers['Last-Modified'] = meta.lastModified;

        if (meta.totalSize >= 0) {
          if (rangeHeader && meta.acceptsRanges) {
            const parsed = parseRangeHeader(rangeHeader, meta.totalSize);
            if (parsed.invalid) {
              res.writeHead(416, {
                ...CORS_HEADERS,
                'Content-Range': `bytes */${meta.totalSize}`,
              });
              res.end();
              return 'HANDLED';
            }
            headers['Content-Length'] = parsed.end - parsed.start + 1;
            headers['Content-Range'] = `bytes ${parsed.start}-${parsed.end}/${meta.totalSize}`;
            res.writeHead(206, headers);
          } else {
            headers['Content-Length'] = meta.totalSize;
            res.writeHead(200, headers);
          }
        } else {
          res.writeHead(200, headers);
        }
        res.end();
        return 'HANDLED';
      }

      // Fallback to direct passthrough when upstream does not support byte ranges or size is unknown
      if (!meta.acceptsRanges || meta.totalSize <= 0) {
        await this.streamDirectPassthrough(
          req,
          res,
          meta,
          rangeHeader,
          responseHeaders,
          filenameHint,
          abortController.signal
        );
        return 'HANDLED';
      }

      // Parse requested byte range
      const parsedRange = parseRangeHeader(rangeHeader, meta.totalSize);
      if (parsedRange.invalid) {
        res.writeHead(416, {
          ...CORS_HEADERS,
          'Content-Range': `bytes */${meta.totalSize}`,
        });
        res.end();
        return 'HANDLED';
      }

      const contentLength = parsedRange.end - parsedRange.start + 1;

      // Fast-path: Small bounded probe requests (e.g., 64KB MKV header / Cues / MP4 moov atom)
      if (!parsedRange.isOpenEnded && contentLength <= this.config.smallRangeThresholdBytes) {
        await this.streamSmallRange(
          res,
          meta,
          parsedRange,
          responseHeaders,
          filenameHint,
          abortController.signal
        );
        return 'HANDLED';
      }

      // Full multi-connection parallel byte-range acceleration!
      await this.streamMultiRange(
        res,
        meta,
        parsedRange,
        requestHeaders,
        responseHeaders,
        filenameHint,
        abortController.signal
      );
      return 'HANDLED';
    } catch (err: any) {
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
        return 'HANDLED';
      }
      const status = err?.upstreamStatus || 502;
      console.error(`[ByteRange Proxy Error] ${targetUrl}: ${err?.message || err}`);
      if (!res.headersSent) {
        res.writeHead(status, { ...CORS_HEADERS, 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) {
        res.end(`Proxy Error: ${err?.message || 'Upstream failed'}`);
      }
      return 'HANDLED';
    } finally {
      req.removeListener('close', onClientClose);
      res.removeListener('close', onClientClose);
    }
  }

  /**
   * Serve small bounded ranges (MKV EBML headers, Cues, MP4 moov) from cache or single fast request.
   */
  private async streamSmallRange(
    res: http.ServerResponse,
    meta: ProbeMetadata,
    range: ParsedByteRange,
    responseHeaders: Record<string, string>,
    filenameHint: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const length = range.end - range.start + 1;
    const chunkSize = this.config.chunkSizeBytes;
    const firstChunkIdx = Math.floor(range.start / chunkSize);
    const lastChunkIdx = Math.floor(range.end / chunkSize);

    const outHeaders: Record<string, string | number> = {
      ...CORS_HEADERS,
      ...responseHeaders,
      'Content-Type': meta.contentType,
      'Content-Length': length,
      'Accept-Ranges': 'bytes',
    };
    if (range.isPartialRequest) {
      outHeaders['Content-Range'] = `bytes ${range.start}-${range.end}/${meta.totalSize}`;
    }
    if (meta.etag) outHeaders['ETag'] = meta.etag;

    // Check if the entire small range is already hot in RAM chunk cache
    let allCached = true;
    const pieces: Buffer[] = [];
    for (let idx = firstChunkIdx; idx <= lastChunkIdx; idx++) {
      const cached = this.chunkCache.get(this.chunkKey(meta.originalUrl, idx));
      if (!cached) {
        allCached = false;
        break;
      }
      const chunkStart = idx * chunkSize;
      const sliceStart = Math.max(0, range.start - chunkStart);
      const sliceEnd = Math.min(cached.byteLength, range.end - chunkStart + 1);
      pieces.push(cached.subarray(sliceStart, sliceEnd));
    }

    if (allCached && pieces.length > 0) {
      const combined = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
      if (combined.byteLength === length) {
        res.writeHead(range.isPartialRequest ? 206 : 200, outHeaders);
        res.end(combined);
        this.totalBytesServed += length;
        this.totalStreamsServed++;
        return;
      }
    }

    // Single fast direct range request (no background fan-out)
    const upstreamRes = await fetchUpstream(meta.finalUrl, {
      method: 'GET',
      headers: {
        ...meta.resolvedRequestHeaders,
        Range: `bytes=${range.start}-${range.end}`,
      },
      timeoutMs: this.config.upstreamTimeoutMs,
      socksProxy: this.config.socksProxy || undefined,
      signal,
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      const st = upstreamRes.status;
      upstreamRes.destroy();
      const err: any = new Error(`Upstream returned HTTP ${st} for small range`);
      err.upstreamStatus = st;
      throw err;
    }

    const status = range.isPartialRequest && upstreamRes.status === 206 ? 206 : upstreamRes.status;
    res.writeHead(status, outHeaders);
    await this.pipeWithWatchdog(upstreamRes, res, signal, (n) => {
      this.totalBytesServed += n;
    });
    this.totalStreamsServed++;
  }

  /**
   * Direct single-connection fallback when upstream doesn't support Range requests.
   */
  private async streamDirectPassthrough(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    meta: ProbeMetadata,
    rangeHeader: string | undefined,
    responseHeaders: Record<string, string>,
    filenameHint: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const reqHeaders: Record<string, string> = { ...meta.resolvedRequestHeaders };
    if (rangeHeader) reqHeaders['Range'] = rangeHeader;

    const upstreamRes = await fetchUpstream(meta.finalUrl, {
      method: 'GET',
      headers: reqHeaders,
      timeoutMs: this.config.upstreamTimeoutMs,
      socksProxy: this.config.socksProxy || undefined,
      signal,
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      const st = upstreamRes.status;
      upstreamRes.destroy();
      const err: any = new Error(`Upstream returned HTTP ${st}`);
      err.upstreamStatus = st;
      throw err;
    }

    const outHeaders: Record<string, string | number> = {
      ...CORS_HEADERS,
      ...responseHeaders,
      'Content-Type': meta.contentType,
    };
    if (upstreamRes.headers['content-length']) {
      outHeaders['Content-Length'] = upstreamRes.headers['content-length'] as string;
    }
    if (upstreamRes.headers['content-range']) {
      outHeaders['Content-Range'] = upstreamRes.headers['content-range'] as string;
    }
    if (upstreamRes.headers['accept-ranges']) {
      outHeaders['Accept-Ranges'] = upstreamRes.headers['accept-ranges'] as string;
    }

    const streamId = `s-${++this.streamSeq}`;
    const host = new URL(meta.finalUrl).hostname;
    const metrics: ActiveStreamMetrics = {
      id: streamId,
      host,
      filename: filenameHint || this.extractFilename(meta.finalUrl),
      mode: 'direct-passthrough',
      totalSize: meta.totalSize,
      bytesSent: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      speedBytesPerSec: 0,
      concurrency: 1,
      cacheHits: 0,
      chunksFetched: 0,
    };
    this.activeStreams.set(streamId, metrics);
    this.totalStreamsServed++;

    try {
      res.writeHead(upstreamRes.status, outHeaders);
      await this.pipeWithWatchdog(upstreamRes, res, signal, (n) => {
        metrics.bytesSent += n;
        metrics.lastActivityAt = Date.now();
        const elapsedSec = Math.max(0.05, (metrics.lastActivityAt - metrics.startedAt) / 1000);
        metrics.speedBytesPerSec = Math.round(metrics.bytesSent / elapsedSec);
        this.totalBytesServed += n;
      });
    } finally {
      this.activeStreams.delete(streamId);
    }
  }

  /**
   * Core Multi-Connection Byte-Range Streaming Engine:
   *  - Immediate zero-wait streaming on the first chunk (1 RTT TTFB)
   *  - Concurrent parallel prefetching of upcoming aligned chunks across N TCP connections
   *  - Bounded shared LRU RAM cache & backpressure pause support
   *  - Automatic adaptive backoff on 429/503 and automatic redirect re-probe on 401/403/410
   */
  private async streamMultiRange(
    res: http.ServerResponse,
    initialMeta: ProbeMetadata,
    range: ParsedByteRange,
    originalRequestHeaders: Record<string, string>,
    responseHeaders: Record<string, string>,
    filenameHint: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    let meta = initialMeta;
    const chunkSize = this.config.chunkSizeBytes;
    const contentLength = range.end - range.start + 1;
    const firstChunkIdx = Math.floor(range.start / chunkSize);
    const lastChunkIdx = Math.floor(range.end / chunkSize);

    const outHeaders: Record<string, string | number> = {
      ...CORS_HEADERS,
      ...responseHeaders,
      'Content-Type': meta.contentType,
      'Content-Length': contentLength,
      'Accept-Ranges': 'bytes',
    };
    if (range.isPartialRequest) {
      outHeaders['Content-Range'] = `bytes ${range.start}-${range.end}/${meta.totalSize}`;
    }
    if (meta.etag) outHeaders['ETag'] = meta.etag;
    if (meta.lastModified) outHeaders['Last-Modified'] = meta.lastModified;

    const streamId = `s-${++this.streamSeq}`;
    let host = new URL(meta.finalUrl).hostname;
    const metrics: ActiveStreamMetrics = {
      id: streamId,
      host,
      filename: filenameHint || this.extractFilename(meta.finalUrl),
      mode: 'multi-range',
      totalSize: meta.totalSize,
      bytesSent: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      speedBytesPerSec: 0,
      concurrency: this.hostController.getTargetConcurrency(host),
      cacheHits: 0,
      chunksFetched: 0,
    };
    this.activeStreams.set(streamId, metrics);
    this.totalStreamsServed++;

    const inFlightChunks = new Map<number, Promise<Buffer>>();
    let reProbePromise: Promise<ProbeMetadata> | null = null;

    const refreshMetaOnce = async (): Promise<ProbeMetadata> => {
      if (!reProbePromise) {
        reProbePromise = this.probe(
          meta.originalUrl,
          originalRequestHeaders,
          filenameHint,
          true,
          signal
        )
          .then((fresh) => {
            meta = fresh;
            host = new URL(fresh.finalUrl).hostname;
            metrics.host = host;
            return fresh;
          })
          .finally(() => {
            reProbePromise = null;
          });
      }
      return reProbePromise;
    };

    const fetchChunkWithRetry = async (chunkIdx: number): Promise<Buffer> => {
      const cStart = chunkIdx * chunkSize;
      const cEnd = Math.min(meta.totalSize - 1, cStart + chunkSize - 1);
      const expectedLen = cEnd - cStart + 1;
      let refreshedToken = false;

      for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
        if (signal.aborted) throw new Error('Request aborted');
        const currentHost = new URL(meta.finalUrl).hostname;

        await this.hostController.acquire(currentHost, signal);
        try {
          const upstreamRes = await fetchUpstream(meta.finalUrl, {
            method: 'GET',
            headers: {
              ...meta.resolvedRequestHeaders,
              Range: `bytes=${cStart}-${cEnd}`,
            },
            timeoutMs: this.config.upstreamTimeoutMs,
            socksProxy: this.config.socksProxy || undefined,
            signal,
          });

          // Handle expired signed CDN URL / redirect token mid-stream
          if (
            (upstreamRes.status === 401 || upstreamRes.status === 403 || upstreamRes.status === 410) &&
            !refreshedToken
          ) {
            upstreamRes.destroy();
            refreshedToken = true;
            await refreshMetaOnce();
            continue;
          }

          // Handle rate-limiting or temporary overload (e.g., Easynews connection cap)
          if (upstreamRes.status === 429 || upstreamRes.status === 503 || upstreamRes.status === 502) {
            upstreamRes.destroy();
            this.hostController.reportRateLimit(currentHost);
            metrics.concurrency = this.hostController.getTargetConcurrency(currentHost);
            if (attempt < this.config.maxRetries) {
              await sleep(300 * Math.pow(2, attempt), signal);
              continue;
            }
            throw new Error(`Upstream HTTP ${upstreamRes.status} on chunk ${chunkIdx}`);
          }

          if (!upstreamRes.ok && upstreamRes.status !== 206) {
            const st = upstreamRes.status;
            upstreamRes.destroy();
            throw new Error(`Upstream HTTP ${st} on chunk ${chunkIdx}`);
          }

          const buf = await this.readStreamWithStallWatchdog(upstreamRes, signal);
          if (buf.byteLength < expectedLen && upstreamRes.status === 206) {
            throw new Error(
              `Truncated chunk ${chunkIdx}: got ${buf.byteLength} of ${expectedLen} bytes`
            );
          }

          // If upstream unexpectedly sent 200 instead of 206, slice the requested chunk safely
          const finalBuf =
            upstreamRes.status === 200 && buf.byteLength > expectedLen
              ? buf.subarray(cStart, cEnd + 1)
              : buf.subarray(0, expectedLen);

          this.hostController.reportSuccess(currentHost);
          metrics.concurrency = this.hostController.getTargetConcurrency(currentHost);
          metrics.chunksFetched++;
          this.chunkCache.set(this.chunkKey(meta.originalUrl, chunkIdx), finalBuf);
          return finalBuf;
        } catch (err: any) {
          if (signal.aborted) throw err;
          if (err?.code === 'ECONNRESET' || String(err?.message || '').includes('socket hang up')) {
            this.hostController.reportRateLimit(currentHost);
            metrics.concurrency = this.hostController.getTargetConcurrency(currentHost);
          }
          if (attempt >= this.config.maxRetries) {
            throw err;
          }
          await sleep(350 * Math.pow(2, attempt), signal);
        } finally {
          this.hostController.release(currentHost);
        }
      }

      throw new Error(`Exhausted retries for chunk ${chunkIdx}`);
    };

    const schedulePrefetch = (fromIdx: number) => {
      if (signal.aborted) return;
      const targetConc = this.hostController.getTargetConcurrency(host);
      const windowEnd = Math.min(
        lastChunkIdx,
        fromIdx + Math.max(this.config.prefetchAheadChunks, targetConc) - 1
      );

      for (let idx = fromIdx; idx <= windowEnd; idx++) {
        const key = this.chunkKey(meta.originalUrl, idx);
        if (this.chunkCache.has(key) || inFlightChunks.has(idx)) {
          continue;
        }
        const p = fetchChunkWithRetry(idx).finally(() => {
          inFlightChunks.delete(idx);
        });
        // Prevent unhandled rejection if client aborts before awaiting this prefetched chunk
        p.catch(() => {});
        inFlightChunks.set(idx, p);
      }
    };

    const recordSent = (n: number) => {
      metrics.bytesSent += n;
      metrics.lastActivityAt = Date.now();
      const elapsedSec = Math.max(0.05, (metrics.lastActivityAt - metrics.startedAt) / 1000);
      metrics.speedBytesPerSec = Math.round(metrics.bytesSent / elapsedSec);
      this.totalBytesServed += n;
    };

    try {
      res.writeHead(range.isPartialRequest ? 206 : 200, outHeaders);

      // Step 1: Handle the VERY FIRST chunk with zero-wait progressive streaming!
      const firstKey = this.chunkKey(meta.originalUrl, firstChunkIdx);
      const firstCached = this.chunkCache.get(firstKey);
      const firstChunkBoundaryStart = firstChunkIdx * chunkSize;
      const firstChunkBoundaryEnd = Math.min(
        meta.totalSize - 1,
        firstChunkBoundaryStart + chunkSize - 1
      );
      const firstSliceStart = range.start;
      const firstSliceEnd = Math.min(range.end, firstChunkBoundaryEnd);

      // Immediately start parallel background prefetching of chunks [firstChunkIdx + 1 ...]
      if (firstChunkIdx < lastChunkIdx) {
        schedulePrefetch(firstChunkIdx + 1);
      }

      if (firstCached) {
        metrics.cacheHits++;
        const relStart = firstSliceStart - firstChunkBoundaryStart;
        const relEnd = firstSliceEnd - firstChunkBoundaryStart + 1;
        const slice = firstCached.subarray(relStart, relEnd);
        const ok = await writeWithBackpressure(res, slice, signal);
        if (!ok) return;
        recordSent(slice.byteLength);
      } else {
        // Stream exact first slice progressively as TCP packets arrive (instant TTFB!)
        const streamedFullAlignedChunk =
          firstSliceStart === firstChunkBoundaryStart && firstSliceEnd === firstChunkBoundaryEnd;
        const collected: Buffer[] = [];
        const expectedFirstLen = firstSliceEnd - firstSliceStart + 1;

        await this.hostController.acquire(host, signal);
        try {
          const leadRes = await fetchUpstream(meta.finalUrl, {
            method: 'GET',
            headers: {
              ...meta.resolvedRequestHeaders,
              Range: `bytes=${firstSliceStart}-${firstSliceEnd}`,
            },
            timeoutMs: this.config.upstreamTimeoutMs,
            socksProxy: this.config.socksProxy || undefined,
            signal,
          });

          if (!leadRes.ok && leadRes.status !== 206) {
            const st = leadRes.status;
            leadRes.destroy();
            throw new Error(`Upstream HTTP ${st} on lead chunk`);
          }

          let written = 0;
          await new Promise<void>((resolve, reject) => {
            let done = false;
            const finish = (err?: Error) => {
              if (done) return;
              done = true;
              clearTimeout(stallTimer);
              signal.removeEventListener('abort', onAbort);
              if (err) {
                leadRes.destroy();
                reject(err);
              } else {
                resolve();
              }
            };

            let stallTimer = setTimeout(
              () => finish(new Error('Lead chunk stalled')),
              this.config.stallTimeoutMs
            );

            const onAbort = () => finish(new Error('Request aborted'));
            signal.addEventListener('abort', onAbort, { once: true });

            leadRes.stream.on('data', async (raw: Buffer) => {
              clearTimeout(stallTimer);
              stallTimer = setTimeout(
                () => finish(new Error('Lead chunk stalled')),
                this.config.stallTimeoutMs
              );

              const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
              const remaining = expectedFirstLen - written;
              if (remaining <= 0) return;
              const toWrite = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;

              if (streamedFullAlignedChunk) {
                collected.push(toWrite);
              }

              written += toWrite.byteLength;
              recordSent(toWrite.byteLength);

              if (!res.write(toWrite)) {
                leadRes.stream.pause();
                res.once('drain', () => {
                  if (!done) leadRes.stream.resume();
                });
              }
            });

            leadRes.stream.on('end', () => finish());
            leadRes.stream.on('error', (err) => finish(err));
          });

          metrics.chunksFetched++;
          if (streamedFullAlignedChunk && written === expectedFirstLen) {
            this.chunkCache.set(firstKey, Buffer.concat(collected));
          }
        } finally {
          this.hostController.release(host);
        }
      }

      // Step 2: Stream remaining chunks sequentially from the parallel prefetch pipeline
      for (let chunkIdx = firstChunkIdx + 1; chunkIdx <= lastChunkIdx; chunkIdx++) {
        if (signal.aborted || res.destroyed || res.writableEnded) {
          return;
        }

        // Keep prefetch sliding window topped up ahead of current playback cursor
        schedulePrefetch(chunkIdx);

        const key = this.chunkKey(meta.originalUrl, chunkIdx);
        let chunkBuf = this.chunkCache.get(key);
        if (chunkBuf) {
          metrics.cacheHits++;
        } else {
          let pending = inFlightChunks.get(chunkIdx);
          if (!pending) {
            pending = fetchChunkWithRetry(chunkIdx).finally(() => {
              inFlightChunks.delete(chunkIdx);
            });
            inFlightChunks.set(chunkIdx, pending);
          }
          chunkBuf = await pending;
        }

        if (signal.aborted || res.destroyed || res.writableEnded) {
          return;
        }

        // Slice final chunk accurately if range.end lands mid-chunk
        const chunkStart = chunkIdx * chunkSize;
        const sliceEnd = Math.min(chunkBuf.byteLength, range.end - chunkStart + 1);
        const outBuf = sliceEnd < chunkBuf.byteLength ? chunkBuf.subarray(0, sliceEnd) : chunkBuf;

        const ok = await writeWithBackpressure(res, outBuf, signal);
        if (!ok) return;
        recordSent(outBuf.byteLength);
      }

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } finally {
      this.activeStreams.delete(streamId);
    }
  }

  private readStreamWithStallWatchdog(
    upstreamRes: UpstreamResponse,
    signal: AbortSignal
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    return new Promise<Buffer>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error, result?: Buffer) => {
        if (done) return;
        done = true;
        clearTimeout(stallTimer);
        signal.removeEventListener('abort', onAbort);
        if (err) {
          upstreamRes.destroy();
          reject(err);
        } else {
          resolve(result!);
        }
      };

      let stallTimer = setTimeout(
        () => finish(new Error(`Chunk read stalled for >${this.config.stallTimeoutMs}ms`)),
        this.config.stallTimeoutMs
      );
      const onAbort = () => finish(new Error('Request aborted'));
      signal.addEventListener('abort', onAbort, { once: true });

      upstreamRes.stream.on('data', (chunk) => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(
          () => finish(new Error(`Chunk read stalled for >${this.config.stallTimeoutMs}ms`)),
          this.config.stallTimeoutMs
        );
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      upstreamRes.stream.on('end', () => finish(undefined, Buffer.concat(chunks)));
      upstreamRes.stream.on('error', (err) => finish(err));
    });
  }

  private pipeWithWatchdog(
    upstreamRes: UpstreamResponse,
    res: http.ServerResponse,
    signal: AbortSignal,
    onBytes?: (n: number) => void
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(stallTimer);
        signal.removeEventListener('abort', onAbort);
        if (err) {
          upstreamRes.destroy();
          if (!res.destroyed && !res.writableEnded) res.destroy();
          reject(err);
        } else {
          resolve();
        }
      };

      let stallTimer = setTimeout(
        () => finish(new Error(`Stream stalled for >${this.config.stallTimeoutMs}ms`)),
        this.config.stallTimeoutMs
      );
      const onAbort = () => {
        upstreamRes.destroy();
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      upstreamRes.stream.on('data', (chunk: Buffer) => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(
          () => finish(new Error(`Stream stalled for >${this.config.stallTimeoutMs}ms`)),
          this.config.stallTimeoutMs
        );
        if (onBytes) onBytes(chunk.byteLength);
      });

      upstreamRes.stream.on('error', (err) => finish(err));
      res.on('finish', () => finish());
      res.on('close', () => {
        upstreamRes.destroy();
        finish();
      });

      upstreamRes.stream.pipe(res);
    });
  }

  private chunkKey(originalUrl: string, chunkIdx: number): string {
    return `${originalUrl}#${chunkIdx}`;
  }

  private extractFilename(urlStr: string): string {
    try {
      const p = new URL(urlStr).pathname;
      const seg = p.split('/').filter(Boolean).pop();
      return seg ? decodeURIComponent(seg) : 'stream';
    } catch {
      return 'stream';
    }
  }

  public getMetrics(): ByteRangeMetrics {
    const cacheStats = this.chunkCache.getStats();
    return {
      activeStreams: Array.from(this.activeStreams.values()),
      totalStreamsServed: this.totalStreamsServed,
      totalBytesServed: this.totalBytesServed,
      cacheUsedBytes: cacheStats.usedBytes,
      cacheMaxBytes: cacheStats.maxBytes,
      cacheEntries: cacheStats.entries,
      cacheHits: cacheStats.hits,
      cacheMisses: cacheStats.misses,
      cacheEvictions: cacheStats.evictions,
      probeCacheEntries: this.probeCache.size,
      hostConcurrency: this.hostController.getSnapshot(),
    };
  }
}
