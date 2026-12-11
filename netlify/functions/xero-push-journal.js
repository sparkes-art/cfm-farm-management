// netlify/functions/xero-push-journal.js
// Pushes a CFM stock EOM journal (stock_journals row) to Xero as a DRAFT manual journal.
//
// POST /api/xero-push-journal   { journal_id, user_id }
//
// The journal stays a draft in Xero — the accounts team reviews and posts it there.
// Requires the farm's Xero connection to include the `accounting.manualjournals` scope.
// Connections made before that scope was added must be reconnected once (Farm Settings).

const { requireUser, authFail, READ_ROLES, WRITE_ROLES } = require('./lib/auth');
const XERO_CLIENT_ID            = process.env.XERO_CLIENT_ID;
const XERO_CLIENT_SECRET        = process.env.XERO_CLIENT_SECRET;
const SUPABASE_URL              = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const sbHeaders = {
  'apikey':        SUPABASE_SERVICE_ROLE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
};

const sbGet = async (path) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders });
  return res.json();
};

const sbPatch = async (path, body) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: { ...sbHeaders, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('Supabase update failed: ' + await res.text());
};

async function getAccessToken(farmId) {
  const rows  = await sbGet(`xero_tokens?farm_id=eq.${encodeURIComponent(farmId)}&select=*`);
  const token = rows[0];
  if (!token) throw Object.assign(new Error('Xero is not connected for this farm. Connect it in Farm Settings.'), { code: 'not_connected' });

  if (new Date(token.expires_at) - Date.now() > 5 * 60 * 1000) {
    return { accessToken: token.access_token, tenantId: token.tenant_id };
  }

  const tokenRes = await fetch('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: {
      'Content-Type':  'application/x-www-form-urlencoded',
      'Authorization': `Basic ${Buffer.from(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`).toString('base64')}`,
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token }).toString(),
  });
  if (!tokenRes.ok) throw Object.assign(new Error('Xero session expired. Reconnect Xero in Farm Settings.'), { code: 'reconnect' });
  const refreshed = await tokenRes.json();
  await sbPatch(`xero_tokens?farm_id=eq.${encodeURIComponent(farmId)}`, {
    access_token:  refreshed.access_token,
    refresh_token: refreshed.refresh_token,
    expires_at:    new Date(Date.now() + refreshed.expires_in * 1000).toISOString(),
    updated_at:    new Date().toISOString(),
  });
  return { accessToken: refreshed.access_token, tenantId: token.tenant_id };
}

const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

exports.handler = async (event) => {
  // Signed-in CFM users only (write access, and access to the farm asked for)
  if (event.httpMethod !== 'OPTIONS') {
    let _farm = (event.queryStringParameters || {}).farm_id || null;
    if (!_farm && event.body) { try { const b = JSON.parse(event.body); _farm = b.farm_id || b.farmId || null; } catch { /* not JSON */ } }
    try { event._cfmAuth = await requireUser(event, { farmId: _farm, roles: WRITE_ROLES }); }
    catch (e) { return authFail(e, { 'Access-Control-Allow-Origin': '*' }); }
  }
  const headers = { 'Content-Type': 'application/json' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: JSON.stringify({ error: 'POST only' }) };

  try {
    const { journal_id } = JSON.parse(event.body || '{}');
    const user_id = event._cfmAuth?.user?.id || null;   // the signed-in user, never a client-supplied id
    if (!journal_id) return { statusCode: 400, headers, body: JSON.stringify({ error: 'journal_id is required' }) };

    const rows = await sbGet(`stock_journals?id=eq.${encodeURIComponent(journal_id)}&select=*`);
    const j = rows[0];
    if (!j) return { statusCode: 404, headers, body: JSON.stringify({ error: 'Journal not found' }) };
    if (j.status !== 'draft') return { statusCode: 409, headers, body: JSON.stringify({ error: 'This journal has already been posted' }) };

    // ── Build Xero journal lines: debit = positive, credit = negative ───────
    const lines = (j.journal_lines || [])
      .map(l => ({
        AccountCode: String(l.account_code || '').trim(),
        Description: l.description || j.narration,
        LineAmount:  round2((Number(l.debit) || 0) - (Number(l.credit) || 0)),
        TaxType:     'BASEXCLUDED',
      }))
      .filter(l => l.LineAmount !== 0);

    if (lines.length < 2) return { statusCode: 400, headers, body: JSON.stringify({ error: 'Journal has no lines to post' }) };
    if (lines.some(l => !l.AccountCode)) return { statusCode: 400, headers, body: JSON.stringify({ error: 'Every line needs a Xero account code' }) };
    const net = round2(lines.reduce((s, l) => s + l.LineAmount, 0));
    if (net !== 0) return { statusCode: 400, headers, body: JSON.stringify({ error: `Journal does not balance (out by ${net})` }) };

    const { accessToken, tenantId } = await getAccessToken(j.farm_id);

    const xeroRes = await fetch('https://api.xero.com/api.xro/2.0/ManualJournals', {
      method: 'POST',
      headers: {
        'Authorization':  `Bearer ${accessToken}`,
        'Xero-Tenant-Id': tenantId,
        'Content-Type':   'application/json',
        'Accept':         'application/json',
      },
      body: JSON.stringify({
        ManualJournals: [{
          Narration:       j.narration,
          Date:            j.journal_date,
          Status:          'DRAFT',
          LineAmountTypes: 'NoTax',
          ShowOnCashBasisReports: false,
          JournalLines:    lines,
        }],
      }),
    });

    if (xeroRes.status === 401 || xeroRes.status === 403) {
      const detail = await xeroRes.text();
      console.error('xero-push-journal auth error:', xeroRes.status, detail);
      return { statusCode: 403, headers, body: JSON.stringify({
        error: 'Xero has not given CFM permission to create journals for this farm. Reconnect Xero in Farm Settings (one-off) and try again.',
        code:  'reconnect',
      }) };
    }
    if (!xeroRes.ok) {
      const detail = await xeroRes.text();
      let msg = detail;
      try {
        const d = JSON.parse(detail);
        msg = d?.Elements?.[0]?.ValidationErrors?.map(e => e.Message).join('; ') || d?.Message || detail;
      } catch { /* keep raw */ }
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Xero rejected the journal: ' + msg }) };
    }

    const data = await xeroRes.json();
    const xeroId = data?.ManualJournals?.[0]?.ManualJournalID || null;

    await sbPatch(`stock_journals?id=eq.${encodeURIComponent(journal_id)}`, {
      status:          'posted',
      posted_via:      'xero',
      xero_journal_id: xeroId,
      posted_at:       new Date().toISOString(),
      posted_by:       user_id || null,
    });

    return { statusCode: 200, headers, body: JSON.stringify({ success: true, xero_journal_id: xeroId }) };
  } catch (err) {
    console.error('xero-push-journal error:', err.message);
    const status = err.code === 'not_connected' || err.code === 'reconnect' ? 403 : 500;
    return { statusCode: status, headers, body: JSON.stringify({ error: err.message, code: err.code || null }) };
  }
};
