// modules/operations/operations.js
// Operations module — Planting Records (tab 1); Fertiliser, Deliveries to follow.
// Data: planting_sessions + planting_rows tables in Supabase.
// Chemicals stored as JSONB array [{name, litres}] on each row — free-text, autocompleted from history.
// Crop plan link: informational only — no auto-write back to crop_plan_entries.

import { dbSelect, dbInsert, dbUpdate, dbDelete, dbDeleteWhere, getSession } from '../../js/supabase-client.js?v=1794969436166';
import { getActiveFarm, getActiveSeason, canWrite } from '../../js/app-state.js?v=1794969436166';
import { toast, openModal, formatDate } from '../../js/ui.js?v=1794969436166';
import { loadCommodities, getCommodities, getCropTypes } from '../../js/commodities.js?v=1794969436166';

// ── Module state ──────────────────────────────────────────────────────────────
let _container       = null;
let _sessions        = [];    // planting_sessions for active farm+season
let _allRows         = {};    // { [sessionId]: planting_rows[] }
let _paddocks        = [];    // from paddocks table
let _cropPlan        = [];    // from crop_plan_entries for active farm+season
let _seedItems       = [];    // stock_items where is_seed=true for active farm
let _knownChems      = [];    // distinct chemical names from all rows — for autocomplete
let _activeSessionId = null;  // which session is open in detail view
let _view            = 'list'; // 'list' | 'detail'

// ── Mount ─────────────────────────────────────────────────────────────────────
export async function mount(container) {
  _container = container;
  _container.innerHTML = `<div style="padding:24px;color:var(--hint);font-size:14px">Loading operations…</div>`;
  await _loadAll();
  _render();
}

// ── Data loading ──────────────────────────────────────────────────────────────
async function _loadAll() {
  const farmId = getActiveFarm()?.id;
  const season = getActiveSeason();
  if (!farmId) return;

  await loadCommodities().catch(() => {});

  const [sessions, paddocks, cropPlan, seedItems] = await Promise.all([
    dbSelect('planting_sessions',
      `farm_id=eq.${farmId}&season_label=eq.${encodeURIComponent(season)}&order=created_at.desc`
    ).catch(() => []),
    dbSelect('paddocks', `farm_id=eq.${farmId}&order=name.asc`).catch(() => []),
    dbSelect('crop_plan_entries', `farm_id=eq.${farmId}&order=paddock_name.asc`).catch(() => []),
    dbSelect('stock_items',
      `farm_id=eq.${farmId}&is_seed=eq.true&active=eq.true&order=subgroup.asc,name.asc`
    ).catch(() => []),
  ]);

  _sessions  = sessions;
  _paddocks  = paddocks;
  _cropPlan  = cropPlan;
  _seedItems = seedItems;

  // Load rows for all sessions in parallel
  _allRows = {};
  if (sessions.length) {
    const rowSets = await Promise.all(
      sessions.map(s =>
        dbSelect('planting_rows',
          `session_id=eq.${s.id}&order=created_at.asc`
        ).catch(() => [])
      )
    );
    sessions.forEach((s, i) => { _allRows[s.id] = rowSets[i]; });
  }

  // Build known chemical names for autocomplete
  _buildKnownChems();
}

function _buildKnownChems() {
  const names = new Set();
  Object.values(_allRows).forEach(rows => {
    rows.forEach(row => {
      (row.chemicals || []).forEach(c => { if (c.name) names.add(c.name); });
    });
  });
  _knownChems = [...names].sort();
  // Always include common defaults if not already present
  ['Telstar', 'Fipronil', 'Zinc', 'Water'].forEach(n => { if (!names.has(n)) _knownChems.push(n); });
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function _sessionRows(sessionId) { return _allRows[sessionId] || []; }

function _sessionTotalHa(sessionId) {
  return (_allRows[sessionId] || []).reduce((t, r) => t + (parseFloat(r.hectares) || 0), 0);
}
// Area that counts as planted: replant sessions re-sow failed or damaged ground already counted,
// so they never add hectares (their seed is still real usage in stocktake)
function _countedHa(s) { return s?.is_replant ? 0 : _sessionTotalHa(s.id); }

function _sessionTotalBags(sessionId) {
  return (_allRows[sessionId] || []).reduce((t, r) => t + (parseInt(r.cotton_bags) || 0), 0);
}

function _sessionTotalKg(sessionId, session) {
  const kgPerBag = parseFloat(session?.kg_per_bag) || 20;
  return (_allRows[sessionId] || []).reduce((t, r) => {
    const bagKg  = (parseInt(r.cotton_bags) || 0) * kgPerBag;
    const bulkKg = parseFloat(r.bulk_kg) || 0;
    return t + bagKg + bulkKg;
  }, 0);
}

// Find a matching crop plan entry for a given field/sub_block/season
function _findCropPlan(fieldName, subBlock, seasonLabel) {
  return _cropPlan.find(c =>
    c.paddock_name === fieldName &&
    (c.sub_block || '') === (subBlock || '') &&
    (c.season_label === seasonLabel ||
     (seasonLabel && c.season_label && c.season_label.endsWith(seasonLabel)))
  ) || null;
}

// Most recent row date across all sessions
function _lastRowDate(sessionId) {
  const rows = _allRows[sessionId] || [];
  if (!rows.length) return null;
  return rows[rows.length - 1].row_date;
}

function _fmtDate(d) {
  if (!d) return '—';
  const dt = new Date(d + 'T00:00:00');
  return dt.toLocaleDateString('en-AU', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function _todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function _nowHHMM() {
  const d = new Date();
  return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
}

// ── Top-level render ──────────────────────────────────────────────────────────
function _render() {
  if (!_container) return;
  _container.innerHTML = _view === 'list' ? _renderList() : _renderDetail();
  _wireEvents();
}

// ── LIST VIEW ─────────────────────────────────────────────────────────────────
function _renderList() {
  const farmId = getActiveFarm()?.id;
  const season = getActiveSeason();

  // Summary stats
  const totalHa    = _sessions.reduce((t, s) => t + _countedHa(s), 0);
  const openCount  = _sessions.filter(s => s.status === 'open').length;

  // Crop plan total ha for active season
  const cpSeason = _cropPlan.filter(c =>
    c.season_label === season || (season && c.season_label && c.season_label.endsWith(season))
  );
  const cpTotalHa = cpSeason.reduce((t, c) => t + (parseFloat(c.planned_ha) || 0), 0);
  const pctDone   = cpTotalHa > 0 ? Math.round((totalHa / cpTotalHa) * 100) : null;

  const statsHtml = `
    <div style="display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap">
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px 18px;flex:1;min-width:120px">
        <div style="font-size:11px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px">Total Planted</div>
        <div style="font-family:var(--font-head,sans-serif);font-size:22px;font-weight:700;font-variant-numeric:tabular-nums">${totalHa.toFixed(1)} <span style="font-size:14px;color:var(--hint)">ha</span></div>
        <div style="font-size:11px;color:var(--hint);margin-top:2px">${_sessions.length} session${_sessions.length !== 1 ? 's' : ''} · ${esc(season)}</div>
      </div>
      ${cpTotalHa > 0 ? `
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px 18px;flex:1;min-width:120px">
        <div style="font-size:11px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px">vs Crop Plan</div>
        <div style="font-family:var(--font-head,sans-serif);font-size:18px;font-weight:700;font-variant-numeric:tabular-nums;color:var(--green)">${totalHa.toFixed(1)} / ${cpTotalHa.toFixed(0)} <span style="font-size:12px;color:var(--hint)">ha</span></div>
        <div style="font-size:11px;color:var(--hint);margin-top:2px">${pctDone}% complete</div>
      </div>` : ''}
      <div style="background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px 18px;flex:1;min-width:120px">
        <div style="font-size:11px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px">Open Sessions</div>
        <div style="font-family:var(--font-head,sans-serif);font-size:22px;font-weight:700;color:${openCount > 0 ? 'var(--amber)' : 'var(--hint)'}">${openCount}</div>
        <div style="font-size:11px;color:var(--hint);margin-top:2px">${openCount > 0 ? 'In progress' : 'All closed'}</div>
      </div>
    </div>`;

  const sessionCards = _sessions.length === 0
    ? `<div style="text-align:center;padding:48px 24px;color:var(--hint)">
         <div style="font-size:32px;margin-bottom:12px">🌱</div>
         <div style="font-size:15px;font-weight:600;margin-bottom:4px">No planting sessions yet</div>
         <div style="font-size:13px">Start a new session when planting begins for a paddock.</div>
       </div>`
    : _sessions.map(s => {
        const rows    = _sessionRows(s.id);
        const totalHa = _sessionTotalHa(s.id);
        const cp      = s.crop_plan_entry_id
          ? _cropPlan.find(c => c.id === s.crop_plan_entry_id)
          : _findCropPlan(s.field_name, s.sub_block, s.season_label);
        const cpHa    = cp ? (parseFloat(cp.planned_ha) || 0) : 0;
        const remaining = cpHa > 0 ? cpHa - totalHa : null;
        const isOpen  = s.status === 'open';

        return `
        <div class="ops-session-card" data-session-id="${esc(s.id)}"
          style="background:var(--surface);border:1px solid var(--border);border-radius:8px;
            margin-bottom:10px;cursor:pointer;overflow:hidden;
            box-shadow:0 1px 3px rgba(0,0,0,.07)">
          <div style="display:flex;align-items:center;gap:12px;padding:14px 16px">
            <div style="width:8px;height:8px;border-radius:50%;flex-shrink:0;background:${isOpen ? 'var(--green)' : 'var(--hint)'}"></div>
            <div style="flex:1;min-width:0">
              <div style="font-weight:700;font-size:15px">
                ${esc(s.field_name)}${s.sub_block ? ` <span style="font-size:12px;color:var(--hint);font-weight:400">· ${esc(s.sub_block)}</span>` : ''}
              </div>
              <div style="font-size:12px;color:var(--fg2);margin-top:2px">
                ${[s.commodity, s.crop_type, s.variety && `Var: ${s.variety}`, s.auslot_default && `Lot: ${s.auslot_default}`, s.operator_default].filter(Boolean).join(' · ')}
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:5px">
                <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:20px;background:${isOpen ? 'var(--green-bg)' : 'var(--surface2)'};color:${isOpen ? 'var(--green)' : 'var(--hint)'}">
                  ${isOpen ? '● Open' : 'Closed'}
                </span>
                ${s.is_replant ? `<span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:20px;background:var(--amber-bg);color:var(--amber);border:1px solid var(--amber-border)">↩ Replant</span>` : ''}
                ${cp ? `<span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:20px;background:var(--blue-bg);color:var(--blue)">Linked to crop plan</span>` : ''}
                ${remaining !== null && remaining > 0 && isOpen ? `<span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:20px;background:var(--amber-bg);color:var(--amber);border:1px solid var(--amber-border)">⚠ ${remaining.toFixed(1)} ha remaining</span>` : ''}
                ${remaining !== null && remaining < 0 ? `<span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:20px;background:var(--red-bg);color:var(--red)">⚠ ${Math.abs(remaining).toFixed(1)} ha over plan</span>` : ''}
              </div>
            </div>
            <div style="text-align:right;flex-shrink:0">
              <div style="font-size:18px;font-weight:700;font-variant-numeric:tabular-nums">${totalHa.toFixed(1)}</div>
              <div style="font-size:11px;color:var(--hint)">ha entered</div>
              <div style="font-size:11px;color:var(--hint);margin-top:1px">${rows.length} row${rows.length !== 1 ? 's' : ''}</div>
            </div>
          </div>
        </div>`;
      }).join('');

  return `
    <div style="padding:24px">
      <div style="display:flex;gap:0;border-bottom:2px solid var(--border);margin-bottom:24px">
        <div style="padding:8px 16px;font-size:13px;font-weight:700;color:var(--blue);border-bottom:2px solid var(--blue);margin-bottom:-2px">Planting</div>
        <div style="padding:8px 16px;font-size:13px;font-weight:600;color:var(--hint)">Fertiliser <span style="font-size:10px;padding:1px 5px;background:var(--border);border-radius:20px;margin-left:4px">coming soon</span></div>
        <div style="padding:8px 16px;font-size:13px;font-weight:600;color:var(--hint)">Deliveries <span style="font-size:10px;padding:1px 5px;background:var(--border);border-radius:20px;margin-left:4px">coming soon</span></div>
      </div>

      ${statsHtml}

      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px">
        <h2 style="margin:0;font-size:18px;font-weight:700">Planting Sessions</h2>
        ${canWrite() ? `<button id="ops-new-session-btn" class="btn btn-primary" style="display:inline-flex;align-items:center;gap:6px;padding:8px 16px;font-size:13px;font-weight:600;background:var(--blue);color:#fff;border:none;border-radius:8px;cursor:pointer">
          <span style="font-size:16px;line-height:1">+</span> New Session
        </button>` : ''}
      </div>

      ${sessionCards}
    </div>`;
}

// ── DETAIL VIEW ───────────────────────────────────────────────────────────────
function _renderDetail() {
  const session = _sessions.find(s => s.id === _activeSessionId);
  if (!session) return `<div style="padding:24px;color:var(--hint)">Session not found.</div>`;

  const rows    = _sessionRows(session.id);
  const totalHa = _sessionTotalHa(session.id);
  const totalBags = _sessionTotalBags(session.id);
  const isOpen  = session.status === 'open';

  // Crop plan link
  const cp = session.crop_plan_entry_id
    ? _cropPlan.find(c => c.id === session.crop_plan_entry_id)
    : _findCropPlan(session.field_name, session.sub_block, session.season_label);
  const cpHa = cp ? (parseFloat(cp.planned_ha) || 0) : 0;
  const remaining = cpHa > 0 ? cpHa - totalHa : null;
  const pct = cpHa > 0 ? Math.min(100, (totalHa / cpHa) * 100) : null;

  // Date change warning
  const lastDate = _lastRowDate(session.id);
  const today    = _todayISO();
  const dateChanged = lastDate && lastDate !== today;

  // Crop plan banner
  const cpBanner = cp ? `
    <div style="display:flex;align-items:flex-start;gap:10px;padding:10px 14px;border-radius:8px;margin-bottom:12px;background:var(--blue-bg);font-size:13px;line-height:1.4">
      <div style="font-size:15px;flex-shrink:0;margin-top:1px">📋</div>
      <div>
        <div style="font-weight:700;color:var(--blue);margin-bottom:2px">Crop Plan: ${esc(session.field_name)}${session.sub_block ? ` · ${esc(session.sub_block)}` : ''} · ${esc(session.season_label)}</div>
        <div style="color:var(--blue)">Planned <strong>${cpHa.toFixed(1)} ha</strong>${cp.commodity ? ` ${esc(cp.commodity)}` : ''}${cp.variety ? ` · Variety ${esc(cp.variety)}` : ''} · Status: <strong>${esc(cp.status || '—')}</strong></div>
      </div>
    </div>` : '';

  // Date changed banner
  const dateBanner = dateChanged ? `
    <div style="display:flex;align-items:flex-start;gap:10px;padding:10px 14px;border-radius:8px;margin-bottom:12px;background:var(--amber-bg);border:1px solid var(--amber-border);font-size:13px;line-height:1.4;color:var(--amber)">
      <div style="font-size:15px;flex-shrink:0;margin-top:1px">⚠</div>
      <div>
        <div style="font-weight:700;margin-bottom:2px">Date has changed from last row</div>
        <div>Last row: <strong>${_fmtDate(lastDate)}</strong>. Today: <strong>${_fmtDate(today)}</strong>. The Date field below is pre-filled with today — check it before adding a row.</div>
      </div>
    </div>` : '';

  // Over-plan banner
  const overBanner = remaining !== null && remaining < 0 ? `
    <div style="display:flex;align-items:flex-start;gap:10px;padding:10px 14px;border-radius:8px;margin-bottom:12px;background:var(--red-bg);border:1px solid var(--red);font-size:13px;line-height:1.4;color:var(--red)">
      <div style="font-size:15px;flex-shrink:0;margin-top:1px">⚠</div>
      <div>
        <div style="font-weight:700;margin-bottom:2px">${Math.abs(remaining).toFixed(1)} ha over crop plan</div>
        <div>Planted <strong>${totalHa.toFixed(1)} ha</strong> against a plan of <strong>${cpHa.toFixed(1)} ha</strong>. Confirm this is intentional.</div>
      </div>
    </div>` : '';

  // Progress bar
  const progressHtml = pct !== null ? `
    <div style="margin-top:12px">
      <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--fg2);margin-bottom:4px">
        <span>Planted: <strong>${totalHa.toFixed(1)} ha</strong></span>
        <span>Planned: ${cpHa.toFixed(1)} ha</span>
      </div>
      <div style="background:var(--border);border-radius:99px;height:6px;overflow:hidden">
        <div style="height:100%;border-radius:99px;background:${pct >= 100 ? 'var(--amber)' : 'var(--green)'};width:${Math.min(100, pct).toFixed(1)}%;transition:width .3s"></div>
      </div>
      <div style="font-size:11px;color:var(--hint);margin-top:3px">${pct.toFixed(0)}% complete${remaining > 0 ? ` · ${remaining.toFixed(1)} ha remaining` : remaining < 0 ? ` · ${Math.abs(remaining).toFixed(1)} ha over plan` : ' · Complete'}</div>
    </div>` : '';

  // Session header card
  const headerCard = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:16px 20px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.07)">
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:10px">
        <div>
          <div style="font-size:20px;font-weight:700">${esc(session.field_name)}${session.sub_block ? ` <span style="font-size:14px;color:var(--hint);font-weight:400">· ${esc(session.sub_block)}</span>` : ''}</div>
          ${session.previous_field ? `<div style="font-size:12px;color:var(--fg2);margin-top:2px">Previous field: ${esc(session.previous_field)} · ${esc(session.season_label)}</div>` : ''}
        </div>
        <div style="display:flex;gap:8px;align-items:flex-start;flex-shrink:0">
          ${session.is_replant ? `<span style="font-size:12px;font-weight:600;padding:4px 10px;border-radius:20px;background:var(--amber-bg);color:var(--amber);border:1px solid var(--amber-border)">↩ Replant</span>` : ''}
          <span style="font-size:12px;font-weight:600;padding:4px 10px;border-radius:20px;background:${isOpen ? 'var(--green-bg)' : 'var(--surface2)'};color:${isOpen ? 'var(--green)' : 'var(--hint)'}">
            ${isOpen ? '● Open' : 'Closed'}
          </span>
          ${canWrite() ? `<button id="ops-edit-header-btn" style="font-size:12px;font-weight:600;padding:4px 10px;border-radius:6px;border:1px solid var(--border);background:transparent;color:var(--fg2);cursor:pointer">Edit header</button>` : ''}
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:12px">
        ${(() => {
          // Variety/commodity from rows is authoritative; fall back to session header
          const rowsForHeader = _sessionRows(session.id);
          const rowVarieties  = [...new Set(rowsForHeader.map(r => r.variety).filter(Boolean))];
          const rowCommodities = [...new Set(rowsForHeader.map(r => r.commodity).filter(Boolean))];
          const displayVariety   = rowVarieties.length   ? rowVarieties.join(', ')   : (session.variety || null);
          const displayCommodity = rowCommodities.length ? rowCommodities.join(', ') : (session.commodity || null);
          const totalBagsHdr = rowsForHeader.reduce((t, r) => t + (parseInt(r.cotton_bags) || 0), 0);
          return [
            ['Commodity', displayCommodity],
            ['Crop type', session.crop_type],
            ['Variety', displayVariety],
            ['Operator', session.operator_default],
            ['Seed in rows', totalBagsHdr > 0 ? `${totalBagsHdr} bags` : null],
            ['Water In', session.water_in_litres != null ? `${session.water_in_litres} L` : null],
          ].filter(([,v]) => v).map(([l, v]) => `
            <div>
              <div style="font-size:11px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">${l}</div>
              <div style="font-size:14px;font-weight:500">${esc(v)}</div>
            </div>`).join('');
        })()}
      </div>
      ${progressHtml}
    </div>`;

  // Add row form (only when open)
  const addRowForm = isOpen && canWrite() ? _renderAddRowForm(session) : '';

  // Rows table
  const rowsHtml = rows.length === 0
    ? `<div style="text-align:center;padding:32px;color:var(--hint);font-size:13px">No rows yet — use the form above to add the first planter fill.</div>`
    : (() => {
        // Collect all chemical names used in this session for column display
        const chemNames = [...new Set(rows.flatMap(r => (r.chemicals || []).map(c => c.name).filter(Boolean)))];

        const kgPerBag = parseFloat(session.kg_per_bag) || 20;
        const rowHtmls = [...rows].reverse().map(row => {
          const operator = row.operator || session.operator_default;
          const auslot   = row.auslot_override || session.auslot_default;
          const bulkKg   = parseFloat(row.bulk_kg) || 0;
          const rowKg    = (parseInt(row.cotton_bags) || 0) * kgPerBag + bulkKg;
          const rowHa    = parseFloat(row.hectares) || 0;
          const kgHa     = rowHa > 0 && rowKg > 0 ? (rowKg / rowHa).toFixed(1) : '—';
          return `<tr class="ops-row-tr" data-row-id="${esc(row.id)}">
            <td style="padding:10px 12px;white-space:nowrap">${_fmtDate(row.row_date)}</td>
            <td style="padding:10px 12px;color:var(--fg2)">${esc(row.row_time || '—')}</td>
            <td style="padding:10px 12px">${esc(operator || '—')}</td>
            <td style="padding:10px 12px;color:var(--fg2);font-size:13px">${esc(row.variety || '—')}</td>
            <td style="padding:10px 12px;font-weight:700;font-variant-numeric:tabular-nums;text-align:right">${row.hectares != null ? parseFloat(row.hectares).toFixed(2) : '—'}</td>
            <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums">${row.cotton_bags != null ? row.cotton_bags : '—'}</td>
            <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums;color:${bulkKg > 0 ? 'var(--fg)' : 'var(--hint)'}">${bulkKg > 0 ? bulkKg.toFixed(0) : '—'}</td>
            <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums;font-weight:600">${rowKg > 0 ? rowKg.toFixed(0) : '—'}</td>
            <td style="padding:10px 12px;text-align:right;font-variant-numeric:tabular-nums;font-weight:600;color:${kgHa !== '—' ? 'var(--fg)' : 'var(--hint)'}">${kgHa !== '—' ? kgHa : '—'}</td>
            <td style="padding:10px 12px;color:var(--hint);font-size:12px">${esc(auslot || '—')}</td>
            <td style="padding:10px 12px">
              ${(row.chemicals || []).map(c =>
                `<span style="display:inline-flex;align-items:center;gap:3px;font-size:11px;padding:2px 7px;border-radius:20px;background:var(--blue-bg);color:var(--blue);margin:1px">${esc(c.name)} ${c.litres != null ? `${c.litres} L` : ''}</span>`
              ).join('') || '<span style="color:var(--hint)">—</span>'}
            </td>
            ${canWrite() ? `<td style="padding:10px 12px"><button class="ops-edit-row-btn" data-row-id="${esc(row.id)}" style="font-size:12px;padding:4px 8px;border-radius:6px;border:1px solid var(--border);background:transparent;color:var(--fg2);cursor:pointer">Edit</button></td>` : '<td></td>'}
          </tr>`;
        }).join('');

        return `
          <div style="background:var(--surface);border:1px solid var(--border);border-radius:8px;overflow:hidden;margin-bottom:16px">
            <div style="padding:12px 16px;font-weight:700;font-size:13px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center">
              <span>Rows entered <span style="font-size:12px;color:var(--hint);font-weight:400">· ${rows.length} row${rows.length !== 1 ? 's' : ''} · most recent first</span></span>
            </div>
            <div style="overflow-x:auto">
              <table style="width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums">
                <thead>
                  <tr style="background:var(--surface2)">
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:left;white-space:nowrap;border-bottom:1px solid var(--border)">Date</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:left;white-space:nowrap;border-bottom:1px solid var(--border)">Time</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:left;white-space:nowrap;border-bottom:1px solid var(--border)">Operator</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:left;white-space:nowrap;border-bottom:1px solid var(--border)">Variety</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:right;white-space:nowrap;border-bottom:1px solid var(--border)">Ha</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:right;white-space:nowrap;border-bottom:1px solid var(--border)">Bags</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:right;white-space:nowrap;border-bottom:1px solid var(--border)">Bulk kg</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:right;white-space:nowrap;border-bottom:1px solid var(--border)">Total kg</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:right;white-space:nowrap;border-bottom:1px solid var(--border)">kg/ha</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:left;white-space:nowrap;border-bottom:1px solid var(--border)">AusLot</th>
                    <th style="padding:8px 12px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:left;border-bottom:1px solid var(--border)">Chemicals</th>
                    <th style="border-bottom:1px solid var(--border)"></th>
                  </tr>
                </thead>
                <tbody id="ops-rows-body">
                  ${rowHtmls}
                  <tr style="background:var(--surface2)">
                    <td colspan="3" style="padding:10px 12px;font-weight:700;border-top:2px solid var(--border)">Total</td>
                    <td style="padding:10px 12px;font-weight:700;text-align:right;border-top:2px solid var(--border);font-variant-numeric:tabular-nums">${totalHa.toFixed(2)}</td>
                    <td style="padding:10px 12px;font-weight:700;text-align:right;border-top:2px solid var(--border);font-variant-numeric:tabular-nums">${totalBags}</td>
                    <td style="padding:10px 12px;font-weight:700;text-align:right;border-top:2px solid var(--border);font-variant-numeric:tabular-nums">${rows.reduce((t,r) => t + (parseFloat(r.bulk_kg)||0), 0).toFixed(0)}</td>
                    <td style="padding:10px 12px;font-weight:700;text-align:right;border-top:2px solid var(--border);font-variant-numeric:tabular-nums">${_sessionTotalKg(session.id, session).toFixed(0)} kg</td>
                    <td style="padding:10px 12px;font-weight:700;text-align:right;border-top:2px solid var(--border);font-variant-numeric:tabular-nums">${totalHa > 0 && _sessionTotalKg(session.id, session) > 0 ? (_sessionTotalKg(session.id, session) / totalHa).toFixed(1) : '—'}</td>
                    <td colspan="2" style="border-top:2px solid var(--border)"></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>`;
      })();

  const footerBtns = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:4px">
      ${canWrite() ? `<button id="ops-delete-session-btn" style="font-size:12px;font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid var(--red);background:transparent;color:var(--red);cursor:pointer">Delete session</button>` : '<div></div>'}
      ${isOpen && canWrite()
        ? `<button id="ops-close-session-btn" style="font-size:13px;font-weight:600;padding:8px 18px;border-radius:8px;border:none;background:var(--green);color:#fff;cursor:pointer">Close Session ✓</button>`
        : ''}
    </div>`;

  return `
    <div style="padding:24px">
      <button id="ops-back-btn" style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:var(--blue);background:none;border:none;cursor:pointer;padding:0;margin-bottom:16px">
        ← Back to Planting
      </button>
      ${cpBanner}
      ${dateBanner}
      ${overBanner}
      ${headerCard}
      ${addRowForm}
      ${rowsHtml}
      ${footerBtns}
    </div>`;
}

// ── Add Row Form ──────────────────────────────────────────────────────────────
function _renderAddRowForm(session) {
  const today = _todayISO();
  const now   = _nowHHMM();

  const suggestionsHtml = _knownChems.map(n =>
    `<div class="ops-chem-sug" data-name="${esc(n)}" style="padding:7px 10px;font-size:13px;cursor:pointer"
      onmousedown="event.preventDefault()">${esc(n)}</div>`
  ).join('');

  return `
    <div id="ops-add-row-form" style="background:var(--surface);border:2px solid var(--blue);border-radius:8px;padding:20px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.07)">
      <div style="font-size:14px;font-weight:700;color:var(--blue);margin-bottom:16px;display:flex;align-items:center;gap:6px">
        + Add Row
      </div>

      <!-- Seed item link — this is where seed stock is linked, not at session creation -->
      <div style="margin-bottom:12px;padding:12px 14px;background:var(--surface2);border-radius:8px;border:1px solid var(--border)">
        <div style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:8px">Seed being used this fill</div>
        ${_seedItems.length ? `
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);display:block;margin-bottom:4px">Seed variety <span style="color:var(--red)">*</span></label>
          <select id="ops-row-seed-item"
            style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
            <option value="">Select seed variety…</option>
            ${_seedItems.map(i => {
              const label = `${esc(i.subgroup || '')} — ${esc(i.name)}${i.attributes?.supplier_description ? ' (' + esc(i.attributes.supplier_description.slice(0, 40)) + (i.attributes.supplier_description.length > 40 ? '…' : '') + ')' : ''}`;
              const preSelected = session.seed_item_id === i.id || (!session.seed_item_id && i.name === session.variety && i.subgroup === session.commodity);
              return `<option value="${esc(i.id)}"
                data-variety="${esc(i.name)}"
                data-commodity="${esc(i.subgroup || '')}"
                data-kpb="${parseFloat(i.attributes?.kg_per_bag) || ''}"
                data-unit="${esc(i.default_unit || 'bags')}"
                ${preSelected ? 'selected' : ''}>${label}</option>`;
            }).join('')}
          </select>
        </div>
        <div id="ops-row-seed-preview" style="margin-top:8px;font-size:12px;color:var(--hint)"></div>
        ` : `
        <div style="font-size:13px;color:var(--hint);padding:8px 0">
          No seed varieties set up yet. <a href="#" onclick="event.preventDefault()" style="color:var(--blue);text-decoration:none;font-weight:600">Go to Seed Stocktake to add a variety first.</a>
        </div>
        `}
        <!-- Hidden fields populated by seed item selection -->
        <input type="hidden" id="ops-row-seed-item-id" value="">
        <input type="hidden" id="ops-row-commodity" value="${esc(session.commodity || '')}">
        <input type="hidden" id="ops-row-variety" value="${esc(session.variety || '')}">
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:12px;margin-bottom:16px">
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);display:flex;align-items:center;gap:4px;margin-bottom:4px">
            Date <span style="font-size:10px;color:var(--blue);font-weight:600">pre-filled</span>
          </label>
          <input id="ops-row-date" type="date" value="${today}"
            style="padding:8px 10px;border:1px solid var(--blue);border-radius:6px;background:var(--blue-bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);display:flex;align-items:center;gap:4px;margin-bottom:4px">
            Time <span style="font-size:10px;color:var(--blue);font-weight:600">pre-filled</span>
          </label>
          <input id="ops-row-time" type="text" value="${now}" placeholder="HH:MM"
            style="padding:8px 10px;border:1px solid var(--blue);border-radius:6px;background:var(--blue-bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);display:flex;align-items:center;gap:4px;margin-bottom:4px">
            Operator <span style="font-size:10px;color:var(--blue);font-weight:600">pre-filled</span>
          </label>
          <input id="ops-row-operator" type="text" value="${esc(session.operator_default || '')}" placeholder="Operator"
            style="padding:8px 10px;border:1px solid var(--blue);border-radius:6px;background:var(--blue-bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px;display:block">
            Hectares
          </label>
          <input id="ops-row-ha" type="number" step="0.01" min="0" placeholder="0.0"
            style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:16px;font-weight:700;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
        </div>
        <!-- Seed type toggle for row -->
        <div style="grid-column:1/-1;border:1px solid var(--border);border-radius:8px;padding:10px 12px">
          <div style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:8px">Seed Fill</div>
          <div style="display:flex;gap:8px;margin-bottom:10px">
            <label style="display:flex;align-items:center;gap:5px;cursor:pointer;font-size:12px;font-weight:600;padding:5px 12px;border-radius:6px;border:1px solid var(--border);background:var(--bg)">
              <input type="radio" id="ops-row-seed-type-bags" name="ops-row-seed-type" value="bags" checked style="accent-color:var(--blue)">
              🌾 Bags
            </label>
            <label style="display:flex;align-items:center;gap:5px;cursor:pointer;font-size:12px;font-weight:600;padding:5px 12px;border-radius:6px;border:1px solid var(--border);background:var(--bg)">
              <input type="radio" id="ops-row-seed-type-bulk" name="ops-row-seed-type" value="bulk" style="accent-color:var(--blue)">
              🚛 Bulk
            </label>
          </div>
          <!-- Bag fields -->
          <div id="ops-row-bags-fields" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px">
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px;display:block">AusLot</label>
              <input id="ops-row-auslot" type="text" value="${esc(session.auslot_default || '')}" placeholder="Lot #"
                style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px;display:block">Bags</label>
              <input id="ops-row-bags" type="number" min="0" placeholder="0"
                style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px;display:block">Bag Wt (kg)</label>
              <input id="ops-row-kg-per-bag" type="number" step="0.1" min="0" value="${parseFloat(session.kg_per_bag) || 20}"
                style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
            </div>
          </div>
          <!-- Bulk fields -->
          <div id="ops-row-bulk-fields" style="display:none;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px;display:block">Weight Used</label>
              <input id="ops-row-bulk-weight" type="number" step="0.01" min="0" placeholder="0"
                style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:4px;display:block">Unit</label>
              <select id="ops-row-bulk-unit"
                style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;width:100%;box-sizing:border-box;outline:none">
                <option value="kg">kg</option>
                <option value="t">tonnes (t)</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <!-- Chemical rows -->
      <div style="margin-bottom:16px">
        <div style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:8px">
          Chemicals <span style="font-size:10px;color:var(--hint);text-transform:none;letter-spacing:0;font-weight:400">— add any treatment applied this fill</span>
        </div>
        <div id="ops-chem-rows"></div>
        <button id="ops-add-chem-btn" style="font-size:12px;font-weight:600;color:var(--blue);background:none;border:1px dashed var(--blue);border-radius:6px;padding:6px 12px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;margin-top:8px">
          + Add chemical
        </button>
      </div>

      <!-- Hidden suggestions template -->
      <div id="ops-sug-template" style="display:none">${suggestionsHtml}</div>

      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button id="ops-row-clear-btn" style="font-size:13px;font-weight:600;padding:8px 16px;border-radius:8px;border:1px solid var(--border);background:transparent;color:var(--fg2);cursor:pointer">Clear</button>
        <button id="ops-row-save-btn" style="font-size:13px;font-weight:600;padding:8px 18px;border-radius:8px;border:none;background:var(--blue);color:#fff;cursor:pointer">Add Row →</button>
      </div>
    </div>`;
}

// ── Chemical row helper ───────────────────────────────────────────────────────
function _addChemRow(container, name = '', litres = '') {
  const row = document.createElement('div');
  row.className = 'ops-chem-row';
  row.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px';

  const sugHtml = _knownChems.map(n =>
    `<div class="ops-chem-sug" data-name="${esc(n)}" style="padding:7px 10px;font-size:13px;cursor:pointer">${esc(n)}</div>`
  ).join('');

  row.innerHTML = `
    <div style="position:relative;flex:2">
      <input class="ops-chem-name" type="text" value="${esc(name)}" placeholder="Chemical name…"
        style="width:100%;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:13px;font-family:inherit;box-sizing:border-box;outline:none">
      <div class="ops-chem-sugs" style="display:none;position:absolute;top:100%;left:0;right:0;z-index:10;background:var(--surface);border:1px solid var(--border);border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.12);overflow:hidden;margin-top:2px">
        ${sugHtml}
      </div>
    </div>
    <input class="ops-chem-litres" type="number" step="0.01" min="0" value="${esc(litres)}" placeholder="L"
      style="width:72px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:13px;font-family:inherit;font-variant-numeric:tabular-nums;outline:none">
    <button class="ops-chem-remove" style="background:none;border:none;color:var(--hint);cursor:pointer;font-size:18px;padding:4px;line-height:1" title="Remove">×</button>`;

  // Wire suggestions
  const inp  = row.querySelector('.ops-chem-name');
  const sugs = row.querySelector('.ops-chem-sugs');
  inp.addEventListener('focus', () => { sugs.style.display = 'block'; });
  inp.addEventListener('blur',  () => { setTimeout(() => { sugs.style.display = 'none'; }, 150); });
  inp.addEventListener('input', () => {
    const q = inp.value.toLowerCase();
    sugs.querySelectorAll('.ops-chem-sug').forEach(s => {
      s.style.display = s.dataset.name.toLowerCase().includes(q) ? '' : 'none';
    });
  });
  sugs.querySelectorAll('.ops-chem-sug').forEach(s => {
    s.addEventListener('mousedown', e => { e.preventDefault(); inp.value = s.dataset.name; sugs.style.display = 'none'; });
  });
  row.querySelector('.ops-chem-remove').addEventListener('click', () => row.remove());

  container.appendChild(row);
  inp.focus();
}

// ── Read form values ──────────────────────────────────────────────────────────
function _readRowForm() {
  const chemicals = [];
  _container.querySelectorAll('.ops-chem-row').forEach(row => {
    const name   = row.querySelector('.ops-chem-name')?.value?.trim();
    const litres = row.querySelector('.ops-chem-litres')?.value;
    if (name) chemicals.push({ name, litres: litres ? parseFloat(litres) : null });
  });

  const isBulk = _container.querySelector('#ops-row-seed-type-bulk')?.checked;
  let cotton_bags = null, bulk_kg = null, row_seed_type = 'bags', kg_per_bag = null;

  if (isBulk) {
    row_seed_type = 'bulk';
    const bulkVal  = parseFloat(_container.querySelector('#ops-row-bulk-weight')?.value) || null;
    const bulkUnit = _container.querySelector('#ops-row-bulk-unit')?.value || 'kg';
    bulk_kg = bulkVal != null ? (bulkUnit === 't' ? bulkVal * 1000 : bulkVal) : null;
  } else {
    cotton_bags = parseInt(_container.querySelector('#ops-row-bags')?.value) || null;
    kg_per_bag  = parseFloat(_container.querySelector('#ops-row-kg-per-bag')?.value) || null;
  }

  return {
    row_date:        _container.querySelector('#ops-row-date')?.value || null,
    row_time:        _container.querySelector('#ops-row-time')?.value?.trim() || null,
    operator:        _container.querySelector('#ops-row-operator')?.value?.trim() || null,
    auslot_override: isBulk ? null : (_container.querySelector('#ops-row-auslot')?.value?.trim() || null),
    hectares:        parseFloat(_container.querySelector('#ops-row-ha')?.value) || null,
    seed_item_id:    _container.querySelector('#ops-row-seed-item-id')?.value || null,
    variety:         _container.querySelector('#ops-row-variety')?.value?.trim() || null,
    commodity:       _container.querySelector('#ops-row-commodity')?.value?.trim() || null,
    cotton_bags,
    bulk_kg,
    row_seed_type,
    kg_per_bag,
    chemicals,
  };
}

// ── Wire events ───────────────────────────────────────────────────────────────
function _wireEvents() {
  if (!_container) return;

  // Session card click → detail
  _container.querySelectorAll('.ops-session-card').forEach(card => {
    card.addEventListener('click', () => {
      _activeSessionId = card.dataset.sessionId;
      _view = 'detail';
      _render();
    });
  });

  // New session button
  const newBtn = _container.querySelector('#ops-new-session-btn');
  if (newBtn) newBtn.addEventListener('click', _showNewSessionModal);

  // Back button
  const backBtn = _container.querySelector('#ops-back-btn');
  if (backBtn) backBtn.addEventListener('click', () => { _view = 'list'; _render(); });

  // Add chemical button
  const addChemBtn = _container.querySelector('#ops-add-chem-btn');
  if (addChemBtn) {
    addChemBtn.addEventListener('click', () => {
      _addChemRow(_container.querySelector('#ops-chem-rows'));
    });
  }

  // Ha field focus (auto-select for quick entry)
  const haInput = _container.querySelector('#ops-row-ha');
  if (haInput) haInput.addEventListener('focus', () => haInput.select());

  // Seed item dropdown — populate hidden fields when selection changes
  const seedItemEl = _container.querySelector('#ops-row-seed-item');
  if (seedItemEl) {
    const previewEl    = _container.querySelector('#ops-row-seed-preview');
    const hiddenItemId = _container.querySelector('#ops-row-seed-item-id');
    const hiddenComm   = _container.querySelector('#ops-row-commodity');
    const hiddenVar    = _container.querySelector('#ops-row-variety');
    const kpbEl        = _container.querySelector('#ops-row-kg-per-bag');

    const updateSeedPreview = () => {
      const opt = seedItemEl.options[seedItemEl.selectedIndex];
      if (!opt?.value) {
        if (previewEl) previewEl.textContent = '';
        if (hiddenItemId) hiddenItemId.value = '';
        return;
      }
      const variety   = opt.dataset.variety   || '';
      const commodity = opt.dataset.commodity || '';
      const kpb       = opt.dataset.kpb       || '';
      const unit      = opt.dataset.unit       || 'bags';
      if (hiddenItemId) hiddenItemId.value = opt.value;
      if (hiddenComm)   hiddenComm.value   = commodity;
      if (hiddenVar)    hiddenVar.value     = variety;
      // Pre-fill kg/bag from seed item
      if (kpbEl && kpb) kpbEl.value = kpb;
      if (previewEl) previewEl.innerHTML =
        `<span style="color:var(--fg2)">${esc(commodity)} · ${esc(variety)}</span>` +
        (unit === 'bags' && kpb ? ` <span style="color:var(--hint)">· ${kpb} kg/bag</span>` : '');
    };

    seedItemEl.addEventListener('change', updateSeedPreview);
    // Fire immediately if pre-selected
    if (seedItemEl.value) updateSeedPreview();
  }

  // Row seed type toggle
  _container.querySelectorAll('input[name="ops-row-seed-type"]').forEach(r =>
    r.addEventListener('change', () => {
      const isBulk = _container.querySelector('#ops-row-seed-type-bulk')?.checked;
      const bagsEl = _container.querySelector('#ops-row-bags-fields');
      const bulkEl = _container.querySelector('#ops-row-bulk-fields');
      if (bagsEl) bagsEl.style.display = isBulk ? 'none' : 'grid';
      if (bulkEl) bulkEl.style.display = isBulk ? 'grid' : 'none';
    })
  );

  // Clear form button
  const clearBtn = _container.querySelector('#ops-row-clear-btn');
  if (clearBtn) clearBtn.addEventListener('click', () => {
    ['#ops-row-ha','#ops-row-bags','#ops-row-bulk-weight'].forEach(sel => {
      const el = _container.querySelector(sel);
      if (el) el.value = '';
    });
    // Reset to bags mode
    const bagsRadio = _container.querySelector('#ops-row-seed-type-bags');
    if (bagsRadio) { bagsRadio.checked = true; bagsRadio.dispatchEvent(new Event('change')); }
    _container.querySelectorAll('.ops-chem-row').forEach(r => r.remove());
    _container.querySelector('#ops-row-ha')?.focus();
  });

  // Save row button
  const saveBtn = _container.querySelector('#ops-row-save-btn');
  if (saveBtn) saveBtn.addEventListener('click', _saveRow);

  // Enter key on Ha/Bags saves row
  [_container.querySelector('#ops-row-ha'), _container.querySelector('#ops-row-bags')].forEach(el => {
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') _saveRow(); });
  });

  // Edit session header
  const editHdrBtn = _container.querySelector('#ops-edit-header-btn');
  if (editHdrBtn) editHdrBtn.addEventListener('click', () => {
    const s = _sessions.find(s => s.id === _activeSessionId);
    if (s) _showEditHeaderModal(s);
  });

  // Delete session button
  const deleteSessionBtn = _container.querySelector('#ops-delete-session-btn');
  if (deleteSessionBtn) deleteSessionBtn.addEventListener('click', () => {
    const s = _sessions.find(s => s.id === _activeSessionId);
    if (s) _confirmDeleteSession(s);
  });

  // Close session button
  const closeBtn = _container.querySelector('#ops-close-session-btn');
  if (closeBtn) closeBtn.addEventListener('click', () => {
    const s = _sessions.find(s => s.id === _activeSessionId);
    if (s) _showCloseSessionModal(s);
  });

  // Edit row buttons
  _container.querySelectorAll('.ops-edit-row-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const rowId = btn.dataset.rowId;
      const session = _sessions.find(s => s.id === _activeSessionId);
      const rows = _allRows[_activeSessionId] || [];
      const row = rows.find(r => r.id === rowId);
      if (row && session) _showEditRowModal(row, session);
    });
  });
}

// ── Save new row ──────────────────────────────────────────────────────────────
async function _saveRow() {
  const session = _sessions.find(s => s.id === _activeSessionId);
  if (!session) return;

  const data = _readRowForm();
  if (!data.hectares) { toast('Enter hectares before saving', 'error'); return; }

  const saveBtn = _container.querySelector('#ops-row-save-btn');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

  try {
    const inserted = await dbInsert('planting_rows', {
      session_id:      session.id,
      row_date:        data.row_date,
      row_time:        data.row_time,
      operator:        data.operator || null,
      hectares:        data.hectares,
      seed_item_id:    data.seed_item_id || null,
      variety:         data.variety   || null,
      commodity:       data.commodity || null,
      cotton_bags:     data.cotton_bags,
      bulk_kg:         data.bulk_kg,
      row_seed_type:   data.row_seed_type,
      auslot_override: data.auslot_override || null,
      kg_per_bag:      data.kg_per_bag || null,
      chemicals:       data.chemicals,
    });

    // Update in-memory state
    if (!_allRows[session.id]) _allRows[session.id] = [];
    _allRows[session.id].push(Array.isArray(inserted) ? inserted[0] : inserted);
    _buildKnownChems();

    // Sync variety/commodity back to session header if this is the first to set them
    // (session stores the dominant/first value for display; rows are authoritative)
    const sessionUpdates = {};
    if (data.variety   && !session.variety)   sessionUpdates.variety   = data.variety;
    if (data.commodity && !session.commodity) sessionUpdates.commodity = data.commodity;
    if (data.kg_per_bag) sessionUpdates.kg_per_bag = data.kg_per_bag;
    if (data.row_seed_type) sessionUpdates.seed_type = data.row_seed_type;
    if (Object.keys(sessionUpdates).length) {
      try {
        await dbUpdate('planting_sessions', session.id, sessionUpdates);
        Object.assign(session, sessionUpdates);
      } catch { /* non-fatal */ }
    }

    toast('Row added', 'success');
    _render();

    // Re-focus Ha for next row
    setTimeout(() => { _container.querySelector('#ops-row-ha')?.focus(); }, 50);
  } catch (err) {
    toast(err.message || 'Failed to save row', 'error');
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Add Row →'; }
  }
}

// ── New session modal ─────────────────────────────────────────────────────────
function _showNewSessionModal() {
  const farmId = getActiveFarm()?.id;
  const season = getActiveSeason();

  const paddockOptions = _paddocks.map(p =>
    `<option value="${esc(p.name)}">${esc(p.name)}</option>`
  ).join('');

  openModal({
    title: 'New Planting Session',
    wide: true,
    bodyHTML: `
      <div style="font-size:12px;color:var(--fg2);margin-bottom:12px">
        One session per field planting run. Record the paddock and where you came from — variety and seed details go on each row as you fill.
      </div>

      <div style="display:flex;align-items:flex-start;gap:10px;padding:8px 12px;border-radius:8px;margin-bottom:14px;background:var(--blue-bg);font-size:12px;color:var(--blue)">
        <div>📋</div>
        <div><strong>${esc(getActiveFarm()?.name || '')} · ${esc(season)}</strong></div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div style="grid-column:1/-1">
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Field (Paddock) <span style="color:var(--red)">*</span></label>
          <select id="ns-field" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit">
            <option value="">Select paddock…</option>
            ${paddockOptions}
          </select>
        </div>
        <div style="grid-column:1/-1">
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">
            Sub-block <span style="font-size:10px;color:var(--hint);text-transform:none;letter-spacing:0;font-weight:400">— optional, if splitting field by variety</span>
          </label>
          <input id="ns-subblock" type="text" placeholder="e.g. E1-West, E1-East"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div id="ns-cp-banner" style="grid-column:1/-1;display:none"></div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Crop Type</label>
          <select id="ns-commodity-sel"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            <option value="">Select crop type… (or pre-fills from crop plan)</option>
            ${getCropTypes().map(ct => `<option value="${esc(ct.name)}">${esc(ct.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Previous Field</label>
          <select id="ns-prev-field"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            <option value="">— none —</option>
            ${_paddocks.slice().sort((a,b)=>(a.name||'').localeCompare(b.name||'')).map(p=>`<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Operator</label>
          <input id="ns-operator" type="text" placeholder="e.g. Bailey"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Water Carried In (L)</label>
          <input id="ns-water-in" type="number" min="0" placeholder="0"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div style="display:flex;align-items:center">
          <label style="display:flex;align-items:center;gap:10px;cursor:pointer;padding:8px 0">
            <input id="ns-is-replant" type="checkbox"
              style="width:18px;height:18px;accent-color:var(--amber);cursor:pointer;flex-shrink:0">
            <span>
              <span style="font-size:13px;font-weight:600;display:block">This is a replant session</span>
              <span style="font-size:11px;color:var(--hint)">Re-planting failed or damaged areas</span>
            </span>
          </label>
        </div>
        <div style="grid-column:1/-1">
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Notes</label>
          <input id="ns-notes" type="text" placeholder="Optional"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
      </div>`,
    confirmLabel: 'Start Session →',
    onMounted: (modalEl) => {
      const fieldSel   = modalEl.querySelector('#ns-field');
      const subBlk     = modalEl.querySelector('#ns-subblock');
      const cpBanner   = modalEl.querySelector('#ns-cp-banner');
      const commSel    = modalEl.querySelector('#ns-commodity-sel');

      function checkCropPlan() {
        const field = fieldSel.value;
        const sub   = subBlk.value.trim();
        const cp    = field ? _findCropPlan(field, sub, season) : null;
        if (cp) {
          // Pre-fill commodity from crop plan if not already set
          if (cp.commodity && commSel && !commSel.value) {
            commSel.value = cp.commodity;
          }
          cpBanner.style.display = 'block';
          cpBanner.innerHTML = `
            <div style="display:flex;align-items:flex-start;gap:10px;padding:8px 12px;border-radius:8px;background:var(--blue-bg);border:1px solid var(--blue);font-size:12px;color:var(--blue)">
              <div>📋</div>
              <div>
                <strong>Crop plan found:</strong> ${parseFloat(cp.planned_ha || 0).toFixed(1)} ha
                ${cp.commodity ? esc(cp.commodity) : ''}${cp.variety ? ` · Var ${esc(cp.variety)}` : ''} · Status: ${esc(cp.status || '—')}<br>
                <span style="color:var(--fg2)">Crop type and variety will pre-fill on your first row.</span>
              </div>
            </div>`;
        } else {
          cpBanner.style.display = 'none';
        }
      }

      fieldSel.addEventListener('change', checkCropPlan);
      subBlk.addEventListener('input',   checkCropPlan);
    },
    onConfirm: async (modalEl) => {
      const field = modalEl.querySelector('#ns-field')?.value;
      if (!field) { toast('Select a paddock', 'error'); throw new Error('no field'); }

      const sub = modalEl.querySelector('#ns-subblock')?.value?.trim() || null;
      const cp  = _findCropPlan(field, sub, season);

      const payload = {
        farm_id:          farmId,
        season_label:     season,
        field_name:       field,
        sub_block:        sub,
        crop_type:        null,
        commodity:        modalEl.querySelector('#ns-commodity-sel')?.value || cp?.commodity || null,
        variety:          cp?.variety   || null,   // from crop plan; rows will confirm/override
        operator_default: modalEl.querySelector('#ns-operator')?.value?.trim() || null,
        seed_type:        'bags',                  // default; first row toggle overrides on session
        water_in_litres:  parseFloat(modalEl.querySelector('#ns-water-in')?.value) || null,
        previous_field:   modalEl.querySelector('#ns-prev-field')?.value?.trim() || null,
        notes:            modalEl.querySelector('#ns-notes')?.value?.trim() || null,
        kg_per_bag:       20,
        is_replant:       modalEl.querySelector('#ns-is-replant')?.checked || false,
        crop_plan_entry_id: cp?.id || null,
        status:           'open',
      };

      const inserted = await dbInsert('planting_sessions', payload);
      const newSession = Array.isArray(inserted) ? inserted[0] : inserted;
      _sessions.unshift(newSession);
      _allRows[newSession.id] = [];
      toast('Session created', 'success');
      _activeSessionId = newSession.id;
      _view = 'detail';
      _render();
    },
  });
}

// ── Edit header modal ─────────────────────────────────────────────────────────
function _showEditHeaderModal(session) {
  openModal({
    title: 'Edit Session Header',
    wide: true,
    bodyHTML: `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Commodity</label>
          <select id="ns-commodity"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            <option value="">Select commodity…</option>
            ${getCropTypes().map(ct => `<option value="${esc(ct.name)}" ${ct.name === session.commodity ? 'selected' : ''}>${esc(ct.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Crop Type</label>
          <select id="eh-crop-type"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            <option value="">Select…</option>
            <option value="Dryland" ${session.crop_type === 'Dryland' ? 'selected' : ''}>Dryland</option>
            <option value="Irrigated" ${session.crop_type === 'Irrigated' ? 'selected' : ''}>Irrigated</option>
            <option value="Pivot" ${session.crop_type === 'Pivot' ? 'selected' : ''}>Pivot</option>
          </select>
        </div>
        ${[
          ['ns-variety',    'Variety',       session.variety,          'text',   'e.g. 606'],
          ['ns-operator',   'Operator',      session.operator_default, 'text',   ''],
          ['ns-water-in',   'Water In (L)',  session.water_in_litres,  'number', '0'],
          ['ns-prev-field', 'Previous Field',session.previous_field,   'text',   ''],
        ].map(([id, lbl, val, type, ph]) => `
          <div>
            <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">${lbl}</label>
            <input id="${id}" type="${type}" value="${esc(val || '')}" placeholder="${ph}"
              style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
          </div>`).join('')}

        <!-- Seed type toggle -->
        <div style="grid-column:1/-1;border:1px solid var(--border);border-radius:8px;padding:12px 14px">
          <div style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);margin-bottom:10px">Seed Carried In</div>
          <div style="display:flex;gap:8px;margin-bottom:12px">
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;font-weight:600;padding:6px 14px;border-radius:6px;border:1px solid var(--border);background:var(--bg)">
              <input type="radio" id="eh-seed-type-bags" name="eh-seed-type" value="bags" ${session.seed_type !== 'bulk' ? 'checked' : ''} style="accent-color:var(--blue)">
              🌾 Seed Bag
            </label>
            <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;font-weight:600;padding:6px 14px;border-radius:6px;border:1px solid var(--border);background:var(--bg)">
              <input type="radio" id="eh-seed-type-bulk" name="eh-seed-type" value="bulk" ${session.seed_type === 'bulk' ? 'checked' : ''} style="accent-color:var(--blue)">
              🚛 Bulk
            </label>
          </div>
          <div id="eh-seed-bags-fields" style="display:${session.seed_type === 'bulk' ? 'none' : 'grid'};grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">AusLot #</label>
              <input id="ns-auslot" type="text" value="${esc(session.auslot_default || '')}" placeholder="e.g. N12/25/293"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Total Bags</label>
              <input id="eh-seed-in" type="number" min="0" value="${esc(session.seed_in_bags ?? '')}"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Bag Weight (kg)</label>
              <input id="eh-kg-per-bag" type="number" step="0.1" min="0" value="${esc(session.kg_per_bag ?? 20)}"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Total Weight</label>
              <div id="eh-seed-total-kg" style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--surface);color:var(--fg2);font-size:14px;font-weight:600">
                ${(session.seed_in_bags && session.kg_per_bag) ? ((session.seed_in_bags * (session.kg_per_bag || 20)).toLocaleString('en-AU') + ' kg') : '— kg'}
              </div>
            </div>
          </div>
          <div id="eh-seed-bulk-fields" style="display:${session.seed_type === 'bulk' ? 'grid' : 'none'};grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Total Weight Used</label>
              <input id="eh-seed-bulk-weight" type="number" step="0.01" min="0" value="${esc(session.seed_in_kg ?? '')}"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Unit</label>
              <select id="eh-seed-bulk-unit"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
                <option value="kg">kg</option>
                <option value="t">tonnes (t)</option>
              </select>
            </div>
          </div>
        </div>

        <div style="display:flex;align-items:center">
          <label style="display:flex;align-items:center;gap:10px;cursor:pointer;padding:8px 0">
            <input id="ns-is-replant" type="checkbox" ${session.is_replant ? 'checked' : ''}
              style="width:18px;height:18px;accent-color:var(--amber);cursor:pointer;flex-shrink:0">
            <span>
              <span style="font-size:13px;font-weight:600;display:block">Replant session</span>
              <span style="font-size:11px;color:var(--hint)">Re-planting failed or damaged areas</span>
            </span>
          </label>
        </div>
        <div style="grid-column:1/-1">
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Notes</label>
          <input id="ns-notes" type="text" value="${esc(session.notes || '')}"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
      </div>`,
    confirmLabel: 'Save Changes',
    onMounted: (modalEl) => {
      // Seed type toggle
      function updateSeedType() {
        const isBulk = modalEl.querySelector('#eh-seed-type-bulk')?.checked;
        modalEl.querySelector('#eh-seed-bags-fields').style.display = isBulk ? 'none' : 'grid';
        modalEl.querySelector('#eh-seed-bulk-fields').style.display = isBulk ? 'grid' : 'none';
      }
      modalEl.querySelectorAll('input[name="eh-seed-type"]').forEach(r =>
        r.addEventListener('change', updateSeedType)
      );
      // Live total for bag mode
      function updateBagTotal() {
        const bags  = parseFloat(modalEl.querySelector('#eh-seed-in')?.value) || 0;
        const kgEa  = parseFloat(modalEl.querySelector('#eh-kg-per-bag')?.value) || 20;
        const el    = modalEl.querySelector('#eh-seed-total-kg');
        if (el) el.textContent = bags ? `${(bags * kgEa).toLocaleString('en-AU')} kg` : '— kg';
      }
      modalEl.querySelector('#eh-seed-in')?.addEventListener('input', updateBagTotal);
      modalEl.querySelector('#eh-kg-per-bag')?.addEventListener('input', updateBagTotal);
    },
    onConfirm: async (modalEl) => {
      const seedType = modalEl.querySelector('#eh-seed-type-bulk')?.checked ? 'bulk' : 'bags';
      let seedInBags = null, kgPerBag = 20, seedInKg = null;
      if (seedType === 'bags') {
        seedInBags = parseFloat(modalEl.querySelector('#eh-seed-in')?.value) || null;
        kgPerBag   = parseFloat(modalEl.querySelector('#eh-kg-per-bag')?.value) || 20;
      } else {
        const bulkVal  = parseFloat(modalEl.querySelector('#eh-seed-bulk-weight')?.value) || null;
        const bulkUnit = modalEl.querySelector('#eh-seed-bulk-unit')?.value || 'kg';
        seedInKg = bulkVal != null ? (bulkUnit === 't' ? bulkVal * 1000 : bulkVal) : null;
      }
      const updates = {
        crop_type:        modalEl.querySelector('#eh-crop-type')?.value || null,
        commodity:        modalEl.querySelector('#ns-commodity')?.value || null,
        variety:          modalEl.querySelector('#ns-variety')?.value?.trim() || null,
        auslot_default:   modalEl.querySelector('#ns-auslot')?.value?.trim() || null,
        operator_default: modalEl.querySelector('#ns-operator')?.value?.trim() || null,
        seed_type:        seedType,
        seed_in_bags:     seedInBags,
        seed_in_kg:       seedInKg,
        water_in_litres:  parseFloat(modalEl.querySelector('#ns-water-in')?.value) || null,
        previous_field:   modalEl.querySelector('#ns-prev-field')?.value?.trim() || null,
        notes:            modalEl.querySelector('#ns-notes')?.value?.trim() || null,
        kg_per_bag:       kgPerBag,
        is_replant:       modalEl.querySelector('#ns-is-replant')?.checked || false,
      };
      await dbUpdate('planting_sessions', session.id, updates);
      Object.assign(session, updates);
      toast('Header updated', 'success');
      _render();
    },
  });
}

// ── Edit row modal ────────────────────────────────────────────────────────────
function _showEditRowModal(row, session) {
  const chemRows = (row.chemicals || []).map(c =>
    `<div class="edit-chem-row" style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
      <input class="edit-chem-name" type="text" value="${esc(c.name || '')}" placeholder="Chemical"
        style="flex:2;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:13px;font-family:inherit">
      <input class="edit-chem-litres" type="number" step="0.01" value="${c.litres != null ? c.litres : ''}" placeholder="L"
        style="width:72px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:13px;font-family:inherit">
      <button onclick="this.closest('.edit-chem-row').remove()" style="background:none;border:none;color:var(--hint);cursor:pointer;font-size:18px;padding:4px">×</button>
    </div>`
  ).join('');

  openModal({
    title: 'Edit Row',
    wide: true,
    bodyHTML: `
      <div style="background:var(--surface2,#f8f8f8);border-radius:8px;padding:12px;margin-bottom:14px;border:1px solid var(--border)">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin-bottom:10px">Seed used this fill</div>
        ${_seedItems.length ? `
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Seed variety</label>
          <select id="er-seed-item" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            <option value="">Select seed variety…</option>
            ${_seedItems.map(i => {
              const label = `${esc(i.subgroup || '')} — ${esc(i.name)}`;
              const preSelected = row.seed_item_id === i.id || (!row.seed_item_id && i.name === (row.variety || session.variety) && i.subgroup === (row.commodity || session.commodity));
              return `<option value="${esc(i.id)}"
                data-variety="${esc(i.name)}"
                data-commodity="${esc(i.subgroup || '')}"
                data-kpb="${parseFloat(i.attributes?.kg_per_bag) || ''}"
                ${preSelected ? 'selected' : ''}>${label}</option>`;
            }).join('')}
          </select>
          <div id="er-seed-preview" style="margin-top:6px;font-size:12px;color:var(--hint)">
            ${row.variety || session.variety ? `${esc(row.commodity || session.commodity || '')} · ${esc(row.variety || session.variety || '')}` : ''}
          </div>
        </div>
        ` : `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div>
            <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Crop Type</label>
            <select id="er-commodity" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
              ${getCropTypes().map(ct => `<option value="${esc(ct)}" ${(row.commodity||session.commodity||'')==ct?'selected':''}>${esc(ct)}</option>`).join('')}
            </select>
          </div>
          <div>
            <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Variety</label>
            <input id="er-variety" type="text" value="${esc(row.variety || session.variety || '')}" placeholder="e.g. 606"
              style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
          </div>
        </div>
        `}
        <!-- Hidden fields for seed item data -->
        <input type="hidden" id="er-seed-item-id" value="${esc(row.seed_item_id || '')}">
        <input type="hidden" id="er-variety" value="${esc(row.variety || session.variety || '')}">
        <input type="hidden" id="er-commodity" value="${esc(row.commodity || session.commodity || '')}">
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px">
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Date</label>
          <input id="er-date" type="date" value="${esc(row.row_date || '')}"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Time</label>
          <input id="er-time" type="text" value="${esc(row.row_time || '')}" placeholder="HH:MM"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Operator</label>
          <input id="er-operator" type="text" value="${esc(row.operator || session.operator_default || '')}"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">AusLot #</label>
          <input id="er-auslot" type="text" value="${esc(row.auslot_override || session.auslot_default || '')}"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Hectares</label>
          <input id="er-ha" type="number" step="0.01" value="${row.hectares != null ? row.hectares : ''}"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:16px;font-weight:700;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Bags</label>
          <input id="er-bags" type="number" value="${row.cotton_bags != null ? row.cotton_bags : ''}"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Bulk kg <span style="font-size:10px;color:var(--hint);text-transform:none;letter-spacing:0;font-weight:400">silo/truck fill</span></label>
          <input id="er-bulk-kg" type="number" step="0.1" value="${row.bulk_kg != null ? row.bulk_kg : ''}" placeholder="0"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
      </div>
      <div style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);margin-bottom:8px">Chemicals</div>
      <div id="edit-chem-rows">${chemRows}</div>
      <button onclick="
        const r=document.createElement('div');r.className='edit-chem-row';
        r.style.cssText='display:flex;gap:8px;align-items:center;margin-bottom:6px';
        r.innerHTML='<input class=\\'edit-chem-name\\' type=\\'text\\' placeholder=\\'Chemical\\' style=\\'flex:2;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:13px;font-family:inherit\\'><input class=\\'edit-chem-litres\\' type=\\'number\\' step=\\'0.01\\' placeholder=\\'L\\' style=\\'width:72px;padding:7px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:13px;font-family:inherit\\'><button onclick=\\'this.closest(\\'.edit-chem-row\\').remove()\\' style=\\'background:none;border:none;color:var(--hint);cursor:pointer;font-size:18px;padding:4px\\'>×</button>';
        document.getElementById('edit-chem-rows').appendChild(r)"
        style="font-size:12px;font-weight:600;color:var(--blue);background:none;border:1px dashed var(--blue);border-radius:6px;padding:5px 10px;cursor:pointer;margin-top:4px">+ Add chemical</button>
      <hr style="border:none;border-top:1px solid var(--border);margin:16px 0">
      <button id="er-delete-btn" style="font-size:12px;font-weight:600;color:var(--red);background:var(--red-bg);border:1px solid var(--red);border-radius:6px;padding:6px 12px;cursor:pointer">Delete row</button>`,
    confirmLabel: 'Save Changes',
    onMounted: (modalEl) => {
      modalEl.querySelector('#er-delete-btn')?.addEventListener('click', async () => {
        if (!confirm('Delete this row?')) return;
        await dbDelete('planting_rows', row.id);
        const rows = _allRows[session.id] || [];
        _allRows[session.id] = rows.filter(r => r.id !== row.id);
        toast('Row deleted', 'success');
        // close modal by clicking cancel
        modalEl.closest('.modal-overlay')?.querySelector('[data-action="cancel"]')?.click();
        _render();
      });
      // Wire seed item dropdown → hidden fields
      const erSeedEl    = modalEl.querySelector('#er-seed-item');
      const erItemIdEl  = modalEl.querySelector('#er-seed-item-id');
      const erVarEl     = modalEl.querySelector('#er-variety');
      const erCommEl    = modalEl.querySelector('#er-commodity');
      const erPreviewEl = modalEl.querySelector('#er-seed-preview');
      if (erSeedEl) {
        const updateFromSeed = () => {
          const opt = erSeedEl.options[erSeedEl.selectedIndex];
          if (!opt?.value) {
            if (erItemIdEl) erItemIdEl.value = '';
            if (erVarEl)    erVarEl.value    = '';
            if (erCommEl)   erCommEl.value   = '';
            if (erPreviewEl) erPreviewEl.textContent = '';
            return;
          }
          if (erItemIdEl) erItemIdEl.value = opt.value;
          if (erVarEl)    erVarEl.value    = opt.dataset.variety   || '';
          if (erCommEl)   erCommEl.value   = opt.dataset.commodity || '';
          const kpb = opt.dataset.kpb;
          if (erPreviewEl) {
            erPreviewEl.textContent = [
              opt.dataset.commodity,
              opt.dataset.variety,
              kpb ? `${kpb} kg/bag` : '',
            ].filter(Boolean).join(' · ');
          }
        };
        erSeedEl.addEventListener('change', updateFromSeed);
        if (erSeedEl.value) updateFromSeed();
      }
    },
    onConfirm: async (modalEl) => {
      const chemicals = [];
      modalEl.querySelectorAll('.edit-chem-row').forEach(r => {
        const name   = r.querySelector('.edit-chem-name')?.value?.trim();
        const litres = r.querySelector('.edit-chem-litres')?.value;
        if (name) chemicals.push({ name, litres: litres ? parseFloat(litres) : null });
      });
      const updates = {
        row_date:        modalEl.querySelector('#er-date')?.value || null,
        row_time:        modalEl.querySelector('#er-time')?.value?.trim() || null,
        operator:        modalEl.querySelector('#er-operator')?.value?.trim() || null,
        auslot_override: modalEl.querySelector('#er-auslot')?.value?.trim() || null,
        hectares:        parseFloat(modalEl.querySelector('#er-ha')?.value) || null,
        cotton_bags:     parseInt(modalEl.querySelector('#er-bags')?.value) || null,
        bulk_kg:         parseFloat(modalEl.querySelector('#er-bulk-kg')?.value) || null,
        seed_item_id:    modalEl.querySelector('#er-seed-item-id')?.value || null,
        variety:         modalEl.querySelector('#er-variety')?.value?.trim() || null,
        commodity:       modalEl.querySelector('#er-commodity')?.value?.trim() || null,
        chemicals,
      };
      await dbUpdate('planting_rows', row.id, updates);
      Object.assign(row, updates);
      _buildKnownChems();
      toast('Row updated', 'success');
      _render();
    },
  });
}

// ── Delete session ────────────────────────────────────────────────────────────
async function _confirmDeleteSession(session) {
  const rowCount = (_allRows[session.id] || []).length;
  const label = `${session.field_name}${session.sub_block ? ` · ${session.sub_block}` : ''}`;
  const msg = rowCount > 0
    ? `Delete "${label}"? This will also delete ${rowCount} row${rowCount !== 1 ? 's' : ''} of planting data. This cannot be undone.`
    : `Delete "${label}"? This cannot be undone.`;

  if (!confirm(msg)) return;

  try {
    const farm = getActiveFarm();

    // 1. Remove any seed usage stock_movement written when this session was closed
    //    (movement_type = 'usage', source_ref = session.id)
    if (session.status === 'closed' && farm?.id) {
      const usageMoves = await dbSelect('stock_movements',
        `farm_id=eq.${farm.id}&movement_type=eq.usage&source_ref=eq.${session.id}&select=id`
      ).catch(() => []);
      for (const m of usageMoves) {
        await dbDeleteWhere('delivery_costs', `movement_id=eq.${m.id}`).catch(() => {});
        await dbDelete('stock_movements', m.id).catch(() => {});
      }
    }

    // 2. Recalculate crop_plan_entries planted_ha for the linked entry (non-fatal)
    try {
      const cpId = session.crop_plan_entry_id;
      if (cpId) {
        // Sibling sessions that are still closed (excluding the one being deleted)
        const siblings = _sessions.filter(s =>
          s.id !== session.id &&
          s.crop_plan_entry_id === cpId &&
          s.status === 'closed'
        );
        const siblingHa = siblings.reduce((t, s) => t + _countedHa(s), 0);
        if (siblings.length === 0) {
          // No more closed sessions — revert to budget status with no planted_ha
          await dbUpdate('crop_plan_entries', cpId, { planted_ha: null, status: 'budget' });
        } else {
          await dbUpdate('crop_plan_entries', cpId, { planted_ha: siblingHa });
        }
      }
    } catch (e) {
      console.warn('[CFM] Crop plan revert skipped:', e.message);
    }

    // 3. Delete the session (planting_rows cascade via FK)
    await dbDelete('planting_sessions', session.id);
    _sessions = _sessions.filter(s => s.id !== session.id);
    delete _allRows[session.id];
    toast('Session deleted', 'success');
    _view = 'list';
    _render();
  } catch (err) {
    toast(err.message || 'Failed to delete session', 'error');
  }
}

// ── Close session modal ───────────────────────────────────────────────────────
function _showCloseSessionModal(session) {
  const totalHa   = _sessionTotalHa(session.id);
  const totalBags = _sessionTotalBags(session.id);
  const rows      = _sessionRows(session.id);
  // Determine if any rows are bulk — if so use bulk mode for carried-out
  const hasBulkRows = rows.some(r => r.row_seed_type === 'bulk');
  const isBulk      = hasBulkRows;
  const totalRowKg  = rows.reduce((t, r) => {
    const kpb = parseFloat(r.kg_per_bag) || parseFloat(session.kg_per_bag) || 20;
    return t + (parseInt(r.cotton_bags) || 0) * kpb + (parseFloat(r.bulk_kg) || 0);
  }, 0);

  // Varieties used across rows
  const varietiesUsed = [...new Set(rows.map(r => r.variety).filter(Boolean))];
  const varietyDisplay = varietiesUsed.length ? varietiesUsed.join(', ') : (session.variety || '—');

  const paddockOpts = _paddocks
    .slice()
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
    .map(p => `<option value="${esc(p.name)}">${esc(p.name)}</option>`)
    .join('');

  openModal({
    title: `Close Session — ${session.field_name}${session.sub_block ? ` · ${session.sub_block}` : ''}`,
    bodyHTML: `
      <div style="display:flex;align-items:flex-start;gap:10px;padding:8px 12px;border-radius:8px;margin-bottom:14px;background:var(--green-bg);font-size:12px;color:var(--green)">
        <div>✓</div>
        <div>
          <strong>Total planted: ${totalHa.toFixed(2)} ha</strong> across ${rows.length} row${rows.length !== 1 ? 's' : ''}<br>
          Seed used (from rows): <strong>${totalBags > 0 ? totalBags + ' bags' : ''}${totalRowKg > 0 ? ' · ' + totalRowKg.toFixed(0) + ' kg' : ''}${totalHa > 0 && totalRowKg > 0 ? ' · ' + (totalRowKg / totalHa).toFixed(1) + ' kg/ha' : ''}</strong>
          ${varietiesUsed.length ? ` · Var: <strong>${esc(varietyDisplay)}</strong>` : ''}
        </div>
      </div>
      <div style="font-size:13px;color:var(--fg2);margin-bottom:14px">Record any seed or water carried back — the difference becomes the net usage sent to Seed Stocktake. This locks the session.</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">

        <!-- Seed carried out — only asking for leftovers, seed in = row totals -->
        <div style="grid-column:1/-1;border:1px solid var(--border);border-radius:8px;padding:12px 14px">
          <div style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);margin-bottom:4px">Seed Carried Out (unused, returned)</div>
          <div style="font-size:11px;color:var(--fg2);margin-bottom:10px">Only enter if seed was carried back off the field — 0 means all bags/kg were used.</div>
          ${isBulk ? `
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Weight Out</label>
              <input id="cs-seed-out-kg" type="number" step="0.01" min="0" placeholder="0"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            </div>
            <div>
              <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Unit</label>
              <select id="cs-seed-out-unit"
                style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
                <option value="kg">kg</option>
                <option value="t">tonnes (t)</option>
              </select>
            </div>
          </div>` : `
          <div>
            <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Bags Carried Out (returned)</label>
            <input id="cs-seed-out-bags" type="number" min="0" placeholder="0"
              style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
          </div>`}
        </div>

        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Water Carried Out (L)</label>
          <input id="cs-water-out" type="number" min="0" placeholder="0"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
        <div>
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Next Field</label>
          <select id="cs-next-field"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
            <option value="">— none —</option>
            ${paddockOpts}
          </select>
        </div>
        <div style="grid-column:1/-1">
          <label style="font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);display:block;margin-bottom:4px">Closing Notes</label>
          <input id="cs-notes" type="text" placeholder="Optional"
            style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:14px;font-family:inherit;box-sizing:border-box">
        </div>
      </div>`,
    confirmLabel: 'Close Session ✓',
    confirmClass: 'btn-success',
    onConfirm: async (modalEl) => {
      let seed_out_bags = null, seed_out_kg = null;
      if (isBulk) {
        const val  = parseFloat(modalEl.querySelector('#cs-seed-out-kg')?.value) || null;
        const unit = modalEl.querySelector('#cs-seed-out-unit')?.value || 'kg';
        seed_out_kg = val != null ? (unit === 't' ? val * 1000 : val) : null;
      } else {
        seed_out_bags = parseFloat(modalEl.querySelector('#cs-seed-out-bags')?.value) || null;
      }

      // Seed in = row totals (not entered at session creation any more)
      const rowsNow     = _sessionRows(session.id);
      const seed_in_bags = isBulk ? null : rowsNow.reduce((t, r) => t + (parseInt(r.cotton_bags) || 0), 0) || null;
      const seed_in_kg   = isBulk ? totalRowKg || null : null;

      // Dominant variety/commodity from rows
      const rowVarieties  = [...new Set(rowsNow.map(r => r.variety).filter(Boolean))];
      const rowCommodities = [...new Set(rowsNow.map(r => r.commodity).filter(Boolean))];
      const dominantVariety   = rowVarieties[0]   || session.variety   || null;
      const dominantCommodity = rowCommodities[0] || session.commodity || null;

      const updates = {
        status:           'closed',
        seed_in_bags,
        seed_in_kg,
        seed_out_bags,
        seed_out_kg,
        variety:          dominantVariety,
        commodity:        dominantCommodity,
        water_out_litres: parseFloat(modalEl.querySelector('#cs-water-out')?.value) || null,
        next_field:       modalEl.querySelector('#cs-next-field')?.value?.trim() || null,
        closing_notes:    modalEl.querySelector('#cs-notes')?.value?.trim() || null,
      };
      await dbUpdate('planting_sessions', session.id, updates);
      Object.assign(session, updates);

      // Auto-update crop plan entry planted_ha (non-fatal)
      try {
        // Prefer stored link; fall back to dynamic lookup by paddock+season so sessions
        // created before the crop plan entry existed still trigger the update.
        let cpId = session.crop_plan_entry_id;
        if (!cpId) {
          const cpMatch = _findCropPlan(session.field_name, session.sub_block, session.season_label);
          if (cpMatch) {
            cpId = cpMatch.id;
            // Persist the link so future closes / deletes stay in sync
            await dbUpdate('planting_sessions', session.id, { crop_plan_entry_id: cpId }).catch(() => {});
            session.crop_plan_entry_id = cpId;
          }
        }
        if (cpId && !session.is_replant) {
          // Sum ha across ALL closed sessions linked to this crop plan entry (replants excluded)
          // Also pick up sibling sessions that share paddock+season but may not have cpId stored yet
          const siblingHa = _sessions
            .filter(s => {
              if (s.id === session.id) return true; // current (just closed)
              if (s.status !== 'closed') return false;
              if (s.crop_plan_entry_id === cpId) return true;
              // Also match by paddock+season for unlinked siblings
              const siblMatch = _findCropPlan(s.field_name, s.sub_block, s.season_label);
              return siblMatch?.id === cpId;
            })
            .reduce((t, s) => t + _countedHa(s), 0);
          const plantedHa = siblingHa > 0 ? siblingHa : _countedHa(session) || null;
          if (plantedHa != null) {
            const cpUpdates = { planted_ha: plantedHa, status: 'planted' };
            // Use actual variety/commodity from rows — most accurate record of what was planted
            if (dominantVariety)   cpUpdates.variety   = dominantVariety;
            if (dominantCommodity) cpUpdates.commodity = dominantCommodity;
            await dbUpdate('crop_plan_entries', cpId, cpUpdates);
          }
        }
      } catch (e) {
        console.warn('[CFM] Crop plan update skipped:', e.message);
      }

      // Auto-write seed usage movement to stocktake (non-fatal if seed not set up)
      try {
        const { writeSessionSeedUsage } = await import('../stocktake/seed.js?v=1794969436166');
        const farm = getActiveFarm();
        await writeSessionSeedUsage(farm, session);
      } catch (e) {
        console.warn('[CFM] Seed usage auto-write skipped:', e.message);
      }

      toast('Session closed', 'success');
      _view = 'list';
      _render();
    },
  });
}
