// modules/management-report/management-report.js
// Management Report — card-based, three income sections
// Farming Income · Other Income · Carried Over Income (below the line)
// All income configured manually via "Add" buttons — no budget import dependency.

import { dbSelect, dbInsert, dbUpdate, dbDelete, subscribeTable, apiFetch } from '../../js/supabase-client.js';
import { getActiveFarm, getActiveSeason, getSession, canWrite } from '../../js/app-state.js';
import { formatCurrency, formatNumber, qs, toast, openModal } from '../../js/ui.js';
import {
  loadCommodities, getActiveCommodities, getCropTypes, getCommodities,
  getCommodityByName, addCommodity, addCropType,
  setCommodityVisible, isCommodityVisible,
  getCommodityNamesForGroup, getDisplayGroups,
} from '../../js/commodities.js?v=1795410299988';

// ── Module state ──────────────────────────────────────────────────────────────
let _subs   = [];
let _modal  = null;   // currently open modal element
let _activeTabs    = {}; // incomeId → active tab name
let _openCards = {}; // cardId → true if opened (cards start collapsed; remembered while on the page)
let _carried = null;      // Carried Over Income: { el, rows, invoices, season, farm, write }
let _plan = null;          // Crop plan forecast by crop type: { byType: Map, unbudgeted: [] }
let _live = null;         // Livestock cards: { wrap, rows, invoices, items, moves, season, write }

// ── CFM format: shade every column whose heading is a budget figure ─────────
// Works on any .mgmt-table (header rows with colspans included); re-applied whenever the report redraws.
function _shadeBudgetCols(root) {
  root.querySelectorAll('table.mgmt-table').forEach(t => {
    const head = t.tHead; if (!head) return;
    const cols = new Set();
    [...head.rows].forEach(r => {
      let c = 0;
      [...r.cells].forEach(cell => {
        const span = cell.colSpan || 1, txt = cell.textContent.trim();
        if (/budget/i.test(txt) && !/vs\.? budget|variance/i.test(txt)) for (let i = 0; i < span; i++) cols.add(c + i);
        c += span;
      });
    });
    if (!cols.size) return;
    [...t.tBodies].forEach(tb => [...tb.rows].forEach(r => {
      let c = 0;
      [...r.cells].forEach(cell => {
        const span = cell.colSpan || 1;
        // only shade cells that sit wholly inside budget columns
        let all = true; for (let i = 0; i < span; i++) if (!cols.has(c + i)) all = false;
        cell.classList.toggle('mgmt-bcol', all && span === 1);
        c += span;
      });
    }));
  });
}
let _shadeObs = null;
function _watchBudgetShading(wrap) {
  _shadeObs?.disconnect();
  let pending = false;
  const run = () => { pending = false; _shadeObs.disconnect(); _shadeBudgetCols(wrap); _shadeObs.observe(wrap, { childList: true, subtree: true }); };
  _shadeObs = new MutationObserver(() => { if (!pending) { pending = true; requestAnimationFrame(run); } });
  run();
}

export function unmountManagementReport() {
  // subscribeTable returns an unsubscribe function
  _subs.forEach(s => { try { typeof s === 'function' ? s() : s?.unsubscribe?.(); } catch(e) {} });
  _subs = [];
  _shadeObs?.disconnect(); _shadeObs = null;
  _modal?.remove();
  _modal = null;
  _activeTabs     = {};
  _openCards = {};
}

export async function mountManagementReport(container) {
  container.innerHTML = `<div id="mgmt-wrap"><div class="mgmt-loading">Loading…</div></div>`;
  const farm = getActiveFarm();
  await loadCommodities(farm?.id);
  await _render(container);
  const mw = container.querySelector('#mgmt-wrap'); if (mw) _watchBudgetShading(mw);

  if (farm) {
    // Only redraw while the Management Report is still on screen
    const live = () => container.isConnected && container.querySelector('#mgmt-wrap');
    const rerender = () => { if (live()) _render(container); };
    _subs.push(subscribeTable('mgmt_income',      farm.id, rerender));
    _subs.push(subscribeTable('mgmt_crop_types',  farm.id, rerender));
    _subs.push(subscribeTable('invoices',         farm.id, rerender));
    _subs.push(subscribeTable('harvest_records',  farm.id, rerender));
    _subs.push(subscribeTable('stock_movements',  farm.id, rerender));
    _subs.push(subscribeTable('management_comments', farm.id, () => { if (live()) _reloadLiveComments(); }));
    _subs.push(subscribeTable('crop_plan_entries', farm.id, rerender));
    try { _subs.push(subscribeTable('mgmt_costs', farm.id, rerender)); } catch (e) { /* table added by migration 044 */ }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const fC = (n, dp = 0) => n != null && !isNaN(n) ? (n < 0 && Math.abs(n) >= 0.5 * Math.pow(10, -dp) ? '−' + formatCurrency(-n, dp) : formatCurrency(Math.abs(n) < 0.5 * Math.pow(10, -dp) ? 0 : n, dp)) : '—';
const fN = (n, dp = 0) => n != null && !isNaN(n) ? formatNumber(n, dp)   : '—';
const esc = s => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const monthName = m => m ? ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m-1] : null;

// ── Main render ───────────────────────────────────────────────────────────────
async function _render(container) {
  const farm   = getActiveFarm();
  const season = getActiveSeason();
  const wrap   = qs('#mgmt-wrap', container) || container;

  if (!farm || !season) {
    wrap.innerHTML = `<div class="mgmt-loading">Select a farm and season to view the report.</div>`;
    return;
  }

  // ── Data fetch ──────────────────────────────────────────────────────────────
  const [incomeRows, cropTypeRows, invoices, harvestRows] = await Promise.all([
    dbSelect('mgmt_income',      `farm_id=eq.${farm.id}&season=eq.${season}&order=sort_order.asc,created_at.asc`).catch(() => []),
    dbSelect('mgmt_crop_types',  `farm_id=eq.${farm.id}&season=eq.${season}&order=sort_order.asc,created_at.asc`).catch(() => []),
    dbSelect('invoices',         `farm_id=eq.${farm.id}&select=*&order=invoice_date.asc`).catch(() => []),
    dbSelect('harvest_records',  `farm_id=eq.${farm.id}&season=eq.${season}`).catch(() => []),
  ]);

  // Attach crop types to their parent income row
  const incomeWithTypes = incomeRows.map(row => ({
    ...row,
    cropTypes: cropTypeRows.filter(ct => ct.income_id === row.id)
  }));

  const farmingRows   = incomeWithTypes.filter(r => r.section === 'farming');
  const otherRows     = incomeWithTypes.filter(r => r.section === 'other');
  const carryoverRows = incomeWithTypes.filter(r => r.section === 'carryover');

  // Livestock ledger (herd numbers + sales by mob) — only when a livestock line exists
  let liveItems = [], liveMoves = [], costRows = [], costsReady = true;
  const [liveComments, liveProfiles] = (farmingRows.length || otherRows.length || carryoverRows.length) ? await Promise.all([
    dbSelect('management_comments', `farm_id=eq.${farm.id}&season=eq.${season}&row_key=like.income:*&select=*&order=created_at.desc`).catch(() => []),
    dbSelect('user_profiles', 'select=id,full_name&limit=500').catch(() => []),
  ]) : [[], []];
  if (farmingRows.some(_isLivestockRow)) {
    liveItems = await dbSelect('stock_items', `farm_id=eq.${farm.id}&category=eq.livestock&select=id,name,subgroup,attributes&order=name`).catch(() => []);
    if (liveItems.length) {
      liveMoves = await dbSelect('stock_movements',
        `farm_id=eq.${farm.id}&item_id=in.(${liveItems.map(i => i.id).join(',')})&select=id,item_id,movement_type,signed_qty,qty,occurred_on,reason_code,source_ref,attributes`
      ).catch(() => []);
    }
    costRows = await dbSelect('mgmt_costs', `farm_id=eq.${farm.id}&season=eq.${encodeURIComponent(season)}&select=*&order=sort_order,name`)
      .catch(() => { costsReady = false; return []; });   // table not created yet → migration 044
  }

  // ── Crop plan forecast (plan where not planted, actual where planted, less area taken out) ──
  _plan = await _loadPlanForecast(farm, season, farmingRows.map(r => r.name));
  // For shared crop types (e.g. Cotton Dryland under both Cotton Lint and Cotton Seed), the Monthly
  // Report reforecast is entered in the main product's unit: keep every crop type row + its price
  _plan.ctAll = cropTypeRows.map(ct => ({ ...ct, _price: _num(incomeRows.find(i => i.id === ct.income_id)?.budget_price) }));
  const allMgmtTypes = new Set(cropTypeRows.map(ct => _norm(ct.crop_type)));
  _plan.unbudgeted = [..._plan.byType.values()].filter(t => !allMgmtTypes.has(_norm(t.name)) && t.forecastHa > 0);

  // ── KPI summary (top strip) ─────────────────────────────────────────────────
  const farmingBudget = farmingRows.reduce((sum, r) => {
    if (_isLivestockRow(r)) return sum + _liveBudget(r).dollars;
    const price = r.budget_price || 0;
    const prod  = r.cropTypes.reduce((s, ct) => {
      const p = ct.budget_production || (ct.area_ha && ct.budget_yield ? ct.area_ha * ct.budget_yield : 0);
      return s + p;
    }, 0);
    return sum + prod * price;
  }, 0);

  const otherBudget    = otherRows.reduce((s, r) => s + (r.budget_amount || 0), 0);
  const carryoverBudget = carryoverRows.reduce((sum, r) => {
    return sum + r.cropTypes.reduce((s, ct) => {
      const price = ct.price_override ?? r.budget_price ?? 0;
      return s + (ct.budget_units || 0) * price;
    }, 0);
  }, 0);

  const totalBudget = farmingBudget + otherBudget;
  const farmingForecast = farmingRows.reduce((sum, r) => sum + (_isLivestockRow(r) ? _liveBudget(r).dollars : _rowForecast(r).income), 0);

  const write = canWrite();
  const now   = new Date();

  wrap.innerHTML = `
    ${_css()}

    <!-- Top bar -->
    <div class="mgmt-topbar">
      <div>
        <div class="mgmt-topbar-title">${esc(farm.name)} — Management Report</div>
        <div class="mgmt-topbar-sub">Season ${esc(season)}</div>
      </div>
      <div class="mgmt-topbar-meta">
        <span class="mgmt-topbar-asof">As at ${now.toLocaleDateString('en-AU',{day:'numeric',month:'long',year:'numeric'})}</span>
        <label class="mgmt-ytd-label">YTD to end of</label>
        <select class="mgmt-ytd-sel" id="mgmt-ytd-month">
          ${(() => {
            const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
            const SEASON = [7,8,9,10,11,12,1,2,3,4,5,6];
            const curM = now.getMonth() + 1;
            return SEASON.map(m => {
              const sel = m === curM ? ' selected' : '';
              return `<option value="${m}"${sel}>${MONTHS[m-1]}</option>`;
            }).join('');
          })()}
        </select>
      </div>
    </div>

    <!-- Body -->
    <div class="mgmt-body">

      <!-- SUMMARY -->
      <div class="mgmt-section">
        <div class="mgmt-section-header"><span class="mgmt-section-label">Income summary</span><span class="mgmt-section-hint" id="mgmt-sum-hint"></span></div>
        <div class="mgmt-card" id="mgmt-summary" style="overflow-x:auto"></div>
      </div>

      <!-- FARMING INCOME -->
      <div class="mgmt-section">
        <div class="mgmt-section-header">
          <span class="mgmt-section-label">Farming Income</span>
          ${write ? `<span style="display:flex;gap:8px"><button class="mgmt-add-btn mgmt-add-btn--ghost" id="mgmt-load-budget">⤓ Load from budget upload</button><button class="mgmt-add-btn" data-section="farming">+ Add Commodity</button></span>` : ''}
        </div>
        ${_plan?.unbudgeted.length ? `<div class="mgmt-plan-warn">In the crop plan but not in the budget: ${_plan.unbudgeted.map(t => `<b>${esc(t.name)}</b> ${fN(t.forecastHa)} ha`).join(' · ')}. Add a crop type with the same name to a commodity below to include it in the forecast.</div>` : ''}
        ${farmingRows.length
          ? _renderFarmingGroups(farmingRows, invoices, harvestRows, season, farm)
          : _emptyState('No farming income added yet.', write, 'farming')}
      </div>

      <!-- OTHER INCOME -->
      <div class="mgmt-section">
        <div class="mgmt-section-header">
          <span class="mgmt-section-label">Other Income</span>
          ${write ? `<button class="mgmt-add-btn" data-section="other">+ Add Item</button>` : ''}
        </div>
        ${otherRows.length
          ? _otherTable(otherRows, write)
          : _emptyState('No other income added yet.', write, 'other')}
      </div>

      <!-- CARRIED OVER INCOME (below the line) -->
      <div class="mgmt-section mgmt-section--carryover">
        <div class="mgmt-section-header">
          <span class="mgmt-section-label">Carried Over Income <span class="mgmt-below-line">below the line</span></span>
          ${write ? `<button class="mgmt-add-btn mgmt-add-btn--amber" data-carried-add="1">+ Add line</button>` : ''}
        </div>
        ${(() => { const shut = !_openCards['card-carried']; return `
        <div class="mgmt-card mgmt-card--carryover mgmt-card--live ${shut ? 'mgmt-card--collapsed' : ''}" id="card-carried">
          <div class="mgmt-card-header">
            <div><div class="mgmt-card-title">Carried over</div><div class="mgmt-card-sub">${esc(carryoverRows.flatMap(r => r.cropTypes.map(c => `${c.crop_type} ${c.crop_year || ''}`.trim())).join(' · ') || 'No lines yet')}</div></div>
            <div class="mgmt-lastc" data-lastc="group-carryover"></div>
            <div class="mgmt-card-actions">
              <span class="mgmt-pill" data-pill="card-carried"></span>
              <span class="mgmt-info" title="Prior-season crop on hand at the start of this season. Sales are picked up from invoices tagged with that crop year and are kept out of farming income. Budget to date follows each line's sale period.">i</span>
              <button class="mgmt-collapse-btn" data-collapse="card-carried" title="${shut ? 'Expand' : 'Collapse'}">${shut ? '▼' : '▲'}</button>
            </div>
          </div>
          <div class="mgmt-card-collapsible" ${shut ? 'hidden' : ''}><div class="mgmt-live-grid mgmt-live-grid--narrow">
            <div class="mgmt-live-main" id="mgmt-carried" style="overflow-x:auto"></div>
            <aside class="mgmt-live-comments" data-live-comments="group-carryover"></aside>
          </div></div>
        </div>`; })()}
      </div>

    </div>
  `;

  // ── Wire events ─────────────────────────────────────────────────────────────
  _sumCtx = { wrap, units: _summaryUnits(farmingRows, farm), invoices, season, farm, hasOther: otherRows.length > 0 };
  _sumOther = null; _sumCarried = null;
  _carried = { el: wrap.querySelector('#mgmt-carried'), rows: carryoverRows, invoices, season, farm, write };
  _renderCarried(_ytdMonthNow(wrap));
  _live = { wrap, rows: farmingRows.filter(_isLivestockRow), invoices, items: liveItems, moves: liveMoves, season, farm, write,
            comments: liveComments, profiles: Object.fromEntries(liveProfiles.map(p => [p.id, p.full_name])),
            costs: costRows, costsReady };
  _renderLivestock(_ytdMonthNow(wrap));
  _renderAllComments(_ytdMonthNow(wrap));
  _otherCtx = { wrap, rows: otherRows, farm, season };
  wrap.querySelectorAll('[data-oi-map]').forEach(b => b.addEventListener('click', () => { const r = otherRows.find(x => x.id === b.dataset.oiMap); if (r) _openOtherMap(r); }));
  _renderOther(_ytdMonthNow(wrap));
  _renderSummary(_ytdMonthNow(wrap));
  wrap.querySelector('[data-carried-add]')?.addEventListener('click', () => _openCarriedLineModal(null));

  wrap.querySelector('#mgmt-load-budget')?.addEventListener('click', () => _openBudgetLoad(farm, season, incomeRows, cropTypeRows));
  wrap.querySelectorAll('.mgmt-add-btn[data-section]').forEach(btn => {
    btn.addEventListener('click', () => _openAddModal(btn.dataset.section, farm, season, container));
  });

  wrap.querySelectorAll('[data-edit-income]').forEach(btn => {
    const id = btn.dataset.editIncome;
    const row = incomeRows.find(r => r.id === id);
    if (row) btn.addEventListener('click', () => _openEditModal(row, farm, season, container));
  });

  wrap.querySelectorAll('[data-delete-income]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this income item and all its crop types?')) return;
      try {
        await dbDelete('mgmt_income', btn.dataset.deleteIncome);
        toast('Deleted', 'success');
      } catch(e) { toast('Delete failed', 'error'); }
    });
  });

  wrap.querySelectorAll('[data-add-crop-type]').forEach(btn => {
    const id = btn.dataset.addCropType;
    const row = incomeRows.find(r => r.id === id);
    if (row) btn.addEventListener('click', () => _isLivestockRow(row)
      ? _openLiveClassModal(null, row, farm, season, liveItems)
      : _openCropTypeModal(null, row, farm, season, container));
  });

  wrap.querySelectorAll('[data-edit-ct]').forEach(btn => {
    const ctId = btn.dataset.editCt;
    const incId = btn.dataset.incomeId;
    const ct  = cropTypeRows.find(c => c.id === ctId);
    const row = incomeRows.find(r => r.id === incId);
    if (ct && row) btn.addEventListener('click', () => _isLivestockRow(row)
      ? _openLiveClassModal(ct, row, farm, season, liveItems)
      : _openCropTypeModal(ct, row, farm, season, container));
  });

  wrap.querySelectorAll('[data-delete-ct]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this crop type?')) return;
      try {
        await dbDelete('mgmt_crop_types', btn.dataset.deleteCt);
        toast('Deleted', 'success');
      } catch(e) { toast('Delete failed', 'error'); }
    });
  });

  // Collapse/expand clicks
  wrap.querySelectorAll('.mgmt-collapse-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const cardId     = btn.dataset.collapse;
      const card       = document.getElementById(cardId);
      if (!card) return;
      const body       = card.querySelector('.mgmt-card-collapsible');
      const isNowCollapsed = !body.hidden;
      body.hidden = isNowCollapsed;
      card.classList.toggle('mgmt-card--collapsed', isNowCollapsed);
      btn.textContent = isNowCollapsed ? '▼' : '▲';
      btn.title       = isNowCollapsed ? 'Expand' : 'Collapse';
      _openCards[cardId] = !isNowCollapsed;
    });
  });
  // Clicking anywhere on a card header (not its buttons) opens/closes it
  wrap.querySelectorAll('.mgmt-card-header').forEach(h => h.addEventListener('click', e => {
    if (e.target.closest('button, a, select, input')) return;
    h.querySelector('.mgmt-collapse-btn')?.click();
  }));

  // Tab clicks
  wrap.querySelectorAll('.mgmt-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const card   = tab.closest('.mgmt-card');
      const tabKey = tab.dataset.tab;
      const incId  = tab.dataset.income;
      card.querySelectorAll('.mgmt-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      card.querySelectorAll('.mgmt-tab-panel').forEach(p => { p.hidden = p.dataset.tab !== tabKey; });
      if (incId) _activeTabs[incId] = tabKey;
      const aside = card.querySelector('[data-live-comments]');
      if (aside) _renderLiveComments({ id: aside.dataset.liveComments }, _getYtdMonth());
      // Render YTD panel on first open
      if (tabKey === 'ytd') {
        const panel = card.querySelector('.mgmt-ytd-panel');
        if (panel && panel.querySelector('.mgmt-ytd-loading')) _renderYtdPanel(panel);
      }
    });
  });

  // ── YTD: wire master month selector ─────────────────────────────────────────
  const ytdSel = wrap.querySelector('#mgmt-ytd-month');
  function _getYtdMonth() {
    return ytdSel ? parseInt(ytdSel.value) : (new Date().getMonth() + 1);
  }

  // Compute YTD budget for a row given a month
  function _ytdBudget(budget, scheduleJson, toMonth) {
    if (!budget) return 0;
    let sched = null;
    try { sched = scheduleJson ? JSON.parse(scheduleJson) : null; } catch(e) {}
    if (!sched || !sched.length) {
      // Even distribution across 12 months; count season months up to toMonth
      const SEASON = [7,8,9,10,11,12,1,2,3,4,5,6];
      const idx = SEASON.indexOf(toMonth);
      return budget * ((idx + 1) / 12);
    }
    // Sum pct for all months ≤ toMonth in the season
    const SEASON = [7,8,9,10,11,12,1,2,3,4,5,6];
    const toIdx  = SEASON.indexOf(toMonth);
    let pctSum = 0;
    for (const entry of sched) {
      if (SEASON.indexOf(entry.month) <= toIdx) pctSum += (entry.pct || 0);
    }
    return budget * (pctSum / 100);
  }

  // Render a YTD panel given the panel element
  function _renderYtdPanel(panel) {
    const toMonth  = _getYtdMonth();
    const budget   = parseFloat(panel.dataset.budget) || 0;
    const actual   = parseFloat(panel.dataset.actual) || 0;
    const schedRaw = panel.dataset.schedule || '';
    let sched = null;
    try { sched = schedRaw ? JSON.parse(schedRaw) : null; } catch(e) {}

    const ytdBud = _ytdBudget(budget, schedRaw, toMonth);
    const ytdVar = actual - ytdBud;
    const pctBehind = ytdBud > 0 ? ((ytdBud - actual) / ytdBud) * 100 : 0;

    const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const SEASON = [7,8,9,10,11,12,1,2,3,4,5,6];
    const toIdx  = SEASON.indexOf(toMonth);

    // Build schedule rows
    let schedRows = '';
    if (!sched || !sched.length) {
      const evenPct = (100/12).toFixed(1);
      schedRows = SEASON.map((m, i) => {
        const isFuture  = i > toIdx;
        const isCurrent = i === toIdx;
        const rowBud    = budget / 12;
        const rowClass  = isFuture ? 'future' : (isCurrent ? 'current' : '');
        return `<tr class="${rowClass}">
          <td>${MONTHS[m-1]}</td>
          <td class="num">${evenPct}%</td>
          <td class="num">${fC(rowBud)}</td>
          <td class="num">${isFuture ? '—' : (m === toMonth ? fC(actual - _ytdBudget(budget, schedRaw, SEASON[i-1]||0)) : '—')}</td>
          <td class="num">${isFuture ? '—' : '—'}</td>
        </tr>`;
      }).join('');
    } else {
      // Map sched by month
      const schedMap = {};
      for (const e of sched) schedMap[e.month] = e.pct;
      schedRows = SEASON.map((m, i) => {
        const pct       = schedMap[m] || 0;
        const isFuture  = i > toIdx;
        const isCurrent = i === toIdx;
        const rowBud    = budget * (pct / 100);
        const rowClass  = isFuture ? 'future' : (isCurrent ? 'current' : '');
        return `<tr class="${rowClass}">
          <td>${MONTHS[m-1]}</td>
          <td class="num">${pct > 0 ? pct + '%' : '—'}</td>
          <td class="num">${pct > 0 ? fC(rowBud) : '—'}</td>
          <td class="num">—</td>
          <td class="num">—</td>
        </tr>`;
      }).join('');
    }

    const noSchedNote = (!sched || !sched.length) ? `
      <div class="mgmt-ytd-no-sched">No payment schedule set — showing even distribution across 12 months. Set a schedule via the commodity edit to track payment timing accurately.</div>` : '';

    panel.innerHTML = `
      ${noSchedNote}
      <div class="mgmt-ytd-kpis">
        <div class="mgmt-ytd-kpi">
          <div class="mgmt-ytd-kpi-label">YTD Budget (to ${MONTHS[toMonth-1]})</div>
          <div class="mgmt-ytd-kpi-val" style="color:var(--mgmt-blue)">${fC(ytdBud)}</div>
        </div>
        <div class="mgmt-ytd-kpi">
          <div class="mgmt-ytd-kpi-label">YTD Received</div>
          <div class="mgmt-ytd-kpi-val" style="color:var(--mgmt-green)">${fC(actual)}</div>
        </div>
        <div class="mgmt-ytd-kpi">
          <div class="mgmt-ytd-kpi-label">YTD Variance</div>
          <div class="mgmt-ytd-kpi-val" style="color:${ytdVar >= 0 ? 'var(--mgmt-green)' : 'var(--mgmt-red)'}">${ytdVar >= 0 ? '+' : ''}${fC(ytdVar)}</div>
        </div>
      </div>
      <table class="mgmt-ytd-table">
        <thead><tr>
          <th>Month</th>
          <th class="num">Sched %</th>
          <th class="num">Budget $</th>
          <th class="num">Received $</th>
          <th class="num">Variance</th>
        </tr></thead>
        <tbody>${schedRows}</tbody>
      </table>`;
  }

  // Update all YTD chips and open YTD panels when month changes
  function _refreshYtd() {
    const toMonth  = _getYtdMonth();
    const MONTHS   = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    wrap.querySelectorAll('.mgmt-ytd-panel').forEach(panel => {
      const budget   = parseFloat(panel.dataset.budget) || 0;
      const actual   = parseFloat(panel.dataset.actual) || 0;
      const schedRaw = panel.dataset.schedule || '';
      const ytdBud   = _ytdBudget(budget, schedRaw, toMonth);
      const pctBehind = ytdBud > 0 ? ((ytdBud - actual) / ytdBud) * 100 : 0;
      // Update chip
      const incId = panel.dataset.ytdIncome;
      const chip  = wrap.querySelector(`.mgmt-ytd-chip[data-ytd-income="${incId}"]`);
      if (chip) {
        let cls = 'no-schedule', label = 'YTD';
        if (budget > 0) {
          if (pctBehind <= 10)      { cls = 'on-track'; label = `YTD ✓`; }
          else if (pctBehind <= 25) { cls = 'behind';   label = `YTD ${pctBehind.toFixed(0)}% behind`; }
          else                      { cls = 'at-risk';  label = `YTD ${pctBehind.toFixed(0)}% behind`; }
        }
        chip.className = `mgmt-ytd-chip ${cls}`;
        chip.textContent = label;
      }
      // Re-render panel if visible
      if (!panel.hidden) _renderYtdPanel(panel);
    });
  }

  if (ytdSel) ytdSel.addEventListener('change', () => { _refreshYtd(); _renderCarried(_getYtdMonth()); _renderLivestock(_getYtdMonth()); _renderAllComments(_getYtdMonth()); _renderOther(_getYtdMonth()); _renderSummary(_getYtdMonth()); });
  // Run once on mount to set initial chip states
  setTimeout(_refreshYtd, 0);
}

// ── Farming income grouped renderer ──────────────────────────────────────────
// Renders each display group: single commodities get one card; grouped commodities
// (e.g. Cotton Lint + Cotton Seed under "Cotton") get a combined card.
function _renderFarmingGroups(farmingRows, invoices, harvestRows, season, farm) {
  const groups = getDisplayGroups(farm?.id);
  const rendered = [];

  for (const entry of groups) {
    if (entry.type === 'single') {
      const matchNames = [entry.commodity.name];
      const rows = farmingRows.filter(r => matchNames.includes(r.name));
      if (!rows.length) continue;
      rendered.push(rows.map(r => _farmingCard(r, invoices, harvestRows, season)).join(''));

    } else {
      const matchNames = getCommodityNamesForGroup(entry.groupName);
      const rows = farmingRows.filter(r => matchNames.includes(r.name));
      if (!rows.length) continue;
      if (rows.length === 1) {
        rendered.push(_farmingCard(rows[0], invoices, harvestRows, season));
      } else {
        rendered.push(_farmingGroupCard(entry.groupName, rows, invoices, harvestRows, season));
      }
    }
  }

  const allHandled = new Set(
    groups.flatMap(e =>
      e.type === 'single'
        ? [e.commodity.name]
        : getCommodityNamesForGroup(e.groupName)
    )
  );
  const unmatched = farmingRows.filter(r => !allHandled.has(r.name));
  if (unmatched.length) {
    rendered.push(unmatched.map(r => _farmingCard(r, invoices, harvestRows, season)).join(''));
  }

  return rendered.join('') || _emptyState('No farming income added yet.', canWrite(), 'farming');
}

// ── Sales pipeline tab builder (shared by _farmingCard and _farmingGroupCard) ──
// rows: array of mgmt_income rows (single-element for a solo card, multiple for group)
// allMatched: array of all matched invoices across all rows
// budgetByRow: array of {name, budgetProd, budgetIncome} per row
function _buildPipelineTab(row, matched, totalBudgetProd, budgetIncome) {
  // Aggregate invoiced qty and value from matched invoices
  const invoicedValue = matched.reduce((s, inv) =>
    s + (parseFloat(inv.gross_amount) || 0) + (parseFloat(inv.total_quality_adj) || 0), 0);
  const invoicedQty = matched.reduce((s, inv) => {
    // Try to sum quantity from batches or line_items
    if (inv.batches) {
      const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
      return s + b.reduce((bs, batch) =>
        bs + (batch.lines || []).filter(l => l.type === 'income').reduce((ls, l) => ls + (parseFloat(l.quantity) || 0), 0), 0);
    }
    return s + (parseFloat(inv.quantity) || 0);
  }, 0);

  const budgetQty = totalBudgetProd;
  const pctInvoiced = budgetQty > 0 ? Math.min(100, (invoicedQty / budgetQty) * 100) : 0;
  const pctUnpriced = 100 - pctInvoiced;
  const isPreHarvest = matched.length === 0;

  // Pipeline bar
  const pipelineBar = `
    <div style="margin:16px 18px 8px">
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--hint);margin-bottom:4px">
        <span>Invoiced</span><span>Unpriced / Outstanding</span>
      </div>
      <div style="height:16px;border-radius:8px;overflow:hidden;background:var(--mgmt-row-alt);display:flex">
        ${pctInvoiced > 0 ? `<div style="width:${pctInvoiced.toFixed(1)}%;background:var(--mgmt-green);transition:width 0.3s"></div>` : ''}
        <div style="flex:1;background:var(--mgmt-unpriced,#e0e0e0)"></div>
      </div>
      <div style="display:flex;gap:16px;margin-top:6px;font-size:12px">
        <span style="color:var(--mgmt-green)">●  ${pctInvoiced.toFixed(0)}% invoiced</span>
        <span style="color:var(--hint)">●  ${pctUnpriced.toFixed(0)}% unpriced</span>
      </div>
    </div>`;

  if (isPreHarvest) {
    return `
      ${pipelineBar}
      <div style="padding:0 18px 12px">
        <div style="background:var(--mgmt-row-alt);border-radius:8px;padding:12px 16px;color:var(--hint);font-size:13px;text-align:center">
          Pre-harvest — no invoices recorded yet
        </div>
        <table class="mgmt-table" style="margin-top:12px">
          <thead><tr>
            <th>Revenue line</th>
            <th class="num">Budget (${row.unit})</th>
            <th class="num">Budget ($)</th>
          </tr></thead>
          <tbody>
            <tr>
              <td>${esc(row.name)}</td>
              <td class="num">${fN(budgetQty, 1)}</td>
              <td class="num" style="color:var(--mgmt-green)">${fC(budgetIncome)}</td>
            </tr>
          </tbody>
        </table>
      </div>`;
  }

  // Build invoice rows
  const invoiceRows = matched.map(inv => {
    const val = (parseFloat(inv.gross_amount) || 0) + (parseFloat(inv.total_quality_adj) || 0);
    const date = inv.invoice_date ? new Date(inv.invoice_date).toLocaleDateString('en-AU', {day:'numeric',month:'short',year:'numeric'}) : '—';
    return `<tr>
      <td>${date}</td>
      <td>${esc(inv.invoice_number || '—')}</td>
      <td class="num" style="color:var(--mgmt-green)">${fC(val)}</td>
    </tr>`;
  }).join('');

  return `
    ${pipelineBar}
    <div style="padding:0 18px 14px">
      <table class="mgmt-table">
        <thead><tr>
          <th>Invoice date</th><th>Reference</th><th class="num">Amount</th>
        </tr></thead>
        <tbody>
          ${invoiceRows}
          <tr class="mgmt-table-total">
            <td colspan="2">Total invoiced</td>
            <td class="num" style="color:var(--mgmt-green)">${fC(invoicedValue)}</td>
          </tr>
          <tr>
            <td colspan="2" style="color:var(--hint)">Outstanding (budget − invoiced)</td>
            <td class="num" style="color:var(--hint)">${fC(budgetIncome - invoicedValue)}</td>
          </tr>
        </tbody>
      </table>
    </div>`;
}

// ── Combined group card (e.g. Cotton Lint + Cotton Seed rolled up as "Cotton") ─
// Single card with Economics, Sales Pipeline, and Crop Types tabs.
// Each revenue line (Lint / Seed) appears as a separate row in Economics.
function _farmingGroupCard(groupName, rows, invoices, harvestRows, season) {
  const gid = `group-${groupName.replace(/\s+/g, '-').toLowerCase()}`;
  return _withComments(_farmingGroupCardInner(groupName, rows, invoices, harvestRows, season), gid);
}
function _farmingGroupCardInner(groupName, rows, invoices, harvestRows, season) {
  const write = canWrite();
  const groupId = `group-${groupName.replace(/\s+/g, '-').toLowerCase()}`;
  const activeTab = _activeTabs[groupId] || 'economics';

  // Per-row calculations
  const memberData = rows.map(row => {
    const totalBudgetProd = (row.cropTypes || []).reduce((s, ct) =>
      s + (ct.budget_production || (ct.area_ha && ct.budget_yield ? ct.area_ha * ct.budget_yield : 0)), 0);
    const totalArea = (row.cropTypes || []).reduce((s, ct) => s + (ct.area_ha || 0), 0);
    const budgetIncome = totalBudgetProd * (row.budget_price || 0);
    const matched = _matchInvoices(invoices, row.name, season);
    const actualIncome = matched.reduce((s, inv) =>
      s + (parseFloat(inv.gross_amount) || 0) + (parseFloat(inv.total_quality_adj) || 0), 0);
    return { row, totalBudgetProd, totalArea, budgetIncome, actualIncome, matched, fc: _rowForecast(row) };
  }).sort((a, b) => b.budgetIncome - a.budgetIncome);   // main product (lint) first
  const totalForecast = memberData.reduce((s, d) => s + d.fc.income, 0);

  const totalBudget  = memberData.reduce((s, d) => s + d.budgetIncome, 0);
  const totalActual  = memberData.reduce((s, d) => s + d.actualIncome, 0);
  const totalVariance = totalActual - totalBudget;
  const totalArea    = memberData.reduce((s, d) => s + d.totalArea, 0);
  const allMatched   = memberData.flatMap(d => d.matched);

  // ── Economics tab: same layout as a single commodity (metrics × Budget/Forecast/Harvested/Invoiced/Variance) ──
  const anyPlan = memberData.some(d => d.fc.anyPlan || d.fc.area > 0);
  const cols = anyPlan ? 6 : 5;
  const vq = (f, b, u) => b ? `<span style="color:${f - b >= 0 ? 'var(--mgmt-green)' : 'var(--mgmt-red)'};font-weight:600">${f - b >= 0 ? '+' : ''}${fN(f - b, 0)}${u ? ' ' + u : ''}</span>` : '—';
  const harvestedFor = d => {
    // Same basis as a single commodity card: harvest records for this commodity
    const recs = (harvestRows || []).filter(h => _norm(h.commodity || '') === _norm(d.row.name));
    const q = recs.reduce((t, h) => t + (parseFloat(h.harvested_qty) || 0), 0);
    return q || null;
  };
  // Area is shared by the members (lint and seed come off the same hectares): show the largest
  const bArea = Math.max(0, ...memberData.map(d => d.totalArea));
  const fArea = Math.max(0, ...memberData.map(d => d.fc.area));
  const actions = d => write ? `<span class="mgmt-inline-actions"><button class="mgmt-row-btn" data-edit-income="${d.row.id}">Edit</button><button class="mgmt-row-btn mgmt-row-btn--red" data-delete-income="${d.row.id}">&times;</button></span>` : '';
  const econTab = `
    <table class="mgmt-table">
      <thead><tr>
        <th>Metric</th><th class="num">Budget</th>${anyPlan ? '<th class="num">Forecast</th>' : ''}<th class="num">Harvested</th><th class="num">Invoiced</th><th class="num">${anyPlan ? 'Forecast vs budget' : 'Variance'}</th>
      </tr></thead>
      <tbody>
        <tr class="mgmt-table-group"><td colspan="${cols}">Production</td></tr>
        ${anyPlan ? `<tr>
          <td class="mgmt-table-label">Area (ha)</td>
          <td class="num">${bArea ? fN(bArea, 0) : '—'}</td><td class="num" style="font-weight:600">${fN(fArea, 0)}</td>
          <td class="num">—</td><td class="num">—</td><td class="num">${vq(fArea, bArea, 'ha')}</td>
        </tr>` : ''}
        ${memberData.map(d => { const h = harvestedFor(d); return `<tr>
          <td class="mgmt-table-label">${esc(d.row.name)} (${d.row.unit})</td>
          <td class="num">${d.totalBudgetProd ? fN(d.totalBudgetProd, 1) : '—'}</td>
          ${anyPlan ? `<td class="num" style="font-weight:600">${fN(d.fc.prod, 1)}</td>` : ''}
          <td class="num" style="${h ? 'font-weight:600' : 'color:var(--hint)'}">${h ? fN(h, 1) : '—'}</td><td class="num" style="color:var(--hint)">—</td>
          <td class="num">${anyPlan ? vq(d.fc.prod, d.totalBudgetProd, d.row.unit) : (h && d.totalBudgetProd ? vq(h, d.totalBudgetProd, d.row.unit) : '—')}</td>
        </tr>`; }).join('')}
        <tr class="mgmt-table-group"><td colspan="${cols}">Revenue</td></tr>
        ${memberData.map(d => `<tr>
          <td class="mgmt-table-label">${esc(d.row.name)} price (/${d.row.unit})</td>
          <td class="num">${d.row.budget_price ? fC(d.row.budget_price, 2) : '—'}</td>
          ${anyPlan ? `<td class="num" style="font-weight:600">${d.fc.price ? fC(d.fc.price, 2) : '—'}${d.fc.priceNote ? `<div class="mgmt-fc-note">${d.fc.priceNote}</div>` : ''}</td>` : ''}
          <td class="num">—</td><td class="num" style="color:var(--hint)">—</td><td class="num">—</td>
        </tr>`).join('')}
        ${memberData.map(d => `<tr>
          <td class="mgmt-table-label">${esc(d.row.name)} income ${actions(d)}</td>
          <td class="num">${fC(d.budgetIncome)}</td>
          ${anyPlan ? `<td class="num">${fC(d.fc.income)}</td>` : ''}
          <td class="num">—</td><td class="num">${fC(d.actualIncome)}</td>
          <td class="num">${anyPlan ? (d.budgetIncome ? _varSpan(d.fc.income - d.budgetIncome) : '—') : (d.budgetIncome ? _varSpan(d.actualIncome - d.budgetIncome) : '—')}</td>
        </tr>`).join('')}
        <tr class="mgmt-table-total">
          <td>Gross income</td>
          <td class="num">${fC(totalBudget)}</td>
          ${anyPlan ? `<td class="num">${fC(totalForecast)}</td>` : ''}
          <td class="num">—</td><td class="num">${fC(totalActual)}</td>
          <td class="num">${anyPlan ? (totalBudget ? _varSpan(totalForecast - totalBudget) : '—') : _varSpan(totalVariance)}</td>
        </tr>
      </tbody>
    </table>
`;

  // ── Sales Pipeline tab: combined view ─────────────────────────────────────
  const totalBudgetProd = memberData.reduce((s, d) => s + d.totalBudgetProd, 0);
  const invoicedValue   = allMatched.reduce((s, inv) =>
    s + (parseFloat(inv.gross_amount) || 0) + (parseFloat(inv.total_quality_adj) || 0), 0);
  const pctInvoiced = totalBudget > 0 ? Math.min(100, (invoicedValue / totalBudget) * 100) : 0;
  const pctUnpriced = 100 - pctInvoiced;
  const isPreHarvest = allMatched.length === 0;

  const pipelineBar = `
    <div style="margin:16px 18px 8px">
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--hint);margin-bottom:4px">
        <span>Invoiced</span><span>Unpriced / Outstanding</span>
      </div>
      <div style="height:16px;border-radius:8px;overflow:hidden;background:var(--mgmt-row-alt);display:flex">
        ${pctInvoiced > 0 ? `<div style="width:${pctInvoiced.toFixed(1)}%;background:var(--mgmt-green);transition:width 0.3s"></div>` : ''}
        <div style="flex:1;background:var(--mgmt-unpriced,#e0e0e0)"></div>
      </div>
      <div style="display:flex;gap:16px;margin-top:6px;font-size:12px">
        <span style="color:var(--mgmt-green)">●  ${pctInvoiced.toFixed(0)}% invoiced</span>
        <span style="color:var(--hint)">●  ${pctUnpriced.toFixed(0)}% unpriced</span>
      </div>
    </div>`;

  const pipelineTab = isPreHarvest ? `
    ${pipelineBar}
    <div style="padding:0 18px 12px">
      <div style="background:var(--mgmt-row-alt);border-radius:8px;padding:12px 16px;color:var(--hint);font-size:13px;text-align:center">
        Pre-harvest — no invoices recorded yet
      </div>
      <table class="mgmt-table" style="margin-top:12px">
        <thead><tr>
          <th>Revenue line</th><th class="num">Budget production</th><th class="num">Budget ($)</th>
        </tr></thead>
        <tbody>
          ${memberData.map(d => `<tr>
            <td>${esc(d.row.name)}</td>
            <td class="num">${fN(d.totalBudgetProd, 0)} ${d.row.unit}</td>
            <td class="num" style="color:var(--mgmt-green)">${fC(d.budgetIncome)}</td>
          </tr>`).join('')}
          <tr class="mgmt-table-total">
            <td colspan="2">Total</td>
            <td class="num" style="color:var(--mgmt-green)">${fC(totalBudget)}</td>
          </tr>
        </tbody>
      </table>
    </div>` : `
    ${pipelineBar}
    <div style="padding:0 18px 14px">
      <table class="mgmt-table">
        <thead><tr><th>Invoice date</th><th>Reference</th><th>Commodity</th><th class="num">Amount</th></tr></thead>
        <tbody>
          ${allMatched.map(inv => {
            const val = (parseFloat(inv.gross_amount) || 0) + (parseFloat(inv.total_quality_adj) || 0);
            const date = inv.invoice_date ? new Date(inv.invoice_date).toLocaleDateString('en-AU', {day:'numeric',month:'short',year:'numeric'}) : '—';
            const comm = (() => {
              if (inv.batches) {
                const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
                return b.flatMap(x => x.lines||[]).find(l => l.type==='income' && l.description)?.description || '';
              }
              return (inv.line_items||[])[0]?.commodity || '';
            })();
            return `<tr>
              <td>${date}</td>
              <td>${esc(inv.invoice_number || '—')}</td>
              <td>${esc(comm)}</td>
              <td class="num" style="color:var(--mgmt-green)">${fC(val)}</td>
            </tr>`;
          }).join('')}
          <tr class="mgmt-table-total">
            <td colspan="3">Total invoiced</td>
            <td class="num" style="color:var(--mgmt-green)">${fC(invoicedValue)}</td>
          </tr>
          <tr>
            <td colspan="3" style="color:var(--hint)">Outstanding (budget − invoiced)</td>
            <td class="num" style="color:var(--hint)">${fC(totalBudget - invoicedValue)}</td>
          </tr>
        </tbody>
      </table>
    </div>`;

  // ── Crop Types tab: combined across all member rows ────────────────────────
  const allCropTypes = memberData.flatMap(d => (d.row.cropTypes || []).map(ct => ({...ct, _rowName: d.row.name, _budgetPrice: d.row.budget_price, _unit: d.row.unit})));
  const ctTotalArea  = allCropTypes.reduce((s, ct) => s + (ct.area_ha || 0), 0);

  const cropTypesTab = `
    <table class="mgmt-table">
      <thead><tr>
        <th>Crop Type</th>
        <th class="num">Budget area (ha)</th>
        <th class="num">Budget yield</th>
        <th class="num">Budget production</th>
        <th class="num">Budget income ($)</th>
        ${write ? '<th></th>' : ''}
      </tr></thead>
      <tbody>
        ${allCropTypes.length ? allCropTypes.map(ct => {
          const prod = ct.budget_production || (ct.area_ha && ct.budget_yield ? ct.area_ha * ct.budget_yield : null);
          const inc  = prod && ct._budgetPrice ? prod * ct._budgetPrice : null;
          return `<tr>
            <td style="font-weight:600">${esc(ct.crop_type)}<span style="font-size:11px;color:var(--hint);font-weight:400;margin-left:6px">${ct._rowName}</span></td>
            <td class="num">${fN(ct.area_ha, 1)}</td>
            <td class="num">${fN(ct.budget_yield, 2)} ${ct._unit}/ha</td>
            <td class="num">${fN(prod, 1)} ${ct._unit}</td>
            <td class="num" style="color:var(--mgmt-green)">${fC(inc)}</td>
            ${write ? `<td class="num actions">
              <button class="mgmt-row-btn" data-edit-ct="${ct.id}" data-income-id="${ct.income_id}">Edit</button>
              <button class="mgmt-row-btn mgmt-row-btn--red" data-delete-ct="${ct.id}">&times;</button>
            </td>` : ''}
          </tr>`;
        }).join('') : `<tr><td colspan="${write ? 6 : 5}" style="color:var(--hint);padding:16px;text-align:center">No crop types added yet.</td></tr>`}
        ${allCropTypes.length ? `
        <tr class="mgmt-table-total">
          <td>Total</td>
          <td class="num">${fN(ctTotalArea, 1)} ha</td>
          <td class="num">—</td>
          <td class="num">—</td>
          <td class="num" style="color:var(--mgmt-green)">${fC(totalBudget)}</td>
          ${write ? '<td></td>' : ''}
        </tr>` : ''}
      </tbody>
    </table>
    ${write ? `<div style="padding:10px 18px 14px;display:flex;gap:8px;flex-wrap:wrap">
      ${rows.map(r => `<button class="mgmt-add-btn mgmt-add-btn--sm" data-add-crop-type="${r.id}">+ Add Crop Type (${r.name})</button>`).join('')}
    </div>` : ''}`;

  const headerSub = [
    totalArea ? `${fN(totalArea, 0)} ha` : '',
    rows.map(r => r.name).join(' + '),
  ].filter(Boolean).join(' · ');

  const isCollapsed = !_openCards[groupId];

  return `
    <div class="mgmt-card mgmt-card--group ${isCollapsed ? 'mgmt-card--collapsed' : ''}" id="${groupId}">
      <div class="mgmt-card-header">
        <div>
          <div class="mgmt-card-title">${esc(groupName)}</div>
          ${headerSub ? `<div class="mgmt-card-sub">${headerSub}</div>` : ''}
        </div>
        <div class="mgmt-lastc" data-lastc="${groupId}"></div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="mgmt-pill" data-pill="${groupId}"></span>
          ${anyPlan ? `<span class="mgmt-info" title="${esc(_FC_NOTE)}">i</span>` : ''}
          <button class="mgmt-collapse-btn" data-collapse="${groupId}" title="${isCollapsed ? 'Expand' : 'Collapse'}">${isCollapsed ? '▼' : '▲'}</button>
        </div>
      </div>
      <div class="mgmt-card-collapsible" ${isCollapsed ? 'hidden' : ''}>
      <div class="mgmt-tabs">
        <div class="mgmt-tab ${activeTab==='economics' ? 'active' : ''}" data-tab="economics" data-income="${groupId}">Economics</div>
        <div class="mgmt-tab ${activeTab==='pipeline'  ? 'active' : ''}" data-tab="pipeline"  data-income="${groupId}">Sales Pipeline</div>
        <div class="mgmt-tab ${activeTab==='croptypes' ? 'active' : ''}" data-tab="croptypes" data-income="${groupId}">Crop Types</div>
        <div class="mgmt-tab ${activeTab==='ytd'       ? 'active' : ''}" data-tab="ytd"       data-income="${groupId}">YTD Budget vs Actual</div>
      </div>
      <div class="mgmt-tab-panel" data-tab="economics" ${activeTab!=='economics' ? 'hidden' : ''}>${econTab}</div>
      <div class="mgmt-tab-panel" data-tab="pipeline"  ${activeTab!=='pipeline'  ? 'hidden' : ''}>${pipelineTab}</div>
      <div class="mgmt-tab-panel" data-tab="croptypes" ${activeTab!=='croptypes' ? 'hidden' : ''}>${cropTypesTab}</div>
      <div class="mgmt-tab-panel mgmt-ytd-panel" data-tab="ytd" data-ytd-income="${groupId}" data-budget="${totalBudget}" data-schedule="" data-actual="${totalActual}" ${activeTab!=='ytd' ? 'hidden' : ''}>
        <div class="mgmt-ytd-loading">Loading YTD…</div>
      </div>
      </div>
    </div>`;
}

// ── Farming income card ───────────────────────────────────────────────────────
function _farmingCard(row, invoices, harvestRows, season) {
  if (_isLivestockRow(row)) return _livestockCard(row, invoices, season);
  return _withComments(_farmingCardInner(row, invoices, harvestRows, season), row.id);
}
// Wrap a card's tabs and panels in the two-column layout with a comments panel on the right
const _FC_NOTE = "Forecast area = planted ha plus any of the plan not yet planted (plan ha where nothing is planted), less area taken out; permanent stands included. Yield is the latest Monthly Report reforecast where set, otherwise budget. Price: contracted volume at the average contract price, the rest at the 30-day average market price (budget price where there's no market price).";
function _withComments(html, id) {
  const open = '<div class="mgmt-card-collapsible"';
  const i = html.indexOf(open);
  if (i < 0) return html;
  const j = html.indexOf('>', i) + 1;
  const end = html.lastIndexOf('</div>', html.lastIndexOf('</div>') - 1);   // closes .mgmt-card-collapsible
  return html.slice(0, i).replace('class="mgmt-card ', 'class="mgmt-card mgmt-card--live ')
    + html.slice(i, j) + `<div class="mgmt-live-grid"><div class="mgmt-live-main">` + html.slice(j, end)
    + `</div><aside class="mgmt-live-comments" data-live-comments="${id}"></aside></div>` + html.slice(end);
}
function _farmingCardInner(row, invoices, harvestRows, season) {
  const write    = canWrite();
  const activeTab = _activeTabs[row.id] || 'economics';

  // Commodity-level aggregates
  const totalBudgetProd = row.cropTypes.reduce((s, ct) => {
    return s + (ct.budget_production || (ct.area_ha && ct.budget_yield ? ct.area_ha * ct.budget_yield : 0));
  }, 0);
  const totalArea = row.cropTypes.reduce((s, ct) => s + (ct.area_ha || 0), 0);
  const budgetIncome = totalBudgetProd * (row.budget_price || 0);

  // Harvested tonnes — sum all crop types for this commodity/season
  const harvestForComm = (harvestRows || []).filter(h =>
    h.commodity.trim().toLowerCase() === row.name.trim().toLowerCase()
  );
  const totalHarvestedQty = harvestForComm.reduce((s, h) => s + (parseFloat(h.harvested_qty) || 0), 0);
  const harvestUnit = harvestForComm[0]?.unit || row.unit || 't';
  const hasHarvest = totalHarvestedQty > 0;

  // Invoiced actuals
  const matched = _matchInvoices(invoices, row.name, season);
  const invoicedQty   = matched.reduce((s, inv) => s + (parseFloat(inv.total_qty) || 0), 0);
  const actualIncome  = matched.reduce((s, inv) => s + (parseFloat(inv.gross_amount) || 0) + (parseFloat(inv.total_quality_adj) || 0), 0);
  const avgRealisedPrice = invoicedQty > 0 ? actualIncome / invoicedQty : null;

  const incomeVariance = budgetIncome ? actualIncome - budgetIncome : null;
  const prodVariance   = totalBudgetProd && hasHarvest ? totalHarvestedQty - totalBudgetProd : null;
  const F = _rowForecast(row);
  const hasPlan = F.area > 0 || F.anyPlan;

  const headerSub = [
    totalArea ? `${fN(totalArea, 0)} ha total` : '',
    row.budget_price ? `${fC(row.budget_price, 2)}/${row.unit}` : '',
    totalBudgetProd ? `${fN(totalBudgetProd, 0)} ${row.unit} budgeted` : '',
  ].filter(Boolean).join(' · ');

  // ── Economics tab — 3 columns: Budget | Harvested | Invoiced ───────────────
  const econTab = `
    <table class="mgmt-table">
      <thead><tr>
        <th>Metric</th><th class="num">Budget</th>${hasPlan ? '<th class="num">Forecast</th>' : ''}<th class="num">Harvested</th><th class="num">Invoiced</th><th class="num">${hasPlan ? 'Forecast vs budget' : 'Variance'}</th>
      </tr></thead>
      <tbody>
        <tr class="mgmt-table-group"><td colspan="${hasPlan ? 6 : 5}">Production</td></tr>
        ${hasPlan ? `<tr>
          <td class="mgmt-table-label">Area (ha)</td>
          <td class="num">${totalArea ? fN(totalArea, 0) : '—'}</td>
          <td class="num" style="font-weight:600">${fN(F.area, 0)}</td>
          <td class="num">—</td><td class="num">—</td>
          <td class="num">${totalArea ? `<span style="color:${F.area - totalArea >= 0 ? 'var(--mgmt-green)' : 'var(--mgmt-red)'};font-weight:600">${F.area - totalArea >= 0 ? '+' : ''}${fN(F.area - totalArea, 0)} ha</span>` : '—'}</td>
        </tr>` : ''}
        <tr>
          <td class="mgmt-table-label">Total production (${row.unit})</td>
          <td class="num">${totalBudgetProd ? fN(totalBudgetProd, 1) : '—'}</td>
          ${hasPlan ? `<td class="num" style="font-weight:600">${fN(F.prod, 1)}</td>` : ''}
          <td class="num" style="${hasHarvest ? 'font-weight:600' : 'color:var(--hint)'}">${hasHarvest ? fN(totalHarvestedQty, 1)+' '+harvestUnit : '—'}</td>
          <td class="num" style="color:var(--hint)">${invoicedQty ? fN(invoicedQty, 1)+' '+row.unit : '—'}</td>
          <td class="num">${hasPlan ? (totalBudgetProd ? `<span style="color:${F.prod - totalBudgetProd >= 0 ? 'var(--mgmt-green)' : 'var(--mgmt-red)'};font-weight:600">${F.prod - totalBudgetProd >= 0 ? '+' : ''}${fN(F.prod - totalBudgetProd, 0)} ${row.unit}</span>` : '—') : (prodVariance != null ? _varSpan(prodVariance) : '—')}</td>
        </tr>
        <tr class="mgmt-table-group"><td colspan="${hasPlan ? 6 : 5}">Revenue</td></tr>
        <tr>
          <td class="mgmt-table-label">Price (/${row.unit})</td>
          <td class="num">${fC(row.budget_price, 2)}</td>
          ${hasPlan ? `<td class="num" style="font-weight:600">${fC(F.price, 2)}${F.priceNote ? `<div class="mgmt-fc-note">${F.priceNote}</div>` : ''}</td>` : ''}
          <td class="num">—</td>
          <td class="num" style="color:var(--hint)">${avgRealisedPrice ? fC(avgRealisedPrice, 2)+' avg realised' : '—'}</td>
          <td class="num">—</td>
        </tr>
        <tr class="mgmt-table-total">
          <td>Gross income</td>
          <td class="num">${fC(budgetIncome)}</td>
          ${hasPlan ? `<td class="num">${fC(F.income)}</td>` : ''}
          <td class="num">—</td>
          <td class="num">${fC(actualIncome)}</td>
          <td class="num">${hasPlan ? (budgetIncome ? _varSpan(F.income - budgetIncome) : '—') : (incomeVariance != null ? _varSpan(incomeVariance) : '—')}</td>
        </tr>
      </tbody>
    </table>
`;

  // ── Sales Pipeline tab ─────────────────────────────────────────────────────
  const pipelineTab = _buildPipelineTab(row, matched, totalBudgetProd, budgetIncome);

  // ── Crop Types tab — includes harvested qty per crop type ──────────────────
  const cropTypesTab = `
    <table class="mgmt-table">
      <thead><tr>
        <th>Crop Type</th>
        <th class="num">Budget area (ha)</th>
        <th class="num">Budget yield (${row.unit}/ha)</th>
        <th class="num">Budget (${row.unit})</th>
        <th class="num">Forecast ha</th>
        <th class="num">Δ ha</th>
        <th class="num">Forecast (${row.unit})</th>
        <th class="num">Harvested (${harvestUnit})</th>
        <th class="num">Budget income ($)</th>
        ${write ? '<th></th>' : ''}
      </tr></thead>
      <tbody>
        ${row.cropTypes.length ? row.cropTypes.map(ct => {
          const cf = _ctForecast(ct);
          const prod = ct.budget_production || (ct.area_ha && ct.budget_yield ? ct.area_ha * ct.budget_yield : null);
          const inc  = prod && row.budget_price ? prod * row.budget_price : null;
          const hr   = harvestForComm.find(h => h.crop_type.trim().toLowerCase() === ct.crop_type.trim().toLowerCase());
          const harvestedQty = hr ? parseFloat(hr.harvested_qty) : null;
          return `<tr>
            <td style="font-weight:600">${esc(ct.crop_type)}</td>
            <td class="num">${fN(ct.area_ha, 1)}</td>
            <td class="num">${fN(ct.budget_yield, 2)}</td>
            <td class="num">${fN(prod, 1)}</td>
            <td class="num" style="font-weight:600">${cf.area ? fN(cf.area, 0) : '—'}${cf.paddocks ? `<div style="font-size:10px;color:var(--hint);font-weight:400">${cf.paddocks} paddock${cf.paddocks === 1 ? '' : 's'}${cf.planted ? ` · ${fN(cf.planted, 0)} planted` : ''}</div>` : ''}</td>
            <td class="num">${ct.area_ha ? `<span style="color:${cf.area - ct.area_ha >= 0 ? 'var(--mgmt-green)' : 'var(--mgmt-red)'}">${cf.area - ct.area_ha >= 0 ? '+' : ''}${fN(cf.area - ct.area_ha, 0)}</span>` : '—'}</td>
            <td class="num">${cf.prod ? fN(cf.prod, 1) : '—'}</td>
            <td class="num" style="${harvestedQty != null ? 'font-weight:600' : 'color:var(--hint)'}">${harvestedQty != null ? fN(harvestedQty, 1) : '—'}</td>
            <td class="num" style="color:var(--mgmt-green)">${fC(inc)}</td>
            ${write ? `<td class="num actions">
              <button class="mgmt-row-btn" data-edit-ct="${ct.id}" data-income-id="${row.id}">Edit</button>
              <button class="mgmt-row-btn mgmt-row-btn--red" data-delete-ct="${ct.id}">&times;</button>
            </td>` : ''}
          </tr>`;
        }).join('') : `<tr><td colspan="${write ? 10 : 9}" style="color:var(--hint);padding:16px;text-align:center">No crop types added — click below to add.</td></tr>`}
        ${row.cropTypes.length ? `
        <tr class="mgmt-table-total">
          <td>Total</td>
          <td class="num">${fN(totalArea, 1)}</td>
          <td class="num">—</td>
          <td class="num">${fN(totalBudgetProd, 1)}</td>
          <td class="num">${fN(F.area, 0)}</td>
          <td class="num">${totalArea ? `${F.area - totalArea >= 0 ? '+' : ''}${fN(F.area - totalArea, 0)}` : '—'}</td>
          <td class="num">${fN(F.prod, 1)}</td>
          <td class="num" style="${hasHarvest ? 'font-weight:600' : ''}">${hasHarvest ? fN(totalHarvestedQty, 1) : '—'}</td>
          <td class="num" style="color:var(--mgmt-green)">${fC(budgetIncome)}</td>
          ${write ? '<td></td>' : ''}
        </tr>` : ''}
      </tbody>
    </table>
    ${write ? `<div style="padding:10px 18px 14px">
      <button class="mgmt-add-btn mgmt-add-btn--sm" data-add-crop-type="${row.id}">+ Add Crop Type</button>
    </div>` : ''}`;

  const cardCollapsed = !_openCards[`card-${row.id}`];

  return `
    <div class="mgmt-card ${cardCollapsed ? 'mgmt-card--collapsed' : ''}" id="card-${row.id}">
      <div class="mgmt-card-header">
        <div>
          <div class="mgmt-card-title">${esc(row.name)}</div>
          ${headerSub ? `<div class="mgmt-card-sub">${headerSub}</div>` : ''}
        </div>
        <div class="mgmt-lastc" data-lastc="${row.id}"></div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="mgmt-pill" data-pill="card-${row.id}"></span>
          ${hasPlan ? `<span class="mgmt-info" title="${esc(_FC_NOTE)}">i</span>` : ''}
          ${write ? `
            <button class="mgmt-icon-btn" data-edit-income="${row.id}" title="Edit commodity">Edit</button>
            <button class="mgmt-icon-btn mgmt-icon-btn--red" data-delete-income="${row.id}" title="Delete">&times;</button>
          ` : ''}
          <button class="mgmt-collapse-btn" data-collapse="card-${row.id}" title="${cardCollapsed ? 'Expand' : 'Collapse'}">${cardCollapsed ? '▼' : '▲'}</button>
        </div>
      </div>
      <div class="mgmt-card-collapsible" ${cardCollapsed ? 'hidden' : ''}>
      <div class="mgmt-tabs">
        <div class="mgmt-tab ${activeTab==='economics'  ? 'active' : ''}" data-tab="economics"  data-income="${row.id}">Economics</div>
        <div class="mgmt-tab ${activeTab==='pipeline'   ? 'active' : ''}" data-tab="pipeline"   data-income="${row.id}">Sales Pipeline</div>
        <div class="mgmt-tab ${activeTab==='croptypes'  ? 'active' : ''}" data-tab="croptypes"  data-income="${row.id}">Crop Types</div>
        <div class="mgmt-tab ${activeTab==='ytd'        ? 'active' : ''}" data-tab="ytd"        data-income="${row.id}">YTD Budget vs Actual</div>
      </div>
      <div class="mgmt-tab-panel" data-tab="economics" ${activeTab!=='economics' ? 'hidden' : ''}>${econTab}</div>
      <div class="mgmt-tab-panel" data-tab="pipeline"  ${activeTab!=='pipeline'  ? 'hidden' : ''}>${pipelineTab}</div>
      <div class="mgmt-tab-panel" data-tab="croptypes" ${activeTab!=='croptypes' ? 'hidden' : ''}>${cropTypesTab}</div>
      <div class="mgmt-tab-panel mgmt-ytd-panel" data-tab="ytd" data-ytd-income="${row.id}" data-budget="${budgetIncome}" data-schedule="${esc(JSON.stringify(row.payment_schedule||null))}" data-actual="${actualIncome}" ${activeTab!=='ytd' ? 'hidden' : ''}>
        <div class="mgmt-ytd-loading">Loading YTD…</div>
      </div>
      </div>
    </div>`;
}

// ── Other income table ────────────────────────────────────────────────────────
function _otherTable(rows, write) {
  const total = rows.reduce((s, r) => s + (r.budget_amount || 0), 0);
  const sched = r => {
    let sc = r.payment_schedule; if (typeof sc === 'string') { try { sc = JSON.parse(sc); } catch { sc = null; } }
    if (sc?.length) { const ms = sc.map(x => x.month); return ms.length > 2 ? `${monthName(ms[0]).slice(0, 3)}–${monthName(ms[ms.length - 1]).slice(0, 3)}` : ms.map(m => monthName(m).slice(0, 3)).join(', '); }
    return r.expected_month ? monthName(r.expected_month) : 'Spread';
  };
  const shut = !_openCards['card-other'];
  return `
    <div class="mgmt-card mgmt-card--live ${shut ? 'mgmt-card--collapsed' : ''}" id="card-other">
      <div class="mgmt-card-header">
        <div><div class="mgmt-card-title">Other income</div><div class="mgmt-card-sub">${esc(rows.map(r => r.name).join(' · '))}</div></div>
        <div class="mgmt-lastc" data-lastc="group-other"></div>
        <div class="mgmt-card-actions">
          <span class="mgmt-pill" data-pill="card-other"></span>
          <span class="mgmt-info" title="YTD actual is each line's mapped Xero income account on the Profit &amp; Loss (accrual, ex-GST) from the start of the farm's financial year to the end of the selected month. Click an actual to see the Xero transactions behind it.">i</span>
          <button class="mgmt-collapse-btn" data-collapse="card-other" title="${shut ? 'Expand' : 'Collapse'}">${shut ? '▼' : '▲'}</button>
        </div>
      </div>
      <div class="mgmt-card-collapsible" ${shut ? 'hidden' : ''}>
      <div class="mgmt-live-grid mgmt-live-grid--narrow"><div class="mgmt-live-main" style="overflow-x:auto">
      <table class="mgmt-table mgmt-oi-table">
        <thead><tr>
          <th>Item</th>
          <th class="num">Budget (year)</th>
          <th>Timing</th>
          <th class="num">YTD budget</th>
          <th class="num">YTD actual (Xero)</th>
          <th class="num">Variance</th>
          <th>Xero account</th>
          ${write ? '<th></th>' : ''}
        </tr></thead>
        <tbody>
          ${rows.map(r => `<tr>
            <td style="font-weight:600">${esc(r.name)}</td>
            <td class="num">${fC(r.budget_amount)}</td>
            <td style="color:var(--hint);font-size:11px">${esc(sched(r))}</td>
            <td class="num" data-oi-ytdb="${r.id}">—</td>
            <td class="num" data-oi-act="${r.id}">${r.xero_account_id ? '<span class="mgmt-oi-wait">…</span>' : '—'}</td>
            <td class="num" data-oi-var="${r.id}">—</td>
            <td style="font-size:11px">${r.xero_account_id ? esc(_accName(r.xero_account_name) || 'Mapped') : '<span style="color:var(--hint)">Not mapped</span>'}${write ? ` <button class="mgmt-row-btn" data-oi-map="${r.id}">${r.xero_account_id ? 'Change' : 'Map'}</button>` : ''}</td>
            ${write ? `<td class="actions">
              <button class="mgmt-row-btn" data-edit-income="${r.id}">Edit</button>
              <button class="mgmt-row-btn mgmt-row-btn--red" data-delete-income="${r.id}">&times;</button>
            </td>` : ''}
          </tr>`).join('')}
          <tr class="mgmt-table-total">
            <td>Total other income</td>
            <td class="num">${fC(total)}</td>
            <td></td>
            <td class="num" data-oi-ytdb="total">—</td>
            <td class="num" data-oi-act="total">—</td>
            <td class="num" data-oi-var="total">—</td>
            <td colspan="${write ? 2 : 1}"></td>
          </tr>
        </tbody>
      </table>
      <div class="mgmt-live-note" data-oi-note hidden></div>
    </div><aside class="mgmt-live-comments" data-live-comments="group-other"></aside></div></div>
    </div>`;
}

// ── Income summary (top of the report) ───────────────────────────────────────
// One row per commodity card, then farming subtotal, other income, total revenue and
// carried over (below the line). Budget / forecast / YTD budget / YTD actual / variances.
// Also fills each card header's variance pill and latest-comment line.
let _sumCtx = null, _sumOther = null, _sumCarried = null;
function _summaryUnits(farmingRows, farm) {
  const units = [], done = new Set();
  const add = (name, rows, cardId, ckey) => { rows.forEach(r => done.add(r.id)); units.push({ name, rows, cardId, ckey }); };
  getDisplayGroups(farm?.id).forEach(e => {
    if (e.type === 'single') {
      farmingRows.filter(r => r.name === e.commodity.name && !done.has(r.id)).forEach(r => add(r.name, [r], `card-${r.id}`, r.id));
    } else {
      const names = getCommodityNamesForGroup(e.groupName);
      const rows = farmingRows.filter(r => names.includes(r.name) && !done.has(r.id));
      if (rows.length === 1) add(rows[0].name, rows, `card-${rows[0].id}`, rows[0].id);
      else if (rows.length) { const gid = `group-${e.groupName.replace(/\s+/g, '-').toLowerCase()}`; add(e.groupName, rows, gid, gid); }
    }
  });
  farmingRows.filter(r => !done.has(r.id)).forEach(r => add(r.name, [r], `card-${r.id}`, r.id));
  return units;
}
function _schedShare(row, toMonth) {
  let sc = row.payment_schedule; if (typeof sc === 'string') { try { sc = JSON.parse(sc); } catch { sc = null; } }
  if (!sc?.length) return null;
  const toIdx = _SEASON_MONTHS.indexOf(toMonth);
  return sc.filter(x => _SEASON_MONTHS.indexOf(x.month) <= toIdx).reduce((t, x) => t + _num(x.pct), 0) / 100;
}
function _unitFigures(u, toMonth) {
  const c = _sumCtx;
  const [, end] = _seasonWindow(c.season, toMonth);
  if (u.rows.length === 1 && _isLivestockRow(u.rows[0])) {
    const r = u.rows[0];
    const budget = _liveBudget(r).dollars;
    let act = null;
    if (_live?.items) { const A = _liveActuals(_live, r, toMonth); act = Object.values(A.byMob).reduce((t, m) => t + m.dollars, 0) + A.un.dollars; }
    return { budget, forecast: budget, ytdBud: _liveBudget(r, toMonth).dollars, ytdAct: act };
  }
  let budget = 0, forecast = 0, anyPlan = false, ytdBud = null, ytdAct = 0;
  u.rows.forEach(r => {
    const prod = r.cropTypes.reduce((t, ct) => t + (ct.budget_production || (ct.area_ha && ct.budget_yield ? ct.area_ha * ct.budget_yield : 0)), 0);
    const b = prod * _num(r.budget_price);
    budget += b;
    const f = _rowForecast(r); if (f.anyPlan) anyPlan = true; forecast += f.anyPlan ? f.income : b;
    const sh = _schedShare(r, toMonth); if (sh != null) ytdBud = (ytdBud || 0) + b * sh;
    ytdAct += _matchInvoices(c.invoices, r.name, c.season).filter(i => (i.invoice_date || '').slice(0, 10) <= end)
      .reduce((t, i) => t + _num(i.gross_amount) + _num(i.total_quality_adj), 0);
  });
  return { budget, forecast: anyPlan ? forecast : null, ytdBud, ytdAct };
}
function _renderSummary(toMonth) {
  const c = _sumCtx; if (!c?.wrap?.isConnected) return;
  const box = c.wrap.querySelector('#mgmt-summary'); if (!box) return;
  const mon = _MONTHS[toMonth - 1];
  const money = v => v == null ? '<span class="mgmt-dim">—</span>' : fC(v);
  const vr = v => v == null || Math.round(v) === 0 ? '<span class="mgmt-dim">—</span>' : _varSpan(Math.round(v));
  const comments = key => _commentsFor(key);
  const cIcon = key => { const n = comments(key).length; return n ? `<span class="mgmt-sum-c" title="${n} comment${n === 1 ? '' : 's'}">${n}</span>` : ''; };
  const pill = (id, txt, v) => { const el = c.wrap.querySelector(`[data-pill="${id}"]`); if (!el) return;
    el.className = `mgmt-pill ${v == null || Math.round(v) === 0 ? '' : v > 0 ? 'mgmt-pill--up' : 'mgmt-pill--down'}`;
    el.textContent = txt; el.hidden = !txt; };
  const sgn = v => `${v >= 0 ? '+' : '−'}${fC(Math.abs(Math.round(v)))}`;
  // latest comment line on each card header
  c.wrap.querySelectorAll('[data-lastc]').forEach(el => {
    const cs = comments(el.dataset.lastc);
    if (!cs.length) { el.innerHTML = '<span class="mgmt-dim">No comments yet</span>'; return; }
    const x = cs[0], who = _live?.profiles?.[x.created_by] || 'Unknown user';
    const tag = x.month ? `${_MONTHS[parseInt(x.month.slice(5)) - 1]} ${x.month.slice(2, 4)}` : '';
    const where = _commentTab(x) !== 'economics' ? `${_TAB_LABEL[_commentTab(x)] || _commentTab(x)} · ` : '';
    el.innerHTML = `${esc(where)}<b>${esc(who)}</b>${tag ? ` · ${tag}` : ''}: ${esc(x.comment.split('\n')[0])}`;
    el.title = x.comment;
  });

  const rows = [];
  const tot = { budget: 0, forecast: 0, ytdBud: 0, ytdAct: 0, anyYtdBud: false, vari: 0, anyVar: false };
  c.units.forEach(u => {
    const f = _unitFigures(u, toMonth);
    const fc = f.forecast ?? f.budget;
    tot.budget += f.budget; tot.forecast += fc;
    if (f.ytdBud != null) { tot.ytdBud += f.ytdBud; tot.anyYtdBud = true; }
    tot.ytdAct += f.ytdAct || 0;
    const ytdVar = f.ytdBud != null && f.ytdAct != null ? f.ytdAct - f.ytdBud : null;
    if (ytdVar != null) { tot.vari += ytdVar; tot.anyVar = true; }
    rows.push(`<tr data-go="${u.cardId}"><td>${esc(u.name)}</td><td class="num">${money(f.budget)}</td><td class="num">${money(f.forecast)}</td><td class="num">${f.forecast != null ? vr(f.forecast - f.budget) : '<span class="mgmt-dim">—</span>'}</td>
      <td class="num">${money(f.ytdBud)}</td><td class="num">${money(f.ytdAct)}</td><td class="num">${vr(ytdVar)}</td><td class="mgmt-sum-cc">${cIcon(u.ckey)}</td></tr>`);
    // card pill: YTD variance once there are sales, otherwise forecast vs budget
    if (f.ytdAct && ytdVar != null) pill(u.cardId, `${sgn(ytdVar)} YTD`, ytdVar);
    else if (f.forecast != null) pill(u.cardId, `${sgn(f.forecast - f.budget)} forecast`, f.forecast - f.budget);
    else pill(u.cardId, `${fC(f.budget)} budget`, null);
  });
  const farm = { ...tot };
  const totalRow = (label, t, cls) => `<tr class="${cls}"><td>${label}</td><td class="num">${fC(t.budget)}</td><td class="num">${fC(t.forecast)}</td><td class="num">${vr(t.forecast - t.budget)}</td>
    <td class="num">${t.anyYtdBud ? fC(t.ytdBud) : '<span class="mgmt-dim">—</span>'}</td><td class="num">${fC(t.ytdAct)}</td><td class="num">${t.anyVar ? vr(t.vari) : '<span class="mgmt-dim">—</span>'}</td><td></td></tr>`;
  if (c.units.length) rows.push(totalRow('Farming income', farm, 'mgmt-table-total'));
  const O = _sumOther;
  if (c.hasOther && O) {
    const act = O.pending ? '<span class="mgmt-dim">…</span>' : O.act == null ? '<span class="mgmt-dim">—</span>' : fC(O.act);
    const v = O.act != null ? O.act - O.ytdBudMapped : null;
    rows.push(`<tr data-go="card-other"><td>Other income</td><td class="num">${fC(O.budget)}</td><td class="num">${fC(O.budget)}</td><td class="num"><span class="mgmt-dim">—</span></td>
      <td class="num">${fC(O.ytdBud)}</td><td class="num">${act}</td><td class="num">${v != null && O.mapped < O.lines ? `<span title="Lines mapped to Xero only (${O.mapped} of ${O.lines})">${vr(v)}*</span>` : vr(v)}</td><td class="mgmt-sum-cc">${cIcon('group-other')}</td></tr>`);
    tot.budget += O.budget; tot.forecast += O.budget; tot.ytdBud += O.ytdBud; tot.anyYtdBud = true; tot.ytdAct += O.act || 0;
    if (v != null) { tot.vari += v; tot.anyVar = true; }
    pill('card-other', v != null ? `${sgn(v)} YTD` : `${fC(O.budget)} budget`, v);
    rows.push(totalRow('Total revenue', tot, 'mgmt-table-total mgmt-sum-grand'));
  }
  const K = _sumCarried;
  if (K) {
    rows.push(`<tr class="mgmt-sum-sep"><td colspan="8">Below the line</td></tr>`);
    rows.push(`<tr data-go="card-carried"><td>Carried over</td><td class="num">${fC(K.budget)}</td><td class="num"><span class="mgmt-dim">—</span></td><td class="num"><span class="mgmt-dim">—</span></td>
      <td class="num">${fC(K.btd)}</td><td class="num">${fC(K.sales)}</td><td class="num">${vr(K.vari)}</td><td class="mgmt-sum-cc">${cIcon('group-carryover')}</td></tr>`);
    pill('card-carried', K.vari != null ? `${sgn(K.vari)} YTD` : `${fC(K.budget)} budget`, K.vari);
  }
  box.innerHTML = rows.length ? `<table class="mgmt-table mgmt-sum-table">
    <thead><tr><th>Commodity</th><th class="num">Budget</th><th class="num">Forecast</th><th class="num">Forecast vs budget</th><th class="num">Budget to ${mon}</th><th class="num">Actual to ${mon}</th><th class="num">Variance to ${mon}</th><th></th></tr></thead>
    <tbody>${rows.join('')}</tbody></table>` : '<div class="mgmt-empty"><div class="mgmt-empty-msg">No income added yet.</div></div>';
  const hint = c.wrap.querySelector('#mgmt-sum-hint'); if (hint) hint.textContent = 'Click a row to open its detail';
  box.querySelectorAll('tr[data-go]').forEach(tr => tr.addEventListener('click', () => {
    const card = c.wrap.querySelector(`#${CSS.escape(tr.dataset.go)}`); if (!card) return;
    if (card.classList.contains('mgmt-card--collapsed')) card.querySelector('.mgmt-collapse-btn')?.click();
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

// ── Cattle costs: lines mapped to Xero accounts, budget vs Xero P&L, gross margin ─────────
// Xero account name without its code ("308.001 · Animal Health" → "Animal Health")
const _accName = n => String(n || '').replace(/^[\w.\-]+\s+·\s+/, '');
function _costLines(row) { return (_live?.costs || []).filter(c => c.income_id === row.id); }
function _costShareTo(c, toMonth) {
  const sh = _schedShare(c, toMonth);            // month-by-month budget (from the budget sheet)
  if (sh != null) return sh;
  const ms = _salePeriod(c);
  const toIdx = _SEASON_MONTHS.indexOf(toMonth);
  if (!ms.length) return (toIdx + 1) / 12;                       // no period: even across the season
  return ms.filter(m => _SEASON_MONTHS.indexOf(m) <= toIdx).length / ms.length;
}
async function _xeroPL(farmId, from, to) {
  const key = `${farmId}|${from}|${to}`;
  if (_xeroIncomeCache[key]) return _xeroIncomeCache[key];
  let res;
  try { res = await (await apiFetch(`/api/xero-income?farm_id=${encodeURIComponent(farmId)}&from=${from}&to=${to}`)).json(); }
  catch (e) { res = { ok: false, error: e.message }; }
  if (res.ok) _xeroIncomeCache[key] = res;
  return res;
}
async function _renderCattleCosts(row, card, toMonth, S) {
  const L = _live;
  const box = card.querySelector('[data-live-panel="costs"]'); if (!box) return;
  const gmBody = card.querySelector(`[data-gm="${row.id}"]`);
  const mon = _MONTHS[toMonth - 1];
  if (!L.costsReady) { box.innerHTML = `<div class="mgmt-empty"><div class="mgmt-empty-msg">Run migration 044 in Supabase to turn on cattle costs.</div></div>`; return; }
  const lines = _costLines(row);
  const write = L.write;
  const head = `<thead><tr><th>Cost line</th><th>Xero account</th><th class="num">Budget (year)</th><th class="num">Budget to ${mon}</th><th class="num">Actual to ${mon}</th><th class="num">Variance</th>${write ? '<th></th>' : ''}</tr></thead>`;
  const tools = write ? `<div class="mgmt-cost-tools">
      <button class="mgmt-add-btn mgmt-add-btn--sm" data-cost-add="${row.id}">+ Add cost line</button>
      ${lines.length ? '' : `<button class="mgmt-add-btn mgmt-add-btn--sm mgmt-add-btn--ghost" data-cost-setup="${row.id}">Set up from Xero</button>`}
    </div>` : '';
  if (!lines.length) {
    box.innerHTML = `<div class="mgmt-empty"><div class="mgmt-empty-msg">No cattle cost lines yet. “Set up from Xero” adds one line per livestock expense account (animal health, mustering, cartage, commission, selling costs, fodder and agistment, livestock labour and insurance, cattle purchases); then add budgets.</div></div>${tools}`;
    _wireCostButtons(box, row);
    return;
  }
  const bud = c => _num(c.budget_amount), btd = c => bud(c) * _costShareTo(c, toMonth);
  const rowsHtml = (actOf) => lines.map(c => {
    const a = actOf(c);
    return `<tr>
      <td style="font-weight:600">${esc(c.name)}${(() => { let sc = c.payment_schedule; if (typeof sc === 'string') { try { sc = JSON.parse(sc); } catch { sc = null; } }
        const ms = sc?.length ? sc.map(x => x.month) : _salePeriod(c); return ms.length ? `<div class="mgmt-co-sub">${ms.length > 3 ? `${_MONTHS[ms[0] - 1]}–${_MONTHS[ms[ms.length - 1] - 1]}` : ms.map(m => _MONTHS[m - 1]).join(', ')}</div>` : ''; })()}</td>
      <td style="font-size:11px;color:var(--hint)">${c.xero_account_id ? esc(_accName(c.xero_account_name) || 'Mapped') : '<span style="color:var(--mgmt-amber)">Not mapped</span>'}</td>
      <td class="num">${c.budget_amount != null ? fC(bud(c)) : '—'}</td>
      <td class="num">${c.budget_amount != null ? fC(btd(c)) : '—'}</td>
      <td class="num" data-cost-act="${c.id}">${a}</td>
      <td class="num" data-cost-var="${c.id}">—</td>
      ${write ? `<td class="actions" style="white-space:nowrap"><button class="mgmt-row-btn" data-cost-edit="${c.id}">Edit</button><button class="mgmt-row-btn mgmt-row-btn--red" data-cost-del="${c.id}" title="Delete line">&times;</button></td>` : ''}
    </tr>`;
  }).join('');
  const totB = lines.reduce((t, c) => t + bud(c), 0), totT = lines.reduce((t, c) => t + btd(c), 0);
  box.innerHTML = `<table class="mgmt-table mgmt-cost-table">${head}<tbody>
      ${rowsHtml(c => c.xero_account_id ? '<span class="mgmt-dim">…</span>' : '—')}
      <tr class="mgmt-table-total"><td colspan="2">Direct costs</td><td class="num">${fC(totB)}</td><td class="num">${fC(totT)}</td><td class="num" data-cost-act="total">…</td><td class="num" data-cost-var="total">—</td>${write ? '<td></td>' : ''}</tr>
    </tbody></table>
    <div class="mgmt-live-note" data-cost-note>Actuals are each line's Xero account on the Profit &amp; Loss (accrual, ex-GST) ${S.start.split('-').reverse().join('/')} – ${S.end.split('-').reverse().join('/')}, the same window as cattle sales. Selling costs taken off kill sheets and sale invoices are included. Variance is budget less actual (green = under budget). Click an actual to see the Xero transactions.</div>
    ${tools}`;
  _wireCostButtons(box, row);

  const mapped = lines.filter(c => c.xero_account_id);
  const res = mapped.length ? await _xeroPL(L.farm.id, S.start, S.end) : { ok: true, accounts: [] };
  if (!card.isConnected || _ytdMonthNow(L.wrap) !== toMonth) return;   // superseded by a redraw
  const cell = (k, id) => box.querySelector(`[data-cost-${k}="${id}"]`);
  if (!res.ok) {
    mapped.forEach(c => { const el = cell('act', c.id); if (el) el.innerHTML = '<span style="color:var(--mgmt-red);font-size:11px">Xero unavailable</span>'; });
    const n = box.querySelector('[data-cost-note]'); if (n) n.innerHTML = `Couldn't read Xero: ${esc(res.error || 'unknown error')}. Check the Xero connection in Farm Settings.`;
    const t = cell('act', 'total'); if (t) t.textContent = '—';
    if (gmBody) gmBody.innerHTML = '';
    return;
  }
  let totA = 0, totTm = 0;
  const actBy = {};
  lines.forEach(c => {
    if (!c.xero_account_id) return;
    const a = res.accounts.filter(x => x.accountID === c.xero_account_id).reduce((t, x) => t + _num(x.amount), 0);
    actBy[c.id] = a;
    totA += a; totTm += btd(c);
    const el = cell('act', c.id);
    if (el) { el.innerHTML = `<button class="mgmt-oi-act" title="Show Xero transactions">${fC(a)}</button>`;
      el.querySelector('button').addEventListener('click', () => _openXeroDrill({ name: c.name, accountId: c.xero_account_id, accountName: c.xero_account_name, farmId: L.farm.id, from: S.start, to: S.end, plAmt: a, side: 'expense' })); }
    const v = cell('var', c.id); if (v && c.budget_amount != null) v.innerHTML = _varSpan(Math.round(btd(c) - a));
  });
  const ta = cell('act', 'total'); if (ta) ta.textContent = fC(totA);
  const tv = cell('var', 'total'); if (tv) tv.innerHTML = _varSpan(Math.round(totTm - totA)) + (mapped.length < lines.length ? '<span title="Mapped lines only">*</span>' : '');

  // Gross margin rows on the Economics tab
  if (gmBody) {
    const gmY = S.budY.dollars - totB, gmT = S.budT.dollars - totT, gmA = S.act.dollars - totA;
    const per = (v, n) => n ? fC(v / n) : '—';
    // Unmapped lines have no Xero actual, so they're left out of the variances (marked *)
    const star = mapped.length < lines.length ? `<span title="Variance covers the ${mapped.length} of ${lines.length} cost lines mapped to Xero">*</span>` : '';
    // Economics shows the cost total only; the Costs tab has the lines
    gmBody.innerHTML = `
      <tr><td class="mgmt-table-label">Less direct costs <span class="mgmt-dim" style="font-size:10px">(see Costs tab)</span></td><td class="num">${fC(totB)}</td><td class="num">${fC(totT)}</td><td class="num" style="font-weight:600">${fC(totA)}</td><td class="num">${_varSpan(Math.round(totTm - totA))}${star}</td></tr>
      <tr class="mgmt-table-total"><td>Gross margin</td><td class="num">${fC(gmY)}</td><td class="num">${fC(gmT)}</td><td class="num">${fC(gmA)}</td><td class="num">${_varSpan(Math.round((S.act.dollars - S.budT.dollars) + (totTm - totA)))}${star}</td></tr>
      <tr><td class="mgmt-table-label">Gross margin $/hd sold</td><td class="num">${per(gmY, S.budY.head)}</td><td class="num">${per(gmT, S.budT.head)}</td><td class="num" style="font-weight:600">${per(gmA, S.act.head)}</td><td class="num">—</td></tr>`;
  }
}
function _wireCostButtons(box, row) {
  box.querySelectorAll('[data-cost-add]').forEach(b => b.addEventListener('click', () => _openCostModal(row, null)));
  box.querySelectorAll('[data-cost-edit]').forEach(b => b.addEventListener('click', () => {
    const c = _costLines(row).find(x => x.id === b.dataset.costEdit); if (c) _openCostModal(row, c);
  }));
  box.querySelectorAll('[data-cost-del]').forEach(b => b.addEventListener('click', async () => {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Delete?'; setTimeout(() => { b.dataset.armed = ''; b.innerHTML = '&times;'; }, 3000); return; }
    try { await dbDelete('mgmt_costs', b.dataset.costDel); toast('Cost line deleted', 'success'); } catch (e) { toast('Delete failed', 'error'); }
  }));
  box.querySelectorAll('[data-cost-setup]').forEach(b => b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Reading Xero…';
    try {
      const d = await (await apiFetch(`/.netlify/functions/xero-accounts?farm_id=${encodeURIComponent(_live.farm.id)}`)).json();
      if (!d.ok) throw new Error(d.error || 'Could not read Xero accounts');
      const picks = (d.accounts || []).filter(a => a.Status !== 'ARCHIVED' && /EXPENSE|DIRECTCOSTS|OVERHEADS/i.test(a.Type || '')
        && /livestock|cattle|animal health|mustering|fodder|agistment/i.test(a.Name || '')
        && !/stock|inventory|biological|sales/i.test((a.Name || '').replace(/livestock/ig, '')));
      if (!picks.length) throw new Error('No livestock expense accounts found in Xero. Add lines yourself.');
      const nice = n => n.replace(/^Livestock\s+/i, '').replace(/^\w/, ch => ch.toUpperCase());
      await dbInsert('mgmt_costs', picks.map((a, i) => ({
        farm_id: _live.farm.id, season: _live.season, income_id: row.id, name: nice(a.Name),
        xero_account_id: a.AccountID, xero_account_name: `${a.Code ? a.Code + ' · ' : ''}${a.Name}`, sort_order: i,
        created_by: getSession()?.user?.id || null,
      })));
      toast(`Added ${picks.length} cost lines from Xero. Add budgets with Edit.`, 'success');
    } catch (e) { toast(e.message, 'error'); b.disabled = false; b.textContent = 'Set up from Xero'; }
  }));
}
async function _openCostModal(row, c) {
  const L = _live;
  const monthOpts = sel => `<option value="">${sel === 'to' ? 'Same month' : 'Even across the year'}</option>` + _SEASON_MONTHS.map(m => `<option value="${m}">${_MONTHS[m - 1]}</option>`).join('');
  openModal({
    title: c ? `Edit ${esc(c.name)}` : 'Add cattle cost line', wide: true,
    bodyHTML: `
      <div class="form-group"><label class="form-label">Cost line</label><input class="form-input" id="mc-name" value="${esc(c?.name || '')}" placeholder="Animal health"></div>
      <div class="form-group"><label class="form-label">Xero account</label><select class="form-input" id="mc-acc"><option value="">Loading Xero accounts…</option></select></div>
      <div class="form-group"><label class="form-label">From budget upload (optional)</label><select class="form-input" id="mc-bud"><option value="">Loading budget…</option></select>
        <p class="form-helper">Picks the budget amount from a line of your uploaded budget.</p></div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px">
        <div class="form-group"><label class="form-label">Budget for the year ($, ex GST)</label><input class="form-input" id="mc-amt" type="number" step="any" min="0" value="${c?.budget_amount ?? ''}"></div>
        <div class="form-group"><label class="form-label">Spend from</label><select class="form-input" id="mc-from">${monthOpts('from')}</select></div>
        <div class="form-group"><label class="form-label">Spend to</label><select class="form-input" id="mc-to">${monthOpts('to')}</select></div>
      </div>
      <p class="form-helper" id="mc-note"></p>
      ${(() => { let sc = c?.payment_schedule; if (typeof sc === 'string') { try { sc = JSON.parse(sc); } catch { sc = null; } }
        return sc?.length ? `<label style="display:flex;gap:8px;align-items:center;font-size:12px"><input type="checkbox" id="mc-keep" checked> Keep the month-by-month budget: ${sc.map(x => `${_MONTHS[x.month - 1]} ${Math.round(x.pct)}%`).join(', ')}</label>` : ''; })()}`,
    confirmLabel: 'Save',
    onMounted: async (ov) => {
      const q = id => ov.querySelector(id);
      if (c?.expected_month) q('#mc-from').value = c.expected_month;
      if (c?.expected_month_to && c.expected_month_to !== c.expected_month) q('#mc-to').value = c.expected_month_to;
      const note = () => {
        const ms = _salePeriod({ expected_month: parseInt(q('#mc-from').value) || null, expected_month_to: parseInt(q('#mc-to').value) || null });
        const amt = parseFloat(q('#mc-amt').value);
        q('#mc-note').textContent = !ms.length ? `Budget spread evenly across the 12 months${amt > 0 ? `: ${fC(amt / 12)} a month` : ''}.`
          : ms.length === 1 ? `All budgeted in ${_MONTHS[ms[0] - 1]}.` : `Budget spread evenly over ${ms.length} months (${_MONTHS[ms[0] - 1]}–${_MONTHS[ms[ms.length - 1] - 1]})${amt > 0 ? `: ${fC(amt / ms.length)} a month` : ''}.`;
      };
      ['#mc-from', '#mc-to', '#mc-amt'].forEach(id => q(id).addEventListener('input', note)); note();
      try {
        const d = await (await apiFetch(`/.netlify/functions/xero-accounts?farm_id=${encodeURIComponent(L.farm.id)}`)).json();
        if (!d.ok) throw new Error(d.error);
        const live = (d.accounts || []).filter(a => a.Status !== 'ARCHIVED');
        const exp = live.filter(a => /EXPENSE|DIRECTCOSTS|OVERHEADS/i.test(a.Type || ''));
        const isLs = a => /livestock|cattle|animal health|mustering|fodder|agistment/i.test(a.Name || '');
        const opt = a => `<option value="${esc(a.AccountID)}" data-name="${esc(`${a.Code ? a.Code + ' · ' : ''}${a.Name}`)}" ${a.AccountID === c?.xero_account_id ? 'selected' : ''}>${esc(a.Code ? a.Code + ' · ' : '')}${esc(a.Name)}</option>`;
        q('#mc-acc').innerHTML = `<option value="">— Not mapped —</option><optgroup label="Livestock accounts">${exp.filter(isLs).map(opt).join('')}</optgroup><optgroup label="Other expense accounts">${exp.filter(a => !isLs(a)).map(opt).join('')}</optgroup>`;
        q('#mc-acc').addEventListener('change', () => { if (!q('#mc-name').value.trim()) q('#mc-name').value = (q('#mc-acc').selectedOptions[0]?.dataset.name || '').replace(/^[\d.\-]+ · /, '').replace(/^Livestock\s+/i, ''); });
      } catch (e) { q('#mc-acc').innerHTML = `<option value="${esc(c?.xero_account_id || '')}">${esc(c?.xero_account_name || 'Xero unavailable')}</option>`; }
      try {
        const bl = await dbSelect('budget_costs', `farm_id=eq.${L.farm.id}&financial_year=eq.${encodeURIComponent(L.season)}&select=description,enterprise,category,budget_amount&order=enterprise,description`);
        const ls = bl.filter(b => /cattle|livestock|beef|herd|breed/i.test(`${b.enterprise || ''} ${b.description || ''}`));
        const list = ls.length ? ls : bl;
        q('#mc-bud').innerHTML = list.length ? `<option value="">—</option>` + list.map((b, i) => `<option value="${i}">${esc(b.enterprise ? b.enterprise + ' · ' : '')}${esc(b.description || '')} — ${fC(_num(b.budget_amount))}</option>`).join('')
          : '<option value="">No budget upload for this season</option>';
        q('#mc-bud').addEventListener('change', () => { const b = list[parseInt(q('#mc-bud').value)]; if (b) { q('#mc-amt').value = Math.round(_num(b.budget_amount)); if (!q('#mc-name').value.trim()) q('#mc-name').value = b.description || ''; note(); } });
      } catch { q('#mc-bud').innerHTML = '<option value="">Budget upload unavailable</option>'; }
    },
    onConfirm: async (ov) => {
      const q = id => ov.querySelector(id);
      const name = q('#mc-name').value.trim(); if (!name) throw new Error('Enter a name for the cost line');
      const acc = q('#mc-acc').value || null;
      const a = parseInt(q('#mc-from').value) || null, b = parseInt(q('#mc-to').value) || null;
      const amt = parseFloat(q('#mc-amt').value);
      const payload = { name, xero_account_id: acc, xero_account_name: acc ? (q('#mc-acc').selectedOptions[0]?.dataset.name || c?.xero_account_name || null) : null,
        budget_amount: isNaN(amt) ? null : amt, expected_month: a, expected_month_to: a && b && b !== a ? b : null, updated_at: new Date().toISOString() };
      if (q('#mc-keep') && !q('#mc-keep').checked) payload.payment_schedule = null;   // switch back to an even / from–to spread
      if (c) await dbUpdate('mgmt_costs', c.id, payload);
      else await dbInsert('mgmt_costs', { ...payload, farm_id: L.farm.id, season: L.season, income_id: row.id, sort_order: _costLines(row).length, created_by: getSession()?.user?.id || null });
      toast('Saved', 'success');
    },
  });
}
// Xero transactions behind a P&L figure (income or expense account)
async function _openXeroDrill({ name, accountId, accountName, farmId, from, to, plAmt = null, side = 'income' }) {
  const fmtD = d => new Date(d + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
  openModal({
    title: `${esc(name)} — Xero transactions`, wide: true, showCancel: true,
    bodyHTML: `<div style="font-size:12px;color:var(--hint);margin-bottom:8px">${esc(accountName || '')} · ${fmtD(from)} to ${fmtD(to)}</div><div id="oi-drill">Loading from Xero…</div>`,
    onMounted: async (ov) => {
      const box = ov.querySelector('#oi-drill');
      try {
        const d = await (await apiFetch(`/.netlify/functions/xero-account-txns?farm_id=${encodeURIComponent(farmId)}&account_id=${encodeURIComponent(accountId)}&from=${from}&to=${to}&side=${side}`)).json();
        if (!d.ok) { box.textContent = `Couldn't read Xero: ${d.error || 'unknown error'}`; return; }
        const t = d.transactions || [];
        const TYPES = { ACCREC: 'Sales invoice', BILL: 'Bill', CREDIT: 'Credit note', BILLCREDIT: 'Supplier credit', RECEIVE: 'Received', SPEND: 'Spent', JOURNAL: 'Journal' };
        if (!t.length) { box.innerHTML = `<div style="color:var(--hint)">Xero returned no transactions on this account in the period${plAmt ? `, though the P&amp;L shows ${fC(plAmt)}. It may be posted another way (e.g. an overpayment or prepayment); check the account in Xero` : ''}.</div>`; return; }
        const sum = t.reduce((a, x) => a + _num(x.amount), 0);
        box.innerHTML = `<table class="mgmt-table"><thead><tr><th>Date</th><th>Type</th><th>Contact</th><th>Reference</th><th>Description</th><th class="num">Amount (ex GST)</th></tr></thead><tbody>
          ${t.map(x => `<tr><td>${fmtD(x.date)}</td><td>${TYPES[x.type] || esc(x.type)}</td><td>${esc(x.contact)}</td><td>${esc(x.reference)}</td><td style="font-size:11px;color:var(--hint)">${esc(x.description)}</td><td class="num">${fC(x.amount)}</td></tr>`).join('')}
          <tr class="mgmt-table-total"><td colspan="5">Total</td><td class="num">${fC(sum)}</td></tr>
          ${plAmt != null && Math.abs(plAmt - sum) >= 1 ? `<tr><td colspan="5" style="color:var(--hint)">Profit &amp; Loss figure (difference ${fC(plAmt - sum)} posted another way, e.g. an overpayment)</td><td class="num">${fC(plAmt)}</td></tr>` : ''}</tbody></table>`;
      } catch (e) { box.textContent = `Couldn't read Xero: ${e.message}`; }
    },
  });
}

// ── Other income: YTD budget + Xero actuals ──────────────────────────────────
// Financial-year window for the selected month, from the farm's year start (Blackbull: October)
function _fyWindow(farm, season, toMonth) {
  const ysm = parseInt(farm?.settings?.yearStartMonth || 7);
  const y = parseInt(String(season).slice(0, 4));
  const endYear = toMonth >= ysm ? y : y + 1;
  const last = new Date(Date.UTC(endYear, toMonth, 0)).getUTCDate();
  const order = Array.from({ length: 12 }, (_, i) => ((ysm - 1 + i) % 12) + 1);
  return { from: `${y}-${String(ysm).padStart(2, '0')}-01`, to: `${endYear}-${String(toMonth).padStart(2, '0')}-${String(last).padStart(2, '0')}`, order };
}
function _otherYtdBudget(r, order, toMonth) {
  const budget = _num(r.budget_amount); if (!budget) return 0;
  const toIdx = order.indexOf(toMonth);
  let sc = r.payment_schedule; if (typeof sc === 'string') { try { sc = JSON.parse(sc); } catch { sc = null; } }
  if (sc?.length) return budget * sc.filter(x => order.indexOf(x.month) <= toIdx).reduce((t, x) => t + _num(x.pct), 0) / 100;
  if (r.expected_month) return order.indexOf(r.expected_month) <= toIdx ? budget : 0;
  return budget * (toIdx + 1) / 12;
}
let _otherCtx = null;
const _xeroIncomeCache = {};
async function _renderOther(toMonth) {
  const c = _otherCtx; if (!c || !c.wrap) return;
  const { from, to, order } = _fyWindow(c.farm, c.season, toMonth);
  const cell = (k, id) => c.wrap.querySelector(`[data-oi-${k}="${id}"]`);
  let tb = 0;
  c.rows.forEach(r => { const v = _otherYtdBudget(r, order, toMonth); tb += v; const el = cell('ytdb', r.id); if (el) el.textContent = fC(v); });
  const tEl = cell('ytdb', 'total'); if (tEl) tEl.textContent = fC(tb);
  const mapped = c.rows.filter(r => r.xero_account_id);
  _sumOther = { budget: c.rows.reduce((t, r) => t + _num(r.budget_amount), 0), ytdBud: tb, act: null, ytdBudMapped: null, mapped: mapped.length, lines: c.rows.length, pending: mapped.length > 0 };
  _renderSummary(toMonth);
  if (!mapped.length) return;
  const key = `${c.farm.id}|${from}|${to}`;
  let res = _xeroIncomeCache[key];
  if (!res) {
    mapped.forEach(r => { const el = cell('act', r.id); if (el) el.innerHTML = '<span class="mgmt-oi-wait">…</span>'; });
    try {
      const resp = await apiFetch(`/api/xero-income?farm_id=${encodeURIComponent(c.farm.id)}&from=${from}&to=${to}`);
      res = await resp.json();
    } catch (e) { res = { ok: false, error: e.message }; }
    if (res.ok) _xeroIncomeCache[key] = res;
  }
  if (_otherCtx !== c || _ytdMonthNow(c.wrap) !== toMonth) return;   // superseded
  if (!res.ok) {
    _sumOther.pending = false; _sumOther.error = true; _renderSummary(toMonth);
    mapped.forEach(r => { const el = cell('act', r.id); if (el) el.innerHTML = '<span style="color:var(--red);font-size:11px">Xero unavailable</span>'; });
    const n = c.wrap.querySelector('[data-oi-note]'); if (n) n.hidden = false; if (n) n.innerHTML = `Couldn't read Xero: ${esc(res.error || 'unknown error')}. Check the Xero connection in Farm Settings.`;
    return;
  }
  let ta = 0, tbm = 0;
  mapped.forEach(r => {
    const amt = res.accounts.filter(a => a.accountID === r.xero_account_id).reduce((t, a) => t + _num(a.amount), 0);
    const yb = _otherYtdBudget(r, order, toMonth);
    ta += amt; tbm += yb;
    const el = cell('act', r.id);
    if (el) {
      el.innerHTML = `<button class="mgmt-oi-act" data-oi-drill="${r.id}" title="Show Xero transactions">${fC(amt)}</button>`;
      el.querySelector('button').addEventListener('click', () => _openOtherDrill(r, from, to, amt));
    }
    const v = cell('var', r.id); if (v) v.innerHTML = _varSpan(Math.round(amt - yb));
  });
  const ta1 = cell('act', 'total'); if (ta1) ta1.textContent = fC(ta);
  Object.assign(_sumOther, { act: ta, ytdBudMapped: tbm, pending: false });
  _renderSummary(toMonth);
  const tv = cell('var', 'total'); if (tv) tv.innerHTML = mapped.length === c.rows.length ? _varSpan(Math.round(ta - tbm)) : `${_varSpan(Math.round(ta - tbm))}<div class="mgmt-fc-note">mapped lines only</div>`;
}
function _openOtherDrill(r, from, to, plAmt = null) {
  return _openXeroDrill({ name: r.name, accountId: r.xero_account_id, accountName: r.xero_account_name, farmId: _otherCtx.farm.id, from, to, plAmt, side: 'income' });
}
async function _openOtherMap(r) {
  const c = _otherCtx;
  openModal({
    title: `Xero account for ${esc(r.name)}`,
    bodyHTML: `<div id="oi-map">Loading Xero accounts…</div>`,
    confirmLabel: 'Save',
    onMounted: async (ov) => {
      const box = ov.querySelector('#oi-map');
      try {
        const resp = await apiFetch(`/.netlify/functions/xero-accounts?farm_id=${encodeURIComponent(c.farm.id)}`);
        const d = await resp.json();
        if (!d.ok) { box.textContent = `Couldn't load Xero accounts: ${d.error || 'unknown error'}. Check the Xero connection in Farm Settings.`; return; }
        const inc = (d.accounts || []).filter(a => a.Status !== 'ARCHIVED' && /REVENUE|SALES|OTHERINCOME/i.test(a.Type || ''));
        const rest = (d.accounts || []).filter(a => a.Status !== 'ARCHIVED' && !inc.includes(a));
        const opt = a => `<option value="${esc(a.AccountID)}" data-name="${esc(a.Name)}" ${a.AccountID === r.xero_account_id ? 'selected' : ''}>${esc(a.Code ? a.Code + ' · ' : '')}${esc(a.Name)}</option>`;
        box.innerHTML = `<div class="form-group"><label class="form-label">Xero account</label>
          <select class="form-input" id="oi-acc"><option value="">— Not mapped —</option>
            <optgroup label="Income accounts">${inc.map(opt).join('')}</optgroup>
            <optgroup label="Other accounts">${rest.map(opt).join('')}</optgroup></select>
          <p class="form-helper">This account's Profit &amp; Loss amount becomes the YTD actual for ${esc(r.name)}.</p></div>`;
      } catch (e) { box.textContent = `Couldn't load Xero accounts: ${e.message}`; }
    },
    onConfirm: async (ov) => {
      const sel = ov.querySelector('#oi-acc');
      if (!sel) throw new Error('Accounts not loaded');
      const id = sel.value || null;
      const name = id ? sel.selectedOptions[0]?.dataset.name || null : null;
      try { await dbUpdate('mgmt_income', r.id, { xero_account_id: id, xero_account_name: name }); }
      catch (e) { throw new Error(/xero_account/.test(e.message) ? 'Run migration 042 in Supabase first' : 'Save failed'); }
      toast('Saved', 'success');
    },
  });
}

// ── Carryover income card ─────────────────────────────────────────────────────
function _carryoverCard(row, invoices, season) {
  const write = canWrite();
  const activeTab = _activeTabs[row.id] || 'items';

  const totalUnits = row.cropTypes.reduce((s, ct) => s + (ct.budget_units || 0), 0);
  const totalIncome = row.cropTypes.reduce((s, ct) => {
    const price = ct.price_override ?? row.budget_price ?? 0;
    return s + (ct.budget_units || 0) * price;
  }, 0);

  const headerSub = [
    totalUnits ? `${fN(totalUnits, 1)} ${row.unit}` : '',
    totalIncome ? fC(totalIncome) : '',
  ].filter(Boolean).join(' · ');

  const lotsTab = `
    <table class="mgmt-table">
      <thead><tr>
        <th>Item / Description</th>
        <th class="num">Units (${row.unit})</th>
        <th class="num">Price (/${row.unit})</th>
        <th class="num">Income ($)</th>
        <th>Expected</th>
        ${write ? '<th></th>' : ''}
      </tr></thead>
      <tbody>
        ${row.cropTypes.length ? row.cropTypes.map(ct => {
          const price = ct.price_override ?? row.budget_price ?? null;
          const inc   = ct.budget_units && price ? ct.budget_units * price : null;
          return `<tr>
            <td style="font-weight:600">${esc(ct.crop_type)}</td>
            <td class="num">${fN(ct.budget_units, 1)}</td>
            <td class="num">${price ? fC(price, 2) : '—'}</td>
            <td class="num" style="color:var(--mgmt-amber)">${fC(inc)}</td>
            <td>${ct.expected_month ? monthName(ct.expected_month) : '—'}</td>
            ${write ? `<td class="actions">
              <button class="mgmt-row-btn" data-edit-ct="${ct.id}" data-income-id="${row.id}">Edit</button>
              <button class="mgmt-row-btn mgmt-row-btn--red" data-delete-ct="${ct.id}">&times;</button>
            </td>` : ''}
          </tr>`;
        }).join('') : `<tr><td colspan="${write ? 6 : 5}" style="color:var(--hint);padding:16px;text-align:center">No items added yet.</td></tr>`}
        ${row.cropTypes.length ? `
        <tr class="mgmt-table-total">
          <td>Total</td>
          <td class="num">${fN(totalUnits, 1)}</td>
          <td class="num">—</td>
          <td class="num" style="color:var(--mgmt-amber)">${fC(totalIncome)}</td>
          <td colspan="${write ? 2 : 1}"></td>
        </tr>` : ''}
      </tbody>
    </table>
    ${write ? `<div style="padding:10px 18px 14px">
      <button class="mgmt-add-btn mgmt-add-btn--sm mgmt-add-btn--amber" data-add-crop-type="${row.id}">+ Add Item</button>
    </div>` : ''}`;

  return `
    <div class="mgmt-card mgmt-card--carryover" id="card-${row.id}">
      <div class="mgmt-card-header">
        <div>
          <div class="mgmt-card-title">${esc(row.name)}</div>
          ${headerSub ? `<div class="mgmt-card-sub">${headerSub}</div>` : ''}
        </div>
        <div class="mgmt-lastc" data-lastc="${row.id}"></div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="mgmt-badge mgmt-badge-carryover">${fC(totalIncome)} budgeted</span>
          ${write ? `
            <button class="mgmt-icon-btn" data-edit-income="${row.id}" title="Edit">Edit</button>
            <button class="mgmt-icon-btn mgmt-icon-btn--red" data-delete-income="${row.id}" title="Delete">&times;</button>
          ` : ''}
        </div>
      </div>
      <div class="mgmt-tab-panel" data-tab="items">${lotsTab}</div>
    </div>`;
}

// ── Carried Over Income ───────────────────────────────────────────────────────
// One table, one line per crop type carried in from an earlier crop year.
// Storage: mgmt_income (section 'carryover', one per commodity) → mgmt_crop_types lines
// (crop_type, crop_year, budget_units, price_override, expected_month).
// Sales: invoice sale lines whose crop_year is the line's crop year, dated in this season
// up to the YTD month. Matched on crop type name first, then on the crop type's commodity.
// Seed transfers and expense-only batches are never counted as sales.

const _MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const _norm = s => String(s || '').trim().toLowerCase();
const _normUnit = u => ({ bale: 'bales', bales: 'bales', head: 'hd', hd: 'hd', t: 't', tonne: 't', tonnes: 't', kg: 'kg', ml: 'ML' })[_norm(u)] || _norm(u);

function _priorSeason(season) {
  const y = parseInt(String(season).slice(0, 4));
  return isNaN(y) ? '' : `${y - 1}-${String(y).slice(-2)}`;
}
function _seasonOptions(season, selected) {
  const y = parseInt(String(season).slice(0, 4));
  const list = [1, 2, 3, 4].map(n => `${y - n}-${String(y - n + 1).slice(-2)}`);
  if (selected && !list.includes(selected)) list.unshift(selected);
  return list.map(v => `<option value="${v}" ${v === selected ? 'selected' : ''}>${v}</option>`).join('');
}
function _ytdMonthNow(wrap) {
  const v = parseInt(wrap.querySelector('#mgmt-ytd-month')?.value);
  return isNaN(v) ? new Date().getMonth() + 1 : v;
}
// Season runs Jul–Jun (same as the YTD selector). Returns [start, end] ISO dates.
function _seasonWindow(season, toMonth) {
  const y = parseInt(String(season).slice(0, 4));
  const endYear = toMonth >= 7 ? y : y + 1;
  const last = new Date(Date.UTC(endYear, toMonth, 0)).getUTCDate();
  return [`${y}-07-01`, `${endYear}-${String(toMonth).padStart(2, '0')}-${String(last).padStart(2, '0')}`];
}

// All sale lines on an invoice: [{ commodity, crop_year, qty, unit, amount }]
function _invoiceSaleLines(inv) {
  if (inv.sale_type === 'seed_transfer') return [];
  let b = inv.batches;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
  if (Array.isArray(b) && b.length) {
    return b.map(x => {
      const lines = (x.lines || []).filter(l => l.type === 'income');
      const sale = lines.find(l => l.line_type !== 'qa' && l.description && l.description !== 'Quality adjustment');
      if (!sale) return null;   // expense-only batch: never a sale
      return {
        commodity: sale.description,
        crop_year: x.crop_year || inv.season,
        qty: parseFloat(x.qty) || 0,
        unit: x.unit || inv.master_unit,
        amount: lines.reduce((t, l) => t + (parseFloat(l.amount) || 0), 0),
      };
    }).filter(Boolean);
  }
  // Legacy invoices: line_items
  const out = {};
  (inv.line_items || []).filter(l => l.type === 'income' && l.commodity).forEach(l => {
    const k = `${_norm(l.commodity)}|${l.season || inv.season}`;
    const o = out[k] ||= { commodity: l.commodity, crop_year: l.season || inv.season, qty: 0, unit: l.unit || inv.master_unit, amount: 0 };
    o.amount += parseFloat(l.total) || 0;
    if (l.line_type !== 'qa') o.qty += parseFloat(l.qty) || 0;
  });
  return Object.values(out);
}

function _carriedLines() {
  const { rows, season } = _carried;
  const masterTypes = getCropTypes();
  const comms = getCommodities();
  return rows.flatMap(r => r.cropTypes.map(ct => {
    const master = masterTypes.find(t => _norm(t.name) === _norm(ct.crop_type) &&
      _norm(comms.find(c => c.id === t.commodity_id)?.name) === _norm(r.name));
    return {
      ct, row: r, id: ct.id,
      cropType: ct.crop_type, commodity: r.name, unit: r.unit,
      cropYear: ct.crop_year || _priorSeason(season),
      units: parseFloat(ct.budget_units) || 0,
      price: ct.price_override ?? r.budget_price ?? null,
      linked: !!master,
      sold: 0, sales: 0, shared: false, invoices: [],
    };
  }));
}

// Sale period of a carried over line: months from expected_month to expected_month_to (wrapping)
function _salePeriod(ct) {
  const a = ct?.expected_month; if (!a) return [];
  const b = ct.expected_month_to || a;
  const out = []; let m = a;
  for (let i = 0; i < 12; i++) { out.push(m); if (m === b) break; m = m % 12 + 1; }
  return out;
}
function _salePeriodLabel(ct) {
  const ms = _salePeriod(ct);
  if (!ms.length) return '—';
  if (ms.length === 1) return monthName(ms[0]);
  return `${monthName(ms[0])}–${monthName(ms[ms.length - 1])} <span style="color:var(--hint);font-size:11px">${ms.length} mo</span>`;
}
// Share of the line's budget due by the end of toMonth (season Jul–Jun, as the YTD selector)
function _saleShareTo(ct, toMonth) {
  const ms = _salePeriod(ct); if (!ms.length) return null;
  const toIdx = _SEASON_MONTHS.indexOf(toMonth);
  return ms.filter(m => _SEASON_MONTHS.indexOf(m) <= toIdx).length / ms.length;
}
function _renderCarried(toMonth) {
  if (!_carried?.el) return;
  const { el, invoices, season, write } = _carried;
  const lines = _carriedLines();
  const [from, to] = _seasonWindow(season, toMonth);

  // Match sales
  invoices.forEach(inv => {
    const d = (inv.invoice_date || '').slice(0, 10);
    if (!d || d < from || d > to) return;
    _invoiceSaleLines(inv).forEach(sl => {
      const pool = lines.filter(l => l.cropYear === sl.crop_year);
      if (!pool.length) return;
      let hit = pool.filter(l => _norm(l.cropType) === _norm(sl.commodity));
      if (!hit.length) hit = pool.filter(l => _norm(l.commodity) === _norm(sl.commodity));
      if (!hit.length) return;
      const totalUnits = hit.reduce((t, l) => t + l.units, 0);
      hit.forEach(l => {
        const share = hit.length === 1 ? 1 : (totalUnits ? l.units / totalUnits : 1 / hit.length);
        l.sales += sl.amount * share;
        if (_normUnit(sl.unit) === _normUnit(l.unit)) l.sold += sl.qty * share;
        if (hit.length > 1) l.shared = true;
        l.invoices.push(inv.invoice_number || d);
      });
    });
  });

  const mon = _MONTHS[toMonth - 1];
  const tot = lines.reduce((t, l) => {
    const budget = l.units && l.price != null ? l.units * l.price : 0;
    const left = Math.max(0, l.units - l.sold);
    const sh = _saleShareTo(l.ct, toMonth);
    t.budget += budget; t.sales += l.sales; t.left += l.price != null ? left * l.price : 0;
    t.btd += sh != null ? budget * sh : 0;
    if (sh != null) {
      t.varOk = true; t.vari += l.sales - budget * sh;
      if (l.price != null) { t.vVol += (l.sold - l.units * sh) * l.price; t.vPrice += l.sales - l.sold * l.price; t.vUnits += l.sold - l.units * sh; }
    }
    t.sold += l.sold; t.leftU += left; t.units = t.units == null ? l.unit : (t.units === l.unit ? t.units : '');
    return t;
  }, { budget: 0, sales: 0, left: 0, btd: 0, vari: 0, varOk: false, vVol: 0, vPrice: 0, vUnits: 0, sold: 0, leftU: 0, units: null });
  const sub = txt => `<div class="mgmt-co-sub">${txt}</div>`;
  // Variance split: volume (units vs budget units to date, at budget price) + price (avg vs budget price, on units sold)
  const sgn = (v, f) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${f(Math.abs(v))}`;
  const vcol = v => Math.round(v) > 0 ? 'var(--mgmt-green)' : Math.round(v) < 0 ? 'var(--mgmt-red, #b91c1c)' : 'var(--hint)';
  const varCell = (total, vol, volU, price, perU, unit) => `${_varSpan(Math.round(total))}
    <div class="mgmt-co-sub">Volume <span style="color:${vcol(vol)}">${sgn(Math.round(vol), fC)}</span>${volU != null ? ` (${sgn(volU, x => fN(x, 1))} ${esc(unit)})` : ''}</div>
    <div class="mgmt-co-sub">Price <span style="color:${vcol(price)}">${sgn(Math.round(price), fC)}</span>${perU != null ? ` (${sgn(perU, x => fC(x, 2))}/${esc(unit)})` : ''}</div>`;

  _sumCarried = lines.length ? { budget: tot.budget, btd: tot.btd, sales: tot.sales, vari: tot.varOk ? tot.vari : null, left: tot.left } : null;
  _renderSummary(toMonth);
  el.innerHTML = lines.length ? `
    <div>
      <table class="mgmt-table mgmt-co-table">
        <thead><tr>
          <th>Crop type</th>
          <th>Crop year</th>
          <th class="num">On hand</th>
          <th class="num">Budget $</th>
          <th class="num">Budget to ${mon}</th>
          <th class="num">Sales to ${mon}</th>
          <th class="num">Variance</th>
          <th class="num">Still to sell</th>
        </tr></thead>
        <tbody>
          ${lines.map(l => {
            const budget = l.units && l.price != null ? l.units * l.price : null;
            const left = Math.max(0, l.units - l.sold);
            const avg = l.sold ? l.sales / l.sold : null;
            const sh = _saleShareTo(l.ct, toMonth);
            const btd = sh != null && budget != null ? budget * sh : null;
            return `<tr>
              <td>
                <div style="font-weight:600">${esc(l.cropType)}${write ? ` <span class="mgmt-inline-actions"><button class="mgmt-row-btn" data-carried-edit="${l.id}">Edit</button><button class="mgmt-row-btn mgmt-row-btn--red" data-carried-del="${l.id}" title="Delete line">&times;</button></span>` : ''}</div>
                <div style="font-size:11px;color:var(--hint)">${esc(l.commodity)}${l.linked ? '' : ' · <span style="color:var(--mgmt-amber)">not linked to a crop type, edit to link</span>'}</div>
              </td>
              <td>${esc(l.cropYear)}</td>
              <td class="num">${fN(l.units, 1)} ${esc(l.unit)}</td>
              <td class="num" style="color:var(--mgmt-amber)">${fC(budget)}${l.price != null ? sub(`@ ${fC(l.price, 2)}/${esc(l.unit)}`) : ''}</td>
              <td class="num">${btd != null ? fC(btd) : '—'}${btd != null && l.price ? sub(`${fN(btd / l.price, 1)} ${esc(l.unit)}`) : ''}</td>
              <td class="num" title="${esc(l.invoices.join(', '))}"><span style="color:var(--mgmt-green);font-weight:600">${l.sales ? fC(l.sales) : '—'}</span>${l.sold ? sub(`${fN(l.sold, 1)} ${esc(l.unit)} sold`) : ''}${avg != null ? sub(`@ ${fC(avg, 2)}/${esc(l.unit)}`) : ''}${l.shared ? sub('shared by on-hand units') : ''}</td>
              <td class="num">${btd == null ? '—' : l.price == null ? _varSpan(Math.round(l.sales - btd))
                : varCell(l.sales - btd, (l.sold - l.units * sh) * l.price, l.sold - l.units * sh, l.sales - l.sold * l.price, avg != null ? avg - l.price : null, l.unit)}</td>
              <td class="num">${l.price != null ? fC(left * l.price) : '—'}${sub(`${fN(left, 1)} ${esc(l.unit)}`)}</td>
            </tr>`;
          }).join('')}
          <tr class="mgmt-table-total">
            <td colspan="3">Total</td>
            <td class="num" style="color:var(--mgmt-amber)">${fC(tot.budget)}</td>
            <td class="num">${fC(tot.btd)}</td>
            <td class="num"><span style="color:var(--mgmt-green)">${fC(tot.sales)}</span>${tot.units && tot.sold ? sub(`${fN(tot.sold, 1)} ${esc(tot.units)} sold`) + sub(`@ ${fC(tot.sales / tot.sold, 2)}/${esc(tot.units)}`) : ''}</td>
            <td class="num">${tot.varOk ? varCell(tot.vari, tot.vVol, tot.units ? tot.vUnits : null, tot.vPrice, tot.units && tot.sold ? tot.vPrice / tot.sold : null, tot.units || '') : '—'}</td>
            <td class="num">${fC(tot.left)}${tot.units ? sub(`${fN(tot.leftU, 1)} ${esc(tot.units)}`) : ''}</td>
          </tr>
        </tbody>
      </table>
    </div>` : `<div class="mgmt-empty"><div class="mgmt-empty-msg">No carried over income yet.</div></div>`;

  if (!write) return;
  el.querySelectorAll('[data-carried-edit]').forEach(b => b.addEventListener('click', () => {
    const l = lines.find(x => x.id === b.dataset.carriedEdit);
    if (l) _openCarriedLineModal(l);
  }));
  el.querySelectorAll('[data-carried-del]').forEach(b => b.addEventListener('click', async () => {
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Delete?'; setTimeout(() => { b.dataset.armed = ''; b.innerHTML = '&times;'; }, 3000); return; }
    const l = lines.find(x => x.id === b.dataset.carriedDel);
    if (!l) return;
    try {
      await dbDelete('mgmt_crop_types', l.id);
      if (!lines.some(x => x.row.id === l.row.id && x.id !== l.id)) await dbDelete('mgmt_income', l.row.id);
      toast('Line deleted', 'success');
    } catch (e) { toast('Delete failed', 'error'); }
  }));
}

function _openCarriedLineModal(line) {
  const { farm, season, rows } = _carried;
  const isEdit = !!line;
  const comms = getActiveCommodities(farm.id);
  const commIds = new Set(comms.map(c => c.id));
  const types = getCropTypes().filter(t => commIds.has(t.commodity_id));
  const selKey = line ? (line.linked ? `${_norm(line.commodity)}|${_norm(line.cropType)}` : '') : '';
  const options = comms.map(c => {
    const ts = types.filter(t => t.commodity_id === c.id);
    if (!ts.length) return '';
    return `<optgroup label="${esc(c.name)}">${ts.map(t => {
      const k = `${_norm(c.name)}|${_norm(t.name)}`;
      return `<option value="${t.id}" ${k === selKey ? 'selected' : ''}>${esc(t.name)}</option>`;
    }).join('')}</optgroup>`;
  }).join('');
  const unitOpts = ['t', 'bales', 'hd', 'kg', 'ML'];

  const html = `
    <div class="mgmt-modal-backdrop">
      <div class="mgmt-modal">
        <div class="mgmt-modal-header">
          <div class="mgmt-modal-title">${isEdit ? 'Edit carried over line' : 'Add carried over line'}</div>
          <button class="mgmt-modal-close">✕</button>
        </div>
        <div class="mgmt-modal-body">
          ${isEdit && !line.linked ? `<div style="font-size:12px;color:var(--mgmt-amber);margin-bottom:10px">“${esc(line.cropType)}” isn’t one of your crop types. Pick the crop type it is so its sales can be matched.</div>` : ''}
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Crop type</label>
              <select id="co-type" class="mgmt-input"><option value="">— Select crop type —</option>${options}</select>
            </div>
            <div class="mgmt-form-group">
              <label>Crop year</label>
              <select id="co-year" class="mgmt-input">${_seasonOptions(season, line?.cropYear || _priorSeason(season))}</select>
            </div>
          </div>
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>On hand at start of season</label>
              <input id="co-units" type="number" step="any" min="0" class="mgmt-input" value="${line?.units ?? ''}">
            </div>
            <div class="mgmt-form-group">
              <label>Unit</label>
              <select id="co-unit" class="mgmt-input">${unitOpts.map(u => `<option value="${u}" ${u === (line?.unit || 't') ? 'selected' : ''}>${u}</option>`).join('')}</select>
            </div>
            <div class="mgmt-form-group">
              <label>Budget price ($/unit)</label>
              <input id="co-price" type="number" step="0.01" min="0" class="mgmt-input" value="${line?.price ?? ''}">
            </div>
          </div>
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Sales from</label>
              <select id="co-month" class="mgmt-input"><option value="">— Select —</option>${_SEASON_MONTHS.map(m => `<option value="${m}" ${line?.ct.expected_month === m ? 'selected' : ''}>${_MONTHS[m - 1]}</option>`).join('')}</select>
            </div>
            <div class="mgmt-form-group">
              <label>Sales to (optional)</label>
              <select id="co-month-to" class="mgmt-input"><option value="">Same month</option>${_SEASON_MONTHS.map(m => `<option value="${m}" ${line?.ct.expected_month_to === m && line?.ct.expected_month_to !== line?.ct.expected_month ? 'selected' : ''}>${_MONTHS[m - 1]}</option>`).join('')}</select>
            </div>
          </div>
          <div style="font-size:12px;color:var(--hint);margin:-4px 0 10px" id="co-period-note"></div>
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Notes (optional)</label>
              <input id="co-notes" type="text" class="mgmt-input" value="${esc(line?.ct.notes || '')}">
            </div>
          </div>
          <div style="font-size:12px;color:var(--hint)">Sales are matched from invoices with this crop year, so tag sales of this stock with the same crop year when invoicing.</div>
        </div>
        <div class="mgmt-modal-footer">
          <button class="mgmt-btn mgmt-btn--ghost" id="co-cancel">Cancel</button>
          <button class="mgmt-btn mgmt-btn--primary" id="co-save">Save</button>
        </div>
      </div>
    </div>`;

  _modal?.remove();
  _modal = document.createElement('div');
  _modal.innerHTML = html;
  document.body.appendChild(_modal);
  const q = id => _modal.querySelector(id);
  const close = () => { _modal?.remove(); _modal = null; };
  q('#co-cancel').onclick = close;
  q('.mgmt-modal-close').onclick = close;

  // Sale period note: budget spread evenly over the months
  const periodNote = () => {
    const a = parseInt(q('#co-month').value) || null, b = parseInt(q('#co-month-to').value) || null;
    const ms = _salePeriod({ expected_month: a, expected_month_to: b });
    const units = parseFloat(q('#co-units').value), unit = q('#co-unit').value;
    q('#co-period-note').textContent = ms.length > 1
      ? `Budget spread evenly over ${ms.length} months (${_MONTHS[ms[0] - 1]}–${_MONTHS[ms[ms.length - 1] - 1]})${units > 0 ? `: ${fN(units / ms.length, 1)} ${unit} a month` : ''}.`
      : ms.length ? `All budgeted in ${_MONTHS[ms[0] - 1]}. Pick a "Sales to" month to spread it over several months.` : '';
  };
  ['#co-month', '#co-month-to', '#co-units', '#co-unit'].forEach(id => q(id).addEventListener('input', periodNote));
  periodNote();

  // Unit follows the commodity when adding
  q('#co-type').addEventListener('change', () => {
    const t = types.find(x => x.id === q('#co-type').value);
    const c = t && comms.find(x => x.id === t.commodity_id);
    if (c && !isEdit) q('#co-unit').value = _unitForCommodity(c);
  });

  q('#co-save').onclick = async () => {
    const t = types.find(x => x.id === q('#co-type').value);
    if (!t) { toast('Choose the crop type', 'warning'); return; }
    const comm = comms.find(x => x.id === t.commodity_id);
    const units = parseFloat(q('#co-units').value);
    if (isNaN(units) || units <= 0) { toast('Enter the quantity on hand', 'warning'); return; }
    const unit = q('#co-unit').value;
    const price = parseFloat(q('#co-price').value);
    const cropYear = q('#co-year').value;
    const btn = q('#co-save'); btn.disabled = true;
    try {
      // Parent row per commodity (section carryover)
      let parent = rows.find(r => _norm(r.name) === _norm(comm.name));
      if (!parent) {
        parent = await dbInsert('mgmt_income', {
          farm_id: farm.id, season, section: 'carryover', name: comm.name, unit,
          budget_price: isNaN(price) ? null : price, created_by: getSession()?.user?.id || null,
        });
      } else if (parent.unit !== unit) {
        await dbUpdate('mgmt_income', parent.id, { unit, updated_at: new Date().toISOString() });
      }
      const payload = {
        income_id: parent.id, farm_id: farm.id, season,
        crop_type: t.name, crop_year: cropYear,
        budget_units: units, price_override: isNaN(price) ? null : price,
        expected_month: parseInt(q('#co-month').value) || null,
        notes: q('#co-notes').value.trim() || null,
        ...((() => { const a = parseInt(q('#co-month').value) || null, b = parseInt(q('#co-month-to').value) || null;
                     return (b && a && b !== a) || line?.ct.expected_month_to ? { expected_month_to: a && b && b !== a ? b : null } : {}; })()),
        updated_at: new Date().toISOString(),
      };
      if (isEdit) {
        await dbUpdate('mgmt_crop_types', line.id, payload);
        // Moved to another commodity: tidy up an emptied parent
        if (line.row.id !== parent.id && !rows.find(r => r.id === line.row.id)?.cropTypes.some(c => c.id !== line.id)) {
          await dbDelete('mgmt_income', line.row.id);
        }
      } else {
        await dbInsert('mgmt_crop_types', payload);
      }
      toast('Saved', 'success');
      close();
    } catch (e) {
      btn.disabled = false;
      const m = String(e.message || '');
      if (m.includes('expected_month_to')) toast('Run migration 043 in Supabase first (adds the sale period)', 'error');
      else if (m.includes('crop_year')) toast('Run migration 039 in Supabase first (adds crop year)', 'error');
      else if (m.includes('duplicate') || m.includes('23505')) toast(`${t.name} is already a carried over line. Edit that line instead.`, 'error');
      else toast('Save failed: ' + m.slice(0, 120), 'error');
    }
  };
}

// ── Match invoices to a commodity by name ─────────────────────────────────────
function _matchInvoices(invoices, commName, season) {
  const key = commName.trim().toUpperCase();
  return invoices.filter(inv => {
    if (inv.season !== season) return false;
    const linked = inv.forward_contract_id;
    const batchComm = (() => {
      if (!inv.batches) return '';
      const b = typeof inv.batches === 'string' ? JSON.parse(inv.batches) : inv.batches;
      return b.flatMap(x => x.lines||[]).find(l => l.type==='income' && l.description)?.description || '';
    })();
    const iComm = batchComm || (inv.line_items||[])[0]?.commodity || '';
    return iComm.trim().toUpperCase() === key;
  });
}

// ── Variance span ─────────────────────────────────────────────────────────────
function _varSpan(v) {
  const good  = v >= 0;
  const color = good ? 'var(--mgmt-green)' : 'var(--mgmt-red)';
  const sign  = v > 0 ? '+' : v < 0 ? '−' : '';
  return `<span style="color:${color};font-weight:600">${sign}${fC(Math.abs(v))}</span>`;
}

// ── Empty state ───────────────────────────────────────────────────────────────
function _emptyState(msg, write, section) {
  return `
    <div class="mgmt-empty">
      <div class="mgmt-empty-msg">${msg}</div>
      ${write ? `<button class="mgmt-add-btn" data-section="${section}">+ Add</button>` : ''}
    </div>`;
}

// ── KPI tile ──────────────────────────────────────────────────────────────────
function _kpiTile(label, value, color) {
  return `
    <div class="mgmt-kpi">
      <div class="mgmt-kpi-label">${label}</div>
      <div class="mgmt-kpi-value" style="color:${color}">${value}</div>
    </div>`;
}

// ── Helpers for master commodity/crop type lists ──────────────────────────────
function _getMasterCropTypes(commodityName) {
  const all = getActiveCommodities();
  const comm = all.find(c => c.name.toLowerCase() === commodityName.toLowerCase());
  if (!comm) return [];
  return getCropTypes(comm.id);
}

// ── Modals ────────────────────────────────────────────────────────────────────

function _openAddModal(section, farm, season, container) {
  const isOther = section === 'other';
  const isCarry = section === 'carryover';

  // Build commodity options filtered to this farm
  const activeCommodities = getActiveCommodities(farm.id);

  const commoditySelectHTML = isOther ? '' : `
    <div class="mgmt-form-group">
      <label>${isCarry ? 'Commodity (prior season)' : 'Commodity'}</label>
      <select id="mi-commodity" class="mgmt-input">
        <option value="">— Select commodity —</option>
        ${activeCommodities.map(c => `<option value="${c.id}" data-unit="${_unitForCommodity(c)}">${c.name}</option>`).join('')}
        <option value="__new__" style="color:#1a5fb4;font-weight:600">＋ Add new commodity…</option>
      </select>
      <div id="mi-new-commodity-row" style="display:none;margin-top:6px;display:none">
        <input id="mi-new-commodity-name" type="text" class="mgmt-input" placeholder="New commodity name">
      </div>
    </div>`;

  const html = `
    <div class="mgmt-modal-backdrop">
      <div class="mgmt-modal">
        <div class="mgmt-modal-header">
          <div class="mgmt-modal-title">${
            isOther ? 'Add Other Income' :
            isCarry ? 'Add Carryover Income' :
                      'Add Farming Income Commodity'
          }</div>
          <button class="mgmt-modal-close">✕</button>
        </div>
        <div class="mgmt-modal-body">
          ${commoditySelectHTML}
          ${isOther ? `
          <div class="mgmt-form-group">
            <label>Name</label>
            <input id="mi-name" type="text" class="mgmt-input"
              placeholder="e.g. Agistment, Water entitlement sale" autocomplete="off">
          </div>` : ''}
          ${!isOther ? `
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Unit</label>
              <select id="mi-unit" class="mgmt-input">
                <option value="t">Tonnes (t)</option>
                <option value="bales">Bales</option>
                <option value="hd">Head (hd)</option>
                <option value="kg">Kilograms (kg)</option>
                <option value="ML">Megalitres (ML)</option>
              </select>
            </div>
            <div class="mgmt-form-group">
              <label>Budget price ($/unit)</label>
              <input id="mi-price" type="number" step="0.01" class="mgmt-input" placeholder="e.g. 580.00">
            </div>
          </div>
          <div id="mi-tonne-converter" style="display:none;background:var(--mgmt-row-alt);border-radius:8px;padding:12px 14px;margin-bottom:8px">
            <div style="font-size:12px;font-weight:600;color:var(--hint);margin-bottom:8px;text-transform:uppercase;letter-spacing:.04em">
              $/tonne → $/bale converter
            </div>
            <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
              <div class="mgmt-form-group" style="flex:1;min-width:110px;margin:0">
                <label style="font-size:12px">Price ($/t)</label>
                <input id="mi-price-per-tonne" type="number" step="0.01" class="mgmt-input" placeholder="e.g. 980.00">
              </div>
              <div class="mgmt-form-group" style="flex:1;min-width:110px;margin:0">
                <label style="font-size:12px">Bale weight (kg/bale)</label>
                <input id="mi-bale-weight" type="number" step="0.1" class="mgmt-input" value="227" placeholder="227">
              </div>
              <button type="button" id="mi-convert-btn" class="mgmt-btn mgmt-btn--ghost" style="flex-shrink:0;height:38px">
                Convert →
              </button>
            </div>
            <div id="mi-convert-result" style="font-size:12px;color:var(--hint);margin-top:6px"></div>
          </div>` : `
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Budget amount ($)</label>
              <input id="mi-amount" type="number" step="1" class="mgmt-input" placeholder="e.g. 45000">
            </div>
            <div class="mgmt-form-group">
              <label>Expected month</label>
              <select id="mi-month" class="mgmt-input">
                <option value="">— Select —</option>
                ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].map((m,i) =>
                  `<option value="${i+1}">${m}</option>`).join('')}
              </select>
            </div>
          </div>`}
          <div class="mgmt-form-group">
            <label>Notes (optional)</label>
            <input id="mi-notes" type="text" class="mgmt-input" placeholder="Optional notes">
          </div>
        </div>
        <div class="mgmt-modal-footer">
          <button class="mgmt-btn mgmt-btn--ghost" id="mi-cancel">Cancel</button>
          <button class="mgmt-btn mgmt-btn--primary" id="mi-save">Save</button>
        </div>
      </div>
    </div>`;

  _modal?.remove();
  _modal = document.createElement('div');
  _modal.innerHTML = html;
  document.body.appendChild(_modal);

  _modal.querySelector('#mi-cancel').onclick = () => { _modal?.remove(); _modal = null; };
  _modal.querySelector('.mgmt-modal-close').onclick = () => { _modal?.remove(); _modal = null; };

  // $/tonne → $/bale converter visibility
  const unitSel = _modal.querySelector('#mi-unit');
  const converterDiv = _modal.querySelector('#mi-tonne-converter');
  function _toggleConverter() {
    if (!converterDiv || !unitSel) return;
    converterDiv.style.display = unitSel.value === 'bales' ? 'block' : 'none';
  }
  if (unitSel) {
    unitSel.addEventListener('change', _toggleConverter);
    _toggleConverter(); // run on init
  }

  // Convert button
  const convertBtn = _modal.querySelector('#mi-convert-btn');
  if (convertBtn) {
    convertBtn.addEventListener('click', () => {
      const ppt = parseFloat(_modal.querySelector('#mi-price-per-tonne').value);
      const bwKg = parseFloat(_modal.querySelector('#mi-bale-weight').value) || 227;
      if (!ppt || isNaN(ppt)) return;
      const baleWeight_t = bwKg / 1000;
      const pricePBale = ppt * baleWeight_t;
      const priceInput = _modal.querySelector('#mi-price');
      if (priceInput) priceInput.value = pricePBale.toFixed(2);
      const resultDiv = _modal.querySelector('#mi-convert-result');
      if (resultDiv) resultDiv.textContent = `$${ppt}/t × ${bwKg}kg = $${pricePBale.toFixed(2)}/bale (filled above)`;
    });
  }

  // Commodity dropdown — auto-fill unit, show new-commodity input
  const commSel = _modal.querySelector('#mi-commodity');
  const newCommRow = _modal.querySelector('#mi-new-commodity-row');
  if (commSel) {
    commSel.addEventListener('change', () => {
      if (commSel.value === '__new__') {
        newCommRow.style.display = 'block';
        _modal.querySelector('#mi-new-commodity-name')?.focus();
        commSel.value = '';
      } else {
        newCommRow.style.display = 'none';
        // Auto-fill unit from commodity
        const opt = commSel.selectedOptions[0];
        const unit = opt?.dataset?.unit;
        if (unit && unitSel) {
          const match = [...unitSel.options].find(o => o.value === unit);
          if (match) {
            unitSel.value = unit;
            _toggleConverter();
          }
        }
      }
    });
  }

  _modal.querySelector('#mi-save').onclick = async () => {
    let name, unit;

    if (isOther) {
      name = _modal.querySelector('#mi-name').value.trim();
      unit = '$';
    } else {
      // Resolve commodity — existing or new
      const commSelVal = commSel?.value;
      const newName = _modal.querySelector('#mi-new-commodity-name')?.value.trim();

      if (newName) {
        // Create new commodity
        try {
          const newComm = await addCommodity(newName);
          name = newComm.name;
        } catch(e) {
          toast('Failed to create commodity', 'error'); return;
        }
      } else if (commSelVal) {
        const c = activeCommodities.find(x => x.id === commSelVal);
        name = c?.name;
      }

      unit = _modal.querySelector('#mi-unit')?.value || 't';
    }

    if (!name) { toast('Select or enter a commodity name', 'warning'); return; }

    const payload = {
      farm_id: farm.id,
      season,
      section,
      name,
      unit,
      budget_price: !isOther ? (parseFloat(_modal.querySelector('#mi-price')?.value) || null) : null,
      budget_amount: isOther ? (parseFloat(_modal.querySelector('#mi-amount')?.value) || null) : null,
      expected_month: isOther ? (parseInt(_modal.querySelector('#mi-month')?.value) || null) : null,
      notes: _modal.querySelector('#mi-notes').value.trim() || null,
      created_by: getSession()?.user?.id || null,
    };

    try {
      await dbInsert('mgmt_income', payload);
      toast('Saved', 'success');
      _modal?.remove(); _modal = null;
    } catch(e) {
      console.error(e);
      toast('Save failed — check console', 'error');
    }
  };
}

// Helper: pick the most likely unit for a commodity based on its name
function _unitForCommodity(c) {
  if (c.is_livestock) return 'hd';
  const n = c.name.toLowerCase();
  if (n.includes('cotton')) return 'bales';
  if (n.includes('water') || n.includes('ml')) return 'ML';
  return 't';
}

function _openEditModal(row, farm, season, container) {
  const isOther = row.section === 'other';
  const isCarry = row.section === 'carryover';

  const html = `
    <div class="mgmt-modal-backdrop">
      <div class="mgmt-modal">
        <div class="mgmt-modal-header">
          <div class="mgmt-modal-title">Edit — ${esc(row.name)}</div>
          <button class="mgmt-modal-close">✕</button>
        </div>
        <div class="mgmt-modal-body">
          <div class="mgmt-form-group">
            <label>Name</label>
            <input id="mi-name" type="text" class="mgmt-input" value="${esc(row.name)}">
          </div>
          ${!isOther ? `
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Unit</label>
              <select id="mi-unit" class="mgmt-input">
                ${['t','bales','hd','kg','ML'].map(u =>
                  `<option value="${u}" ${row.unit===u?'selected':''}>${u}</option>`).join('')}
              </select>
            </div>
            <div class="mgmt-form-group">
              <label>Budget price ($/unit)</label>
              <input id="mi-price" type="number" step="0.01" class="mgmt-input" value="${row.budget_price || ''}">
            </div>
          </div>
          <div id="mi-tonne-converter" style="display:${row.unit==='bales'?'block':'none'};background:var(--mgmt-row-alt);border-radius:8px;padding:12px 14px;margin-bottom:8px">
            <div style="font-size:12px;font-weight:600;color:var(--hint);margin-bottom:8px;text-transform:uppercase;letter-spacing:.04em">
              $/tonne → $/bale converter
            </div>
            <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
              <div class="mgmt-form-group" style="flex:1;min-width:110px;margin:0">
                <label style="font-size:12px">Price ($/t)</label>
                <input id="mi-price-per-tonne" type="number" step="0.01" class="mgmt-input" placeholder="e.g. 980.00">
              </div>
              <div class="mgmt-form-group" style="flex:1;min-width:110px;margin:0">
                <label style="font-size:12px">Bale weight (kg/bale)</label>
                <input id="mi-bale-weight" type="number" step="0.1" class="mgmt-input" value="227" placeholder="227">
              </div>
              <button type="button" id="mi-convert-btn" class="mgmt-btn mgmt-btn--ghost" style="flex-shrink:0;height:38px">
                Convert →
              </button>
            </div>
            <div id="mi-convert-result" style="font-size:12px;color:var(--hint);margin-top:6px"></div>
          </div>` : `
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Budget amount ($)</label>
              <input id="mi-amount" type="number" step="1" class="mgmt-input" value="${row.budget_amount || ''}">
            </div>
            <div class="mgmt-form-group">
              <label>Expected month</label>
              <select id="mi-month" class="mgmt-input">
                <option value="">— Select —</option>
                ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].map((m,i) =>
                  `<option value="${i+1}" ${row.expected_month===i+1?'selected':''}>${m}</option>`).join('')}
              </select>
            </div>
          </div>`}
          <div class="mgmt-form-group">
            <label>Notes</label>
            <input id="mi-notes" type="text" class="mgmt-input" value="${esc(row.notes || '')}">
          </div>
        </div>
        <div class="mgmt-modal-footer">
          <button class="mgmt-btn mgmt-btn--ghost" id="mi-cancel">Cancel</button>
          <button class="mgmt-btn mgmt-btn--primary" id="mi-save">Save changes</button>
        </div>
      </div>
    </div>`;

  _modal?.remove();
  _modal = document.createElement('div');
  _modal.innerHTML = html;
  document.body.appendChild(_modal);

  _modal.querySelector('#mi-cancel').onclick = () => { _modal?.remove(); _modal = null; };
  _modal.querySelector('.mgmt-modal-close').onclick = () => { _modal?.remove(); _modal = null; };

  // $/tonne → $/bale converter for edit modal
  const editUnitSel = _modal.querySelector('#mi-unit');
  const editConverterDiv = _modal.querySelector('#mi-tonne-converter');
  if (editUnitSel && editConverterDiv) {
    editUnitSel.addEventListener('change', () => {
      editConverterDiv.style.display = editUnitSel.value === 'bales' ? 'block' : 'none';
    });
    const editConvertBtn = _modal.querySelector('#mi-convert-btn');
    if (editConvertBtn) {
      editConvertBtn.addEventListener('click', () => {
        const ppt = parseFloat(_modal.querySelector('#mi-price-per-tonne').value);
        const bwKg = parseFloat(_modal.querySelector('#mi-bale-weight').value) || 227;
        if (!ppt || isNaN(ppt)) return;
        const pricePBale = ppt * (bwKg / 1000);
        const priceInput = _modal.querySelector('#mi-price');
        if (priceInput) priceInput.value = pricePBale.toFixed(2);
        const resultDiv = _modal.querySelector('#mi-convert-result');
        if (resultDiv) resultDiv.textContent = `$${ppt}/t × ${bwKg}kg = $${pricePBale.toFixed(2)}/bale (filled above)`;
      });
    }
  }

  _modal.querySelector('#mi-save').onclick = async () => {
    const name = _modal.querySelector('#mi-name').value.trim();
    if (!name) { toast('Enter a name', 'warning'); return; }

    const patch = {
      name,
      unit: isOther ? '$' : (_modal.querySelector('#mi-unit')?.value || row.unit),
      budget_price: !isOther ? (parseFloat(_modal.querySelector('#mi-price')?.value) || null) : null,
      budget_amount: isOther ? (parseFloat(_modal.querySelector('#mi-amount')?.value) || null) : null,
      expected_month: isOther ? (parseInt(_modal.querySelector('#mi-month')?.value) || null) : null,
      notes: _modal.querySelector('#mi-notes').value.trim() || null,
      updated_at: new Date().toISOString(),
    };

    try {
      await dbUpdate('mgmt_income', row.id, patch);
      toast('Saved', 'success');
      _modal?.remove(); _modal = null;
    } catch(e) {
      console.error(e);
      toast('Save failed', 'error');
    }
  };
}

function _openCropTypeModal(ct, row, farm, season, container) {
  const isCarry = row.section === 'carryover';
  const isEdit  = !!ct;

  // Find the master commodity to get its crop types
  const masterCropTypes = !isCarry ? _getMasterCropTypes(row.name) : [];

  const cropTypeInput = isCarry ? `
    <div class="mgmt-form-group">
      <label>Item / Description</label>
      <input id="ct-name" type="text" class="mgmt-input"
        placeholder="e.g. Wheat Bin 3, Dec delivery"
        value="${esc(ct?.crop_type || '')}">
    </div>` : masterCropTypes.length ? `
    <div class="mgmt-form-group">
      <label>Crop Type</label>
      <select id="ct-name-sel" class="mgmt-input">
        <option value="">— Select crop type —</option>
        ${ct?.crop_type && !masterCropTypes.some(t => t.name === ct.crop_type) ? `<option value="${esc(ct.crop_type)}" selected>${esc(ct.crop_type)}</option>` : ''}
        ${masterCropTypes.map(t => `<option value="${esc(t.name)}" ${ct?.crop_type === t.name ? 'selected' : ''}>${t.name}</option>`).join('')}
        <option value="__new__" style="color:#1a5fb4;font-weight:600">＋ Add new crop type…</option>
      </select>
      <input id="ct-name" type="text" class="mgmt-input" style="display:none;margin-top:6px"
        placeholder="New crop type name" value="">
    </div>` : `
    <div class="mgmt-form-group">
      <label>Crop Type</label>
      <input id="ct-name" type="text" class="mgmt-input"
        placeholder="e.g. Dryland, Irrigated, Main Season"
        value="${esc(ct?.crop_type || '')}">
    </div>`;

  const html = `
    <div class="mgmt-modal-backdrop">
      <div class="mgmt-modal">
        <div class="mgmt-modal-header">
          <div class="mgmt-modal-title">${isEdit ? 'Edit' : 'Add'} ${isCarry ? 'Item' : 'Crop Type'} — ${esc(row.name)}</div>
          <button class="mgmt-modal-close">✕</button>
        </div>
        <div class="mgmt-modal-body">
          ${cropTypeInput}
          ${isCarry ? `
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Units (${row.unit})</label>
              <input id="ct-units" type="number" step="0.1" class="mgmt-input"
                value="${ct?.budget_units || ''}" placeholder="e.g. 1250">
            </div>
            <div class="mgmt-form-group">
              <label>Price ($/unit) <span style="color:var(--hint);font-size:10px">leave blank to use commodity price ${row.budget_price ? '($'+fC(row.budget_price,2)+')' : ''}</span></label>
              <input id="ct-price" type="number" step="0.01" class="mgmt-input"
                value="${ct?.price_override || ''}" placeholder="${row.budget_price || 'e.g. 320.00'}">
            </div>
          </div>
          <div class="mgmt-form-group">
            <label>Expected month</label>
            <select id="ct-month" class="mgmt-input">
              <option value="">— Select —</option>
              ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].map((m,i) =>
                `<option value="${i+1}" ${ct?.expected_month===i+1?'selected':''}>${m}</option>`).join('')}
            </select>
          </div>` : `
          <div class="mgmt-form-row">
            <div class="mgmt-form-group">
              <label>Area (ha)</label>
              <input id="ct-area" type="number" step="0.1" class="mgmt-input"
                value="${ct?.area_ha || ''}" placeholder="e.g. 450">
            </div>
            <div class="mgmt-form-group">
              <label>Yield (${row.unit}/ha)</label>
              <input id="ct-yield" type="number" step="0.01" class="mgmt-input"
                value="${ct?.budget_yield || ''}" placeholder="e.g. 10.5">
            </div>
          </div>
          <div class="mgmt-form-group">
            <label>Budget production (${row.unit}) <span style="color:var(--hint);font-size:10px">overrides area × yield; leave blank to calculate</span></label>
            <input id="ct-prod" type="number" step="any" class="mgmt-input"
              value="${ct?.budget_production || ''}" placeholder="calculated automatically">
          </div>`}
          <div class="mgmt-form-group">
            <label>Notes (optional)</label>
            <input id="ct-notes" type="text" class="mgmt-input" value="${esc(ct?.notes || '')}">
          </div>
        </div>
        <div class="mgmt-modal-footer">
          <button class="mgmt-btn mgmt-btn--ghost" id="ct-cancel">Cancel</button>
          <button class="mgmt-btn mgmt-btn--primary" id="ct-save">${isEdit ? 'Save changes' : 'Add'}</button>
        </div>
      </div>
    </div>`;

  _modal?.remove();
  _modal = document.createElement('div');
  _modal.innerHTML = html;
  document.body.appendChild(_modal);

  _modal.querySelector('#ct-cancel').onclick = () => { _modal?.remove(); _modal = null; };
  _modal.querySelector('.mgmt-modal-close').onclick = () => { _modal?.remove(); _modal = null; };

  // Wire crop type select → show text input for "new"
  const ctSel = _modal.querySelector('#ct-name-sel');
  const ctInput = _modal.querySelector('#ct-name');
  if (ctSel && ctInput) {
    ctSel.addEventListener('change', () => {
      if (ctSel.value === '__new__') {
        ctInput.style.display = 'block';
        ctInput.focus();
        ctSel.value = '';
      } else {
        ctInput.style.display = 'none';
        ctInput.value = '';
      }
    });
  }

  _modal.querySelector('#ct-save').onclick = async () => {
    // Resolve name from select or text input
    let name;
    if (ctSel) {
      name = ctSel.value === '__new__' || !ctSel.value
        ? ctInput?.value.trim()
        : ctSel.value;
    } else {
      name = ctInput?.value.trim();
    }
    if (!name) { toast('Enter a name', 'warning'); return; }

    const payload = isCarry ? {
      income_id:    row.id,
      farm_id:      farm.id,
      season,
      crop_type:    name,
      budget_units: parseFloat(_modal.querySelector('#ct-units')?.value) || null,
      price_override: parseFloat(_modal.querySelector('#ct-price')?.value) || null,
      expected_month: parseInt(_modal.querySelector('#ct-month')?.value) || null,
      notes:        _modal.querySelector('#ct-notes').value.trim() || null,
    } : {
      income_id:    row.id,
      farm_id:      farm.id,
      season,
      crop_type:    name,
      area_ha:      parseFloat(_modal.querySelector('#ct-area')?.value) || null,
      budget_yield: parseFloat(_modal.querySelector('#ct-yield')?.value) || null,
      budget_production: parseFloat(_modal.querySelector('#ct-prod')?.value) || null,
      notes:        _modal.querySelector('#ct-notes').value.trim() || null,
    };

    try {
      if (isEdit) {
        await dbUpdate('mgmt_crop_types', ct.id, { ...payload, updated_at: new Date().toISOString() });
      } else {
        await dbInsert('mgmt_crop_types', payload);
      }
      toast('Saved', 'success');
      _modal?.remove(); _modal = null;
    } catch(e) {
      console.error(e);
      toast('Save failed', 'error');
    }
  };
}


// ── Livestock (sales received vs head × kg × $/kg budget, herd numbers) ──────
// A livestock line's budget classes live in mgmt_crop_types:
//   crop_type = class (matched to a stocktake mob by name), budget_units = head,
//   budget_yield = avg kg/hd, price_override = $/kg, expected_month = sale month.
const _SEASON_MONTHS = [7,8,9,10,11,12,1,2,3,4,5,6];
const _num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };

function _isLivestockRow(row) {
  if (!row || row.section !== 'farming') return false;
  return !!getCommodityByName(row.name || '')?.is_livestock || _normUnit(row.unit) === 'hd';
}

function _liveBudget(row, toMonth = null) {
  const toIdx = toMonth ? _SEASON_MONTHS.indexOf(toMonth) : 11;
  let head = 0, kg = 0, dollars = 0;
  (row.cropTypes || []).forEach(ct => {
    const h = _num(ct.budget_units), w = _num(ct.budget_yield), p = _num(ct.price_override);
    // Share of this class that falls due by toMonth: all of it if its month has passed,
    // or an even share of the months elapsed when no month is set.
    let share = 1;
    if (toMonth) share = ct.expected_month ? (_SEASON_MONTHS.indexOf(ct.expected_month) <= toIdx ? 1 : 0) : (toIdx + 1) / 12;
    head += h * share; kg += h * w * share; dollars += h * w * p * share;
  });
  return { head, kg, dollars };
}

function _livestockCard(row, invoices, season) {
  const write = canWrite();
  const activeTab = _activeTabs[row.id] || 'economics';
  const matched = _matchInvoices(invoices, row.name, season);
  const actualIncome = matched.reduce((s, inv) => s + _num(inv.gross_amount) + _num(inv.total_quality_adj), 0);
  const bud = _liveBudget(row);
  const headerSub = [
    bud.head ? `${fN(bud.head)} hd budgeted` : '',
    bud.head && bud.kg ? `${fN(bud.kg / bud.head)} kg avg` : '',
    bud.kg ? `${fC(bud.dollars / bud.kg, 2)}/kg` : '',
  ].filter(Boolean).join(' · ');
  const cardCollapsed = !_openCards[`card-${row.id}`];
  const tab = (k, label) => `<div class="mgmt-tab ${activeTab===k?'active':''}" data-tab="${k}" data-income="${row.id}">${label}</div>`;
  const panel = (k) => `<div class="mgmt-tab-panel" data-tab="${k}" data-live-panel="${k}" ${activeTab!==k?'hidden':''}></div>`;
  return `
    <div class="mgmt-card mgmt-card--live ${cardCollapsed ? 'mgmt-card--collapsed' : ''}" id="card-${row.id}" data-live-card="${row.id}">
      <div class="mgmt-card-header">
        <div>
          <div class="mgmt-card-title">${esc(row.name)}</div>
          ${headerSub ? `<div class="mgmt-card-sub">${headerSub}</div>` : ''}
          ${row.notes ? `<div class="mgmt-live-cardnote">${esc(row.notes)}</div>` : ''}
        </div>
        <div class="mgmt-lastc" data-lastc="${row.id}"></div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="mgmt-pill" data-pill="card-${row.id}"></span>
          ${write ? `
            <button class="mgmt-icon-btn" data-edit-income="${row.id}" title="Edit commodity">Edit</button>
            <button class="mgmt-icon-btn mgmt-icon-btn--red" data-delete-income="${row.id}" title="Delete">&times;</button>` : ''}
          <button class="mgmt-collapse-btn" data-collapse="card-${row.id}" title="${cardCollapsed ? 'Expand' : 'Collapse'}">${cardCollapsed ? '▼' : '▲'}</button>
        </div>
      </div>
      <div class="mgmt-card-collapsible" ${cardCollapsed ? 'hidden' : ''}>
        <div class="mgmt-live-grid">
          <div class="mgmt-live-main">
            <div class="mgmt-tabs">${tab('economics','Economics')}${tab('costs','Costs')}${tab('classes','Sales by class')}${tab('herd','Herd')}${tab('ytd','YTD')}</div>
            ${panel('economics')}${panel('costs')}${panel('classes')}${panel('herd')}
            <div class="mgmt-tab-panel mgmt-ytd-panel" data-tab="ytd" data-ytd-income="${row.id}" data-budget="${bud.dollars}" data-schedule="${esc(JSON.stringify(row.payment_schedule||null))}" data-actual="${actualIncome}" ${activeTab!=='ytd' ? 'hidden' : ''}>
              <div class="mgmt-ytd-loading">Loading YTD…</div>
            </div>
          </div>
          <aside class="mgmt-live-comments" data-live-comments="${row.id}"></aside>
        </div>
      </div>
    </div>`;
}

// Sales by mob (from allocated stocktake movements) + sale lines not yet allocated
function _liveActuals(L, row, toMonth) {
  const [start, end] = _seasonWindow(L.season, toMonth);
  const invById = Object.fromEntries(L.invoices.map(i => [i.id, i]));
  const itemName = id => L.items.find(i => i.id === id)?.name || '?';
  const line = (ref) => {
    if (!ref || !ref.includes(':')) return null;
    const [iid, idx] = ref.split(':');
    const inv = invById[iid];
    return inv ? { inv, l: (inv.livestock_lines || [])[parseInt(idx)] || null } : null;
  };
  const lineGross = (l) => {
    if (!l) return 0;
    if (_num(l.gross)) return _num(l.gross);
    if (l.price_basis === 'per_head') return _num(l.head) * _num(l.price);
    return _num(l.head) * _num(l.avg_weight_kg) * _num(l.price);
  };

  const byMob = {};          // mob name → { head, kg, kgHead, dollars }
  const allocatedHead = {};  // source_ref → head allocated
  L.moves.filter(m => m.movement_type === 'sale' && m.occurred_on >= start && m.occurred_on <= end).forEach(m => {
    const name = itemName(m.item_id);
    const o = byMob[name] ||= { head: 0, kg: 0, kgHead: 0, dollars: 0 };
    const qty = Math.abs(_num(m.qty));
    o.head += qty;
    const src = line(m.source_ref);
    let attrs = m.attributes; if (typeof attrs === 'string') { try { attrs = JSON.parse(attrs); } catch { attrs = null; } }
    const wt = _num(attrs?.avg_weight_kg) || _num(src?.l?.avg_weight_kg);
    if (wt) { o.kg += qty * wt; o.kgHead += qty; }
    if (src?.l) {
      const lh = _num(src.l.head) || qty;
      o.dollars += lineGross(src.l) * (qty / lh);
      allocatedHead[m.source_ref] = (allocatedHead[m.source_ref] || 0) + qty;
    }
  });

  // Cattle invoices in the window whose lines aren't (fully) allocated to a mob yet
  const un = { head: 0, kg: 0, kgHead: 0, dollars: 0 };
  _matchInvoices(L.invoices, row.name, L.season).forEach(inv => {
    const d = inv.left_farm_date || inv.invoice_date || '';
    if (d < start || d > end) return;
    const lines = inv.livestock_lines || [];
    if (!lines.length) { un.dollars += _num(inv.gross_amount) + _num(inv.total_quality_adj); un.head += _num(inv.total_qty); return; }
    lines.forEach((l, idx) => {
      const h = _num(l.head); if (!h) return;
      const left = h - (allocatedHead[`${inv.id}:${idx}`] || 0);
      if (left <= 0) return;
      un.head += left;
      un.dollars += lineGross(l) * (left / h);
      if (_num(l.avg_weight_kg)) { un.kg += left * _num(l.avg_weight_kg); un.kgHead += left; }
    });
  });
  return { byMob, un, start, end };
}

function _liveHerd(L, toMonth) {
  const [start, end] = _seasonWindow(L.season, toMonth);
  const rows = L.items.map(it => {
    const ms = L.moves.filter(m => m.item_id === it.id && m.occurred_on <= end);
    const isOpen = m => m.occurred_on < start || m.reason_code === 'opening_balance';
    const sum = f => ms.filter(f).reduce((t, m) => t + _num(m.signed_qty), 0);
    const inP = m => !isOpen(m);
    const r = {
      name: it.name,
      opening: sum(isOpen),
      births: sum(m => inP(m) && m.movement_type === 'natural_increase'),
      bought: sum(m => inP(m) && ['purchase','transfer_in','reclass_in'].includes(m.movement_type)),
      sales:  sum(m => inP(m) && m.movement_type === 'sale'),
      deaths: sum(m => inP(m) && m.movement_type === 'death'),
      other:  sum(m => inP(m) && !['natural_increase','purchase','transfer_in','reclass_in','sale','death'].includes(m.movement_type)),
    };
    r.closing = r.opening + r.births + r.bought + r.sales + r.deaths + r.other;
    return r;
  });
  return rows.filter(r => r.opening || r.closing || r.births || r.bought || r.sales || r.deaths || r.other);
}

function _renderLivestock(toMonth) {
  const L = _live;
  if (!L?.rows?.length) return;
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const mLabel = MONTHS[toMonth - 1];
  const sg = v => v ? (v > 0 ? '+' : '') + fN(v) : '—';

  L.rows.forEach(row => {
    const card = L.wrap.querySelector(`[data-live-card="${row.id}"]`);
    if (!card) return;
    const A = _liveActuals(L, row, toMonth);
    const budY = _liveBudget(row);
    const budT = _liveBudget(row, toMonth);

    // Totals (actual = allocated mobs + not yet allocated)
    const act = Object.values(A.byMob).concat([A.un]).reduce((t, o) => ({
      head: t.head + o.head, kg: t.kg + o.kg, kgHead: t.kgHead + o.kgHead, dollars: t.dollars + o.dollars,
    }), { head: 0, kg: 0, kgHead: 0, dollars: 0 });
    const avgKg  = o => o.kgHead ? o.kg / o.kgHead : null;
    const perKg  = o => o.kg && o.head ? (o.dollars * o.kgHead / o.head) / o.kg : null;   // $ of the weighed head ÷ their kg
    const perHd  = o => o.head ? o.dollars / o.head : null;

    // Economics
    const eRow = (label, y, t, a, fmt, varOk = true) => `<tr>
      <td class="mgmt-table-label">${label}</td>
      <td class="num">${y != null && y !== 0 ? fmt(y) : '—'}</td>
      <td class="num">${t != null && t !== 0 ? fmt(t) : '—'}</td>
      <td class="num" style="font-weight:600">${a != null && a !== 0 ? fmt(a) : '—'}</td>
      <td class="num">${varOk && t && a != null ? `<span style="color:${a - t >= 0 ? 'var(--mgmt-green)' : 'var(--mgmt-red)'};font-weight:600">${a - t >= 0 ? '+' : ''}${fmt(a - t)}</span>` : '—'}</td></tr>`;
    card.querySelector('[data-live-panel="economics"]').innerHTML = `
      <table class="mgmt-table">
        <thead><tr><th>Metric</th><th class="num">Budget (year)</th><th class="num">Budget to ${mLabel}</th><th class="num">Actual to ${mLabel}</th><th class="num">Variance</th></tr></thead>
        <tbody>
          <tr class="mgmt-table-group"><td colspan="5">Sales</td></tr>
          ${eRow('Head sold', budY.head, budT.head, act.head, v => fN(v))}
          ${eRow('Avg weight (kg/hd)', budY.head ? budY.kg / budY.head : null, budT.head ? budT.kg / budT.head : null, avgKg(act), v => fN(v))}
          ${eRow('Total liveweight (kg)', budY.kg, budT.kg, act.kgHead ? act.kg : null, v => fN(v))}
          <tr class="mgmt-table-group"><td colspan="5">Price</td></tr>
          ${eRow('$/kg', budY.kg ? budY.dollars / budY.kg : null, budT.kg ? budT.dollars / budT.kg : null, perKg(act), v => fC(v, 2))}
          ${eRow('$/hd', budY.head ? budY.dollars / budY.head : null, budT.head ? budT.dollars / budT.head : null, perHd(act), v => fC(v))}
          <tr class="mgmt-table-total">
            <td>Gross income</td><td class="num">${fC(budY.dollars)}</td><td class="num">${fC(budT.dollars)}</td>
            <td class="num">${fC(act.dollars)}</td><td class="num">${budT.dollars ? _varSpan(act.dollars - budT.dollars) : '—'}</td>
          </tr>
          ${_costLines(row).length ? `<tbody data-gm="${row.id}"></tbody>` : ''}
        </tbody>
      </table>
      <div class="mgmt-live-note">Actuals are cattle sales left farm ${A.start.split('-').reverse().join('/')} – ${A.end.split('-').reverse().join('/')}. Budget to ${mLabel} counts each class in its sale month (or evenly across the year if no month is set).</div>`;

    // Costs tab + gross margin (Xero actuals load asynchronously)
    _renderCattleCosts(row, card, toMonth, { budY, budT, act, start: A.start, end: A.end });

    // Sales by class: budget classes + any mob with sales
    const names = [...new Set([...(row.cropTypes || []).map(ct => ct.crop_type), ...Object.keys(A.byMob)])];
    const clsRows = names.map(n => {
      const cts = (row.cropTypes || []).filter(c => _norm(c.crop_type) === _norm(n))
        .sort((x, y) => _SEASON_MONTHS.indexOf(x.expected_month) - _SEASON_MONTHS.indexOf(y.expected_month));
      const a = Object.entries(A.byMob).find(([k]) => _norm(k) === _norm(n))?.[1] || { head: 0, kg: 0, kgHead: 0, dollars: 0 };
      const b = cts.reduce((t, c) => {
        const h = _num(c.budget_units), w = _num(c.budget_yield), p = _num(c.price_override);
        return { head: t.head + h, kg: t.kg + h * w, dollars: t.dollars + h * w * p };
      }, { head: 0, kg: 0, dollars: 0 });
      const one = cts.length === 1 ? cts[0] : null;
      const btns = c => `<button class="mgmt-row-btn" data-live-edit="${c.id}">Edit</button><button class="mgmt-row-btn mgmt-row-btn--red" data-live-del="${c.id}">&times;</button>`;
      const sub = cts.length ? cts.map(c => c.expected_month ? MONTHS[c.expected_month-1] : 'spread').join(' · ') : 'not budgeted';
      const note = c => c?.notes ? `<div class="mgmt-live-linenote">${esc(c.notes)}</div>` : '';
      const main = `<tr>
        <td style="font-weight:600">${esc(n)}<div style="font-size:10px;color:var(--hint);font-weight:400">${sub}</div>${note(one)}</td>
        <td class="num">${b.head ? fN(b.head) : '—'}</td><td class="num">${b.head && b.kg ? fN(b.kg / b.head) : '—'}</td>
        <td class="num">${b.kg ? fC(b.dollars / b.kg, 2) : '—'}</td>
        <td class="num" style="color:var(--mgmt-blue)">${b.dollars ? fC(b.dollars) : '—'}</td>
        <td class="num" style="font-weight:600">${a.head ? fN(a.head) : '—'}</td><td class="num">${avgKg(a) ? fN(avgKg(a)) : '—'}</td>
        <td class="num">${perKg(a) ? fC(perKg(a), 2) : '—'}</td>
        <td class="num" style="color:var(--mgmt-green);font-weight:600">${a.dollars ? fC(a.dollars) : '—'}</td>
        ${L.write ? `<td class="num actions">${one ? btns(one) : cts.length ? '' : `<button class="mgmt-row-btn" data-live-add-name="${esc(n)}">Budget</button>`}</td>` : ''}
      </tr>`;
      // More than one sale month: list each budget line under the class
      const lines = cts.length > 1 ? cts.map(c => {
        const h = _num(c.budget_units), w = _num(c.budget_yield), p = _num(c.price_override);
        return `<tr style="font-size:12px;color:var(--hint)">
          <td style="padding-left:28px">${c.expected_month ? MONTHS[c.expected_month-1] : 'Spread'}${note(c)}</td>
          <td class="num">${h ? fN(h) : '—'}</td><td class="num">${w ? fN(w) : '—'}</td><td class="num">${p ? fC(p, 2) : '—'}</td>
          <td class="num">${h * w * p ? fC(h * w * p) : '—'}</td><td colspan="4"></td>
          ${L.write ? `<td class="num actions">${btns(c)}</td>` : ''}
        </tr>`;
      }).join('') : '';
      return main + lines;
    }).join('');
    const unRow = A.un.head || A.un.dollars ? `<tr style="background:#fffbeb">
        <td style="font-weight:600;color:#92400e">Not yet allocated to a mob<div style="font-size:10px;font-weight:400">Allocate in Stocktake → Livestock</div></td>
        <td colspan="4"></td>
        <td class="num" style="font-weight:600">${fN(A.un.head)}</td><td class="num">${avgKg(A.un) ? fN(avgKg(A.un)) : '—'}</td>
        <td class="num">${perKg(A.un) ? fC(perKg(A.un), 2) : '—'}</td>
        <td class="num" style="font-weight:600">${fC(A.un.dollars)}</td>${L.write ? '<td></td>' : ''}</tr>` : '';
    card.querySelector('[data-live-panel="classes"]').innerHTML = `
      <div style="overflow-x:auto"><table class="mgmt-table" style="min-width:820px">
        <thead>
          <tr><th></th><th class="num" colspan="4" style="text-align:center;color:var(--mgmt-blue)">Budget (year)</th><th class="num" colspan="4" style="text-align:center;color:var(--mgmt-green)">Actual to ${mLabel}</th>${L.write ? '<th></th>' : ''}</tr>
          <tr><th>Class / mob</th><th class="num">Head</th><th class="num">kg/hd</th><th class="num">$/kg</th><th class="num">$</th>
              <th class="num">Head</th><th class="num">kg/hd</th><th class="num">$/kg</th><th class="num">$</th>${L.write ? '<th></th>' : ''}</tr>
        </thead>
        <tbody>
          ${clsRows || `<tr><td colspan="${L.write ? 10 : 9}" style="color:var(--hint);padding:16px;text-align:center">No budget classes yet — add one below.</td></tr>`}
          ${unRow}
          <tr class="mgmt-table-total">
            <td>Total</td><td class="num">${fN(budY.head)}</td><td class="num">${budY.head ? fN(budY.kg / budY.head) : '—'}</td>
            <td class="num">${budY.kg ? fC(budY.dollars / budY.kg, 2) : '—'}</td><td class="num">${fC(budY.dollars)}</td>
            <td class="num">${fN(act.head)}</td><td class="num">${avgKg(act) ? fN(avgKg(act)) : '—'}</td>
            <td class="num">${perKg(act) ? fC(perKg(act), 2) : '—'}</td><td class="num">${fC(act.dollars)}</td>${L.write ? '<td></td>' : ''}
          </tr>
        </tbody>
      </table></div>
      ${L.write ? `<div style="padding:10px 18px 14px"><button class="mgmt-add-btn mgmt-add-btn--sm" data-live-add="${row.id}">+ Add budget class</button></div>` : ''}`;

    // Herd numbers
    const herd = _liveHerd(L, toMonth);
    const tot = herd.reduce((t, r) => { Object.keys(r).forEach(k => { if (k !== 'name') t[k] = (t[k] || 0) + r[k]; }); return t; }, {});
    const hCells = r => `<td class="num" style="color:var(--hint)">${r.opening ? fN(r.opening) : '—'}</td><td class="num">${sg(r.births)}</td><td class="num">${sg(r.bought)}</td>
        <td class="num" style="color:#b45309">${sg(r.sales)}</td><td class="num" style="color:var(--mgmt-red)">${sg(r.deaths)}</td><td class="num">${sg(r.other)}</td>
        <td class="num" style="font-weight:700">${fN(r.closing)}</td>`;
    card.querySelector('[data-live-panel="herd"]').innerHTML = herd.length ? `
      <div style="overflow-x:auto"><table class="mgmt-table" style="min-width:680px">
        <thead><tr><th>Mob</th><th class="num">Opening</th><th class="num">Births</th><th class="num">Bought / in</th><th class="num">Sales</th><th class="num">Deaths</th><th class="num">Other</th><th class="num">Closing ${mLabel}</th></tr></thead>
        <tbody>
          ${herd.map(r => `<tr><td style="font-weight:600">${esc(r.name)}</td>${hCells(r)}</tr>`).join('')}
          <tr class="mgmt-table-total"><td>Total head</td>${hCells(tot)}</tr>
        </tbody>
      </table></div>
      <div class="mgmt-live-note">From Stocktake → Livestock. Head counts only — the herd isn't valued in this report.</div>`
      : `<div style="padding:16px 18px;color:var(--hint)">No livestock mobs with a balance yet — set opening balances in Stocktake → Livestock.</div>`;

    // Wire class buttons (rendered after the main wiring pass)
    card.querySelectorAll('[data-live-add]').forEach(b => b.onclick = () => _openLiveClassModal(null, row, L.farm, L.season, L.items));
    card.querySelectorAll('[data-live-add-name]').forEach(b => b.onclick = () => _openLiveClassModal({ crop_type: b.dataset.liveAddName }, row, L.farm, L.season, L.items));
    card.querySelectorAll('[data-live-edit]').forEach(b => b.onclick = () => {
      const ct = row.cropTypes.find(c => c.id === b.dataset.liveEdit); if (ct) _openLiveClassModal(ct, row, L.farm, L.season, L.items);
    });
    card.querySelectorAll('[data-live-del]').forEach(b => {
      b.onclick = async () => {
        if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Delete?'; setTimeout(() => { b.dataset.armed = ''; b.innerHTML = '&times;'; }, 3000); return; }
        try { await dbDelete('mgmt_crop_types', b.dataset.liveDel); toast('Deleted', 'success'); }
        catch(e) { toast('Delete failed', 'error'); }
      };
    });
  });
}



// ── Crop plan forecast ────────────────────────────────────────────────────────
// Per crop type (crop plan "commodity" = crop type name, e.g. "Cotton Dryland"):
//   planted lines count at planted ha under the crop actually planted (closed planting sessions),
//   unplanted lines at plan ha, less area taken out; active permanent stands at their ha.
// Yield: latest Monthly Report reforecast for the crop where set, else budget yield.
async function _loadPlanForecast(farm, season, names = []) {
  const out = { byType: new Map(), unbudgeted: [], reforecast: {} };
  const seasonOf = l => (l || '').match(/\d{4}-\d{2,4}/)?.[0] || '';
  const [entries, stands, sessions, reports] = await Promise.all([
    dbSelect('crop_plan_entries', `farm_id=eq.${farm.id}&select=*`).catch(() => []),
    dbSelect('crop_stands', `farm_id=eq.${farm.id}&select=*`).catch(() => []),
    dbSelect('planting_sessions', `farm_id=eq.${farm.id}&status=eq.closed&select=id,season_label,field_name,sub_block,commodity,crop_plan_entry_id,is_replant`).catch(() => []),
    dbSelect('monthly_reports', `farm_id=eq.${farm.id}&season=eq.${season}&select=report_month,content&order=report_month.desc&limit=1`).catch(() => []),
  ]);
  out.reforecast = reports[0]?.content?.cropping?.reforecasts || {};
  out.market = await _loadMarketBasis(farm, season, null, names);
  const ses = sessions.filter(s => seasonOf(s.season_label) === season && !s.is_replant);   // replants never add planted ha
  let rows = [];
  for (let i = 0; i < ses.length; i += 60) {
    const ids = ses.slice(i, i + 60).map(s => s.id).join(',');
    rows.push(...await dbSelect('planting_rows', `session_id=in.(${ids})&select=session_id,hectares`).catch(() => []));
  }
  const haBy = {}; rows.forEach(r => { haBy[r.session_id] = (haBy[r.session_id] || 0) + (_num(r.hectares)); });
  const phase = l => /^winter/i.test(l || '') ? 'Winter' : 'Summer';
  const add = (name, f) => {
    if (!name || /^fallow/i.test(name)) return;
    const k = _norm(name);
    const t = out.byType.get(k) || { name, forecastHa: 0, plannedHa: 0, plantedHa: 0, paddocks: 0, anyPlan: false };
    t.forecastHa += f.ha; t.plannedHa += f.plan || 0; t.plantedHa += f.planted || 0; t.paddocks += 1; t.anyPlan = true;
    out.byType.set(k, t);
  };
  entries.filter(e => seasonOf(e.season_label) === season).forEach(e => {
    const mine = ses.filter(s => s.crop_plan_entry_id ? s.crop_plan_entry_id === e.id
      : (s.field_name === e.paddock_name && (s.sub_block || '') === (e.sub_block || '') && phase(s.season_label) === phase(e.season_label)));
    const planted = mine.length ? mine.reduce((t, s) => t + (haBy[s.id] || 0), 0) : _num(e.planted_ha);
    const outHa = _num(e.area_loss_ha);
    if (planted > 0) {
      // Planting under way or done: planted ha, plus any of the plan not yet planted (same crop)
      const crop = mine.length ? (mine.find(s => haBy[s.id])?.commodity || mine[0].commodity || e.commodity) : (e.actual_commodity || e.commodity);
      add(crop, { ha: Math.max(0, Math.max(planted, _num(e.planned_ha)) - outHa), planted, plan: Math.max(0, _num(e.planned_ha) - planted) });
    } else {
      add(e.commodity, { ha: Math.max(0, _num(e.planned_ha) - outHa), plan: _num(e.planned_ha) });
    }
  });
  const y = parseInt(season.slice(0, 4)), sEnd = `${y + 1}-06-30`, sStart = `${y}-07-01`;
  stands.filter(st => st.established_on <= sEnd && (!st.ended_on || st.ended_on >= sStart))
    .forEach(st => add(st.commodity, { ha: _num(st.ha), planted: _num(st.ha) }));
  return out;
}
function _ctForecast(ct) {
  const t = _plan?.byType.get(_norm(ct.crop_type));
  const rf = _plan?.reforecast?.[_norm(ct.crop_type)];
  const hasRf = rf != null && rf !== '';
  // The reforecast belongs to the main product of this crop type (highest budget value per ha);
  // other products of the same crop type (cotton seed) move in proportion to it
  const sibs = (_plan?.ctAll || []).filter(x => _norm(x.crop_type) === _norm(ct.crop_type) && !x.expected_month);
  const main = sibs.sort((a, b) => _num(b.budget_yield) * b._price - _num(a.budget_yield) * a._price)[0];
  let yld = _num(ct.budget_yield);
  if (hasRf) {
    if (!main || main.id === ct.id) yld = _num(rf);
    else if (_num(main.budget_yield)) yld = _num(ct.budget_yield) * _num(rf) / _num(main.budget_yield);
  }
  const area = t ? t.forecastHa : 0;
  return { area, prod: area * yld, yld, reforecast: hasRf, paddocks: t?.paddocks || 0, planted: t?.plantedHa || 0, anyPlan: !!t };
}
function _rowForecast(row) {
  const parts = (row.cropTypes || []).filter(ct => !ct.expected_month).map(_ctForecast);
  const area = parts.reduce((s, p) => s + p.area, 0), prod = parts.reduce((s, p) => s + p.prod, 0);
  const fp = _fcPrice(row, prod);
  return { area, prod, price: fp.price, priceNote: _fcPriceNote(fp, row.unit), priceBasis: fp.basis,
           income: prod * (fp.price || 0), reforecast: parts.some(p => p.reforecast), anyPlan: parts.some(p => p.anyPlan) };
}


// ── Forecast price basis: contracts + 30-day average market price ─────────────
// Per commodity: this season's forward contracts (volume, average price) and the average of
// the daily market price over the 30 days to today (the farm's cotton region where set, else the
// region with most prices; this season's crop year where the feed quotes one).
// Supabase returns at most 1,000 rows per request: page through one commodity at a time
async function _allPrices(ids, from, to, select) {
  const out = [];
  await Promise.all(ids.map(async id => {
    for (let off = 0; off < 50000; off += 1000) {
      const page = await dbSelect('market_prices', `commodity_id=eq.${id}&price_date=gte.${from}&price_date=lte.${to}&select=${select}&order=price_date.asc,id.asc&limit=1000&offset=${off}`).catch(() => []);
      out.push(...page);
      if (page.length < 1000) break;
    }
  }));
  return out;
}
async function _loadMarketBasis(farm, season, asOf = null, names = null) {
  const end = asOf || new Date().toISOString().slice(0, 10);
  const from = new Date(new Date(end + 'T00:00:00Z').getTime() - 30 * 864e5).toISOString().slice(0, 10);
  const harvestYr = String(parseInt(season.slice(0, 4)) + 1);
  const want = names ? new Set(names.map(_norm)) : null;
  const comms = getCommodities().filter(c => !want || want.has(_norm(c.name)));
  const [cons, prices] = await Promise.all([
    dbSelect('forward_contracts', `farm_id=eq.${farm.id}&crop_year=eq.${encodeURIComponent(season)}&select=*`).catch(() => []),
    _allPrices(comms.map(c => c.id), from, end, 'commodity_id,region,grade,price_per_unit,price_date'),
  ]);
  const out = {};
  const pref = farm.settings?.cottonRegion;
  comms.forEach(c => {
    const k = _norm(c.name);
    const cs = cons.filter(x => _norm(x.commodity) === k || x.commodity_id === c.id);
    const qty = cs.reduce((t, x) => t + _num(x.quantity), 0);
    const avgCon = qty ? cs.reduce((t, x) => t + _num(x.quantity) * _num(x.price_per_unit), 0) / qty : null;
    let ps = prices.filter(p => p.commodity_id === c.id);
    const regions = {}; ps.forEach(p => { if (p.region) regions[p.region] = (regions[p.region] || 0) + 1; });
    const region = (pref && regions[pref]) ? pref : Object.entries(regions).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    if (region) ps = ps.filter(p => p.region === region);
    if (ps.some(p => String(p.grade || '') === harvestYr)) ps = ps.filter(p => String(p.grade || '') === harvestYr);
    const byDay = {}; ps.forEach(p => { byDay[p.price_date] = _num(p.price_per_unit); });
    const vals = Object.values(byDay);
    const avg30 = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    if (qty || avg30 != null) out[k] = { contractedQty: qty, contractAvg: avgCon, avg30, days: vals.length, region, from, to: end };
  });
  return out;
}
// Forecast price for a commodity at a given forecast volume
function _fcPrice(row, prod) {
  const m = _plan?.market?.[_norm(row.name)] || {};
  const budget = _num(row.budget_price) || null;
  const cq = Math.min(m.contractedQty || 0, prod || m.contractedQty || 0);
  const open = Math.max(0, (prod || 0) - cq);
  const openPrice = m.avg30 ?? budget;
  if (!prod) return { price: m.contractAvg ?? openPrice ?? budget, basis: m.contractAvg ? 'contracts' : m.avg30 != null ? 'market' : 'budget', m };
  const val = cq * (m.contractAvg || 0) + open * (openPrice || 0);
  const basis = cq && open ? (m.avg30 != null ? 'contracts + market' : 'contracts + budget') : cq ? 'contracts' : m.avg30 != null ? 'market' : 'budget';
  return { price: val / prod, basis, m, cq, open };
}
function _fcPriceNote(fp, unit) {
  const m = fp.m || {};
  const parts = [];
  if (fp.cq) parts.push(`${fN(fp.cq, 0)} ${unit} contracted @ ${fC(m.contractAvg, 2)}`);
  if (fp.open) parts.push(`${fN(fp.open, 0)} ${unit} @ ${m.avg30 != null ? `${fC(m.avg30, 2)} (30-day avg${m.region ? ', ' + esc(m.region) : ''})` : 'budget'}`);
  return parts.join(' · ');
}

// ── Comments beside the livestock card (management_comments, row_key 'income:<id>') ──
function _monthKey(season, m) {
  const y = parseInt(String(season).slice(0, 4));
  return `${m >= 7 ? y : y + 1}-${String(m).padStart(2, '0')}`;
}

// One comment thread per tab. Economics (and cards without tabs) keep the original key
// 'income:<id>', so comments made before threads were split stay where they were;
// other tabs use 'income:<id>#<tab>'.
const _TAB_LABEL = { economics: 'Economics', costs: 'Costs', classes: 'Sales by class', herd: 'Herd', ytd: 'YTD', pipeline: 'Sales pipeline', croptypes: 'Crop types' };
const _commentKey = (id, tab) => tab && tab !== 'economics' ? `income:${id}#${tab}` : `income:${id}`;
const _commentsFor = (id) => (_live?.comments || []).filter(c => c.row_key === `income:${id}` || String(c.row_key || '').startsWith(`income:${id}#`));
const _commentTab = c => String(c.row_key || '').split('#')[1] || 'economics';
function _renderLiveComments(row, toMonth) {
  const L = _live;
  const box = L?.wrap.querySelector(`[data-live-comments="${row.id}"]`);
  if (!box) return;
  const me = getSession()?.user?.id || null;
  const card = box.closest('.mgmt-card');
  const tabs = card ? [...card.querySelectorAll('.mgmt-tab')] : [];
  const tab = tabs.find(t => t.classList.contains('active'))?.dataset.tab || 'economics';
  const key = _commentKey(row.id, tab);
  const list = (L.comments || []).filter(c => c.row_key === key);
  // comment count on each tab
  tabs.forEach(t => {
    const n = (L.comments || []).filter(c => c.row_key === _commentKey(row.id, t.dataset.tab)).length;
    let b = t.querySelector('.mgmt-tab-c');
    if (!n) { b?.remove(); return; }
    if (!b) { b = document.createElement('span'); b.className = 'mgmt-tab-c'; t.appendChild(b); }
    b.textContent = n; b.title = `${n} comment${n === 1 ? '' : 's'} on this tab`;
  });
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const when = ts => {
    const d = new Date(ts);
    return isNaN(d) ? '' : d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const monthTag = mk => mk ? `${MONTHS[parseInt(mk.slice(5)) - 1]} ${mk.slice(2, 4)}` : '';
  box.innerHTML = `
    <div class="mgmt-lc-head">Comments${tabs.length ? ` · ${esc(_TAB_LABEL[tab] || tab)}` : ''} <span>${list.length || ''}</span></div>
    ${L.write ? `
    <div class="mgmt-lc-new">
      <textarea class="mgmt-input mgmt-lc-text" rows="2" placeholder="Add a comment on ${tabs.length ? esc((_TAB_LABEL[tab] || tab).toLowerCase()) + ' ' : ''}for ${MONTHS[toMonth - 1]}…"></textarea>
      <button class="mgmt-btn mgmt-btn--primary mgmt-lc-post">Post</button>
    </div>` : ''}
    <div class="mgmt-lc-list">
      ${list.length ? list.map(c => `
        <div class="mgmt-lc-item">
          <div class="mgmt-lc-meta">
            <strong>${esc(L.profiles[c.created_by] || 'Unknown user')}</strong>
            <span>${when(c.created_at)}</span>
            ${c.month ? `<span class="mgmt-lc-tag">${monthTag(c.month)}</span>` : ''}
            ${L.write && c.created_by && c.created_by === me ? `<button class="mgmt-lc-del" data-lc-del="${c.id}" title="Delete">✕</button>` : ''}
          </div>
          <div class="mgmt-lc-body">${esc(c.comment).replace(/\n/g, '<br>')}</div>
        </div>`).join('') : `<div class="mgmt-lc-empty">No comments yet.</div>`}
    </div>`;

  const post = box.querySelector('.mgmt-lc-post');
  if (post) post.onclick = async () => {
    const ta = box.querySelector('.mgmt-lc-text');
    const text = ta.value.trim();
    if (!text) return;
    post.disabled = true; post.textContent = 'Posting…';
    try {
      await dbInsert('management_comments', {
        farm_id: L.farm.id, season: L.season, month: _monthKey(L.season, toMonth),
        row_key: key, comment: text, created_by: me,
      });
      await _reloadLiveComments();
    } catch (e) {
      console.error(e); toast('Could not save comment', 'error');
      post.disabled = false; post.textContent = 'Post';
    }
  };
  box.querySelectorAll('[data-lc-del]').forEach(b => {
    b.onclick = async () => {
      if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Delete?'; setTimeout(() => { b.dataset.armed = ''; b.textContent = '✕'; }, 3000); return; }
      try { await dbDelete('management_comments', b.dataset.lcDel); await _reloadLiveComments(); }
      catch (e) { toast('Delete failed', 'error'); }
    };
  });
}

async function _reloadLiveComments() {
  const L = _live;
  if (!L?.wrap) return;
  try {
    L.comments = await dbSelect('management_comments', `farm_id=eq.${L.farm.id}&season=eq.${L.season}&row_key=like.income:*&select=*&order=created_at.desc`);
  } catch (e) { return; }
  _renderAllComments(_ytdMonthNow(L.wrap));
}
// Every card with a comments column: crop cards, the grouped Cotton card and livestock
function _renderAllComments(toMonth) {
  if (!_live?.wrap) return;
  _live.wrap.querySelectorAll('[data-live-comments]').forEach(box => _renderLiveComments({ id: box.dataset.liveComments }, toMonth));
  _renderSummary(toMonth);
}


// ── Load crop budgets from the Budget module upload (budgets table) ───────────
// The upload holds enterprise lines like "COTTON DL" with area, yield and price.
// Each line is mapped to a commodity + crop type here (auto-matched, editable),
// then written as Management Report crop types: area_ha, budget_yield; commodity budget_price.
async function _openBudgetLoad(farm, season, incomeRows, cropTypeRows) {
  let lines = [];
  try { lines = await dbSelect('budgets', `farm_id=eq.${farm.id}&season=eq.${encodeURIComponent(season)}&select=*`); }
  catch (e) { toast('Could not read the budget upload', 'error'); return; }
  lines = lines.filter(l => (l.section || 'farming') === 'farming' && (l.area_ha || l.budgeted_yield_per_ha));
  if (!lines.length) { toast(`No crop lines with area or yield in the ${season} budget upload`, 'warning'); return; }

  const comms = getCommodities().filter(c => !c.is_livestock);
  const SYN = { dl: 'dryland', dry: 'dryland', irr: 'irrigated', ir: 'irrigated', irrig: 'irrigated', fs: 'fully', ps: 'partially' };
  const toks = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).map(t => SYN[t] || t);
  const guess = name => {
    const bt = toks(name); let best = null, score = 0;
    comms.forEach(c => getCropTypes(c.id).forEach(ct => {
      const ctT = toks(ct.name), cT = toks(c.name);
      const sc = bt.filter(t => ctT.some(x => x.startsWith(t) || t.startsWith(x))).length * 2 + bt.filter(t => cT.some(x => x.startsWith(t) || t.startsWith(x))).length;
      if (sc > score) { score = sc; best = { comm: c, ct: ct.name }; }
    }));
    return best;
  };
  const isLive = n => /cattle|livestock|sheep|steer|heifer|cow|bull/i.test(n);
  const unitOf = l => { const m = /unit:\s*([a-z]+)/i.exec(l.notes || ''); return m ? (/^bale/i.test(m[1]) ? 'bales' : m[1].toLowerCase() === 't' || /^tonne/i.test(m[1]) ? 't' : m[1]) : null; };
  const commOpts = sel => `<option value="">— Skip —</option>` + comms.map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  const ctOpts = (cid, sel) => { const list = cid ? getCropTypes(cid) : []; return `<option value="">— Select —</option>` + list.map(t => `<option ${t.name === sel ? 'selected' : ''}>${esc(t.name)}</option>`).join(''); };

  const rowsHtml = lines.map((l, i) => {
    const g = isLive(l.commodity) ? null : guess(l.commodity);
    return `<tr data-i="${i}">
      <td style="font-weight:600">${esc(l.commodity)}</td>
      <td class="num">${l.area_ha ? fN(l.area_ha, 1) : '—'}</td><td class="num">${l.budgeted_yield_per_ha ? fN(l.budgeted_yield_per_ha, 2) : '—'}</td>
      <td class="num">${l.budgeted_price ? fC(l.budgeted_price, 2) : '—'}</td><td class="num">${fC(l.budgeted_gross_revenue)}</td>
      <td><select class="mgmt-input bl-comm" style="padding:4px 6px">${commOpts(g?.comm.id)}</select></td>
      <td><select class="mgmt-input bl-ct" style="padding:4px 6px">${ctOpts(g?.comm.id, g?.ct)}</select></td>
    </tr>`;
  }).join('');

  _modal?.remove();
  _modal = document.createElement('div');
  _modal.innerHTML = `
    <div class="mgmt-modal-backdrop">
      <div class="mgmt-modal" style="max-width:1080px;width:96vw">
        <div class="mgmt-modal-header">
          <div class="mgmt-modal-title">Load crop budget from the ${esc(season)} budget upload</div>
          <button class="mgmt-modal-close">✕</button>
        </div>
        <div class="mgmt-modal-body">
          <p style="font-size:12px;color:var(--hint);margin:0 0 10px">Check each budget line goes to the right commodity and crop type, or set it to Skip. Applying sets each crop type's budget area and yield, and the commodity's budget price (production-weighted when several lines share a commodity). Existing crop types with the same name are updated; nothing is deleted. Cattle is set up separately.</p>
          <div style="overflow:auto;max-height:60vh"><table class="mgmt-table" style="min-width:900px">
            <thead><tr><th>Budget line</th><th class="num">Area (ha)</th><th class="num">Yield /ha</th><th class="num">Price</th><th class="num">Budget $</th><th>Commodity</th><th>Crop type</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table></div>
        </div>
        <div class="mgmt-modal-footer">
          <button class="mgmt-btn mgmt-btn--ghost" id="bl-cancel">Cancel</button>
          <button class="mgmt-btn mgmt-btn--primary" id="bl-apply">Apply</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(_modal);
  const close = () => { _modal?.remove(); _modal = null; };
  _modal.querySelector('#bl-cancel').onclick = close;
  _modal.querySelector('.mgmt-modal-close').onclick = close;
  _modal.querySelectorAll('.bl-comm').forEach(sel => sel.addEventListener('change', () => {
    sel.closest('tr').querySelector('.bl-ct').innerHTML = ctOpts(sel.value, null);
  }));

  _modal.querySelector('#bl-apply').onclick = async () => {
    const btn = _modal.querySelector('#bl-apply');
    const picks = [..._modal.querySelectorAll('tbody tr')].map(tr => {
      const l = lines[+tr.dataset.i];
      const cid = tr.querySelector('.bl-comm').value, ct = tr.querySelector('.bl-ct').value;
      return cid ? { l, comm: comms.find(c => c.id === cid), ct } : null;
    }).filter(Boolean);
    if (!picks.length) { toast('Nothing mapped — every line is set to Skip', 'warning'); return; }
    if (picks.some(p => !p.ct)) { toast('Pick a crop type for every mapped line', 'warning'); return; }
    const dup = picks.map(p => p.comm.name + '|' + p.ct).find((k, i, a) => a.indexOf(k) !== i);
    if (dup) { toast(`Two budget lines map to ${dup.replace('|', ' · ')}`, 'warning'); return; }
    btn.disabled = true; btn.textContent = 'Applying…';
    try {
      const byComm = {};
      picks.forEach(p => (byComm[p.comm.name] ||= []).push(p));
      for (const [name, ps] of Object.entries(byComm)) {
        let inc = incomeRows.find(r => r.section === 'farming' && _norm(r.name) === _norm(name));
        const prod = p => _num(p.l.area_ha) * _num(p.l.budgeted_yield_per_ha);
        const wProd = ps.reduce((t, p) => t + (p.l.budgeted_price ? prod(p) : 0), 0);
        const price = wProd ? ps.reduce((t, p) => t + prod(p) * _num(p.l.budgeted_price), 0) / wProd
                            : (ps.find(p => p.l.budgeted_price)?.l.budgeted_price ?? null);
        if (!inc) {
          inc = await dbInsert('mgmt_income', { farm_id: farm.id, season, section: 'farming', name,
            unit: unitOf(ps[0].l) || _unitForCommodity(ps[0].comm) || 't', budget_price: price });
          if (Array.isArray(inc)) inc = inc[0];
        } else if (price != null) {
          await dbUpdate('mgmt_income', inc.id, { budget_price: price, updated_at: new Date().toISOString() });
        }
        for (const p of ps) {
          const payload = { area_ha: _num(p.l.area_ha) || null, budget_yield: _num(p.l.budgeted_yield_per_ha) || null, budget_production: null,
                            notes: `From budget upload: ${p.l.commodity}` };
          const ex = cropTypeRows.find(c => c.income_id === inc.id && _norm(c.crop_type) === _norm(p.ct) && !c.expected_month);
          if (ex) await dbUpdate('mgmt_crop_types', ex.id, { ...payload, updated_at: new Date().toISOString() });
          else await dbInsert('mgmt_crop_types', { income_id: inc.id, farm_id: farm.id, season, crop_type: p.ct, ...payload });
        }
      }
      toast(`Loaded ${picks.length} budget line${picks.length === 1 ? '' : 's'} into the Management Report`, 'success');
      close();
    } catch (e) {
      console.error(e); toast('Load failed: ' + (e.message || e), 'error');
      btn.disabled = false; btn.textContent = 'Apply';
    }
  };
}

function _openLiveClassModal(ct, row, farm, season, items) {
  const isEdit = !!ct?.id;
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const html = `
    <div class="mgmt-modal-backdrop">
      <div class="mgmt-modal">
        <div class="mgmt-modal-header">
          <div class="mgmt-modal-title">${isEdit ? 'Edit' : 'Add'} budget class — ${esc(row.name)}</div>
          <button class="mgmt-modal-close">✕</button>
        </div>
        <div class="mgmt-modal-body">
          <div class="mgmt-form-group">
            <label>Class / mob <span style="color:var(--hint);font-size:10px">use the mob name from Stocktake so actual sales line up</span></label>
            <input id="lc-name" list="lc-mobs" type="text" class="mgmt-input" value="${esc(ct?.crop_type || '')}" placeholder="e.g. Prior Year - Steers">
            <datalist id="lc-mobs">${(items || []).map(i => `<option value="${esc(i.name)}">`).join('')}</datalist>
          </div>
          <div class="mgmt-form-row">
            <div class="mgmt-form-group"><label>Head to sell</label>
              <input id="lc-head" type="number" step="1" class="mgmt-input" value="${ct?.budget_units ?? ''}" placeholder="e.g. 300"></div>
            <div class="mgmt-form-group"><label>Avg weight (kg/hd)</label>
              <input id="lc-kg" type="number" step="1" class="mgmt-input" value="${ct?.budget_yield ?? ''}" placeholder="e.g. 380"></div>
            <div class="mgmt-form-group"><label>Price ($/kg)</label>
              <input id="lc-price" type="number" step="0.01" class="mgmt-input" value="${ct?.price_override ?? ''}" placeholder="e.g. 3.20"></div>
          </div>
          <div class="mgmt-form-row">
            <div class="mgmt-form-group"><label>Sale month</label>
              <select id="lc-month" class="mgmt-input"><option value="">— Spread across year —</option>
                ${_SEASON_MONTHS.map(m => `<option value="${m}" ${ct?.expected_month === m ? 'selected' : ''}>${MONTHS[m-1]}</option>`).join('')}
              </select></div>
            <div class="mgmt-form-group"><label>Budget $</label>
              <div id="lc-total" class="mgmt-input" style="background:var(--page-bg,#f5f7fa);font-weight:600">—</div></div>
          </div>
          <div class="mgmt-form-group"><label>Notes (optional)</label>
            <input id="lc-notes" type="text" class="mgmt-input" value="${esc(ct?.notes || '')}"></div>
        </div>
        <div class="mgmt-modal-footer">
          <button class="mgmt-btn mgmt-btn--ghost" id="lc-cancel">Cancel</button>
          <button class="mgmt-btn mgmt-btn--primary" id="lc-save">${isEdit ? 'Save changes' : 'Add'}</button>
        </div>
      </div>
    </div>`;
  _modal?.remove();
  _modal = document.createElement('div');
  _modal.innerHTML = html;
  document.body.appendChild(_modal);
  const q = sel => _modal.querySelector(sel);
  const close = () => { _modal?.remove(); _modal = null; };
  q('#lc-cancel').onclick = close; q('.mgmt-modal-close').onclick = close;
  const calc = () => {
    const t = _num(q('#lc-head').value) * _num(q('#lc-kg').value) * _num(q('#lc-price').value);
    q('#lc-total').textContent = t ? fC(t) : '—';
  };
  ['#lc-head', '#lc-kg', '#lc-price'].forEach(s => q(s).addEventListener('input', calc));
  calc();
  q('#lc-save').onclick = async () => {
    const name = q('#lc-name').value.trim();
    if (!name) { toast('Enter a class or mob', 'warning'); return; }
    const payload = {
      income_id: row.id, farm_id: farm.id, season, crop_type: name,
      budget_units:   parseFloat(q('#lc-head').value)  || null,
      budget_yield:   parseFloat(q('#lc-kg').value)    || null,
      price_override: parseFloat(q('#lc-price').value) || null,
      expected_month: parseInt(q('#lc-month').value)   || null,
      notes: q('#lc-notes').value.trim() || null,
    };
    try {
      if (isEdit) await dbUpdate('mgmt_crop_types', ct.id, { ...payload, updated_at: new Date().toISOString() });
      else await dbInsert('mgmt_crop_types', payload);
      toast('Saved', 'success');
      close();
    } catch(e) { console.error(e); toast('Save failed', 'error'); }
  };
}

// ── CSS ───────────────────────────────────────────────────────────────────────
function _css() {
  return `<style>
    :root {
      --mgmt-navy:     #1e3a5f;
      --mgmt-green:    #0a7c4e;
      --mgmt-amber:    #a05c00;
      --mgmt-red:      #c0392b;
      --mgmt-blue:     #1a5fb4;
      --mgmt-row-alt:  rgba(0,0,0,.04);
      --mgmt-unpriced: rgba(0,0,0,.08);
      --mgmt-head:     #0b4a6f;   /* CFM heading blue */
      --mgmt-budget-bg: #eceef1;  /* budget columns */
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --mgmt-row-alt:  rgba(255,255,255,.06);
        --mgmt-unpriced: rgba(255,255,255,.12);
        --mgmt-budget-bg: rgba(255,255,255,.07);
      }
    }
    :root[data-theme="dark"] {
      --mgmt-row-alt:  rgba(255,255,255,.06);
      --mgmt-unpriced: rgba(255,255,255,.12);
      --mgmt-budget-bg: rgba(255,255,255,.07);
    }

    /* Layout */
    #mgmt-wrap { display: flex; flex-direction: column; min-height: 100%; }
    .mgmt-loading { padding: 60px; text-align: center; color: var(--hint); }

    /* Top bar */
    .mgmt-topbar {
      background: var(--mgmt-navy);
      padding: 14px 24px;
      display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;
    }
    .mgmt-topbar-title { color: white; font-size: 15px; font-weight: 700; }
    .mgmt-topbar-sub   { color: rgba(255,255,255,.65); font-size: 12px; margin-top: 2px; }
    .mgmt-topbar-meta  { display: flex; align-items: center; gap: 12px; }
    .mgmt-topbar-asof  { color: rgba(255,255,255,.6); font-size: 11px; }

    /* KPI strip */
    .mgmt-kpi-strip {
      background: var(--mgmt-navy);
      padding: 0 24px 16px;
      display: flex; gap: 10px; flex-wrap: wrap;
    }
    .mgmt-kpi {
      flex: 1; min-width: 150px;
      background: rgba(255,255,255,.08);
      border: 1px solid rgba(255,255,255,.12);
      border-radius: 8px;
      padding: 12px 14px;
    }
    .mgmt-kpi-label { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: rgba(255,255,255,.55); margin-bottom: 4px; }
    .mgmt-kpi-value { font-size: 22px; font-weight: 700; }

    /* Body */
    .mgmt-body { padding: 20px 24px; display: flex; flex-direction: column; gap: 24px; box-sizing: border-box; }

    /* Section */
    .mgmt-section { display: flex; flex-direction: column; gap: 12px; }
    .mgmt-section-header { display: flex; align-items: center; justify-content: space-between; }
    .mgmt-section-label { font-size: 11px; text-transform: uppercase; letter-spacing: .1em; color: var(--hint); font-weight: 700; }
    .mgmt-below-line { background: var(--mgmt-amber); color: white; border-radius: 4px; padding: 1px 6px; font-size: 9px; letter-spacing: .05em; margin-left: 6px; }
    .mgmt-carryover-note { font-size: 11px; color: var(--hint); padding: 4px 0 0; }
    .mgmt-section--carryover .mgmt-section-label { color: var(--mgmt-amber); }

    /* Card */
    .mgmt-card {
      background: white;
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    .mgmt-card--carryover { border-color: #f0d080; background: #fffdf5; }
    .mgmt-card-header {
      display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 10px;
      padding: 14px 18px 12px;
      border-bottom: 1px solid var(--border);
    }
    .mgmt-card--collapsed .mgmt-card-header { border-bottom: none; }
    /* Summary-first layout */
    .mgmt-card-header { align-items: center !important; flex-wrap: nowrap !important; cursor: pointer; padding: 10px 16px !important; }
    .mgmt-card-header > div:first-child { width: 240px; flex-shrink: 0; }
    .mgmt-card-header .mgmt-card-title { font-size: 14px; }
    .mgmt-card-header .mgmt-card-sub { font-size: 11px; }
    .mgmt-card-actions, .mgmt-card-header > div:last-child { display: flex; gap: 8px; align-items: center; flex-shrink: 0; flex-wrap: nowrap !important; }
    .mgmt-lastc { flex: 1; min-width: 0; font-size: 12px; color: var(--ink-mid, #44546a); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mgmt-lastc b { font-weight: 600; color: var(--ink); }
    .mgmt-card:not(.mgmt-card--collapsed) > .mgmt-card-header .mgmt-lastc { visibility: hidden; }
    .mgmt-card--collapsed .mgmt-card-header .mgmt-icon-btn { display: none; }
    .mgmt-card--collapsed .mgmt-live-cardnote { display: none; }
    .mgmt-pill { font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px; white-space: nowrap; background: var(--mgmt-row-alt); color: var(--ink-mid, #44546a); }
    .mgmt-pill--up { background: rgba(10,124,78,.1); color: var(--mgmt-green); }
    .mgmt-pill--down { background: rgba(192,57,43,.1); color: var(--mgmt-red); }
    .mgmt-info { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 50%; border: 1px solid var(--border); color: var(--hint); font-size: 10px; font-style: italic; font-weight: 700; font-family: Georgia, serif; cursor: help; flex-shrink: 0; }
    .mgmt-dim { color: var(--hint); }
    .mgmt-tab-c { display: inline-block; margin-left: 5px; min-width: 14px; padding: 0 4px; border-radius: 8px; background: var(--mgmt-head); color: #fff; font-size: 9.5px; font-weight: 700; line-height: 14px; text-align: center; vertical-align: 1px; }
    .mgmt-cost-tools { display: flex; gap: 8px; padding: 10px 12px 12px; }
    .mgmt-cost-table td:first-child { white-space: nowrap; }
    @media (max-width: 900px) { .mgmt-card-header { flex-wrap: wrap !important; } .mgmt-card-header > div:first-child { width: auto; flex: 1; } .mgmt-lastc { display: none; } }
    .mgmt-sum-table tbody tr[data-go] { cursor: pointer; }
    .mgmt-sum-table tbody tr[data-go]:hover td { background-color: var(--mgmt-row-alt); }
    .mgmt-sum-table tbody tr[data-go]:hover td.mgmt-bcol { background: var(--mgmt-budget-bg) !important; filter: brightness(.97); }
    .mgmt-sum-table td:first-child { font-weight: 600; }
    .mgmt-sum-table .mgmt-sum-grand td { border-top: 2px solid var(--mgmt-head); }
    .mgmt-sum-table .mgmt-sum-sep td { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: var(--mgmt-amber); padding-top: 14px; border-bottom: 1px solid var(--border); font-weight: 700; }
    .mgmt-sum-cc { width: 28px; text-align: center; }
    .mgmt-sum-c { display: inline-block; min-width: 18px; padding: 0 5px; border-radius: 9px; background: var(--mgmt-head); color: #fff; font-size: 10px; font-weight: 700; line-height: 16px; }
    .mgmt-section-hint { font-size: 11px; color: var(--hint); }
    .mgmt-section { gap: 8px; }
    .mgmt-section-header { min-height: 30px; }
    .mgmt-collapse-btn {
      background: none; border: 1px solid var(--border); border-radius: 4px;
      color: var(--hint); font-size: 10px; cursor: pointer;
      padding: 2px 7px; line-height: 1.6; flex-shrink: 0;
      transition: background .15s;
    }
    .mgmt-collapse-btn:hover { background: var(--mgmt-row-alt); color: var(--mgmt-navy); }
    .mgmt-card-title { font-size: 15px; font-weight: 700; color: var(--mgmt-navy); }
    .mgmt-card-sub   { font-size: 11px; color: var(--hint); margin-top: 3px; }

    /* Badges */
    .mgmt-badge {
      display: inline-flex; align-items: center;
      padding: 3px 9px; border-radius: 20px; font-size: 11px; font-weight: 600;
    }
    .mgmt-badge-budget   { background: #e3f2fd; color: var(--mgmt-blue);  border: 1px solid #90caf9; }
    .mgmt-badge-actual   { background: #e8f5e9; color: var(--mgmt-green); border: 1px solid #a5d6a7; }
    .mgmt-badge-carryover { background: #fff8e1; color: var(--mgmt-amber); border: 1px solid #ffe082; }

    /* Tabs */
    .mgmt-tabs { display: flex; border-bottom: 1px solid var(--border); padding: 0 18px; }
    .mgmt-tab {
      padding: 10px 14px; font-size: 12px; font-weight: 500; color: var(--hint);
      cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px;
    }
    .mgmt-tab:hover { color: var(--mgmt-navy); }
    .mgmt-tab.active { color: var(--mgmt-navy); border-bottom-color: var(--mgmt-navy); font-weight: 600; }
    .mgmt-tab-panel { padding: 0; }

    /* Tables */
    .mgmt-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .mgmt-table th {
      padding: 7px 12px; font-size: 10px; text-transform: uppercase; letter-spacing: .07em;
      color: var(--hint); font-weight: 600; border-bottom: 2px solid var(--border);
      text-align: left;
    }
    .mgmt-table th.num { text-align: right; }
    /* CFM format: blue heading rows with white text; budget columns grey */
    .mgmt-table thead th { background: var(--mgmt-head) !important; color: #fff !important; border-bottom: 1px solid var(--mgmt-head); }
    .mgmt-table thead th * { color: inherit !important; }
    .mgmt-table thead tr + tr th { border-top: 1px solid rgba(255,255,255,.18); }
    .mgmt-table td.mgmt-bcol { background: var(--mgmt-budget-bg) !important; }
    .mgmt-table td {
      padding: 8px 12px; border-bottom: 1px solid var(--border-light);
      color: var(--ink);
    }
    .mgmt-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .mgmt-table td.actions { text-align: right; white-space: nowrap; }
    .mgmt-table tr:last-child td { border-bottom: none; }
    .mgmt-table-label { color: var(--hint) !important; padding-left: 20px !important; }
    .mgmt-table-group td { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: var(--hint); font-weight: 700; background: var(--page-bg); padding: 6px 12px !important; }
    .mgmt-table-total td { font-weight: 700; border-top: 2px solid var(--border) !important; }

    /* Buttons */
    .mgmt-add-btn {
      background: var(--mgmt-navy); color: white;
      border: none; border-radius: 6px; padding: 6px 14px;
      font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .mgmt-add-btn:hover { opacity: .88; }
    .mgmt-add-btn--amber { background: var(--mgmt-amber); }
    .mgmt-add-btn--sm { background: var(--page-bg); color: var(--mgmt-navy); border: 1px solid var(--border); font-size: 11px; padding: 5px 12px; }
    .mgmt-add-btn--sm:hover { background: var(--border-light); }
    .mgmt-add-btn--sm.mgmt-add-btn--amber { background: #fff8e1; color: var(--mgmt-amber); border-color: #ffe082; }

    .mgmt-icon-btn {
      background: #fff; border: 1px solid #c8d0da; border-radius: 5px;
      padding: 3px 9px; font-size: 12px; cursor: pointer; color: #555e6d;
      font-weight: 500; line-height: 1.4; white-space: nowrap; display: inline-flex;
      align-items: center;
    }
    .mgmt-icon-btn:hover { background: #eef1f5; border-color: #a8b4c0; color: #2c3e50; }
    .mgmt-icon-btn--red { color: #c0392b; border-color: #e8b4b8; background: #fff5f5; }
    .mgmt-icon-btn--red:hover { background: #fce4ec; border-color: #c0392b; }

    .mgmt-row-btn {
      background: none; border: none; font-size: 11px; cursor: pointer;
      color: var(--mgmt-blue); padding: 2px 6px;
    }
    .mgmt-row-btn:hover { text-decoration: underline; }
    .mgmt-row-btn--red { color: var(--mgmt-red); }

    /* Empty state */
    .mgmt-empty {
      background: var(--page-bg); border: 1px dashed var(--border);
      border-radius: 10px; padding: 28px; text-align: center;
      display: flex; flex-direction: column; align-items: center; gap: 10px;
    }
    .mgmt-empty-msg { font-size: 12px; color: var(--hint); }

    /* Modal */
    .mgmt-modal-backdrop {
      position: fixed; inset: 0; z-index: 1000;
      background: rgba(0,0,0,.45); display: flex; align-items: center; justify-content: center;
      padding: 16px;
    }
    .mgmt-modal {
      background: white; border-radius: 12px; width: 100%; max-width: 480px;
      box-shadow: 0 20px 60px rgba(0,0,0,.25);
      display: flex; flex-direction: column; max-height: 90vh;
    }
    .mgmt-modal-header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 16px 20px; border-bottom: 1px solid var(--border);
    }
    .mgmt-modal-title { font-size: 14px; font-weight: 700; color: var(--mgmt-navy); }
    .mgmt-modal-close { background: none; border: none; font-size: 16px; cursor: pointer; color: var(--hint); padding: 4px 8px; }
    .mgmt-modal-body { padding: 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
    .mgmt-modal-footer { padding: 14px 20px; border-top: 1px solid var(--border); display: flex; justify-content: flex-end; gap: 8px; }

    .mgmt-form-group { display: flex; flex-direction: column; gap: 5px; }
    .mgmt-form-group label { font-size: 11px; font-weight: 600; color: var(--hint); text-transform: uppercase; letter-spacing: .05em; }
    .mgmt-form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .mgmt-input {
      border: 1px solid var(--border); border-radius: 6px;
      padding: 7px 10px; font-size: 13px; color: var(--ink);
      background: white; width: 100%; box-sizing: border-box;
    }
    .mgmt-input:focus { outline: 2px solid var(--mgmt-navy); border-color: transparent; }

    .mgmt-btn {
      border-radius: 6px; padding: 7px 18px; font-size: 13px; font-weight: 600; cursor: pointer; border: none;
    }
    .mgmt-btn--primary { background: var(--mgmt-navy); color: white; }
    .mgmt-btn--primary:hover { opacity: .88; }
    .mgmt-btn--ghost { background: none; color: var(--hint); border: 1px solid var(--border); }
    .mgmt-btn--ghost:hover { background: var(--border-light); }

    /* Group card (e.g. Cotton = Lint + Seed) */
    .mgmt-card-group-members {
      font-size: 11px; color: var(--hint); margin-left: 8px;
      font-weight: 400;
    }
    /* Livestock card: compact tables + comments column */
    .mgmt-card--live .mgmt-card-header { padding: 10px 14px 8px; }
    .mgmt-card--live .mgmt-tabs { padding: 0 10px; }
    .mgmt-card--live .mgmt-tab { padding: 7px 10px; font-size: 11.5px; }
    .mgmt-card--live .mgmt-table { font-size: 11.5px; }
    .mgmt-card--live .mgmt-table th { padding: 5px 8px; font-size: 9.5px; }
    .mgmt-card--live .mgmt-table td { padding: 4px 8px; }
    .mgmt-card--live .mgmt-table-label { padding-left: 14px !important; }
    .mgmt-card--live .mgmt-table-group td { padding: 3px 8px !important; font-size: 9.5px; }
    .mgmt-card--live .mgmt-live-note { padding: 6px 12px 8px; font-size: 10.5px; }
    .mgmt-live-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(380px, 40%); }
    .mgmt-live-main { min-width: 0; }
    .mgmt-live-grid--narrow { grid-template-columns: minmax(0, 1fr) minmax(280px, 26%); }
    .mgmt-co-table td.num, .mgmt-oi-table td.num { white-space: nowrap; }
    .mgmt-co-sub { font-size: 10.5px; color: var(--hint); font-weight: 400; margin-top: 1px; }
    @media (max-width: 1100px) { .mgmt-live-grid, .mgmt-live-grid--narrow { grid-template-columns: 1fr; } .mgmt-live-comments { border-left: 0; border-top: 1px solid var(--border); } }
    .mgmt-live-comments { border-left: 1px solid var(--border); background: var(--page-bg, #f7f9fb); display: flex; flex-direction: column; max-height: 460px; min-width: 0; }
    .mgmt-lc-head { padding: 8px 12px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .07em; color: var(--hint); border-bottom: 1px solid var(--border); }
    .mgmt-lc-head span { margin-left: 4px; color: var(--ink-mid, #44546a); }
    .mgmt-lc-new { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
    .mgmt-lc-new textarea { font-family: inherit; font-size: 12px; resize: vertical; min-height: 44px; width: 100%; box-sizing: border-box; }
    .mgmt-lc-new .mgmt-btn { align-self: flex-end; padding: 4px 14px; font-size: 12px; }
    .mgmt-lc-list { overflow-y: auto; flex: 1; }
    .mgmt-lc-item { padding: 8px 12px; border-bottom: 1px solid var(--border-light, #eef1f4); }
    .mgmt-lc-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: var(--hint); }
    .mgmt-lc-meta strong { color: var(--ink); font-weight: 600; }
    .mgmt-lc-tag { background: #e8eef6; color: #1e3a5f; border-radius: 8px; padding: 0 6px; font-size: 10px; }
    .mgmt-lc-del { margin-left: auto; background: none; border: none; color: var(--hint); cursor: pointer; font-size: 10px; }
    .mgmt-lc-body { font-size: 12px; color: var(--ink); margin-top: 3px; line-height: 1.4; white-space: normal; overflow-wrap: anywhere; }
    .mgmt-lc-empty { padding: 14px 12px; font-size: 12px; color: var(--hint); }
    @media (max-width: 900px) {
      .mgmt-live-grid { grid-template-columns: 1fr; }
      .mgmt-live-comments { border-left: none; border-top: 1px solid var(--border); max-height: none; }
    }
    .mgmt-add-btn--ghost { background: transparent !important; color: var(--mgmt-blue, #1a5fb4) !important; border: 1px solid var(--border) !important; }
    .mgmt-oi-act { background:none; border:0; padding:0; font:inherit; color:var(--blue,#1d4ed8); cursor:pointer; text-decoration:underline dotted; }
    .mgmt-oi-wait { color:var(--hint); }
    .mgmt-oi-table th { white-space:nowrap; }
    .mgmt-fc-note { font-size: 10px; color: var(--hint); font-weight: 400; white-space: normal; max-width: 210px; margin-left: auto; line-height: 1.3; }
    .mgmt-live-main { overflow-x: auto; }
    .mgmt-inline-actions { margin-left: 8px; display: inline-flex; gap: 4px; vertical-align: middle; }
    .mgmt-inline-actions .mgmt-row-btn { font-size: 10px; padding: 1px 6px; }
    .mgmt-plan-warn { margin: 0 0 10px; padding: 8px 12px; border: 1px solid #fcd34d; background: #fffbeb; color: #92400e; border-radius: 8px; font-size: 12px; }
    .mgmt-live-cardnote { margin-top: 4px; font-size: 12px; color: var(--ink-mid, #44546a); font-style: italic; max-width: 640px; }
    .mgmt-live-linenote { margin-top: 2px; font-size: 11px; color: var(--ink-mid, #44546a); font-weight: 400; font-style: italic; }
    .mgmt-live-note { padding: 8px 18px 12px; font-size: 11px; color: var(--hint); }
    .mgmt-header-kpis { display: flex; gap: 20px; align-items: flex-end; }
    .mgmt-hkpi { text-align: right; }
    .mgmt-hkpi-label { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: var(--hint); }
    .mgmt-hkpi-val { font-size: 14px; font-weight: 700; color: var(--mgmt-navy); margin-top: 2px; }
    .mgmt-group-members { display: flex; flex-direction: column; }
    .mgmt-group-member { border-top: 1px solid var(--border); }
    .mgmt-group-member-label {
      font-size: 10px; text-transform: uppercase; letter-spacing: .07em;
      color: var(--mgmt-blue); font-weight: 700;
      padding: 8px 18px 0;
    }
    /* Strip the outer card border/radius from nested farming cards inside a group */
    .mgmt-group-member .mgmt-card {
      border: none; border-radius: 0; box-shadow: none;
    }

    /* YTD month selector in topbar */
    .mgmt-ytd-label {
      color: rgba(255,255,255,.65); font-size: 11px;
    }
    .mgmt-ytd-sel {
      background: rgba(255,255,255,.15); color: white;
      border: 1px solid rgba(255,255,255,.25); border-radius: 6px;
      padding: 4px 8px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .mgmt-ytd-sel option { background: #1e3a5f; color: white; }

    /* YTD status chip on card headers */
    .mgmt-ytd-chip {
      display: inline-flex; align-items: center;
      padding: 3px 9px; border-radius: 20px;
      font-size: 11px; font-weight: 700;
      background: rgba(0,0,0,.08); color: var(--hint);
      border: 1px solid var(--border); cursor: default;
    }
    .mgmt-ytd-chip.on-track  { background: #d4edda; color: #155724; border-color: #a5d6a7; }
    .mgmt-ytd-chip.behind    { background: #fff3cd; color: #856404; border-color: #ffc107; }
    .mgmt-ytd-chip.at-risk   { background: #f8d7da; color: #842029; border-color: #f5c6cb; }
    .mgmt-ytd-chip.no-schedule { background: rgba(0,0,0,.06); color: var(--hint); border-color: var(--border); }

    /* YTD panel */
    .mgmt-ytd-panel { padding: 14px 18px; }
    .mgmt-ytd-loading { color: var(--hint); font-size: 12px; padding: 20px; text-align: center; }
    .mgmt-ytd-kpis {
      display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px;
    }
    .mgmt-ytd-kpi {
      flex: 1; min-width: 120px;
      background: var(--mgmt-row-alt); border: 1px solid var(--border);
      border-radius: 8px; padding: 10px 12px;
    }
    .mgmt-ytd-kpi-label { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: var(--hint); margin-bottom: 3px; }
    .mgmt-ytd-kpi-val   { font-size: 16px; font-weight: 700; }
    .mgmt-ytd-table { width: 100%; border-collapse: collapse; font-size: 12px; margin-top: 8px; }
    .mgmt-ytd-table th {
      padding: 6px 10px; font-size: 10px; text-transform: uppercase; letter-spacing: .07em;
      color: var(--hint); font-weight: 600; border-bottom: 2px solid var(--border); text-align: left;
    }
    .mgmt-ytd-table th.num { text-align: right; }
    .mgmt-ytd-table td { padding: 7px 10px; border-bottom: 1px solid var(--border-light); }
    .mgmt-ytd-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
    .mgmt-ytd-table tr.future td { opacity: .45; font-style: italic; }
    .mgmt-ytd-table tr.current td { font-weight: 600; }
    .mgmt-ytd-no-sched {
      background: var(--mgmt-row-alt); border: 1px dashed var(--border);
      border-radius: 8px; padding: 14px 16px; font-size: 12px; color: var(--hint);
      margin-bottom: 10px;
    }

    @media (max-width: 600px) {
      .mgmt-body { padding: 14px 14px; }
      .mgmt-form-row { grid-template-columns: 1fr; }
      .mgmt-header-kpis { gap: 10px; }
    }
  </style>`;
}
