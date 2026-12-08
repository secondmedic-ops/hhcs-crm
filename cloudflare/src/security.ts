// Browser security for every response the Worker returns: HTTP -> HTTPS, HSTS, Content-Security-Policy and the
// usual hardening headers. Pages go through the Worker (wrangler.jsonc run_worker_first); hashed files under
// /assets/* are served directly and get their headers from public/_headers.
import type { Env } from './env';

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
// The Android app (Capacitor) runs its pages on these origins and calls the live API across origins.
const APP_ORIGINS = new Set(['https://localhost', 'http://localhost', 'capacitor://localhost']);
// No third-party scripts: the error tracker on system-tracker.secondmedic.workers.dev (the retired Cloudflare account)
// was removed on 8 Dec 2026. A script origin listed here could run code inside CareDesk, next to the login session.
const GEMINI = 'generativelanguage.googleapis.com';

/** Plain-HTTP request on the live host -> permanent redirect to HTTPS (method kept). MyOperator webhooks are left
 *  alone so a webhook saved with http:// keeps working; local runs (wrangler dev on 127.0.0.1) are never redirected. */
export function httpsRedirect(req: Request, url: URL): Response | null {
  if (url.protocol !== 'http:' || LOCAL.test(url.hostname) || url.pathname.startsWith('/webhooks/')) return null;
  const to = new URL(url);
  to.protocol = 'https:';
  return new Response(null, { status: req.method === 'GET' || req.method === 'HEAD' ? 301 : 308, headers: { Location: to.toString() } });
}

export function contentSecurityPolicy(url: URL, env: Pick<Env, 'SUPABASE_URL'>): string {
  const secure = url.protocol === 'https:';
  let supabase = '';
  try { supabase = env.SUPABASE_URL ? new URL(env.SUPABASE_URL).origin : ''; } catch { /* unset in local runs */ }
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://*.openstreetmap.org https://*.tile.osm.org https://tile.osm.org https://*.tile.openstreetmap.fr https://tile.openstreetmap.fr https://unpkg.com https://cdnjs.cloudflare.com",
    "media-src 'self' data: blob:",
    `connect-src 'self' ${secure ? 'wss' : 'ws'}://${url.host} ${supabase} wss://${GEMINI} https://${GEMINI} https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://*.openstreetmap.org https://*.tile.openstreetmap.fr https://tile.openstreetmap.fr`.replace(/ +/g, ' '),
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(secure ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/** The Origin allowed to read this response from another site, else null: CareDesk's own host (and APP_URL), the
 *  Android app, and local runs. Logins travel as Bearer tokens, not cookies, so this is a second wall. */
export function corsOrigin(req: Request, url: URL, env: Pick<Env, 'APP_URL'>): string | null {
  const origin = req.headers.get('origin');
  if (!origin) return null;
  if (origin === url.origin || APP_ORIGINS.has(origin)) return origin;
  try {
    const o = new URL(origin);
    if (LOCAL.test(o.hostname)) return origin;
    if (env.APP_URL && new URL(env.APP_URL).origin === origin) return origin;
  } catch { /* not a URL */ }
  return null;
}

/** Adds the security headers. WebSocket upgrades (101) pass through untouched. */
export function secure(res: Response, url: URL, env: Pick<Env, 'SUPABASE_URL' | 'APP_URL'>, req?: Request): Response {
  if (res.status === 101 || (res as Response & { webSocket?: unknown }).webSocket) return res;
  const out = new Response(res.body, res);
  const h = out.headers;
  if (url.protocol === 'https:') h.set('Strict-Transport-Security', 'max-age=31536000');
  h.set('Content-Security-Policy', contentSecurityPolicy(url, env));
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'DENY');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Permissions-Policy', 'microphone=(self), geolocation=(self), camera=(), payment=(), usb=()');
  const origin = req ? corsOrigin(req, url, env) : null;
  if (origin && !h.has('Access-Control-Allow-Origin')) h.set('Access-Control-Allow-Origin', origin);
  h.append('Vary', 'Origin');
  return out;
}

/** Detects automated scanner probes and exploit attempts trying to discover sensitive files, CMS backdoors or config. */
export function isScannerProbe(pathname: string): boolean {
  const p = pathname.toLowerCase();
  // Hidden / dotfiles (e.g. /.env, /.git, /.svn, /.aws, /.DS_Store)
  if (p.startsWith('/.') && !p.startsWith('/.well-known/')) return true;
  // Script / server backdoors outside normal app assets
  if (/\.(php|asp|aspx|jsp|cgi|env|git|bak|old|sql|ini|yml|yaml|config|sh|bat)$/i.test(p)) return true;
  // Common automated scanner exploit endpoints
  if (/^\/(wp-admin|wp-login|xmlrpc|phpmyadmin|adminer|solr|cgi-bin|etc\/passwd)/i.test(p)) return true;
  // Unmapped actuator endpoints (only /api/actuator/health* are valid in this API)
  if (/^\/actuator(\/|$)/i.test(p) || (/^\/api\/actuator\//i.test(p) && !/^\/api\/actuator\/health(\/|$)/i.test(p))) return true;
  return false;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const rateLimitMap = new Map<string, RateLimitBucket>();
const userRateLimitMap = new Map<string, RateLimitBucket>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_UNAUTH_PER_MINUTE = 120;
const MAX_AUTH_PER_MINUTE = 600;

/** Client IP resolver */
export function clientIp(req: Request): string {
  return (
    req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    '127.0.0.1'
  );
}

/** Rate limiter for unauthenticated requests and public endpoints.
 * Returns null if allowed, or a 429 Response if rate limit is exceeded. */
export function checkPublicRateLimit(req: Request, url: URL): Response | null {
  const ip = clientIp(req);
  if (LOCAL.test(ip) || LOCAL.test(url.hostname)) return null;

  const now = Date.now();
  const bucket = rateLimitMap.get(ip);
  if (!bucket || now > bucket.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    if (rateLimitMap.size > 2000) {
      for (const [k, v] of rateLimitMap.entries()) {
        if (now > v.resetAt) rateLimitMap.delete(k);
      }
    }
    return null;
  }

  bucket.count++;
  if (bucket.count > MAX_UNAUTH_PER_MINUTE) return tooMany(bucket.resetAt, now);
  return null;
}

/** Rate limiter for authenticated API requests, keyed by the signed-in user id.
 *  Public endpoints and unauthenticated traffic use publicRateLimit; once a session
 *  exists the user bucket applies so a compromised or abusive login cannot hammer
 *  batch / data / rpc endpoints. Returns null if allowed, or a 429 Response. */
export function checkUserRateLimit(userId: string): Response | null {
  const now = Date.now();
  const bucket = userRateLimitMap.get(userId);
  if (!bucket || now > bucket.resetAt) {
    userRateLimitMap.set(userId, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return null;
  }
  bucket.count++;
  if (bucket.count > MAX_AUTH_PER_MINUTE) return tooMany(bucket.resetAt, now);
  return null;
}

export async function publicRateLimit(req: Request, url: URL, env: Pick<Env, 'PUBLIC_LIMITER'>): Promise<Response | null> {
  const local = checkPublicRateLimit(req, url);
  if (local || !env.PUBLIC_LIMITER) return local;
  const ip = clientIp(req);
  if (LOCAL.test(ip) || LOCAL.test(url.hostname)) return null;
  try {
    const { success } = await env.PUBLIC_LIMITER.limit({ key: ip });
    if (success) return null;
  } catch {
    return null;
  }
  const now = Date.now();
  return tooMany(now + RATE_LIMIT_WINDOW_MS, now);
}

function tooMany(resetAt: number, now: number): Response {
  const retrySecs = Math.max(1, Math.ceil((resetAt - now) / 1000));
  return new Response(
    JSON.stringify({ status: 429, error: 'Too Many Requests', message: 'Too many requests. Please slow down.' }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(retrySecs),
        'X-RateLimit-Limit': String(MAX_UNAUTH_PER_MINUTE),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(Math.ceil(resetAt / 1000)),
      },
    }
  );
}

/** Reset rate limit buckets (for testing) */
export function resetRateLimitsForTesting() {
  rateLimitMap.clear();
  userRateLimitMap.clear();
}


/** Compares a presented webhook key with the expected one without stopping at the first different character, so the
 *  answer time does not tell how much of a guessed key was right. False when either is empty. */
export function sameSecret(got: string | null | undefined, expected: string | null | undefined): boolean {
  if (!got || !expected) return false;
  const a = new TextEncoder().encode(got);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i];
  return diff === 0;
}
