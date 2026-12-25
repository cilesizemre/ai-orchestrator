import crypto from 'node:crypto';
import type http from 'node:http';
import type { RequestHandler } from 'express';

export function authCookieName(port: number): string {
  return `ai_orchestrator_token_${port}`;
}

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

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) {
    return cookies;
  }
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) {
      continue;
    }
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) {
      cookies[name] = value;
    }
  }
  return cookies;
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

export function hasRequestToken(headers: http.IncomingHttpHeaders, token: string, port: number): boolean {
  const authHeader = typeof headers.authorization === 'string' ? headers.authorization : undefined;
  if (tokensMatch(token, extractBearerToken(authHeader))) {
    return true;
  }
  const cookieHeader = typeof headers.cookie === 'string' ? headers.cookie : undefined;
  const cookies = parseCookieHeader(cookieHeader);
  return tokensMatch(token, cookies[authCookieName(port)]);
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

export function requireToken(token: string, getPort: () => number): RequestHandler {
  return (req, res, next) => {
    const port = getPort();
    if (hasRequestToken(req.headers, token, port)) {
      next();
      return;
    }
    if (req.method === 'GET' && req.path === '/') {
      const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
      if (tokensMatch(token, queryToken)) {
        res.setHeader('Set-Cookie', `${authCookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=/`);
        next();
        return;
      }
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
