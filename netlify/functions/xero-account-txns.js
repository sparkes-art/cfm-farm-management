// netlify/functions/xero-account-txns.js
// Returns individual transactions for one Xero account within a date range.
//
// GET /api/xero-account-txns?farm_id=farm_blackbull&account_id=UUID&from=2026-07-01&to=2026-10-21
//   OR with code or name instead of UUID:
// GET /api/xero-account-txns?farm_id=farm_blackbull&account_code=410&from=2026-07-01&to=2026-10-21
//
// Strategy: uses Xero's Reports/AccountTransactions endpoint which filters server-side.
// If accountId (UUID) is not known, resolves it from the Accounts list (one fast call),
// then calls AccountTransactions with that UUID. Total: 1-2 API calls, not 10+.
// This avoids the 60-second timeout caused by bulk-fetching all transactions.
//
// One Xero org per farm — token keyed to farm_id, no cross-farm access.

const { requireUser, authFail, READ_ROLES, WRITE_ROLES } = require('./lib/auth');
const XERO_CLIENT_ID          = process.env.XERO_CLIENT_ID;
const XERO_CLIENT_SECRET      = process.env.XERO_CLIENT_SECRET;
const SUPABASE_URL             = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// ── Supabase helpers ────────────────────────────────────────────────────────
const sbGet = async (path) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      'apikey':        SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  return res.json();
};

const sbPatch = async (path, body) => {
  await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: {
      'apikey':         SUPABASE_SERVICE_ROLE_KEY,
      'Authorization':  `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type':   'application/json',
      'Prefer':         'return=minimal',
    },
    body: JSON.stringify(body),
  });
};

// ── Token management (mirrors xero-pull.js) ─────────────────────────────────
async function getAccessToken(farmId, force = false) {
  const rows  = await sbGet(`xero_tokens?farm_id=eq.${farmId}&select=*`);
  const token = rows[0];
  if (!token) throw new Error('Xero not connected for this farm. Please connect in Farm Settings.');

  const expiresAt = new Date(token.expires_at);
  const needsRefresh = force || (expiresAt - Date.now() < 5 * 60 * 1000);

  if (needsRefresh) {
    console.log(`[xero-account-txns] refreshing token for farm=${farmId} force=${force}`);
    const tokenRes = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type':  'application/x-www-form-urlencoded',
        'Authorization': `Basic ${Buffer.from(`${XERO_CLIENT_ID}:${XERO_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token }).toString(),
    });
    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error(`[xero-account-txns] token refresh failed ${tokenRes.status}: ${errText}`);
      throw new Error('Xero token expired. Please reconnect in Farm Settings.');
    }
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

// ── Format Xero date ─────────────────────────────────────────────────────────
function parseXeroDate(val) {
  if (!val) return null;
  const ms = val.match(/\/Date\((\d+)/);
  if (ms) return new Date(parseInt(ms[1])).toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}/.test(val)) return val.slice(0, 10);
  const d = new Date(val);
  if (!isNaN(d)) return d.toISOString().slice(0, 10);
  return val;
}

// ── Xero API helper ──────────────────────────────────────────────────────────
// onUnauthorized: optional async () => newAccessToken — called once on 401 to force-refresh
async function xeroGet(url, accessToken, tenantId, retries = 3, onUnauthorized = null) {
  const res = await fetch(url, {
    headers: {
      'Authorization':  `Bearer ${accessToken}`,
      'Xero-Tenant-Id': tenantId,
      'Accept':         'application/json',
    },
  });
  if (res.status === 429 && retries > 0) {
    // Respect Retry-After header if present, otherwise back off 2s → 4s → 8s
    const retryAfter = parseInt(res.headers.get('Retry-After') || '0', 10);
    const delay = retryAfter > 0 ? retryAfter * 1000 : (4 - retries) * 2000;
    await new Promise(r => setTimeout(r, delay));
    return xeroGet(url, accessToken, tenantId, retries - 1, onUnauthorized);
  }
  if (res.status === 401 && onUnauthorized) {
    // Token was stale despite expires_at — force a refresh and retry once
    console.warn('[xero-account-txns] got 401 — forcing token refresh and retrying');
    const newToken = await onUnauthorized();
    return xeroGet(url, newToken, tenantId, 0, null); // no further 401 retry
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Xero API error ${res.status}: ${text}`);
  }
  return res.json();
}

// ── Handler ───────────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  // Signed-in CFM users only (finance read access, and access to the farm asked for)
  if (event.httpMethod !== 'OPTIONS') {
    let _farm = (event.queryStringParameters || {}).farm_id || null;
    if (!_farm && event.body) { try { const b = JSON.parse(event.body); _farm = b.farm_id || b.farmId || null; } catch { /* not JSON */ } }
    try { event._cfmAuth = await requireUser(event, { farmId: _farm, roles: READ_ROLES }); }
    catch (e) { return authFail(e, { 'Access-Control-Allow-Origin': '*' }); }
  }
  const headers = {
    'Content-Type':                'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control':               'no-store, no-cache, must-revalidate',
    'Netlify-CDN-Cache-Control':   'no-store',
    'Surrogate-Control':           'no-store',
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers };
  if (event.httpMethod !== 'GET')     return { statusCode: 405, headers, body: JSON.stringify({ error: 'GET only' }) };

  const params      = event.queryStringParameters || {};
  const farmId      = params.farm_id;
  // side=income or side=expense: every document type that can post to the account, valued from that
  // side (income positive for income accounts, cost positive for expense accounts). No side: legacy bills + spend.
  const side        = params.side === 'income' || params.side === 'expense' ? params.side : null;
  const income      = !!side;
  let   accountId   = params.account_id   || '';
  const fromDate    = params.from;
  const toDate      = params.to;
  let   accountName = params.account_name || '';
  const accountCode = params.account_code || '';

  if (!farmId || !fromDate || !toDate || (!accountId && !accountName && !accountCode)) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: 'farm_id, from, to, and either account_id, account_code, or account_name are required' }),
    };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'from and to must be YYYY-MM-DD' }) };
  }

  console.log(`[xero-account-txns] PARAMS: farm=${farmId} accountId="${accountId}" accountCode="${accountCode}" accountName="${accountName}" from=${fromDate} to=${toDate}`);

  try {
    let { accessToken, tenantId } = await getAccessToken(farmId);

    // Helper passed to xeroGet so it can force-refresh on 401 and retry
    const forceRefresh = async () => {
      const t = await getAccessToken(farmId, true);
      accessToken = t.accessToken;
      return accessToken;
    };

    // ── Resolve accountID from name/code if needed ───────────────────────────
    // We need accountId (UUID) to use the AccountTransactions report.
    // If we only have accountCode, look it up from the Accounts list.
    // This is ONE fast call vs fetching all transactions and filtering client-side.
    if (!accountId) {
      const acctData = await xeroGet('https://api.xero.com/api.xro/2.0/Accounts', accessToken, tenantId, 3, forceRefresh);
      const norm     = s => (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
      const accounts = acctData.Accounts || [];

      let match = null;
      if (accountCode) {
        match = accounts.find(a => (a.Code || '') === accountCode);
      }
      if (!match && accountName) {
        const namNorm = norm(accountName);
        // Exact name match only — substring fallback was too loose (e.g. "hire of plant"
        // matching "R&M Plant, Vehicles, General" via the word "plant").
        // The P&L UUID should always be passed as account_id; name resolution is last resort.
        match = accounts.find(a => norm(a.Name) === namNorm);
      }
      if (match) {
        accountId   = match.AccountID;
        accountName = match.Name;
        console.log(`[xero-account-txns] resolved → accountID=${accountId} code=${match.Code} name="${match.Name}"`);
      } else {
        console.warn(`[xero-account-txns] could not resolve accountID for code="${accountCode}" name="${accountName}"`);
      }
    }

    // ── Fetch via Invoices + BankTransactions — covered by accounting.invoices.read ─
    // Both endpoints support date filtering and line-item account filtering.
    // We fetch bills (ACCPAY) and spend-money transactions for the account in range.
    const transactions = [];

    if (accountId) {
      console.log(`[xero-account-txns] fetching invoices+banktxns for accountId=${accountId} accountCode="${accountCode}" ${fromDate}→${toDate}`);

      // Helper: extract matching line items from a document
      // Strict date post-filter ensures Xero's server-side filtering hasn't leaked
      // records outside the requested range (can happen when PAID status is included).
      const extractLines = (doc, docType, dateField, contactField) => {
        const rawDate = doc[dateField] || '';
        const msMatch = rawDate.match(/\/Date\((\d+)/);
        const date    = msMatch
          ? new Date(parseInt(msMatch[1])).toISOString().slice(0, 10)
          : /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : new Date(rawDate).toISOString().slice(0, 10);

        // Strict date guard — drop anything outside [fromDate, toDate]
        if (date < fromDate || date > toDate) return;

        const contact = doc[contactField]?.Name || doc[contactField] || '';
        const ref     = doc.Reference || doc.InvoiceNumber || '';

        // Skip bank transfers (no contact) — these are internal movements, not real expenses
        // SPEND with no contact = bank-to-bank transfer that happens to touch this account
        if (docType === 'SPEND' && !contact) return;

        // Determine if line amounts are tax-inclusive at the document level.
        // Xero P&L always reports ex-GST; we must match that so drilldown totals
        // agree with the report. When LineAmountTypes === 'INCLUSIVE', LineAmount
        // already includes GST, so we subtract TaxAmount to get the net figure.
        // For EXCLUSIVE (most invoices) or NOTAX, LineAmount is already net.
        const inclusive = (doc.LineAmountTypes || '').toUpperCase() === 'INCLUSIVE';

        for (const line of (doc.LineItems || [])) {
          // Match by AccountID (UUID) or AccountCode
          if (line.AccountID !== accountId && line.AccountCode !== accountCode) continue;
          const gross     = parseFloat(line.LineAmount) || 0;
          const taxAmt    = inclusive ? (parseFloat(line.TaxAmount) || 0) : 0;
          const amount    = gross - taxAmt;   // ex-GST amount to match P&L
          if (amount === 0) continue;
          transactions.push({
            date,
            type:        docType,
            contact,
            reference:   ref,
            description: line.Description || '',
            debit:       amount > 0 ? amount : 0,
            credit:      amount < 0 ? -amount : 0,
            amount,
          });
        }
      };

      if (income) {
        // Every document that posts to the P&L account, paged (100 per page) so line items are included.
        // Each line is valued debit-positive (d) from the account's point of view, then shown as
        // cost (d) on an expense account or income (−d) on an income account.
        const [fy, fm, fd] = fromDate.split('-').map(Number);
        const [ty, tm, td] = toDate.split('-').map(Number);
        const where = `Date >= DateTime(${fy},${fm},${fd}) && Date <= DateTime(${ty},${tm},${td})`;
        const paged = async (path, set, key) => {
          const out = [];
          for (let page = 1; page <= 20; page++) {
            const u = new URL(`https://api.xero.com/api.xro/2.0/${path}`);
            Object.entries(set).forEach(([k, v]) => u.searchParams.set(k, v));
            u.searchParams.set('page', String(page));
            const d = await xeroGet(u.toString(), accessToken, tenantId, 3, forceRefresh);
            const rows = d?.[key] || [];
            out.push(...rows);
            if (rows.length < 100) break;
          }
          return out;
        };
        const safe = async (label, fn) => { try { await fn(); } catch (e) { console.warn(`[xero-account-txns] ${label} skipped: ${e.message}`); } };
        const flip = side === 'income' ? -1 : 1;
        // debit direction of a line amount, by document type
        const DEBIT = { ACCPAY: 1, ACCREC: -1, ACCPAYCREDIT: -1, ACCRECCREDIT: 1, SPEND: 1, RECEIVE: -1 };
        const LABEL = { ACCPAY: 'BILL', ACCREC: 'ACCREC', ACCPAYCREDIT: 'BILLCREDIT', ACCRECCREDIT: 'CREDIT', SPEND: 'SPEND', RECEIVE: 'RECEIVE' };
        const addDoc = (doc, type) => {
          const dir = DEBIT[type]; if (!dir) return;
          const date = parseXeroDate(doc.Date);
          if (!date || date < fromDate || date > toDate) return;
          const contact = doc.Contact?.Name || '';
          const ref = doc.Reference || doc.InvoiceNumber || doc.CreditNoteNumber || '';
          const inclusive = (doc.LineAmountTypes || '').toUpperCase() === 'INCLUSIVE';
          for (const line of (doc.LineItems || [])) {
            if (line.AccountID !== accountId && line.AccountCode !== accountCode) continue;
            const net = (parseFloat(line.LineAmount) || 0) - (inclusive ? (parseFloat(line.TaxAmount) || 0) : 0);   // ex-GST, as the P&L
            const amount = dir * net * flip;
            if (!amount) continue;
            transactions.push({ date, type: LABEL[type], contact, reference: ref, description: line.Description || '',
                                debit: amount > 0 ? amount : 0, credit: amount < 0 ? -amount : 0, amount });
          }
        };
        await safe('invoices', async () => {
          const invs = await paged('Invoices', { Statuses: 'AUTHORISED,PAID', where, unitdp: '4' }, 'Invoices');
          invs.forEach(inv => addDoc(inv, inv.Type));
        });
        await safe('credit notes', async () => {
          const cns = await paged('CreditNotes', { where: `${where} && (Status == "AUTHORISED" || Status == "PAID")` }, 'CreditNotes');
          cns.forEach(cn => addDoc(cn, cn.Type));
        });
        await safe('bank transactions', async () => {
          const bts = await paged('BankTransactions', { where: `${where} && Status == "AUTHORISED"` }, 'BankTransactions');
          bts.forEach(bt => addDoc(bt, bt.Type));   // SPEND / RECEIVE (transfers have other types and are skipped)
        });
        await safe('manual journals', async () => {
          const mjs = await paged('ManualJournals', { where: `${where} && Status == "POSTED"` }, 'ManualJournals');
          for (const mj of mjs) {
            const date = parseXeroDate(mj.Date);
            if (!date || date < fromDate || date > toDate) continue;
            for (const line of (mj.JournalLines || [])) {
              if (line.AccountID !== accountId && line.AccountCode !== accountCode) continue;
              const amount = (parseFloat(line.LineAmount) || 0) * flip;   // journal lines are debit-positive
              if (!amount) continue;
              transactions.push({ date, type: 'JOURNAL', contact: '', reference: mj.Narration || '', description: line.Description || mj.Narration || '',
                                  debit: amount > 0 ? amount : 0, credit: amount < 0 ? -amount : 0, amount });
            }
          }
        });
      } else {
        // 1. Bills (ACCPAY) — supplier bills / purchase invoices
        const invUrlPay = new URL('https://api.xero.com/api.xro/2.0/Invoices');
        invUrlPay.searchParams.set('Type',     'ACCPAY');
        invUrlPay.searchParams.set('Statuses', 'AUTHORISED,PAID');
        invUrlPay.searchParams.set('DateFrom', fromDate);
        invUrlPay.searchParams.set('DateTo',   toDate);
        invUrlPay.searchParams.set('unitdp',   '4');

        const invPayData = await xeroGet(invUrlPay.toString(), accessToken, tenantId, 3, forceRefresh);
        for (const inv of (invPayData?.Invoices || [])) extractLines(inv, 'ACCPAY', 'Date', 'Contact');
        console.log(`[xero-account-txns] ACCPAY invoices: ${invPayData?.Invoices?.length || 0}, matched lines so far: ${transactions.length}`);

        // 3. Spend Money bank transactions
        // KEY FINDINGS from Xero API:
        //   - dateFrom/dateTo params are IGNORED — Xero returns all transactions regardless
        //   - Line items are NOT included in list response (LineItems is present but empty/undefined)
        //   - Must use 'where' clause for date filtering AND fetch with page=1 to get line items
        //   - where clause: Date >= DateTime(2026,10,1) && Date <= DateTime(2026,10,22)
        const [fyFrom, fmFrom, fdFrom] = fromDate.split('-').map(Number);
        const [fyTo,   fmTo,   fdTo  ] = toDate.split('-').map(Number);
        const whereDate = `Date >= DateTime(${fyFrom},${fmFrom},${fdFrom}) && Date <= DateTime(${fyTo},${fmTo},${fdTo})`;

        const btUrlSpend = new URL('https://api.xero.com/api.xro/2.0/BankTransactions');
        btUrlSpend.searchParams.set('Type',  'SPEND');
        btUrlSpend.searchParams.set('where', whereDate);
        btUrlSpend.searchParams.set('page',  '1'); // page param forces line items to be included

        const btSpendData = await xeroGet(btUrlSpend.toString(), accessToken, tenantId, 3, forceRefresh);
        for (const bt of (btSpendData?.BankTransactions || [])) extractLines(bt, 'SPEND', 'Date', 'Contact');
        console.log(`[xero-account-txns] SPEND banktxns: ${btSpendData?.BankTransactions?.length || 0}, matched lines so far: ${transactions.length}`);
      }

      console.log(`[xero-account-txns] total matched lines: ${transactions.length}`);

    } else {
      console.warn(`[xero-account-txns] no accountId resolved — cannot fetch transactions`);
    }

    // Sort by date ascending
    transactions.sort((a, b) => (a.date || '').localeCompare(b.date || ''));

    console.log(`[xero-account-txns] farm=${farmId} account=${accountId} (${accountName}) ${fromDate}→${toDate} txns=${transactions.length}`);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ok:           true,
        account_id:   accountId,
        account_name: accountName,
        account_code: accountCode,
        from:         fromDate,
        to:           toDate,
        transactions,
      }),
    };

  } catch (err) {
    console.error('[xero-account-txns] error:', err.message);
    return {
      statusCode: err.message.includes('not connected') ? 404 : 500,
      headers,
      body: JSON.stringify({ ok: false, error: err.message }),
    };
  }
};
