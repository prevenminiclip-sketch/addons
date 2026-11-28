import { MediaTarget, ResolvedMetadata, StremioStream } from '../types';

export function createProxiedHlsUrl(
  targetUrl: string,
  baseUrl: string,
  options: {
    referer?: string;
    accessKey?: string;
  } = {}
): string {
  const encUrl = Buffer.from(targetUrl, 'utf8').toString('base64url');
  let url = `${baseUrl}/proxy/hls/stream.m3u8?d=${encUrl}`;

  if (options.referer) {
    const encRef = Buffer.from(options.referer, 'utf8').toString('base64url');
    url += `&ref=${encRef}`;
  }

  if (options.accessKey) {
    url += `&k=${encodeURIComponent(options.accessKey)}`;
  }

  return url;
}

export interface StreamFormattingOptions {
  resolutionRaw?: string;
  isMovie?: boolean;
  hoster: string;
  serverName: string;
  audioOverride?: string;
}

export interface FormattedStreamDetails {
  score: number;
  badge: string;
  title: string;
  resolutionTag: string;
  videoTag: string;
  audioTag: string;
  videoSizeBytes: number;
}

export function formatStreamDetails(options: StreamFormattingOptions): FormattedStreamDetails {
  const q = (options.resolutionRaw || 'auto').toLowerCase().trim();
  const isMovie = options.isMovie !== false;

  let score = 250;
  let badge = 'Auto';
  let resolution = '1080p';
  let resolutionTag = '1080p';
  let sizeGb = isMovie ? 5.4 : 1.4;
  let size = isMovie ? '5.4 GB' : '1.4 GB';
  let videoInfo = 'SDR';
  let videoTag = 'SDR';
  let audioInfo = '5.1 / AAC';
  let audioTag = 'AAC5.1';
  const format = 'HLS';

  if (q.includes('2160') || q.includes('4k') || q.includes('uhd')) {
    score = 500;
    badge = '4K';
    resolution = '4K UHD';
    resolutionTag = '2160p';
    sizeGb = isMovie ? 16.5 : 3.8;
    size = isMovie ? '16.5 GB' : '3.8 GB';
    videoInfo = 'HDR';
    videoTag = 'HDR';
    audioInfo = 'Dolby Atmos / 5.1';
    audioTag = 'DDP5.1.Atmos';
  } else if (q.includes('1080')) {
    score = 400;
    badge = '1080p';
    resolution = '1080p';
    resolutionTag = '1080p';
    sizeGb = isMovie ? 5.4 : 1.4;
    size = isMovie ? '5.4 GB' : '1.4 GB';
    videoInfo = 'SDR';
    videoTag = 'SDR';
    audioInfo = '5.1 / AAC';
    audioTag = 'AAC5.1';
  } else if (q.includes('auto') || q.includes('hls') || q.includes('master')) {
    score = 350;
    badge = 'Auto';
    resolution = '1080p Adaptive';
    resolutionTag = '1080p';
    sizeGb = isMovie ? 5.4 : 1.4;
    size = isMovie ? '5.4 GB' : '1.4 GB';
    videoInfo = 'Adaptive';
    videoTag = 'WEB-DL';
    audioInfo = '5.1 / AAC';
    audioTag = 'AAC5.1';
  } else if (q.includes('720')) {
    score = 200;
    badge = '720p';
    resolution = '720p';
    resolutionTag = '720p';
    sizeGb = isMovie ? 2.4 : 0.65;
    size = isMovie ? '2.4 GB' : '650 MB';
    videoInfo = 'SDR';
    videoTag = 'SDR';
    audioInfo = 'AAC';
    audioTag = 'AAC';
  } else if (q.includes('480')) {
    score = 100;
    badge = '480p';
    resolution = '480p';
    resolutionTag = '480p';
    sizeGb = isMovie ? 1.1 : 0.35;
    size = isMovie ? '1.1 GB' : '350 MB';
    videoInfo = 'SD';
    videoTag = 'SD';
    audioInfo = 'AAC';
    audioTag = 'AAC';
  } else if (q.includes('360')) {
    score = 50;
    badge = '360p';
    resolution = '360p';
    resolutionTag = '360p';
    sizeGb = isMovie ? 0.62 : 0.19;
    size = isMovie ? '620 MB' : '190 MB';
    videoInfo = 'SD';
    videoTag = 'SD';
    audioInfo = 'AAC';
    audioTag = 'AAC';
  } else {
    badge = (options.resolutionRaw || 'Auto').toUpperCase();
    resolution = options.resolutionRaw || 'Auto';
    resolutionTag = '1080p';
  }

  if (options.audioOverride) {
    audioInfo = options.audioOverride;
    if (options.audioOverride.toLowerCase().includes('atmos')) {
      audioTag = 'DDP5.1.Atmos';
    }
  }

  const line1 = `${resolution} • ${options.hoster} (${options.serverName})`;
  const line2 = `${size} • ${format} • ${audioInfo} • ${videoInfo}`;
  const title = `${line1}\n${line2}`;
  const videoSizeBytes = Math.round(sizeGb * 1024 * 1024 * 1024);

  return {
    score,
    badge,
    title,
    resolutionTag,
    videoTag,
    audioTag,
    videoSizeBytes,
  };
}

/**
 * Build a clean release-style filename so AIOStreams' parse-torrent-title engine
 * accurately parses resolution, HDR, audio, language, and extension (.m3u8 / .mp4).
 */
export function buildAioFilename(options: {
  meta: ResolvedMetadata;
  target: MediaTarget;
  details: FormattedStreamDetails;
  providerTag: string;
  serverName: string;
  extension?: string;
}): string {
  const cleanTitle = (options.meta.title || 'Stream')
    .replace(/[^a-zA-Z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '');
  const cleanServer = options.serverName
    .replace(/[^a-zA-Z0-9]+/g, '')
    .slice(0, 20);
  const cleanProvider = options.providerTag.replace(/[^a-zA-Z0-9]+/g, '');

  const parts: string[] = [cleanTitle];
  if (options.target.type === 'series') {
    const s = String(options.target.season || 1).padStart(2, '0');
    const e = String(options.target.episode || 1).padStart(2, '0');
    parts.push(`S${s}E${e}`);
  } else if (options.meta.year) {
    parts.push(options.meta.year);
  }

  parts.push(options.details.resolutionTag);
  parts.push('WEB-DL');
  if (options.details.videoTag === 'HDR') {
    parts.push('HDR');
  }
  parts.push(options.details.audioTag);
  parts.push('HLS');

  const ext = (options.extension || 'm3u8').replace(/^\./, '');
  const group = cleanServer ? `${cleanProvider}-${cleanServer}` : cleanProvider;
  return `${parts.join('.')}-${group}.${ext}`;
}

export function buildStreamCard(options: {
  addonName?: string;
  title: string;
  streamUrl: string;
  bingeGroup?: string;
  filename?: string;
  videoSize?: number;
  requestHeaders?: Record<string, string>;
}): StremioStream {
  return {
    name: options.addonName || 'Movy',
    title: options.title,
    description: options.title,
    url: options.streamUrl,
    behaviorHints: {
      notWebReady: false,
      bingeGroup: options.bingeGroup,
      ...(options.filename ? { filename: options.filename } : {}),
      ...(options.videoSize ? { videoSize: options.videoSize } : {}),
      ...(options.requestHeaders ? { proxyHeaders: { request: options.requestHeaders } } : {}),
    },
  };
}
