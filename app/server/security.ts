import crypto from 'node:crypto';
import type http from 'node:http';
import type { RequestHandler } from 'express';

export const COOKIE_NAME = 'ai_orchestrator_token';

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

export function hasRequestToken(headers: http.IncomingHttpHeaders, token: string): boolean {
  const authHeader = typeof headers.authorization === 'string' ? headers.authorization : undefined;
  if (tokensMatch(token, extractBearerToken(authHeader))) {
    return true;
  }
  const cookieHeader = typeof headers.cookie === 'string' ? headers.cookie : undefined;
  const cookies = parseCookieHeader(cookieHeader);
  return tokensMatch(token, cookies[COOKIE_NAME]);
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
    if (req.method === 'GET' && req.path === '/') {
      const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
      if (tokensMatch(token, queryToken)) {
        res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`);
        next();
        return;
      }
    }
    res.status(401).json({ error: 'unauthorized' });
  };
}
