// modules/agronomy/crop-plan.js
// Crop Plan — one season at a time (the app's season picker), Summer / Winter.
//
//   Summary strip   planned vs planted ha per crop
//   List            entries grouped by crop: paddock · block · variety · planned · planted · status
//   Not yet planned paddocks from the paddock list with nothing this season/phase
//   Bulk            select rows → assign crop / remove
//   History         click a paddock name → every season it's been in the plan
//
// Data: crop_plan_entries. Season is stored in season_label as "Summer 2026-27" /
// "Winter 2026-27" (Operations matches on the "2026-27" ending) and season_type.

import { dbInsert, dbUpdate, dbDelete } from '../../js/supabase-client.js?v=1794969436166';
import { getActiveFarm, getActiveSeason, canWrite } from '../../js/app-state.js?v=1794969436166';
import { toast, openModal } from '../../js/ui.js?v=1794969436166';

const STATUSES = ['intent', 'budget', 'planted', 'growing', 'harvested'];
const STATUS_LABEL = { intent: 'Intent', budget: 'Budget', planted: 'Planted', growing: 'Growing', harvested: 'Harvested' };
const STATUS_COLOR = {
  intent:    ['var(--surface)', 'var(--hint)'],
  budget:    ['#fef3c7', '#92400e'],
  planted:   ['#dbeafe', '#1e40af'],
  growing:   ['#dcfce7', '#166534'],
  harvested: ['#ede9fe', '#5b21b6'],
};
const ACTUAL = new Set(['planted', 'growing', 'harvested']);

let _phase = 'Summer';
let _search = '';
let _selected = new Set();      // entry ids, or 'pad:<name>' for unplanned paddocks
let _ctx = null;

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
const ha  = v => v == null ? '—' : `${Number(v).toLocaleString('en-AU', { maximumFractionDigits: 1 })}`;

export const seasonOf = e => (e.season_label || '').match(/\d{4}-\d{2,4}/)?.[0] || '';
export const phaseOf  = e => (e.season_type === 'Winter' || /^winter/i.test(e.season_label || '')) ? 'Winter' : 'Summer';
const inSeason = (e, s) => !!s && (e.season_label === s || seasonOf(e) === s);
const plantedHa = e => ACTUAL.has(e.status) ? num(e.planted_ha) : null;
const keyOf = e => `${e.paddock_name}|${e.sub_block || ''}`;

/**
 * ctx: { el, entries, paddocks, cropTypes, refresh(), syncOps() }
 */
export function renderCropPlanView(ctx) {
  _ctx = ctx;
  const { el, entries, paddocks, cropTypes } = ctx;
  const season = getActiveSeason();
  const write  = canWrite();

  if (!season) {
    el.innerHTML = `<div class="empty-state"><p>Pick a season at the top of the page to see its crop plan.</p></div>`;
    return;
  }

  const seasonEntries = entries.filter(e => inSeason(e, season));
  const phaseCount = p => seasonEntries.filter(e => phaseOf(e) === p).length;
  const phaseEntries = seasonEntries.filter(e => phaseOf(e) === _phase);

  // ── Summary by crop ─────────────────────────────────────────────────────
  const byCrop = {};
  phaseEntries.forEach(e => {
    const c = e.commodity || 'No crop set';
    (byCrop[c] ||= { planned: 0, planted: 0, entries: [] });
    byCrop[c].planned += num(e.planned_ha) || 0;
    byCrop[c].planted += plantedHa(e) || 0;
    byCrop[c].entries.push(e);
  });
  const crops = Object.keys(byCrop).sort((a, b) => byCrop[b].planned - byCrop[a].planned || a.localeCompare(b));
  const totPlanned = crops.reduce((s, c) => s + byCrop[c].planned, 0);
  const totPlanted = crops.reduce((s, c) => s + byCrop[c].planted, 0);

  // ── Search ──────────────────────────────────────────────────────────────
  const q = _search.trim().toLowerCase();
  const match = e => !q || [e.paddock_name, e.sub_block, e.variety, e.commodity].some(v => (v || '').toLowerCase().includes(q));

  // Paddocks with nothing this season + phase
  const plannedNames = new Set(phaseEntries.map(e => e.paddock_name));
  const unplanned = paddocks
    .filter(p => !plannedNames.has(p.name))
    .filter(p => !q || p.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Drop selections that are no longer on screen
  const visibleIds = new Set([...phaseEntries.map(e => e.id), ...unplanned.map(p => 'pad:' + p.name)]);
  _selected = new Set([..._selected].filter(id => visibleIds.has(id)));

  const pct = (a, b) => b > 0 ? Math.min(100, Math.round(a / b * 100)) : 0;
  const card = (label, planned, planted, strong) => `
    <div style="min-width:150px;flex:1;max-width:230px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:${strong ? 'var(--ink)' : 'var(--surface)'};color:${strong ? '#fff' : 'var(--ink)'}">
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(label)}</div>
      <div style="display:flex;align-items:baseline;gap:6px;margin-top:4px">
        <span style="font-size:20px;font-weight:700;font-variant-numeric:tabular-nums">${ha(planted)}</span>
        <span style="font-size:12px;opacity:.7">/ ${ha(planned)} ha planted</span>
      </div>
      <div style="height:4px;border-radius:2px;background:${strong ? 'rgba(255,255,255,.2)' : 'var(--border)'};margin-top:7px;overflow:hidden">
        <div style="height:100%;width:${pct(planted, planned)}%;background:${strong ? '#fff' : 'var(--green, #16a34a)'}"></div>
      </div>
    </div>`;

  const th = (t, right, w) => `<th style="padding:8px 10px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:${right ? 'right' : 'left'};${w ? `width:${w};` : ''}white-space:nowrap">${t}</th>`;
  const chk = id => write ? `<td style="padding:8px 4px 8px 12px;width:28px"><input type="checkbox" class="cp2-sel" data-id="${esc(id)}" ${_selected.has(id) ? 'checked' : ''}></td>` : '';
  const pill = s => { const [bg, fg] = STATUS_COLOR[s] || STATUS_COLOR.intent; return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:${bg};color:${fg};border:1px solid var(--border)">${STATUS_LABEL[s] || esc(s || '—')}</span>`; };

  const groupHtml = crops.map(c => {
    const rows = byCrop[c].entries.filter(match)
      .sort((a, b) => a.paddock_name.localeCompare(b.paddock_name) || (a.sub_block || '').localeCompare(b.sub_block || ''));
    if (!rows.length) return '';
    return `
      <tr><td colspan="${write ? 7 : 6}" style="padding:12px 12px 6px;background:var(--page-bg);border-top:1px solid var(--border)">
        <span style="font-weight:700;color:var(--ink)">${esc(c)}</span>
        <span style="font-size:12px;color:var(--hint);margin-left:8px">${ha(byCrop[c].planned)} ha planned · ${ha(byCrop[c].planted)} ha planted · ${byCrop[c].entries.length} paddock${byCrop[c].entries.length === 1 ? '' : 's'}</span>
      </td></tr>
      ${rows.map(e => `
        <tr class="cp2-row" data-id="${e.id}" style="border-top:1px solid var(--border-light);${write ? 'cursor:pointer' : ''}">
          ${chk(e.id)}
          <td style="padding:8px 10px">
            <a href="#" class="cp2-hist" data-paddock="${esc(e.paddock_name)}" style="font-weight:600;color:var(--ink);text-decoration:none">${esc(e.paddock_name)}</a>
            ${e.sub_block ? `<span style="color:var(--hint)"> · ${esc(e.sub_block)}</span>` : ''}
          </td>
          <td style="padding:8px 10px;color:var(--ink-mid)">${esc(e.variety || '—')}</td>
          <td style="padding:8px 10px;text-align:right;font-variant-numeric:tabular-nums">${ha(num(e.planned_ha))}</td>
          <td style="padding:8px 10px;text-align:right;font-variant-numeric:tabular-nums;color:${plantedHa(e) ? 'var(--green, #16a34a)' : 'var(--hint)'};font-weight:${plantedHa(e) ? 600 : 400}">${ha(plantedHa(e))}</td>
          <td style="padding:8px 10px">${pill(e.status)}</td>
        </tr>`).join('')}`;
  }).join('');

  const unplannedHtml = unplanned.length ? `
      <tr><td colspan="${write ? 7 : 6}" style="padding:12px 12px 6px;background:var(--page-bg);border-top:1px solid var(--border)">
        <span style="font-weight:700;color:var(--hint)">Not yet planned</span>
        <span style="font-size:12px;color:var(--hint);margin-left:8px">${unplanned.length} paddock${unplanned.length === 1 ? '' : 's'} · ${ha(unplanned.reduce((s, p) => s + (num(p.area_ha) || 0), 0))} ha${write ? ' — tick them and use Assign crop' : ''}</span>
      </td></tr>
      ${unplanned.map(p => `
        <tr style="border-top:1px solid var(--border-light);color:var(--hint)">
          ${chk('pad:' + p.name)}
          <td style="padding:7px 10px"><a href="#" class="cp2-hist" data-paddock="${esc(p.name)}" style="color:var(--ink-mid);text-decoration:none">${esc(p.name)}</a></td>
          <td style="padding:7px 10px">—</td>
          <td style="padding:7px 10px;text-align:right">${p.area_ha != null ? ha(num(p.area_ha)) + ' ha area' : '—'}</td>
          <td></td><td></td>
        </tr>`).join('')}` : '';

  const seg = p => `<button class="cp2-phase" data-phase="${p}" style="border:0;padding:6px 14px;font-size:13px;font-weight:600;cursor:pointer;background:${_phase === p ? 'var(--ink)' : 'transparent'};color:${_phase === p ? '#fff' : 'var(--ink-mid)'}">${p}${phaseCount(p) ? ` <span style="opacity:.65;font-weight:500">${phaseCount(p)}</span>` : ''}</button>`;

  el.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px">
      <h2 style="font-size:var(--text-md);font-weight:700;margin:0">Crop Plan · ${esc(season)}</h2>
      <div style="display:inline-flex;border:1px solid var(--border);border-radius:8px;overflow:hidden">${seg('Summer')}${seg('Winter')}</div>
      <div style="margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <input type="search" id="cp2-search" class="form-input" placeholder="Search paddock, crop, variety…" value="${esc(_search)}" style="width:220px;font-size:13px;padding:6px 10px">
        ${write ? `<button class="btn btn-ghost btn-sm" id="cp2-sync" title="Update planted ha from closed planting sessions in Operations">↺ Sync from Ops</button>
        <button class="btn btn-primary btn-sm" id="cp2-add">+ Add</button>` : ''}
      </div>
    </div>

    ${crops.length ? `
    <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px">
      ${crops.length > 1 ? card(`${_phase} total`, totPlanned, totPlanted, true) : ''}
      ${crops.map(c => card(c, byCrop[c].planned, byCrop[c].planted)).join('')}
    </div>` : ''}

    <div id="cp2-bulk" style="display:${_selected.size ? 'flex' : 'none'};align-items:center;gap:10px;padding:8px 12px;margin-bottom:10px;border:1px solid var(--blue);background:var(--blue-light, #eff6ff);border-radius:8px;font-size:13px">
      <strong id="cp2-bulk-n">${_selected.size} selected</strong>
      <button class="btn btn-primary btn-sm" id="cp2-bulk-assign">Assign crop</button>
      <button class="btn btn-secondary btn-sm" id="cp2-bulk-remove">Remove from plan</button>
      <button class="btn btn-ghost btn-sm" id="cp2-bulk-clear" style="margin-left:auto">Clear</button>
    </div>

    ${phaseEntries.length || unplanned.length ? `
    <div class="card" style="padding:0;overflow:hidden">
      <div style="overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:560px">
          <thead><tr style="background:var(--surface)">
            ${write ? `<th style="padding:8px 4px 8px 12px;width:28px"><input type="checkbox" id="cp2-sel-all" title="Select all"></th>` : ''}
            ${th('Paddock')}${th('Variety')}${th('Planned ha', 1, '110px')}${th('Planted ha', 1, '110px')}${th('Status', 0, '110px')}
          </tr></thead>
          <tbody>
            ${groupHtml || (phaseEntries.length ? `<tr><td colspan="7" style="padding:16px;color:var(--hint)">No planned paddocks match “${esc(_search)}”.</td></tr>` : '')}
            ${unplannedHtml}
          </tbody>
        </table>
      </div>
    </div>` : `
    <div class="empty-state" style="padding:40px 20px">
      <p>Nothing in the ${_phase.toLowerCase()} ${esc(season)} plan yet, and no paddocks are set up.</p>
      ${write ? `<button class="btn btn-primary" id="cp2-add-empty">+ Add to plan</button>` : ''}
    </div>`}
  `;

  _bind(el, { season, phaseEntries, unplanned });
}

// ── Wiring ────────────────────────────────────────────────────────────────
function _bind(el, { season, phaseEntries, unplanned }) {
  const rerender = () => renderCropPlanView(_ctx);
  const byId = id => _ctx.entries.find(e => e.id === id);

  el.querySelectorAll('.cp2-phase').forEach(b => b.addEventListener('click', () => { _phase = b.dataset.phase; _selected.clear(); rerender(); }));

  const search = el.querySelector('#cp2-search');
  search?.addEventListener('input', () => {
    _search = search.value;
    const pos = search.selectionStart;
    rerender();
    const s2 = el.querySelector('#cp2-search'); s2?.focus(); s2?.setSelectionRange(pos, pos);
  });

  el.querySelector('#cp2-add')?.addEventListener('click', () => _openEntryModal(null, season));
  el.querySelector('#cp2-add-empty')?.addEventListener('click', () => _openEntryModal(null, season));
  el.querySelector('#cp2-sync')?.addEventListener('click', () => _ctx.syncOps());

  el.querySelectorAll('.cp2-hist').forEach(a => a.addEventListener('click', ev => {
    ev.preventDefault(); ev.stopPropagation();
    _openHistory(a.dataset.paddock);
  }));

  el.querySelectorAll('.cp2-row').forEach(tr => tr.addEventListener('click', ev => {
    if (ev.target.closest('input,a') || !canWrite()) return;
    const e = byId(tr.dataset.id);
    if (e) _openEntryModal(e, season);
  }));

  // Selection
  const syncBulk = () => {
    const bar = el.querySelector('#cp2-bulk');
    if (bar) bar.style.display = _selected.size ? 'flex' : 'none';
    const n = el.querySelector('#cp2-bulk-n'); if (n) n.textContent = `${_selected.size} selected`;
  };
  el.querySelectorAll('.cp2-sel').forEach(cb => cb.addEventListener('change', () => {
    cb.checked ? _selected.add(cb.dataset.id) : _selected.delete(cb.dataset.id);
    syncBulk();
  }));
  el.querySelector('#cp2-sel-all')?.addEventListener('change', ev => {
    el.querySelectorAll('.cp2-sel').forEach(cb => { cb.checked = ev.target.checked; ev.target.checked ? _selected.add(cb.dataset.id) : _selected.delete(cb.dataset.id); });
    syncBulk();
  });
  el.querySelector('#cp2-bulk-clear')?.addEventListener('click', () => { _selected.clear(); rerender(); });

  el.querySelector('#cp2-bulk-assign')?.addEventListener('click', () => {
    const ents = [..._selected].filter(id => !id.startsWith('pad:')).map(byId).filter(Boolean);
    const pads = [..._selected].filter(id => id.startsWith('pad:')).map(id => unplanned.find(p => 'pad:' + p.name === id)).filter(Boolean);
    _openBulkAssign(ents, pads, season);
  });
  el.querySelector('#cp2-bulk-remove')?.addEventListener('click', () => {
    const ents = [..._selected].filter(id => !id.startsWith('pad:')).map(byId).filter(Boolean);
    if (!ents.length) { toast('Only planned paddocks can be removed', 'error'); return; }
    openModal({
      title: 'Remove from plan',
      bodyHTML: `<p style="font-size:14px">Remove ${ents.length} entr${ents.length === 1 ? 'y' : 'ies'} from the ${_phase.toLowerCase()} ${esc(season)} plan?</p>
        ${ents.some(e => ACTUAL.has(e.status)) ? `<p style="font-size:13px;color:var(--red)">Some of these are already planted. Their planting sessions in Operations stay, but lose their link to the plan.</p>` : ''}`,
      confirmLabel: 'Remove',
      onConfirm: async () => {
        await Promise.all(ents.map(e => dbDelete('crop_plan_entries', e.id)));
        _selected.clear();
        toast(`Removed ${ents.length} from the plan`, 'success');
        await _ctx.refresh();
      },
    });
  });
}

// ── Add / edit one entry ──────────────────────────────────────────────────
function _openEntryModal(entry, season) {
  const { paddocks, cropTypes, entries } = _ctx;
  const isEdit = !!entry;
  const phase  = isEdit ? phaseOf(entry) : _phase;
  const padNames = [...new Set([...paddocks.map(p => p.name), ...(entry ? [entry.paddock_name] : [])])].sort();
  const crops = [...new Set([...cropTypes, ...(entry?.commodity ? [entry.commodity] : [])])];

  const body = `
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">Paddock *</label>
        <select class="form-select" id="cp2-paddock">
          <option value="">— Select —</option>
          ${padNames.map(n => `<option value="${esc(n)}" ${entry?.paddock_name === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label class="form-label">Block <span style="color:var(--hint);font-weight:400">(optional, if the paddock is split)</span></label>
        <input class="form-input" id="cp2-block" value="${esc(entry?.sub_block || '')}" placeholder="e.g. North, Refuge">
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">Season</label>
        <select class="form-select" id="cp2-phase">
          ${['Summer', 'Winter'].map(p => `<option ${p === phase ? 'selected' : ''}>${p}</option>`).join('')}
        </select>
        <div style="font-size:11px;color:var(--hint);margin-top:3px">${esc(season)}</div>
      </div>
      <div class="form-group">
        <label class="form-label">Crop *</label>
        <select class="form-select" id="cp2-crop">
          <option value="">— Select —</option>
          ${crops.map(c => `<option value="${esc(c)}" ${entry?.commodity === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label class="form-label">Variety</label>
        <input class="form-input" id="cp2-variety" value="${esc(entry?.variety || '')}" placeholder="e.g. Sicot 761B3XF">
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label class="form-label">Planned ha</label>
        <input class="form-input" id="cp2-planned" type="number" min="0" step="0.1" value="${entry?.planned_ha ?? ''}">
        <div id="cp2-area" style="font-size:11px;color:var(--hint);margin-top:3px"></div>
      </div>
      <div class="form-group">
        <label class="form-label">Planted ha</label>
        <input class="form-input" id="cp2-planted" type="number" min="0" step="0.1" value="${entry?.planted_ha ?? ''}">
        <div style="font-size:11px;color:var(--hint);margin-top:3px">Filled in from Operations when planting sessions close</div>
      </div>
      <div class="form-group">
        <label class="form-label">Status</label>
        <select class="form-select" id="cp2-status">
          ${STATUSES.map(s => `<option value="${s}" ${(entry?.status || 'intent') === s ? 'selected' : ''}>${STATUS_LABEL[s]}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="form-group">
      <label class="form-label">Notes</label>
      <textarea class="form-input" id="cp2-notes" rows="2">${esc(entry?.notes || '')}</textarea>
    </div>
    ${isEdit ? `<div style="border-top:1px solid var(--border);padding-top:10px;margin-top:4px">
      <button type="button" class="btn btn-ghost btn-sm" id="cp2-delete" style="color:var(--red)">Remove from plan</button>
    </div>` : ''}`;

  const { overlay, close } = openModal({
    title: isEdit ? `${entry.paddock_name}${entry.sub_block ? ' · ' + entry.sub_block : ''}` : 'Add to crop plan',
    bodyHTML: body,
    confirmLabel: isEdit ? 'Save' : 'Add to plan',
    wide: true,
    onConfirm: async () => {
      const g = id => overlay.querySelector(id);
      const paddock = g('#cp2-paddock').value.trim();
      const block   = g('#cp2-block').value.trim() || null;
      const ph      = g('#cp2-phase').value;
      const crop    = g('#cp2-crop').value;
      if (!paddock) throw new Error('Choose a paddock');
      if (!crop)    throw new Error('Choose a crop');
      const label = `${ph} ${season}`;
      const clash = entries.find(e => e.id !== entry?.id && e.paddock_name === paddock && (e.sub_block || null) === block
        && inSeason(e, season) && phaseOf(e) === ph);
      if (clash) throw new Error(`${paddock}${block ? ' · ' + block : ''} already has a ${ph.toLowerCase()} ${season} entry (${clash.commodity || 'no crop'}). Edit that one instead.`);
      const row = {
        paddock_name: paddock, sub_block: block,
        season_label: label, season_type: ph,
        commodity: crop, variety: g('#cp2-variety').value.trim() || null,
        planned_ha: num(g('#cp2-planned').value), planted_ha: num(g('#cp2-planted').value),
        status: g('#cp2-status').value, notes: g('#cp2-notes').value.trim() || null,
        updated_at: new Date().toISOString(),
      };
      if (isEdit) await dbUpdate('crop_plan_entries', entry.id, row);
      else {
        const farm = getActiveFarm();
        await dbInsert('crop_plan_entries', { ...row, farm_id: farm?.id || farm });
      }
      _phase = ph;
      toast(isEdit ? 'Saved' : 'Added to plan', 'success');
      await _ctx.refresh();
    },
  });

  // Area hint + default planned ha from the paddock's area
  const padSel = overlay.querySelector('#cp2-paddock');
  const plannedEl = overlay.querySelector('#cp2-planned');
  const showArea = () => {
    const p = paddocks.find(x => x.name === padSel.value);
    const a = num(p?.area_ha);
    overlay.querySelector('#cp2-area').textContent = a != null ? `Paddock area ${ha(a)} ha` : '';
    if (!isEdit && a != null && !overlay.querySelector('#cp2-block').value && plannedEl.dataset.touched !== '1') plannedEl.value = a;
  };
  plannedEl.addEventListener('input', () => { plannedEl.dataset.touched = '1'; });
  padSel.addEventListener('change', showArea);
  showArea();

  overlay.querySelector('#cp2-delete')?.addEventListener('click', async () => {
    const btn = overlay.querySelector('#cp2-delete');
    if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Click again to remove'; return; }
    try {
      await dbDelete('crop_plan_entries', entry.id);
      toast('Removed from plan', 'success');
      close();
      await _ctx.refresh();
    } catch (e) { toast('Could not remove: ' + e.message, 'error'); }
  });
}

// ── Bulk assign ───────────────────────────────────────────────────────────
function _openBulkAssign(ents, pads, season) {
  const { cropTypes } = _ctx;
  const n = ents.length + pads.length;
  if (!n) return;
  const { overlay } = openModal({
    title: `Assign crop to ${n} paddock${n === 1 ? '' : 's'}`,
    bodyHTML: `
      <div class="form-row">
        <div class="form-group">
          <label class="form-label">Crop *</label>
          <select class="form-select" id="cp2b-crop"><option value="">— Select —</option>
            ${cropTypes.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select>
        </div>
        <div class="form-group">
          <label class="form-label">Variety <span style="color:var(--hint);font-weight:400">(optional)</span></label>
          <input class="form-input" id="cp2b-variety" placeholder="Leave blank to keep each paddock's variety">
        </div>
      </div>
      <p style="font-size:12px;color:var(--hint);margin:0">
        ${_phase} ${esc(season)}.
        ${pads.length ? `${pads.length} unplanned paddock${pads.length === 1 ? '' : 's'} will be added with planned ha set to the paddock area.` : ''}
        ${ents.length ? `${ents.length} existing entr${ents.length === 1 ? 'y' : 'ies'} will change crop; their hectares stay as they are.` : ''}
      </p>`,
    confirmLabel: 'Assign',
    onConfirm: async () => {
      const crop = overlay.querySelector('#cp2b-crop').value;
      const variety = overlay.querySelector('#cp2b-variety').value.trim() || null;
      if (!crop) throw new Error('Choose a crop');
      const farm = getActiveFarm();
      const now = new Date().toISOString();
      await Promise.all(ents.map(e => dbUpdate('crop_plan_entries', e.id, {
        commodity: crop, ...(variety ? { variety } : {}), updated_at: now,
      })));
      if (pads.length) {
        await dbInsert('crop_plan_entries', pads.map(p => ({
          farm_id: farm?.id || farm, paddock_name: p.name, sub_block: null,
          season_label: `${_phase} ${season}`, season_type: _phase,
          commodity: crop, variety, planned_ha: num(p.area_ha), status: 'intent', updated_at: now,
        })));
      }
      _selected.clear();
      toast(`${crop} assigned to ${n} paddock${n === 1 ? '' : 's'}`, 'success');
      await _ctx.refresh();
    },
  });
}

// ── Paddock history ───────────────────────────────────────────────────────
function _openHistory(paddockName) {
  const rows = _ctx.entries
    .filter(e => e.paddock_name === paddockName)
    .sort((a, b) => seasonOf(b).localeCompare(seasonOf(a)) || phaseOf(b).localeCompare(phaseOf(a)) || (a.sub_block || '').localeCompare(b.sub_block || ''));
  const p = _ctx.paddocks.find(x => x.name === paddockName);
  const td = (v, r) => `<td style="padding:7px 10px;${r ? 'text-align:right;font-variant-numeric:tabular-nums' : ''}">${v}</td>`;
  openModal({
    title: `${paddockName} — crop history`,
    wide: true,
    confirmLabel: 'Close',
    showCancel: false,
    onConfirm: async () => {},
    bodyHTML: `
      ${p?.area_ha != null ? `<p style="font-size:12px;color:var(--hint);margin:0 0 10px">Paddock area ${ha(num(p.area_ha))} ha${p.type ? ' · ' + esc(p.type) : ''}</p>` : ''}
      ${rows.length ? `
      <div style="overflow-x:auto;border:1px solid var(--border);border-radius:8px">
        <table style="width:100%;border-collapse:collapse;font-size:13px;min-width:560px">
          <thead style="background:var(--page-bg)"><tr>
            ${['Season', '', 'Block', 'Crop', 'Variety', 'Planned', 'Planted', 'Status'].map((h, i) => `<th style="padding:7px 10px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:${i === 5 || i === 6 ? 'right' : 'left'}">${h}</th>`).join('')}
          </tr></thead>
          <tbody>${rows.map(e => `<tr style="border-top:1px solid var(--border-light)">
            ${td(`<strong>${esc(seasonOf(e) || e.season_label || '—')}</strong>`)}${td(phaseOf(e))}${td(esc(e.sub_block || '—'))}
            ${td(esc(e.commodity || '—'))}${td(esc(e.variety || '—'))}${td(ha(num(e.planned_ha)), 1)}${td(ha(plantedHa(e)), 1)}${td(STATUS_LABEL[e.status] || esc(e.status || '—'))}
          </tr>`).join('')}</tbody>
        </table>
      </div>` : `<p style="color:var(--hint)">${esc(paddockName)} hasn't been in a crop plan yet.</p>`}`,
  });
}
