// netlify/functions/lib/auth.js
// Shared request check for Netlify functions: the caller must be a signed-in, active CFM user,
// optionally with one of the given roles and access to the given farm.
// Not a function itself (Netlify only deploys lib/lib.js or lib/index.js from a subfolder).
//
// Usage:
//   const { requireUser, authFail, signState, readState } = require('./lib/auth');
//   try { await requireUser(event, { farmId, roles: ['admin', 'operational'] }); }
//   catch (e) { return authFail(e, headers); }

const crypto = require('crypto');
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY  = process.env.SUPABASE_SERVICE_ROLE_KEY;

const READ_ROLES  = ['admin', 'operational', 'investor'];   // can read farm finance (not LAWD)
const WRITE_ROLES = ['admin', 'operational'];               // can change data / push to Xero

class AuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function bearer(event) {
  const h = event?.headers || {};
  const raw = h.authorization || h.Authorization || '';
  return raw.startsWith('Bearer ') ? raw.slice(7).trim() : '';
}

async function requireUser(event, { farmId = null, roles = READ_ROLES } = {}) {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new AuthError(500, 'Server is missing its Supabase settings');
  const token = bearer(event);
  if (!token || token === SERVICE_KEY) throw new AuthError(401, 'Sign in to CFM first');

  const ur = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${token}` } });
  if (!ur.ok) throw new AuthError(401, 'Your session has expired. Sign in again.');
  const user = await ur.json();
  if (!user?.id) throw new AuthError(401, 'Sign in to CFM first');

  const pr = await fetch(`${SUPABASE_URL}/rest/v1/user_profiles?id=eq.${encodeURIComponent(user.id)}&select=id,full_name,role,farm_access,is_active`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  const profile = pr.ok ? (await pr.json())[0] : null;
  if (!profile || profile.is_active === false) throw new AuthError(403, 'Your CFM account is not active');
  if (roles && !roles.includes(profile.role)) throw new AuthError(403, "You don't have permission to do this");
  if (farmId && Array.isArray(profile.farm_access) && profile.farm_access.length && !profile.farm_access.includes(farmId)) {
    throw new AuthError(403, "You don't have access to this farm");
  }
  return { user, profile };
}

function authFail(err, headers = {}) {
  const status = err instanceof AuthError ? err.status : 401;
  if (!(err instanceof AuthError)) console.error('[auth] check failed:', err?.message);
  return {
    statusCode: status,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: false, error: err instanceof AuthError ? err.message : 'Sign in to CFM first' }),
  };
}

// Signed, expiring OAuth state (so the Xero callback can only complete a connect a signed-in user started)
function _sig(body) { return crypto.createHmac('sha256', SERVICE_KEY).update(body).digest('base64url'); }
function signState(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, ts: Date.now() })).toString('base64url');
  return `${body}.${_sig(body)}`;
}
function readState(state, maxAgeMs = 15 * 60 * 1000) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) throw new AuthError(400, 'Invalid state');
  const a = Buffer.from(sig), b = Buffer.from(_sig(body));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new AuthError(400, 'Invalid state');
  const data = JSON.parse(Buffer.from(body, 'base64url').toString());
  if (!data.ts || Date.now() - data.ts > maxAgeMs) throw new AuthError(400, 'This Xero connection link has expired. Start again from Farm Settings.');
  return data;
}

module.exports = { requireUser, authFail, signState, readState, AuthError, READ_ROLES, WRITE_ROLES };
