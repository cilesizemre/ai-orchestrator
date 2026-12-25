import crypto from 'node:crypto';
import type http from 'node:http';
import type { RequestHandler } from 'express';
import { WS_PROTOCOL, WS_TOKEN_PROTOCOL_PREFIX } from '../shared/wsAuth.js';

export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function tokensMatch(expected: string, candidate: string | undefined): boolean {
  if (!candidate) {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) {
    return undefined;
  }
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) {
    return undefined;
  }
  return header.slice(prefix.length).trim();
}

export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host || port <= 0) {
    return false;
  }
  const normalized = host.toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) {
    return true;
  }
  if (port <= 0) {
    return false;
  }
  const normalized = origin.toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`;
}

export function hasRequestToken(headers: http.IncomingHttpHeaders, token: string): boolean {
  const authHeader = typeof headers.authorization === 'string' ? headers.authorization : undefined;
  return tokensMatch(token, extractBearerToken(authHeader));
}

export function extractWebSocketProtocolToken(header: string | undefined): string | undefined {
  if (!header) {
    return undefined;
  }
  for (const part of header.split(',')) {
    const protocol = part.trim();
    if (protocol.startsWith(WS_TOKEN_PROTOCOL_PREFIX)) {
      return protocol.slice(WS_TOKEN_PROTOCOL_PREFIX.length);
    }
  }
  return undefined;
}

export function hasWebSocketToken(headers: http.IncomingHttpHeaders, token: string): boolean {
  const protocolHeader = typeof headers['sec-websocket-protocol'] === 'string'
    ? headers['sec-websocket-protocol']
    : undefined;
  return tokensMatch(token, extractWebSocketProtocolToken(protocolHeader)) || hasRequestToken(headers, token);
}

export function selectWebSocketProtocol(offered: ReadonlySet<string>): string | false {
  return offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false;
}

export function checkHost(getPort: () => number): RequestHandler {
  return (req, res, next) => {
    if (!isAllowedHost(req.headers.host, getPort())) {
      res.status(403).json({ error: 'forbidden host' });
      return;
    }
    next();
  };
}

export function requireToken(token: string): RequestHandler {
  return (req, res, next) => {
    if (hasRequestToken(req.headers, token)) {
      next();
      return;
    }
    res.status(401).json({ error: 'unauthorized' });
  };
}

export function contentSecurityPolicy(port: number): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function setContentSecurityPolicy(getPort: () => number): RequestHandler {
  return (_req, res, next) => {
    res.setHeader('Content-Security-Policy', contentSecurityPolicy(getPort()));
    next();
  };
}
