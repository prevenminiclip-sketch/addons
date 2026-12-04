import * as http from 'http';
import { URL } from 'url';
import { ProviderManager } from './providers';
import { parseStremioId, resolveMetadata } from './metadata';
import { HlsAccelerator } from './hls-accelerator';
import { fetchUpstream } from './upstream';
import { renderDiagnosticsHtml } from './diagnostics-ui';

const PORT = parseInt(process.env.PORT || '7000', 10);
const ACCESS_KEY = (process.env.ACCESS_KEY || '').trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const providerManager = new ProviderManager();
const accelerator = new HlsAccelerator();

function resolveBaseUrl(req: http.IncomingMessage): string {
  const keyPrefix = ACCESS_KEY ? `/${ACCESS_KEY}` : '';
  const rawHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || `localhost:${PORT}`)
    .split(',')[0]
    .trim();
  const isInternalHost =
    rawHost.startsWith('127.0.0.1') ||
    rawHost.startsWith('localhost') ||
    rawHost.startsWith('movy-stremio-addon');

  if (PUBLIC_BASE_URL && isInternalHost) {
    return `${PUBLIC_BASE_URL}${keyPrefix}`;
  }

  const proto =
    ((req.headers['x-forwarded-proto'] as string) || '').split(',')[0].trim() ||
    ((req.socket as any).encrypted ? 'https' : 'http');
  return `${proto}://${rawHost}${keyPrefix}`;
}

interface AddonManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  resources: string[];
  types: string[];
  idPrefixes: string[];
  catalogs: any[];
  behaviorHints: {
    configurable: boolean;
    configurationRequired: boolean;
  };
}

const MANIFESTS: Record<string, AddonManifest> = {
  all: {
    id: 'org.cinestream.all',
    version: '1.2.1',
    name: 'Movy (All Providers)',
    description: 'Combined direct HLS streams from Movy, Hexa 4K, MovieBox, and Rivestream',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: false, configurationRequired: false },
  },
  movy: {
    id: 'org.cinestream.movysx',
    version: '1.2.1',
    name: 'Movy',
    description: 'Direct HLS streams from Movy & WeCollege edge clusters',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: false, configurationRequired: false },
  },
  hexa: {
    id: 'org.cinestream.hexa',
    version: '1.2.1',
    name: 'Hexa (4K)',
    description: 'Direct 4K HLS Master streams with multi-audio Dolby Atmos / 5.1',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: false, configurationRequired: false },
  },
  moviebox: {
    id: 'org.cinestream.moviebox',
    version: '1.2.1',
    name: 'MovieBox',
    description: 'Direct streams from MovieBox, Vidrock, CinemaOS, and StreamingUnity',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: false, configurationRequired: false },
  },
  rivestream: {
    id: 'org.cinestream.rivestream',
    version: '1.2.1',
    name: 'Rivestream',
    description: 'Direct signed Akamai CloudFront CDN streams',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: false, configurationRequired: false },
  },
};

function sendJson(res: http.ServerResponse, status: number, data: any) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    'Cache-Control': 'max-age=1800, public',
  });
  res.end(body);
}

function sendHtml(res: http.ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    'Cache-Control': 'no-cache',
  });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // Split and inspect path segments
  const rawSegments = pathname.split('/').filter(Boolean);
  const cleanSegments = [...rawSegments];

  // Extract access key from query param, header, or URL path
  let providedKey =
    parsedUrl.searchParams.get('k') ||
    parsedUrl.searchParams.get('key') ||
    parsedUrl.searchParams.get('token') ||
    (req.headers['x-access-key'] as string | undefined) ||
    '';

  if (!providedKey && req.headers['authorization']) {
    const authHeader = req.headers['authorization'];
    if (authHeader.startsWith('Bearer ')) {
      providedKey = authHeader.substring(7).trim();
    }
  }

  // Check if first path segment matches the ACCESS_KEY
  if (ACCESS_KEY && cleanSegments.length > 0) {
    const seg = cleanSegments[0];
    if (seg === ACCESS_KEY || decodeURIComponent(seg) === ACCESS_KEY) {
      providedKey = ACCESS_KEY;
      cleanSegments.shift();
    }
  }

  // Check for optional /raw/ prefix (emits raw upstream URLs + proxyHeaders for AIOStreams + Multibyte Proxy)
  let rawMode = parsedUrl.searchParams.get('raw') === '1' || parsedUrl.searchParams.get('raw') === 'true';
  if (cleanSegments.length > 0 && cleanSegments[0].toLowerCase() === 'raw') {
    rawMode = true;
    cleanSegments.shift();
  }

  // Identify modular provider prefix: 'movy', 'hexa', 'moviebox', 'rivestream', 'all', 'stremio'
  let providerFilter = 'all';
  const KNOWN_PROVIDERS = ['movy', 'hexa', 'moviebox', 'rivestream', 'all'];
  if (cleanSegments.length > 0) {
    const firstSeg = cleanSegments[0].toLowerCase();
    if (KNOWN_PROVIDERS.includes(firstSeg)) {
      providerFilter = firstSeg;
      cleanSegments.shift();
    } else if (firstSeg === 'stremio') {
      cleanSegments.shift();
    }
  }

  const normalizedPath = '/' + cleanSegments.join('/');

  // Unauthenticated lightweight liveness probe for Docker / Portainer HEALTHCHECK
  if (normalizedPath === '/health' && (!ACCESS_KEY || providedKey !== ACCESS_KEY)) {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'Movy Modular Stremio Addon Server',
      version: '1.3.0',
      authenticated: !!ACCESS_KEY,
    });
  }

  // Reject unauthorized requests if ACCESS_KEY is configured
  if (ACCESS_KEY && providedKey !== ACCESS_KEY) {
    return sendJson(res, 401, {
      error: 'Unauthorized',
      message: 'A valid secret access key is required to use this addon.',
    });
  }

  // Root or health check
  if (normalizedPath === '/' || normalizedPath === '/health') {
    const base = resolveBaseUrl(req);
    const localBase = `http://127.0.0.1:${PORT}${ACCESS_KEY ? `/${ACCESS_KEY}` : ''}`;

    return sendJson(res, 200, {
      status: 'ok',
      service: 'Movy Modular Stremio Addon Server',
      version: '1.3.0',
      description: 'Individual providers as separate Stremio tabs or AIOStreams Custom Addon sources',
      stremioTabs: {
        movy: `${base}/movy/manifest.json`,
        hexa: `${base}/hexa/manifest.json`,
        moviebox: `${base}/moviebox/manifest.json`,
        rivestream: `${base}/rivestream/manifest.json`,
        allCombined: `${base}/manifest.json`,
      },
      aiostreamsCustomAddons: {
        movyRawInternal: `${localBase}/raw/movy/manifest.json`,
        allRawInternal: `${localBase}/raw/manifest.json`,
        movyProxiedInternal: `${localBase}/movy/manifest.json`,
        movyRawPublic: `${base}/raw/movy/manifest.json`,
      },
      diagnosticsDashboard: `${base}/debug`,
      authenticated: !!ACCESS_KEY,
    });
  }

  // Stremio Addon Manifest
  if (normalizedPath === '/manifest.json') {
    const baseManifest = MANIFESTS[providerFilter] || MANIFESTS.all;
    const manifest = rawMode
      ? {
          ...baseManifest,
          id: `${baseManifest.id}.raw`,
          version: '1.3.0',
          name: `${baseManifest.name} (AIOStreams)`,
          description: `${baseManifest.description} — Raw upstream streams optimized for AIOStreams + Multibyte Proxy`,
        }
      : { ...baseManifest, version: '1.3.0' };
    return sendJson(res, 200, manifest);
  }

  // Debug & Diagnostics suite (Web Dashboard & JSON API)
  if (
    normalizedPath === '/debug' ||
    normalizedPath === '/diagnostics' ||
    normalizedPath === '/debug/probe' ||
    normalizedPath === '/probe'
  ) {
    const baseUrl = resolveBaseUrl(req);

    const testId = parsedUrl.searchParams.get('id') || 'tt1375666';
    const testType = (parsedUrl.searchParams.get('type') || (testId.includes(':') ? 'series' : 'movie')) as 'movie' | 'series';
    const rawProbeUrl = parsedUrl.searchParams.get('probeUrl') || parsedUrl.searchParams.get('url') || '';
    const probeD = parsedUrl.searchParams.get('d') || '';
    const format = (parsedUrl.searchParams.get('format') || '').toLowerCase();
    const wantsJson = format === 'json' || req.headers['accept']?.includes('application/json');

    let probeTarget = rawProbeUrl.trim();
    let probeRef = parsedUrl.searchParams.get('ref') || undefined;

    // Decode proxy URL or 'd' parameter if supplied
    if (!probeTarget && probeD) {
      try {
        probeTarget = Buffer.from(probeD, 'base64url').toString('utf8');
      } catch {}
    } else if (probeTarget.includes('/proxy/hls')) {
      try {
        const u = new URL(probeTarget, baseUrl);
        const dParam = u.searchParams.get('d');
        if (dParam) {
          probeTarget = Buffer.from(dParam, 'base64url').toString('utf8');
        }
        const refParam = u.searchParams.get('ref');
        if (refParam) {
          probeRef = Buffer.from(refParam, 'base64url').toString('utf8');
        }
      } catch {}
    }

    try {
      const target = parseStremioId(testType, testId);
      const report = await providerManager.getDiagnostics(target, baseUrl, ACCESS_KEY, providerFilter);

      let probeReport: any = undefined;
      if (probeTarget) {
        probeReport = await providerManager.probeStream(probeTarget, probeRef);
      }

      if (wantsJson) {
        return sendJson(res, 200, {
          report,
          probeReport,
        });
      }

      const html = renderDiagnosticsHtml({
        report,
        baseUrl,
        probeReport,
        targetId: testId,
        targetType: testType,
        activeProvider: providerFilter,
      });

      return sendHtml(res, 200, html);
    } catch (err: any) {
      if (wantsJson) {
        return sendJson(res, 500, { error: err.message || String(err) });
      }
      return sendHtml(res, 500, `<h1>Diagnostics Error</h1><p>${err.message || String(err)}</p>`);
    }
  }

  // HLS Stream & Segment Proxy Endpoint with Multi-Stream Accelerator
  if (normalizedPath.startsWith('/proxy/hls')) {
    const encoded = parsedUrl.searchParams.get('d');
    if (!encoded) {
      res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end('Missing d parameter');
    }

    let targetUrl: string;
    try {
      targetUrl = Buffer.from(encoded, 'base64url').toString('utf8');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end('Invalid encoding');
    }

    const rawRef = parsedUrl.searchParams.get('ref');
    let customReferer: string | undefined;
    if (rawRef) {
      try {
        customReferer = Buffer.from(rawRef, 'base64url').toString('utf8');
      } catch {
        customReferer = rawRef;
      }
    }

    const isM3u8 = targetUrl.includes('.m3u8') || normalizedPath.endsWith('.m3u8');
    const rangeHeader = req.headers['range'] as string | undefined;

    // Fast-path: Check HLS Multi-Stream Accelerator Cache for full video segments without Range
    if (!isM3u8 && !rangeHeader) {
      const cached = await accelerator.getSegment(targetUrl, customReferer);
      if (cached) {
        res.writeHead(200, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
          'Content-Type': cached.contentType || 'video/mp4',
          'Content-Length': cached.data.byteLength,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=3600',
        });
        return res.end(cached.data);
      }
    }

    const upstreamHeaders = accelerator.getHeadersForUrl(targetUrl, customReferer);
    if (rangeHeader) {
      upstreamHeaders['Range'] = rangeHeader;
    }

    try {
      const upstreamRes = await fetchUpstream(targetUrl, { headers: upstreamHeaders });
      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        console.warn(`[HLS Proxy Warning] Upstream returned ${upstreamRes.status} for ${targetUrl}`);
        res.writeHead(upstreamRes.status, { 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }

      let contentType = (upstreamRes.headers['content-type'] as string) || '';
      const checkM3u8 = isM3u8 || contentType.toLowerCase().includes('mpegurl');

      if (checkM3u8) {
        const text = await upstreamRes.text();
        const proxyBase = resolveBaseUrl(req);
        const keyQuery = ACCESS_KEY ? `&k=${encodeURIComponent(ACCESS_KEY)}` : '';
        const refQuery = rawRef ? `&ref=${encodeURIComponent(rawRef)}` : '';

        const finalTargetUrl = upstreamRes.url || targetUrl;

        // If this is a media playlist with segment chunks, register for multi-stream prefetching
        if (text.includes('#EXTINF:')) {
          const segmentUrls: string[] = [];
          for (const l of text.split('\n')) {
            const t = l.trim();
            if (t && !t.startsWith('#')) {
              try {
                const abs = new URL(t, finalTargetUrl).toString();
                segmentUrls.push(abs);
              } catch {}
            }
          }
          if (segmentUrls.length > 0) {
            accelerator.registerPlaylist(finalTargetUrl, segmentUrls);
          }
        }

        let expectVariantPlaylist = false;
        const rewritten = text
          .split('\n')
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;

            // Handle HLS tag lines with embedded URIs (audio tracks, subtitles, keys, init segments)
            if (trimmed.startsWith('#')) {
              if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
                expectVariantPlaylist = true;
              }
              if (trimmed.includes('URI="')) {
                const isPlaylistTag =
                  (trimmed.startsWith('#EXT-X-MEDIA') && !/TYPE=CLOSED-CAPTIONS/i.test(trimmed)) ||
                  trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF');
                return trimmed.replace(/URI="([^"]+)"/g, (_, rawUri) => {
                  try {
                    const absUri = new URL(rawUri, finalTargetUrl).toString();
                    const enc = Buffer.from(absUri, 'utf8').toString('base64url');
                    if (isPlaylistTag || absUri.includes('.m3u8')) {
                      return `URI="${proxyBase}/proxy/hls/stream.m3u8?d=${enc}${refQuery}${keyQuery}"`;
                    } else if (absUri.includes('.mp4') || absUri.includes('.m4s') || absUri.includes('init')) {
                      return `URI="${proxyBase}/proxy/hls/init.mp4?d=${enc}${refQuery}${keyQuery}"`;
                    } else if (absUri.includes('.key')) {
                      return `URI="${proxyBase}/proxy/hls/key.bin?d=${enc}${refQuery}${keyQuery}"`;
                    }
                    return `URI="${proxyBase}/proxy/hls/seg.ts?d=${enc}${refQuery}${keyQuery}"`;
                  } catch {
                    return `URI="${rawUri}"`;
                  }
                });
              }
              return line;
            }

            const isSubPlaylist = expectVariantPlaylist;
            expectVariantPlaylist = false;

            // Normal line (sub-playlist or segment chunk URL)
            try {
              const absUrl = new URL(trimmed, finalTargetUrl).toString();
              const enc = Buffer.from(absUrl, 'utf8').toString('base64url');

              // Sub-playlists must always be proxied with .m3u8 extension (even when upstream URL is extensionless)
              if (isSubPlaylist || absUrl.includes('.m3u8')) {
                return `${proxyBase}/proxy/hls/stream.m3u8?d=${enc}${refQuery}${keyQuery}`;
              }

              // Route media segments through the multi-connection accelerator proxy
              const segExt = absUrl.includes('.m4s') ? 'seg.m4s' : 'seg.ts';
              return `${proxyBase}/proxy/hls/${segExt}?d=${enc}${refQuery}${keyQuery}`;
            } catch {
              return line;
            }
          })
          .join('\n');

        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
          'Cache-Control': 'no-cache',
        });
        return res.end(rewritten);
      }

      // Fix spoofed image/text content-types (e.g. image/png on SlowCloud, text/html on WarmSquare)
      if (
        !contentType ||
        contentType.includes('image') ||
        contentType.includes('octet-stream') ||
        contentType.includes('text/')
      ) {
        contentType = targetUrl.includes('.ts') ? 'video/mp2t' : 'video/mp4';
      }

      // Stream media segment directly from upstream if not in accelerator cache
      const resHeaders: Record<string, string | number> = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
        'Content-Type': contentType,
      };

      const cl = upstreamRes.headers['content-length'];
      if (cl) resHeaders['Content-Length'] = cl;
      const cr = upstreamRes.headers['content-range'];
      if (cr) resHeaders['Content-Range'] = cr;
      const ar = upstreamRes.headers['accept-ranges'];
      if (ar) resHeaders['Accept-Ranges'] = ar;

      res.writeHead(upstreamRes.status, resHeaders);

      // Data stall watchdog: terminate dead/hanging sockets after 10s of inactivity
      let stallTimer = setTimeout(() => {
        console.warn(`[HLS Segment Stall] Upstream stalled for >10s on ${targetUrl}`);
        upstreamRes.stream.destroy();
        res.destroy();
      }, 10000);

      upstreamRes.stream.on('data', () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          console.warn(`[HLS Segment Stall] Upstream stalled for >10s on ${targetUrl}`);
          upstreamRes.stream.destroy();
          res.destroy();
        }, 10000);
      });

      res.on('close', () => {
        clearTimeout(stallTimer);
        upstreamRes.stream.destroy();
      });

      upstreamRes.stream.on('error', (err) => {
        clearTimeout(stallTimer);
        console.error(`[HLS Segment Error] ${err?.message || err}`);
      });

      upstreamRes.stream.on('end', () => {
        clearTimeout(stallTimer);
      });

      upstreamRes.stream.pipe(res);
      return;
    } catch (err: any) {
      console.error('[HLS Proxy Error]', err);
      res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
      return res.end('Proxy Error');
    }
  }

  // Stremio Stream request: /stream/:type/:id.json
  const streamMatch = /^\/stream\/(movie|series)\/([^/]+)\.json$/i.exec(normalizedPath);
  if (streamMatch) {
    const type = streamMatch[1].toLowerCase() as 'movie' | 'series';
    const rawId = decodeURIComponent(streamMatch[2]);

    try {
      console.log(`[Stream Request] Provider: ${providerFilter}, Raw: ${rawMode}, Type: ${type}, ID: ${rawId}`);
      const baseUrl = resolveBaseUrl(req);

      const target = parseStremioId(type, rawId);
      const streams = await providerManager.getStreams(target, baseUrl, ACCESS_KEY, providerFilter, { rawMode });
      console.log(`[Stream Response] Returning total ${streams.length} stream(s) for ${rawId} (Provider: ${providerFilter}, Raw: ${rawMode})`);
      return sendJson(res, 200, { streams });
    } catch (err: any) {
      console.error(`[Stream Error] ${rawId} (${providerFilter}):`, err);
      return sendJson(res, 200, { streams: [] });
    }
  }

  // 404
  sendJson(res, 404, { error: 'Not Found' });
});

// Prevent Node 20 default 5-minute requestTimeout from dropping long video streams
server.requestTimeout = 0;
server.headersTimeout = 60000;

server.listen(PORT, '0.0.0.0', () => {
  const keyPrefix = ACCESS_KEY ? `/${ACCESS_KEY}` : '';
  console.log(`====================================================`);
  console.log(`🚀 Movy Modular Stremio Addon Server running on port ${PORT}`);
  console.log(`⚡ Individual Stremio Tabs (Independent & Parallel):`);
  console.log(`   - Movy:       http://localhost:${PORT}${keyPrefix}/movy/manifest.json`);
  console.log(`   - Hexa (4K):  http://localhost:${PORT}${keyPrefix}/hexa/manifest.json`);
  console.log(`   - MovieBox:   http://localhost:${PORT}${keyPrefix}/moviebox/manifest.json`);
  console.log(`   - Rivestream: http://localhost:${PORT}${keyPrefix}/rivestream/manifest.json`);
  console.log(`🧩 AIOStreams Custom Addon (Raw Mode -> Multibyte Proxy):`);
  console.log(`   - Movy Raw:   http://127.0.0.1:${PORT}${keyPrefix}/raw/movy/manifest.json`);
  console.log(`   - All Raw:    http://127.0.0.1:${PORT}${keyPrefix}/raw/manifest.json`);
  console.log(`⚡ Combined Addon (All Providers in one tab):`);
  console.log(`   - All-in-One: http://localhost:${PORT}${keyPrefix}/manifest.json`);
  console.log(`📊 Diagnostics Dashboard & Stream Prober:`);
  console.log(`   - Web / JSON: http://localhost:${PORT}${keyPrefix}/debug`);
  console.log(`⚡ HLS Multi-Stream Accelerator: Active`);
  if (PUBLIC_BASE_URL) {
    console.log(`🌐 Public Base URL: ${PUBLIC_BASE_URL}`);
  }
  if (ACCESS_KEY) {
    console.log(`🔒 Secret Access Token: Enabled`);
  } else {
    console.log(`🔓 Secret Access Token: Disabled (Public mode)`);
  }
  console.log(`🔗 Ready to connect into Stremio / AIOStreams`);
  console.log(`====================================================`);
});
