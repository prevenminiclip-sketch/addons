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

  // Deterministic HLS segment payloads & extra format fixtures (fMP4, AES-128 key, WebVTT, DASH WebM)
  const seg0 = crypto.randomBytes(64 * 1024);
  const seg1 = crypto.randomBytes(64 * 1024);
  const seg2 = crypto.randomBytes(64 * 1024);
  const fmp4Init = crypto.randomBytes(16 * 1024);
  const fmp4Seg = crypto.randomBytes(48 * 1024);
  const aesKey = crypto.randomBytes(16);
  const vttBody = Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello Stremio!\n', 'utf8');
  const dashInitWebm = crypto.randomBytes(12 * 1024);
  const dashChunkWebm = crypto.randomBytes(40 * 1024);
  let expiringTokenVersion = 1;
  let expiringRedirectCalls = 0;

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

    // Mock dedicated HLS playlist for Range: bytes=0- (mpv/ExoPlayer/Stremio Desktop) cache & prefetch test
    if (url === '/hls-range/master.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
        'media.m3u8',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }
    if (url === '/hls-range/media.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXTINF:6.0,',
        'rseg0.ts',
        '#EXTINF:6.0,',
        'rseg1.ts',
        '#EXTINF:6.0,',
        'rseg2.ts',
        '#EXT-X-ENDLIST',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }
    if (url === '/hls-range/rseg0.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg0.byteLength });
      return res.end(seg0);
    }
    if (url === '/hls-range/rseg1.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg1.byteLength });
      return res.end(seg1);
    }
    if (url === '/hls-range/rseg2.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': seg2.byteLength });
      return res.end(seg2);
    }

    // Mock WarmSquare Phoenix-style master playlist with extensionless #EXT-X-STREAM-INF variant URLs
    if (url === '/res/phoenix_master.m3u8?s=sig1') {
      const body = [
        '#EXTM3U',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-STREAM-INF:BANDWIDTH=5489410,RESOLUTION=1920x1080',
        '/res/s/extensionless_1080_variant?s=sig2',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }

    if (url === '/res/s/extensionless_1080_variant?s=sig2') {
      // Ensure no duplicate Referer/Origin headers arrived
      assert.ok(!String(req.headers['referer'] || '').includes(','), 'Duplicate Referer header detected');
      assert.ok(!String(req.headers['origin'] || '').includes(','), 'Duplicate Origin header detected');
      const body = [
        '#EXTM3U',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:5.005,',
        '/r6/s/root_relative_chunk0',
        '#EXT-X-ENDLIST',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }

    if (url === '/r6/s/root_relative_chunk0') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8', 'Content-Length': seg0.byteLength });
      return res.end(seg0);
    }

    // Mock fMP4/CMAF + AES-128 + WebVTT Subtitles + #EXT-X-BYTERANGE HLS
    if (url === '/cmaf/master.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="/cmaf/subs_en"',
        '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,SUBTITLES="subs"',
        '/cmaf/video_4k',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }
    if (url === '/cmaf/subs_en') {
      const body = ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10.0,', '/cmaf/en.vtt', '#EXT-X-ENDLIST'].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }
    if (url === '/cmaf/en.vtt') {
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Content-Length': vttBody.byteLength });
      return res.end(vttBody);
    }
    if (url === '/cmaf/video_4k') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-KEY:METHOD=AES-128,URI="/cmaf/get-decryption-token?id=99"',
        '#EXT-X-MAP:URI="/cmaf/header_blob"',
        '#EXTINF:6.0,',
        '#EXT-X-BYTERANGE:49152@0',
        '/cmaf/chunk1.m4s',
        '#EXT-X-ENDLIST',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }
    if (url === '/cmaf/get-decryption-token?id=99') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': aesKey.byteLength });
      return res.end(aesKey);
    }
    if (url === '/cmaf/header_blob') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fmp4Init.byteLength });
      return res.end(fmp4Init);
    }
    if (url === '/cmaf/chunk1.m4s') {
      const range = req.headers['range'];
      if (range) {
        const m = /^bytes=(\d+)-(\d+)$/i.exec(range);
        if (m) {
          const s = parseInt(m[1], 10);
          const e = Math.min(parseInt(m[2], 10), fmp4Seg.byteLength - 1);
          const slice = fmp4Seg.subarray(s, e + 1);
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Length': slice.byteLength,
            'Content-Range': `bytes ${s}-${e}/${fmp4Seg.byteLength}`,
            'Accept-Ranges': 'bytes',
          });
          return res.end(slice);
        }
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fmp4Seg.byteLength });
      return res.end(fmp4Seg);
    }

    // Mock WarmSquare Nashville-style MPEG-DASH (.mpd) with root-relative <BaseURL>
    if (url === '/fine/nashville.mpd?s=sig1') {
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">',
        '  <BaseURL>/fine/p/token123/</BaseURL>',
        '  <Period id="0"><AdaptationSet contentType="video"><Representation mimeType="video/webm">',
        '    <SegmentTemplate initialization="6.5/init.webm?hc=abc" media="6.5/$Number$.webm?hc=abc" startNumber="1"/>',
        '  </Representation></AdaptationSet></Period>',
        '</MPD>',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'application/dash+xml' });
      return res.end(xml);
    }
    if (url === '/fine/p/token123/6.5/init.webm?hc=abc') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': dashInitWebm.byteLength });
      return res.end(dashInitWebm);
    }
    if (url === '/fine/p/token123/6.5/1.webm?hc=abc') {
      res.writeHead(200, { 'Content-Type': 'video/webm', 'Content-Length': dashChunkWebm.byteLength });
      return res.end(dashChunkWebm);
    }

    // Mock Non-Range 200 OK progressive stream (no Accept-Ranges support)
    if (url === '/no-range/video.mp4') {
      const small = payload.subarray(0, 128 * 1024);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': small.byteLength });
      return res.end(small);
    }

    // Mock Expiring Signed CDN Redirect (simulates Premiumize/Easynews token expiring mid-stream)
    if (url === '/expiring/movie.mp4') {
      expiringRedirectCalls++;
      res.writeHead(302, { Location: `/signed-cdn/v${expiringTokenVersion}/movie.mp4` });
      return res.end();
    }
    if (url.startsWith('/signed-cdn/v')) {
      const mVer = /^\/signed-cdn\/v(\d+)\/movie\.mp4$/.exec(url);
      const ver = mVer ? parseInt(mVer[1], 10) : 0;
      const range = req.headers['range'] || '';
      // Expire v1 on chunk >= 512KB so proxy must re-probe /expiring/movie.mp4 and get v2!
      if (ver === 1 && range.startsWith('bytes=524288-')) {
        expiringTokenVersion = 2;
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Signed URL expired');
      }
      const m = /^bytes=(\d+)-(\d*)$/i.exec(range);
      const start = m ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? Math.min(parseInt(m[2], 10), FILE_SIZE - 1) : FILE_SIZE - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'video/mp4',
        'Content-Length': slice.byteLength,
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}` } : {}),
        'Accept-Ranges': 'bytes',
      });
      return res.end(slice);
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((r) => originServer.listen(0, '127.0.0.1', r));
  const originPort = (originServer.address() as AddressInfo).port;
  const originBase = `http://127.0.0.1:${originPort}`;

  const API_PASS = 'super-secret-pass';
  const { server: proxyServer, byteRange, hls, dash } = createProxyServer({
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

    console.log('9) Testing WarmSquare-style extensionless #EXT-X-STREAM-INF variant playlists & root-relative segments...');
    const phoenixGen = await httpRequest(`${proxyBase}/generate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        destination_url: `${originBase}/res/phoenix_master.m3u8?s=sig1`,
        request_headers: {
          referer: 'https://www.movy.sx/',
          origin: 'https://www.movy.sx',
          'user-agent': 'Mozilla/5.0 Test',
        },
      }),
    });
    assert.strictEqual(phoenixGen.status, 200);
    const phoenixMasterUrl = JSON.parse(phoenixGen.body.toString()).url as string;
    const phoenixMasterRes = await httpRequest(phoenixMasterUrl);
    assert.strictEqual(phoenixMasterRes.status, 200);
    const phoenixMasterText = phoenixMasterRes.body.toString('utf8');
    const phoenixVariantUrl = phoenixMasterText
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('http'));
    assert.ok(
      phoenixVariantUrl && phoenixVariantUrl.includes('/proxy/hls/stream.m3u8?token='),
      `Extensionless variant must rewrite to stream.m3u8, got: ${phoenixVariantUrl}`
    );

    const phoenixVariantRes = await httpRequest(phoenixVariantUrl!);
    assert.strictEqual(phoenixVariantRes.status, 200);
    const phoenixVariantText = phoenixVariantRes.body.toString('utf8');
    assert.ok(
      !phoenixVariantText.includes('\n/r6/s/'),
      'Root-relative segment path /r6/s/... must be rewritten, never left raw!'
    );
    const phoenixSegUrl = phoenixVariantText
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('http'));
    assert.ok(phoenixSegUrl && phoenixSegUrl.includes('/proxy/hls/seg.ts?token='), phoenixSegUrl);

    const phoenixSegRes = await httpRequest(phoenixSegUrl!);
    assert.strictEqual(phoenixSegRes.status, 200);
    assert.strictEqual(phoenixSegRes.headers['content-type'], 'video/mp4', 'Spoofed text/html normalized to video MIME');
    assert.strictEqual(sha256(phoenixSegRes.body), sha256(seg0));

    // Also verify safety guard: hitting /proxy/hls/seg.ts with an extensionless playlist STILL rewrites it!
    const segPathVariantUrl = phoenixVariantUrl!.replace('/proxy/hls/stream.m3u8', '/proxy/hls/seg.ts');
    const guardedRes = await httpRequest(segPathVariantUrl);
    assert.strictEqual(guardedRes.status, 200);
    assert.ok(!guardedRes.body.toString('utf8').includes('\n/r6/s/'), 'Segment fast-path must never return raw playlist!');

    console.log('10) Testing HLS fMP4/CMAF + AES-128 Key + WebVTT Subtitles + #EXT-X-BYTERANGE...');
    const cmafGen = await httpRequest(`${proxyBase}/generate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        destination_url: `${originBase}/cmaf/master.m3u8`,
      }),
    });
    const cmafMasterRes = await httpRequest(JSON.parse(cmafGen.body.toString()).url);
    assert.strictEqual(cmafMasterRes.status, 200);
    const cmafMasterText = cmafMasterRes.body.toString('utf8');
    const subPlaylistMatch = cmafMasterText.match(/TYPE=SUBTITLES[^\n]*URI="([^"]+)"/);
    assert.ok(subPlaylistMatch && subPlaylistMatch[1].includes('/proxy/hls/stream.m3u8?token='), 'Extensionless subtitle playlist rewritten to stream.m3u8');
    const subPlRes = await httpRequest(subPlaylistMatch[1]);
    const vttUrl = subPlRes.body.toString('utf8').split('\n').map(l => l.trim()).find(l => l.startsWith('http'))!;
    assert.ok(vttUrl.includes('/proxy/hls/sub.vtt?token='), vttUrl);
    const vttRes = await httpRequest(vttUrl);
    assert.strictEqual(vttRes.status, 200);
    assert.ok(String(vttRes.headers['content-type']).includes('text/vtt'), `Expected text/vtt, got ${vttRes.headers['content-type']}`);
    assert.strictEqual(vttRes.body.toString('utf8'), vttBody.toString('utf8'));

    const cmafVideoPlUrl = cmafMasterText.split('\n').map(l => l.trim()).find(l => l.startsWith('http'))!;
    const cmafVideoPlRes = await httpRequest(cmafVideoPlUrl);
    const cmafVideoPlText = cmafVideoPlRes.body.toString('utf8');
    const keyUriMatch = cmafVideoPlText.match(/#EXT-X-KEY:[^\n]*URI="([^"]+)"/);
    const mapUriMatch = cmafVideoPlText.match(/#EXT-X-MAP:[^\n]*URI="([^"]+)"/);
    assert.ok(keyUriMatch && keyUriMatch[1].includes('/proxy/hls/key.bin?token='), 'Extensionless AES-128 key rewritten to key.bin');
    assert.ok(mapUriMatch && mapUriMatch[1].includes('/proxy/hls/init.mp4?token='), 'Extensionless fMP4 init map rewritten to init.mp4');
    const keyRes = await httpRequest(keyUriMatch[1]);
    assert.strictEqual(keyRes.status, 200);
    assert.strictEqual(keyRes.headers['content-type'], 'application/octet-stream');
    assert.strictEqual(sha256(keyRes.body), sha256(aesKey));
    const initRes = await httpRequest(mapUriMatch[1]);
    assert.strictEqual(initRes.status, 200);
    assert.strictEqual(sha256(initRes.body), sha256(fmp4Init));

    const m4sUrl = cmafVideoPlText.split('\n').map(l => l.trim()).find(l => l.startsWith('http'))!;
    assert.ok(m4sUrl.includes('/proxy/hls/seg.m4s?token='), m4sUrl);
    const byteRangeHlsRes = await httpRequest(m4sUrl, { headers: { Range: 'bytes=0-1023' } });
    assert.strictEqual(byteRangeHlsRes.status, 206);
    assert.strictEqual(sha256(byteRangeHlsRes.body), sha256(fmp4Seg.subarray(0, 1024)));

    console.log('11) Testing MPEG-DASH (.mpd) <BaseURL> rewriting & WebM segment proxying (Nashville style)...');
    const dashGen = await httpRequest(`${proxyBase}/generate_urls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        urls: [
          {
            endpoint: '/proxy/stream',
            filename: 'Show.S01E12.1080p-Movy-Nashville.mpd',
            destination_url: `${originBase}/fine/nashville.mpd?s=sig1`,
          },
        ],
      }),
    });
    assert.strictEqual(dashGen.status, 200);
    const dashManifestUrl = JSON.parse(dashGen.body.toString()).urls[0] as string;
    assert.ok(dashManifestUrl.includes('/proxy/dash/manifest.mpd?token='), dashManifestUrl);
    const dashMpdRes = await httpRequest(dashManifestUrl);
    assert.strictEqual(dashMpdRes.status, 200);
    assert.ok(String(dashMpdRes.headers['content-type']).includes('application/dash+xml'));
    const dashXml = dashMpdRes.body.toString('utf8');
    const baseUrlMatch = dashXml.match(/<BaseURL>([^<]+)<\/BaseURL>/);
    assert.ok(baseUrlMatch && baseUrlMatch[1].includes('/proxy/dash/b/'), `Expected rewritten BaseURL, got: ${dashXml}`);
    const dashInitRes = await httpRequest(`${baseUrlMatch[1]}6.5/init.webm?hc=abc`);
    assert.strictEqual(dashInitRes.status, 200);
    assert.strictEqual(dashInitRes.headers['content-type'], 'video/webm');
    assert.strictEqual(sha256(dashInitRes.body), sha256(dashInitWebm));
    const dashChunkRes = await httpRequest(`${baseUrlMatch[1]}6.5/1.webm?hc=abc`);
    assert.strictEqual(dashChunkRes.status, 200);
    assert.strictEqual(dashChunkRes.headers['content-type'], 'video/webm');
    assert.strictEqual(sha256(dashChunkRes.body), sha256(dashChunkWebm));

    console.log('12) Testing Non-Range 200 OK fallback & Mid-Stream Expired CDN Token re-probe...');
    const noRangeGen = await httpRequest(`${proxyBase}/generate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        destination_url: `${originBase}/no-range/video.mp4`,
        filename: 'NoRange.mp4',
      }),
    });
    const noRangeRes = await httpRequest(JSON.parse(noRangeGen.body.toString()).url);
    assert.strictEqual(noRangeRes.status, 200);
    assert.strictEqual(sha256(noRangeRes.body), sha256(payload.subarray(0, 128 * 1024)));

    const expiringGen = await httpRequest(`${proxyBase}/generate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        destination_url: `${originBase}/expiring/movie.mp4`,
        filename: 'ExpiringToken.mp4',
      }),
    });
    const expiringRes = await httpRequest(JSON.parse(expiringGen.body.toString()).url);
    assert.strictEqual(expiringRes.status, 200);
    assert.strictEqual(sha256(expiringRes.body), fullHash, 'Mid-stream token expiry recovery SHA-256 mismatch!');
    assert.ok(expiringRedirectCalls >= 2, `Expected re-probe redirect >= 2, got ${expiringRedirectCalls}`);
    console.log(`   -> Mid-stream 403 recovered seamlessly (${expiringRedirectCalls} redirect probes), 100% intact!`);

    console.log('13) Testing HLS Range: bytes=0- cache/prefetch, filename propagation & live /status HLS+DASH sessions...');
    const hlsRangeGen = await httpRequest(`${proxyBase}/generate_url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaflow_proxy_url: proxyBase,
        api_password: API_PASS,
        destination_url: `${originBase}/hls-range/master.m3u8`,
        filename: 'Movy.Range.Test.S01E01.1080p.m3u8',
      }),
    });
    assert.strictEqual(hlsRangeGen.status, 200);
    const hlsRangeMasterUrl = JSON.parse(hlsRangeGen.body.toString()).url as string;
    const hlsRangeMasterRes = await httpRequest(hlsRangeMasterUrl);
    assert.strictEqual(hlsRangeMasterRes.status, 200);
    const hlsRangeMediaUrl = hlsRangeMasterRes.body
      .toString('utf8')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('http'))!;
    const hlsRangeMediaRes = await httpRequest(hlsRangeMediaUrl);
    assert.strictEqual(hlsRangeMediaRes.status, 200);
    const hlsRangeSegUrls = hlsRangeMediaRes.body
      .toString('utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('http'));
    assert.strictEqual(hlsRangeSegUrls.length, 3);

    const hlsSnapBefore = hls.getMetrics();
    // Simulate mpv / Stremio Desktop / ExoPlayer sending Range: bytes=0- on every segment
    const rSeg0Res = await httpRequest(hlsRangeSegUrls[0], { headers: { Range: 'bytes=0-' } });
    assert.strictEqual(rSeg0Res.status, 206, 'Range: bytes=0- on HLS segment should return 206');
    assert.strictEqual(
      rSeg0Res.headers['content-range'],
      `bytes 0-${seg0.byteLength - 1}/${seg0.byteLength}`
    );
    assert.strictEqual(sha256(rSeg0Res.body), sha256(seg0));
    assert.strictEqual(
      hls.getMetrics().misses,
      hlsSnapBefore.misses + 1,
      'Range: bytes=0- must use HLS cache/prefetcher rather than bypassing it'
    );

    // Wait briefly for background prefetcher to cache rseg1 & rseg2, then request with Range: bytes=0-
    await new Promise((r) => setTimeout(r, 80));
    const rSeg1Res = await httpRequest(hlsRangeSegUrls[1], { headers: { Range: 'bytes=0-' } });
    assert.strictEqual(rSeg1Res.status, 206);
    assert.strictEqual(
      rSeg1Res.headers['content-range'],
      `bytes 0-${seg1.byteLength - 1}/${seg1.byteLength}`
    );
    assert.strictEqual(sha256(rSeg1Res.body), sha256(seg1));
    assert.ok(
      hls.getMetrics().hits >= hlsSnapBefore.hits + 1,
      'Prefetched segment with Range: bytes=0- must register a cache hit'
    );

    // Bounded sub-range against already-cached segment should also serve 206 slice from RAM
    const hitsBeforeSubRange = hls.getMetrics().hits;
    const rSeg1Partial = await httpRequest(hlsRangeSegUrls[1], { headers: { Range: 'bytes=0-1023' } });
    assert.strictEqual(rSeg1Partial.status, 206);
    assert.strictEqual(rSeg1Partial.headers['content-range'], `bytes 0-1023/${seg1.byteLength}`);
    assert.strictEqual(sha256(rSeg1Partial.body), sha256(seg1.subarray(0, 1024)));
    assert.strictEqual(hls.getMetrics().hits, hitsBeforeSubRange + 1);

    // Verify /status?format=json & /metrics report active HLS and DASH sessions with propagated filenames
    const statusJsonRes = await httpRequest(`${proxyBase}/status?format=json`);
    assert.strictEqual(statusJsonRes.status, 200);
    const statusJson = JSON.parse(statusJsonRes.body.toString('utf8'));
    assert.ok(statusJson.dash, '/status?format=json must include dash metrics');
    const hlsSession = statusJson.hls.activeStreams.find(
      (s: any) => s.filename === 'Movy.Range.Test.S01E01.1080p.m3u8'
    );
    assert.ok(hlsSession, 'Active HLS session with propagated filename missing from /status JSON');
    assert.strictEqual(hlsSession.mode, 'hls');
    assert.ok(hlsSession.segmentsServed >= 3, `Expected >= 3 segments served, got ${hlsSession.segmentsServed}`);
    assert.ok(hlsSession.cacheHits >= 2, `Expected >= 2 HLS cache hits, got ${hlsSession.cacheHits}`);
    assert.ok(hlsSession.speedBytesPerSec > 0, 'Expected positive HLS session speed');

    const dashSession = statusJson.dash.activeStreams.find(
      (s: any) => s.filename === 'Show.S01E12.1080p-Movy-Nashville.mpd'
    );
    assert.ok(dashSession, 'Active DASH session with propagated filename missing from /status JSON');
    assert.strictEqual(dashSession.mode, 'dash');
    assert.ok(dashSession.segmentsServed >= 2, `Expected >= 2 DASH segments served, got ${dashSession.segmentsServed}`);
    assert.ok(dashSession.bytesSent > 0);
    assert.ok(dash.getMetrics().totalStreamsServed >= 1);

    // Verify /status HTML renders active HLS + DASH rows, non-zero active count, DASH card, and combined RAM bar
    const liveStatusHtmlRes = await httpRequest(`${proxyBase}/status`);
    assert.strictEqual(liveStatusHtmlRes.status, 200);
    const liveStatusHtml = liveStatusHtmlRes.body.toString('utf8');
    assert.ok(
      liveStatusHtml.includes('Movy.Range.Test.S01E01.1080p.m3u8'),
      'Active HLS filename missing from /status HTML'
    );
    assert.ok(
      liveStatusHtml.includes('Show.S01E12.1080p-Movy-Nashville.mpd'),
      'Active DASH filename missing from /status HTML'
    );
    assert.ok(liveStatusHtml.includes('badge-purple">HLS</span>'), 'HLS badge missing from /status HTML');
    assert.ok(liveStatusHtml.includes('badge-teal">DASH</span>'), 'DASH badge missing from /status HTML');
    assert.ok(liveStatusHtml.includes('MPEG-DASH Proxy'), 'MPEG-DASH Proxy section missing from /status HTML');
    assert.ok(
      !liveStatusHtml.includes('No active streams right now.'),
      '/status HTML should not show empty active-streams state while HLS/DASH sessions are active'
    );
    const expectedRamPct = Math.min(
      100,
      Math.round(
        ((statusJson.byteRange.cacheUsedBytes + statusJson.hls.cachedBytes) /
          Math.max(1, statusJson.byteRange.cacheMaxBytes)) *
          100
      )
    );
    assert.ok(
      liveStatusHtml.includes(`width:${expectedRamPct}%`),
      `RAM bar width should match combined byteRange+hls RAM (${expectedRamPct}%)`
    );

    console.log('\n✅ ALL 13 MULTIBYTE PROXY FORMAT & INTEGRATION TESTS PASSED!');
  } finally {
    proxyServer.close();
    originServer.close();
  }
}

runTests().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});
