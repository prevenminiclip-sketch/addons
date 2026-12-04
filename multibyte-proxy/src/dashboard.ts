import { ProxyConfig } from './config';
import { ByteRangeMetrics } from './byte-range-accelerator';
import { HlsMetrics } from './hls-accelerator';
import { DashMetrics } from './dash-accelerator';

function fmtBytes(bytes: number): string {
  if (bytes < 0) return 'Unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtSpeed(bytesPerSec: number): string {
  const mbps = (bytesPerSec * 8) / 1_000_000;
  const mbs = bytesPerSec / (1024 * 1024);
  return `${mbs.toFixed(2)} MB/s (${mbps.toFixed(1)} Mbps)`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderStatusHtml(
  config: ProxyConfig,
  byteRange: ByteRangeMetrics,
  hls: HlsMetrics,
  dash: DashMetrics,
  uptimeSec: number
): string {
  const totalActiveCount =
    byteRange.activeStreams.length + hls.activeStreams.length + dash.activeStreams.length;
  const totalStreamsServed =
    byteRange.totalStreamsServed + hls.totalStreamsServed + dash.totalStreamsServed;
  const totalBytesAccelerated =
    byteRange.totalBytesServed + hls.totalBytesServed + dash.totalBytesServed;

  const totalRamUsed = byteRange.cacheUsedBytes + hls.cachedBytes;
  const ramPct = Math.min(
    100,
    Math.round((totalRamUsed / Math.max(1, byteRange.cacheMaxBytes)) * 100)
  );
  const brHitTotal = byteRange.cacheHits + byteRange.cacheMisses;
  const brHitRatio = brHitTotal > 0 ? Math.round((byteRange.cacheHits / brHitTotal) * 100) : 0;
  const hlsHitTotal = hls.hits + hls.misses;
  const hlsHitRatio = hlsHitTotal > 0 ? Math.round((hls.hits / hlsHitTotal) * 100) : 0;

  const combinedRows: string[] = [];

  for (const s of byteRange.activeStreams) {
    combinedRows.push(`
        <tr>
          <td><span class="badge badge-blue">${esc(s.mode)}</span></td>
          <td class="mono">${esc(s.filename)}</td>
          <td class="mono">${esc(s.host)}</td>
          <td>${s.concurrency}x</td>
          <td>${fmtBytes(s.bytesSent)} / ${fmtBytes(s.totalSize)}</td>
          <td class="speed">${fmtSpeed(s.speedBytesPerSec)}</td>
          <td>${s.cacheHits} hits / ${s.chunksFetched} chunks</td>
        </tr>`);
  }

  for (const s of hls.activeStreams) {
    combinedRows.push(`
        <tr>
          <td><span class="badge badge-purple">HLS</span></td>
          <td class="mono">${esc(s.filename)}</td>
          <td class="mono">${esc(s.host)}</td>
          <td>${s.prefetchAhead}x prefetch</td>
          <td>${fmtBytes(s.bytesSent)} (${s.segmentsServed} segs)</td>
          <td class="speed">${fmtSpeed(s.speedBytesPerSec)}</td>
          <td>${s.cacheHits} hits / ${s.segmentsServed} segs</td>
        </tr>`);
  }

  for (const s of dash.activeStreams) {
    combinedRows.push(`
        <tr>
          <td><span class="badge badge-teal">DASH</span></td>
          <td class="mono">${esc(s.filename)}</td>
          <td class="mono">${esc(s.host)}</td>
          <td>1x stream</td>
          <td>${fmtBytes(s.bytesSent)} (${s.segmentsServed} segs)</td>
          <td class="speed">${fmtSpeed(s.speedBytesPerSec)}</td>
          <td>${s.segmentsServed} segs</td>
        </tr>`);
  }

  const activeRows = combinedRows.length
    ? combinedRows.join('')
    : `<tr><td colspan="7" class="empty">No active streams right now. Start playback in Stremio (Movy, Easynews, or Debrid) to watch live acceleration.</td></tr>`;

  const hostRows = Object.keys(byteRange.hostConcurrency).length
    ? Object.entries(byteRange.hostConcurrency)
        .map(
          ([host, st]) => `
        <tr>
          <td class="mono">${esc(host)}</td>
          <td>${st.target} parallel</td>
          <td>${st.inFlight} active</td>
          <td>${st.backoffs > 0 ? `<span class="badge badge-warn">${st.backoffs} backoffs</span>` : '<span class="badge badge-ok">Healthy</span>'}</td>
        </tr>`
        )
        .join('')
    : `<tr><td colspan="4" class="empty">No progressive byte-range upstream hosts contacted yet.</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="3" />
  <title>Multibyte Proxy — Live Accelerator Status</title>
  <style>
    :root { --bg:#0b1020; --card:#131b31; --border:#243052; --text:#e6edf7; --muted:#8fa2c9; --accent:#4ea1ff; --purple:#b388ff; --teal:#2dd4bf; --ok:#2ecc71; --warn:#f39c12; }
    * { box-sizing:border-box; }
    body { margin:0; padding:24px; background:var(--bg); color:var(--text); font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
    .wrap { max-width:1160px; margin:0 auto; }
    h1 { margin:0 0 6px; font-size:24px; }
    .sub { color:var(--muted); margin-bottom:22px; font-size:14px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); gap:14px; margin-bottom:22px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; }
    .label { font-size:12px; color:var(--muted); text-transform:uppercase; letter-spacing:.05em; }
    .val { font-size:24px; font-weight:700; margin-top:6px; }
    .hint { font-size:12px; color:var(--muted); margin-top:4px; line-height:1.5; }
    .bar { height:6px; background:#1e2947; border-radius:99px; overflow:hidden; margin-top:8px; }
    .bar > div { height:100%; background:var(--accent); }
    table { width:100%; border-collapse:collapse; margin-top:10px; font-size:13px; }
    th, td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; }
    .mono { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; word-break:break-all; }
    .speed { color:var(--ok); font-weight:600; }
    .empty { color:var(--muted); text-align:center; padding:18px; }
    .badge { display:inline-block; padding:2px 8px; border-radius:99px; font-size:11px; font-weight:600; }
    .badge-blue { background:rgba(78,161,255,.15); color:var(--accent); }
    .badge-purple { background:rgba(179,136,255,.18); color:var(--purple); }
    .badge-teal { background:rgba(45,212,191,.16); color:var(--teal); }
    .badge-ok { background:rgba(46,204,113,.15); color:var(--ok); }
    .badge-warn { background:rgba(243,156,18,.18); color:var(--warn); }
    section { margin-bottom:20px; }
    h2 { font-size:16px; margin:0 0 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Multibyte Proxy — Live Stream Accelerator</h1>
    <div class="sub">
      MediaFlow-compatible Multi-Connection Byte-Range, HLS &amp; DASH Proxy • Uptime: ${Math.floor(uptimeSec / 60)}m ${uptimeSec % 60}s • Auto-refreshes every 3s
    </div>

    <div class="grid">
      <div class="card">
        <div class="label">Active Streams</div>
        <div class="val">${totalActiveCount}</div>
        <div class="hint">Total served: ${totalStreamsServed} (Prog: ${byteRange.totalStreamsServed} • HLS: ${hls.totalStreamsServed} • DASH: ${dash.totalStreamsServed})</div>
      </div>
      <div class="card">
        <div class="label">Total Data Accelerated</div>
        <div class="val">${fmtBytes(totalBytesAccelerated)}</div>
        <div class="hint">Progressive: ${fmtBytes(byteRange.totalBytesServed)} • HLS: ${fmtBytes(hls.totalBytesServed)} • DASH: ${fmtBytes(dash.totalBytesServed)}</div>
      </div>
      <div class="card">
        <div class="label">RAM Ring Buffer</div>
        <div class="val">${fmtBytes(totalRamUsed)}</div>
        <div class="bar"><div style="width:${ramPct}%"></div></div>
        <div class="hint">Byte-range: ${byteRange.cacheEntries} chunks (${brHitRatio}% hits) • HLS: ${hls.cachedSegments} segs (${hlsHitRatio}% hits) • Cap: ${fmtBytes(byteRange.cacheMaxBytes)}</div>
      </div>
      <div class="card">
        <div class="label">Tuning Profile</div>
        <div class="val">${config.concurrency}x · ${Math.round(config.chunkSizeBytes / (1024 * 1024))} MB</div>
        <div class="hint">Prefetch: ${config.prefetchAheadChunks} chunks • HLS ahead: ${config.hlsPrefetchAhead} segs</div>
      </div>
    </div>

    <section class="card">
      <h2>Active Streams (Movy HLS/DASH • Easynews • Debrid)</h2>
      <table>
        <thead>
          <tr><th>Mode</th><th>File</th><th>Upstream Host</th><th>Concurrency</th><th>Transferred</th><th>Avg Speed</th><th>Cache / Segments</th></tr>
        </thead>
        <tbody>${activeRows}</tbody>
      </table>
    </section>

    <section class="card">
      <h2>Per-Host Adaptive Concurrency (Easynews / Debrid Backoff Protection)</h2>
      <table>
        <thead>
          <tr><th>Upstream Host</th><th>Target Concurrency</th><th>In-Flight</th><th>Health</th></tr>
        </thead>
        <tbody>${hostRows}</tbody>
      </table>
    </section>

    <section class="card">
      <h2>HLS Multi-Segment Prefetcher (Movy / Direct HLS)</h2>
      <div class="hint">
        Active Sessions: <strong>${hls.activeStreams.length}</strong> •
        Cached Segments: <strong>${hls.cachedSegments}</strong> (${fmtBytes(hls.cachedBytes)}) •
        Tracked Playlists: <strong>${hls.trackedPlaylists}</strong> •
        Cache Hits: <strong>${hls.hits}</strong> • Misses: <strong>${hls.misses}</strong> (${hlsHitRatio}% hit rate) •
        Total Served: <strong>${fmtBytes(hls.totalBytesServed)}</strong>
      </div>
    </section>

    <section class="card">
      <h2>MPEG-DASH Proxy (Movy / Direct DASH)</h2>
      <div class="hint">
        Active Sessions: <strong>${dash.activeStreams.length}</strong> •
        Manifests Rewritten: <strong>${dash.manifestsServed}</strong> •
        Segments Served: <strong>${dash.segmentsServed}</strong> •
        Total Served: <strong>${fmtBytes(dash.totalBytesServed)}</strong>
      </div>
    </section>
  </div>
</body>
</html>`;
}
