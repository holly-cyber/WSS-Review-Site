// Server-side guard for the admin functions behind /console and /pipeline.
//
// The console's sign-in (AuthGate + Netlify Identity) only hides the page in the
// browser. Without a check here, anyone who knows a function URL could call it
// directly — commit to the repo, spend the Anthropic key, post to socials, etc.
// So every admin function is wrapped with `requireAdmin` (classic handlers) or
// `requireAdminV2` (Request/Response handlers), which:
//
//   1. only lets the request through when it carries a valid Netlify Identity
//      token for this site (`Authorization: Bearer <jwt>`, which the console's
//      fetch wrapper in AuthGate.astro attaches automatically), and
//   2. replaces the old `Access-Control-Allow-Origin: *` with an allow-list of
//      this site's own origins.
//
// Public functions (newsletter subscribe, image hosts, wp-img) are not wrapped.

// Origins allowed to call the admin API from a browser. The site's own Netlify
// URLs (URL, DEPLOY_PRIME_URL, DEPLOY_URL) are added at runtime, plus any extra
// comma-separated origins in ADMIN_ALLOWED_ORIGINS.
const STATIC_ORIGINS = [
  'https://reviews.womenssportsstore.com',
  'https://wss-review-site-tool.netlify.app',
];

function allowedOrigins() {
  const extra = String(process.env.ADMIN_ALLOWED_ORIGINS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const site = [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL].filter(Boolean);
  return new Set([...STATIC_ORIGINS, ...site, ...extra].map((o) => o.replace(/\/+$/, '')));
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (allowedOrigins().has(origin)) return true;
  // Deploy previews / branch deploys of the admin site, and local dev.
  if (/^https:\/\/[a-z0-9-]+--wss-review-site-tool\.netlify\.app$/i.test(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function corsHeaders(origin, methods) {
  const h = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': methods || 'GET, POST, OPTIONS',
    Vary: 'Origin',
  };
  if (isAllowedOrigin(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

// Drop any wildcard CORS header a wrapped handler set, then apply ours.
function mergeCors(headers, cors) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!/^access-control-allow-(origin|headers|methods)$/i.test(k)) out[k] = v;
  }
  return { ...out, ...cors };
}

// --- Token verification ----------------------------------------------------
// Netlify decodes a valid Identity token into context.clientContext.user for
// classic functions. Where that isn't populated (Request/Response functions,
// some runtimes) we ask this site's Identity service to resolve the token.
// Verified tokens are cached briefly per warm instance to avoid a round trip
// on every call.
const cache = new Map(); // token -> { user, until }
const CACHE_MS = 5 * 60 * 1000;

function bearer(authHeader) {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim());
  return m ? m[1].trim() : '';
}

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return payload && payload.exp ? payload.exp * 1000 : 0;
  } catch { return 0; }
}

function identityBases(host) {
  const bases = [];
  if (host) bases.push(`https://${host}`);
  if (process.env.URL) bases.push(process.env.URL.replace(/\/+$/, ''));
  bases.push('https://wss-review-site-tool.netlify.app');
  return [...new Set(bases)];
}

async function verifyToken(token, host) {
  if (!token) return null;
  const now = Date.now();
  const hit = cache.get(token);
  if (hit && hit.until > now) return hit.user;

  const exp = jwtExpiryMs(token);
  if (exp && exp <= now) return null;

  for (const base of identityBases(host)) {
    try {
      const r = await fetch(`${base}/.netlify/identity/user`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.ok) {
        const user = await r.json().catch(() => null);
        if (user && (user.id || user.email)) {
          cache.set(token, { user, until: Math.min(now + CACHE_MS, exp || now + CACHE_MS) });
          if (cache.size > 200) cache.delete(cache.keys().next().value);
          return user;
        }
      }
      // 401/403 from Identity = a bad token: stop, don't try other bases.
      if (r.status === 401 || r.status === 403) return null;
    } catch { /* network error on this base — try the next one */ }
  }
  return null;
}

const UNAUTHORIZED = {
  message: 'Sign in required — your console session has expired or is missing. Refresh the page and sign in again.',
  error: { message: 'Sign in required — refresh the page and sign in again.' },
};

// Classic handler: (event, context) => { statusCode, headers, body }.
// opts.publicGet: let GET requests through unauthenticated (image hosts that
// also accept admin uploads by POST).
function requireAdmin(handler, opts = {}) {
  return async (event, context) => {
    const headers = event.headers || {};
    const origin = headers.origin || headers.Origin || '';
    const cors = corsHeaders(origin, opts.methods);

    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors, body: '' };

    const isPublic = opts.publicGet && (event.httpMethod === 'GET' || event.httpMethod === 'HEAD');
    if (!isPublic) {
      const ctxUser = context && context.clientContext && context.clientContext.user;
      const user = ctxUser || await verifyToken(bearer(headers.authorization || headers.Authorization), headers.host);
      if (!user) {
        return { statusCode: 401, headers: { ...cors, 'Content-Type': 'application/json' }, body: JSON.stringify(UNAUTHORIZED) };
      }
    }

    const res = (await handler(event, context)) || { statusCode: 204, body: '' };
    return { ...res, headers: mergeCors(res.headers, cors) };
  };
}

// Request/Response handler (Netlify Functions v2), e.g. the streaming AI proxy.
function requireAdminV2(handler, opts = {}) {
  return async (req, context) => {
    const origin = req.headers.get('origin') || '';
    const cors = corsHeaders(origin, opts.methods);

    if (req.method === 'OPTIONS') return new Response('', { status: 204, headers: cors });

    const user = await verifyToken(bearer(req.headers.get('authorization')), req.headers.get('host'));
    if (!user) {
      return new Response(JSON.stringify(UNAUTHORIZED), { status: 401, headers: { ...cors, 'Content-Type': 'application/json' } });
    }

    const res = await handler(req, context);
    const h = new Headers(res.headers);
    for (const k of ['access-control-allow-origin', 'access-control-allow-headers', 'access-control-allow-methods']) h.delete(k);
    for (const [k, v] of Object.entries(cors)) h.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  };
}

module.exports = { requireAdmin, requireAdminV2, isAllowedOrigin, verifyToken, _cache: cache };
