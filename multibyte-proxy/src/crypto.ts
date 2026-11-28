import * as crypto from 'crypto';

export interface EncryptedTokenPayload {
  d: string;                              // Destination URL
  h?: Record<string, string>;             // Request headers to forward upstream
  r?: Record<string, string>;             // Response headers to inject downstream
  fn?: string;                            // Optional filename hint
  exp?: number;                           // Optional unix timestamp (seconds) expiry
  ip?: string;                            // Optional client IP restriction
}

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function deriveKey(secret: string): Buffer {
  const seed = secret || EPHEMERAL_FALLBACK_SECRET;
  return crypto.createHash('sha256').update(`multibyte-proxy:${seed}`).digest();
}

/**
 * Encrypt a proxy payload into an authenticated URL-safe AES-256-GCM token.
 * Format: base64url(iv[12] || authTag[16] || ciphertext)
 */
export function encryptToken(payload: EncryptedTokenPayload, secret: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64url');
}

/**
 * Decrypt and verify an AES-256-GCM proxy token.
 * Returns null if tampered, wrong key, malformed, or expired.
 */
export function decryptToken(token: string, secret: string): EncryptedTokenPayload | null {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 29) return null;

    const iv = raw.subarray(0, 12);
    const authTag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);

    const key = deriveKey(secret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as EncryptedTokenPayload;
    if (!parsed || typeof parsed.d !== 'string' || !parsed.d.startsWith('http')) {
      return null;
    }

    if (typeof parsed.exp === 'number' && parsed.exp > 0) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec > parsed.exp) {
        return null;
      }
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * Timing-safe password check to prevent timing attacks on API_PASSWORD.
 */
export function verifyPassword(provided: string | undefined | null, expected: string): boolean {
  if (!expected) return true;
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Try decoding a URL-safe base64 string into an http(s) URL.
 * Used for seamless Movy /proxy/hls?d=<base64url> unwrapping and compatibility.
 */
export function tryDecodeBase64Url(value: string): string | null {
  if (!value || value.startsWith('http://') || value.startsWith('https://')) {
    return null;
  }
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8').trim();
    if (decoded.startsWith('http://') || decoded.startsWith('https://')) {
      return decoded;
    }
  } catch {}
  return null;
}
