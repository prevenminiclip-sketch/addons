import { decryptMovyPayload } from '../crypto';
import { fetchUpstream, UpstreamResponse } from '../upstream';
import {
  IStreamProvider,
  MediaTarget,
  ProviderStreamOptions,
  ResolvedMetadata,
  StremioStream,
} from '../types';
import {
  createProxiedHlsUrl,
  formatStreamDetails,
  buildAioFilename,
  buildStreamCard,
} from './base';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Origin': 'https://www.movy.sx',
  'Referer': 'https://www.movy.sx/',
};

const CLUSTER_TIMEOUT_MS = 2500;
const PROBE_BUDGET_MS = 2500;
const MAX_PROBED_CANDIDATES = 12;
const STREAM_CACHE_TTL_MS = 90_000;
const STREAM_CACHE_MAX_ENTRIES = 64;

export interface ServerProvider {
  name: string;
  cluster: string;
  tier: number; // 1 = Fastest 4K/UHD CDN, 2 = High-Speed Direct/Cloudflare CDN, 3 = Alternate Direct, 4 = International Dubs
  hoster: string;
}

export const SERVER_PROVIDERS: ServerProvider[] = [
  // Tier 1: Fastest direct high-bitrate CDN hosters (4K/2160p + 1080p Master Playlists)
  { name: 'Miami', cluster: 'miami', tier: 1, hoster: 'GoldenKite CDN' },
  { name: 'Boise', cluster: 'boise', tier: 1, hoster: 'GoldenKite CDN' },

  // Tier 2: High-speed direct Cloudflare edge & direct HLS CDNs
  { name: 'Chicago', cluster: 'chicago', tier: 2, hoster: 'Cloudflare Edge' },
  { name: 'Seattle', cluster: 'seattle', tier: 2, hoster: 'WarmSquare CDN' },
  { name: 'Atlanta', cluster: 'atlanta', tier: 2, hoster: 'WeCollege Direct' },
  { name: 'Phoenix', cluster: 'phoenix', tier: 2, hoster: 'WarmSquare CDN' },
  { name: 'Portland', cluster: 'portland', tier: 2, hoster: 'WarmSquare CDN' },

  // Tier 3: Additional direct hosters
  { name: 'Nashville', cluster: 'nashville', tier: 3, hoster: 'WarmSquare CDN' },
  { name: 'Austin', cluster: 'austin', tier: 3, hoster: 'Geffe Hoster' },
  { name: 'Reno', cluster: 'reno', tier: 3, hoster: 'Cloudflare Edge' },
  { name: 'Oakland', cluster: 'oakland', tier: 3, hoster: 'Cloudflare Edge' },
  { name: 'Vegas', cluster: 'vegas', tier: 3, hoster: 'WarmSquare CDN' },

  // Tier 4: International dubbed servers
  { name: 'Paris', cluster: 'paris', tier: 4, hoster: 'French Dub' },
  { name: 'Munich', cluster: 'munich', tier: 4, hoster: 'German Dub' },
  { name: 'Berlin', cluster: 'berlin', tier: 4, hoster: 'German Dub' },
  { name: 'Cancun', cluster: 'cancun', tier: 4, hoster: 'Spanish Dub' },
  { name: 'Delhi', cluster: 'delhi', tier: 4, hoster: 'Hindi Dub' },
];

export interface DecryptedSourcesResponse {
  playlist?: string;
  sources?: Array<{
    quality: string;
    url: string;
  }>;
  subtitles?: Array<{
    url: string;
    lang: string;
    label?: string;
  }>;
  thumbnail?: string;
}

export type PlayabilityVerdict = 'ok' | 'dead' | 'timeout';

export interface CandidateProbeResult {
  verdict: PlayabilityVerdict;
  httpStatus?: number;
  detectedResolution?: '2160p' | '1080p' | '720p' | '480p' | '360p';
}

function closeStream(res: UpstreamResponse | null | undefined): void {
  if (!res?.stream) return;
  try {
    res.stream.on('error', () => {});
    res.stream.destroy();
  } catch {}
}

/**
 * Classify standard and cinemascope/anamorphic (e.g. 1920x800, 1280x536, 3840x1600)
 * HLS stream dimensions into canonical resolution tags.
 */
export function classifyResolution(
  width: number,
  height: number
): '2160p' | '1080p' | '720p' | '480p' | '360p' | null {
  if (width <= 0 && height <= 0) return null;
  if (width >= 3200 || height >= 1600) return '2160p';
  if (width >= 1800 || height >= 1000) return '1080p';
  if (width >= 1150 || height >= 680) return '720p';
  if (width >= 700 || height >= 450) return '480p';
  return '360p';
}

/**
 * Fast, headers-only playability check for an upstream Movy candidate URL.
 * Catches broken upstream mirrors whose master/variant returns 200 OK while
 * segment fetches fail with HTTP 403 ("Website Access Blocked") or HTTP 503.
 */
export async function probeCandidatePlayability(
  url: string,
  headers: Record<string, string>,
  budgetMs: number = PROBE_BUDGET_MS
): Promise<CandidateProbeResult> {
  const deadline = Date.now() + budgetMs;
  const remaining = () => Math.max(350, deadline - Date.now());
  const cleanPath = url.split('?')[0].toLowerCase();

  try {
    // 1. Direct progressive video (.mp4 / .mkv / .webm)
    if (
      cleanPath.endsWith('.mp4') ||
      cleanPath.endsWith('.mkv') ||
      cleanPath.endsWith('.webm')
    ) {
      const res = await fetchUpstream(url, {
        headers: { ...headers, Range: 'bytes=0-1023' },
        timeout: remaining(),
      });
      const status = res.status;
      closeStream(res);
      if (res.ok || status === 206) return { verdict: 'ok', httpStatus: status };
      if (status >= 400) return { verdict: 'dead', httpStatus: status };
      return { verdict: 'timeout', httpStatus: status };
    }

    // 2. Fetch master playlist or DASH manifest
    const masterRes = await fetchUpstream(url, { headers, timeout: remaining() });
    if (masterRes.status >= 400) {
      const status = masterRes.status;
      closeStream(masterRes);
      return { verdict: 'dead', httpStatus: status };
    }
    if (!masterRes.ok) {
      const status = masterRes.status;
      closeStream(masterRes);
      return { verdict: 'timeout', httpStatus: status };
    }

    const masterText = await masterRes.text(remaining());
    const masterBase = masterRes.url || url;

    // 2a. MPEG-DASH (.mpd)
    if (cleanPath.endsWith('.mpd') || masterText.includes('<MPD')) {
      if (!masterText.includes('<MPD')) {
        return { verdict: 'dead', httpStatus: masterRes.status };
      }
      const baseMatch = masterText.match(/<BaseURL(?:\s[^>]*)?>([^<]+)<\/BaseURL>/i);
      const initMatch = masterText.match(/initialization="([^"$]+)"/i);
      if (baseMatch && initMatch && deadline - Date.now() > 450) {
        try {
          const baseUrl = new URL(baseMatch[1].trim(), masterBase).toString();
          const initUrl = new URL(initMatch[1].trim(), baseUrl).toString();
          const initRes = await fetchUpstream(initUrl, { headers, timeout: remaining() });
          const initStatus = initRes.status;
          closeStream(initRes);
          if (initStatus >= 400) return { verdict: 'dead', httpStatus: initStatus };
          if (initRes.ok || initStatus === 206) return { verdict: 'ok', httpStatus: initStatus };
        } catch {
          // If init check timed out after valid 200 MPD, treat as timeout rather than dead
          return { verdict: 'timeout' };
        }
      }
      return { verdict: 'ok', httpStatus: masterRes.status };
    }

    // 2b. HLS playlist validation
    if (!masterText.includes('#EXTM3U')) {
      return { verdict: 'dead', httpStatus: masterRes.status };
    }

    // Verify separate audio playlist if declared
    const audioMatch = masterText.match(/#EXT-X-MEDIA:TYPE=AUDIO[^\n]*URI="([^"]+)"/i);
    if (audioMatch && deadline - Date.now() > 450) {
      try {
        const audioUrl = new URL(audioMatch[1], masterBase).toString();
        const audioRes = await fetchUpstream(audioUrl, { headers, timeout: remaining() });
        const audioStatus = audioRes.status;
        closeStream(audioRes);
        if (audioStatus >= 400) {
          return { verdict: 'dead', httpStatus: audioStatus };
        }
      } catch {
        // Ignore transient audio check timeout; continue checking video
      }
    }

    const lines = masterText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    // 3a. Multi-variant Master HLS Playlist
    if (masterText.includes('#EXT-X-STREAM-INF')) {
      interface VariantInfo {
        width: number;
        height: number;
        bandwidth: number;
        url: string;
      }
      const variants: VariantInfo[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
          const bw = Number((lines[i].match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
          const resMatch = lines[i].match(/RESOLUTION=(\d+)x(\d+)/i);
          const width = resMatch ? Number(resMatch[1]) : 0;
          const height = resMatch ? Number(resMatch[2]) : 0;
          try {
            variants.push({
              width,
              height,
              bandwidth: bw,
              url: new URL(lines[i + 1], masterBase).toString(),
            });
          } catch {}
        }
      }

      variants.sort((a, b) => b.height - a.height || b.width - a.width || b.bandwidth - a.bandwidth);
      if (variants.length === 0) {
        return { verdict: 'dead', httpStatus: masterRes.status };
      }

      const topDetected = classifyResolution(variants[0].width, variants[0].height) || undefined;
      let lastDeadStatus: number | undefined;

      // Test highest-quality variant first, falling back to 2nd variant if needed
      for (const variant of variants.slice(0, 2)) {
        if (deadline - Date.now() < 300) {
          return { verdict: 'timeout', detectedResolution: topDetected };
        }
        try {
          const vRes = await fetchUpstream(variant.url, { headers, timeout: remaining() });
          if (vRes.status >= 400) {
            lastDeadStatus = vRes.status;
            closeStream(vRes);
            continue;
          }
          if (!vRes.ok) {
            closeStream(vRes);
            continue;
          }
          const vText = await vRes.text(remaining());
          const vBase = vRes.url || variant.url;
          const firstSegRaw = vText
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith('#'));
          if (!firstSegRaw) {
            lastDeadStatus = 404;
            continue;
          }

          const segUrl = new URL(firstSegRaw, vBase).toString();
          const segRes = await fetchUpstream(segUrl, { headers, timeout: remaining() });
          const segStatus = segRes.status;
          closeStream(segRes);

          if (segRes.ok || segStatus === 206) {
            const workingRes = classifyResolution(variant.width, variant.height) || topDetected;
            return {
              verdict: 'ok',
              httpStatus: segStatus,
              detectedResolution: workingRes,
            };
          }
          if (segStatus >= 400) {
            lastDeadStatus = segStatus;
          }
        } catch {
          return { verdict: 'timeout', detectedResolution: topDetected };
        }
      }

      if (lastDeadStatus !== undefined) {
        return {
          verdict: 'dead',
          httpStatus: lastDeadStatus,
          detectedResolution: topDetected,
        };
      }
      return { verdict: 'timeout', detectedResolution: topDetected };
    }

    // 3b. Flat VOD Media Playlist
    const firstSegRaw = lines.find((l) => !l.startsWith('#'));
    if (!firstSegRaw) {
      return { verdict: 'dead', httpStatus: masterRes.status };
    }

    const segUrl = new URL(firstSegRaw, masterBase).toString();
    const segRes = await fetchUpstream(segUrl, { headers, timeout: remaining() });
    const segStatus = segRes.status;
    closeStream(segRes);

    if (segRes.ok || segStatus === 206) {
      return { verdict: 'ok', httpStatus: segStatus };
    }
    if (segStatus >= 400) {
      return { verdict: 'dead', httpStatus: segStatus };
    }
    return { verdict: 'timeout', httpStatus: segStatus };
  } catch {
    return { verdict: 'timeout' };
  }
}

interface CandidateEntry {
  server: ServerProvider;
  serverIndex: number;
  rawUrl: string;
  resolutionRaw: string;
  extension: string;
  requestHeaders: Record<string, string>;
  initialScore: number;
}

interface CachedStreamEntry {
  streams: StremioStream[];
  cachedAt: number;
}

export class MovyProvider implements IStreamProvider {
  public readonly name = 'Movy';
  private readonly streamCache = new Map<string, CachedStreamEntry>();

  private async getSeed(tmdbId: number): Promise<string> {
    const url = `https://api.wecollege.net/seed?mediaId=${tmdbId}`;
    const res = await fetchUpstream(url, { headers: HEADERS, timeout: 3500 });
    if (!res.ok) {
      const status = res.status;
      closeStream(res);
      throw new Error(`Failed to fetch seed from api.wecollege.net (HTTP ${status})`);
    }
    const data = await res.json(3500);
    return data.seed;
  }

  public async fetchAllSources(
    target: MediaTarget,
    meta: ResolvedMetadata
  ): Promise<Array<{ server: ServerProvider; data: DecryptedSourcesResponse }>> {
    const seed = await this.getSeed(meta.tmdbId);
    const isMovie = target.type === 'movie';

    const baseParams: Record<string, string> = {
      title: meta.title,
      mediaType: isMovie ? 'movie' : 'tv',
      year: meta.year,
      tmdbId: String(meta.tmdbId),
      imdbId: meta.imdbId,
      enc: '2',
      seed: seed,
    };

    if (!isMovie) {
      baseParams.seasonId = String(target.season || 1);
      baseParams.episodeId = String(target.episode || 1);
    }

    const query = new URLSearchParams(baseParams).toString();

    // Query active server clusters in parallel
    const promises = SERVER_PROVIDERS.map(async (server) => {
      try {
        const clusterUrl = `https://api.wecollege.net/${server.cluster}/sources?${query}`;
        const res = await fetchUpstream(clusterUrl, {
          headers: HEADERS,
          timeout: CLUSTER_TIMEOUT_MS,
        });
        if (!res.ok) {
          closeStream(res);
          return null;
        }

        const cipherText = await res.text(CLUSTER_TIMEOUT_MS);
        if (!cipherText || cipherText.length < 20) return null;

        const decryptedJson = decryptMovyPayload(cipherText, seed, meta.tmdbId);
        const parsed = JSON.parse(decryptedJson) as DecryptedSourcesResponse;
        if (parsed && (parsed.sources?.length || parsed.playlist)) {
          return { server, data: parsed };
        }
      } catch {
        // Skip failed or timed-out clusters
      }
      return null;
    });

    const settled = await Promise.allSettled(promises);
    const results: Array<{ server: ServerProvider; data: DecryptedSourcesResponse }> = [];

    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) {
        results.push(item.value);
      }
    }

    return results;
  }

  private buildCandidateStream(
    candidate: CandidateEntry,
    meta: ResolvedMetadata,
    target: MediaTarget,
    baseUrl: string,
    accessKey: string | undefined,
    rawMode: boolean,
    bingeGroup: string | undefined,
    resolutionOverride?: string
  ): { stream: StremioStream; score: number } {
    const isMovie = target.type === 'movie';
    const streamUrl = rawMode
      ? candidate.rawUrl
      : createProxiedHlsUrl(candidate.rawUrl, baseUrl, {
          referer: 'https://www.movy.sx/',
          accessKey,
        });

    const details = formatStreamDetails({
      resolutionRaw: resolutionOverride || candidate.resolutionRaw,
      isMovie,
      hoster: candidate.server.hoster,
      serverName: candidate.server.name,
      audioOverride: candidate.server.tier === 4 ? candidate.server.hoster : undefined,
    });

    const filename = buildAioFilename({
      meta,
      target,
      details,
      providerTag: 'Movy',
      serverName: candidate.server.name,
      extension: candidate.extension,
    });

    const stream = buildStreamCard({
      addonName: 'Movy',
      title: details.title,
      streamUrl,
      bingeGroup,
      filename,
      videoSize: details.videoSizeBytes,
      requestHeaders: candidate.requestHeaders,
    });

    const tierBaseScore = Math.max(0, (5 - candidate.server.tier) * 300);
    const serverOrderBonus = Math.max(0, SERVER_PROVIDERS.length - candidate.serverIndex);
    return {
      stream,
      score: tierBaseScore + details.score + serverOrderBonus,
    };
  }

  public async getStreams(
    target: MediaTarget,
    meta: ResolvedMetadata,
    baseUrl: string,
    accessKey?: string,
    options?: ProviderStreamOptions
  ): Promise<StremioStream[]> {
    try {
      const rawMode = Boolean(options?.rawMode);
      const cacheKey = `${target.type}:${meta.tmdbId}:${target.season || 0}:${target.episode || 0}:${rawMode ? 'raw' : 'proxied'}:${baseUrl}`;
      const cached = this.streamCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < STREAM_CACHE_TTL_MS) {
        return cached.streams;
      }

      const clusterResults = await this.fetchAllSources(target, meta);
      if (!clusterResults.length) return [];

      const isMovie = target.type === 'movie';
      const bingeGroup = !isMovie ? `movysx-${meta.tmdbId}-${target.season}` : undefined;
      const reqHeaders = {
        Referer: 'https://www.movy.sx/',
        Origin: 'https://www.movy.sx',
        'User-Agent': HEADERS['User-Agent'],
      };

      const candidates: CandidateEntry[] = [];
      const seenUrls = new Set<string>();

      for (const { server, data } of clusterResults) {
        const serverIndex = SERVER_PROVIDERS.findIndex((s) => s.cluster === server.cluster);
        const idx = serverIndex >= 0 ? serverIndex : SERVER_PROVIDERS.length;
        const tierBaseScore = Math.max(0, (5 - server.tier) * 300);
        const orderBonus = Math.max(0, SERVER_PROVIDERS.length - idx);

        // 1. Master Auto-Adaptive Playlist
        if (data.playlist && !seenUrls.has(data.playlist)) {
          seenUrls.add(data.playlist);
          const resolutionRaw = server.tier === 1 ? '4k' : 'auto';
          const details = formatStreamDetails({
            resolutionRaw,
            isMovie,
            hoster: server.hoster,
            serverName: server.name,
            audioOverride: server.tier === 4 ? server.hoster : undefined,
          });
          candidates.push({
            server,
            serverIndex: idx,
            rawUrl: data.playlist,
            resolutionRaw,
            extension: 'm3u8',
            requestHeaders: reqHeaders,
            initialScore: tierBaseScore + details.score + orderBonus,
          });
        }

        // 2. Individual quality streams
        if (data.sources && Array.isArray(data.sources)) {
          for (const src of data.sources) {
            if (!src.url || seenUrls.has(src.url)) continue;
            seenUrls.add(src.url);

            const cleanUrlPath = src.url.split('?')[0].toLowerCase();
            const extension = cleanUrlPath.endsWith('.mpd')
              ? 'mpd'
              : cleanUrlPath.endsWith('.mp4')
              ? 'mp4'
              : 'm3u8';

            const details = formatStreamDetails({
              resolutionRaw: src.quality,
              isMovie,
              hoster: server.hoster,
              serverName: server.name,
              audioOverride: server.tier === 4 ? server.hoster : undefined,
            });

            candidates.push({
              server,
              serverIndex: idx,
              rawUrl: src.url,
              resolutionRaw: src.quality || 'auto',
              extension,
              requestHeaders: reqHeaders,
              initialScore: tierBaseScore + details.score + orderBonus,
            });
          }
        }
      }

      // Sort initially so the highest-priority mirrors are probed first
      candidates.sort((a, b) => b.initialScore - a.initialScore);

      const disableProbe =
        process.env.MOVY_DISABLE_PROBE === '1' || process.env.MOVY_DISABLE_PROBE === 'true';

      interface EvaluatedStream {
        stream: StremioStream;
        score: number;
        verdict: PlayabilityVerdict;
        serverName: string;
        httpStatus?: number;
      }

      let evaluated: EvaluatedStream[];

      if (disableProbe) {
        evaluated = candidates.map((c) => {
          const built = this.buildCandidateStream(c, meta, target, baseUrl, accessKey, rawMode, bingeGroup);
          return {
            stream: built.stream,
            score: built.score,
            verdict: 'timeout' as PlayabilityVerdict,
            serverName: c.server.name,
          };
        });
      } else {
        const toProbe = candidates.slice(0, MAX_PROBED_CANDIDATES);
        const unprobed = candidates.slice(MAX_PROBED_CANDIDATES);

        const probedResults = await Promise.all(
          toProbe.map(async (c): Promise<EvaluatedStream> => {
            const probe = await probeCandidatePlayability(
              c.rawUrl,
              c.requestHeaders,
              PROBE_BUDGET_MS
            );
            const built = this.buildCandidateStream(
              c,
              meta,
              target,
              baseUrl,
              accessKey,
              rawMode,
              bingeGroup,
              probe.detectedResolution
            );
            return {
              stream: built.stream,
              score: built.score,
              verdict: probe.verdict,
              serverName: c.server.name,
              httpStatus: probe.httpStatus,
            };
          })
        );

        const tailResults: EvaluatedStream[] = unprobed.map((c) => {
          const built = this.buildCandidateStream(c, meta, target, baseUrl, accessKey, rawMode, bingeGroup);
          return {
            stream: built.stream,
            score: built.score,
            verdict: 'timeout',
            serverName: c.server.name,
          };
        });

        evaluated = [...probedResults, ...tailResults];
      }

      const healthy = evaluated.filter((e) => e.verdict === 'ok');
      const unverified = evaluated.filter((e) => e.verdict === 'timeout');
      const dead = evaluated.filter((e) => e.verdict === 'dead');

      if (dead.length > 0) {
        console.log(
          `[Movy Probe] Filtered ${dead.length} broken mirror(s) for "${meta.title}": ${dead
            .map((d) => `${d.serverName}(HTTP ${d.httpStatus || 'ERR'})`)
            .join(', ')}`
        );
      }

      let selected: EvaluatedStream[];
      if (healthy.length > 0) {
        // Put verified working streams strictly ahead of slow/unverified ones; drop dead 403/404/503 mirrors
        healthy.sort((a, b) => b.score - a.score);
        unverified.sort((a, b) => b.score - a.score);
        selected = [...healthy, ...unverified];
      } else if (unverified.length > 0) {
        unverified.sort((a, b) => b.score - a.score);
        selected = unverified;
      } else {
        // Safety fallback: never return completely empty if every mirror transiently errored
        evaluated.sort((a, b) => b.score - a.score);
        selected = evaluated;
      }

      const finalStreams = selected.map((r) => r.stream);

      // Bounded 90s cache so immediate replays/retries return in ~1ms
      if (finalStreams.length > 0) {
        if (this.streamCache.size >= STREAM_CACHE_MAX_ENTRIES) {
          const oldestKey = this.streamCache.keys().next().value;
          if (oldestKey) this.streamCache.delete(oldestKey);
        }
        this.streamCache.set(cacheKey, {
          streams: finalStreams,
          cachedAt: Date.now(),
        });
      }

      return finalStreams;
    } catch (err) {
      console.error('[Movy Provider Error]', err);
      return [];
    }
  }
}
