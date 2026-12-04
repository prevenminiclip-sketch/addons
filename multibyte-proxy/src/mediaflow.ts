import * as http from 'http';
import { URL } from 'url';
import { ProxyConfig } from './config';
import { decryptToken, encryptToken, tryDecodeBase64Url, verifyPassword } from './crypto';
import { fetchUpstream } from './upstream';

export interface ResolvedProxyRequest {
  destinationUrl: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  filename?: string;
  authenticatedByToken: boolean;
}

export interface GenerateUrlItem {
  destination_url: string;
  endpoint?: string;
  filename?: string;
  query_params?: Record<string, string>;
  request_headers?: Record<string, string>;
  response_headers?: Record<string, string>;
}

export interface GenerateUrlsRequestBody {
  mediaflow_proxy_url?: string;
  api_password?: string;
  expiration?: number;
  ip?: string;
  urls?: GenerateUrlItem[];
  // Single-URL aliases (/generate_url)
  destination_url?: string;
  endpoint?: string;
  filename?: string;
  query_params?: Record<string, string>;
  request_headers?: Record<string, string>;
  response_headers?: Record<string, string>;
}

let cachedPublicIp: { ip: string; fetchedAt: number } | null = null;
const IP_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Unwrap Movy's own /proxy/hls/...?d=<base64url>&ref=<base64url> URLs to eliminate
 * double-proxying when AIOStreams routes Movy streams through multibyte-proxy.
 */
export function unwrapMovyProxyUrl(
  rawUrl: string,
  existingHeaders: Record<string, string> = {}
): { url: string; headers: Record<string, string>; unwrapped: boolean } {
  const headers: Record<string, string> = { ...existingHeaders };
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.includes('/proxy/hls')) {
      const d = parsed.searchParams.get('d');
      if (d) {
        const decoded = tryDecodeBase64Url(d);
        if (decoded) {
          const rawRef = parsed.searchParams.get('ref');
          if (rawRef && !Object.keys(headers).some((k) => k.toLowerCase() === 'referer')) {
            const decodedRef = tryDecodeBase64Url(rawRef) || rawRef;
            headers['Referer'] = decodedRef;
            try {
              headers['Origin'] = new URL(decodedRef).origin;
            } catch {}
          }
          return { url: decoded, headers, unwrapped: true };
        }
      }
    }
  } catch {}
  return { url: rawUrl, headers, unwrapped: false };
}

export function isLikelyHlsUrl(urlStr: string, endpointHint?: string): boolean {
  if (endpointHint && endpointHint.toLowerCase().includes('/proxy/hls')) {
    return true;
  }
  const clean = urlStr.split('?')[0].toLowerCase();
  return clean.endsWith('.m3u8');
}

export function isLikelyDashUrl(urlStr: string, endpointHint?: string): boolean {
  if (
    endpointHint &&
    (endpointHint.toLowerCase().includes('/proxy/mpd') ||
      endpointHint.toLowerCase().includes('/proxy/dash'))
  ) {
    return true;
  }
  const clean = urlStr.split('?')[0].toLowerCase();
  return clean.endsWith('.mpd');
}

function sanitizeFilename(name?: string): string | undefined {
  if (!name) return undefined;
  const base = name.split('/').pop()?.split('\\').pop()?.split('?')[0]?.trim();
  if (!base || base === '.' || base === '..') return undefined;
  // Keep readable characters and extension; strip path/control chars
  const safe = base.replace(/[^\w.\-()[\] +]/g, '_').slice(0, 180);
  return safe || undefined;
}

export function getRequestBaseUrl(req: http.IncomingMessage, config: ProxyConfig): string {
  if (config.publicUrl) {
    return config.publicUrl;
  }
  const proto =
    ((req.headers['x-forwarded-proto'] as string) || '').split(',')[0].trim() ||
    ((req.socket as any).encrypted ? 'https' : 'http');
  const host =
    ((req.headers['x-forwarded-host'] as string) || '').split(',')[0].trim() ||
    req.headers.host ||
    `localhost:${config.port}`;
  const prefix = ((req.headers['x-forwarded-prefix'] as string) || '')
    .split(',')[0]
    .trim()
    .replace(/\/+$/, '');
  return `${proto}://${host}${prefix}`;
}

export async function resolvePublicIp(config: ProxyConfig): Promise<string> {
  if (config.publicIp) {
    return config.publicIp;
  }
  if (cachedPublicIp && Date.now() - cachedPublicIp.fetchedAt < IP_CACHE_TTL_MS) {
    return cachedPublicIp.ip;
  }

  const providers = [
    { url: 'https://api.ipify.org?format=json', isJson: true },
    { url: 'https://ipv4.icanhazip.com', isJson: false },
    { url: 'https://ifconfig.me/ip', isJson: false },
  ];

  for (const p of providers) {
    try {
      const res = await fetchUpstream(p.url, {
        timeoutMs: 5000,
        socksProxy: config.socksProxy || undefined,
      });
      if (!res.ok) {
        res.destroy();
        continue;
      }
      const raw = (await res.text(5000)).trim();
      const ip = p.isJson ? String(JSON.parse(raw).ip || '').trim() : raw;
      if (ip && /^[0-9a-fA-F.:]+$/.test(ip)) {
        cachedPublicIp = { ip, fetchedAt: Date.now() };
        return ip;
      }
    } catch {
      // Try next provider
    }
  }

  throw new Error('Unable to determine proxy public IP');
}

export function buildGeneratedProxyUrl(
  item: GenerateUrlItem,
  baseProxyUrl: string,
  config: ProxyConfig,
  options: {
    encrypt: boolean;
    apiPassword?: string;
    expiration?: number;
    ip?: string;
  }
): string {
  const cleanBase = baseProxyUrl.replace(/\/+$/, '');
  const unwrapped = unwrapMovyProxyUrl(item.destination_url, item.request_headers || {});
  const destUrl = unwrapped.url;
  const reqHeaders = unwrapped.headers;
  const resHeaders = item.response_headers || {};
  const isHls = isLikelyHlsUrl(destUrl, item.endpoint);
  const isDash = !isHls && isLikelyDashUrl(destUrl, item.endpoint);
  const safeFilename = sanitizeFilename(item.filename);

  // Pick optimal endpoint: HLS -> /proxy/hls/manifest.m3u8, DASH -> /proxy/dash/manifest.mpd, progressive -> /proxy/stream
  let targetPath: string;
  if (isHls) {
    targetPath = '/proxy/hls/manifest.m3u8';
  } else if (isDash) {
    targetPath = '/proxy/dash/manifest.mpd';
  } else if (safeFilename) {
    targetPath = `/proxy/stream/${encodeURIComponent(safeFilename)}`;
  } else {
    targetPath = '/proxy/stream';
  }

  if (options.encrypt) {
    const exp =
      typeof options.expiration === 'number' && options.expiration > 0
        ? Math.floor(Date.now() / 1000) + options.expiration
        : undefined;
    const token = encryptToken(
      {
        d: destUrl,
        h: Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined,
        r: Object.keys(resHeaders).length > 0 ? resHeaders : undefined,
        fn: safeFilename,
        exp,
        ip: options.ip,
      },
      options.apiPassword || config.apiPassword
    );
    return `${cleanBase}${targetPath}?token=${encodeURIComponent(token)}`;
  }

  // Standard MediaFlow unencrypted query format (d=, api_password=, h_*, r_*)
  const params = new URLSearchParams();
  params.set('d', destUrl);

  const pass = item.query_params?.api_password || options.apiPassword || '';
  if (pass) {
    params.set('api_password', pass);
  }
  if (item.query_params) {
    for (const [k, v] of Object.entries(item.query_params)) {
      if (k !== 'api_password' && k !== 'd' && v !== undefined && v !== null) {
        params.set(k, String(v));
      }
    }
  }
  if (safeFilename && (isHls || isDash)) {
    params.set('fn', safeFilename);
  }
  for (const [k, v] of Object.entries(reqHeaders)) {
    if (v) params.set(`h_${k}`, v);
  }
  for (const [k, v] of Object.entries(resHeaders)) {
    if (v) params.set(`r_${k}`, v);
  }

  return `${cleanBase}${targetPath}?${params.toString()}`;
}

/**
 * Parse and authenticate an incoming /proxy/stream or /proxy/hls request.
 * Supports:
 *  - Encrypted MediaFlow token (?token=...)
 *  - Plain MediaFlow params (?d=<url>&api_password=...&h_*=...&r_*=...)
 *  - Movy legacy base64url params (?d=<base64url>&ref=<base64url>&k=...)
 */
export function resolveIncomingProxyRequest(
  req: http.IncomingMessage,
  parsedUrl: URL,
  config: ProxyConfig
): { ok: true; data: ResolvedProxyRequest } | { ok: false; status: number; error: string } {
  const tokenParam = parsedUrl.searchParams.get('token');

  // 1. Encrypted AES-256-GCM token path
  if (tokenParam) {
    const payload = decryptToken(tokenParam, config.apiPassword);
    if (!payload) {
      return { ok: false, status: 401, error: 'Invalid or expired proxy token' };
    }
    const unwrapped = unwrapMovyProxyUrl(payload.d, payload.h || {});
    return {
      ok: true,
      data: {
        destinationUrl: unwrapped.url,
        requestHeaders: unwrapped.headers,
        responseHeaders: payload.r || {},
        filename: payload.fn || extractFilenameFromPath(parsedUrl.pathname),
        authenticatedByToken: true,
      },
    };
  }

  // 2. Password check for unencrypted query requests
  const providedPass =
    parsedUrl.searchParams.get('api_password') ||
    parsedUrl.searchParams.get('k') ||
    parsedUrl.searchParams.get('key') ||
    (req.headers['x-api-password'] as string | undefined) ||
    extractBearer(req.headers['authorization']);

  if (!verifyPassword(providedPass, config.apiPassword)) {
    return { ok: false, status: 401, error: 'Unauthorized: invalid api_password' };
  }

  // 3. Extract destination URL (supports raw URL or Movy base64url encoding)
  const rawD = parsedUrl.searchParams.get('d') || parsedUrl.searchParams.get('url') || '';
  if (!rawD) {
    return { ok: false, status: 400, error: 'Missing required d (destination URL) parameter' };
  }

  let destinationUrl = rawD.trim();
  if (!destinationUrl.startsWith('http://') && !destinationUrl.startsWith('https://')) {
    const decoded = tryDecodeBase64Url(destinationUrl);
    if (!decoded) {
      return { ok: false, status: 400, error: 'Invalid destination URL' };
    }
    destinationUrl = decoded;
  }

  // 4. Extract custom headers (h_* for upstream request, r_* for downstream response, ref= for Movy)
  const requestHeaders: Record<string, string> = {};
  const responseHeaders: Record<string, string> = {};

  for (const [k, v] of parsedUrl.searchParams.entries()) {
    if (k.startsWith('h_') && k.length > 2) {
      requestHeaders[k.slice(2)] = v;
    } else if (k.startsWith('r_') && k.length > 2) {
      responseHeaders[k.slice(2)] = v;
    }
  }

  const rawRef = parsedUrl.searchParams.get('ref');
  if (rawRef && !Object.keys(requestHeaders).some((k) => k.toLowerCase() === 'referer')) {
    requestHeaders['Referer'] = tryDecodeBase64Url(rawRef) || rawRef;
  }

  const unwrapped = unwrapMovyProxyUrl(destinationUrl, requestHeaders);
  return {
    ok: true,
    data: {
      destinationUrl: unwrapped.url,
      requestHeaders: unwrapped.headers,
      responseHeaders,
      filename:
        sanitizeFilename(parsedUrl.searchParams.get('fn') || undefined) ||
        extractFilenameFromPath(parsedUrl.pathname),
      authenticatedByToken: false,
    },
  };
}

function extractBearer(authHeader?: string): string | undefined {
  if (!authHeader) return undefined;
  if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
  return undefined;
}

function extractFilenameFromPath(pathname: string): string | undefined {
  const m = /^\/proxy\/stream\/(.+)$/i.exec(pathname);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}
