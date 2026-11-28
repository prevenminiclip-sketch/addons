import * as net from 'net';
import * as tls from 'tls';
import * as http from 'http';
import * as https from 'https';
import { Readable } from 'stream';
import { URL } from 'url';

// Shared keep-alive agents for low-latency connection reuse across parallel byte-range chunks
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 128,
  maxFreeSockets: 32,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 128,
  maxFreeSockets: 32,
});

export interface UpstreamFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  redirect?: 'follow' | 'manual';
  socksProxy?: string;
  signal?: AbortSignal;
}

export interface UpstreamResponse {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  resolvedRequestHeaders: Record<string, string>;
  stream: Readable;
  destroy: () => void;
  buffer: (readTimeoutMs?: number) => Promise<Buffer>;
  text: (readTimeoutMs?: number) => Promise<string>;
  json: (readTimeoutMs?: number) => Promise<any>;
}

/**
 * Extract registrable-ish root domain (last 2 labels) to decide whether to preserve
 * Authorization headers across redirects (e.g., members.easynews.com -> dl12.easynews.com).
 */
function sameBaseDomain(hostA: string, hostB: string): boolean {
  const a = hostA.toLowerCase();
  const b = hostB.toLowerCase();
  if (a === b) return true;
  const partsA = a.split('.');
  const partsB = b.split('.');
  if (partsA.length < 2 || partsB.length < 2) return false;
  return (
    partsA[partsA.length - 1] === partsB[partsB.length - 1] &&
    partsA[partsA.length - 2] === partsB[partsB.length - 2]
  );
}

/**
 * Normalize headers and lift embedded URL credentials (https://user:pass@host/...)
 * into an explicit Basic Authorization header so redirects and keep-alive work cleanly.
 */
export function prepareUrlAndHeaders(
  rawUrl: string,
  inputHeaders: Record<string, string> = {}
): { cleanUrl: string; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(inputHeaders)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      headers[k] = String(v);
    }
  }

  const parsed = new URL(rawUrl);
  const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');

  if ((parsed.username || parsed.password) && !hasAuthHeader) {
    const user = decodeURIComponent(parsed.username);
    const pass = decodeURIComponent(parsed.password);
    const basic = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
    headers['Authorization'] = `Basic ${basic}`;
  }

  // Strip credentials from URL string after lifting them to Authorization header
  if (parsed.username || parsed.password) {
    parsed.username = '';
    parsed.password = '';
  }

  const hasUA = Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent');
  if (!hasUA) {
    headers['User-Agent'] =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  }

  return { cleanUrl: parsed.toString(), headers };
}

function connectSocks5(
  targetHost: string,
  targetPort: number,
  proxyHost: string,
  proxyPort: number,
  timeoutMs: number
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const socket = net.connect(proxyPort, proxyHost);

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        socket.destroy();
        reject(new Error(`SOCKS5 connect to ${targetHost}:${targetPort} timed out`));
      }
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
    };

    let state = 0;

    socket.on('connect', () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });

    socket.on('data', (chunk) => {
      if (state === 0) {
        if (chunk.length < 2 || chunk[0] !== 0x05 || chunk[1] !== 0x00) {
          if (!finished) {
            finished = true;
            cleanup();
            socket.destroy();
            return reject(new Error('SOCKS5 auth rejected'));
          }
        }
        state = 1;
        const hostBuf = Buffer.from(targetHost, 'utf8');
        const reqBuf = Buffer.alloc(4 + 1 + hostBuf.length + 2);
        reqBuf[0] = 0x05;
        reqBuf[1] = 0x01;
        reqBuf[2] = 0x00;
        reqBuf[3] = 0x03;
        reqBuf[4] = hostBuf.length;
        hostBuf.copy(reqBuf, 5);
        reqBuf.writeUInt16BE(targetPort, 5 + hostBuf.length);
        socket.write(reqBuf);
      } else if (state === 1) {
        if (chunk.length < 2 || chunk[0] !== 0x05 || chunk[1] !== 0x00) {
          if (!finished) {
            finished = true;
            cleanup();
            socket.destroy();
            return reject(new Error(`SOCKS5 CONNECT failed (rep=${chunk[1]})`));
          }
        }
        if (!finished) {
          finished = true;
          cleanup();
          resolve(socket);
        }
      }
    });

    socket.on('error', (err) => {
      if (!finished) {
        finished = true;
        cleanup();
        reject(err);
      }
    });
  });
}

function wrapResponse(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  finalUrl: string,
  resolvedRequestHeaders: Record<string, string>,
  defaultTimeoutMs: number
): UpstreamResponse {
  const status = res.statusCode || 0;
  const ok = (status >= 200 && status < 300) || status === 206;
  let cachedBuf: Buffer | null = null;

  const destroy = () => {
    try {
      res.destroy();
    } catch {}
    try {
      req.destroy();
    } catch {}
  };

  const buffer = (readTimeoutMs = defaultTimeoutMs): Promise<Buffer> => {
    if (cachedBuf) return Promise.resolve(cachedBuf);
    const chunks: Buffer[] = [];
    return new Promise<Buffer>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          destroy();
          reject(new Error(`Upstream read timed out after ${readTimeoutMs}ms`));
        }
      }, readTimeoutMs);

      res.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on('end', () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          cachedBuf = Buffer.concat(chunks);
          resolve(cachedBuf);
        }
      });
      res.on('error', (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  };

  const text = async (readTimeoutMs?: number) => (await buffer(readTimeoutMs)).toString('utf8');
  const json = async (readTimeoutMs?: number) => JSON.parse(await text(readTimeoutMs));

  return {
    ok,
    status,
    statusText: res.statusMessage || '',
    url: finalUrl,
    headers: res.headers,
    resolvedRequestHeaders,
    stream: res,
    destroy,
    buffer,
    text,
    json,
  };
}

function stripHeaderCI(headers: Record<string, string>, name: string): Record<string, string> {
  const lower = name.toLowerCase();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Fetch an upstream HTTP/HTTPS URL with keep-alive pooling, abort signal support,
 * optional SOCKS5 tunneling, and safe redirect/auth/cookie handling for Premiumize, Easynews, and Movy CDNs.
 */
export async function fetchUpstream(
  urlStr: string,
  options: UpstreamFetchOptions = {},
  redirectDepth = 0,
  cookieJar: Map<string, string> = new Map()
): Promise<UpstreamResponse> {
  if (options.signal?.aborted) {
    throw new Error('Request aborted');
  }

  const { cleanUrl, headers } = prepareUrlAndHeaders(urlStr, options.headers || {});
  const targetUrl = new URL(cleanUrl);
  const isHttps = targetUrl.protocol === 'https:';
  const targetPort = targetUrl.port ? parseInt(targetUrl.port, 10) : isHttps ? 443 : 80;
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxRedirects = options.maxRedirects ?? 8;

  // Apply any cookies collected from earlier redirect hops (common with Easynews)
  if (cookieJar.size > 0 && !Object.keys(headers).some((k) => k.toLowerCase() === 'cookie')) {
    headers['Cookie'] = Array.from(cookieJar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  let customSocket: net.Socket | undefined;
  if (options.socksProxy) {
    const [proxyHost, proxyPortStr] = options.socksProxy.replace(/^socks5h?:\/\//i, '').split(':');
    const proxyPort = parseInt(proxyPortStr || '40000', 10);
    const rawSocket = await connectSocks5(
      targetUrl.hostname,
      targetPort,
      proxyHost || '127.0.0.1',
      proxyPort,
      timeoutMs
    );
    customSocket = isHttps
      ? tls.connect({ socket: rawSocket, servername: targetUrl.hostname })
      : rawSocket;
  }

  return new Promise<UpstreamResponse>((resolve, reject) => {
    let settled = false;
    const client = isHttps ? https : http;

    const reqOptions: https.RequestOptions = {
      hostname: targetUrl.hostname,
      port: targetPort,
      path: targetUrl.pathname + targetUrl.search,
      method: options.method || 'GET',
      headers,
      agent: customSocket ? false : isHttps ? httpsAgent : httpAgent,
      ...(customSocket ? { createConnection: () => customSocket! } : {}),
    };

    const req = client.request(reqOptions, (res) => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }

      if (settled) {
        res.destroy();
        return;
      }

      // Collect Set-Cookie headers across redirect hops
      const setCookies = res.headers['set-cookie'];
      if (Array.isArray(setCookies)) {
        for (const sc of setCookies) {
          const firstPart = sc.split(';')[0];
          const eqIdx = firstPart.indexOf('=');
          if (eqIdx > 0) {
            cookieJar.set(firstPart.slice(0, eqIdx).trim(), firstPart.slice(eqIdx + 1).trim());
          }
        }
      }

      const statusCode = res.statusCode || 0;
      if (
        options.redirect !== 'manual' &&
        [301, 302, 303, 307, 308].includes(statusCode) &&
        res.headers.location &&
        redirectDepth < maxRedirects
      ) {
        settled = true;
        res.resume();
        const nextUrlObj = new URL(res.headers.location, cleanUrl);
        let nextHeaders = { ...headers };

        // Strip Authorization if redirecting to a different base domain (e.g. signed CDN URL)
        if (!sameBaseDomain(targetUrl.hostname, nextUrlObj.hostname)) {
          nextHeaders = stripHeaderCI(nextHeaders, 'authorization');
          nextHeaders = stripHeaderCI(nextHeaders, 'cookie');
          cookieJar.clear();
        }
        nextHeaders = stripHeaderCI(nextHeaders, 'host');

        const nextMethod = statusCode === 303 ? 'GET' : options.method || 'GET';
        resolve(
          fetchUpstream(
            nextUrlObj.toString(),
            { ...options, method: nextMethod, headers: nextHeaders },
            redirectDepth + 1,
            cookieJar
          )
        );
        return;
      }

      settled = true;
      resolve(wrapResponse(req, res, cleanUrl, headers, timeoutMs));
    });

    const onAbort = () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error('Request aborted'));
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy();
        settled = true;
        return reject(new Error('Request aborted'));
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
        req.destroy();
        reject(new Error(`Upstream request to ${targetUrl.hostname} timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    req.on('error', (err) => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.end();
  });
}
