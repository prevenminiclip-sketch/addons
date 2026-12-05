import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import {
  classifyResolution,
  MovyProvider,
  probeCandidatePlayability,
  SERVER_PROVIDERS,
} from './providers/movy';

async function runTests() {
  console.log('1) Testing classifyResolution (16:9, 2.39:1 cinemascope, 4:3)...');
  assert.strictEqual(classifyResolution(3840, 2160), '2160p');
  assert.strictEqual(classifyResolution(3840, 1600), '2160p');
  assert.strictEqual(classifyResolution(1920, 1080), '1080p');
  assert.strictEqual(classifyResolution(1920, 800), '1080p');
  assert.strictEqual(classifyResolution(1440, 1080), '1080p');
  assert.strictEqual(classifyResolution(1280, 720), '720p');
  assert.strictEqual(classifyResolution(1280, 536), '720p');
  assert.strictEqual(classifyResolution(1600, 900), '720p');
  assert.strictEqual(classifyResolution(854, 480), '480p');
  assert.strictEqual(classifyResolution(640, 360), '360p');
  assert.strictEqual(classifyResolution(0, 0), null);

  // Local mock CDN simulating WarmSquare 403 Website Access Blocked, 503 nginx, healthy HLS/DASH, slow timeouts
  const server = http.createServer((req, res) => {
    const url = req.url || '/';

    // Dead WarmSquare Phoenix: Master 200 -> Variant 200 -> SEG0 403 Website Access Blocked
    if (url === '/phoenix/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(
        [
          '#EXTM3U',
          '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360',
          '/phoenix/var360',
          '#EXT-X-STREAM-INF:BANDWIDTH=3100000,RESOLUTION=1280x720',
          '/phoenix/var720',
        ].join('\n')
      );
    }
    if (url === '/phoenix/var720' || url === '/phoenix/var360') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXTINF:5.0,\n/phoenix/seg0\n#EXT-X-ENDLIST\n');
    }
    if (url === '/phoenix/seg0') {
      res.writeHead(403, { 'Content-Type': 'text/html' });
      return res.end('<!DOCTYPE html><html><head><title>Website Access Blocked</title></head></html>');
    }

    // Working Chicago: Master 200 (1920x1080) -> Variant 200 -> SEG0 200 (spoofed text/html MIME!)
    if (url === '/chicago/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080\n/chicago/var1080\n'
      );
    }
    if (url === '/chicago/var1080') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXTINF:6.0,\n/chicago/seg0\n#EXT-X-ENDLIST\n');
    }
    if (url === '/chicago/seg0') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' });
      return res.end(Buffer.from([0x47, 0x40, 0x11, 0x10]));
    }

    // Dead Portland flat VOD: Master 200 -> SEG0 503 Service Temporarily Unavailable
    if (url === '/portland/flat.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXTINF:6.0,\n/portland/seg0.ts\n#EXT-X-ENDLIST\n');
    }
    if (url === '/portland/seg0.ts') {
      res.writeHead(503, { 'Content-Type': 'text/html' });
      return res.end('<html><title>503 Service Temporarily Unavailable</title></html>');
    }

    // Partial-variant fallback: highest variant 403, second variant (720p) 200 OK
    if (url === '/partial/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(
        [
          '#EXTM3U',
          '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
          '/partial/var1080',
          '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
          '/partial/var720',
        ].join('\n')
      );
    }
    if (url === '/partial/var1080') {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (url === '/partial/var720') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXTINF:6.0,\n/partial/seg720.ts\n');
    }
    if (url === '/partial/seg720.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      return res.end(Buffer.from([0x47, 0x00, 0x00, 0x00]));
    }

    // Broken audio track -> dead
    if (url === '/badaudio/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(
        [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="EN",URI="/badaudio/audio.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="a"',
          '/chicago/var1080',
        ].join('\n')
      );
    }
    if (url === '/badaudio/audio.m3u8') {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    // DASH .mpd healthy & dead init
    if (url === '/dash/ok.mpd') {
      res.writeHead(200, { 'Content-Type': 'application/dash+xml' });
      return res.end(
        '<MPD><BaseURL>/dash/media/</BaseURL><SegmentTemplate initialization="init.webm"/></MPD>'
      );
    }
    if (url === '/dash/media/init.webm') {
      res.writeHead(200, { 'Content-Type': 'video/webm' });
      return res.end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    }
    if (url === '/dash/dead.mpd') {
      res.writeHead(200, { 'Content-Type': 'application/dash+xml' });
      return res.end(
        '<MPD><BaseURL>/dash/bad/</BaseURL><SegmentTemplate initialization="init.webm"/></MPD>'
      );
    }
    if (url === '/dash/bad/init.webm') {
      res.writeHead(403);
      return res.end('Blocked');
    }

    // Slow timeout mirror
    if (url === '/slow/master.m3u8') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('#EXTM3U\n#EXTINF:6.0,\n/chicago/seg0\n');
        }
      }, 1800);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    console.log('2) Testing probeCandidatePlayability across 403/503/200/audio/DASH/timeout...');
    const headers = { 'User-Agent': 'TestAgent' };

    const phoenixRes = await probeCandidatePlayability(`${base}/phoenix/master.m3u8`, headers, 2000);
    assert.strictEqual(phoenixRes.verdict, 'dead');
    assert.strictEqual(phoenixRes.httpStatus, 403);
    assert.strictEqual(phoenixRes.detectedResolution, '720p');

    const chicagoRes = await probeCandidatePlayability(`${base}/chicago/master.m3u8`, headers, 2000);
    assert.strictEqual(chicagoRes.verdict, 'ok');
    assert.strictEqual(chicagoRes.httpStatus, 200);
    assert.strictEqual(chicagoRes.detectedResolution, '1080p');

    const portlandRes = await probeCandidatePlayability(`${base}/portland/flat.m3u8`, headers, 2000);
    assert.strictEqual(portlandRes.verdict, 'dead');
    assert.strictEqual(portlandRes.httpStatus, 503);

    const partialRes = await probeCandidatePlayability(`${base}/partial/master.m3u8`, headers, 2000);
    assert.strictEqual(partialRes.verdict, 'ok');
    assert.strictEqual(partialRes.detectedResolution, '720p');

    const badAudioRes = await probeCandidatePlayability(`${base}/badaudio/master.m3u8`, headers, 2000);
    assert.strictEqual(badAudioRes.verdict, 'dead');
    assert.strictEqual(badAudioRes.httpStatus, 403);

    const dashOk = await probeCandidatePlayability(`${base}/dash/ok.mpd`, headers, 2000);
    assert.strictEqual(dashOk.verdict, 'ok');

    const dashDead = await probeCandidatePlayability(`${base}/dash/dead.mpd`, headers, 2000);
    assert.strictEqual(dashDead.verdict, 'dead');
    assert.strictEqual(dashDead.httpStatus, 403);

    const slowRes = await probeCandidatePlayability(`${base}/slow/master.m3u8`, headers, 450);
    assert.strictEqual(slowRes.verdict, 'timeout');

    console.log('3) Testing MovyProvider.getStreams filtering dead 403/503 mirrors & promoting healthy 1080p...');
    const movy = new MovyProvider();
    let fetchCalls = 0;
    const phoenixServer = SERVER_PROVIDERS.find((s) => s.name === 'Phoenix')!;
    const chicagoServer = SERVER_PROVIDERS.find((s) => s.name === 'Chicago')!;
    const portlandServer = SERVER_PROVIDERS.find((s) => s.name === 'Portland')!;
    const nashvilleServer = SERVER_PROVIDERS.find((s) => s.name === 'Nashville')!;

    movy.fetchAllSources = async () => {
      fetchCalls++;
      return [
        // Phoenix claims "1080p" (would previously have won #1!) but SEG0 returns 403!
        { server: phoenixServer, data: { sources: [{ quality: '1080p', url: `${base}/phoenix/master.m3u8` }] } },
        // Portland flat playlist returns SEG0 503!
        { server: portlandServer, data: { sources: [{ quality: 'Auto', url: `${base}/portland/flat.m3u8` }] } },
        // Chicago claims "Auto", actually 1920x1080 and 200 OK!
        { server: chicagoServer, data: { sources: [{ quality: 'Auto', url: `${base}/chicago/master.m3u8` }] } },
        // Nashville DASH .mpd 200 OK!
        { server: nashvilleServer, data: { sources: [{ quality: 'Auto', url: `${base}/dash/ok.mpd` }] } },
      ];
    };

    const target = { type: 'series' as const, rawId: 'tt0898266:1:3', imdbId: 'tt0898266', season: 1, episode: 3 };
    const meta = { tmdbId: 1418, imdbId: 'tt0898266', title: 'The Big Bang Theory', year: '2007' };

    const streams = await movy.getStreams(target, meta, 'http://127.0.0.1:7000', '', { rawMode: true });
    assert.strictEqual(streams.length, 2, `Expected 2 healthy streams (Phoenix 403 & Portland 503 dropped), got ${streams.length}`);
    assert.ok(
      streams[0].behaviorHints?.filename?.includes('1080p') &&
        streams[0].behaviorHints?.filename?.includes('Movy-Chicago.m3u8'),
      `Expected Chicago 1080p at #1, got ${streams[0].behaviorHints?.filename}`
    );
    assert.ok(
      streams[1].behaviorHints?.filename?.includes('Movy-Nashville.mpd'),
      `Expected Nashville DASH at #2, got ${streams[1].behaviorHints?.filename}`
    );

    // Second call should hit 90s cache immediately (no second fetchAllSources call)
    const cachedStreams = await movy.getStreams(target, meta, 'http://127.0.0.1:7000', '', { rawMode: true });
    assert.strictEqual(fetchCalls, 1, 'Expected second getStreams call to hit 90s cache');
    assert.strictEqual(cachedStreams.length, 2);

    console.log('4) Testing safe fallback when ALL mirrors return 403 (never returns empty unexpectedly)...');
    const movyFallback = new MovyProvider();
    movyFallback.fetchAllSources = async () => [
      { server: phoenixServer, data: { sources: [{ quality: '1080p', url: `${base}/phoenix/master.m3u8` }] } },
    ];
    const fallbackStreams = await movyFallback.getStreams(
      target,
      meta,
      'http://127.0.0.1:7000',
      '',
      { rawMode: true }
    );
    assert.strictEqual(fallbackStreams.length, 1, 'Fallback should keep candidate if zero healthy mirrors exist');
    assert.ok(
      fallbackStreams[0].behaviorHints?.filename?.includes('720p'),
      `Fallback should still reflect detected 720p resolution, got ${fallbackStreams[0].behaviorHints?.filename}`
    );

    console.log('\n✅ ALL MOVY PLAYABILITY PROBE & 403 FILTERING TESTS PASSED!');
  } finally {
    server.close();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ MOVY PROBE TEST FAILED:', err);
    process.exit(1);
  });
