import crypto from 'node:crypto';
import type http from 'node:http';

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const SSE_TOKEN_TTL_MS = 60 * 1000;
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

export interface TicketManager {
  current(): string;
  rotate(): string;
  consume(t: string): boolean;
}

export function createTicketManager(
  initial: string,
  ttlMs: number = DEFAULT_TTL_MS,
  now: () => number = Date.now,
): TicketManager {
  let current = initial;
  let used = false;
  let expiresAt = now() + ttlMs;
  return {
    current(): string {
      return current;
    },
    rotate(): string {
      current = crypto.randomBytes(24).toString('hex');
      used = false;
      expiresAt = now() + ttlMs;
      return current;
    },
    consume(ticket: string): boolean {
      if (used || ticket !== current || now() >= expiresAt) {
        return false;
      }
      used = true;
      return true;
    },
  };
}

const sseTokens = new Map<string, number>();

export function newSseToken(
  ttlMs: number = SSE_TOKEN_TTL_MS,
  now: () => number = Date.now,
): string {
  const value = crypto.randomBytes(24).toString('hex');
  const at = now();
  for (const [token, expiresAt] of sseTokens) {
    if (at >= expiresAt) {
      sseTokens.delete(token);
    }
  }
  sseTokens.set(value, at + ttlMs);
  return value;
}

export function consumeSseToken(token: unknown, now: () => number = Date.now): boolean {
  if (typeof token !== 'string' || token.length === 0) {
    return false;
  }
  const expiresAt = sseTokens.get(token);
  if (expiresAt === undefined) {
    return false;
  }
  sseTokens.delete(token);
  return now() < expiresAt;
}

function hostnameOf(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function portOf(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).port || null;
  } catch {
    return null;
  }
}

export function isAllowedOriginHost(req: http.IncomingMessage): boolean {
  const host = req.headers.host;
  if (typeof host !== 'string' || host.length === 0) {
    return false;
  }
  const hostname = hostnameOf(host);
  if (!hostname || !LOCAL_HOSTNAMES.has(hostname)) {
    return false;
  }
  const origin = req.headers.origin;
  if (origin === undefined) {
    return true;
  }
  if (typeof origin !== 'string') {
    return false;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') {
    return false;
  }
  if (!LOCAL_HOSTNAMES.has(url.hostname.toLowerCase())) {
    return false;
  }
  const hostPort = portOf(host) ?? '80';
  const originPort = url.port || '80';
  return hostPort === originPort;
}
