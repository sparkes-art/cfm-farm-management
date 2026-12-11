// netlify/functions/xero-account-balance.js
// Balance of one Xero account (by code) as at a date, from the Balance Sheet report.
// Only POSTED transactions are included — draft journals don't affect it.
//
// GET /api/xero-account-balance?farm_id=farm_blackbull&code=630&date=2026-10-31
// → { ok: true, code, name, balance, date }
//
// Needs scopes accounting.settings.read (accounts list) and
// accounting.reports.balancesheet.read. Older connections must reconnect once.

const { requireUser, authFail, READ_ROLES, WRITE_ROLES } = require('./lib/auth');
const XERO_CLIENT_ID            = process.env.XERO_CLIENT_ID;
const XERO_CLIENT_SECRET        = process.env.XERO_CLIENT_SECRET;
const SUPABASE_URL              = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const sbHeaders = { 'apikey': SUPABASE_SERVICE_ROLE_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` };

async function getAccessToken(farmId) {
  const res   = await fetch(`${SUPABASE_URL}/rest/v1/xero_tokens?farm_id=eq.${encodeURIComponent(farmId)}&select=*`, { headers: sbHeaders });
  const token = (await res.json())[0];
  if (!token) throw Object.assign(new Error('Xero is not connected for this farm'), { code: 'not_connected' });
  if (new Date(token.expires_at) - Date.now() > 5 * 60 * 1000) return { accessToken: token.access_token, tenantId: token.tenant_id };

  const tokenRes = await fetch('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: {
      'Content-Type':  'application/x-www-form-urlencoded',
      'Authorization': `Basic ${Buffer.from(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`).toString('base64')}`,
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token }).toString(),
  });
  if (!tokenRes.ok) throw Object.assign(new Error('Xero session expired — reconnect Xero in Farm Settings'), { code: 'reconnect' });
  const r = await tokenRes.json();
  await fetch(`${SUPABASE_URL}/rest/v1/xero_tokens?farm_id=eq.${encodeURIComponent(farmId)}`, {
    method: 'PATCH',
    headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
    body: JSON.stringify({
      access_token: r.access_token, refresh_token: r.refresh_token,
      expires_at: new Date(Date.now() + r.expires_in * 1000).toISOString(), updated_at: new Date().toISOString(),
    }),
  });
  return { accessToken: r.access_token, tenantId: token.tenant_id };
}

// Walk the report rows looking for the cell tagged with this AccountID
function findBalance(rows, accountId) {
  for (const row of rows || []) {
    if (row.Rows) {
      const hit = findBalance(row.Rows, accountId);
      if (hit != null) return hit;
    }
    const cells = row.Cells || [];
    const tagged = cells.some(c => (c.Attributes || []).some(a => a.Value === accountId));
    if (row.RowType === 'Row' && tagged) return parseFloat(String(cells[1]?.Value ?? '0').replace(/,/g, '')) || 0;
  }
  return null;
}

exports.handler = async (event) => {
  // Signed-in CFM users only (finance read access, and access to the farm asked for)
  if (event.httpMethod !== 'OPTIONS') {
    let _farm = (event.queryStringParameters || {}).farm_id || null;
    if (!_farm && event.body) { try { const b = JSON.parse(event.body); _farm = b.farm_id || b.farmId || null; } catch { /* not JSON */ } }
    try { event._cfmAuth = await requireUser(event, { farmId: _farm, roles: READ_ROLES }); }
    catch (e) { return authFail(e, { 'Access-Control-Allow-Origin': '*' }); }
  }
  const headers = { 'Content-Type': 'application/json' };
  const { farm_id, code, date } = event.queryStringParameters || {};
  if (!farm_id || !code || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    return { statusCode: 400, headers, body: JSON.stringify({ ok: false, error: 'farm_id, code and date (YYYY-MM-DD) are required' }) };
  }
  try {
    const { accessToken, tenantId } = await getAccessToken(farm_id);
    const xh = { 'Authorization': `Bearer ${accessToken}`, 'Xero-Tenant-Id': tenantId, 'Accept': 'application/json' };

    const accRes = await fetch(`https://api.xero.com/api.xro/2.0/Accounts?where=${encodeURIComponent(`Code=="${code}"`)}`, { headers: xh });
    if (accRes.status === 401 || accRes.status === 403) throw Object.assign(new Error('Reconnect Xero in Farm Settings to allow balance checks'), { code: 'reconnect' });
    const account = (await accRes.json())?.Accounts?.[0];
    if (!account) return { statusCode: 404, headers, body: JSON.stringify({ ok: false, error: `No Xero account with code ${code}` }) };

    const repRes = await fetch(`https://api.xero.com/api.xro/2.0/Reports/BalanceSheet?date=${date}&standardLayout=true`, { headers: xh });
    if (repRes.status === 401 || repRes.status === 403) throw Object.assign(new Error('Reconnect Xero in Farm Settings to allow balance checks'), { code: 'reconnect' });
    if (!repRes.ok) throw new Error('Xero balance sheet request failed (' + repRes.status + ')');
    const report = (await repRes.json())?.Reports?.[0];
    const balance = findBalance(report?.Rows, account.AccountID);

    return { statusCode: 200, headers, body: JSON.stringify({
      ok: true, code, name: account.Name, date,
      balance: balance ?? 0,   // account absent from the balance sheet = nil balance
    }) };
  } catch (err) {
    const status = err.code === 'reconnect' || err.code === 'not_connected' ? 403 : 500;
    return { statusCode: status, headers, body: JSON.stringify({ ok: false, error: err.message, code: err.code || null }) };
  }
};
