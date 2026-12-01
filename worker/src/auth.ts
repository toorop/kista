import type { KistaConfig } from "./types.js";

interface JwkKey {
  kid: string;
  kty: string;
  alg?: string;
  n: string;
  e: string;
}

interface JwksCache {
  teamDomain: string;
  expiresAt: number;
  keys: Map<string, CryptoKey>;
}

let jwksCache: JwksCache | null = null;

function base64UrlToUint8Array(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonSegment<T>(segment: string): T {
  const bytes = base64UrlToUint8Array(segment);
  const json = new TextDecoder().decode(bytes);
  return JSON.parse(json) as T;
}

function extractCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

async function getAccessPublicKeys(teamDomain: string): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  if (jwksCache && jwksCache.teamDomain === teamDomain && jwksCache.expiresAt > now) {
    return jwksCache.keys;
  }

  const res = await fetch(`${teamDomain}/cdn-cgi/access/certs`, {
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
  }

  const data = (await res.json()) as { keys?: JwkKey[] };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of data.keys ?? []) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    keys.set(jwk.kid, key);
  }

  jwksCache = {
    teamDomain,
    expiresAt: now + 60 * 60 * 1000,
    keys,
  };
  return keys;
}

export interface AuthResult {
  ok: boolean;
  email?: string;
  error?: string;
}

/**
 * Optional defense-in-depth Cloudflare Access JWT verification.
 * Enabled automatically when both ACCESS_TEAM_DOMAIN and ACCESS_AUD are configured.
 */
export async function verifyCloudflareAccess(
  request: Request,
  config: KistaConfig
): Promise<AuthResult> {
  const headerEmail = request.headers.get("Cf-Access-Authenticated-User-Email") ?? undefined;

  if (!config.accessTeamDomain || !config.accessAud) {
    return { ok: true, email: headerEmail };
  }

  const token =
    request.headers.get("Cf-Access-Jwt-Assertion") ||
    extractCookie(request.headers.get("Cookie"), "CF_Authorization");

  if (!token) {
    return { ok: false, error: "Missing Cloudflare Access JWT" };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, error: "Malformed JWT" };
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: { kid?: string; alg?: string };
  let payload: { aud?: string | string[]; iss?: string; exp?: number; email?: string };
  try {
    header = decodeJsonSegment(headerB64);
    payload = decodeJsonSegment(payloadB64);
  } catch {
    return { ok: false, error: "Invalid JWT encoding" };
  }

  if (header.alg !== "RS256" || !header.kid) {
    return { ok: false, error: "Unsupported JWT algorithm" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < nowSec - 30) {
    return { ok: false, error: "Access token expired" };
  }

  const expectedIss = config.accessTeamDomain;
  if (payload.iss !== expectedIss) {
    return { ok: false, error: "Invalid JWT issuer" };
  }

  const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (!audList.includes(config.accessAud)) {
    return { ok: false, error: "Invalid JWT audience" };
  }

  try {
    let keys = await getAccessPublicKeys(config.accessTeamDomain);
    let key = keys.get(header.kid);
    if (!key) {
      // Force refresh once on key rotation
      jwksCache = null;
      keys = await getAccessPublicKeys(config.accessTeamDomain);
      key = keys.get(header.kid);
    }
    if (!key) {
      return { ok: false, error: "Unknown signing key" };
    }

    const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signature = base64UrlToUint8Array(sigB64);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      signedData
    );
    if (!valid) {
      return { ok: false, error: "Invalid JWT signature" };
    }

    return { ok: true, email: payload.email || headerEmail };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "JWT verification failed" };
  }
}
