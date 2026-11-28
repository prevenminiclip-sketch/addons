import * as assert from 'assert';
import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { createProxyServer } from './server';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function httpRequest(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      urlStr,
      { method: options.method || 'GET', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function runTests() {
  // Deterministic 1.5 MB test video payload
  const FILE_SIZE = 1536 * 1024;
  const payload = crypto.randomBytes(FILE_SIZE);
  const fullHash = sha256(payload);

  // Deterministic HLS segment payloads
  const seg0 = crypto.randomBytes(64 * 1024);
  const seg1 = crypto.randomBytes(64 * 1024);
  const seg2 = crypto.randomBytes(64 * 1024);

  let activeOriginConns = 0;
  let peakOriginConns = 0;
  let throttle429Remaining = 0;
  let lastAuthSeen: string | undefined;
  let lastRefererSeen: string | undefined;

  // Mock origin server simulating Premiumize, Easynews (redirects + auth + 429), and Movy (HLS)
  const originServer = http.createServer((req, res) => {
    const url = req.url || '/';

    if (url === '/redirect-easynews/movie.mkv') {
      lastAuthSeen = req.headers['authorization'];
      res.writeHead(302, {
        Location: '/storage/movie.mkv',
        'Set-Cookie': 'en_session=abc123; Path=/',
      });
      return res.end();
    }

    if (url === '/storage/movie.mkv' || url === '/throttled/movie.mkv') {
      if (url === '/storage/movie.mkv') {
        lastAuthSeen = req.headers['authorization'];
      }

      if (url === '/throttled/movie.mkv' && throttle429Remaining > 0 && req.headers['range'] !== 'bytes=0-0') {
        throttle429Remaining--;
        res.writeHead(429, { 'Content-Type': 'text/plain' });
        return res.end('Too Many Requests');
      }

      const range = req.headers['range'];
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'video/x-matroska',
          'Content-Length': FILE_SIZE,
          'Accept-Ranges': 'bytes',
          ETag: '"test-etag-1"',
        });
        return res.end();
      }

      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(range);
        if (!m) {
          res.writeHead(416, { 'Content-Range': `bytes */${FILE_SIZE}` });
          return res.end();
        }
        const start = parseInt(m[1], 10);
        const end = m[2] ? Math.min(parseInt(m[2], 10), FILE_SIZE - 1) : FILE_SIZE - 1;
        const slice = payload.subarray(start, end + 1);

        activeOriginConns++;
        if (activeOriginConns > peakOriginConns) peakOriginConns = activeOriginConns;

        // Add tiny artificial latency (35ms) on real chunks so parallel connections genuinely overlap!
        const delayMs = slice.byteLength > 1 ? 35 : 2;
        setTimeout(() => {
          res.writeHead(206, {
            'Content-Type': 'video/x-matroska',
            'Content-Length': slice.byteLength,
            'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}`,
            'Accept-Ranges': 'bytes',
            ETag: '"test-etag-1"',
          });
          res.end(slice, () => {
            activeOriginConns = Math.max(0, activeOriginConns - 1);
          });
        }, delayMs);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': FILE_SIZE,
        'Accept-Ranges': 'bytes',
      });
      return res.end(payload);
    }

    // Mock HLS master + media playlists + segments (Movy style)
    if (url === '/hls/master.m3u8') {
      lastRefererSeen = req.headers['referer'] as string | undefined;
      const body = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=3840x2160,AUDIO="aud"',
        'media.m3u8',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }

    if (url === '/hls/media.m3u8' || url === '/hls/audio.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXTINF:6.0,',
        'seg0.ts',
        '#EXTINF:6.0,',
        'seg1.ts',
        '#EXTINF:6.0,',
        'seg2.ts',
        '#EXT-X-ENDLIST',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }

    if (url === '/hls/seg0.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg0.byteLength });
      return res.end(seg0);
    }
    if (url === '/hls/seg1.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg1.byteLength });
      return res.end(seg1);
    }
    if (url === '/hls/seg2.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg2.byteLength });
      return res.end(seg2);
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((r) => originServer.listen(0, '127.0.0.1', r));
  const originPort = (originServer.address() as AddressInfo).port;
  const originBase = `http://127.0.0.1:${originPort}`;

  const API_PASS = 'super-secret-pass';
  const { server: proxyServer, byteRange } = createProxyServer({
    port: 0,
    apiPassword: API_PASS,
    publicIp: '203.0.113.42',
    concurrency: 4,
    maxHostConcurrency: 6,
    chunkSizeBytes: 256 * 1024,       // 256 KB chunks for fast deterministic tests
    prefetchAheadChunks: 4,
    smallRangeThresholdBytes: 64 * 1024, // 64 KB small-range threshold
    maxRamBytes: 1024 * 1024,         // 1 MB RAM cap to exercise LRU eviction!
  });

  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', r));
  const proxyPort = (proxyServer.address() as AddressInfo).port;
  const proxyBase = `http://127.0.0.1:${proxyPort}`;

  try {
    console.log('1) Testing /health and /proxy/ip auth...');
    const health = await httpRequest(`${proxyBase}/health`);
    assert.strictEqual(health.status, 200);
    assert.strictEqual(JSON.parse(health.body.toString()).mediaflowCompatible, true);

    const ipUnauth = await httpRequest(`${proxyBase}/proxy/ip?api_password=wrong`);
    assert.strictEqual(ipUnauth.status, 401);

    const ipOk = await httpRequest(`${proxyBase}/proxy/ip?api_password=${API_PASS}`);
    assert.strictEqual(ipOk.status, 200);
    assert.strictEqual(JSON.parse(ipOk.body.toString()).ip, '203.0.113.42');

    console.log('2) Testing MediaFlow POST /generate_urls (encrypted + unencrypted + Movy unwrap)...');
    const movyWrappedUrl = `https://movy.example.duckdns.org/proxy/hls/stream.m3u8?d=${Buffer.from(
      `${originBase}/hls/master.m3u8`
    ).toString('base64url')}&ref=${Buffer.from('https://www.movy.sx/').toString('base64url')}`;

    const genEncRes = await httpRequest(`${proxyBase}/generate_urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        urls: [
          {
            endpoint: '/proxy/stream',
            filename: 'Inception.2010.2160p.mkv',
            destination_url: `${originBase}/redirect-easynews/movie.mkv`,
            request_headers: { Authorization: 'Basic dXNlcjpwYXNz' },
          },
          {
            endpoint: '/proxy/stream',
            filename: 'Inception.2010.2160p.m3u8',
            destination_url: movyWrappedUrl,
          },
        ],
      }),
    });
    assert.strictEqual(genEncRes.status, 200);
    const encUrls = JSON.parse(genEncRes.body.toString()).urls as string[];
    assert.strictEqual(encUrls.length, 2);
    assert.ok(encUrls[0].includes('/proxy/stream/Inception.2010.2160p.mkv?token='), encUrls[0]);
    assert.ok(encUrls[1].includes('/proxy/hls/manifest.m3u8?token='), encUrls[1]);

    // Also test unencrypted AIOStreams mode (api_password inside query_params)
    const genPlainRes = await httpRequest(`${proxyBase}/generate_urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        urls: [
          {
            endpoint: '/proxy/stream',
            filename: 'Movie.mp4',
            query_params: { api_password: API_PASS },
            destination_url: `${originBase}/storage/movie.mkv`,
          },
        ],
      }),
    });
    assert.strictEqual(genPlainRes.status, 200);
    const plainUrls = JSON.parse(genPlainRes.body.toString()).urls as string[];
    assert.ok(plainUrls[0].includes('api_password=super-secret-pass'), plainUrls[0]);

    console.log('3) Testing HEAD + Small-Range Fast-Path (MKV header + suffix Cues)...');
    const headRes = await httpRequest(encUrls[0], { method: 'HEAD' });
    assert.strictEqual(headRes.status, 200);
    assert.strictEqual(parseInt(String(headRes.headers['content-length']), 10), FILE_SIZE);
    assert.strictEqual(headRes.headers['accept-ranges'], 'bytes');
    assert.strictEqual(lastAuthSeen, 'Basic dXNlcjpwYXNz', 'Authorization header preserved across same-domain redirect');

    const headerProbe = await httpRequest(encUrls[0], { headers: { Range: 'bytes=0-4095' } });
    assert.strictEqual(headerProbe.status, 206);
    assert.strictEqual(headerProbe.body.byteLength, 4096);
    assert.strictEqual(sha256(headerProbe.body), sha256(payload.subarray(0, 4096)));

    const cuesProbe = await httpRequest(encUrls[0], { headers: { Range: 'bytes=-4096' } });
    assert.strictEqual(cuesProbe.status, 206);
    assert.strictEqual(cuesProbe.body.byteLength, 4096);
    assert.strictEqual(sha256(cuesProbe.body), sha256(payload.subarray(FILE_SIZE - 4096)));

    console.log('4) Testing Multi-Connection Parallel Byte-Range full stream + RAM cap...');
    peakOriginConns = 0;
    const fullRes = await httpRequest(encUrls[0]);
    assert.strictEqual(fullRes.status, 200);
    assert.strictEqual(fullRes.body.byteLength, FILE_SIZE);
    assert.strictEqual(sha256(fullRes.body), fullHash, 'Full multi-range stream SHA-256 mismatch!');
    assert.ok(peakOriginConns >= 2, `Expected parallel connections >= 2, got ${peakOriginConns}`);

    const metricsAfterFull = byteRange.getMetrics();
    assert.ok(
      metricsAfterFull.cacheUsedBytes <= 1024 * 1024,
      `RAM cap violated: ${metricsAfterFull.cacheUsedBytes} > 1048576`
    );
    assert.ok(metricsAfterFull.cacheEvictions > 0, 'Expected LRU cache evictions under 1 MB RAM cap');
    console.log(
      `   -> Peak parallel origin connections: ${peakOriginConns}x | Cache used: ${Math.round(
        metricsAfterFull.cacheUsedBytes / 1024
      )} KB / 1024 KB | Evictions: ${metricsAfterFull.cacheEvictions}`
    );

    console.log('5) Testing mid-file seek (Range: bytes=300000-) & instant cache hits...');
    const seekStart = 300000;
    const seekRes = await httpRequest(encUrls[0], { headers: { Range: `bytes=${seekStart}-` } });
    assert.strictEqual(seekRes.status, 206);
    assert.strictEqual(
      seekRes.headers['content-range'],
      `bytes ${seekStart}-${FILE_SIZE - 1}/${FILE_SIZE}`
    );
    assert.strictEqual(seekRes.body.byteLength, FILE_SIZE - seekStart);
    assert.strictEqual(sha256(seekRes.body), sha256(payload.subarray(seekStart)));

    console.log('6) Testing Adaptive Concurrency Backoff on HTTP 429 (Easynews protection)...');
    throttle429Remaining = 2;
    const throttledGen = await httpRequest(`${proxyBase}/generate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        destination_url: `${originBase}/throttled/movie.mkv`,
        filename: 'Easynews.4K.mkv',
      }),
    });
    const throttledUrl = JSON.parse(throttledGen.body.toString()).url as string;
    const throttledRes = await httpRequest(throttledUrl);
    assert.strictEqual(throttledRes.status, 200);
    assert.strictEqual(sha256(throttledRes.body), fullHash, 'Throttled stream SHA-256 mismatch!');
    const hostSnap = byteRange.getMetrics().hostConcurrency['127.0.0.1'];
    assert.ok(hostSnap && hostSnap.backoffs >= 1, 'Expected adaptive backoff counter >= 1');
    console.log(`   -> Adaptive backoff triggered (${hostSnap.backoffs}x), stream completed 100% intact!`);

    console.log('7) Testing Movy unwrapped HLS playlist rewriting & multi-segment prefetching...');
    const masterRes = await httpRequest(encUrls[1]);
    assert.strictEqual(masterRes.status, 200);
    assert.strictEqual(lastRefererSeen, 'https://www.movy.sx/', 'Unwrapped Movy Referer preserved');
    const masterText = masterRes.body.toString('utf8');
    assert.ok(masterText.includes('/proxy/hls/stream.m3u8?token='), 'Master playlist URLs rewritten');

    // Follow rewritten media playlist URL
    const mediaLine = masterText
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('http'));
    assert.ok(mediaLine, 'Missing rewritten media playlist URL');
    const mediaRes = await httpRequest(mediaLine!);
    assert.strictEqual(mediaRes.status, 200);
    const mediaText = mediaRes.body.toString('utf8');
    const segUrls = mediaText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('http'));
    assert.strictEqual(segUrls.length, 3);

    const fetchedSeg0 = await httpRequest(segUrls[0]);
    assert.strictEqual(fetchedSeg0.status, 200);
    assert.strictEqual(sha256(fetchedSeg0.body), sha256(seg0));

    // Give background HLS prefetcher a moment, then fetch seg1 & seg2
    await new Promise((r) => setTimeout(r, 80));
    const fetchedSeg1 = await httpRequest(segUrls[1]);
    assert.strictEqual(sha256(fetchedSeg1.body), sha256(seg1));
    const fetchedSeg2 = await httpRequest(segUrls[2]);
    assert.strictEqual(sha256(fetchedSeg2.body), sha256(seg2));

    console.log('8) Testing /status HTML dashboard & /metrics JSON...');
    const statusHtml = await httpRequest(`${proxyBase}/status`);
    assert.strictEqual(statusHtml.status, 200);
    assert.ok(statusHtml.body.toString('utf8').includes('Multibyte Proxy'));

    const metricsJson = await httpRequest(`${proxyBase}/metrics`);
    assert.strictEqual(metricsJson.status, 200);
    const parsedMetrics = JSON.parse(metricsJson.body.toString('utf8'));
    assert.strictEqual(parsedMetrics.byteRange.activeStreams.length, 0, 'No leaked active streams');

    console.log('\n✅ ALL 8 MULTIBYTE PROXY INTEGRATION TESTS PASSED!');
  } finally {
    proxyServer.close();
    originServer.close();
  }
}

runTests().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});
