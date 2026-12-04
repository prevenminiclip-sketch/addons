import * as http from 'http';
import { URL } from 'url';
import { loadConfig, ProxyConfig } from './config';
import { verifyPassword } from './crypto';
import { ByteRangeAccelerator } from './byte-range-accelerator';
import { HlsAccelerator } from './hls-accelerator';
import { DashAccelerator } from './dash-accelerator';
import {
  buildGeneratedProxyUrl,
  GenerateUrlsRequestBody,
  getRequestBaseUrl,
  isLikelyDashUrl,
  isLikelyHlsUrl,
  resolveIncomingProxyRequest,
  resolvePublicIp,
} from './mediaflow';
import { renderStatusHtml } from './dashboard';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, ETag',
  'Access-Control-Allow-Private-Network': 'true',
};

function sendJson(res: http.ServerResponse, status: number, data: any) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res: http.ServerResponse, status: number, html: string) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        return reject(new Error('Request body too large'));
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

export function createProxyServer(customConfig?: Partial<ProxyConfig>) {
  const config: ProxyConfig = { ...loadConfig(), ...(customConfig || {}) };
  const byteRange = new ByteRangeAccelerator(config);
  const hls = new HlsAccelerator(config);
  const dash = new DashAccelerator(config);
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      return res.end();
    }

    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

    try {
      // 1. Health check (used by Docker / Portainer)
      if (pathname === '/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'multibyte-proxy',
          version: '1.0.0',
          mediaflowCompatible: true,
          profile: {
            concurrency: config.concurrency,
            chunkSizeMb: Math.round(config.chunkSizeBytes / (1024 * 1024)),
            maxRamMb: Math.round(config.maxRamBytes / (1024 * 1024)),
            prefetchAheadChunks: config.prefetchAheadChunks,
          },
          authenticated: !!config.apiPassword,
        });
      }

      // 2. Live Status Dashboard & JSON Metrics
      if (pathname === '/' || pathname === '/status' || pathname === '/proxy/status') {
        const uptimeSec = Math.floor((Date.now() - startedAt) / 1000);
        const wantsJson =
          parsedUrl.searchParams.get('format') === 'json' ||
          req.headers['accept']?.includes('application/json');
        if (wantsJson) {
          return sendJson(res, 200, {
            uptimeSec,
            byteRange: byteRange.getMetrics(),
            hls: hls.getMetrics(),
            dash: dash.getMetrics(),
          });
        }
        return sendHtml(
          res,
          200,
          renderStatusHtml(
            config,
            byteRange.getMetrics(),
            hls.getMetrics(),
            dash.getMetrics(),
            uptimeSec
          )
        );
      }

      if (pathname === '/metrics' || pathname === '/proxy/metrics') {
        const uptimeSec = Math.floor((Date.now() - startedAt) / 1000);
        return sendJson(res, 200, {
          uptimeSec,
          config: {
            concurrency: config.concurrency,
            maxHostConcurrency: config.maxHostConcurrency,
            chunkSizeBytes: config.chunkSizeBytes,
            prefetchAheadChunks: config.prefetchAheadChunks,
            maxRamBytes: config.maxRamBytes,
          },
          byteRange: byteRange.getMetrics(),
          hls: hls.getMetrics(),
          dash: dash.getMetrics(),
        });
      }

      // 3. MediaFlow API: GET /proxy/ip?api_password=...
      if (pathname === '/proxy/ip' && (req.method === 'GET' || req.method === 'HEAD')) {
        const providedPass =
          parsedUrl.searchParams.get('api_password') ||
          (req.headers['x-api-password'] as string | undefined) ||
          '';
        if (!verifyPassword(providedPass, config.apiPassword)) {
          return sendJson(res, 401, { error: 'Unauthorized: invalid api_password' });
        }
        const ip = await resolvePublicIp(config);
        return sendJson(res, 200, { ip });
      }

      // 4. MediaFlow API: POST /generate_urls (batch) & /generate_url (single)
      if (
        (pathname === '/generate_urls' ||
          pathname === '/generate_url' ||
          pathname === '/generate_encrypted_or_encoded_url') &&
        req.method === 'POST'
      ) {
        const body = (await readJsonBody(req)) as GenerateUrlsRequestBody;
        const rootPass = body.api_password;
        const firstItemPass = body.urls?.[0]?.query_params?.api_password || body.query_params?.api_password;
        const queryPass = parsedUrl.searchParams.get('api_password') || undefined;
        const candidatePass = rootPass || firstItemPass || queryPass;

        if (!verifyPassword(candidatePass, config.apiPassword)) {
          return sendJson(res, 401, { error: 'Unauthorized: invalid api_password' });
        }

        const baseProxyUrl = (body.mediaflow_proxy_url || getRequestBaseUrl(req, config)).replace(
          /\/+$/,
          ''
        );
        // Encrypt whenever root api_password is provided (AIOStreams' encrypted MediaFlow mode)
        const shouldEncrypt = Boolean(rootPass || body.expiration || body.ip);

        if (pathname === '/generate_urls') {
          if (!Array.isArray(body.urls)) {
            return sendJson(res, 400, { error: 'Missing required urls array' });
          }
          const urls = body.urls.map((item) =>
            buildGeneratedProxyUrl(item, baseProxyUrl, config, {
              encrypt: shouldEncrypt,
              apiPassword: rootPass || item.query_params?.api_password || config.apiPassword,
              expiration: body.expiration,
              ip: body.ip,
            })
          );
          return sendJson(res, 200, { urls });
        }

        // Single URL generation
        if (!body.destination_url) {
          return sendJson(res, 400, { error: 'Missing required destination_url' });
        }
        const generated = buildGeneratedProxyUrl(
          {
            destination_url: body.destination_url,
            endpoint: body.endpoint,
            filename: body.filename,
            query_params: body.query_params,
            request_headers: body.request_headers,
            response_headers: body.response_headers,
          },
          baseProxyUrl,
          config,
          {
            encrypt: shouldEncrypt,
            apiPassword: rootPass || body.query_params?.api_password || config.apiPassword,
            expiration: body.expiration,
            ip: body.ip,
          }
        );
        return sendJson(res, 200, { url: generated });
      }

      // 5. HLS Accelerator Proxy Endpoint: /proxy/hls/...
      if (pathname.startsWith('/proxy/hls')) {
        const resolved = resolveIncomingProxyRequest(req, parsedUrl, config);
        if (!resolved.ok) {
          return sendJson(res, resolved.status, { error: resolved.error });
        }
        const proxyBase = getRequestBaseUrl(req, config);
        await hls.handleHlsRequest(
          req,
          res,
          resolved.data.destinationUrl,
          resolved.data.requestHeaders,
          proxyBase,
          resolved.data.authenticatedByToken,
          resolved.data.filename
        );
        return;
      }

      // 5b. MPEG-DASH (.mpd) Manifest Rewriter & Segment Proxy: /proxy/dash/... or /proxy/mpd/...
      if (pathname.startsWith('/proxy/dash/b/')) {
        await dash.handleSegmentRequest(req, res, parsedUrl);
        return;
      }
      if (pathname.startsWith('/proxy/dash') || pathname.startsWith('/proxy/mpd')) {
        const resolved = resolveIncomingProxyRequest(req, parsedUrl, config);
        if (!resolved.ok) {
          return sendJson(res, resolved.status, { error: resolved.error });
        }
        const proxyBase = getRequestBaseUrl(req, config);
        await dash.handleManifestRequest(
          req,
          res,
          resolved.data.destinationUrl,
          resolved.data.requestHeaders,
          proxyBase,
          resolved.data.filename
        );
        return;
      }

      // 6. Multi-Connection Byte-Range Stream Endpoint: /proxy/stream[/:filename]
      if (pathname === '/proxy/stream' || pathname.startsWith('/proxy/stream/')) {
        const resolved = resolveIncomingProxyRequest(req, parsedUrl, config);
        if (!resolved.ok) {
          return sendJson(res, resolved.status, { error: resolved.error });
        }

        const { destinationUrl, requestHeaders, responseHeaders, filename, authenticatedByToken } =
          resolved.data;

        // Static HLS / DASH detection -> delegate immediately
        if (isLikelyHlsUrl(destinationUrl)) {
          const proxyBase = getRequestBaseUrl(req, config);
          await hls.handleHlsRequest(
            req,
            res,
            destinationUrl,
            requestHeaders,
            proxyBase,
            authenticatedByToken,
            filename
          );
          return;
        }
        if (isLikelyDashUrl(destinationUrl)) {
          const proxyBase = getRequestBaseUrl(req, config);
          await dash.handleManifestRequest(
            req,
            res,
            destinationUrl,
            requestHeaders,
            proxyBase,
            filename
          );
          return;
        }

        const outcome = await byteRange.handleStreamRequest(
          req,
          res,
          destinationUrl,
          requestHeaders,
          responseHeaders,
          filename
        );

        // Dynamic HLS / DASH detection (e.g. URL had no extension but upstream returned mpegurl or dash+xml)
        if (outcome === 'DELEGATE_HLS') {
          const proxyBase = getRequestBaseUrl(req, config);
          await hls.handleHlsRequest(
            req,
            res,
            destinationUrl,
            requestHeaders,
            proxyBase,
            authenticatedByToken,
            filename
          );
        } else if (outcome === 'DELEGATE_DASH') {
          const proxyBase = getRequestBaseUrl(req, config);
          await dash.handleManifestRequest(
            req,
            res,
            destinationUrl,
            requestHeaders,
            proxyBase,
            filename
          );
        }
        return;
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err: any) {
      console.error(`[Multibyte Proxy Error] ${req.method} ${pathname}:`, err?.message || err);
      if (!res.headersSent) {
        return sendJson(res, 500, { error: err?.message || 'Internal Proxy Error' });
      }
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Disable Node's default 5-minute request timeout so multi-hour 4K movies never drop!
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;

  return { server, config, byteRange, hls, dash };
}

if (require.main === module) {
  const { server, config } = createProxyServer();
  server.listen(config.port, '0.0.0.0', () => {
    console.log(`====================================================`);
    console.log(`⚡ Multibyte Proxy (MediaFlow-Compatible) running on port ${config.port}`);
    console.log(
      `🚀 Byte-Range Engine: ${config.concurrency} parallel connections | ${Math.round(config.chunkSizeBytes / (1024 * 1024))} MB chunks | ${Math.round(config.maxRamBytes / (1024 * 1024))} MB RAM cap`
    );
    console.log(`🎬 HLS Accelerator:   ${config.hlsPrefetchAhead} segments ahead (Movy / M3U8)`);
    console.log(`📊 Live Dashboard:    http://localhost:${config.port}/status`);
    console.log(
      `🔒 API Password:      ${config.apiPassword ? 'Enabled' : 'Disabled (Open mode)'}`
    );
    console.log(
      `🔗 AIOStreams Proxy:  Select MediaFlow -> Public HTTPS URL (${config.publicUrl || 'https://proxy.<DOMAIN>'})`
    );
    console.log(`====================================================`);
  });
}
