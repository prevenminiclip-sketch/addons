import * as http from 'http';
import { URL } from 'url';
import { ProxyConfig } from './config';
import { decryptToken, encryptToken } from './crypto';
import { fetchUpstream } from './upstream';

export interface ActiveDashSession {
  id: string;
  mode: 'dash';
  filename: string;
  host: string;
  bytesSent: number;
  segmentsServed: number;
  startedAt: number;
  lastActivityAt: number;
  speedBytesPerSec: number;
}

interface InternalDashSession extends ActiveDashSession {
  samples: Array<{ ts: number; bytes: number }>;
}

export interface DashMetrics {
  activeStreams: ActiveDashSession[];
  totalStreamsServed: number;
  manifestsServed: number;
  segmentsServed: number;
  totalBytesServed: number;
}

const ACTIVE_SESSION_TTL_MS = 30_000;
const MAX_ACTIVE_SESSIONS = 64;

function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname || 'unknown';
  } catch {
    return 'unknown';
  }
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  'Access-Control-Allow-Private-Network': 'true',
};

function guessDashSegmentMime(urlStr: string, rawCt: string): string {
  const lowerCt = rawCt.toLowerCase();
  if (lowerCt && !lowerCt.includes('octet-stream') && !lowerCt.includes('text/html') && !lowerCt.includes('image/')) {
    return rawCt;
  }
  const clean = urlStr.split('?')[0].toLowerCase();
  if (clean.endsWith('.webm')) return 'video/webm';
  if (clean.endsWith('.m4a')) return 'audio/mp4';
  if (clean.endsWith('.m4s') || clean.endsWith('.mp4') || clean.endsWith('.m4v')) return 'video/mp4';
  if (clean.endsWith('.vtt')) return 'text/vtt; charset=utf-8';
  if (clean.endsWith('.ts')) return 'video/mp2t';
  return 'application/octet-stream';
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescapeXmlText(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function setHeaderCI(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) delete headers[k];
  }
  headers[name] = value;
}

/**
 * MPEG-DASH (.mpd) Manifest Rewriter & Segment Proxy.
 * Rewrites relative/absolute <BaseURL> elements into encrypted /proxy/dash/<baseToken>/
 * prefixes so DASH players (dash.js, ExoPlayer, Shaka, Stremio) resolve WebM/VP9 and
 * fMP4 SegmentTemplate paths cleanly through multibyte-proxy with zero 404s.
 */
export class DashAccelerator {
  private activeSessions = new Map<string, InternalDashSession>();
  private sessionSeq = 0;
  private totalStreamsServed = 0;
  private manifestsServed = 0;
  private segmentsServed = 0;
  private totalBytesServed = 0;

  constructor(private readonly config: ProxyConfig) {}

  private pruneExpiredSessions(now: number): void {
    for (const [key, session] of this.activeSessions.entries()) {
      if (now - session.lastActivityAt > ACTIVE_SESSION_TTL_MS) {
        this.activeSessions.delete(key);
      }
    }
  }

  private computeSessionSpeed(session: InternalDashSession, now: number): number {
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
    isSegment: boolean
  ): void {
    const now = Date.now();
    this.pruneExpiredSessions(now);

    const host = extractHost(targetUrl);
    const key = filename ? `fn:${filename}` : `host:${host}`;
    const displayName = filename || `DASH (${host})`;

    let session = this.activeSessions.get(key);
    if (!session) {
      while (this.activeSessions.size >= MAX_ACTIVE_SESSIONS) {
        const oldestKey = this.activeSessions.keys().next().value;
        if (!oldestKey) break;
        this.activeSessions.delete(oldestKey);
      }
      session = {
        id: `dash-${++this.sessionSeq}`,
        mode: 'dash',
        filename: displayName,
        host,
        bytesSent: 0,
        segmentsServed: 0,
        startedAt: now,
        lastActivityAt: now,
        speedBytesPerSec: 0,
        samples: [],
      };
      this.activeSessions.set(key, session);
      this.totalStreamsServed++;
    } else {
      this.activeSessions.delete(key);
      this.activeSessions.set(key, session);
    }

    session.lastActivityAt = now;
    if (isSegment || session.host === 'unknown') {
      session.host = host;
    }
    if (filename) {
      session.filename = filename;
    }
    if (bytes > 0) {
      session.bytesSent += bytes;
      session.samples.push({ ts: now, bytes });
    }
    if (isSegment) {
      session.segmentsServed++;
    }
    session.speedBytesPerSec = this.computeSessionSpeed(session, now);
  }

  private buildHeaders(url: string, customHeaders: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (url.includes('warmsquare') || url.includes('wecollege') || url.includes('goldenkite')) {
      h['Origin'] = 'https://www.movy.sx';
      h['Referer'] = 'https://www.movy.sx/';
    }
    for (const [k, v] of Object.entries(customHeaders)) {
      if (v) setHeaderCI(h, k, v);
    }
    return h;
  }

  public rewriteManifest(
    xml: string,
    finalManifestUrl: string,
    customHeaders: Record<string, string>,
    proxyBaseUrl: string,
    filename?: string
  ): string {
    const makeProxyBasePrefix = (absBaseUrl: string): string => {
      const normalized = absBaseUrl.endsWith('/') ? absBaseUrl : `${absBaseUrl}`;
      const token = encryptToken(
        {
          d: normalized,
          h: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
          fn: filename || undefined,
        },
        this.config.apiPassword
      );
      return `${proxyBaseUrl}/proxy/dash/b/${encodeURIComponent(token)}/`;
    };

    const hasBaseUrl = /<BaseURL(?:\s[^>]*)?>[^<]+<\/BaseURL>/i.test(xml);

    if (hasBaseUrl) {
      return xml.replace(
        /<BaseURL(\s[^>]*)?>([^<]+)<\/BaseURL>/gi,
        (_match, attrs: string | undefined, rawInner: string) => {
          try {
            const decoded = unescapeXmlText(rawInner.trim());
            const absBase = new URL(decoded, finalManifestUrl).toString();
            const proxied = makeProxyBasePrefix(absBase);
            return `<BaseURL${attrs || ''}>${escapeXmlText(proxied)}</BaseURL>`;
          } catch {
            return _match;
          }
        }
      );
    }

    // No <BaseURL> present: inject one pointing to the manifest's directory so relative SegmentTemplate URIs proxy cleanly
    const dirBase = new URL('./', finalManifestUrl).toString();
    const proxiedBase = makeProxyBasePrefix(dirBase);
    return xml.replace(/(<MPD\b[^>]*>)/i, `$1\n  <BaseURL>${escapeXmlText(proxiedBase)}</BaseURL>`);
  }

  public async handleManifestRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetUrl: string,
    customHeaders: Record<string, string>,
    proxyBaseUrl: string,
    filename?: string
  ): Promise<void> {
    const abortController = new AbortController();
    const onClose = () => abortController.abort();
    req.on('close', onClose);
    res.on('close', onClose);

    try {
      const upstreamRes = await fetchUpstream(targetUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: this.buildHeaders(targetUrl, customHeaders),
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

      if (req.method === 'HEAD') {
        upstreamRes.destroy();
        res.writeHead(200, {
          ...CORS_HEADERS,
          'Content-Type': 'application/dash+xml',
          'Cache-Control': 'no-cache',
        });
        res.end();
        return;
      }

      const xml = await upstreamRes.text(this.config.upstreamTimeoutMs);
      const finalUrl = upstreamRes.url || targetUrl;
      const rewritten = this.rewriteManifest(xml, finalUrl, customHeaders, proxyBaseUrl, filename);
      const bodyBuf = Buffer.from(rewritten, 'utf8');

      this.manifestsServed++;
      this.totalBytesServed += bodyBuf.byteLength;
      this.recordSessionActivity(finalUrl, filename, bodyBuf.byteLength, false);
      res.writeHead(200, {
        ...CORS_HEADERS,
        'Content-Type': 'application/dash+xml',
        'Content-Length': bodyBuf.byteLength,
        'Cache-Control': 'no-cache',
      });
      res.end(bodyBuf);
    } finally {
      req.removeListener('close', onClose);
      res.removeListener('close', onClose);
    }
  }

  /**
   * Handle proxied DASH segments: /proxy/dash/b/<encryptedBaseToken>/<relativePath>?<upstreamQuery>
   */
  public async handleSegmentRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: URL
  ): Promise<void> {
    const m = /^\/proxy\/dash\/b\/([^/]+)\/(.*)$/i.exec(parsedUrl.pathname);
    if (!m) {
      res.writeHead(400, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid DASH segment path' }));
      return;
    }

    let tokenStr: string;
    try {
      tokenStr = decodeURIComponent(m[1]);
    } catch {
      tokenStr = m[1];
    }

    const payload = decryptToken(tokenStr, this.config.apiPassword);
    if (!payload) {
      res.writeHead(401, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid or expired DASH proxy token' }));
      return;
    }

    const relPath = m[2] || '';
    const relWithQuery = `${relPath}${parsedUrl.search}`;
    const targetUrl = relWithQuery
      ? new URL(relWithQuery, payload.d).toString()
      : payload.d;

    const upstreamHeaders = this.buildHeaders(targetUrl, payload.h || {});
    const rangeHeader = req.headers['range'] as string | undefined;
    if (rangeHeader) {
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

      const contentType = guessDashSegmentMime(
        targetUrl,
        (upstreamRes.headers['content-type'] as string) || ''
      );
      const outHeaders: Record<string, string | number> = {
        ...CORS_HEADERS,
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=3600',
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

      this.segmentsServed++;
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
        this.recordSessionActivity(targetUrl, payload.fn, chunk.byteLength, !countedSegment);
        countedSegment = true;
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

  public getMetrics(): DashMetrics {
    const now = Date.now();
    this.pruneExpiredSessions(now);
    const activeStreams: ActiveDashSession[] = [];
    for (const s of this.activeSessions.values()) {
      activeStreams.push({
        id: s.id,
        mode: 'dash',
        filename: s.filename,
        host: s.host,
        bytesSent: s.bytesSent,
        segmentsServed: s.segmentsServed,
        startedAt: s.startedAt,
        lastActivityAt: s.lastActivityAt,
        speedBytesPerSec: this.computeSessionSpeed(s, now),
      });
    }
    return {
      activeStreams,
      totalStreamsServed: this.totalStreamsServed,
      manifestsServed: this.manifestsServed,
      segmentsServed: this.segmentsServed,
      totalBytesServed: this.totalBytesServed,
    };
  }
}
