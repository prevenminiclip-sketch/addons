import * as http from 'http';
import { URL } from 'url';
import { ProxyConfig } from './config';
import { encryptToken } from './crypto';
import { fetchUpstream } from './upstream';

interface CachedSegment {
  data: Buffer;
  contentType: string;
  fetchedAt: number;
}

export interface ActiveHlsSession {
  id: string;
  mode: 'hls';
  filename: string;
  host: string;
  bytesSent: number;
  segmentsServed: number;
  cacheHits: number;
  prefetchAhead: number;
  startedAt: number;
  lastActivityAt: number;
  speedBytesPerSec: number;
}

interface InternalHlsSession extends ActiveHlsSession {
  samples: Array<{ ts: number; bytes: number }>;
}

export interface HlsMetrics {
  activeStreams: ActiveHlsSession[];
  totalStreamsServed: number;
  cachedSegments: number;
  cachedBytes: number;
  trackedPlaylists: number;
  hits: number;
  misses: number;
  totalBytesServed: number;
}

const ACTIVE_SESSION_TTL_MS = 30_000;
const MAX_ACTIVE_SESSIONS = 64;

function isFullSegmentRange(rangeHeader?: string): boolean {
  if (!rangeHeader) return true;
  return /^bytes=0-\s*$/i.test(rangeHeader.trim());
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number
): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return null;
  if (!rawStart && rawEnd) {
    const suffix = parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0 || totalSize <= 0) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = parseInt(rawStart, 10);
  const end = rawEnd ? Math.min(parseInt(rawEnd, 10), totalSize - 1) : totalSize - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return null;
  }
  return { start, end };
}

function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

function deriveFallbackLabel(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last.length >= 4 && !/^(seg|chunk|stream|index|master|manifest)/i.test(last)) {
      return `${u.hostname}/${last}`.slice(0, 120);
    }
    return `HLS (${u.hostname})`;
  } catch {
    return 'HLS Stream';
  }
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Access-Control-Allow-Private-Network': 'true',
};

function isPlaylistPayload(contentType: string, data: Buffer): boolean {
  if (contentType.toLowerCase().includes('mpegurl')) return true;
  if (data.byteLength === 0) return false;
  const head = data.subarray(0, Math.min(data.byteLength, 64)).toString('utf8').trimStart();
  return head.startsWith('#EXTM3U');
}

function setHeaderCI(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower) {
      delete headers[existing];
    }
  }
  headers[name] = value;
}

function getHeaderCI(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * HLS Multi-Connection Segment Prefetcher & Playlist Rewriter.
 * Accelerates Movy (and any other HLS .m3u8 source) by opening parallel connections
 * ahead of the playback cursor and serving upcoming .ts / .m4s segments from RAM.
 */
export class HlsAccelerator {
  private segmentIndexMap = new Map<string, { playlistKey: string; index: number }>();
  private playlistSegments = new Map<string, string[]>();
  private playlistFilenames = new Map<string, string>();
  private cache = new Map<string, CachedSegment>();
  private inFlight = new Map<string, Promise<{ data: Buffer; contentType: string } | null>>();
  private activeSessions = new Map<string, InternalHlsSession>();
  private sessionSeq = 0;
  private totalStreamsServed = 0;
  private cachedBytes = 0;
  private hits = 0;
  private misses = 0;
  private totalBytesServed = 0;

  constructor(private readonly config: ProxyConfig) {}

  private pruneExpiredSessions(now: number): void {
    for (const [key, session] of this.activeSessions.entries()) {
      if (now - session.lastActivityAt > ACTIVE_SESSION_TTL_MS) {
        this.activeSessions.delete(key);
      }
    }
  }

  private computeSessionSpeed(session: InternalHlsSession, now: number): number {
    const cutoff = now - ACTIVE_SESSION_TTL_MS;
    while (session.samples.length > 0 && session.samples[0].ts < cutoff) {
      session.samples.shift();
    }
    if (session.samples.length === 0) {
      const elapsedSec = Math.max(0.25, (session.lastActivityAt - session.startedAt) / 1000);
      return Math.round(session.bytesSent / elapsedSec);
    }
    let windowBytes = 0;
    for (const sample of session.samples) {
      windowBytes += sample.bytes;
    }
    const windowSpanSec = Math.max(0.25, (now - session.samples[0].ts) / 1000);
    return Math.round(windowBytes / windowSpanSec);
  }

  private recordSessionActivity(
    targetUrl: string,
    filename: string | undefined,
    bytes: number,
    opts: { isSegment?: boolean; wasCacheHit?: boolean } = {}
  ): void {
    const now = Date.now();
    this.pruneExpiredSessions(now);

    const meta = this.segmentIndexMap.get(targetUrl);
    const resolvedFilename =
      filename || (meta ? this.playlistFilenames.get(meta.playlistKey) : undefined);
    const host = extractHost(targetUrl);

    let key: string;
    let displayName: string;
    if (resolvedFilename) {
      key = `fn:${resolvedFilename}`;
      displayName = resolvedFilename;
    } else if (meta) {
      key = `pl:${meta.playlistKey}`;
      displayName = deriveFallbackLabel(meta.playlistKey);
    } else {
      key = `host:${host}`;
      displayName = deriveFallbackLabel(targetUrl);
    }

    let session = this.activeSessions.get(key);
    if (!session) {
      while (this.activeSessions.size >= MAX_ACTIVE_SESSIONS) {
        const oldestKey = this.activeSessions.keys().next().value;
        if (!oldestKey) break;
        this.activeSessions.delete(oldestKey);
      }
      session = {
        id: `hls-${++this.sessionSeq}`,
        mode: 'hls',
        filename: displayName,
        host,
        bytesSent: 0,
        segmentsServed: 0,
        cacheHits: 0,
        prefetchAhead: this.config.hlsPrefetchAhead,
        startedAt: now,
        lastActivityAt: now,
        speedBytesPerSec: 0,
        samples: [],
      };
      this.activeSessions.set(key, session);
      this.totalStreamsServed++;
    } else {
      // Refresh LRU insertion order
      this.activeSessions.delete(key);
      this.activeSessions.set(key, session);
    }

    session.lastActivityAt = now;
    if (opts.isSegment || session.host === 'unknown') {
      session.host = host;
    }
    if (resolvedFilename) {
      session.filename = resolvedFilename;
    }
    if (bytes > 0) {
      session.bytesSent += bytes;
      session.samples.push({ ts: now, bytes });
    }
    if (opts.isSegment) {
      session.segmentsServed++;
      if (opts.wasCacheHit) {
        session.cacheHits++;
      }
    }
    session.speedBytesPerSec = this.computeSessionSpeed(session, now);
  }

  public getHeadersForUrl(
    url: string,
    customHeaders: Record<string, string> = {}
  ): Record<string, string> {
    const h: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };

    // Known CDN referer defaults (Movy, Hexa, MovieBox)
    if (url.includes('dragonballzfans.xyz')) {
      h['Origin'] = 'https://hexa.su';
      h['Referer'] = 'https://hexa.su/';
    } else if (
      url.includes('slowcloud.live') ||
      url.includes('vercetti.org') ||
      url.includes('nexcloud.live') ||
      url.includes('concretemiracle.lol')
    ) {
      h['Origin'] = 'https://vidrock.to';
      h['Referer'] = 'https://vidrock.to/';
    } else if (url.includes('wecollege') || url.includes('goldenkite') || url.includes('warmsquare')) {
      h['Origin'] = 'https://www.movy.sx';
      h['Referer'] = 'https://www.movy.sx/';
    }

    // Apply explicit caller-supplied headers (highest priority, case-insensitive dedup)
    for (const [k, v] of Object.entries(customHeaders)) {
      if (v) setHeaderCI(h, k, v);
    }

    // Derive Origin from Referer if Referer was set without Origin
    const refVal = getHeaderCI(h, 'referer');
    const originVal = getHeaderCI(h, 'origin');
    if (refVal && !originVal) {
      try {
        setHeaderCI(h, 'Origin', new URL(refVal).origin);
      } catch {}
    }

    return h;
  }

  public registerPlaylist(playlistUrl: string, segmentUrls: string[], filename?: string): void {
    if (!segmentUrls.length) return;
    this.playlistSegments.set(playlistUrl, segmentUrls);
    if (filename) {
      this.playlistFilenames.set(playlistUrl, filename);
    }
    for (let i = 0; i < segmentUrls.length; i++) {
      this.segmentIndexMap.set(segmentUrls[i], { playlistKey: playlistUrl, index: i });
    }
    // Bound playlist tracking map
    if (this.playlistSegments.size > 64) {
      const oldestKey = this.playlistSegments.keys().next().value;
      if (oldestKey) {
        const oldSegs = this.playlistSegments.get(oldestKey) || [];
        for (const s of oldSegs) this.segmentIndexMap.delete(s);
        this.playlistSegments.delete(oldestKey);
        this.playlistFilenames.delete(oldestKey);
      }
    }
  }

  public async handleHlsRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetUrl: string,
    customHeaders: Record<string, string>,
    proxyBaseUrl: string,
    useEncryptedTokens: boolean,
    filename?: string
  ): Promise<void> {
    const isM3u8Path =
      targetUrl.split('?')[0].toLowerCase().endsWith('.m3u8') ||
      (req.url || '').split('?')[0].toLowerCase().endsWith('.m3u8');
    const rangeHeader = req.headers['range'] as string | undefined;

    // Fast-path: Serve full video segments (including Range: bytes=0- from mpv/ExoPlayer/Stremio Desktop)
    // from multi-connection RAM prefetcher
    if (!isM3u8Path && req.method !== 'HEAD') {
      if (isFullSegmentRange(rangeHeader)) {
        const cached = await this.getSegment(targetUrl, customHeaders);
        if (cached) {
          // Safety guard: if an extensionless URL turned out to be an HLS playlist, rewrite it instead of serving raw
          if (cached.isPlaylist) {
            const finalPlUrl = cached.finalUrl || targetUrl;
            const rewritten = this.rewritePlaylist(
              cached.data.toString('utf8'),
              finalPlUrl,
              customHeaders,
              proxyBaseUrl,
              useEncryptedTokens,
              filename
            );
            const bodyBuf = Buffer.from(rewritten, 'utf8');
            this.totalBytesServed += bodyBuf.byteLength;
            this.recordSessionActivity(finalPlUrl, filename, bodyBuf.byteLength, { isSegment: false });
            res.writeHead(200, {
              ...CORS_HEADERS,
              'Content-Type': 'application/vnd.apple.mpegurl',
              'Content-Length': bodyBuf.byteLength,
              'Cache-Control': 'no-cache',
            });
            res.end(bodyBuf);
            return;
          }

          const total = cached.data.byteLength;
          this.totalBytesServed += total;
          this.recordSessionActivity(targetUrl, filename, total, {
            isSegment: true,
            wasCacheHit: cached.fromCache,
          });

          if (rangeHeader && total > 0) {
            res.writeHead(206, {
              ...CORS_HEADERS,
              'Content-Type': cached.contentType || 'video/mp4',
              'Content-Length': total,
              'Content-Range': `bytes 0-${total - 1}/${total}`,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'public, max-age=3600',
            });
          } else {
            res.writeHead(200, {
              ...CORS_HEADERS,
              'Content-Type': cached.contentType || 'video/mp4',
              'Content-Length': total,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'public, max-age=3600',
            });
          }
          res.end(cached.data);
          return;
        }
      } else if (rangeHeader) {
        // Bounded/partial Range request (e.g. #EXT-X-BYTERANGE or seek):
        // Serve instantaneously from RAM if segment is already cached; otherwise stream upstream
        // (avoids buffering huge single-file BYTERANGE backing blobs into RAM).
        const existing = this.cache.get(targetUrl);
        if (existing && Date.now() - existing.fetchedAt < this.config.hlsTtlMs) {
          const total = existing.data.byteLength;
          const parsed = parseSingleByteRange(rangeHeader, total);
          if (!parsed) {
            res.writeHead(416, {
              ...CORS_HEADERS,
              'Content-Range': `bytes */${total}`,
            });
            res.end();
            return;
          }
          const slice = existing.data.subarray(parsed.start, parsed.end + 1);
          this.hits++;
          this.triggerPrefetch(targetUrl, customHeaders);
          this.totalBytesServed += slice.byteLength;
          this.recordSessionActivity(targetUrl, filename, slice.byteLength, {
            isSegment: true,
            wasCacheHit: true,
          });
          res.writeHead(206, {
            ...CORS_HEADERS,
            'Content-Type': existing.contentType || 'video/mp4',
            'Content-Length': slice.byteLength,
            'Content-Range': `bytes ${parsed.start}-${parsed.end}/${total}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=3600',
          });
          res.end(slice);
          return;
        }
      }
    }

    const upstreamHeaders = this.getHeadersForUrl(targetUrl, customHeaders);
    if (rangeHeader && !isM3u8Path) {
      upstreamHeaders['Range'] = rangeHeader;
    }

    const abortController = new AbortController();
    const onClose = () => abortController.abort();
    req.on('close', onClose);
    res.on('close', onClose);

    try {
      const upstreamRes = await fetchUpstream(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        timeoutMs: this.config.upstreamTimeoutMs,
        socksProxy: this.config.socksProxy || undefined,
        signal: abortController.signal,
      });

      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        const st = upstreamRes.status;
        upstreamRes.destroy();
        res.writeHead(st, CORS_HEADERS);
        res.end();
        return;
      }

      let contentType = (upstreamRes.headers['content-type'] as string) || '';
      const isPlaylist = isM3u8Path || contentType.toLowerCase().includes('mpegurl');

      if (isPlaylist && req.method !== 'HEAD') {
        const text = await upstreamRes.text(this.config.upstreamTimeoutMs);
        const finalTargetUrl = upstreamRes.url || targetUrl;
        const rewritten = this.rewritePlaylist(
          text,
          finalTargetUrl,
          customHeaders,
          proxyBaseUrl,
          useEncryptedTokens,
          filename
        );

        const bodyBuf = Buffer.from(rewritten, 'utf8');
        this.totalBytesServed += bodyBuf.byteLength;
        this.recordSessionActivity(finalTargetUrl, filename, bodyBuf.byteLength, { isSegment: false });
        res.writeHead(200, {
          ...CORS_HEADERS,
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Length': bodyBuf.byteLength,
          'Cache-Control': 'no-cache',
        });
        res.end(bodyBuf);
        return;
      }

      const lowerOutCt = contentType.toLowerCase();
      const lowerReqPath = (req.url || '').split('?')[0].toLowerCase();
      if (lowerOutCt.includes('vtt') || lowerReqPath.endsWith('.vtt')) {
        contentType = 'text/vtt; charset=utf-8';
      } else if (
        lowerReqPath.endsWith('key.bin') ||
        targetUrl.split('?')[0].toLowerCase().endsWith('.key')
      ) {
        contentType = 'application/octet-stream';
      } else if (
        !contentType ||
        lowerOutCt.includes('image') ||
        lowerOutCt.includes('octet-stream') ||
        lowerOutCt.includes('text/')
      ) {
        contentType = isPlaylist
          ? 'application/vnd.apple.mpegurl'
          : targetUrl.includes('.ts')
          ? 'video/mp2t'
          : 'video/mp4';
      }

      const outHeaders: Record<string, string | number> = {
        ...CORS_HEADERS,
        'Content-Type': contentType,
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

      res.writeHead(upstreamRes.status, outHeaders);
      if (req.method === 'HEAD') {
        upstreamRes.destroy();
        res.end();
        return;
      }

      let countedSegment = false;
      let stallTimer = setTimeout(() => {
        upstreamRes.destroy();
        res.destroy();
      }, this.config.stallTimeoutMs);

      upstreamRes.stream.on('data', (chunk: Buffer) => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          upstreamRes.destroy();
          res.destroy();
        }, this.config.stallTimeoutMs);
        this.totalBytesServed += chunk.byteLength;
        this.recordSessionActivity(targetUrl, filename, chunk.byteLength, {
          isSegment: !isPlaylist && !countedSegment,
          wasCacheHit: false,
        });
        if (!isPlaylist) countedSegment = true;
      });
      upstreamRes.stream.on('end', () => clearTimeout(stallTimer));
      upstreamRes.stream.on('error', () => clearTimeout(stallTimer));
      res.on('close', () => {
        clearTimeout(stallTimer);
        upstreamRes.destroy();
      });

      upstreamRes.stream.pipe(res);
    } finally {
      req.removeListener('close', onClose);
      res.removeListener('close', onClose);
    }
  }

  private rewritePlaylist(
    text: string,
    finalTargetUrl: string,
    customHeaders: Record<string, string>,
    proxyBaseUrl: string,
    useEncryptedTokens: boolean,
    filename?: string
  ): string {
    // Register media segments for parallel background prefetching
    if (text.includes('#EXTINF:')) {
      const segUrls: string[] = [];
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          try {
            segUrls.push(new URL(trimmed, finalTargetUrl).toString());
          } catch {}
        }
      }
      if (segUrls.length > 0) {
        this.registerPlaylist(finalTargetUrl, segUrls, filename);
      }
    }

    const buildChildUrl = (absUrl: string, pathSuffix: string): string => {
      if (useEncryptedTokens || this.config.apiPassword) {
        const token = encryptToken(
          {
            d: absUrl,
            h: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
            fn: filename || undefined,
          },
          this.config.apiPassword
        );
        return `${proxyBaseUrl}/proxy/hls/${pathSuffix}?token=${encodeURIComponent(token)}`;
      }
      const enc = Buffer.from(absUrl, 'utf8').toString('base64url');
      const ref = getHeaderCI(customHeaders, 'referer');
      const refQ = ref ? `&ref=${Buffer.from(ref, 'utf8').toString('base64url')}` : '';
      const fnQ = filename ? `&fn=${encodeURIComponent(filename)}` : '';
      return `${proxyBaseUrl}/proxy/hls/${pathSuffix}?d=${enc}${refQ}${fnQ}`;
    };

    let expectVariantPlaylist = false;
    return text
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;

        if (trimmed.startsWith('#')) {
          if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
            expectVariantPlaylist = true;
          }
          if (trimmed.includes('URI="')) {
            const isPlaylistTag =
              (trimmed.startsWith('#EXT-X-MEDIA') && !/TYPE=CLOSED-CAPTIONS/i.test(trimmed)) ||
              trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF');
            const isMapTag = trimmed.startsWith('#EXT-X-MAP');
            const isKeyTag = trimmed.startsWith('#EXT-X-KEY');
            return trimmed.replace(/URI="([^"]+)"/g, (_, rawUri) => {
              try {
                const absUri = new URL(rawUri, finalTargetUrl).toString();
                if (isKeyTag || absUri.includes('.key')) {
                  return `URI="${buildChildUrl(absUri, 'key.bin')}"`;
                } else if (
                  isMapTag ||
                  absUri.includes('.mp4') ||
                  absUri.includes('.m4s') ||
                  absUri.includes('init')
                ) {
                  return `URI="${buildChildUrl(absUri, 'init.mp4')}"`;
                } else if (isPlaylistTag || absUri.includes('.m3u8')) {
                  return `URI="${buildChildUrl(absUri, 'stream.m3u8')}"`;
                }
                return `URI="${buildChildUrl(absUri, 'seg.ts')}"`;
              } catch {
                return `URI="${rawUri}"`;
              }
            });
          }
          return line;
        }

        const isSubPlaylist = expectVariantPlaylist;
        expectVariantPlaylist = false;

        try {
          const absUrl = new URL(trimmed, finalTargetUrl).toString();
          if (isSubPlaylist || absUrl.includes('.m3u8')) {
            return buildChildUrl(absUrl, 'stream.m3u8');
          }
          const lowerPath = absUrl.split('?')[0].toLowerCase();
          if (lowerPath.endsWith('.vtt') || lowerPath.endsWith('.webvtt')) {
            return buildChildUrl(absUrl, 'sub.vtt');
          }
          const ext = lowerPath.endsWith('.m4s') || lowerPath.endsWith('.mp4') ? 'seg.m4s' : 'seg.ts';
          return buildChildUrl(absUrl, ext);
        } catch {
          return line;
        }
      })
      .join('\n');
  }

  private async getSegment(
    url: string,
    customHeaders: Record<string, string>
  ): Promise<{
    data: Buffer;
    contentType: string;
    fromCache: boolean;
    isPlaylist?: boolean;
    finalUrl?: string;
  } | null> {
    const now = Date.now();
    const cached = this.cache.get(url);
    if (cached) {
      if (now - cached.fetchedAt < this.config.hlsTtlMs) {
        this.hits++;
        this.triggerPrefetch(url, customHeaders);
        return { data: cached.data, contentType: cached.contentType, fromCache: true };
      }
      this.deleteCached(url);
    }

    if (this.inFlight.has(url)) {
      const result = await this.inFlight.get(url);
      if (result) {
        this.hits++;
        this.triggerPrefetch(url, customHeaders);
        return { ...result, fromCache: true };
      }
    }

    this.misses++;
    const result = await this.fetchSegmentDirect(url, customHeaders);
    if (result && !result.isPlaylist) {
      this.storeInCache(url, result);
      this.triggerPrefetch(url, customHeaders);
    }
    return result ? { ...result, fromCache: false } : null;
  }

  private triggerPrefetch(currentUrl: string, customHeaders: Record<string, string>): void {
    const meta = this.segmentIndexMap.get(currentUrl);
    if (!meta) return;
    const segments = this.playlistSegments.get(meta.playlistKey);
    if (!segments) return;

    const startIdx = meta.index + 1;
    const endIdx = Math.min(segments.length, startIdx + this.config.hlsPrefetchAhead);

      for (let i = startIdx; i < endIdx; i++) {
      const nextUrl = segments[i];
      if (!this.cache.has(nextUrl) && !this.inFlight.has(nextUrl)) {
        const p = this.fetchSegmentDirect(nextUrl, customHeaders)
          .then((res) => {
            if (res && !res.isPlaylist) this.storeInCache(nextUrl, res);
            this.inFlight.delete(nextUrl);
            return res && !res.isPlaylist ? res : null;
          })
          .catch(() => {
            this.inFlight.delete(nextUrl);
            return null;
          });
        this.inFlight.set(nextUrl, p);
      }
    }

    // Prune already-played segments behind the cursor
    const keepFrom = Math.max(0, meta.index - 2);
    for (let i = 0; i < keepFrom; i++) {
      this.deleteCached(segments[i]);
    }
  }

  private async fetchSegmentDirect(
    url: string,
    customHeaders: Record<string, string>
  ): Promise<{ data: Buffer; contentType: string; isPlaylist?: boolean; finalUrl?: string } | null> {
    try {
      const headers = this.getHeadersForUrl(url, customHeaders);
      const res = await fetchUpstream(url, {
        headers,
        timeoutMs: this.config.upstreamTimeoutMs,
        socksProxy: this.config.socksProxy || undefined,
      });
      if (!res.ok && res.status !== 206) {
        res.destroy();
        return null;
      }
      const data = await res.buffer(this.config.upstreamTimeoutMs);
      let contentType = (res.headers['content-type'] as string) || '';
      // Never cache or return an HLS playlist raw from the binary segment fast-path
      if (isPlaylistPayload(contentType, data)) {
        return {
          data,
          contentType: 'application/vnd.apple.mpegurl',
          isPlaylist: true,
          finalUrl: res.url || url,
        };
      }
      // Preserve WebVTT subtitles & AES-128 keys; normalize spoofed image/text/octet-stream video chunks
      const lowerCt = contentType.toLowerCase();
      const lowerUrl = url.split('?')[0].toLowerCase();
      const textHead = data.subarray(0, Math.min(data.byteLength, 32)).toString('utf8').trimStart();
      if (lowerCt.includes('vtt') || lowerUrl.endsWith('.vtt') || textHead.startsWith('WEBVTT')) {
        contentType = 'text/vtt; charset=utf-8';
      } else if (lowerUrl.endsWith('.key') || (data.byteLength === 16 && lowerCt.includes('octet-stream'))) {
        contentType = 'application/octet-stream';
      } else if (
        !contentType ||
        lowerCt.includes('image') ||
        lowerCt.includes('octet-stream') ||
        lowerCt.includes('text/')
      ) {
        contentType = data.length > 0 && data[0] === 0x47 ? 'video/mp2t' : 'video/mp4';
      }
      return { data, contentType };
    } catch {
      return null;
    }
  }

  private storeInCache(url: string, item: { data: Buffer; contentType: string }): void {
    if (this.cache.has(url)) this.deleteCached(url);
    while (this.cache.size >= this.config.hlsMaxCacheItems) {
      const oldest = this.cache.keys().next().value;
      if (!oldest) break;
      this.deleteCached(oldest);
    }
    this.cache.set(url, {
      data: item.data,
      contentType: item.contentType,
      fetchedAt: Date.now(),
    });
    this.cachedBytes += item.data.byteLength;
  }

  private deleteCached(url: string): void {
    const existing = this.cache.get(url);
    if (existing) {
      this.cachedBytes -= existing.data.byteLength;
      this.cache.delete(url);
    }
  }

  public getMetrics(): HlsMetrics {
    const now = Date.now();
    this.pruneExpiredSessions(now);
    const activeStreams: ActiveHlsSession[] = [];
    for (const s of this.activeSessions.values()) {
      activeStreams.push({
        id: s.id,
        mode: 'hls',
        filename: s.filename,
        host: s.host,
        bytesSent: s.bytesSent,
        segmentsServed: s.segmentsServed,
        cacheHits: s.cacheHits,
        prefetchAhead: s.prefetchAhead,
        startedAt: s.startedAt,
        lastActivityAt: s.lastActivityAt,
        speedBytesPerSec: this.computeSessionSpeed(s, now),
      });
    }
    return {
      activeStreams,
      totalStreamsServed: this.totalStreamsServed,
      cachedSegments: this.cache.size,
      cachedBytes: this.cachedBytes,
      trackedPlaylists: this.playlistSegments.size,
      hits: this.hits,
      misses: this.misses,
      totalBytesServed: this.totalBytesServed,
    };
  }
}
