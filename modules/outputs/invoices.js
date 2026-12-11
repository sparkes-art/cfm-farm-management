// modules/outputs/invoices.js
// Full invoice management — contract sales, cash sales, line items, deductions

import { dbSelect, dbInsert, dbUpdate, dbDelete, subscribeTable, apiFetch } from '../../js/supabase-client.js?v=1794969436166';
import { getActiveFarm, getSession, canWrite, getActiveSeason } from '../../js/app-state.js?v=1794969436166';
import { toast, openModal, formatCurrency, formatDate, commodityBadge, statusBadge, qs, currentSeason, formatNumber } from '../../js/ui.js?v=1794969436166';
import { getCommodities, loadCommodities } from '../../js/commodities.js?v=1794969436166';

let _invoices = [];
let _contracts = [];
let _userProfiles = {};
let _unsub = null;

export async function mountInvoices(container) {
  const farm = getActiveFarm();
  if (!farm) return;
  await loadCommodities();

  container.innerHTML = `
    <div class="page-header" style="margin-bottom:12px">
      <div>
        <h1>Invoices</h1>
        <p class="page-subtitle">Sales invoices — crop and livestock</p>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn btn-secondary" id="btn-export-invoices">↓ Export CSV</button>
        ${canWrite() ? '<button class="btn btn-primary" id="btn-new-invoice">＋ New invoice</button>' : ''}
      </div>
    </div>

    <div style="display:flex;gap:12px;align-items:flex-start">

      <!-- Left filter panel -->
      <div style="width:260px;flex-shrink:0;border:1px solid var(--border);border-radius:8px;background:var(--surface);padding:10px;display:flex;flex-direction:column;gap:10px;align-self:flex-start">

        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Month</div>
          <select id="inv-filter-month" class="form-select" style="width:100%;font-size:12px">
            <option value="">All months</option>
          </select>
        </div>

        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Commodity</div>
          <select id="inv-filter-commodity" class="form-select" style="width:100%;font-size:12px">
            <option value="">All commodities</option>
          </select>
        </div>

        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Buyer</div>
          <select id="inv-filter-buyer" class="form-select" style="width:100%;font-size:12px">
            <option value="">All buyers</option>
          </select>
        </div>

        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Contract</div>
          <select id="inv-filter-contract" class="form-select" style="width:100%;font-size:12px">
            <option value="">All contracts</option>
          </select>
        </div>

        <div style="border-top:1px solid var(--border);padding-top:7px;font-size:11px;color:var(--hint);text-align:center">
          Changes save automatically
        </div>
      </div>

      <!-- Right content -->
      <div style="flex:1;min-width:0">
        <div class="card" id="inv-table-wrap">
          <div class="empty-state"><span class="loading-spinner"></span></div>
        </div>
      </div>
    </div>
  `;

  await _loadData();
  _renderTable(container);
  _subscribeRealtime();

  qs('#btn-new-invoice', container)?.addEventListener('click', () => {
    // Show sale type picker
    const picker = document.createElement('div');
    picker.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:500;display:flex;align-items:center;justify-content:center';
    picker.innerHTML = `
      <div style="background:white;border-radius:var(--radius-xl);padding:24px;max-width:420px;width:100%;margin:20px">
        <h2 style="font-size:var(--text-md);font-weight:600;margin-bottom:16px">What type of sale?</h2>
        <div style="display:flex;flex-direction:column;gap:10px">
          <button id="pick-crop" class="btn btn-primary" style="justify-content:flex-start;padding:14px 16px;text-align:left">
            <span style="font-size:20px;margin-right:10px">🌾</span>
            <span><strong>Crop / commodity</strong><br><span style="font-weight:400;font-size:12px">Cotton, grain, canola, seed</span></span>
          </button>
          <button id="pick-livestock" class="btn btn-secondary" style="justify-content:flex-start;padding:14px 16px;text-align:left">
            <span style="font-size:20px;margin-right:10px">🐄</span>
            <span><strong>Livestock</strong><br><span style="font-weight:400;font-size:12px">Cattle or sheep sale</span></span>
          </button>
          <button id="pick-seed" class="btn btn-secondary" style="justify-content:flex-start;padding:14px 16px;text-align:left">
            <span style="font-size:20px;margin-right:10px">🌱</span>
            <span><strong>Seed sale / transfer</strong><br><span style="font-weight:400;font-size:12px">Internal or external seed transfer</span></span>
          </button>
          <button id="pick-cancel" class="btn btn-ghost" style="margin-top:4px">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(picker);
    picker.querySelector('#pick-crop').addEventListener('click', () => { picker.remove(); openInvoiceForm(container); });
    picker.querySelector('#pick-livestock').addEventListener('click', () => { picker.remove(); openLivestockForm(container); });
    picker.querySelector('#pick-seed').addEventListener('click', () => { picker.remove(); openInvoiceForm(container, null, 'seed'); });
    picker.querySelector('#pick-cancel').addEventListener('click', () => picker.remove());
    picker.addEventListener('click', e => { if (e.target === picker) picker.remove(); });
  });
  ['#inv-filter-commodity', '#inv-filter-buyer', '#inv-filter-contract'].forEach(sel => {
    qs(sel, container)?.addEventListener('change', () => _renderTable(container));
  });
  document.addEventListener('cfm:seasonchange', () => _renderTable(container));
  qs('#btn-export-invoices', container)?.addEventListener('click', () => _exportCSV(container));
}

export function unmountInvoices() {
  if (_unsub) { _unsub(); _unsub = null; }
  _invoices = [];
  _contracts = [];
}

async function _loadData() {
  const farm = getActiveFarm();
  if (!farm) return;
  const [invoices, contracts, profiles] = await Promise.all([
    dbSelect('invoices', 'farm_id=eq.' + farm.id + '&select=*&order=invoice_date.desc'),
    dbSelect('forward_contracts', 'farm_id=eq.' + farm.id + '&select=*&order=sale_date.desc'),
    dbSelect('user_profiles', 'select=id,full_name&limit=200').catch(e => { console.warn('[CFM] user_profiles load failed:', e.message); return []; }),
  ]);
  _invoices = invoices;
  _contracts = contracts;
  _userProfiles = {};
  (profiles || []).forEach(p => { _userProfiles[p.id] = p; });
}

function _filtered() {
  const season = getActiveSeason() || '';
  const commodity = document.getElementById('inv-filter-commodity')?.value || '';
  const contract = document.getElementById('inv-filter-contract')?.value || '';
  const month = document.getElementById('inv-filter-month')?.value || '';
  const buyer = document.getElementById('inv-filter-buyer')?.value || '';
  return _invoices.filter(i => {
    const commodityMatch = !commodity ||
      (i.line_items||[]).some(l => l.commodity === commodity) ||
      (() => {
        if (!i.batches) return false;
        const b = typeof i.batches==='string'?JSON.parse(i.batches):i.batches;
        return b.some(batch => (batch.lines||[]).some(l => l.description === commodity));
      })() ||
      _contracts.find(c => c.id === i.forward_contract_id)?.commodity === commodity;
    const monthMatch = !month || (i.invoice_date && i.invoice_date.slice(0,7) === month);
    const buyerMatch = !buyer || (i.buyer || '').trim() === buyer;
    const contractMatch = !contract
      ? true
      : contract === 'cash'
        ? !i.forward_contract_id
        : i.forward_contract_id === contract;
    if (!season) return commodityMatch && contractMatch && monthMatch && buyerMatch;
    // Season match: invoice belongs in a season if:
    // (a) invoice_date falls within the season's date range, OR
    // (b) any batch line's crop_year matches the active season
    //     (handles historical data entry where invoice_date may not match)
    const farm = getActiveFarm();
    const ym = parseInt(farm?.settings?.yearStartMonth || 7);
    const [sy] = season.split('-').map(Number);
    const mm = String(ym).padStart(2, '0');
    const seasonStart = `${sy}-${mm}-01`;
    const seasonEnd   = `${sy + 1}-${mm}-01`;
    const d = i.invoice_date?.slice(0, 10) || '';
    const dateInSeason = d >= seasonStart && d < seasonEnd;
    // Also match on crop_year from batch lines (for historical invoice entry)
    const batchesArr = i.batches ? (typeof i.batches === 'string' ? JSON.parse(i.batches) : i.batches) : [];
    const cropYearMatch = batchesArr.some(b => b.crop_year === season) ||
      (i.season === season);
    return (dateInSeason || cropYearMatch) && commodityMatch && contractMatch && monthMatch && buyerMatch;
  });
}

function _subscribeRealtime() {
  const farm = getActiveFarm();
  if (!farm) return;
  _unsub = subscribeTable('invoices', farm.id, async (event, payload) => {
    if (event === 'INSERT') { if (!_invoices.find(i => i.id === payload.record.id)) _invoices.unshift(payload.record); }
    else if (event === 'UPDATE') { const idx = _invoices.findIndex(i => i.id === payload.record.id); if (idx >= 0) _invoices[idx] = payload.record; }
    else if (event === 'DELETE') { _invoices = _invoices.filter(i => i.id !== payload.old_record.id); }
    _renderTable(null);
  });
}

function _renderTable(container) {
  // Always find the wrap via document.getElementById — never depend on container
  // because container may be the outer outputs div, not the invoices tab-content
  const wrap = document.getElementById('inv-table-wrap');
  if (!wrap) { console.warn('[CFM] _renderTable: #inv-table-wrap not found'); return; }
  // Rebuild month filter — only show months from season-filtered invoices
  const _monthSel = document.getElementById('inv-filter-month');
  if (_monthSel) {
    const _mv = _monthSel.value;
    const _seasonInvoices = _filtered();
    const months = [...new Set(_seasonInvoices.map(i => i.invoice_date?.slice(0,7)).filter(Boolean))].sort().reverse();
    _monthSel.innerHTML = '<option value="">All months</option>' +
      months.map(m => {
        const [y,mo] = m.split('-');
        const label = new Date(y, mo-1).toLocaleDateString('en-AU',{month:'short',year:'numeric'});
        return `<option value="${m}" ${_mv===m?'selected':''}>${label}</option>`;
      }).join('');
    if (!_monthSel.dataset.wired) { _monthSel.dataset.wired = '1'; _monthSel.addEventListener('change', () => _renderTable(null)); }
  }

  // Rebuild commodity filter with live data
  const _commodSel = document.getElementById('inv-filter-commodity');
  if (_commodSel) {
    const _cv2 = _commodSel.value;
    const commodities = [...new Set([
      ..._invoices.map(i => _contracts.find(c => c.id === i.forward_contract_id)?.commodity).filter(Boolean),
      ..._invoices.flatMap(i => (i.line_items||[]).map(l => l.commodity).filter(Boolean)),
      ..._invoices.flatMap(i => {
        if (!i.batches) return [];
        const b = typeof i.batches==='string' ? JSON.parse(i.batches) : i.batches;
        return b.flatMap(batch => (batch.lines||[]).filter(l=>l.type==='income'&&l.line_type!=='qa').map(l=>l.description).filter(Boolean));
      }),
      ..._contracts.map(c => c.commodity).filter(Boolean),
    ])].sort();
    _commodSel.innerHTML = '<option value="">All commodities</option>' +
      commodities.map(c => `<option value="${c}" ${_cv2===c?'selected':''}>${c}</option>`).join('');
    if (!_commodSel.dataset.wired) { _commodSel.dataset.wired = '1'; _commodSel.addEventListener('change', () => _renderTable(container)); }
  }

  // Rebuild buyer filter
  const _buyerSel = document.getElementById('inv-filter-buyer');
  if (_buyerSel) {
    const _bv = _buyerSel.value;
    const buyers = [...new Set(_invoices.map(i => (i.buyer || '').trim()).filter(Boolean))].sort();
    _buyerSel.innerHTML = '<option value="">All buyers</option>' +
      buyers.map(b => `<option value="${b}" ${_bv===b?'selected':''}>${b}</option>`).join('');
    if (!_buyerSel.dataset.wired) { _buyerSel.dataset.wired = '1'; _buyerSel.addEventListener('change', () => _renderTable(container)); }
  }

  // Rebuild contract filter — season-scoped
  const _csel = document.getElementById('inv-filter-contract');
  if (_csel) {
    const _cv = _csel.value;
    const _activeSeason = getActiveSeason();
    const _seasonContracts = _contracts.filter(c => !_activeSeason || !c.crop_year || c.crop_year === _activeSeason);
    _csel.innerHTML = '<option value="">All contracts</option><option value="cash">Cash sales only</option>' +
      _seasonContracts.map(c => `<option value="${c.id}" ${_cv===c.id?'selected':''}>${c.contract_number||'Contract'} — ${c.commodity||''}</option>`).join('');
    if (!_csel.dataset.wired) {
      _csel.dataset.wired = '1';
      _csel.addEventListener('change', () => _renderTable(container));
    }
  }
  const rows = _filtered().sort((a,b) => {
    if (a.status === 'pending' && b.status !== 'pending') return -1;
    if (a.status !== 'pending' && b.status === 'pending') return 1;
    return 0;
  });

  if (!rows.length) {
    wrap.innerHTML = '<div class="empty-state"><div class="empty-icon">📄</div><p>No invoices yet.</p><p>Click "＋ New invoice" to record your first sale.</p></div>';
    return;
  }

  const cropRows = rows.filter(i => i.master_unit !== 'head');
  const lsRows   = rows.filter(i => i.master_unit === 'head');
  const totalGross   = cropRows.reduce((s,i) => s + (parseFloat(i.gross_amount)||0), 0);
  const totalQA      = cropRows.reduce((s,i) => s + (parseFloat(i.total_quality_adj)||0), 0);
  const totalIncome  = totalGross + totalQA;
  const totalLsHead  = lsRows.reduce((s,i) => s + (parseFloat(i.total_qty)||0), 0);
  const totalLsGross = lsRows.reduce((s,i) => s + (parseFloat(i.gross_amount)||0), 0);
  const totalPending  = rows.filter(i=>i.status==='pending').reduce((s,i)=>s+(parseFloat(i.gross_amount)||0)+(parseFloat(i.total_quality_adj)||0),0);
  const totalComplete = rows.filter(i=>i.status==='complete').reduce((s,i)=>s+(parseFloat(i.gross_amount)||0)+(parseFloat(i.total_quality_adj)||0),0);

  // Total qty for crop rows — sum across batches to handle multi-commodity invoices
  // Build a map of unit → total qty
  const qtyByUnit = {};
  for (const inv of cropRows) {
    if (inv.batches && inv.batches.length) {
      const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
      const incomeLines = b.filter(x => (x.lines||[]).some(l => l.type==='income'));
      for (const item of incomeLines) {
        const u = item.unit || inv.master_unit || 't';
        qtyByUnit[u] = (qtyByUnit[u] || 0) + (parseFloat(item.qty) || 0);
      }
    } else {
      const u = inv.master_unit || 't';
      qtyByUnit[u] = (qtyByUnit[u] || 0) + (parseFloat(inv.total_qty) || 0);
    }
  }
  const qtyUnits = Object.keys(qtyByUnit);
  const totalQtyDisplay = qtyUnits.length === 1
    ? `${formatNumber(qtyByUnit[qtyUnits[0]], 2)} ${qtyUnits[0]}`
    : qtyUnits.map(u => `${formatNumber(qtyByUnit[u], 2)} ${u}`).join(' · ');

  wrap.innerHTML = `
    <div style="display:flex;gap:0;flex-wrap:wrap;border-bottom:1px solid var(--border-light)">
      ${cropRows.length ? `
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Total qty</div>
        <div style="font-size:18px;font-weight:700;color:var(--ink)">${totalQtyDisplay || '—'}</div>
      </div>
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Gross proceeds</div>
        <div style="font-size:18px;font-weight:700;color:var(--ink)">${formatCurrency(totalGross, 0)}</div>
      </div>
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Quality adj</div>
        <div style="font-size:18px;font-weight:700;color:${totalQA>=0?'var(--green)':'var(--red)'}">${totalQA?(totalQA>0?'+':'')+formatCurrency(totalQA,0):'—'}</div>
      </div>
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Total income</div>
        <div style="font-size:18px;font-weight:700;color:var(--blue)">${formatCurrency(totalIncome, 0)}</div>
      </div>` : ''}
      ${lsRows.length ? `
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">🐄 Head sold</div>
        <div style="font-size:18px;font-weight:700;color:var(--ink)">${formatNumber(totalLsHead, 0)}</div>
      </div>
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">🐄 Livestock gross</div>
        <div style="font-size:18px;font-weight:700;color:var(--green)">${formatCurrency(totalLsGross, 0)}</div>
      </div>` : ''}
      <div style="padding:12px 18px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Invoices</div>
        <div style="font-size:18px;font-weight:700;color:var(--ink)">${rows.length}</div>
      </div>
      <div style="padding:12px 18px">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Pending / Complete</div>
        <div style="font-size:13px;font-weight:600;color:var(--amber)">${formatCurrency(totalPending, 0)}</div>
        <div style="font-size:13px;font-weight:600;color:var(--green)">${formatCurrency(totalComplete, 0)}</div>
      </div>
    </div>

    </div>
    <div style="overflow-x:auto;-webkit-overflow-scrolling:touch">
    <table class="data-table" style="min-width:700px">
      <thead>
        <tr>
          <th style="white-space:nowrap">Date</th>
          <th>Type</th>
          <th>Buyer</th>
          <th>Commodities</th>
          <th class="num">Qty</th>
          <th class="num">Gross</th>
          <th class="num">Adj</th>
          <th class="num">Total</th>
          <th>Docs / Status</th>
          ${canWrite() ? '<th></th>' : ''}
        </tr>
      </thead>
      <tbody>
        ${rows.map(inv => {
          const lines = inv.line_items || [];
          // For batch invoices get commodity from linked contract
          const contractCommodity = _contracts.find(c => c.id === inv.forward_contract_id)?.commodity;
          const commodities = contractCommodity || 
            [...new Set(lines.map(l => l.commodity).filter(Boolean))].join(', ') || 
            (() => {
              if (!inv.batches) return null;
              const b = typeof inv.batches==='string'?JSON.parse(inv.batches):inv.batches;
              const descs = [...new Set(b.flatMap(batch => (batch.lines||[]).filter(l=>l.type==='income'&&l.line_type!=='qa').map(l=>l.description).filter(Boolean)))];
              return descs.join(', ');
            })() || inv.commodity_type || '—';
          return `
            <tr style="cursor:pointer" data-id="${inv.id}">
              <td class="muted" style="font-size:11px;white-space:nowrap">
                ${inv.invoice_date ? new Date(inv.invoice_date+'T00:00:00').toLocaleDateString('en-AU',{day:'2-digit',month:'numeric',year:'2-digit'}) : '—'}
                ${(() => { const b = inv.batches ? (typeof inv.batches==='string'?JSON.parse(inv.batches):inv.batches) : []; const isPY = b.some(x=>x.prior_year_income); return isPY ? `<span style="font-size:9px;background:#fef3c7;color:#92400e;border-radius:3px;padding:1px 5px;margin-left:3px;font-weight:600">Prior yr ${inv.season||''}</span>` : inv.season && inv.season !== (getActiveSeason()||'') ? `<span style="font-size:9px;background:var(--blue-light);color:var(--blue-text);border-radius:3px;padding:1px 4px;margin-left:3px">${inv.season}</span>` : ''; })()}
              </td>
              <td><span class="badge ${inv.sale_type === 'against_contract' ? 'badge-issued' : inv.sale_type === 'seed_transfer' ? 'badge-pending' : 'badge-draft'}">${inv.sale_type === 'against_contract' ? 'Contract' : inv.sale_type === 'seed_transfer' ? 'Seed' : 'Cash'}</span></td>
              <td><strong>${inv.buyer || '—'}</strong></td>
              <td class="muted text-sm" style="padding-top:4px;padding-bottom:4px">${(() => {
                // Show each commodity on its own line
                if (inv.batches && inv.batches.length) {
                  const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
                  const incomeLines = b.filter(x => (x.lines||[]).some(l => l.type==='income'));
                  if (incomeLines.length > 1) {
                    return incomeLines.map(x => {
                      const comm = x.lines?.find(l => l.type==='income' && l.line_type==='sale')?.description || x.description || x.commodity || '—';
                      return `<div style="line-height:1.6">${comm}</div>`;
                    }).join('');
                  }
                }
                return commodities + (inv.grade ? `<span style="font-size:10px;background:var(--page-bg);border:1px solid var(--border);border-radius:4px;padding:1px 6px;margin-left:4px">${inv.grade}</span>` : '');
              })()}</td>
              <td class="num text-sm" style="padding-top:4px;padding-bottom:4px">${(() => {
                // Show each line's qty separately — never sum across different commodities
                if (inv.batches && inv.batches.length) {
                  const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
                  const incomeLines = b.filter(x => (x.lines||[]).some(l => l.type==='income'));
                  if (incomeLines.length > 1) {
                    return incomeLines.map(x => `<div style="line-height:1.6">${formatNumber(parseFloat(x.qty)||0,2)} ${x.unit||''}</div>`).join('');
                  }
                  // Single line
                  const u = incomeLines[0]?.unit || inv.master_unit || '';
                  const q = parseFloat(incomeLines[0]?.qty) || 0;
                  return q ? formatNumber(q,2)+' '+u : '—';
                } else if (inv.total_qty && inv.master_unit) {
                  return formatNumber(parseFloat(inv.total_qty)||0,2)+' '+inv.master_unit;
                }
                return '—';
              })()}</td>
              <td class="num">${formatCurrency(inv.gross_amount, 0)}</td>
              <td class="num" style="color:${(inv.total_quality_adj||0)>0?'var(--green)':(inv.total_quality_adj||0)<0?'var(--red)':'inherit'}">${inv.total_quality_adj ? ((inv.total_quality_adj>0?'+':'')+formatCurrency(inv.total_quality_adj,0)) : '—'}</td>
              <td class="num">${formatCurrency((parseFloat(inv.gross_amount)||0)+(parseFloat(inv.total_quality_adj)||0), 0)}</td>

              <td style="font-size:11px;min-width:0">
                <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">
                  ${(() => {
                    const rctiUrl = (inv.rcti_files||[])[0]?.url || inv.rcti_url;
                    const ginUrl  = (inv.gin_files||[])[0]?.url  || inv.gin_url;
                    return (rctiUrl ? `<a href="${rctiUrl}" target="_blank" style="color:var(--blue);text-decoration:none" onclick="event.stopPropagation()" title="RCTI">📄</a>` : '') +
                      (ginUrl  ? `<a href="${ginUrl}"  target="_blank" style="color:var(--blue);text-decoration:none" onclick="event.stopPropagation()" title="Gin">🧾</a>` : '') +
                      (inv.xero_invoice_url ? `<a href="${inv.xero_invoice_url}" target="_blank" style="color:var(--blue);text-decoration:none" onclick="event.stopPropagation()" title="Xero">📋</a>` : '');
                  })()}
                  <span class="badge ${inv.status === 'complete' ? 'badge-paid' : 'badge-amber'}" style="${inv.status !== 'complete' ? 'background:var(--amber-light);color:var(--amber-text)' : ''}">
                    ${inv.status === 'complete' ? 'Complete' : 'Pending'}
                  </span>
                  ${canWrite() ? `<input class="xero-ref-input" data-id="${inv.id}" value="${inv.xero_invoice_number || ''}" style="border:1px solid var(--border);border-radius:3px;background:transparent;width:60px;font-size:10px;color:var(--hint);padding:1px 4px" placeholder="Xero #">` : (inv.xero_invoice_number ? `<span style="color:var(--hint)">${inv.xero_invoice_number}</span>` : '')}
                </div>
              </td>
              ${canWrite() ? `
                <td>
                  <div class="flex gap-2">
                    <button class="btn btn-ghost btn-sm edit-inv-btn" data-id="${inv.id}">Edit</button>
                    <button class="btn btn-ghost btn-sm del-inv-btn" data-id="${inv.id}" style="color:var(--red)">Delete</button>
                    ${inv.status === 'pending' && !inv.xero_invoice_number ? `
                      <button class="btn btn-ghost btn-sm push-xero-btn" data-id="${inv.id}" style="color:var(--blue)">Push to Xero</button>
                      <button class="btn btn-ghost btn-sm xero-btn" data-id="${inv.id}" style="color:var(--muted)">+ Xero ref</button>
                    ` : ''}
                  </div>
                </td>
              ` : ''}
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
    </div>
  `;

  // Row click → detail view
  wrap.querySelectorAll('tbody tr').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const inv = _invoices.find(i => i.id === row.dataset.id);
      if (inv) _openDetail(inv, container);
    });
  });

  // Delete button
  wrap.querySelectorAll('.del-inv-btn').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      e.preventDefault();
      const inv = _invoices.find(i => i.id === btn.dataset.id);
      if (!inv) return;
      openModal({
        title: 'Delete invoice',
        bodyHTML: '<p style="font-size:14px">Delete invoice for <strong>' + (inv.buyer || 'this buyer') + '</strong>' + (inv.invoice_date ? ' dated ' + formatDate(inv.invoice_date) : '') + '?</p>' + (inv.xero_invoice_number ? '<p style="color:var(--amber);font-size:13px;margin-top:6px">⚠️ This invoice has been pushed to Xero as <strong>' + inv.xero_invoice_number + '</strong>. Deleting here will not remove it from Xero.</p>' : '') + '<p style="color:var(--red);font-size:13px;margin-top:8px">This cannot be undone.</p>',
        confirmLabel: 'Delete',
        confirmClass: 'btn-danger',
        onConfirm: async () => {
          try {
            await dbDelete('invoices', inv.id);
            _invoices = _invoices.filter(i => i.id !== inv.id);
            toast('Invoice deleted', 'success');
            _renderTable(container);
          } catch(err) {
            toast('Delete failed: ' + err.message, 'error');
          }
        }
      });
    });
  });

  // Edit button
  wrap.querySelectorAll('.edit-inv-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const inv = _invoices.find(i => i.id === btn.dataset.id);
      if (inv) {
        if (inv.sale_subtype === 'yard' || inv.sale_subtype === 'private' || inv.master_unit === 'head') {
          openLivestockForm(container, inv);
        } else {
          openInvoiceForm(container, inv);
        }
      }
    });
  });

  // Push to Xero
  wrap.querySelectorAll('.push-xero-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const inv = _invoices.find(i => i.id === btn.dataset.id);
      if (!inv) return;
      btn.textContent = 'Pushing...';
      btn.disabled = true;
      try {
        const res = await apiFetch('/api/xero-push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ invoice_id: inv.id, farm_id: inv.farm_id }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to push to Xero');
        toast('Pushed to Xero — ' + (data.xero_invoice_number || 'Draft created'), 'success');
        await _loadData();
        _renderTable(container);
      } catch (err) {
        toast(err.message, 'error');
        btn.textContent = 'Push to Xero';
        btn.disabled = false;
      }
    });
  });

  // Editable Xero ref
  wrap.querySelectorAll('.xero-ref-input').forEach(inp => {
    const save = async () => {
      const val = inp.value.trim();
      const inv = _invoices.find(i => i.id === inp.dataset.id);
      if (!inv || val === (inv.xero_invoice_number || '')) return;
      try {
        await dbUpdate('invoices', inp.dataset.id, {
          xero_invoice_number: val || null,
          status: val ? 'complete' : 'pending',
        });
        const idx = _invoices.findIndex(i => i.id === inp.dataset.id);
        if (idx >= 0) { _invoices[idx].xero_invoice_number = val || null; _invoices[idx].status = val ? 'complete' : 'pending'; }
        _renderTable(container);
      } catch (err) { toast('Failed to save: ' + err.message, 'error'); }
    };
    inp.addEventListener('blur', save);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
  });

  // Xero ref button
  wrap.querySelectorAll('.xero-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const inv = _invoices.find(i => i.id === btn.dataset.id);
      if (inv) _xeroRefModal(inv, container);
    });
  });
}

function _openDetail(inv, container) {
  const lines = inv.line_items || [];

  const contract = inv.forward_contract_id ? _contracts.find(c => c.id === inv.forward_contract_id) : null;
  // Get season from first line item that has one
  const season = lines.find(l => l.season)?.season || inv.season || '—';

  openModal({
    title: (inv.sale_type === 'against_contract' ? 'Contract sale' : inv.sale_type === 'seed_transfer' ? 'Seed sale / transfer' : 'Cash sale') + ' — ' + (inv.buyer || ''),
    confirmLabel: canWrite() ? 'Edit' : null,
    confirmClass: 'btn-secondary',
    onConfirm: canWrite() ? async () => {
      if (inv.sale_subtype === 'yard' || inv.sale_subtype === 'private' || inv.master_unit === 'head') {
        openLivestockForm(container, inv);
      } else {
        openInvoiceForm(container, inv);
      }
    } : null,
    bodyHTML: `
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:14px">
        <div><p style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:3px">Date</p><p style="font-size:var(--text-sm);font-weight:500">${formatDate(inv.invoice_date)}</p></div>
        <div><p style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:3px">Season</p><p style="font-size:var(--text-sm);font-weight:500">${season}</p></div>
        <div><p style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:3px">Buyer</p><p style="font-size:var(--text-sm);font-weight:600">${inv.buyer || '—'}</p></div>
      </div>

      ${contract ? `<div style="background:var(--blue-light);border-radius:6px;padding:8px 12px;margin-bottom:14px;font-size:var(--text-sm)">
        <strong>Contract:</strong> ${contract.contract_number || 'Contract'} — ${contract.commodity || ''} @ ${formatCurrency(contract.price_per_unit, 2)}/${contract.unit || ''}
      </div>` : ''}

      <p style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);font-weight:600;margin-bottom:6px">Income — Line Items</p>
      <table class="data-table" style="margin-bottom:16px">
        <thead><tr>
          <th>Commodity</th><th>Grade</th><th>Docket</th><th class="num">Qty</th><th>Unit</th>
          <th class="num">Price/unit ($)</th><th class="num">Quality adj ($)</th><th class="num">Line total ($)</th>
        </tr></thead>
        <tbody>
          ${lines.map(l => `<tr>
            <td>${l.commodity || '—'}</td>
            <td class="muted">${l.grade || '—'}</td>
            <td class="muted">${l.docket || '—'}</td>
            <td class="num">${formatNumber(l.qty, 0)}</td>
            <td class="muted">${l.unit || '—'}</td>
            <td class="num">${formatCurrency(l.price, 2)}</td>
            <td class="num" style="color:${(l.quality_adj||0) > 0 ? 'var(--green)' : (l.quality_adj||0) < 0 ? 'var(--red)' : 'inherit'}">${l.quality_adj ? formatCurrency(l.quality_adj, 2) : '—'}</td>
            <td class="num"><strong>${formatCurrency(l.total, 2)}</strong></td>
          </tr>`).join('')}
        </tbody>
      </table>



      ${inv.notes ? `<div style="background:var(--page-bg);border-radius:6px;padding:8px 12px;margin-bottom:14px">
        <p style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px">Notes</p>
        <p style="font-size:var(--text-sm)">${inv.notes}</p>
      </div>` : ''}

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
        <div></div>
        <div style="background:var(--page-bg);border-radius:6px;padding:12px">
          <p style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);font-weight:600;margin-bottom:8px">Invoice Summary</p>
          <div style="display:flex;flex-direction:column;gap:4px">
            <div style="display:flex;justify-content:space-between;font-size:var(--text-sm)"><span style="color:var(--muted)">Gross</span><span>${formatCurrency(inv.gross_amount, 2)}</span></div>
            ${inv.total_quality_adj ? `<div style="display:flex;justify-content:space-between;font-size:var(--text-sm)"><span style="color:var(--muted)">Quality adj</span><span style="color:${inv.total_quality_adj > 0 ? 'var(--green)' : 'var(--red)'}">${inv.total_quality_adj > 0 ? '+' : ''}${formatCurrency(inv.total_quality_adj, 2)}</span></div>` : ''}
            <div style="display:flex;justify-content:space-between;font-weight:700;font-size:var(--text-md)"><span>Total income</span><span style="color:var(--blue)">${formatCurrency((parseFloat(inv.gross_amount)||0)+(parseFloat(inv.total_quality_adj)||0), 2)}</span></div>
          </div>
        </div>
      </div>

      ${inv.xero_invoice_number ? `<div style="margin-top:10px;font-size:var(--text-sm);color:var(--muted)">Xero ref: <strong style="color:var(--ink)">${inv.xero_invoice_number}</strong></div>` : ''}

      <div style="margin-top:14px;padding-top:10px;border-top:1px solid var(--border-light);font-size:11px;color:var(--hint);display:flex;justify-content:space-between;align-items:center">
        <span>
          ${inv.created_at ? 'Entered ' + new Date(inv.created_at).toLocaleDateString('en-AU',{day:'numeric',month:'short',year:'numeric'}) + ' at ' + new Date(inv.created_at).toLocaleTimeString('en-AU',{hour:'2-digit',minute:'2-digit'}) : ''}
          ${inv.created_by && _userProfiles[inv.created_by] ? ' · ' + (_userProfiles[inv.created_by].full_name || '') : ''}
        </span>
        ${inv.updated_at && inv.updated_at !== inv.created_at ? '<span>Last edited ' + new Date(inv.updated_at).toLocaleDateString('en-AU',{day:'numeric',month:'short',year:'numeric'}) + '</span>' : ''}
      </div>
    `,
  });
}

function _xeroRefModal(inv, container) {
  openModal({
    title: 'Enter Xero invoice number',
    confirmLabel: 'Save & mark complete',
    bodyHTML: `
      <p style="font-size:var(--text-sm);color:var(--muted);margin-bottom:12px">Once you enter the Xero invoice number the sale will be marked as complete.</p>
      <div class="form-group">
        <label class="form-label">Xero invoice number</label>
        <input class="form-input" id="xero-ref" type="text" placeholder="e.g. INV-0042" autofocus>
      </div>
    `,
    onConfirm: async (modal) => {
      const ref = qs('#xero-ref', modal)?.value?.trim();
      if (!ref) throw new Error('Please enter the Xero invoice number');
      await dbUpdate('invoices', inv.id, { xero_invoice_number: ref, status: 'complete' });
      const idx = _invoices.findIndex(i => i.id === inv.id);
      if (idx >= 0) { _invoices[idx].xero_invoice_number = ref; _invoices[idx].status = 'complete'; }
      toast('Invoice marked complete', 'success');
      _renderTable(container);
    },
  });
}

// ── Invoice form ──────────────────────────────────────────────

// ── RCTI / Gin receipt extraction ────────────────────────────

async function _callExtractAPI(file, farm, documentType) {
  // Netlify function body limit is ~6MB; base64 adds ~33% overhead
  if (file.size > 4 * 1024 * 1024) {
    throw new Error(`File too large (${(file.size/1024/1024).toFixed(1)}MB). Please use a PDF under 4MB.`);
  }

  // Try to extract text client-side using PDF.js — much faster than sending binary
  let pdf_text = null;
  try {
    if (file.type === 'application/pdf' || file.name.endsWith('.pdf')) {
      // Load PDF.js if not already loaded
      if (!window.pdfjsLib) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
          s.onload = resolve; s.onerror = reject;
          document.head.appendChild(s);
        });
        window.pdfjsLib.GlobalWorkerOptions.workerSrc =
          'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      }
      const arrayBuffer = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      const pages = [];
      for (let i = 1; i <= Math.min(pdf.numPages, 10); i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        pages.push(content.items.map(item => item.str).join(' '));
      }
      pdf_text = pages.join('\n\n');
    }
  } catch(e) {
    console.warn('PDF.js text extraction failed, falling back to binary:', e.message);
    pdf_text = null;
  }

  // Build request body — prefer text over binary
  // Include active contracts so Claude can match contract numbers from the document
  const activeSeason = typeof getActiveSeason === 'function' ? getActiveSeason() : '';
  const contractList = (window._cfmContracts || [])
    .filter(c => !activeSeason || c.crop_year === activeSeason)
    .map(c => ({ id: c.id, number: c.contract_number, commodity: c.commodity, buyer: c.counterparty || c.buyer }));
  const body = { farm_id: farm.id, document_type: documentType, contracts: contractList };
  if (pdf_text && pdf_text.trim().length > 50) {
    console.log('[RCTI] Sending extracted text:', pdf_text.length, 'chars');
    body.pdf_text = pdf_text;
  } else {
    console.log('[RCTI] Text extraction failed or empty, sending binary PDF');
    // Fallback to base64 for image-based PDFs or if text extraction failed
    body.pdf_base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  const res = await apiFetch('/api/extract-rcti', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // Guard against HTML error pages from Netlify (timeout, 404, oversized body)
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    const text = await res.text();
    throw new Error(`Server error (${res.status}) — ${text.slice(0,80)}`);
  }
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error || 'Extraction failed');
  return json;
}

async function _extractFromGinReceipt(batchDiv, file, modal, addBatchLine, recalcBatch) {
  const farm = getActiveFarm();
  const btn = batchDiv.querySelector('.b-extract-gin');
  const origText = btn?.textContent;
  if (btn) { btn.textContent = 'Extracting...'; btn.disabled = true; }
  try {
    const { extracted } = await _callExtractAPI(file, farm, 'gin_receipt');
    if (!extracted) throw new Error('No data returned');
    batchDiv._expenseFiles = batchDiv._expenseFiles || [];
    batchDiv._expenseFiles.push(file);
    const list = batchDiv.querySelector('.b-expense-file-list');
    if (list) {
      const pill = document.createElement('span');
      pill.style.cssText = 'display:inline-flex;align-items:center;gap:4px;background:var(--page-bg);border:1px solid var(--border-light);border-radius:12px;padding:2px 8px;font-size:10px;color:var(--ink)';
      pill.textContent = 'PDF: ' + file.name.slice(0, 25);
      list.appendChild(pill);
    }
    const docketInput = batchDiv.querySelector('.b-expense-docket');
    if (docketInput && extracted.receipt_number && !docketInput.value) docketInput.value = extracted.receipt_number;
    const expLines = batchDiv.querySelector('.b-expense-lines');
    if (expLines) {
      const rows = expLines.querySelectorAll('tr');
      if (rows.length === 1 && !rows[0].querySelector('.bl-desc')?.value && !rows[0].querySelector('.bl-amount')?.value) rows[0].remove();
    }
    const charges = extracted.charges || [];
    if (!charges.length) { toast('No charge lines found in document', 'error'); return; }
    charges.forEach(c => {
      if (!c.description || c.total_amount == null) return;
      addBatchLine(batchDiv, { description: c.description, amount: -Math.abs(c.total_amount), type: 'expense' }, 'expense');
    });
    recalcBatch(batchDiv);
    toast(charges.length + ' expense line' + (charges.length !== 1 ? 's' : '') + ' extracted', 'success');
  } catch(e) {
    console.error('Gin extraction error:', e);
    toast('Extraction failed: ' + e.message, 'error');
  } finally {
    if (btn) { btn.textContent = origText; btn.disabled = false; }
  }
}

async function _extractFromRCTI(batchDiv, file, modal, addBatchLine, recalcBatch) {
  const farm = getActiveFarm();
  const btn = batchDiv.querySelector('.b-extract-rcti');
  const origText = btn?.textContent;
  if (btn) { btn.textContent = 'Extracting...'; btn.disabled = true; }
  try {
    const { extracted, extraction_id, examples_used } = await _callExtractAPI(file, farm, 'rcti');
    if (!extracted) throw new Error('No data returned');
    batchDiv._incomeFiles = batchDiv._incomeFiles || [];
    batchDiv._incomeFiles.push(file);
    const list = batchDiv.querySelector('.b-income-file-list');
    if (list) {
      const pill = document.createElement('span');
      pill.style.cssText = 'display:inline-flex;align-items:center;gap:4px;background:var(--page-bg);border:1px solid var(--border-light);border-radius:12px;padding:2px 8px;font-size:10px;color:var(--ink)';
      pill.textContent = 'PDF: ' + file.name.slice(0, 25);
      list.appendChild(pill);
    }
    _showRCTIReview(extracted, extraction_id, examples_used || 0, batchDiv, modal, farm, addBatchLine, recalcBatch);
  } catch(e) {
    console.error('RCTI extraction error:', e);
    toast('Extraction failed: ' + e.message, 'error');
  } finally {
    if (btn) { btn.textContent = origText; btn.disabled = false; }
  }
}

function _showRCTIReview(data, extractionId, examplesUsed, batchDiv, parentModal, farm, addBatchLine, recalcBatch) {
  const issues = (data._confidence_issues?.length || 0) + (data._unfound_fields?.length || 0);
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:2000;overflow-y:auto;padding:20px';
  const fieldDefs = [
    ['RCTI number','rcti_number'],['Gin / buyer','gin_name'],['Invoice date','invoice_date'],
    ['Crop year','crop_year'],['Bale count','bale_count'],
    ['Gross proceeds','gross_proceeds'],['Net payment','net_payment'],['Notes','notes']
  ];
  let html = '<div style="background:white;border-radius:12px;max-width:680px;margin:0 auto">';
  html += '<div style="padding:16px 20px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between">';
  html += '<div><div style="font-size:15px;font-weight:700">RCTI extraction results</div>';
  html += '<div style="font-size:11px;color:var(--hint);margin-top:2px">' + (examplesUsed ? 'Accuracy improving — ' + examplesUsed + ' past corrections used' : 'First extraction from this document type') + '</div></div>';
  html += '<div style="display:flex;gap:8px"><button id="rcti-cancel" class="btn btn-ghost btn-sm">Cancel</button><button id="rcti-apply" class="btn btn-primary btn-sm">Apply</button></div></div>';
  if (issues) {
    html += '<div style="margin:12px 16px;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:10px 12px;font-size:12px;color:#92400e"><strong>Flagged:</strong>';
    if (data._confidence_issues?.length) html += '<div>Low confidence: ' + data._confidence_issues.join(', ') + '</div>';
    if (data._unfound_fields?.length) html += '<div>Not found: ' + data._unfound_fields.join(', ') + '</div>';
    html += '</div>';
  }
  html += '<div style="padding:16px 20px;display:grid;grid-template-columns:1fr 1fr;gap:10px">';
  fieldDefs.forEach(function(fd) {
    var label = fd[0]; var key = fd[1];
    var val = data[key];
    if (Array.isArray(val)) val = val.join(', ');
    if (val == null) val = '';
    // Round bale_count to 2 decimal places
    if (key === 'bale_count' && val !== '') val = (Math.round(parseFloat(val)*100)/100).toFixed(2);
    html += '<div class="form-group" style="margin:0"><label class="form-label" style="font-size:10px">' + label + '</label>';
    html += '<input class="form-input rcti-field" data-key="' + key + '" type="text" value="' + String(val).replace(/"/g, '&quot;') + '" style="font-size:12px"></div>';
  });
  html += '</div></div>';
  overlay.innerHTML = html;
  document.body.appendChild(overlay);
  overlay.querySelector('#rcti-cancel')?.addEventListener('click', () => overlay.remove());
  overlay.querySelector('#rcti-apply')?.addEventListener('click', () => {
    const corrected = Object.assign({}, data);
    overlay.querySelectorAll('.rcti-field').forEach(inp => { corrected[inp.dataset.key] = inp.value; });
    const docketInput = batchDiv.querySelector('.b-income-docket');
    if (docketInput && corrected.docket_numbers && !docketInput.value)
      docketInput.value = Array.isArray(corrected.docket_numbers) ? corrected.docket_numbers.join(', ') : corrected.docket_numbers;
    const masterQtyInput = parentModal.querySelector('#f-master-qty');
    if (masterQtyInput && corrected.bale_count && !masterQtyInput.value) masterQtyInput.value = corrected.bale_count;
    const dateInput = parentModal.querySelector('#f-date');
    if (dateInput && !dateInput.value && corrected.invoice_date) dateInput.value = corrected.invoice_date;
    const buyerInput = parentModal.querySelector('#f-buyer');
    if (buyerInput && !buyerInput.value && corrected.gin_name) buyerInput.value = corrected.gin_name;
    if (corrected.gross_proceeds) {
      const incLines = batchDiv.querySelector('.b-income-lines');
      if (incLines) {
        const rows = incLines.querySelectorAll('tr');
        if (rows.length === 1 && !rows[0].querySelector('.bl-amount')?.value) rows[0].remove();
      }
      const contractSel = parentModal.querySelector('#f-contract');
      const cMatch = _contracts.find(c => c.id === contractSel?.value);
      addBatchLine(batchDiv, { description: cMatch?.commodity || 'Cotton Lint', amount: parseFloat(corrected.gross_proceeds)||0, type: 'income', line_type: 'sale' }, 'income');
    }
    if (data.quality_premiums_discounts && data.quality_premiums_discounts.length) {
      const totalQA = data.quality_premiums_discounts.reduce((s, q) => s + (q.total_amount || 0), 0);
      if (totalQA !== 0) addBatchLine(batchDiv, { description: 'Quality adjustment', amount: totalQA, type: 'income', line_type: 'qa' }, 'income');
    }
    if (extractionId) apiFetch('/api/extract-rcti', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ farm_id: farm.id, save_example: true, extraction_id: extractionId, correction: corrected }) }).catch(() => {});
    recalcBatch(batchDiv);
    overlay.remove();
    toast('RCTI data applied - please review', 'success');
  });
}

// Get past line descriptions scoped to current farm+season
function _getPastDescriptions(type) {
  const season = getActiveSeason();
  const descs = new Set();
  _invoices.forEach(inv => {
    if (season && inv.season && inv.season !== season) return;
    if (inv.batches) {
      const b = typeof inv.batches==='string'?JSON.parse(inv.batches):inv.batches;
      b.forEach(batch => (batch.lines||[]).forEach(l => {
        if (l.type === type && l.description?.trim()) descs.add(l.description.trim());
      }));
    }
    (inv.line_items||[]).forEach(l => {
      if (l.type === type && l.description?.trim()) descs.add(l.description.trim());
    });
  });
  return [...descs].sort();
}

export async function openInvoiceForm(container, existing = null, defaultSaleType = null) {
  const farm = getActiveFarm();
  const isEdit = !!existing;
  const activeSeason = getActiveSeason() || '';

  // Commodity list comes from the farm's configured commodities — season-independent
  // so historical invoices (2019/20 etc.) always see the full list
  await loadCommodities();
  const farmCommodities = getCommodities().map(c => c.name);

  const formEl = document.createElement('div');
  formEl.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:500;overflow-y:auto;padding:20px';

  const modal = document.createElement('div');
  modal.style.cssText = 'background:var(--white);border-radius:var(--radius-xl);max-width:1060px;margin:0 auto;display:flex;flex-direction:column;overflow:hidden';

  // Existing data — parse batches into per-line data for the multi-line form
  const existingBatches = existing?.batches
    ? (typeof existing.batches === 'string' ? JSON.parse(existing.batches) : existing.batches)
    : [];

  // Prior year mode — determines if this invoice's batches are flagged as prior_year_income
  // Detect from existing invoice (any batch with prior_year_income=true), or start false for new
  let priorYearMode = existingBatches.some(b => b.prior_year_income === true);

  // Build line data from batches: each batch → one line item in the form
  // A batch has: qty, crop_year, lines[] (income sale + optional qa)
  const existingLines = existingBatches.length
    ? existingBatches.map(b => {
        const saleLine = (b.lines||[]).find(l => l.type==='income' && l.line_type!=='qa');
        const qaLine   = (b.lines||[]).find(l => l.type==='income' && l.line_type==='qa');
        return {
          commodity:  saleLine?.description || '',
          grade:      b.grade || '',
          crop_year:  b.crop_year || activeSeason,
          qty:        parseFloat(b.qty) || '',
          unit:       b.unit || existing?.master_unit || 'bale',
          description: b.description || '',
          gross:      saleLine ? parseFloat(saleLine.amount) || '' : '',
          qa:         qaLine   ? parseFloat(qaLine.amount)   || '' : '',
          income_files: b.income_files || [],
        };
      })
    : existing
      ? [{
          commodity:  (existing.line_items||[])[0]?.commodity || '',
          crop_year:  existing.season || activeSeason,
          qty:        existing.total_qty || '',
          unit:       existing.master_unit || 'bale',
          description: '',
          gross:      existing.gross_amount || '',
          qa:         existing.total_quality_adj || '',
          income_files: existing.rcti_files || [],
        }]
      : [];

  // Sum totals for legacy uses
  const existingQty   = existingLines.reduce((s, l) => s + (parseFloat(l.qty)||0), 0) || '';
  const existingGross = existingLines.reduce((s, l) => s + (parseFloat(l.gross)||0), 0) || '';
  const existingQA    = existingLines.reduce((s, l) => s + (parseFloat(l.qa)||0), 0) || '';
  const existingRctiFiles = existing?.rcti_files
    || existingBatches.flatMap(b => b.income_files||[])
    || [];
  const isMultiBatch = existingBatches.length > 1;

  modal.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 20px;border-bottom:1px solid var(--border-light);background:#fafbfc">
      <h2 style="font-size:var(--text-md);font-weight:600">${isEdit ? 'Edit invoice' : 'New invoice'}</h2>
      <div style="display:flex;align-items:center;gap:10px">
        ${canWrite() ? `<button id="btn-prior-year-toggle" type="button" class="btn btn-sm" style="font-size:11px;padding:4px 10px;border-radius:20px;transition:all .2s;${priorYearMode ? 'background:#fef3c7;color:#92400e;border:1.5px solid #fcd34d;font-weight:600' : 'background:var(--page-bg);color:var(--ink-mid);border:1px solid var(--border)'}">
          ⏮ Prior year entry
        </button>` : ''}
        <button id="inv-close" style="background:none;border:none;font-size:18px;cursor:pointer;color:var(--hint);padding:2px 6px;border-radius:4px">✕</button>
      </div>
    </div>
    <div style="padding:20px;overflow-y:auto;flex:1" id="inv-form-body">

      <!-- Prior year mode banner -->
      <div id="prior-year-banner" style="display:${priorYearMode ? '' : 'none'};background:#fffbeb;border:1.5px solid #fcd34d;border-radius:var(--radius-md);padding:10px 14px;margin-bottom:14px;font-size:12px;color:#92400e">
        <strong>⏮ Prior year entry mode</strong> — this invoice will be recorded as carryover income in the current season's management report. The contract selector shows contracts from the prior season (${(() => { const [y] = (activeSeason||'').split('-').map(Number); return y ? `${y-1}-${String(y).slice(-2)}` : 'prior year'; })()}).
      </div>

      ${isMultiBatch ? `<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:var(--radius-md);padding:10px 14px;margin-bottom:14px;font-size:12px;color:#92400e">
        ⚠ This invoice has ${existingBatches.length} batches. Totals are summed across all batches — saving will consolidate them into one.
      </div>` : ''}

      <!-- RCTI Upload -->
      <div style="border:2px dashed var(--border);border-radius:var(--radius-md);padding:16px;margin-bottom:20px;background:var(--page-bg)">
        <div style="font-size:13px;font-weight:600;margin-bottom:4px">📄 RCTI / Invoice</div>
        <div style="font-size:11px;color:var(--hint);margin-bottom:12px">Upload an RCTI PDF and AI will extract the details. Or enter manually below.</div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <input type="file" id="rcti-pdf-upload" accept=".pdf,image/*" style="font-size:12px;flex:1;min-width:180px">
          <button class="btn btn-secondary btn-sm" id="btn-extract-rcti" type="button">✨ Extract details</button>
        </div>
        <div id="rcti-extract-status" style="min-height:16px;margin-top:8px;font-size:11px"></div>
        ${existingRctiFiles.length ? `
          <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px">
            ${existingRctiFiles.map(f => `<a href="${f.url}" target="_blank" style="font-size:10px;color:var(--blue);text-decoration:none;background:var(--blue-light);border-radius:4px;padding:2px 8px">📄 ${f.filename||'RCTI'}</a>`).join('')}
          </div>` : ''}
        <div id="rcti-file-list" style="margin-top:6px"></div>
      </div>

      <!-- Sale type -->
      <div style="display:flex;gap:10px;margin-bottom:16px">
        <div id="inv-opt-contract" style="flex:1;border:2px solid var(--blue);border-radius:var(--radius-md);padding:10px 14px;cursor:pointer;background:var(--blue-light)">
          <p style="font-size:13px;font-weight:600;color:var(--blue-text)">Contract sale</p>
          <p style="font-size:11px;color:var(--blue);margin-top:2px">Against a forward contract</p>
        </div>
        <div id="inv-opt-cash" style="flex:1;border:1px solid var(--border);border-radius:var(--radius-md);padding:10px 14px;cursor:pointer">
          <p style="font-size:13px;font-weight:600;color:var(--ink-mid)">Cash sale</p>
          <p style="font-size:11px;color:var(--hint);margin-top:2px">Price set at time of sale</p>
        </div>
        <div id="inv-opt-seed" style="flex:1;border:1px solid var(--border);border-radius:var(--radius-md);padding:10px 14px;cursor:pointer">
          <p style="font-size:13px;font-weight:600;color:var(--ink-mid)">Seed sale / transfer</p>
          <p style="font-size:11px;color:var(--hint);margin-top:2px">Internal or external seed transfer</p>
        </div>
      </div>

      <!-- Contract selector -->
      <div id="f-contract-section" style="margin-bottom:16px">
        <label class="form-label">Forward contract</label>
        <div style="position:relative" id="f-contract-wrap">
          <input type="text" id="f-contract-search" class="form-input" placeholder="Search contracts…" autocomplete="off"
            value="${existing?.forward_contract_id ? (() => { const c = _contracts.find(x=>x.id===existing.forward_contract_id); return c ? (c.counterparty||c.buyer||'')+'  |  '+(c.contract_number||'')+'  —  '+(c.commodity||'')+' — '+formatNumber(c.quantity,0)+' '+(c.unit||'')+' @ '+formatCurrency(c.price_per_unit,2) : ''; })() : ''}"
            style="width:100%">
          <input type="hidden" id="f-contract" value="${existing?.forward_contract_id||''}">
          <div id="f-contract-dropdown" style="display:none;position:absolute;top:100%;left:0;right:0;z-index:200;background:white;border:1px solid var(--border);border-radius:var(--radius-md);margin-top:2px;max-height:220px;overflow-y:auto;box-shadow:0 4px 12px rgba(0,0,0,.1)">
            <div id="f-contract-opts"></div>
          </div>
        </div>
        <div id="f-contract-summary" style="display:none;grid-template-columns:repeat(4,1fr) 1.2fr;gap:10px;background:var(--blue-light);border-radius:var(--radius-sm);padding:12px;margin-top:8px">
          <div><p style="font-size:10px;color:var(--blue-text);text-transform:uppercase;letter-spacing:.07em;margin-bottom:3px">Contract qty</p><p id="cs-qty" style="font-weight:600;color:var(--blue-text)">—</p></div>
          <div><p style="font-size:10px;color:var(--blue-text);text-transform:uppercase;letter-spacing:.07em;margin-bottom:3px">Already invoiced</p><p id="cs-invoiced" style="font-weight:600;color:var(--blue-text)">—</p></div>
          <div><p style="font-size:10px;color:var(--blue-text);text-transform:uppercase;letter-spacing:.07em;margin-bottom:3px">Remaining</p><p id="cs-remaining" style="font-weight:600;color:var(--blue)">—</p></div>
          <div><p style="font-size:10px;color:var(--blue-text);text-transform:uppercase;letter-spacing:.07em;margin-bottom:3px">Avg price to date</p><p id="cs-avg" style="font-weight:600;color:var(--blue-text)">—</p></div>
          <div style="border-left:2px solid var(--blue);padding-left:10px"><p style="font-size:10px;color:var(--blue-text);text-transform:uppercase;letter-spacing:.07em;margin-bottom:3px">Contract price</p><p id="cs-price" style="font-size:18px;font-weight:700;color:var(--blue)">—</p></div>
        </div>
      </div>

      <!-- Core fields -->
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:16px">
        <div class="form-group" style="margin:0">
          <label class="form-label">Buyer <span style="color:var(--red)">*</span></label>
          <input class="form-input" id="f-buyer" type="text" value="${existing?.buyer||''}" placeholder="Gin or buyer name">
        </div>
        <div class="form-group" style="margin:0">
          <label class="form-label">Date <span style="color:var(--red)">*</span></label>
          <input class="form-input" id="f-date" type="date" value="${existing?.invoice_date||new Date().toISOString().slice(0,10)}">
        </div>
      </div>

      <!-- Grade (grain) -->
      <div id="f-grade-section" style="margin-bottom:16px;display:none">
        <label class="form-label">Grade / variety</label>
        <input class="form-input" id="f-grade" type="text" value="${existing?.grade||''}" placeholder="e.g. APW1, Malt, Canola SQ">
      </div>

      <!-- Line items -->
      <div style="margin-bottom:16px">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
          <label class="form-label" style="margin:0">Sale lines <span style="color:var(--red)">*</span></label>
          <button class="btn btn-ghost btn-sm" id="f-add-line" type="button">+ Add line</button>
        </div>

        <!-- Line headers -->
        <div style="display:grid;grid-template-columns:95px 1fr 80px 55px 75px 90px 110px 100px 30px;gap:6px;padding:4px 6px;background:var(--page-bg);border-radius:var(--radius-sm);margin-bottom:4px">
          ${['Season','Crop','Del. Grade','Unit','Qty','Price ($/u)','Line Total ($)','Adj ($) inferred',''].map(h =>
            `<div style="font-size:9px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.07em">${h}</div>`
          ).join('')}
        </div>

        <div id="f-lines"></div>

        <!-- Reconciliation row (grain invoices with contract) -->
        <div id="f-recon" style="display:none;margin-top:10px;padding:10px 14px;background:var(--blue-light,#eff6ff);border:1px solid var(--blue-border,#bfdbfe);border-radius:var(--radius-md);font-size:12px">
          <div style="font-weight:600;color:var(--blue-text,#1d4ed8);margin-bottom:6px;font-size:11px;text-transform:uppercase;letter-spacing:.06em">Grade reconciliation</div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
            <div>
              <div style="font-size:10px;color:var(--hint);margin-bottom:2px">Contracted value</div>
              <div id="recon-contracted" style="font-weight:600;font-family:var(--font-mono,monospace)">—</div>
              <div style="font-size:10px;color:var(--hint)" id="recon-contracted-note"></div>
            </div>
            <div>
              <div style="font-size:10px;color:var(--hint);margin-bottom:2px">Actual received</div>
              <div id="recon-actual" style="font-weight:600;font-family:var(--font-mono,monospace)">—</div>
            </div>
            <div>
              <div style="font-size:10px;color:var(--hint);margin-bottom:2px">Grade adjustment total</div>
              <div id="recon-adj" style="font-weight:700;font-family:var(--font-mono,monospace)">—</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Totals display -->
      <div style="background:var(--page-bg);border-radius:var(--radius-md);padding:12px 16px;margin-bottom:16px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px">
        <div>
          <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Gross proceeds</div>
          <div id="t-gross" style="font-size:16px;font-weight:600;color:var(--ink)">—</div>
        </div>
        <div>
          <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Quality adj</div>
          <div id="t-qa" style="font-size:16px;font-weight:600;color:var(--ink)">—</div>
        </div>
        <div style="border-left:2px solid var(--border);padding-left:12px">
          <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Total income</div>
          <div id="t-total" style="font-size:20px;font-weight:700;color:var(--blue)">—</div>
        </div>
      </div>

      <!-- Notes -->
      <div class="form-group" style="margin-bottom:16px">
        <label class="form-label">Notes</label>
        <textarea class="form-input" id="f-notes" rows="2" placeholder="Optional notes">${existing?.notes||''}</textarea>
      </div>

      <!-- Actions -->
      <div style="display:flex;justify-content:flex-end;gap:10px;padding-top:8px;border-top:1px solid var(--border-light)">
        <button class="btn btn-ghost" id="f-cancel">Cancel</button>
        <button class="btn btn-primary" id="f-save">✓ Save invoice</button>
      </div>
    </div>
  `;

  formEl.appendChild(modal);
  document.body.appendChild(formEl);

  function close() { formEl.remove(); }
  modal.querySelector('#inv-close')?.addEventListener('click', close);
  modal.querySelector('#f-cancel')?.addEventListener('click', close);
  formEl.addEventListener('click', e => { if (e.target === formEl) close(); });

  // ── Prior year toggle ─────────────────────────────────────────
  modal.querySelector('#btn-prior-year-toggle')?.addEventListener('click', () => {
    priorYearMode = !priorYearMode;
    const btn    = modal.querySelector('#btn-prior-year-toggle');
    const banner = modal.querySelector('#prior-year-banner');
    if (btn) {
      btn.style.cssText = btn.style.cssText.replace(/background:[^;]+;color:[^;]+;border:[^;]+;font-weight:[^;]+/,
        priorYearMode
          ? 'background:#fef3c7;color:#92400e;border:1.5px solid #fcd34d;font-weight:600'
          : 'background:var(--page-bg);color:var(--ink-mid);border:1px solid var(--border)');
    }
    if (banner) banner.style.display = priorYearMode ? '' : 'none';
    // Refresh the contract dropdown with correct season scope
    renderContractOpts('');
  });

  // ── RCTI extraction ──────────────────────────────────────────
  let _rctiFiles = [...existingRctiFiles];
  window._cfmContracts = _contracts; // expose for RCTI extraction

  modal.querySelector('#rcti-pdf-upload')?.addEventListener('change', function() {
    if (this.files[0]) {
      const list = modal.querySelector('#rcti-file-list');
      if (list) list.innerHTML = `<span style="font-size:10px;color:var(--blue)">📄 ${this.files[0].name}</span>`;
    }
  });

  modal.querySelector('#btn-extract-rcti')?.addEventListener('click', async () => {
    const fileInput = modal.querySelector('#rcti-pdf-upload');
    const statusEl = modal.querySelector('#rcti-extract-status');
    const file = fileInput?.files?.[0];
    if (!file) { statusEl.textContent = 'Please select a PDF first.'; statusEl.style.color = 'var(--red)'; return; }
    const btn = modal.querySelector('#btn-extract-rcti');
    btn.disabled = true; btn.textContent = 'Extracting…';
    statusEl.textContent = 'Reading PDF…'; statusEl.style.color = 'var(--hint)';
    try {
      const { extracted, extraction_id, examples_used } = await _callExtractAPI(file, farm, 'rcti');
      if (!extracted) throw new Error('No data returned');
      _rctiFiles.push(file);

      // Populate header fields
      const setField = (id, val, _unused) => {
        const el = modal.querySelector('#' + id);
        if (!el || val == null || val === '') return;
        el.value = val;
        el.style.borderColor = ''; el.style.background = '';
        el.dispatchEvent(new Event('input'));
      };
      if (!modal.querySelector('#f-buyer').value) setField('f-buyer', extracted.gin_name);
      if (!modal.querySelector('#f-date').value) setField('f-date', extracted.invoice_date);

      // Populate first line item with extracted values
      const firstLine = linesWrap.querySelector(':scope > div');
      if (firstLine) {
        const setLine = (cls, val) => {
          if (val == null || val === '') return;
          const el = firstLine.querySelector('.' + cls);
          if (el) { el.value = val; el.dispatchEvent(new Event('input')); }
        };
        setLine('cl-qty', extracted.bale_count);
        setLine('cl-gross', extracted.gross_proceeds);
        if (extracted.unit) setLine('cl-unit', extracted.unit);
        // QA: use quality_adj from extraction directly (already derived server-side as net - gross)
        const qaVal = extracted.quality_adj != null && extracted.quality_adj !== 0
          ? extracted.quality_adj : null;
        if (qaVal != null) setLine('cl-qa', qaVal);
        // Pre-fill commodity from matched contract if available (select dropdown)
        const contractEl = contractHidden;
        if (!firstLine.querySelector('.cl-commodity').value && contractEl?.value) {
          const mc = _contracts.find(c => c.id === contractEl.value);
          if (mc?.commodity) {
            // Try to select from dropdown; if not present add it as an option
            const sel = firstLine.querySelector('.cl-commodity');
            const opt = [...sel.options].find(o => o.value === mc.commodity);
            if (opt) { sel.value = mc.commodity; }
            else { sel.insertAdjacentHTML('beforeend', `<option value="${mc.commodity}" selected>${mc.commodity}</option>`); }
          }
        }
      }

      // Auto-match contract number from document
      if (extracted.contract_number_matched) {
        const matchedContract = _contracts.find(c =>
          c.contract_number?.toLowerCase() === extracted.contract_number_matched?.toLowerCase()
        );
        if (matchedContract && !contractHidden.value) {
          contractHidden.value = matchedContract.id;
          contractSearch.value = (matchedContract.counterparty||matchedContract.buyer||'') + '  |  ' + (matchedContract.contract_number||'') + '  —  ' + (matchedContract.commodity||'') +
            ' — ' + formatNumber(matchedContract.quantity,0) + ' ' + (matchedContract.unit||'') +
            ' @ ' + formatCurrency(matchedContract.price_per_unit,2);
          updateContractSummary();
          _updateGradeVisibility(matchedContract?.commodity);
          const buyerEl = modal.querySelector('#f-buyer');
          if (buyerEl && !buyerEl.value) buyerEl.value = matchedContract.counterparty || matchedContract.buyer || '';
        }
      }

      // Save file reference for upload on save
      const list = modal.querySelector('#rcti-file-list');
      if (list) list.innerHTML = `<span style="font-size:10px;color:var(--blue)">📄 ${file.name}</span>`;

      recalcTotals();

      // Flag missing required fields
      const missing = [];
      ['f-buyer','f-date'].forEach(id => {
        const el = modal.querySelector('#' + id);
        if (el && !el.value) {
          el.style.borderColor = 'var(--red)'; el.style.background = '#fff5f5';
          missing.push(id.replace('f-',''));
          el.addEventListener('input', () => { el.style.borderColor=''; el.style.background=''; }, { once: true });
        }
      });
      // Check first line for qty/gross
      const fl = linesWrap.querySelector(':scope > div');
      if (fl && !fl.querySelector('.cl-gross')?.value) missing.push('gross');
      if (fl && !fl.querySelector('.cl-qty')?.value) missing.push('qty');

      // Save correction for continuous learning — store extraction_id for later
      modal._extractionId = extraction_id;
      modal._extracted = extracted;

      statusEl.textContent = missing.length
        ? '⚠ Extracted — check highlighted fields: ' + missing.join(', ')
        : `✓ Extracted${examples_used ? ' (using '+examples_used+' past examples)' : ''}. Review and save.`;
      statusEl.style.color = missing.length ? 'var(--amber)' : 'var(--green)';

    } catch(e) {
      statusEl.textContent = 'Extraction failed: ' + e.message;
      statusEl.style.color = 'var(--red)';
    } finally {
      btn.disabled = false; btn.textContent = '✨ Extract details';
    }
  });

  // ── Sale type toggle ─────────────────────────────────────────
  let saleType = existing?.sale_type === 'against_contract' ? 'contract' : existing?.sale_type === 'seed_transfer' ? 'seed' : (defaultSaleType || existing?.sale_type || 'contract');
  function setSaleType(t) {
    saleType = t;
    const contractEl = modal.querySelector('#inv-opt-contract');
    const cashEl = modal.querySelector('#inv-opt-cash');
    const seedEl = modal.querySelector('#inv-opt-seed');
    const contractSection = modal.querySelector('#f-contract-section');
    const buyerWrap = modal.querySelector('#f-buyer')?.closest('.form-group');
    // Contract tile
    contractEl.style.border = t==='contract' ? '2px solid var(--blue)' : '1px solid var(--border)';
    contractEl.style.background = t==='contract' ? 'var(--blue-light)' : '';
    contractEl.querySelector('p').style.color = t==='contract' ? 'var(--blue-text)' : 'var(--ink-mid)';
    // Cash tile
    cashEl.style.border = t==='cash' ? '2px solid var(--blue)' : '1px solid var(--border)';
    cashEl.style.background = t==='cash' ? 'var(--blue-light)' : '';
    cashEl.querySelector('p').style.color = t==='cash' ? 'var(--blue-text)' : 'var(--ink-mid)';
    // Seed tile
    seedEl.style.border = t==='seed' ? '2px solid var(--blue)' : '1px solid var(--border)';
    seedEl.style.background = t==='seed' ? 'var(--blue-light)' : '';
    seedEl.querySelector('p').style.color = t==='seed' ? 'var(--blue-text)' : 'var(--ink-mid)';
    // Show/hide contract section (only for contract type)
    contractSection.style.display = t==='contract' ? '' : 'none';
    // Show/hide buyer field (hidden for seed transfers)
    if (buyerWrap) buyerWrap.style.display = t==='seed' ? 'none' : '';
  }
  modal.querySelector('#inv-opt-contract').addEventListener('click', () => setSaleType('contract'));
  modal.querySelector('#inv-opt-cash').addEventListener('click', () => setSaleType('cash'));
  modal.querySelector('#inv-opt-seed').addEventListener('click', () => setSaleType('seed'));
  setSaleType(saleType);

  // ── Contract selector ────────────────────────────────────────
  const contractSearch = modal.querySelector('#f-contract-search');
  const contractHidden = modal.querySelector('#f-contract');
  const contractDropdown = modal.querySelector('#f-contract-dropdown');
  const contractOpts = modal.querySelector('#f-contract-opts');
  const contractSummary = modal.querySelector('#f-contract-summary');

  async function updateContractSummary() {
    const cId = contractHidden?.value;
    if (!cId) { contractSummary.style.display = 'none'; return; }
    const c = _contracts.find(x => x.id === cId);
    if (!c) return;
    contractSummary.style.display = 'grid';
    const qty = parseFloat(c.quantity) || 0;
    const unit = c.unit || '';
    modal.querySelector('#cs-qty').textContent = formatNumber(qty, 0) + ' ' + unit;
    modal.querySelector('#cs-price').textContent = formatCurrency(c.price_per_unit, 2);
    // Load invoiced qty
    try {
      const invs = _invoices.filter(i => i.forward_contract_id === cId && i.id !== existing?.id);
      let invoicedQty = 0;
      invs.forEach(i => {
        if (i.batches) {
          const b = typeof i.batches==='string'?JSON.parse(i.batches):i.batches;
          invoicedQty += b.filter(bt=>(bt.lines||[]).some(l=>l.type==='income'&&l.line_type!=='qa')).reduce((s,bt)=>s+(parseFloat(bt.qty)||0),0);
        } else { invoicedQty += parseFloat(i.total_qty)||0; }
      });
      const remaining = Math.max(0, qty - invoicedQty);
      const avgPaid = invoicedQty > 0 ? invs.reduce((s,i)=>(s+(parseFloat(i.gross_amount)||0)+(parseFloat(i.total_quality_adj)||0)),0)/invoicedQty : 0;
      modal.querySelector('#cs-invoiced').textContent = formatNumber(invoicedQty, 0) + ' ' + unit;
      modal.querySelector('#cs-remaining').textContent = formatNumber(remaining, 0) + ' ' + unit;
      modal.querySelector('#cs-avg').textContent = avgPaid ? formatCurrency(avgPaid, 2) : '—';
    } catch(e) {}
  }

  const renderContractOpts = (filter='') => {
    const currentSeason = getActiveSeason();
    // In prior year mode, show contracts from the previous season
    const [curY] = (currentSeason||'').split('-').map(Number);
    const priorSeason = (priorYearMode && curY) ? `${curY-1}-${String(curY).slice(-2)}` : null;
    const targetSeason = priorYearMode ? priorSeason : currentSeason;
    const lower = filter.toLowerCase();
    const matches = _contracts.filter(c => {
      if (targetSeason && c.crop_year && c.crop_year !== targetSeason) return false;
      return !lower || (c.contract_number||'').toLowerCase().includes(lower) ||
        (c.counterparty||c.buyer||'').toLowerCase().includes(lower) ||
        (c.commodity||'').toLowerCase().includes(lower);
    });
    contractOpts.innerHTML = matches.length
      ? matches.map(c => `<div class="con-opt" data-id="${c.id}" style="padding:10px 14px;cursor:pointer;border-bottom:1px solid var(--border-light);font-size:13px">
          <span style="color:var(--hint);font-size:11px">${c.counterparty||c.buyer||''}</span>
          <strong style="margin-left:4px">${c.contract_number||'—'}</strong> — ${c.commodity||''} — ${formatNumber(c.quantity,0)} ${c.unit||''} @ ${formatCurrency(c.price_per_unit,2)}
          ${priorYearMode ? `<span style="font-size:10px;background:#fef3c7;color:#92400e;border-radius:3px;padding:1px 5px;margin-left:6px">${c.crop_year||''}</span>` : ''}
        </div>`).join('')
      : `<div style="padding:10px 14px;color:var(--hint);font-size:13px">${priorYearMode ? `No contracts found for ${priorSeason||'prior season'}` : 'No contracts found'}</div>`;
    contractOpts.querySelectorAll('.con-opt').forEach(opt => {
      opt.addEventListener('mousedown', e => {
        e.preventDefault();
        const c = _contracts.find(x => x.id === opt.dataset.id);
        contractHidden.value = opt.dataset.id;
        contractSearch.value = (c?.counterparty||c?.buyer||'') + '  |  ' + (c?.contract_number||'') + '  —  ' + (c?.commodity||'') + ' — ' + formatNumber(c?.quantity,0) + ' ' + (c?.unit||'') + ' @ ' + formatCurrency(c?.price_per_unit,2);
        contractDropdown.style.display = 'none';
        // Pre-fill buyer from contract if empty
        const buyerEl = modal.querySelector('#f-buyer');
        if (buyerEl && !buyerEl.value) buyerEl.value = c?.counterparty || c?.buyer || '';
        // Auto-fill commodity on first crop line if not yet set
        if (c?.commodity) {
          const firstLineSel = linesWrap.querySelector('.cl-commodity');
          if (firstLineSel && !firstLineSel.value) {
            const existing_opt = [...firstLineSel.options].find(o => o.value === c.commodity);
            if (existing_opt) { firstLineSel.value = c.commodity; }
            else { firstLineSel.insertAdjacentHTML('beforeend', `<option value="${c.commodity}" selected>${c.commodity}</option>`); }
          }
        }
        updateContractSummary();
        _updateGradeVisibility(c?.commodity);
        // Auto-fill contracted grade from forward contract
        const gradeInput = modal.querySelector('#f-grade');
        if (gradeInput && c?.grade && !gradeInput.value) {
          gradeInput.value = c.grade;
        }
        // Store contract price for per-line adj inference
        modal._contractPricePerUnit = c?.price_per_unit || null;
        // Refresh line items to show/hide grade column
        _refreshLineGradeVisibility(c?.commodity);
      });
    });
  };

  contractSearch.addEventListener('focus', () => { renderContractOpts(contractSearch.value); contractDropdown.style.display=''; });
  contractSearch.addEventListener('input', () => { renderContractOpts(contractSearch.value); contractDropdown.style.display=''; });
  contractSearch.addEventListener('blur', () => setTimeout(() => { contractDropdown.style.display='none'; }, 150));
  if (existing?.forward_contract_id) {
    updateContractSummary();
    // Pre-fill buyer if not already set
    const buyerEl = modal.querySelector('#f-buyer');
    if (buyerEl && !buyerEl.value) {
      const c = _contracts.find(x => x.id === existing.forward_contract_id);
      if (c) buyerEl.value = c.counterparty || c.buyer || '';
    }
  }

  // ── Grade field visibility ──────────────────────────────────
  const GRAIN_COMMODITIES = ['barley','canola','wheat','oats','sorghum','corn','maize','chickpeas','lentils','lupins','faba beans','grain'];
  function _updateGradeVisibility(commodity) {
    const gradeSection = modal.querySelector('#f-grade-section');
    if (!gradeSection) return;
    const isGrain = commodity && GRAIN_COMMODITIES.some(g => commodity.toLowerCase().includes(g));
    gradeSection.style.display = isGrain ? '' : 'none';
  }
  // Check on load for existing invoices
  if (existing?.grade) modal.querySelector('#f-grade-section').style.display = '';
  if (existing?.forward_contract_id) {
    const c = _contracts.find(x => x.id === existing.forward_contract_id);
    if (c) {
      _updateGradeVisibility(c.commodity);
      modal._contractPricePerUnit = c.price_per_unit || null;
    }
  }

  // ── Multi-line crop sale lines ──────────────────────────────
  const linesWrap = modal.querySelector('#f-lines');

  // Build crop/commodity options from the farm's configured commodity list (season-independent)
  // If the existing value isn't in the list (legacy data), add it so it's preserved
  const cropOpts = (selectedCrop = '') => {
    const inList = !selectedCrop || farmCommodities.includes(selectedCrop);
    const extras = inList ? [] : [selectedCrop];
    const all = [...farmCommodities, ...extras];
    const opts = all.map(c => `<option value="${c}"${c===selectedCrop?' selected':''}>${c}</option>`).join('');
    return `<option value="">— select commodity —</option>${opts}`;
  };

  // Build a season list for the season dropdown — still useful for crop_year labelling
  const [curY] = (activeSeason || '').split('-').map(Number);
  const allSeasons = curY ? [0,1,2,3,4,5,6,7].map(n => `${curY-n}-${String(curY-n+1).slice(-2)}`) : (activeSeason ? [activeSeason] : []);

  // Delivered grade options for grain lines
  const GRAIN_GRADES = ['APH1','APW1','APW2','ASW','ASW2','ANW','AH','Feed','SFW1','HPS1','SRS1','AGP1','CanolaSQ','Malt','Malting','Biscuit','Other'];

  // Show/hide delivered grade column on existing line items
  function _refreshLineGradeVisibility(commodity) {
    const isGrain = commodity && GRAIN_COMMODITIES.some(g => commodity.toLowerCase().includes(g));
    linesWrap.querySelectorAll('.cl-delgrade-wrap').forEach(el => {
      el.style.display = isGrain ? '' : 'none';
    });
    _updateReconRow();
  }

  const buildCropLine = (data = {}) => {
    const lineDiv = document.createElement('div');
    lineDiv.style.cssText = 'display:grid;grid-template-columns:95px 1fr 80px 55px 75px 90px 110px 100px 30px;gap:6px;margin-bottom:6px;align-items:center';

    const selectedSeason = data.crop_year || activeSeason;
    const seasonOpts = allSeasons.map(s =>
      `<option value="${s}"${s===selectedSeason?' selected':''}>${s}</option>`
    ).join('');

    // Derive initial price from gross/qty if not stored
    const initPrice = data.gross && data.qty ? Math.round((data.gross / data.qty) * 10000) / 10000 : '';

    // Escape value for html attribute
    const esc = v => (v||'').replace(/"/g,'&quot;');

    // Delivered grade dropdown — hidden for non-grain commodities
    const isCotton = (data.commodity||'').toLowerCase().includes('cotton');
    const gradeOpts = GRAIN_GRADES.map(g => `<option value="${g}"${g===(data.delivered_grade||'')?' selected':''}>${g}</option>`).join('');
    const gradeHidden = isCotton ? 'display:none' : '';

    lineDiv.innerHTML = `
      <select class="form-select cl-season" style="font-size:11px;padding:4px 6px">${seasonOpts}</select>
      <select class="form-select cl-commodity" style="font-size:12px;padding:5px 6px">
        ${cropOpts(data.commodity||'')}
      </select>
      <div class="cl-delgrade-wrap" style="${gradeHidden}">
        <select class="form-select cl-delgrade" style="font-size:11px;padding:4px 6px" title="Delivered grade">
          <option value="">— grade —</option>${gradeOpts}
        </select>
      </div>
      <select class="form-select cl-unit" style="font-size:11px;padding:4px 6px">${['bale','t','kg','head','each'].map(u=>`<option value="${u}"${(data.unit||'bale')===u?' selected':''}>${u}</option>`).join('')}</select>
      <input class="form-input cl-qty" type="number" step="any" min="0" placeholder="0" value="${data.qty||''}" style="font-size:12px;padding:6px 8px">
      <input class="form-input cl-price" type="number" step="0.0001" placeholder="0.0000" value="${initPrice||''}" style="font-size:12px;padding:6px 8px">
      <input class="form-input cl-gross" type="number" step="0.01" placeholder="Line total" value="${data.gross||''}" style="font-size:12px;padding:6px 8px;font-weight:600" title="Type the actual line total — adj is inferred from contract price">
      <div style="position:relative">
        <input class="form-input cl-qa" type="number" step="0.01" placeholder="0.00" value="${data.qa||''}" style="font-size:11px;padding:5px 7px;background:var(--page-bg)" title="Quality adjustment (inferred or manual)">
        <div class="cl-qa-hint" style="font-size:9px;color:var(--hint);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>
      </div>
      <button class="btn btn-ghost cl-remove" type="button" style="padding:4px;font-size:16px;color:var(--hint)">✕</button>
    `;

    lineDiv._incomeFiles = data.income_files || [];

    // Season change — commodity list is farm-wide, no repopulation needed

    // Show/hide grade col when commodity changes
    lineDiv.querySelector('.cl-commodity').addEventListener('change', e => {
      const isCot = e.target.value.toLowerCase().includes('cotton');
      lineDiv.querySelector('.cl-delgrade-wrap').style.display = isCot ? 'none' : '';
      _updateReconRow();
    });

    // Two-way price ↔ gross calculation + grade adj inference
    // Gross typed → recalc price + infer adj from contract price
    // Price typed → recalc gross
    const qtyEl   = lineDiv.querySelector('.cl-qty');
    const priceEl = lineDiv.querySelector('.cl-price');
    const grossEl = lineDiv.querySelector('.cl-gross');
    const qaEl    = lineDiv.querySelector('.cl-qa');
    const qaHint  = lineDiv.querySelector('.cl-qa-hint');

    const inferAdj = () => {
      const qty = parseFloat(qtyEl.value);
      const gross = parseFloat(grossEl.value);
      const contractPrice = modal._contractPricePerUnit;
      if (qty && gross && contractPrice) {
        const contracted = qty * contractPrice;
        const adj = Math.round((gross - contracted) * 100) / 100;
        qaEl.value = adj !== 0 ? adj : '';
        const adjPerT = Math.round((gross / qty - contractPrice) * 10000) / 10000;
        qaHint.textContent = adj !== 0 ? `${adjPerT>0?'+':''}${adjPerT}/u vs contract` : '';
      }
      _updateReconRow();
      recalcTotals();
    };

    const updatePriceFromGross = () => {
      const qty = parseFloat(qtyEl.value);
      const gross = parseFloat(grossEl.value);
      if (qty && gross) priceEl.value = Math.round(gross / qty * 10000) / 10000;
      inferAdj();
    };

    const updateGrossFromPrice = () => {
      const qty = parseFloat(qtyEl.value);
      const price = parseFloat(priceEl.value);
      if (qty && price) { grossEl.value = Math.round(qty * price * 100) / 100; }
      inferAdj();
    };

    const updateBothFromQty = () => {
      const qty = parseFloat(qtyEl.value);
      const price = parseFloat(priceEl.value);
      const gross = parseFloat(grossEl.value);
      if (qty && price) { grossEl.value = Math.round(qty * price * 100) / 100; }
      else if (qty && gross) { priceEl.value = Math.round(gross / qty * 10000) / 10000; }
      inferAdj();
    };

    grossEl.addEventListener('input', updatePriceFromGross);
    priceEl.addEventListener('input', updateGrossFromPrice);
    qtyEl.addEventListener('input', updateBothFromQty);

    qaEl.addEventListener('input', () => { qaHint.textContent = ''; recalcTotals(); _updateReconRow(); });
    lineDiv.querySelector('.cl-remove').addEventListener('click', () => { lineDiv.remove(); recalcTotals(); _updateReconRow(); });
    return lineDiv;
  };

  // ── Totals recalc ────────────────────────────────────────────
  function recalcTotals() {
    let totalGross = 0, totalQa = 0;
    linesWrap.querySelectorAll(':scope > div').forEach(div => {
      totalGross += parseFloat(div.querySelector('.cl-gross')?.value) || 0;
      totalQa    += parseFloat(div.querySelector('.cl-qa')?.value)    || 0;
    });
    const total = totalGross + totalQa;
    const tg = modal.querySelector('#t-gross');
    const tqa = modal.querySelector('#t-qa');
    const tt = modal.querySelector('#t-total');
    if (tg) tg.textContent = totalGross ? formatCurrency(totalGross, 2) : '—';
    if (tqa) tqa.textContent = totalQa ? (totalQa>0?'+':'')+formatCurrency(totalQa,2) : '—';
    if (tt) { tt.textContent = total ? formatCurrency(total, 2) : '—'; tt.style.color = total < 0 ? 'var(--red)' : 'var(--blue)'; }
  }

  // ── Reconciliation row (grain invoices with contract) ─────────
  function _updateReconRow() {
    const reconEl = modal.querySelector('#f-recon');
    if (!reconEl) return;
    const contractPrice = modal._contractPricePerUnit;
    if (!contractPrice) { reconEl.style.display = 'none'; return; }

    let totalQty = 0, totalActual = 0, totalAdj = 0;
    linesWrap.querySelectorAll(':scope > div').forEach(div => {
      const qty   = parseFloat(div.querySelector('.cl-qty')?.value)   || 0;
      const gross = parseFloat(div.querySelector('.cl-gross')?.value) || 0;
      const qa    = parseFloat(div.querySelector('.cl-qa')?.value)    || 0;
      totalQty    += qty;
      totalActual += gross;
      totalAdj    += qa;
    });

    if (!totalQty && !totalActual) { reconEl.style.display = 'none'; return; }

    const contracted = Math.round(totalQty * contractPrice * 100) / 100;
    reconEl.style.display = '';
    const adjColor = totalAdj > 0 ? 'var(--green,#16a34a)' : totalAdj < 0 ? 'var(--red,#dc2626)' : 'inherit';
    modal.querySelector('#recon-contracted').textContent = formatCurrency(contracted, 2);
    modal.querySelector('#recon-contracted-note').textContent = totalQty ? `${formatNumber(totalQty,3)} × ${formatCurrency(contractPrice,4)}/u` : '';
    modal.querySelector('#recon-actual').textContent = formatCurrency(totalActual, 2);
    const adjEl = modal.querySelector('#recon-adj');
    adjEl.textContent = totalAdj ? (totalAdj>0?'+':'')+formatCurrency(totalAdj,2) : formatCurrency(totalActual - contracted, 2);
    adjEl.style.color = adjColor;
  }

  // Render initial lines (or one blank if new invoice)
  const initLines = existingLines.length ? existingLines : [{}];
  initLines.forEach(d => linesWrap.appendChild(buildCropLine(d)));
  modal.querySelector('#f-add-line').addEventListener('click', () => {
    // Default new line's season to active season
    linesWrap.appendChild(buildCropLine({ crop_year: activeSeason }));
    recalcTotals();
    _updateReconRow();
  });
  recalcTotals();
  _updateReconRow();
  // Apply grade col visibility to initial lines
  if (existing?.forward_contract_id) {
    const c = _contracts.find(x => x.id === existing.forward_contract_id);
    if (c) _refreshLineGradeVisibility(c.commodity);
  }


  // ── Save ─────────────────────────────────────────────────────
  modal.querySelector('#f-save').addEventListener('click', async () => {
    const btn = modal.querySelector('#f-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      const session = getSession();

      const buyer = modal.querySelector('#f-buyer')?.value?.trim();
      const date = modal.querySelector('#f-date')?.value;
      const contractId = contractHidden?.value || null;
      const selectedContract = _contracts.find(c => c.id === contractId);
      const notes = modal.querySelector('#f-notes')?.value?.trim() || '';
      const grade = modal.querySelector('#f-grade')?.value?.trim() || '';

      if (!date) throw new Error('Please enter a date');
      if (saleType !== 'seed' && !buyer) throw new Error('Please enter a buyer');

      // Collect lines from the multi-line UI
      const saleLines = [];
      linesWrap.querySelectorAll(':scope > div').forEach(div => {
        const qty   = parseFloat(div.querySelector('.cl-qty')?.value)   || 0;
        const gross = parseFloat(div.querySelector('.cl-gross')?.value) || 0;
        const qa    = parseFloat(div.querySelector('.cl-qa')?.value)    || 0;
        if (!gross && !qty) return; // skip empty lines
        saleLines.push({
          commodity:      div.querySelector('.cl-commodity')?.value?.trim() || selectedContract?.commodity || 'Sale',
          grade:          div.querySelector('.cl-grade')?.value?.trim() || '',
          delivered_grade: div.querySelector('.cl-delgrade')?.value?.trim() || '',
          crop_year:      div.querySelector('.cl-season')?.value || activeSeason,
          unit:         div.querySelector('.cl-unit')?.value?.trim() || 'bale',
          description:  '',
          qty,
          gross,
          qa,
          income_files: div._incomeFiles || [],
        });
      });

      if (!saleLines.length) throw new Error('Please add at least one line item');
      if (saleLines.every(l => !l.gross)) throw new Error('Please enter gross proceeds for at least one line');

      // Derive master unit from first line (used for row-level field and legacy compat)
      const masterUnit = saleLines[0]?.unit || 'bale';

      // Upload RCTI file (shared across all lines — attaches to first batch)
      const uploadFile = async (file, prefix) => {
        const path = `invoices/${farm.id}/${Date.now()}_${prefix}_${file.name.replace(/[^a-zA-Z0-9._-]/g,'_')}`;
        const ct = file.type || (file.name.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
        const res = await fetch(`https://nqvfuqvindsgnogejaei.supabase.co/storage/v1/object/cfm-documents/${path}`, {
          method:'POST', headers:{ 'apikey':window.__CFM_ANON_KEY, 'Authorization':`Bearer ${session?.access_token}`, 'Content-Type':ct, 'x-upsert':'true' }, body:file,
        });
        if (!res.ok) throw new Error(`Upload failed: ${await res.text()}`);
        return { url:`https://nqvfuqvindsgnogejaei.supabase.co/storage/v1/object/public/cfm-documents/${path}`, filename:file.name };
      };

      const fileInput = modal.querySelector('#rcti-pdf-upload');
      const newFile = fileInput?.files?.[0];
      let sharedRctiFiles = [...existingRctiFiles];
      if (newFile) {
        const uploaded = await uploadFile(newFile, 'rcti');
        sharedRctiFiles = [...sharedRctiFiles, uploaded];
      }

      // Build one batch per line item
      const batches = saleLines.map((sl, idx) => {
        const { commodity, crop_year, qty, unit: slUnit, description: slDesc, gross, qa, income_files } = sl;

        const effectiveCropYear = crop_year || selectedContract?.crop_year || activeSeason;
        const effectiveCommodity = commodity;
        const effectiveUnit = slUnit || masterUnit;

        const batchLines = [];
        if (gross) batchLines.push({
          type: 'income', line_type: 'sale',
          description: effectiveCommodity,
          amount: gross,
          eff_per_unit: qty ? Math.round(gross/qty*10000)/10000 : null,
        });
        if (qa) batchLines.push({
          type: 'income', line_type: 'qa',
          description: 'Quality adjustment',
          amount: qa,
          eff_per_unit: qty ? Math.round(qa/qty*10000)/10000 : null,
        });

        // RCTI files: attach shared file to first line; per-line files always included
        const batchFiles = [...(idx === 0 ? sharedRctiFiles : []), ...income_files];

        return {
          qty,
          unit: effectiveUnit,
          crop_year: effectiveCropYear,
          grade: sl.grade || '',
          delivered_grade: sl.delivered_grade || '',
          description: slDesc || '',
          income_files: batchFiles,
          lines: batchLines,
          ...(priorYearMode ? { prior_year_income: true } : {}),
        };
      });

      // Aggregate totals across all batches
      // total_qty: only sum lines sharing the same unit as masterUnit — never add bales + tonnes
      const totalQty   = saleLines.filter(l => (l.unit||'bale') === masterUnit).reduce((s, l) => s + l.qty, 0);
      const totalGross = saleLines.reduce((s, l) => s + l.gross, 0);
      const totalQA    = saleLines.reduce((s, l) => s + l.qa, 0);

      // Primary season taken from first line
      const primarySeason = saleLines[0]?.crop_year || selectedContract?.crop_year || activeSeason;

      // Legacy line_items for compatibility (one entry per sale line)
      const legacyLineItems = saleLines.flatMap(sl => {
        const effectiveCropYear = sl.crop_year || activeSeason;
        const effectiveCommodity = sl.commodity;
        const effectiveUnit = sl.unit || masterUnit;
        const items = [];
        if (sl.gross) items.push({ type:'income', line_type:'sale', commodity: effectiveCommodity, description: sl.description||'', docket:'', qty: sl.qty, unit: effectiveUnit, season: effectiveCropYear, total:sl.gross, price: sl.qty ? sl.gross/sl.qty : 0 });
        if (sl.qa)    items.push({ type:'income', line_type:'qa',   commodity: effectiveCommodity, description: sl.description||'', docket:'', qty: sl.qty, unit: effectiveUnit, season: effectiveCropYear, total:sl.qa,    price: sl.qty ? sl.qa/sl.qty : 0 });
        return items;
      });

      const row = {
        farm_id: farm.id,
        buyer: saleType === 'seed' ? (buyer || 'Seed Transfer') : buyer,
        invoice_date: date,
        forward_contract_id: contractId,
        sale_type: saleType === 'seed' ? 'seed_transfer' : (contractId ? 'against_contract' : 'cash'),
        gst_type: 'ex',
        master_unit: masterUnit,
        season: primarySeason,
        batches,
        total_qty: totalQty,
        gross_amount: totalGross,
        total_quality_adj: totalQA,
        notes,
        rcti_files: sharedRctiFiles,
        rcti_url: sharedRctiFiles[0]?.url || null,
        rcti_filename: sharedRctiFiles[0]?.filename || null,
        gin_files: [], gin_url: null, gin_filename: null, other_files: [],
        status: existing?.xero_invoice_number ? 'complete' : (existing?.status || 'pending'),
        line_items: legacyLineItems,
      };

      if (existing?.xero_invoice_number) { row.xero_invoice_number = existing.xero_invoice_number; row.xero_invoice_id = existing.xero_invoice_id; row.xero_invoice_url = existing.xero_invoice_url; }

      // Save extraction correction with actual user-entered values (uses first line for AI learning)
      if (modal._extractionId && saleLines.length) {
        const firstLine = saleLines[0];
        const corrected = Object.assign({}, modal._extracted || {}, {
          buyer_name: buyer,
          gin_name: buyer,
          invoice_date: date,
          bale_count: firstLine.qty,
          gross_proceeds: firstLine.gross,
          quality_adj: firstLine.qa || 0,
          quality_premiums_discounts: firstLine.qa ? [{ description: 'Quality adjustment', total_amount: firstLine.qa }] : [],
          net_payment: firstLine.gross + (firstLine.qa || 0),
        });
        apiFetch('/api/extract-rcti', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ farm_id: farm.id, save_example: true, extraction_id: modal._extractionId, correction: corrected })
        })
        .then(r => r.json())
        .then(r => console.log('[RCTI] Correction saved:', r))
        .catch(e => console.error('[RCTI] Correction save failed:', e));
      }

      if (existing?.id) {
        await dbUpdate('invoices', existing.id, row);
        toast('Invoice updated', 'success');
      } else {
        await dbInsert('invoices', row);
        toast('Invoice saved', 'success');
      }
      close();
      await _loadData();
      _renderTable(null);
    } catch(err) {
      const msg = err.message || 'Save failed';
      toast(msg, 'error');
      console.error('Save error:', err);
      btn.disabled = false; btn.textContent = '✓ Save invoice';
      return;
    }
    btn.disabled = false; btn.textContent = '✓ Save invoice';
  });
}

// ── Livestock sale form ────────────────────────────────────────
export async function openLivestockForm(container, existing = null) {
  const farm = getActiveFarm();
  const isEdit = !!existing;

  // Load livestock mobs for mob picker
  let stockItems = [];
  try {
    stockItems = await dbSelect('stock_items',
      `farm_id=eq.${farm.id}&category=eq.livestock&active=eq.true&order=subgroup,name`
    );
  } catch(e) { console.warn('Could not load stock items:', e); }

  const CATTLE_CATS = ['Steer','Heifer','Bull','Cow','PTIC Cow','Cull Cow','Weaner Steer','Weaner Heifer'];
  const SHEEP_CATS  = ['Wether','Ram','Ewe','Ewe Lamb','Wether Lamb','X-bred Lamb','PTIC Ewe','Cull Ewe'];
  const ALL_CATS    = [...CATTLE_CATS, ...SHEEP_CATS];

  const existingLines = existing?.livestock_lines || [{}];

  // Livestock commodity (Cattle, Sheep…) — the management report and monthly report
  // find livestock sales by this, so it must be a real commodity name, not free text.
  try { await loadCommodities(farm.id); } catch {}
  const lsCommodities = getCommodities().filter(c => c.is_livestock && !/indicator/i.test(c.name)).map(c => c.name);
  if (!lsCommodities.length) lsCommodities.push('Cattle');
  const savedComm = existing?.livestock_lines?.[0]?.commodity
    || (() => { try { const b = typeof existing?.batches === 'string' ? JSON.parse(existing.batches) : existing?.batches; return b?.[0]?.lines?.[0]?.description; } catch { return null; } })();
  const lsCommDefault = lsCommodities.find(n => n.toLowerCase() === String(savedComm || '').toLowerCase())
    || lsCommodities.find(n => /cattle/i.test(n)) || lsCommodities[0];

  const formEl = document.createElement('div');
  formEl.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:500;overflow-y:auto;padding:20px';

  const modal = document.createElement('div');
  modal.style.cssText = 'background:var(--white);border-radius:var(--radius-xl);max-width:820px;margin:0 auto;display:flex;flex-direction:column;overflow:hidden';

  modal.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 20px;border-bottom:1px solid var(--border-light);background:#fafbfc">
      <h2 style="font-size:var(--text-md);font-weight:600">${isEdit ? 'Edit livestock sale' : 'New livestock sale'}</h2>
      <button id="ls-close" style="background:none;border:none;font-size:18px;cursor:pointer;color:var(--hint);padding:2px 6px;border-radius:4px">✕</button>
    </div>
    <div style="padding:20px;overflow-y:auto;flex:1">

      <!-- Statement upload -->
      <div style="border:2px dashed var(--border);border-radius:var(--radius-md);padding:16px;margin-bottom:20px;background:var(--page-bg)">
        <div style="font-size:13px;font-weight:600;margin-bottom:4px">📄 Sale statement</div>
        <div style="font-size:11px;color:var(--hint);margin-bottom:12px">Upload the sale yard statement or remittance and AI will extract the details.</div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <input type="file" id="ls-pdf-upload" accept=".pdf,image/*" style="font-size:12px;flex:1;min-width:180px">
          <button class="btn btn-secondary btn-sm" id="btn-extract-ls" type="button">✨ Extract details</button>
        </div>
        <div id="ls-extract-status" style="min-height:16px;margin-top:8px;font-size:11px"></div>
      </div>

      <!-- Header fields -->
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:12px">
        <div>
          <label class="form-label">Agent / Buyer <span style="color:var(--red)">*</span></label>
          <input class="form-input" id="ls-agent" type="text" value="${existing?.agent_name||''}" placeholder="e.g. Elders, Thomas Foods">
        </div>
        <div>
          <label class="form-label">Invoice date <span style="color:var(--red)">*</span></label>
          <input class="form-input" id="ls-date" type="date" value="${existing?.invoice_date||new Date().toISOString().slice(0,10)}"
            oninput="const lf=document.getElementById('ls-left-farm');if(lf&&!lf._manuallyEdited)lf.value=this.value">
        </div>
        <div>
          <label class="form-label">Left farm</label>
          <input class="form-input" id="ls-left-farm" type="date" value="${existing?.left_farm_date||existing?.invoice_date||new Date().toISOString().slice(0,10)}"
            oninput="this._manuallyEdited=true">
          <div style="font-size:10px;color:var(--hint);margin-top:2px">Change if animals left in a different month to invoice</div>
        </div>
        <div>
          <label class="form-label">Sale yard / location</label>
          <input class="form-input" id="ls-location" type="text" value="${existing?.sale_location||''}" placeholder="e.g. Dubbo, Wagga">
        </div>
        <div>
          <label class="form-label">Commodity <span style="color:var(--red)">*</span></label>
          <select class="form-select" id="ls-commodity">${lsCommodities.map(n => `<option value="${n}"${n === lsCommDefault ? ' selected' : ''}>${n}</option>`).join('')}</select>
          <div style="font-size:10px;color:var(--hint);margin-top:2px">Links the sale to this commodity in the management report</div>
        </div>
      </div>

      <!-- Livestock lines -->
      <div style="margin-bottom:12px">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
          <label class="form-label" style="margin:0">Livestock sold</label>
          <button class="btn btn-ghost btn-sm" id="ls-add-line">+ Add line</button>
        </div>

        <!-- Line headers -->
        <div style="display:grid;grid-template-columns:1fr 55px 75px 55px 90px 90px 30px;gap:6px;padding:4px 6px;background:var(--page-bg);border-radius:var(--radius-sm);margin-bottom:4px">
          ${[
            {label:'Description',w:'1fr'},
            {label:'Head',w:'55px'},
            {label:'Avg kg',w:'75px'},
            {label:'No wt?',w:'55px'},
            {label:'Price basis / Price',w:'90px'},
            {label:'Gross',w:'90px'},
            {label:'',w:'30px'},
          ].map(h => `<div style="font-size:9px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.07em">${h.label}</div>`).join('')}
        </div>

        <div id="ls-lines"></div>
      </div>

      <!-- Totals -->
      <div style="background:var(--page-bg);border-radius:var(--radius-md);padding:12px 16px;margin-bottom:16px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px">
        <div>
          <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Total head</div>
          <div id="ls-t-head" style="font-size:18px;font-weight:600;color:var(--ink)">—</div>
        </div>
        <div>
          <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Avg $/head</div>
          <div id="ls-t-avg" style="font-size:18px;font-weight:600;color:var(--ink)">—</div>
        </div>
        <div style="border-left:2px solid var(--border);padding-left:12px">
          <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Total gross</div>
          <div id="ls-t-gross" style="font-size:20px;font-weight:700;color:var(--blue)">—</div>
        </div>
      </div>

      <!-- Notes -->
      <div style="margin-bottom:16px">
        <label class="form-label">Notes</label>
        <textarea class="form-input" id="ls-notes" rows="2" placeholder="Optional notes">${existing?.notes||''}</textarea>
      </div>

      <!-- Actions -->
      <div style="display:flex;justify-content:flex-end;gap:10px;padding-top:8px;border-top:1px solid var(--border-light)">
        <button class="btn btn-ghost" id="ls-cancel">Cancel</button>
        <button class="btn btn-primary" id="ls-save">✓ Save sale</button>
      </div>
    </div>
  `;

  formEl.appendChild(modal);
  document.body.appendChild(formEl);

  const close = () => formEl.remove();
  modal.querySelector('#ls-close').addEventListener('click', close);
  modal.querySelector('#ls-cancel').addEventListener('click', close);
  formEl.addEventListener('click', e => { if (e.target === formEl) close(); });

  const saleSubtype = 'livestock';

  // ── Livestock lines ─────────────────────────────────────────
  const linesWrap = modal.querySelector('#ls-lines');
  let lineData = existingLines.length ? existingLines : [{}];

  const buildLine = (data = {}) => {
    const div = document.createElement('div');
    div.style.cssText = 'display:grid;grid-template-columns:1fr 55px 75px 55px 90px 90px 30px;gap:6px;margin-bottom:6px;align-items:center';
    div.innerHTML = `
      <input class="form-input ls-desc" type="text" placeholder="e.g. 18mo, PTIC" value="${data.description||''}" style="font-size:12px;padding:6px 8px">
      <input class="form-input ls-head" type="number" min="1" placeholder="0" value="${data.head||''}" style="font-size:12px;padding:6px 8px">
      <input class="form-input ls-weight" type="number" step="0.1" placeholder="kg" value="${data.avg_weight_kg&&!data.no_weight?data.avg_weight_kg:''}" style="font-size:12px;padding:6px 8px" ${data.no_weight?'disabled style="opacity:.3;pointer-events:none"':''}>
      <div style="display:flex;align-items:center;gap:4px;justify-content:center">
        <input type="checkbox" class="ls-nowt" ${data.no_weight?'checked':''} id="nowt-${Math.random().toString(36).slice(2)}" title="No weight provided — manager estimates at allocation">
        <label style="font-size:9px;color:var(--hint);cursor:pointer">No wt</label>
      </div>
      <div style="position:relative">
        <select class="form-select ls-price-basis" style="font-size:11px;padding:3px 4px;margin-bottom:3px;width:100%">
          <option value="per_kg"${data.price_basis==='per_kg'||!data.price_basis?' selected':''}>$/kg</option>
          <option value="per_head"${data.price_basis==='per_head'?' selected':''}>$/hd</option>
        </select>
        <input class="form-input ls-price" type="number" step="0.001" placeholder="0.00" value="${data.price||''}" style="font-size:12px;padding:4px 8px">
      </div>
      <input class="form-input ls-gross" type="number" step="0.01" placeholder="0.00" value="${data.gross||''}" style="font-size:12px;padding:6px 8px;font-weight:600">
      <button class="btn btn-ghost ls-remove" style="padding:4px;font-size:16px;color:var(--hint)">✕</button>
    `;
    // Recalc on any field change

    // Whichever of price / gross the user typed last drives the other.
    // A gross typed from the document stays authoritative; a gross we worked
    // out from the price follows the price.
    let grossAuto = false;
    const recalcLine = (changedField) => {
      const headEl   = div.querySelector('.ls-head');
      const weightEl = div.querySelector('.ls-weight');
      const priceEl  = div.querySelector('.ls-price');
      const grossEl  = div.querySelector('.ls-gross');
      const basis    = div.querySelector('.ls-price-basis').value;
      const head     = parseFloat(headEl.value)   || 0;
      const weight   = parseFloat(weightEl.value) || 0;
      const gross    = parseFloat(grossEl.value)  || 0;
      const price    = parseFloat(priceEl.value)  || 0;

      const priceFromGross = () => {
        if (!gross || !head) return;
        if (basis === 'per_kg' && weight) priceEl.value = (gross / (head * weight)).toFixed(4);
        else if (basis === 'per_head')    priceEl.value = (gross / head).toFixed(2);
      };
      const grossFromPrice = () => {
        let calc = 0;
        if (basis === 'per_kg' && head && weight && price) calc = head * weight * price;
        else if (basis === 'per_head' && head && price)    calc = head * price;
        if (calc) { grossEl.value = calc.toFixed(2); grossAuto = true; }
        else if (grossAuto) { grossEl.value = ''; }
      };

      if (changedField === 'gross') {
        grossAuto = false;
        priceFromGross();
      } else if (changedField === 'price') {
        grossFromPrice();
      } else if (gross && !grossAuto) {
        priceFromGross();
      } else {
        grossFromPrice();
      }
      recalcTotals();
    };

    ['ls-head','ls-weight','ls-price'].forEach(cls =>
      div.querySelector('.' + cls).addEventListener('input', () => recalcLine(cls.replace('ls-',''))));
    div.querySelector('.ls-gross').addEventListener('input', () => recalcLine('gross'));
    div.querySelector('.ls-price-basis').addEventListener('change', () => recalcLine('basis'));
    div.querySelector('.ls-nowt')?.addEventListener('change', function() {
      const weightEl = div.querySelector('.ls-weight');
      if (this.checked) {
        weightEl.value = '';
        weightEl.disabled = true;
        weightEl.style.opacity = '.3';
      } else {
        weightEl.disabled = false;
        weightEl.style.opacity = '1';
      }
      recalcLine('head');
    });
    div.querySelector('.ls-remove').addEventListener('click', () => { div.remove(); recalcTotals(); });
    recalcLine();
    return div;
  };

  const recalcTotals = () => {
    let totalHead = 0, totalGross = 0;
    linesWrap.querySelectorAll(':scope > div').forEach(div => {
      totalHead += parseInt(div.querySelector('.ls-head')?.value) || 0;
      totalGross += parseFloat(div.querySelector('.ls-gross')?.value) || 0;
    });
    const avgPerHead = totalHead ? totalGross / totalHead : null;
    modal.querySelector('#ls-t-head').textContent = totalHead || '—';
    modal.querySelector('#ls-t-avg').textContent = avgPerHead ? formatCurrency(avgPerHead, 0) : '—';
    modal.querySelector('#ls-t-gross').textContent = totalGross ? formatCurrency(totalGross, 2) : '—';
  };

  // Render initial lines
  lineData.forEach(d => linesWrap.appendChild(buildLine(d)));
  modal.querySelector('#ls-add-line').addEventListener('click', () => {
    linesWrap.appendChild(buildLine());
  });


  // ── AI extraction ────────────────────────────────────────────
  modal.querySelector('#btn-extract-ls').addEventListener('click', async () => {
    const file = modal.querySelector('#ls-pdf-upload')?.files?.[0];
    const statusEl = modal.querySelector('#ls-extract-status');
    if (!file) { statusEl.textContent = 'Please select a file first.'; statusEl.style.color = 'var(--red)'; return; }
    const btn = modal.querySelector('#btn-extract-ls');
    btn.disabled = true; btn.textContent = 'Extracting…';
    statusEl.textContent = 'Reading document…'; statusEl.style.color = 'var(--hint)';
    try {
      const data = await _callExtractLivestockAPI(file, farm);
      const ext = data.extracted;
      if (!ext) throw new Error('No data returned');
      modal._lsExtractionId = data.extraction_id;
      modal._extracted = ext;

      // Populate header fields
      const set = (id, val) => { const el = modal.querySelector('#' + id); if (el && val) { el.value = val; el.style.borderColor = ''; } };
      set('ls-agent', ext.agent_name);
      set('ls-date', ext.sale_date);
      set('ls-location', ext.sale_location);
      set('ls-vendor', ext.vendor_number);
      if (ext.commission_amount) set('ls-commission', ext.commission_amount);

      // Populate lines
      if (ext.lots && ext.lots.length) {
        linesWrap.innerHTML = '';
        ext.lots.forEach(lot => {
          linesWrap.appendChild(buildLine({
            category: lot.category || '',
            description: lot.description || '',
            head: lot.head,
            avg_weight_kg: lot.avg_weight_kg,
            weight_estimated: lot.weight_estimated,
            price: lot.price,
            price_basis: lot.price_basis || 'per_kg',
            gross: lot.gross,
          }));
        });
      }
      recalcTotals();

      // Flag missing required fields
      const missing = [];
      ['ls-agent','ls-date'].forEach(id => {
        const el = modal.querySelector('#' + id);
        if (el && !el.value) { el.style.borderColor = 'var(--red)'; missing.push(id.replace('ls-','')); }
      });
      statusEl.textContent = missing.length
        ? '⚠ Check highlighted fields: ' + missing.join(', ')
        : `✓ Extracted${data.examples_used ? ' (using '+data.examples_used+' past examples)' : ''}. Review and save.`;
      statusEl.style.color = missing.length ? 'var(--amber)' : 'var(--green)';
    } catch(e) {
      statusEl.textContent = 'Extraction failed: ' + e.message;
      statusEl.style.color = 'var(--red)';
    } finally {
      btn.disabled = false; btn.textContent = '✨ Extract details';
    }
  });

  // ── Save ─────────────────────────────────────────────────────
  modal.querySelector('#ls-save').addEventListener('click', async () => {
    const btn = modal.querySelector('#ls-save');
    btn.disabled = true; btn.textContent = 'Saving…';
    try {
      const session = getSession();
      const agent = modal.querySelector('#ls-agent')?.value?.trim();
      const date = modal.querySelector('#ls-date')?.value;
      const leftFarmDate = modal.querySelector('#ls-left-farm')?.value || date;
      const location = modal.querySelector('#ls-location')?.value?.trim() || null;
      const vendor = modal.querySelector('#ls-vendor')?.value?.trim() || null;
      const commission = 0;
      const notes = modal.querySelector('#ls-notes')?.value?.trim() || '';

      if (!date) throw new Error('Please enter a date');
      if (!agent) throw new Error('Please enter an agent or buyer');

      // Collect lines
      const lines = [];
      let totalHead = 0, totalGross = 0;
      linesWrap.querySelectorAll(':scope > div').forEach(div => {
        const head = parseInt(div.querySelector('.ls-head')?.value) || 0;
        const gross = parseFloat(div.querySelector('.ls-gross')?.value) || 0;
        if (!head) return;
        const line = {
          description: div.querySelector('.ls-desc')?.value?.trim(),
          head,
          no_weight: div.querySelector('.ls-nowt')?.checked || false,
          avg_weight_kg: div.querySelector('.ls-nowt')?.checked ? null : (parseFloat(div.querySelector('.ls-weight')?.value) || null),
          weight_estimated: false,
          price_basis: div.querySelector('.ls-price-basis')?.value,
          price: parseFloat(div.querySelector('.ls-price')?.value) || null,
          gross,
        };
        lines.push(line);
        totalHead += head;
        totalGross += gross;
      });

      if (!lines.length) throw new Error('Please add at least one line');
      const lsCommodity = modal.querySelector('#ls-commodity')?.value || lsCommDefault;
      lines.forEach(l => { l.commodity = lsCommodity; });

      const net = totalGross;
      const notesWithVendor = [notes, vendor ? 'Vendor: ' + vendor : ''].filter(Boolean).join('\n');

      // Upload file if selected
      let statementFiles = existing?.rcti_files || [];
      const fileInput = modal.querySelector('#ls-pdf-upload');
      const newFile = fileInput?.files?.[0];
      if (newFile) {
        const path = `invoices/${farm.id}/${Date.now()}_ls_${newFile.name.replace(/[^a-zA-Z0-9._-]/g,'_')}`;
        const ct = newFile.type || 'application/pdf';
        const res = await fetch(`https://nqvfuqvindsgnogejaei.supabase.co/storage/v1/object/cfm-documents/${path}`, {
          method:'POST', headers:{'apikey':window.__CFM_ANON_KEY,'Authorization':`Bearer ${session?.access_token}`,'Content-Type':ct,'x-upsert':'true'}, body:newFile,
        });
        if (res.ok) statementFiles = [...statementFiles, { url:`https://nqvfuqvindsgnogejaei.supabase.co/storage/v1/object/public/cfm-documents/${path}`, filename:newFile.name }];
      }

      // Save correction — merge form values with original extraction to preserve category for AI learning
      if (modal._lsExtractionId && modal._extracted) {
        const correctedLots = lines.map((line, i) => {
          const origLot = modal._extracted?.lots?.[i] || {};
          return {
            category: origLot.category || '',    // preserve from extraction — mob picker handles this in stocktake
            description: line.description || '',
            head: line.head,
            avg_weight_kg: line.avg_weight_kg,
            weight_estimated: line.weight_estimated,
            price_basis: line.price_basis,
            price: line.price,
            gross: line.gross,
          };
        });
        apiFetch('/api/extract-livestock', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body: JSON.stringify({ farm_id: farm.id, save_example: true, extraction_id: modal._lsExtractionId,
            correction: { agent_name: agent, sale_date: date, sale_location: location, lots: correctedLots }
          })
        }).catch(()=>{});
      }

      const row = {
        farm_id: farm.id,
        buyer: agent,
        invoice_date: date,
        left_farm_date: leftFarmDate !== date ? leftFarmDate : null,
        sale_type: 'cash',
        sale_subtype: saleSubtype,
        agent_name: agent,
        sale_location: location,
        commission_amount: commission,
        livestock_lines: lines,
        total_qty: totalHead,
        master_unit: 'head',
        gross_amount: totalGross,
        total_quality_adj: -commission,
        notes: notesWithVendor,
        season: getActiveSeason() || '',
        rcti_files: statementFiles,
        batches: [{
          qty: totalHead,
          unit: 'head',
          crop_year: getActiveSeason() || '',
          // description = commodity (what reports match on); detail = what was typed for the line
          lines: lines.map(l => ({ type:'income', line_type:'sale', description: lsCommodity, detail: [l.category, l.description].filter(Boolean).join(' '), amount: l.gross, eff_per_unit: l.head ? l.gross/l.head : null })),
          income_files: statementFiles,
        }],
        status: existing?.status || 'pending',
      };

      let savedInvoiceId;
      if (existing?.id) {
        await dbUpdate('invoices', existing.id, row);
        savedInvoiceId = existing.id;
        toast('Sale updated', 'success');
      } else {
        const saved = await dbInsert('invoices', row);
        savedInvoiceId = saved?.[0]?.id || saved?.id;
        toast('Sale saved', 'success');
      }

      // Lines are saved on the invoice — allocation to mobs happens in Stocktake
      // No stock_movements posted here; manager allocates in the livestock screen

      close();
      await _loadData();
      _renderTable(container);
    } catch(err) {
      toast(err.message || 'Save failed', 'error');
    }
    btn.disabled = false; btn.textContent = '✓ Save sale';
  });
}

// ── Livestock extraction API call ────────────────────────────
async function _callExtractLivestockAPI(file, farm) {
  if (file.size > 4 * 1024 * 1024) throw new Error(`File too large (${(file.size/1024/1024).toFixed(1)}MB). Please use a file under 4MB.`);

  let pdf_text = null;
  try {
    if (file.type === 'application/pdf' || file.name.endsWith('.pdf')) {
      if (!window.pdfjsLib) {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
          s.onload = resolve; s.onerror = reject;
          document.head.appendChild(s);
        });
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      }
      const arrayBuffer = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      const pages = [];
      for (let i = 1; i <= Math.min(pdf.numPages, 10); i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        pages.push(content.items.map(item => item.str).join(' '));
      }
      pdf_text = pages.join('\n\n');
    }
  } catch(e) { pdf_text = null; }

  const body = { farm_id: farm.id, document_type: 'livestock_sale' };
  if (pdf_text && pdf_text.trim().length > 50) {
    body.pdf_text = pdf_text;
  } else {
    body.pdf_base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  const res = await apiFetch('/api/extract-livestock', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    const text = await res.text();
    throw new Error(`Server error (${res.status}) — ${text.slice(0,80)}`);
  }
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error || 'Extraction failed');
  return json;
}
// ── CSV Export ────────────────────────────────────────────────
function _exportCSV(container) {
  const rows = _filtered().sort((a,b) => {
    if (a.status === 'pending' && b.status !== 'pending') return -1;
    if (a.status !== 'pending' && b.status === 'pending') return 1;
    return 0;
  });
  if (!rows.length) { toast('No invoices to export', 'info'); return; }

  const esc = v => {
    if (v == null || v === '') return '';
    const s = String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const headers = [
    'Date', 'Invoice #', 'Sale Type', 'Buyer',
    'Commodity', 'Contract #', 'Season', 'Qty', 'Unit',
    'Gross ($)', 'Quality Adj ($)', 'Total Income ($)',
    'Xero Ref', 'Status',
  ];

  // Expand each invoice into one row per line item so commodity qtys are separate
  const csvRows = rows.flatMap(inv => {
    const contract = _contracts.find(c => c.id === inv.forward_contract_id);
    const saleType = inv.sale_type === 'against_contract' ? 'Contract' : inv.sale_type === 'seed_transfer' ? 'Seed Transfer' : 'Cash';
    const gross = parseFloat(inv.gross_amount) || 0;
    const qa = parseFloat(inv.total_quality_adj) || 0;
    const totalIncome = gross + qa;

    // Get income line items from batches
    let lineItems = [];
    if (inv.batches && inv.batches.length) {
      const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
      lineItems = b.filter(x => (x.lines||[]).some(l => l.type==='income'));
    }

    if (lineItems.length > 1) {
      // Multi-commodity: one CSV row per line item; financials only on first row
      return lineItems.map((item, idx) => [
        esc(inv.invoice_date),
        esc(inv.invoice_number),
        esc(saleType),
        esc(inv.buyer),
        esc(item.description || item.commodity || ''),
        esc(contract?.contract_number || ''),
        esc(item.crop_year || inv.season),
        esc(parseFloat(item.qty) || ''),
        esc(item.unit || inv.master_unit || ''),
        esc(idx === 0 ? (gross || '') : ''),
        esc(idx === 0 ? (qa || '') : ''),
        esc(idx === 0 ? (totalIncome || '') : ''),
        esc(idx === 0 ? inv.xero_invoice_number : ''),
        esc(idx === 0 ? inv.status : ''),
      ].join(','));
    }

    // Single commodity invoice
    const lines = inv.line_items || [];
    const commodity = contract?.commodity ||
      [...new Set(lines.map(l => l.commodity).filter(Boolean))].join('; ') ||
      (() => {
        if (!lineItems.length) return null;
        const descs = [...new Set(lineItems.map(x => x.description).filter(Boolean))];
        return descs.join('; ');
      })() || inv.commodity_type || '';

    const qty = lineItems.length
      ? parseFloat(lineItems[0]?.qty) || inv.total_qty || ''
      : inv.total_qty || '';
    const unit = lineItems[0]?.unit || inv.master_unit || '';

    return [[
      esc(inv.invoice_date),
      esc(inv.invoice_number),
      esc(saleType),
      esc(inv.buyer),
      esc(commodity),
      esc(contract?.contract_number || ''),
      esc(inv.season),
      esc(qty),
      esc(unit),
      esc(gross || ''),
      esc(qa || ''),
      esc(totalIncome || ''),
      esc(inv.xero_invoice_number),
      esc(inv.status),
    ].join(',')];
  });

  const csv = [headers.map(esc).join(','), ...csvRows].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const farm = getActiveFarm();
  const date = new Date().toISOString().slice(0, 10);
  a.download = `invoices_${farm?.id || 'export'}_${date}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast(`Exported ${rows.length} invoice${rows.length !== 1 ? 's' : ''} (${csvRows.length} rows)`, 'success');
}
