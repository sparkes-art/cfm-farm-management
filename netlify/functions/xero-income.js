// netlify/functions/xero-income.js
// YTD income by Xero account, for Other Income actuals in the Management Report.
//
// GET /api/xero-income?farm_id=farm_blackbull&from=2026-10-01&to=2026-11-30[&basis=cash]
//
// Returns { ok, from, to, basis, accounts: [{ accountID, name, section, amount }] }
// from the Xero Profit & Loss report (accrual by default, matching Xero's standard P&L;
// basis=cash uses payments only). Every account row on the report is returned with its
// section title; the app picks out the accounts each Other Income line is mapped to.
// One Xero org per farm — token keyed to farm_id.

const { requireUser, authFail, READ_ROLES, WRITE_ROLES } = require('./lib/auth');
const XERO_CLIENT_ID     = process.env.XERO_CLIENT_ID;
const XERO_CLIENT_SECRET = process.env.XERO_CLIENT_SECRET;
const SUPABASE_URL       = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// ── Supabase helpers ────────────────────────────────────────────────────────
const sbGet = async (path) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      'apikey': SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  return res.json();
};

const sbPatch = async (path, body) => {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: {
      'apikey': SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=minimal',
    },
    body: JSON.stringify(body),
  });
};

// ── Token management (mirrors xero-push.js) ─────────────────────────────────
async function getAccessToken(farmId) {
  const rows = await sbGet(`xero_tokens?farm_id=eq.${farmId}&select=*`);
  const token = rows[0];
  if (!token) throw new Error('Xero not connected for this farm. Please connect in Farm Settings.');

  const expiresAt = new Date(token.expires_at);
  if (expiresAt - Date.now() < 5 * 60 * 1000) {
    const tokenRes = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${Buffer.from(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token }).toString(),
    });
    if (!tokenRes.ok) throw new Error('Xero token expired. Please reconnect in Farm Settings.');
    const refreshed = await tokenRes.json();
    await sbPatch(`xero_tokens?farm_id=eq.${farmId}`, {
      access_token:  refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      expires_at:    new Date(Date.now() + refreshed.expires_in * 1000).toISOString(),
      updated_at:    new Date().toISOString(),
    });
    return { accessToken: refreshed.access_token, tenantId: token.tenant_id };
  }

  return { accessToken: token.access_token, tenantId: token.tenant_id };
}

// ── Date helpers ─────────────────────────────────────────────────────────────
async function xeroFetch(url, accessToken, tenantId, retries = 3) {
  const res = await fetch(url, {
    headers: {
      'Authorization':   `Bearer ${accessToken}`,
      'Xero-Tenant-Id':  tenantId,
      'Accept':          'application/json',
    },
  });
  if (res.status === 429 && retries > 0) {
    const retryAfter = parseInt(res.headers.get('Retry-After') || '0', 10);
    const delay = retryAfter > 0 ? retryAfter * 1000 : (4 - retries) * 2000;
    await new Promise(r => setTimeout(r, delay));
    return xeroFetch(url, accessToken, tenantId, retries - 1);
  }
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Xero API error ${res.status}: ${errText}`);
  }
  return res.json();
}


function parseAccounts(reportData) {
  const out = [];
  const walk = (rows, section) => {
    for (const r of (rows || [])) {
      if (r.RowType === 'Section') { walk(r.Rows, r.Title || section); continue; }
      if (r.RowType !== 'Row') continue;
      const cells = r.Cells || [];
      const name = cells[0]?.Value || '';
      const accountID = (cells[0]?.Attributes || []).find(a => a.Id === 'account')?.Value || '';
      if (!accountID) continue;
      const amount = parseFloat(String(cells[1]?.Value || '0').replace(/,/g, '')) || 0;
      out.push({ accountID, name, section: section || '', amount });
    }
  };
  walk(reportData?.Reports?.[0]?.Rows, '');
  return out;
}

exports.handler = async (event) => {
  // Signed-in CFM users only (finance read access, and access to the farm asked for)
  if (event.httpMethod !== 'OPTIONS') {
    let _farm = (event.queryStringParameters || {}).farm_id || null;
    if (!_farm && event.body) { try { const b = JSON.parse(event.body); _farm = b.farm_id || b.farmId || null; } catch { /* not JSON */ } }
    try { event._cfmAuth = await requireUser(event, { farmId: _farm, roles: READ_ROLES }); }
    catch (e) { return authFail(e, { 'Access-Control-Allow-Origin': '*' }); }
  }
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Netlify-CDN-Cache-Control': 'no-store',
  };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers };
  if (event.httpMethod !== 'GET') return { statusCode: 405, headers, body: JSON.stringify({ ok: false, error: 'GET only' }) };

  const p = event.queryStringParameters || {};
  const farmId = p.farm_id, from = p.from, to = p.to, basis = p.basis === 'cash' ? 'cash' : 'accrual';
  const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  if (!farmId || !isDate(from) || !isDate(to)) {
    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, error: 'farm_id, from and to (YYYY-MM-DD) are required' }) };
  }
  try {
    const { accessToken, tenantId } = await getAccessToken(farmId);
    const url = new URL('https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss');
    url.searchParams.set('fromDate', from);
    url.searchParams.set('toDate', to);
    url.searchParams.set('standardLayout', 'true');
    if (basis === 'cash') url.searchParams.set('paymentsOnly', 'true');
    const report = await xeroFetch(url.toString(), accessToken, tenantId);
    const accounts = parseAccounts(report);
    console.log(`[xero-income] farm=${farmId} ${from}→${to} basis=${basis} accounts=${accounts.length}`);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, from, to, basis, accounts }) };
  } catch (err) {
    console.error('[xero-income] error:', err.message);
    return { statusCode: err.message.includes('not connected') ? 404 : 500, headers, body: JSON.stringify({ ok: false, error: err.message }) };
  }
};
