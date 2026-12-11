// modules/outputs/contracts.js
// Forward Contracts — list, add, edit, delete, PDF AI extraction

import { dbSelect, dbInsert, dbUpdate, dbDelete, subscribeTable, uploadFile, apiFetch } from '../../js/supabase-client.js?v=1794969436166';
import { getActiveFarm, getSession, canWrite, getActiveSeason, getSeasons } from '../../js/app-state.js?v=1794969436166';
import { toast, openModal, formatCurrency, formatNumber, formatDate, qs, setContent, currentSeason } from '../../js/ui.js?v=1794969436166';
import { loadCommodities, getCommodities, getCropTypes, commodityOptions, isLivestock, commoditySelectHTML, initCommoditySelect } from '../../js/commodities.js?v=1794969436166';

let _contracts = [];
let _invoices = [];
let _unsub = null;
let _container = null;

// ── Entry point ───────────────────────────────────────────────
export async function mountContracts(container) {
  const pillStyle = 'font-size:11px;padding:4px 10px;border-radius:4px;border:1px solid var(--border);cursor:pointer;width:100%;text-align:left';
  container.innerHTML = `
    <div class="page-header">
      <div>
        <h1>Forward Contracts</h1>
        <p class="page-subtitle">Sales contracts by crop year and commodity</p>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn btn-secondary" id="btn-export-contracts">↓ Export CSV</button>
        ${canWrite() ? '<button class="btn btn-primary" id="btn-new-contract">＋ New contract</button>' : ''}
      </div>
    </div>

    <div style="display:flex;gap:12px;align-items:flex-start">

      <!-- Left filter panel -->
      <div id="con-side-panel" style="width:260px;flex-shrink:0;border:1px solid var(--border);border-radius:8px;background:var(--surface);padding:10px;display:flex;flex-direction:column;gap:10px;align-self:flex-start">

        <!-- Search -->
        <div style="position:relative">
          <input type="text" id="con-search" class="form-input" placeholder="Search…" autocomplete="off" style="width:100%;font-size:12px;padding:5px 8px">
          <div id="con-search-dropdown" style="display:none;position:absolute;top:100%;left:0;right:0;z-index:200;background:white;border:1px solid var(--border);border-radius:var(--radius-md);margin-top:2px;max-height:200px;overflow-y:auto;box-shadow:var(--shadow-md)">
            <div id="con-search-opts"></div>
          </div>
        </div>

        <!-- Commodity filter -->
        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Commodity</div>
          <div id="con-commodity-pills" style="display:flex;flex-direction:column;gap:3px"></div>
        </div>

        <!-- Status filter -->
        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Status</div>
          <div style="display:flex;flex-direction:column;gap:3px">
            <button class="con-status-pill con-slicer-btn active" data-val="" style="${pillStyle};background:var(--blue);color:white;border-color:var(--blue);font-weight:500">All</button>
            <button class="con-status-pill con-slicer-btn" data-val="not_started" style="${pillStyle};background:white;color:var(--ink-mid)">Not started</button>
            <button class="con-status-pill con-slicer-btn" data-val="filling" style="${pillStyle};background:white;color:var(--ink-mid)">Filling</button>
            <button class="con-status-pill con-slicer-btn" data-val="complete" style="${pillStyle};background:white;color:var(--ink-mid)">Complete</button>
          </div>
        </div>

        <!-- Delivery month filter -->
        <div>
          <div style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:5px">Delivery month</div>
          <div id="con-month-pills" style="display:flex;flex-direction:column;gap:3px"></div>
        </div>

        <!-- Footer -->
        <div style="border-top:1px solid var(--border);padding-top:7px;display:flex;justify-content:space-between;align-items:center">
          <span id="con-count" style="font-size:11px;color:var(--hint)"></span>
          <button id="con-clear-filters" class="btn btn-ghost btn-sm" style="display:none;font-size:11px;padding:2px 7px">✕ Clear</button>
        </div>
      </div>

      <!-- Right content -->
      <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:12px">
        <div class="card" id="con-summary-strip" style="overflow:hidden;padding:0"></div>
        <div class="card">
          <div id="con-table-wrap">
            <div class="empty-state"><div class="empty-icon">📋</div><p>Loading contracts…</p></div>
          </div>
        </div>
      </div>
    </div>
  `;

  _container = container;
  await loadCommodities();
  await _loadData();
  _renderSummaryStrip(container);
  _renderTable();
  _bindFilters(container);
  _subscribeRealtime();

  if (canWrite()) {
    qs('#btn-new-contract', container)?.addEventListener('click', () => openContractModal());
  }
  qs('#btn-export-contracts', container)?.addEventListener('click', _exportCSV);
}

export function unmountContracts() {
  if (_unsub) { _unsub(); _unsub = null; }
  _contracts = [];
}

// ── Data ──────────────────────────────────────────────────────
async function _loadData() {
  const farm = getActiveFarm();
  if (!farm) { _contracts = []; _invoices = []; return; }
  try {
    [_contracts, _invoices] = await Promise.all([
      dbSelect('forward_contracts', `farm_id=eq.${farm.id}&select=*&order=sale_date.desc`),
      dbSelect('invoices', 'farm_id=eq.' + farm.id + '&select=id,forward_contract_id,line_items,batches,gross_amount,total_quality_adj,total_deductions,master_qty,status,invoice_date').catch(() => []),
    ]);
  } catch (err) {
    console.error('Contracts load error:', err);
    _contracts = [];
    _invoices = [];
  }
}

function _getFilterState() {
  const activeCommodityPills = [...document.querySelectorAll('.con-commodity-pill.active')].map(el => el.dataset.val).filter(Boolean);
  const activeStatusPill = document.querySelector('.con-status-pill.active')?.dataset.val || '';
  const activeMonthPills = [...document.querySelectorAll('.con-month-pill.active')].map(el => el.dataset.val).filter(Boolean);
  const searchRaw = document.getElementById('con-search')?.value || '';
  const search = searchRaw.toLowerCase().trim();
  return { activeCommodityPills, activeStatusPill, activeMonthPills, search };
}

// Check if a prior-year contract has carryover invoices in the current season
function _isCarryoverContract(contract) {
  const season = getActiveSeason() || '';
  if (!season || !contract.crop_year || contract.crop_year === season) return false;
  // It's a prior-year contract — check if any invoices against it are flagged prior_year_income
  return _invoices.some(inv => {
    if (inv.forward_contract_id !== contract.id) return false;
    if (!inv.batches) return false;
    const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
    return b.some(bt => bt.prior_year_income === true);
  });
}

function _filtered() {
  const season = getActiveSeason() || '';
  const { activeCommodityPills, activeStatusPill, activeMonthPills, search } = _getFilterState();

  return _contracts.filter(c => {
    // Season: include current season contracts, AND prior-year contracts with carryover invoices
    if (season && c.crop_year && c.crop_year !== season) {
      if (!_isCarryoverContract(c)) return false;
    }
    // Commodity pills
    if (activeCommodityPills.length && !activeCommodityPills.includes(c.commodity)) return false;
    // Search
    if (search && !((c.contract_number||'').toLowerCase().includes(search) ||
      (c.counterparty||c.buyer||'').toLowerCase().includes(search) ||
      (c.commodity||'').toLowerCase().includes(search))) return false;
    // Delivery month pills
    if (activeMonthPills.length) {
      const delivMonth = c.delivery_start ? c.delivery_start.slice(0,7) : null;
      if (!delivMonth || !activeMonthPills.includes(delivMonth)) return false;
    }
    // Status pill
    if (activeStatusPill) {
      const inv = _invoices.filter(i => i.forward_contract_id === c.id);
      const invQty = inv.reduce((s, i) => {
        if (i.batches?.length) {
          const b = typeof i.batches==='string'?JSON.parse(i.batches):i.batches;
          return s + b.filter(bt=>(bt.lines||[]).some(l=>l.type==='income'&&l.line_type!=='qa'))
                      .reduce((ss,bt)=>ss+(parseFloat(bt.qty)||0),0);
        }
        return s + (parseFloat(i.master_qty||i.total_qty)||0);
      }, 0);
      if (activeStatusPill === 'not_started' && invQty > 0) return false;
      if (activeStatusPill === 'filling' && (invQty === 0 || c.is_complete)) return false;
      if (activeStatusPill === 'complete' && !c.is_complete) return false;
    }
    return true;
  });
}

// ── Realtime ──────────────────────────────────────────────────
function _subscribeRealtime() {
  const farm = getActiveFarm();
  if (!farm) return;
  _unsub = subscribeTable('forward_contracts', farm.id, async (event, payload) => {
    if (event === 'INSERT') {
      if (!_contracts.find(c => c.id === payload.record.id)) _contracts.unshift(payload.record);
    }
    else if (event === 'UPDATE') {
      const i = _contracts.findIndex(c => c.id === payload.record.id);
      if (i >= 0) _contracts[i] = payload.record;
    } else if (event === 'DELETE') {
      _contracts = _contracts.filter(c => c.id !== payload.old_record.id);
    }
        _renderTable();
  });
}

// ── Season invoice filter ─────────────────────────────────────
function _invoiceInSeason(inv) {
  const season = getActiveSeason() || '';
  const seasonStartYear = parseInt(season.split('-')[0]) || new Date().getFullYear();
  const seasonStart = `${seasonStartYear}-07-01`;
  const seasonEnd = `${seasonStartYear+1}-06-30`;
  // Primary: batch crop_year
  if (inv.batches) {
    const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
    if (b.length) return b.some(batch => !batch.crop_year || batch.crop_year === season);
  }
  // Secondary: invoice.season field
  if (inv.season) return inv.season === season;
  // Tertiary: linked contract crop_year — invoice date alone is unreliable
  const linkedContract = inv.forward_contract_id
    ? _contracts.find(c => c.id === inv.forward_contract_id)
    : null;
  if (linkedContract?.crop_year) return linkedContract.crop_year === season;
  // Last resort: invoice_date
  return inv.invoice_date >= seasonStart && inv.invoice_date <= seasonEnd;
}

// ── Render stats ──────────────────────────────────────────────
function _renderStats() {
  const rows = _filtered();
  const totalUnits = rows.reduce((s, c) => s + (parseFloat(c.quantity) || 0), 0);
  const totalValue = rows.reduce((s, c) => s + ((parseFloat(c.quantity) || 0) * (parseFloat(c.price_per_unit) || 0)), 0);
  const commodities = [...new Set(rows.map(c => c.commodity).filter(Boolean))];

  // Season filter defined at module level — see _invoiceInSeason()
  const season = getActiveSeason() || '';

  // Calculate totals invoiced across all filtered contracts
  const totalInvoicedUnits = rows.reduce((s, c) => {
    const contractInvoices = _invoices.filter(i => i.forward_contract_id === c.id && _invoiceInSeason(i));
    return s + contractInvoices.reduce((ss, i) => {
      if (i.batches && i.batches.length) {
        const b = typeof i.batches === 'string' ? JSON.parse(i.batches) : i.batches;
        return ss + b.filter(batch => (batch.lines||[]).some(l => l.type==='income' && l.line_type!=='qa'))
                      .reduce((bss, batch) => bss + (parseFloat(batch.qty)||0), 0);
      }
      const lines = (i.line_items||[]).filter(l => l.type !== 'expense' && l.line_type !== 'qa');
      const seen = new Set();
      return ss + lines.reduce((sss, l) => {
        const key = l.docket || l.commodity || JSON.stringify(l);
        if (seen.has(key)) return sss;
        seen.add(key);
        return sss + (parseFloat(l.qty)||0);
      }, 0);
    }, 0);
  }, 0);
  const totalInvoicedValue = rows.reduce((s, c) => {
    const contractInvoices = _invoices.filter(i => i.forward_contract_id === c.id && _invoiceInSeason(i));
    return s + contractInvoices.reduce((ss, i) => ss + (parseFloat(i.gross_amount)||0) + (parseFloat(i.total_quality_adj)||0), 0);
  }, 0);
  // Complete contracts contribute 0 to "still to go"
  const totalStillToGo = rows.reduce((s, c) => {
    if (c.is_complete) return s;
    const contractInvoices = _invoices.filter(i => i.forward_contract_id === c.id && _invoiceInSeason(i));
    const inv = contractInvoices.reduce((ss, i) => {
      if (i.batches && i.batches.length) {
        const b = typeof i.batches === 'string' ? JSON.parse(i.batches) : i.batches;
        return ss + b.filter(bt => (bt.lines||[]).some(l => l.type==='income' && l.line_type!=='qa'))
                      .reduce((bss, bt) => bss + (parseFloat(bt.qty)||0), 0);
      }
      return ss + (parseFloat(i.qty)||0);
    }, 0);
    return s + Math.max(0, (parseFloat(c.quantity)||0) - inv);
  }, 0);
  const totalValueToGo = rows.reduce((s, c) => {
    if (c.is_complete) return s;
    const contractInvoices = _invoices.filter(i => i.forward_contract_id === c.id && _invoiceInSeason(i));
    const inv = contractInvoices.reduce((ss, i) => ss + (parseFloat(i.gross_amount)||0) + (parseFloat(i.total_quality_adj)||0), 0);
    return s + Math.max(0, ((parseFloat(c.quantity)||0) * (parseFloat(c.price_per_unit)||0)) - inv);
  }, 0);

  setContent('#con-stats', `
    <div class="stat-card">
      <div class="stat-label">Total units sold</div>
      <div class="stat-value">${totalUnits.toLocaleString('en-AU', {maximumFractionDigits: 1})}</div>
      <div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-light)">
        <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:3px">
          <span style="color:var(--hint)">Invoiced</span>
          <span style="font-weight:600;color:var(--green)">${totalInvoicedUnits.toLocaleString('en-AU', {maximumFractionDigits:1})}</span>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px">
          <span style="color:var(--hint)">Still to go</span>
          <span style="font-weight:600;color:var(--amber)">${totalStillToGo.toLocaleString('en-AU', {maximumFractionDigits:1})}</span>
        </div>
      </div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Total contract value</div>
      <div class="stat-value grass">${formatCurrency(totalValue, 0)}</div>
      <div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-light)">
        <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:3px">
          <span style="color:var(--hint)">Invoiced</span>
          <span style="font-weight:600;color:var(--green)">${formatCurrency(totalInvoicedValue, 0)}</span>
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px">
          <span style="color:var(--hint)">Still to go</span>
          <span style="font-weight:600;color:var(--amber)">${formatCurrency(totalValueToGo, 0)}</span>
        </div>
      </div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Commodities</div>
      <div class="stat-value">${commodities.length > 0 ? commodities.map(c => `<span class="badge badge-${c}">${_cap(c)}</span>`).join(' ') : '—'}</div>
    </div>
  `);
}

// ── Render table ──────────────────────────────────────────────
function _renderSummaryStrip(container) {
  const season = getActiveSeason();
  const filtered = _contracts.filter(c => !season || c.crop_year === season);
  if (!filtered.length) return;

  const fM = (n) => n >= 1e6 ? '$' + (n/1e6).toFixed(2) + 'M' : n >= 1e3 ? '$' + (n/1e3).toFixed(0) + 'k' : '$' + n.toFixed(0);
  const fN = (n) => formatNumber(n, 0);

  const totalValue = filtered.reduce((s,c) => s + (parseFloat(c.quantity)||0)*(parseFloat(c.price_per_unit)||0), 0);
  const completeCount = filtered.filter(c => c.is_complete).length;
  const fillingCount  = filtered.filter(c => !c.is_complete).length;

  // Invoiced against these contracts
  let invoicedQty = 0, invoicedRev = 0;
  _invoices.filter(i => filtered.some(c => c.id === i.forward_contract_id)).forEach(inv => {
    if (inv.batches) {
      const b = typeof inv.batches==='string'?JSON.parse(inv.batches):inv.batches;
      b.forEach(bt => {
        const sl = (bt.lines||[]).filter(l=>l.type==='income'&&l.line_type!=='qa');
        if (sl.length) { invoicedQty += parseFloat(bt.qty)||0; invoicedRev += sl.reduce((s,l)=>s+(parseFloat(l.amount)||0),0); }
      });
    } else {
      invoicedRev += (parseFloat(inv.gross_amount)||0) + (parseFloat(inv.total_quality_adj)||0);
    }
  });
  const remainingValue = totalValue - invoicedRev;
  const pct = totalValue ? Math.round(invoicedRev/totalValue*100) : 0;

  // Per-commodity breakdown
  const byCom = {};
  filtered.forEach(c => {
    if (!byCom[c.commodity]) byCom[c.commodity] = { total: 0, invoiced: 0, complete: 0, count: 0 };
    byCom[c.commodity].total += (parseFloat(c.quantity)||0)*(parseFloat(c.price_per_unit)||0);
    byCom[c.commodity].count++;
    if (c.is_complete) byCom[c.commodity].complete++;
  });
  _invoices.forEach(inv => {
    const c = filtered.find(c => c.id === inv.forward_contract_id);
    if (!c) return;
    const rev = (parseFloat(inv.gross_amount)||0) + (parseFloat(inv.total_quality_adj)||0);
    byCom[c.commodity].invoiced += rev;
  });

  const stripEl = container.querySelector('#con-summary-strip');
  if (!stripEl) return;
  stripEl.innerHTML = `
    <div style="display:flex;align-items:center;gap:0;flex-wrap:wrap;padding:0">
      <div style="padding:14px 20px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Contracted</div>
        <div style="font-size:20px;font-weight:700;color:var(--ink)">${fM(totalValue)}</div>
      </div>
      <div style="padding:14px 20px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Invoiced</div>
        <div style="font-size:20px;font-weight:700;color:var(--green)">${fM(invoicedRev)}</div>
        <div style="font-size:11px;color:var(--hint);margin-top:2px">${pct}% of contracted</div>
      </div>
      <div style="padding:14px 20px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Remaining</div>
        <div style="font-size:20px;font-weight:700;color:var(--blue)">${fM(remainingValue)}</div>
      </div>
      <div style="padding:14px 20px;border-right:1px solid var(--border-light)">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:4px">Status</div>
        <div style="font-size:13px;font-weight:600;color:var(--ink)">${completeCount} complete · ${fillingCount} filling</div>
      </div>
      <div style="padding:14px 20px;flex:1">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:var(--hint);margin-bottom:6px">By commodity</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${Object.entries(byCom).map(([com, d]) => {
            const p = d.total ? Math.round(d.invoiced/d.total*100) : 0;
            return `<div style="font-size:11px;background:var(--page-bg);border:1px solid var(--border);border-radius:6px;padding:4px 10px">
              <span style="font-weight:600">${com}</span>
              <span style="color:var(--hint);margin-left:4px">${p}% · ${d.complete}/${d.count}</span>
            </div>`;
          }).join('')}
        </div>
      </div>
    </div>
    <div style="height:4px;background:var(--border-light)">
      <div style="height:100%;width:${Math.min(100,pct)}%;background:var(--green);transition:width .5s"></div>
    </div>
  `;
}

function _renderTable() {
  const pillStyle = 'font-size:11px;padding:4px 10px;border-radius:4px;border:1px solid var(--border);cursor:pointer;width:100%;text-align:left';
  // Build commodity pills dynamically
  const _cpWrap = document.getElementById('con-commodity-pills');
  if (_cpWrap && !_cpWrap.dataset.built) {
    _cpWrap.dataset.built = '1';
    const commodities = [...new Set(_contracts.map(c=>c.commodity).filter(Boolean))].sort();
    const activeComms = new Set([...(_container?.querySelectorAll('.con-commodity-pill.active')||[])].map(el=>el.dataset.val).filter(Boolean));
    _cpWrap.innerHTML = `<button class="con-commodity-pill con-slicer-btn ${activeComms.size===0?'active':''}" data-val="" style="${pillStyle};background:${activeComms.size===0?'var(--blue)':'white'};color:${activeComms.size===0?'white':'var(--ink-mid)'};border-color:${activeComms.size===0?'var(--blue)':'var(--border)'};font-weight:500">All</button>` +
      commodities.map(c => `<button class="con-commodity-pill con-slicer-btn ${activeComms.has(c)?'active':''}" data-val="${c}" style="${pillStyle};background:${activeComms.has(c)?'var(--blue)':'white'};color:${activeComms.has(c)?'white':'var(--ink-mid)'};border-color:${activeComms.has(c)?'var(--blue)':'var(--border)'}">${c}</button>`).join('');
    _wirePillGroup(_container, '.con-commodity-pill');
  }

  // Build delivery month pills dynamically
  const _mpWrap = document.getElementById('con-month-pills');
  if (_mpWrap && !_mpWrap.dataset.built) {
    _mpWrap.dataset.built = '1';
    const months = [...new Set(_contracts.filter(c=>c.delivery_start).map(c=>c.delivery_start.slice(0,7)))].sort();
    const activeMonths = new Set([...(_container?.querySelectorAll('.con-month-pill.active')||[])].map(el=>el.dataset.val).filter(Boolean));
    _mpWrap.innerHTML = `<button class="con-month-pill con-slicer-btn ${activeMonths.size===0?'active':''}" data-val="" style="${pillStyle};background:${activeMonths.size===0?'var(--blue)':'white'};color:${activeMonths.size===0?'white':'var(--ink-mid)'};border-color:${activeMonths.size===0?'var(--blue)':'var(--border)'};font-weight:500">All</button>` +
      months.map(m => {
        const [y,mo] = m.split('-');
        const label = new Date(y,mo-1).toLocaleDateString('en-AU',{month:'short',year:'numeric'});
        return `<button class="con-month-pill con-slicer-btn ${activeMonths.has(m)?'active':''}" data-val="${m}" style="${pillStyle};background:${activeMonths.has(m)?'var(--blue)':'white'};color:${activeMonths.has(m)?'white':'var(--ink-mid)'};border-color:${activeMonths.has(m)?'var(--blue)':'var(--border)'}">${label}</button>`;
      }).join('');
    _wirePillGroup(_container, '.con-month-pill');
  }
  const rows = _filtered();
  const wrap = qs('#con-table-wrap');
  if (!wrap) return;

  setContent('#con-count', `${rows.length} contract${rows.length !== 1 ? 's' : ''}`);

  if (!rows.length) {
    wrap.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📋</div>
        <p>No contracts yet. Add your first contract or upload a PDF to extract details automatically.</p>
      </div>`;
    return;
  }

  // Column sort state
  const sortCol = wrap.dataset.sortCol || '';
  const sortDir = wrap.dataset.sortDir || 'asc';

  const sortedRows = [...rows].sort((a, b) => {
    if (!sortCol) return 0;
    let av = a[sortCol], bv = b[sortCol];
    if (sortCol === 'value') { av = (parseFloat(a.quantity)||0)*(parseFloat(a.price_per_unit)||0); bv = (parseFloat(b.quantity)||0)*(parseFloat(b.price_per_unit)||0); }
    if (typeof av === 'string') av = av.toLowerCase();
    if (typeof bv === 'string') bv = bv.toLowerCase();
    if (av == null) return 1; if (bv == null) return -1;
    return sortDir === 'asc' ? (av > bv ? 1 : -1) : (av < bv ? 1 : -1);
  });

  const thStyle = 'cursor:pointer;user-select:none;white-space:nowrap';
  const sortIcon = (col) => sortCol === col ? (sortDir === 'asc' ? ' ↑' : ' ↓') : ' ⇅';

  const thW = 'white-space:nowrap;cursor:pointer;user-select:none';
  wrap.innerHTML = `
    <table class="data-table" style="width:100%">
      <thead>
        <tr>
          <th class="con-sort" data-col="contract_number" style="${thW};min-width:110px">Contract #${sortIcon('contract_number')}</th>
          <th class="con-sort" data-col="commodity" style="${thW};min-width:110px">Commodity${sortIcon('commodity')}</th>
          <th class="con-sort" data-col="counterparty" style="${thW};min-width:130px">Buyer${sortIcon('counterparty')}</th>
          <th class="con-sort" data-col="sale_date" style="${thW};min-width:90px">Sale date${sortIcon('sale_date')}</th>
          <th class="num con-sort" data-col="quantity" style="${thW};min-width:90px">Units sold${sortIcon('quantity')}</th>
          <th class="num con-sort" data-col="price_per_unit" style="${thW};min-width:90px">Price / unit${sortIcon('price_per_unit')}</th>
          <th class="num con-sort" data-col="value" style="${thW};min-width:100px">Total value${sortIcon('value')}</th>
          <th class="num" style="white-space:nowrap;min-width:90px">Invoiced</th>
          <th class="num" style="white-space:nowrap;min-width:80px">To go</th>
          <th class="num" style="white-space:nowrap;min-width:110px">Paid (incl. QA)</th>
          <th class="con-sort" data-col="delivery_start" style="${thW};min-width:110px">Delivery${sortIcon('delivery_start')}</th>
          <th style="min-width:50px">PDF</th>
          ${canWrite() ? '<th style="min-width:120px"></th>' : ''}
        </tr>
      </thead>
      <tbody>
        ${sortedRows.map(c => {
          const value = (parseFloat(c.quantity) || 0) * (parseFloat(c.price_per_unit) || 0);
          // Calculate invoiced units and avg price for this contract
          const contractInvoices = _invoices.filter(i => i.forward_contract_id === c.id && _invoiceInSeason(i));
          const invoicedQty = contractInvoices.reduce((s, i) => {
            // Use batches if available — only count income (sale) batches
            if (i.batches && i.batches.length) {
              const b = typeof i.batches === 'string' ? JSON.parse(i.batches) : i.batches;
              return s + b.filter(batch => (batch.lines||[]).some(l => l.type==='income' && l.line_type!=='qa'))
                          .reduce((ss, batch) => ss + (parseFloat(batch.qty)||0), 0);
            }
            // Legacy: dedupe by docket, skip expense/qa lines
            const lines = (i.line_items || []).filter(l => l.type !== 'expense' && l.line_type !== 'qa');
            const seen = new Set();
            return s + lines.reduce((ss, l) => {
              const key = l.docket || l.commodity || JSON.stringify(l);
              if (seen.has(key)) return ss;
              seen.add(key);
              return ss + (parseFloat(l.qty)||0);
            }, 0);
          }, 0);
          const invoicedValue = contractInvoices.reduce((s, i) => {
            const lines = i.line_items || [];
            if (lines.length) return s + lines.reduce((ss, l) => ss + (parseFloat(l.total)||0), 0);
            return s + (parseFloat(i.gross_amount)||0) + (parseFloat(i.total_quality_adj)||0);
          }, 0);
          const avgInvoicedPrice = invoicedQty ? invoicedValue / invoicedQty : null;
          const delivery = c.delivery_start
            ? `${formatDate(c.delivery_start)}${c.delivery_end ? ` – ${formatDate(c.delivery_end)}` : ''}`
            : '—';
          const isCarryover = _isCarryoverContract(c);
          return `
            <tr data-id="${c.id}" style="cursor:pointer${isCarryover ? ';background:rgba(254,243,199,.25)' : ''}">
              <td>
                <strong>${c.contract_number || '—'}</strong>
                ${c.is_complete ? '<span style="display:inline-block;margin-left:6px;font-size:10px;font-weight:600;color:white;background:var(--green);border-radius:10px;padding:1px 7px">✓ Complete</span>' : ''}
                ${isCarryover ? `<span style="display:inline-block;margin-left:6px;font-size:10px;font-weight:600;color:#92400e;background:#fef3c7;border:1px solid #fcd34d;border-radius:10px;padding:1px 7px">⏮ Carryover ${c.crop_year||''}</span>` : ''}
              </td>
              <td><span class="badge badge-${c.commodity}">${_cap(c.commodity || 'other')}</span></td>
              <td>${c.counterparty || '—'}</td>
              <!-- grade_spec hidden -->
              <td class="muted">${formatDate(c.sale_date)}</td>
              <td class="num">${c.quantity ? `${parseFloat(c.quantity).toLocaleString('en-AU')} ${c.unit || ''}` : '—'}</td>
              <td class="num">${c.price_per_unit ? formatCurrency(c.price_per_unit, 0) : '—'}</td>
              <td class="num"><strong>${value ? formatCurrency(value, 0) : '—'}</strong></td>
              <td class="num">${invoicedQty ? formatNumber(invoicedQty, 0) + ' ' + (c.unit||'') : '—'}</td>
              <td class="num" style="color:${c.is_complete||((parseFloat(c.quantity)||0)-invoicedQty<=0)?'var(--green)':'var(--amber)'};font-weight:600">
                ${c.is_complete ? '0' : formatNumber(Math.max(0,(parseFloat(c.quantity)||0)-invoicedQty),0)} ${c.unit||''}
              </td>
              <td class="num"><strong>${invoicedValue ? formatCurrency(invoicedValue, 0) : '—'}</strong></td>
              <!-- avg price hidden -->
              <td class="muted" style="font-size:var(--text-xs)">${delivery}</td>
              <td style="font-size:var(--text-xs)">
                ${c.pdf_url
                  ? `<a href="${c.pdf_url}" target="_blank" style="color:var(--blue)">📄 View</a>`
                  : `<span style="color:var(--red);font-weight:500">⚠ No PDF</span>`
                }
              </td>
              ${canWrite() ? `
                <td>
                  <div class="flex gap-2">
                    <button class="btn btn-ghost btn-sm edit-btn" data-id="${c.id}">Edit</button>
                    <button class="btn btn-ghost btn-sm complete-btn" data-id="${c.id}" data-complete="${c.is_complete||false}" style="color:${c.is_complete?'var(--green)':'var(--hint)'};font-size:11px">${c.is_complete?'✓ Complete':'Mark complete'}</button>
                    <button class="btn btn-ghost btn-sm delete-btn" data-id="${c.id}" style="color:#DC2626">Delete</button>
                  </div>
                </td>` : ''}
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;

  // Row click → detail view
  wrap.querySelectorAll('tbody tr').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.edit-btn') || e.target.closest('.delete-btn') || e.target.closest('.complete-btn')) return;
      const contract = _contracts.find(c => c.id === row.dataset.id);
      if (contract) _openDetailModal(contract);
    });
  });

  // Edit
  // Complete buttons
  wrap.querySelectorAll('.complete-btn').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      e.preventDefault();
      const isComplete = btn.dataset.complete === 'true';
      try {
        await dbUpdate('forward_contracts', btn.dataset.id, { is_complete: !isComplete, completed_at: !isComplete ? new Date().toISOString() : null });
        const idx = _contracts.findIndex(c => c.id === btn.dataset.id);
        if (idx >= 0) _contracts[idx].is_complete = !isComplete;
        toast(!isComplete ? 'Contract marked complete' : 'Contract reopened', 'success');
        _renderTable();
            } catch(err) { toast('Error: ' + err.message, 'error'); }
    });
  });

  wrap.querySelectorAll('.edit-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const contract = _contracts.find(c => c.id === btn.dataset.id);
      if (contract) openContractModal(contract);
    });
  });

  // Delete
  wrap.querySelectorAll('.delete-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const contract = _contracts.find(c => c.id === btn.dataset.id);
      if (contract) _confirmDelete(contract);
    });
  });
}

function _bindFilters(container) {
  // ── Contract # search with live dropdown ─────────────────────
  const searchInput = document.getElementById('con-search');
  const searchDropdown = document.getElementById('con-search-dropdown');
  const searchOpts = document.getElementById('con-search-opts');

  const renderSearchOpts = (filter = '') => {
    const season = getActiveSeason();
    const lower = filter.toLowerCase();
    const matches = _contracts.filter(c => {
      if (season && c.crop_year && c.crop_year !== season) return false;
      return !lower ||
        (c.contract_number||'').toLowerCase().includes(lower) ||
        (c.counterparty||c.buyer||'').toLowerCase().includes(lower);
    });
    searchOpts.innerHTML = matches.length
      ? matches.map(c => {
          const label = `${c.contract_number||'—'} — ${c.commodity||''} — ${c.counterparty||c.buyer||''}`;
          return `<div class="con-search-opt" data-val="${c.contract_number||''}"
            style="padding:8px 12px;cursor:pointer;font-size:13px;color:var(--ink);border-bottom:1px solid var(--border-light)"
            onmouseenter="this.style.background='var(--page-bg)'" onmouseleave="this.style.background=''">${label}</div>`;
        }).join('')
      : '<div style="padding:10px 12px;font-size:13px;color:var(--hint)">No contracts found</div>';

    searchOpts.querySelectorAll('.con-search-opt').forEach(opt => {
      opt.addEventListener('mousedown', e => {
        e.preventDefault();
        searchInput.value = opt.dataset.val;
        searchDropdown.style.display = 'none';
        _updateClearBtn();
        _renderTable();
      });
    });
  };

  searchInput?.addEventListener('input', () => {
    searchDropdown.style.display = '';
    renderSearchOpts(searchInput.value);
    _updateClearBtn();
    _renderTable();
  });
  searchInput?.addEventListener('focus', () => {
    renderSearchOpts(searchInput.value);
    searchDropdown.style.display = '';
  });
  searchInput?.addEventListener('blur', () => {
    setTimeout(() => { searchDropdown.style.display = 'none'; }, 150);
  });

  // ── Status pills (single select) ─────────────────────────────
  container.querySelectorAll('.con-status-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      container.querySelectorAll('.con-status-pill').forEach(b => _slicerDeactivate(b));
      _slicerActivate(btn);
      _updateClearBtn();
      _renderTable();
    });
  });

  // ── Clear all ─────────────────────────────────────────────────
  document.getElementById('con-clear-filters')?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    _resetSlicerGroup(container, '.con-commodity-pill');
    _resetSlicerGroup(container, '.con-status-pill');
    _resetSlicerGroup(container, '.con-month-pill');
    document.getElementById('con-clear-filters').style.display = 'none';
    _renderTable();
  });
}

function _slicerActivate(btn) {
  btn.classList.add('active');
  btn.style.background = 'var(--blue)';
  btn.style.color = 'white';
  btn.style.borderColor = 'var(--blue)';
}

function _slicerDeactivate(btn) {
  btn.classList.remove('active');
  btn.style.background = 'white';
  btn.style.color = 'var(--ink-mid)';
  btn.style.borderColor = 'var(--border)';
}

function _resetSlicerGroup(container, selector) {
  const pills = container.querySelectorAll(selector);
  const allBtn = container.querySelector(selector + '[data-val=""]');
  pills.forEach(p => _slicerDeactivate(p));
  if (allBtn) _slicerActivate(allBtn);
}
// Keep old name as alias for safety
function _resetPillGroup(container, selector) { _resetSlicerGroup(container, selector); }

function _updateClearBtn() {
  const { activeCommodityPills, activeStatusPill, activeMonthPills, search } = _getFilterState();
  const active = activeCommodityPills.length || activeStatusPill || activeMonthPills.length || search;
  const btn = document.getElementById('con-clear-filters');
  if (btn) btn.style.display = active ? '' : 'none';
}

function _wirePillGroup(container, selector) {
  container.querySelectorAll(selector).forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.val === '') {
        _resetSlicerGroup(container, selector);
      } else {
        // Deactivate "All"
        const allBtn = container.querySelector(selector + '[data-val=""]');
        if (allBtn) _slicerDeactivate(allBtn);
        // Toggle this pill
        if (btn.classList.contains('active')) {
          _slicerDeactivate(btn);
          // If nothing else active, reactivate All
          const anyActive = [...container.querySelectorAll(selector)].some(b => b.classList.contains('active') && b.dataset.val !== '');
          if (!anyActive && allBtn) _slicerActivate(allBtn);
        } else {
          _slicerActivate(btn);
        }
      }
      _updateClearBtn();
      _renderTable();
    });
  });
}

// ── Contract modal (Add / Edit) ───────────────────────────────
export function openContractModal(existing = null) {
  const farm = getActiveFarm();
  const isEdit = !!existing;

  const { overlay } = openModal({
    title: isEdit ? `Edit Contract ${existing.contract_number || ''}` : 'New Forward Contract',
    confirmLabel: isEdit ? 'Save changes' : 'Add contract',
    bodyHTML: `
      <!-- PDF Upload section -->
      <div class="card" style="margin-bottom:18px;border:2px dashed var(--rule);box-shadow:none">
        <div class="card-body" style="padding:14px">
          <p class="text-sm" style="font-weight:600;margin-bottom:6px">
            📄 ${isEdit ? 'Replace contract PDF' : 'Upload contract PDF'}
          </p>
          ${!isEdit ? `<p class="form-helper" style="margin-bottom:10px">
            Upload a PDF and AI will extract the contract details automatically. You can review and edit before saving.
          </p>` : `<p class="form-helper" style="margin-bottom:10px">
            ${existing?.pdf_filename ? `Current: <strong>${existing.pdf_filename}</strong> — upload a new file to replace it.` : 'No PDF attached — upload one now.'}
          </p>`}
          <div class="flex gap-2 items-center">
            <input type="file" id="pdf-upload" accept=".pdf" style="font-size:var(--text-sm);flex:1">
            ${!isEdit ? `<button class="btn btn-secondary" id="btn-extract" type="button">Extract details</button>` : ''}
          </div>
          <div id="extract-status" class="form-helper mt-1" style="min-height:18px"></div>
        </div>
      </div>

      <div class="form-row">
        <div class="form-group">
          <label class="form-label" style="color:var(--red);font-weight:600">Crop year ⚠ verify after extraction</label>
          <select class="form-select" id="f-crop-year" style="border-color:var(--red)">
            ${(getSeasons().length ? getSeasons() : ['2023-24','2024-25','2025-26','2026-27','2027-28'].map(s => ({id:s,label:s}))).map(s =>
              `<option value="${s.id}" ${(existing?.crop_year || getActiveSeason() || currentSeason()) === s.id ? 'selected' : ''}>${s.label}</option>`
            ).join('')}
          </select>
        </div>
        <div class="form-group">
          <label class="form-label" style="color:var(--red);font-weight:600">Commodity ⚠ verify after extraction</label>
          <select class="form-select" id="f-commodity" style="border-color:var(--red)">
            <option value="">Select…</option>
            ${commodityOptions(existing?.commodity_id)}
          </select>
        </div>
      </div>

      <div class="form-row">
        <div class="form-group">
          <label class="form-label">Contract number </label>
          <input class="form-input" id="f-contract-number" type="text" value="${existing?.contract_number || ''}" placeholder="e.g. AWB-2024-0042">
        </div>
        <div class="form-group">
          <label class="form-label">Buyer </label>
          <input class="form-input" id="f-buyer" type="text" value="${existing?.counterparty || ''}" placeholder="e.g. Olam Agri, AWB">
        </div>
      </div>

      <div class="form-row">
        <div class="form-group">
          <label class="form-label">Grade / Spec</label>
          <input class="form-input" id="f-grade" type="text" value="${existing?.grade_spec || ''}" placeholder="e.g. SJ458, APW, Feed">
        </div>
        <div class="form-group">
          <label class="form-label">Sale date </label>
          <input class="form-input" id="f-sale-date" type="date" value="${existing?.sale_date || ''}">
        </div>
      </div>

      <div class="form-row">
        <div class="form-group">
          <label class="form-label">Units sold </label>
          <input class="form-input num" id="f-quantity" type="number" step="0.001" value="${existing?.quantity || ''}">
        </div>
        <div class="form-group">
          <label class="form-label">Unit</label>
          <select class="form-select" id="f-unit">
            <option value="tonne" ${(existing?.unit || 'tonne') === 'tonne' ? 'selected' : ''}>tonne</option>
            <option value="bale"  ${existing?.unit === 'bale'  ? 'selected' : ''}>bale</option>
            <option value="kg"    ${existing?.unit === 'kg'    ? 'selected' : ''}>kg</option>
            <option value="head"  ${existing?.unit === 'head'  ? 'selected' : ''}>head</option>
          </select>
        </div>
        <div class="form-group">
          <label class="form-label">Price per unit </label>
          <input class="form-input num" id="f-price" type="number" step="0.0001" value="${existing?.price_per_unit || ''}">
        </div>
      </div>

      <div class="form-group">
        <label class="form-label">Total contract value</label>
        <div id="f-total-display" class="font-mono" style="font-size:var(--text-xl);color:var(--earth);padding:4px 0">—</div>
      </div>

      <div class="form-row">
        <div class="form-group">
          <label class="form-label">Delivery start</label>
          <input class="form-input" id="f-delivery-start" type="date" value="${existing?.delivery_start || ''}">
        </div>
        <div class="form-group">
          <label class="form-label">Delivery end</label>
          <input class="form-input" id="f-delivery-end" type="date" value="${existing?.delivery_end || ''}">
        </div>
      </div>

      <div class="form-group">
        <label class="form-label">Notes</label>
        <textarea class="form-textarea" id="f-notes" rows="3" placeholder="Any additional contract terms or notes…">${existing?.notes || ''}</textarea>
      </div>

      ${existing?.pdf_filename ? `
        <div class="form-helper mt-2">
          📎 Attached: ${existing.pdf_filename}
        </div>
      ` : ''}
    `,
    onConfirm: async () => {
      const row = _gatherForm(farm, existing);
      if (!row) return;

      // Upload PDF if selected
      const pdfFile = document.querySelector('#pdf-upload')?.files?.[0];
      if (pdfFile) {
        try {
          const path = `contracts/${farm.id}/${Date.now()}_${pdfFile.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
          const url = await uploadFile('cfm-documents', path, pdfFile);
          row.pdf_url = url;
          row.pdf_filename = pdfFile.name;
        } catch (err) {
          console.error('PDF upload failed:', err.message);
          toast('PDF upload failed: ' + err.message, 'error');
        }
      }

      if (isEdit) {
        await dbUpdate('forward_contracts', existing.id, row);
        toast('Contract updated', 'success');
      } else {
        await dbInsert('forward_contracts', row);
        toast('Contract added', 'success');
      }
      await _loadData(); _renderStats(); _renderTable();
    },
  });

  // Init inline commodity select
  initCommoditySelect('f-commodity', (commodityId, commodity) => {
    // Could update UI based on commodity type here if needed
  });

  // Live total calculation
  const qty = qs('#f-quantity', overlay);
  const price = qs('#f-price', overlay);
  const totalDisplay = qs('#f-total-display', overlay);

  const updateTotal = () => {
    const t = (parseFloat(qty?.value || 0)) * (parseFloat(price?.value || 0));
    totalDisplay.textContent = t > 0 ? formatCurrency(t, 0) : '—';
  };
  qty?.addEventListener('input', updateTotal);
  price?.addEventListener('input', updateTotal);
  updateTotal();

  // PDF extraction
  qs('#btn-extract', overlay)?.addEventListener('click', () => _extractFromPDF(overlay));
}

// ── PDF AI Extraction ─────────────────────────────────────────
async function _extractFromPDF(overlay) {
  const fileInput = qs('#pdf-upload', overlay);
  const statusEl = qs('#extract-status', overlay);
  const file = fileInput?.files?.[0];

  if (!file) {
    statusEl.textContent = 'Please select a PDF file first.';
    statusEl.style.color = '#DC2626';
    return;
  }

  statusEl.textContent = 'Reading PDF…';
  statusEl.style.color = 'var(--muted)';
  qs('#btn-extract', overlay).disabled = true;

  try {
    // Convert PDF to base64
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

    statusEl.textContent = 'Extracting contract details with AI…';

    // Call via Netlify function (API key stays server-side)
    const response = await apiFetch('/api/extract-contract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pdf_base64: base64 }),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err.error || `Server error ${response.status}`);
    }

    const extracted = await response.json();

    // Populate the form fields
    const set = (id, val) => {
      const el = qs(`#${id}`, overlay);
      if (el && val != null) el.value = val;
    };

    set('f-contract-number', extracted.contract_number);
    set('f-buyer', extracted.counterparty);
    set('f-grade', extracted.grade_spec);
    set('f-sale-date', extracted.sale_date);
    set('f-quantity', extracted.quantity);
    set('f-price', extracted.price_per_unit);
    set('f-delivery-start', extracted.delivery_start);
    set('f-delivery-end', extracted.delivery_end);
    set('f-notes', extracted.notes);

    if (extracted.commodity) {
      const sel = qs('#f-commodity', overlay);
      if (sel) {
        // Match extracted name to canonical commodity list (case-insensitive)
        const comms = getCommodities();
        const match = comms.find(c =>
          c.name.toLowerCase().trim() === extracted.commodity.toLowerCase().trim() ||
          c.name.toLowerCase().includes(extracted.commodity.toLowerCase().trim()) ||
          extracted.commodity.toLowerCase().includes(c.name.toLowerCase().trim())
        );
        if (match) sel.value = match.id;
        else console.warn('Could not match extracted commodity:', extracted.commodity);
      }
    }
    if (extracted.unit) {
      const sel = qs('#f-unit', overlay);
      if (sel) sel.value = extracted.unit;
    }

    // Trigger total recalculation
    qs('#f-quantity', overlay)?.dispatchEvent(new Event('input'));

    // Store filename for saving with record
    overlay._pdfFilename = file.name;

    statusEl.textContent = '✓ Details extracted — please review and adjust before saving.';
    statusEl.style.color = 'var(--grass)';

    // Highlight blank fields after extraction
    const fieldsToCheck = ['f-contract-number','f-buyer','f-grade','f-sale-date','f-quantity','f-price'];
    fieldsToCheck.forEach(id => {
      const el = qs('#' + id, overlay);
      if (el && !el.value) {
        el.style.borderColor = 'var(--red)';
        el.style.background = '#fff5f5';
        el.addEventListener('input', () => { el.style.borderColor = ''; el.style.background = ''; }, { once: true });
      }
    });

  } catch (err) {
    statusEl.textContent = `Error: ${err.message}`;
    statusEl.style.color = '#DC2626';
  } finally {
    qs('#btn-extract', overlay).disabled = false;
  }
}

// ── Gather form data ──────────────────────────────────────────
function _gatherForm(farm, existing) {
  const v = (id) => qs(`#${id}`)?.value?.trim() || '';
  const n = (id) => parseFloat(qs(`#${id}`)?.value || 0) || null;

  const cropYear = v('f-crop-year');
  const commodityId = v('f-commodity');
  const contractNumber = v('f-contract-number');
  const buyer = v('f-buyer');
  const saleDate = v('f-sale-date');
  const quantity = n('f-quantity');
  const price = n('f-price');

  // Get commodity name for display
  const commodities = getCommodities();
  const commodity = commodities.find(c => c.id === commodityId);

  // No required fields — contracts can be entered with partial information

  return {
    farm_id: farm.id,
    crop_year: cropYear,
    commodity_id: commodityId,
    commodity: commodity?.name || null,
    contract_number: contractNumber,
    counterparty: buyer,
    grade_spec: v('f-grade') || null,
    sale_date: saleDate,
    quantity: quantity,
    unit: v('f-unit') || 'tonne',
    price_per_unit: price,
    delivery_start: v('f-delivery-start') || null,
    delivery_end: v('f-delivery-end') || null,
    notes: v('f-notes') || null,
    pdf_url: existing?.pdf_url || null,
    pdf_filename: existing?.pdf_filename || null,
    created_by: getSession()?.user?.id,
  };
}

// ── Detail view ───────────────────────────────────────────────
function _openDetailModal(c) {
  const value = (parseFloat(c.quantity) || 0) * (parseFloat(c.price_per_unit) || 0);
  const delivery = c.delivery_start
    ? `${formatDate(c.delivery_start)}${c.delivery_end ? ` to ${formatDate(c.delivery_end)}` : ''}`
    : '—';

  const isCarryover = _isCarryoverContract(c);
  openModal({
    title: `Contract ${c.contract_number || ''}`,
    confirmLabel: canWrite() ? 'Edit contract' : null,
    onConfirm: canWrite() ? async () => openContractModal(c) : null,
    confirmClass: 'btn-secondary',
    bodyHTML: `
      ${isCarryover ? `<div style="background:#fffbeb;border:1.5px solid #fcd34d;border-radius:var(--radius-md);padding:10px 14px;margin-bottom:14px;font-size:12px;color:#92400e">
        <strong>⏮ Carryover contract</strong> — this ${c.crop_year||''} contract has invoices recorded as carryover income in the current season's management report.
      </div>` : ''}
      <div class="form-row">
        <div>
          <p class="text-xs text-muted">Crop year</p>
          <p><strong>${c.crop_year || '—'}</strong></p>
        </div>
        <div>
          <p class="text-xs text-muted">Commodity</p>
          <p><span class="badge badge-${c.commodity}">${_cap(c.commodity || 'other')}</span></p>
        </div>
        <div>
          <p class="text-xs text-muted">Sale date</p>
          <p>${formatDate(c.sale_date)}</p>
        </div>
      </div>
      <hr class="divider">
      <div class="form-row mt-2">
        <div>
          <p class="text-xs text-muted">Buyer</p>
          <p><strong>${c.counterparty || '—'}</strong></p>
        </div>
        <div>
          <p class="text-xs text-muted">Grade / Spec</p>
          <p>${c.grade_spec || '—'}</p>
        </div>
      </div>
      <hr class="divider">
      <div class="form-row mt-2">
        <div>
          <p class="text-xs text-muted">Units sold</p>
          <p class="font-mono">${c.quantity ? `${parseFloat(c.quantity).toLocaleString('en-AU')} ${c.unit}` : '—'}</p>
        </div>
        <div>
          <p class="text-xs text-muted">Price per ${c.unit || 'unit'}</p>
          <p class="font-mono">${formatCurrency(c.price_per_unit, 4)}</p>
        </div>
        <div>
          <p class="text-xs text-muted">Total value</p>
          <p class="font-mono" style="font-size:var(--text-xl);color:var(--earth)"><strong>${formatCurrency(value, 0)}</strong></p>
        </div>
      </div>
      <hr class="divider">
      <div class="mt-2">
        <p class="text-xs text-muted">Delivery period</p>
        <p>${delivery}</p>
      </div>
      ${c.notes ? `
        <div class="mt-2">
          <p class="text-xs text-muted">Notes</p>
          <p class="text-sm">${c.notes}</p>
        </div>
      ` : ''}
      ${c.pdf_filename ? `
        <hr class="divider">
        <p class="form-helper">📎 ${c.pdf_filename}</p>
      ` : ''}
    `,
  });
}

// ── Delete ────────────────────────────────────────────────────
function _confirmDelete(contract) {
  openModal({
    title: 'Delete contract',
    confirmLabel: 'Delete',
    confirmClass: 'btn-danger',
    bodyHTML: `
      <p>Are you sure you want to delete contract <strong>${contract.contract_number || contract.id}</strong>?</p>
      <p class="text-sm text-muted mt-2">This cannot be undone. Any invoices linked to this contract will lose the price reference.</p>
    `,
    onConfirm: async () => {
      await dbDelete('forward_contracts', contract.id);
      toast('Contract deleted', 'success');
      await _loadData(); _renderStats(); _renderTable();
    },
  });
}

function _cap(str) { return str.charAt(0).toUpperCase() + str.slice(1); }

// ── CSV Export ────────────────────────────────────────────────
function _exportCSV() {
  const rows = _filtered();
  if (!rows.length) { toast('No contracts to export', 'info'); return; }

  const esc = v => {
    if (v == null || v === '') return '';
    const s = String(v);
    return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const headers = [
    'Contract #', 'Commodity', 'Buyer', 'Sale Date',
    'Quantity', 'Unit', 'Price / Unit', 'Total Value',
    'Invoiced Qty', 'Qty To Go', 'Invoiced Value',
    'Delivery Start', 'Delivery End', 'Season', 'Status', 'Notes',
  ];

  const csvRows = rows.map(c => {
    const value = (parseFloat(c.quantity) || 0) * (parseFloat(c.price_per_unit) || 0);
    const contractInvoices = _invoices.filter(i => i.forward_contract_id === c.id);
    const invoicedQty = contractInvoices.reduce((s, i) => {
      if (i.batches && i.batches.length) {
        const b = typeof i.batches === 'string' ? JSON.parse(i.batches) : i.batches;
        return s + b.filter(batch => (batch.lines||[]).some(l => l.type==='income' && l.line_type!=='qa'))
                    .reduce((ss, batch) => ss + (parseFloat(batch.qty)||0), 0);
      }
      const lines = (i.line_items || []).filter(l => l.type !== 'expense' && l.line_type !== 'qa');
      const seen = new Set();
      return s + lines.reduce((ss, l) => {
        const key = l.docket || l.commodity || JSON.stringify(l);
        if (seen.has(key)) return ss;
        seen.add(key);
        return ss + (parseFloat(l.qty)||0);
      }, 0);
    }, 0);
    const invoicedValue = contractInvoices.reduce((s, i) => {
      const lines = i.line_items || [];
      if (lines.length) return s + lines.reduce((ss, l) => ss + (parseFloat(l.total)||0), 0);
      return s + (parseFloat(i.gross_amount)||0) + (parseFloat(i.total_quality_adj)||0);
    }, 0);
    const toGo = Math.max(0, (parseFloat(c.quantity)||0) - invoicedQty);
    const status = c.is_complete ? 'Complete' : invoicedQty > 0 ? 'Filling' : 'Not started';

    return [
      esc(c.contract_number),
      esc(c.commodity),
      esc(c.counterparty),
      esc(c.sale_date),
      esc(c.quantity),
      esc(c.unit),
      esc(c.price_per_unit),
      esc(value || ''),
      esc(invoicedQty || ''),
      esc(toGo),
      esc(invoicedValue || ''),
      esc(c.delivery_start),
      esc(c.delivery_end),
      esc(c.season || c.crop_year),
      esc(status),
      esc(c.notes),
    ].join(',');
  });

  const csv = [headers.map(esc).join(','), ...csvRows].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const farm = getActiveFarm();
  const date = new Date().toISOString().slice(0, 10);
  a.download = `contracts_${farm?.id || 'export'}_${date}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast(`Exported ${rows.length} contract${rows.length !== 1 ? 's' : ''}`, 'success');
}