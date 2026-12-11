// netlify/functions/xero-auth.js
// Handles Xero OAuth 2.0 flow
// GET /api/xero-auth?action=connect&farm_id=xxx  → redirects to Xero
// GET /api/xero-auth?action=callback&code=xxx&state=xxx → exchanges code for tokens

const { requireUser, authFail, signState, readState, WRITE_ROLES } = require('./lib/auth');
// Xero app credentials come only from Netlify environment variables
const XERO_CLIENT_ID = process.env.XERO_CLIENT_ID;
const XERO_CLIENT_SECRET = process.env.XERO_CLIENT_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BASE_URL = 'https://profound-tiramisu-8b956e.netlify.app';
const REDIRECT_URI = `${BASE_URL}/xero/callback`;
const SCOPES = 'openid profile email accounting.invoices accounting.invoices.read accounting.contacts accounting.contacts.read accounting.settings.read accounting.reports.profitandloss.read accounting.reports.balancesheet.read accounting.banktransactions.read accounting.manualjournals accounting.manualjournals.read offline_access';

// Maps CFM farm_id → keywords that should appear in the Xero tenant name.
// Used to auto-select the right org when multiple orgs are returned after auth.
// Case-insensitive partial match against tenantName.
const FARM_TENANT_KEYWORDS = {
  'farm_marapana_auski': ['auski'],
  'farm_blackbull':      ['blackbull operating'],   // not the Property Trust
  'farm_merrowie':       ['merrowie'],
};

const sb = async (method, path, body = null) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      'apikey': SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': method === 'POST' ? 'resolution=merge-duplicates,return=minimal' : '',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && method === 'GET') return res.json();
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error(`[xero-auth] Supabase ${method} ${path} failed: ${res.status} ${detail}`);
    throw new Error(`Saving the Xero connection failed (${res.status}): ${detail || res.statusText}`);
  }
  return res;
};

exports.handler = async (event) => {
  const params = event.queryStringParameters || {};
  const action = params.action;
  const JSONH = { 'Content-Type': 'application/json' };
  if (!XERO_CLIENT_ID || !XERO_CLIENT_SECRET) return { statusCode: 500, headers: JSONH, body: JSON.stringify({ error: 'Xero is not configured on the server (XERO_CLIENT_ID / XERO_CLIENT_SECRET)' }) };

  // Every action except the Xero callback needs a signed-in admin or operational user with access to the farm.
  // The callback is protected by the signed, 15-minute state created by 'connect'.
  if (action !== 'callback') {
    try { await requireUser(event, { farmId: params.farm_id || null, roles: WRITE_ROLES }); }
    catch (e) { return authFail(e); }
  }

  // Step 1: Redirect user to Xero login
  if (action === 'connect') {
    const farmId = params.farm_id;
    if (!farmId) return { statusCode: 400, body: 'Missing farm_id' };

    const state = signState({ farm_id: farmId });
    const authUrl = new URL('https://login.xero.com/identity/connect/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', XERO_CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
    authUrl.searchParams.set('scope', SCOPES);
    authUrl.searchParams.set('state', state);

    // The app fetches this (signed in) and then sends the browser to Xero
    return { statusCode: 200, headers: JSONH, body: JSON.stringify({ url: authUrl.toString() }) };
  }

  // Step 2: Exchange code for tokens (called from callback page)
  if (action === 'callback') {
    const { code, state, error } = params;

    if (error) return { statusCode: 400, body: JSON.stringify({ error }) };
    if (!code || !state) return { statusCode: 400, body: JSON.stringify({ error: 'Missing code or state' }) };

    let stateData;
    try { stateData = readState(state); }
    catch (e) { return { statusCode: 400, headers: JSONH, body: JSON.stringify({ error: e.message || 'Invalid state' }) }; }

    const farmId = stateData.farm_id;

    // Exchange code for tokens
    const tokenRes = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${Buffer.from(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
      }).toString(),
    });

    if (!tokenRes.ok) {
      const err = await tokenRes.text();
      return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Token exchange failed: ' + err }) };
    }

    const tokens = await tokenRes.json();
    const expiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString();

    // Get tenant info (which Xero orgs this token has access to)
    const tenantsRes = await fetch('https://api.xero.com/connections', {
      headers: { 'Authorization': `Bearer ${tokens.access_token}` }
    });
    const tenants = await tenantsRes.json();

    if (!Array.isArray(tenants) || tenants.length === 0) {
      return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'No Xero organisations returned. Please ensure you are logged into the correct Xero account.' }) };
    }

    // Match the right tenant to this farm using keyword mapping.
    // If no match found, fall back to the first tenant.
    const keywords = (FARM_TENANT_KEYWORDS[farmId] || []);
    let tenant = tenants.find(t =>
      keywords.some(kw => (t.tenantName || '').toLowerCase().includes(kw.toLowerCase()))
    );

    // If no keyword match, fall back to first tenant only when no keywords are configured.
    // If keywords ARE configured but nothing matched, return a clear error — don't silently
    // pick the wrong org.
    if (!tenant) {
      if (keywords.length > 0) {
        const names = tenants.map(t => t.tenantName).join(', ');
        console.error(`[xero-auth] No tenant matched keywords [${keywords.join(', ')}] for farm ${farmId}. Available: ${names}`);
        return {
          statusCode: 400,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            error: `Could not find the correct Xero organisation for this farm. Available orgs: ${names}. Please contact support.`,
          }),
        };
      }
      tenant = tenants[0];
    }

    console.log(`[xero-auth] farm=${farmId} tenants=${tenants.map(t=>t.tenantName).join(', ')} → selected=${tenant?.tenantName}`);

    // NOTE: We do NOT delete other tenant connections from Xero here.
    // Each farm stores its own token row in Supabase (keyed on farm_id) with its own
    // tenant_id. The getAccessToken(farmId) function is the isolation boundary —
    // it only ever retrieves the token for the requested farm. Deleting other tenants'
    // Xero connections would revoke those farms' API access, breaking their YTD data.

    // Scopes Xero actually granted (from the access token) — shown on the callback page
    let granted = [];
    try {
      const payload = JSON.parse(Buffer.from(tokens.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
      granted = Array.isArray(payload.scope) ? payload.scope : String(payload.scope || '').split(' ');
    } catch { /* not fatal */ }
    console.log(`[xero-auth] farm=${farmId} granted scopes: ${granted.join(' ')}`);

    // Store tokens in Supabase — one row per farm, keyed on farm_id
    try {
    await sb('POST', 'xero_tokens?on_conflict=farm_id', {
      farm_id: farmId,
      tenant_id: tenant?.tenantId,
      tenant_name: tenant?.tenantName,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    });
    } catch (e) {
      return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: e.message }) };
    }

    // Return success JSON — callback HTML will redirect
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ success: true, tenant_name: tenant?.tenantName, farm_id: farmId, scopes: granted }),
    };
  }

  // Get connection status for a farm
  if (action === 'status') {
    const farmId = params.farm_id;
    const rows = await sb('GET', `xero_tokens?farm_id=eq.${farmId}&select=tenant_name,expires_at,updated_at`);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Array.isArray(rows) ? rows[0] || null : null),
    };
  }

  // Refresh token
  if (action === 'refresh') {
    const farmId = params.farm_id;
    const rows = await sb('GET', `xero_tokens?farm_id=eq.${farmId}&select=refresh_token`);
    const refreshToken = Array.isArray(rows) ? rows[0]?.refresh_token : null;
    if (!refreshToken) return { statusCode: 404, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'No token found' }) };

    const tokenRes = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${Buffer.from(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
    });

    if (!tokenRes.ok) return { statusCode: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Refresh failed' }) };

    const tokens = await tokenRes.json();
    const expiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString();

    await sb('POST', 'xero_tokens?on_conflict=farm_id', {
      farm_id: farmId,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    });

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: true }),
    };
  }

  // Disconnect — delete the stored token for this farm
  if (action === 'disconnect') {
    const farmId = params.farm_id;
    if (!farmId) return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Missing farm_id' }) };
    await sb('DELETE', `xero_tokens?farm_id=eq.${farmId}`);
    console.log(`[xero-auth] Disconnected Xero for farm=${farmId}`);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ success: true }),
    };
  }

  return { statusCode: 400, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Unknown action' }) };
};
