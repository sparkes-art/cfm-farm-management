// modules/monthly-report/monthly-report.js
// Monthly investor report. Pick a month → every section is pre-filled from live data
// (weather, water, crop plan + planting, stocktake, livestock, contracts, prices,
// agronomy visits). The manager adds commentary, picks operator / agronomist notes,
// photos, BOM outlook and WHS figures, then previews and exports an A4 landscape PDF.
// Finalising freezes the figures (snapshot) so the PDF can be reproduced exactly.
//
// Table: monthly_reports (migration 040). Photos: cfm-documents bucket.

import { dbSelect, dbInsert, dbUpdate, uploadFile, subscribeTable } from '../../js/supabase-client.js?v=1794969436166';
import { getActiveFarm, getActiveSeason, getSession, canWrite } from '../../js/app-state.js?v=1794969436166';
import { toast } from '../../js/ui.js?v=1794969436166';
import { buildReportData, monthLabel, monthShort, seasonMonths } from './report-data.js?v=1797110000000';
import { renderPages, printDocument, PAGE_CSS } from './report-pages.js?v=1797120000000';

const SECTIONS = [
  { key: 'summary',   label: 'Summary & what changed', needs: c => !c.summary?.text },
  { key: 'season',    label: 'Season & weather' },
  { key: 'outlook',   label: 'Seasonal outlook', needs: c => c.outlook?.rain === undefined || c.outlook?.rain === '' },
  { key: 'water',     label: 'Water' },
  { key: 'cropping',  label: 'Cropping, field & agronomist notes', needs: c => !c.cropping?.text },
  { key: 'yield',     label: 'Yield zones', needs: c => !c.yield?.image },
  { key: 'inputs',    label: 'Inputs: used & on hand' },
  { key: 'livestock', label: 'Livestock' },
  { key: 'whs',       label: 'Work health & safety', needs: c => c.whs?.lti === undefined },
  { key: 'marketing', label: 'Marketing' },
  { key: 'other',     label: 'Other updates & coming up', needs: c => !c.other?.text },
  { key: 'photos',    label: 'Photos' },
  { key: 'snapshot',  label: 'Management report by commodity' },
];

let _el = null, _subs = [], _month = null, _report = null, _content = {}, _data = null, _section = 'summary', _view = 'edit';
let _saveTimer = null, _savingVersion = 0, _lastSavedAt = null;

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const defaultMonth = season => {
  const months = seasonMonths(season);
  const now = new Date();
  // Last full month that falls in the season
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const key = `${lastMonth.getFullYear()}-${String(lastMonth.getMonth() + 1).padStart(2, '0')}`;
  return months.includes(key) ? key : (key > months[11] ? months[11] : months[0]);
};

export function unmountMonthlyReport() {
  _subs.forEach(s => { try { s.unsubscribe ? s.unsubscribe() : s(); } catch {} });
  _subs = []; _el = null; clearTimeout(_saveTimer);
}

export async function mountMonthlyReport(container) {
  _el = container;
  const farm = getActiveFarm(), season = getActiveSeason();
  if (!farm || !season) { container.innerHTML = '<div class="empty-state"><p>Pick a farm and season.</p></div>'; return; }
  _month = _month && seasonMonths(season).includes(_month) ? _month : defaultMonth(season);
  try {
    _subs.push(subscribeTable('monthly_reports', farm.id, (ev, payload) => {
      const row = payload?.record || payload?.new || payload?.data?.record || null;
      if (!row || row.report_month !== _month) return;
      if (_lastSavedAt && row.updated_at && row.updated_at <= _lastSavedAt) return;
      if (document.activeElement && _el?.contains(document.activeElement) && /TEXTAREA|INPUT/.test(document.activeElement.tagName)) return;
      _loadMonth(true);
    }));
  } catch {}
  await _loadMonth();
}

async function _loadMonth(quiet) {
  const farm = getActiveFarm(), season = getActiveSeason();
  if (!quiet) _el.innerHTML = `${_css()}<div class="mr-wrap"><div class="mr-loading">Loading ${monthLabel(_month)}…</div></div>`;
  let rows = [], missing = false;
  try { rows = await dbSelect('monthly_reports', `farm_id=eq.${farm.id}&report_month=eq.${_month}`); }
  catch { missing = true; }
  _report = rows[0] || null;
  _content = _report?.content || {};
  if (_report?.status === 'final' && _report.snapshot) _data = _report.snapshot;
  else {
    // Previous report's reforecasts, so "what changed" compares to last month's figure
    const prev = await dbSelect('monthly_reports', `farm_id=eq.${farm.id}&report_month=lt.${_month}&order=report_month.desc&limit=1`).catch(() => []);
    const c = { ..._content, cropping: { ...(_content.cropping || {}), reforecastsPrev: prev[0]?.content?.cropping?.reforecasts || {} } };
    _data = await buildReportData(farm, season, _month, c);
  }
  _draw(missing);
}

// ── Save (debounced) ─────────────────────────────────────────────────────
function _queueSave() {
  clearTimeout(_saveTimer);
  const s = _el?.querySelector('#mr-saved'); if (s) s.textContent = 'Saving…';
  _saveTimer = setTimeout(_save, 700);
}
async function _save() {
  const farm = getActiveFarm(), season = getActiveSeason();
  const v = ++_savingVersion;
  try {
    const now = new Date().toISOString();
    if (_report?.id) await dbUpdate('monthly_reports', _report.id, { content: _content, updated_at: now });
    else _report = await dbInsert('monthly_reports', { farm_id: farm.id, season, report_month: _month, status: 'draft', content: _content, created_by: getSession()?.user?.id || null });
    _lastSavedAt = now;
    if (v === _savingVersion) { const s = _el?.querySelector('#mr-saved'); if (s) s.textContent = 'Saved'; }
  } catch (e) {
    const s = _el?.querySelector('#mr-saved'); if (s) s.textContent = 'Not saved';
    toast(/monthly_reports/.test(e.message) ? 'Run migration 040 in Supabase first' : 'Save failed: ' + e.message.slice(0, 100), 'error');
  }
}
const _set = (sec, key, val) => { _content[sec] = { ...(_content[sec] || {}), [key]: val }; _queueSave(); _refreshNav(); };

// ── Layout ───────────────────────────────────────────────────────────────
function _draw(missing) {
  const farm = getActiveFarm(), season = getActiveSeason();
  const final = _report?.status === 'final';
  const write = canWrite() && !final;
  const ready = SECTIONS.filter(s => !s.needs || !s.needs(_content)).length;
  _el.innerHTML = `${_css()}
  <div class="mr-wrap">
    ${missing ? `<div class="mr-warn">Monthly reports need migration 040 run in Supabase before they can be saved.</div>` : ''}
    <div class="mr-bar">
      <div style="display:flex;flex-direction:column;gap:2px">
        <span class="mr-crumb">Monthly report · Season ${esc(season)}</span>
        <h1 class="mr-title">${esc(farm.name)} · ${monthLabel(_month)}</h1>
      </div>
      <select id="mr-month" class="mr-select" aria-label="Report month">${seasonMonths(season).map(m => `<option value="${m}" ${m === _month ? 'selected' : ''}>${monthLabel(m)}</option>`).join('')}</select>
      <span class="mr-pill ${final ? 'final' : ''}" id="mr-pill">${final ? `Final · ${new Date(_report.finalised_at).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}` : `Draft · ${ready} of ${SECTIONS.length} sections ready`}</span>
      <span id="mr-saved" class="mr-saved">${_report ? 'Saved' : ''}</span>
      <div class="mr-actions">
        <button class="mr-btn" id="mr-toggle">${_view === 'edit' ? 'Preview PDF' : 'Back to editing'}</button>
        <button class="mr-btn" id="mr-export">Export PDF</button>
        ${canWrite() ? (final ? `<button class="mr-btn" id="mr-reopen">Reopen as draft</button>` : `<button class="mr-btn mr-btn--go" id="mr-finalise">Finalise &amp; export PDF</button>`) : ''}
      </div>
    </div>
    ${_view === 'edit' ? `
    <div class="mr-body">
      <aside class="mr-nav" id="mr-nav"></aside>
      <main class="mr-main" id="mr-main"></main>
    </div>` : `<div class="mr-preview" id="mr-preview"></div>`}
  </div>`;

  _el.querySelector('#mr-month').addEventListener('change', e => { _month = e.target.value; _view = 'edit'; _loadMonth(); });
  _el.querySelector('#mr-toggle').addEventListener('click', () => { _view = _view === 'edit' ? 'preview' : 'edit'; _draw(); });
  _el.querySelector('#mr-export').addEventListener('click', () => _export());
  _el.querySelector('#mr-finalise')?.addEventListener('click', e => _finalise(e.currentTarget));
  _el.querySelector('#mr-reopen')?.addEventListener('click', e => _reopen(e.currentTarget));
  if (_view === 'edit') { _refreshNav(); _drawSection(write); } else _drawPreview();
}

function _refreshNav() {
  const nav = _el?.querySelector('#mr-nav'); if (!nav) return;
  nav.innerHTML = `<span class="mr-navlabel">Sections</span>` + SECTIONS.map((s, i) => {
    const off = s.key !== 'summary' && _content[s.key]?.include === false;
    const needs = s.needs && s.needs(_content);
    const st = off ? ['Left out', '#5B6472'] : needs ? ['Needs input', '#8A5A12'] : ['Ready', '#2F6B4F'];
    return `<button class="mr-navitem ${s.key === _section ? 'on' : ''}" data-sec="${s.key}"><span>${i + 1} · ${s.label}</span><span style="color:${st[1]}">${st[0]}</span></button>`;
  }).join('') + `<p class="mr-hint">Figures refresh from the system until you finalise. Finalising freezes them as at the end of ${monthLabel(_month)}.</p>`;
  nav.querySelectorAll('[data-sec]').forEach(b => b.addEventListener('click', () => { _section = b.dataset.sec; _refreshNav(); _drawSection(canWrite() && _report?.status !== 'final'); }));
  const pill = _el.querySelector('#mr-pill');
  if (pill && _report?.status !== 'final') pill.textContent = `Draft · ${SECTIONS.filter(s => !s.needs || !s.needs(_content)).length} of ${SECTIONS.length} sections ready`;
}

// ── Section editors ──────────────────────────────────────────────────────
const area = (sec, key, label, ph, rows = 5) => `<div class="mr-field"><label class="mr-label" for="f-${sec}-${key}">${label}</label><textarea id="f-${sec}-${key}" data-sec="${sec}" data-key="${key}" rows="${rows}" class="mr-input" placeholder="${esc(ph)}">${esc(_content[sec]?.[key] || '')}</textarea></div>`;
const numIn = (sec, key, label, attrs = '') => `<div class="mr-field"><label class="mr-label" for="f-${sec}-${key}">${label}</label><input id="f-${sec}-${key}" data-sec="${sec}" data-key="${key}" class="mr-input" type="number" ${attrs} value="${_content[sec]?.[key] ?? ''}"></div>`;
const txtIn = (sec, key, label, ph = '') => `<div class="mr-field"><label class="mr-label" for="f-${sec}-${key}">${label}</label><input id="f-${sec}-${key}" data-sec="${sec}" data-key="${key}" class="mr-input" type="text" placeholder="${esc(ph)}" value="${esc(_content[sec]?.[key] ?? '')}"></div>`;
const sysCard = (title, body) => `<section class="mr-card"><div class="mr-cardhead"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2F6B4F" stroke-width="2" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg><b>From the system</b><span>${title}</span></div><div class="mr-cardbody">${body}</div></section>`;
const n0 = v => v == null || isNaN(v) ? '–' : Math.round(v).toLocaleString('en-AU');

function _drawSection(write) {
  const main = _el.querySelector('#mr-main'); if (!main) return;
  const s = SECTIONS.find(x => x.key === _section);
  const d = _data;
  const include = s.key === 'summary' ? '' : `<label class="mr-inc"><input type="checkbox" id="mr-include" ${_content[s.key]?.include === false ? '' : 'checked'}> Include in report</label>`;
  let body = '';
  switch (s.key) {
    case 'summary':
      body = sysCard('What changed this month, worked out from the figures', d.changes.length ? `<table class="mr-t"><thead><tr><th>Measure</th><th class="r">Last month</th><th class="r">This month</th></tr></thead><tbody>${d.changes.map(r => `<tr><td>${esc(r.k)}</td><td class="r">${r.u === '$' ? '$' + n0(r.a) : n0(r.a) + ' ' + r.u}</td><td class="r">${r.u === '$' ? '$' + n0(r.b) : n0(r.b) + ' ' + r.u}</td></tr>`).join('')}</tbody></table>` : '<p class="mr-empty">Nothing to compare yet.</p>')
        + area('summary', 'text', 'Manager’s summary', 'The month in three or four sentences: season, crops, stock, sales, safety.', 7)
        + _photoSlot('summary', 'cover', 'Cover photo', write);
      break;
    case 'season': {
      const w = d.weather;
      body = sysCard('Weather station and rain gauge', `<div class="mr-kv"><span>Rain this month</span><b>${n0(w.month.rain)} mm</b><span>Long-term average</span><b>${n0(w.month.lta)} mm</b><span>Season to date</span><b>${n0(w.season.rain)} mm</b><span>Rain days</span><b>${n0(w.rainDays)}</b><span>Avg max / min</span><b>${w.tmax != null ? w.tmax.toFixed(1) : '–'}° / ${w.tmin != null ? w.tmin.toFixed(1) : '–'}°</b><span>Days over 38°C</span><b>${n0(w.hotDays)}</b></div>`)
        + area('season', 'text', 'Commentary', 'How the season is tracking and what the rain meant for operations.');
      break; }
    case 'outlook':
      body = `<div id="mr-ecmwf"><p class="mr-help">Getting the ECMWF seasonal forecast for the farm…</p></div>
        <div id="mr-bom"><p class="mr-help">Checking the latest Bureau of Meteorology outlook…</p></div>
        <div class="mr-row">${txtIn('outlook', 'period', 'Outlook period', 'Dec to Feb')}${txtIn('outlook', 'issued', 'Issued', 'ECMWF, 10 Dec 2026')}</div>
        <div class="mr-row">${numIn('outlook', 'rain', 'Chance of above-average rain (%)', 'min="0" max="100"')}${numIn('outlook', 'tmean', 'Chance of above-average temperature (%)', 'min="0" max="100"')}</div>
        <details style="margin:4px 0 10px"><summary class="mr-help" style="cursor:pointer">Using BOM's map figures instead (max / min temperature)</summary>
          <p class="mr-help">Read the farm's chances off <a href="https://www.bom.gov.au/climate/outlooks/#/rainfall/median/seasonal/0" target="_blank" rel="noopener">the BOM map</a>, enter them here, and set the source below to BOM.</p>
          <div class="mr-row">${numIn('outlook', 'tmax', 'Chance of above-median max temp (%)', 'min="0" max="100"')}${numIn('outlook', 'tmin', 'Chance of above-median min temp (%)', 'min="0" max="100"')}</div>
          ${txtIn('outlook', 'source', 'Source shown in the report', 'ECMWF SEAS5 via Open-Meteo')}
        </details>`
        + area('outlook', 'text', 'What it means for the farm', 'e.g. supports dryland yields but raises waterlogging risk on the low blocks.', 3);
      break;
    case 'water': {
      const w = d.water;
      body = sysCard(`Meter readings and licences · water year ${w.waterYear}`, w.has ? `<div class="mr-kv"><span>Licence</span><b>${n0(w.licence)} ML</b><span>Used to date</span><b>${n0(w.used)} ML</b><span>Used this month</span><b>${n0(w.usedMonth)} ML</b><span>Bores read</span><b>${w.bores.length}</b></div>` : '<p class="mr-empty">No water licences or meter readings for this farm. The section is left out.</p>')
        + area('water', 'text', 'Commentary', 'Irrigation, allocation and anything unusual on the bores.', 3);
      break; }
    case 'cropping': {
      const refc = _content.cropping?.reforecasts || {};
      body = sysCard('Crop plan, planting operations and budget', d.crops.length ? `<table class="mr-t"><thead><tr><th>Crop</th><th class="r">Budget ha</th><th class="r">Forecast ha</th><th class="r">Budget yield</th><th class="r">Reforecast yield</th><th class="r">Est. prod</th></tr></thead><tbody>${d.crops.map(r => `<tr><td>${esc(r.crop)}</td><td class="r">${n0(r.budgetHa)}</td><td class="r">${n0(r.forecastHa)}${r.plantedHa ? ` <span style="color:#8a94a6">(${n0(r.plantedHa)} planted)</span>` : ''}</td><td class="r">${r.budgetYield != null ? r.budgetYield.toFixed(2) + ' ' + r.unit + '/ha' : '–'}</td><td class="r"><input class="mr-input mr-mini" type="number" step="0.01" min="0" data-refc="${esc(r.crop.toLowerCase())}" value="${refc[r.crop.toLowerCase()] ?? ''}" placeholder="${r.budgetYield != null ? r.budgetYield.toFixed(2) : ''}" aria-label="Reforecast yield for ${esc(r.crop)}" ${write ? '' : 'disabled'}></td><td class="r">${r.estProd != null ? n0(r.estProd) + ' ' + r.unit : '–'}</td></tr>`).join('')}</tbody></table><p class="mr-help" style="margin:8px 0 0">Leave reforecast blank to keep the budget yield. Change it only for a real shift (damage, rain, area taken out).</p>${d.crops.some(r => r.noBudget) ? `<p class="mr-help" style="margin:6px 0 0;color:#9A5B13">No budget in the Management Report for: <b>${d.crops.filter(r => r.noBudget).map(r => esc(r.crop)).join(', ')}</b>. Budget ha and yield show as “–” until a crop type with that name is added there.</p>` : ''}` : '<p class="mr-empty">No crops in this season’s crop plan.</p>')
        + area('cropping', 'text', 'Commentary', 'Planting progress, crop condition, reforecast reasons.')
        + _pickList('From the field', 'Operator notes from planting operations this month. Ticked notes print as quotes (up to three).', d.fieldNotes.map(n => ({ id: n.id, meta: `<b>${esc(n.where)} · ${esc(n.crop || '')}</b> · ${esc(n.who)} · ${esc(n.kind)} · ${n.date}`, text: n.text })), 'fieldNotes', write)
        + _pickList('From the agronomist', 'Agronomy visit reports this month. Ticked visits print in the agronomist box.', d.agronomist.map(a => ({ id: a.id, meta: `<b>Visit ${a.date}</b> · ${esc(a.who)}`, text: a.text })), 'agronomist', write)
        + area('cropping', 'agronomistSummary', 'Agronomist box wording (optional)', 'Leave blank to print the ticked visit notes as written.', 3);
      break; }
    case 'yield':
      body = `<p class="mr-help">Export the yield zone map from Agronomy › Yield analysis (screenshot or image) and drop it here.</p>`
        + _photoSlot('yield', 'imageObj', 'Yield zone map', write, true)
        + txtIn('yield', 'caption', 'Caption', 'Airstrip, 2025-26 cotton yield by zone (John Deere picker data)')
        + area('yield', 'text', 'What it shows', 'e.g. cotton went in only where last season beat the breakeven.', 3);
      break;
    case 'inputs':
      body = sysCard('Stocktake ledger, valued at average cost', d.inputs.length ? `<table class="mr-t"><thead><tr><th>Input</th><th class="r">Used to date</th><th class="r">On hand</th></tr></thead><tbody>${d.inputs.map(i => `<tr><td>${i.label}</td><td class="r">$${n0(i.usedV)}${i.used != null ? ` · ${n0(i.used)} ${esc(i.unit)}` : ''}</td><td class="r">$${n0(i.onHandV)}${i.onHand != null ? ` · ${n0(i.onHand)} ${esc(i.unit)}` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="mr-empty">No inputs in the stocktake yet.</p>')
        + area('inputs', 'text', 'Commentary', 'What’s been applied, what’s on order, anything running short.', 3);
      break;
    case 'livestock':
      body = sysCard('Livestock movements in the stocktake', d.livestock ? `<table class="mr-t"><thead><tr><th>Class</th><th class="r">Opening</th><th class="r">Births</th><th class="r">Sales</th><th class="r">Deaths</th><th class="r">Closing</th></tr></thead><tbody>${d.livestock.rows.map(r => `<tr><td>${esc(r.cls)}</td><td class="r">${n0(r.opening)}</td><td class="r">${n0(r.births)}</td><td class="r">${n0(r.sales)}</td><td class="r">${n0(r.deaths)}</td><td class="r">${n0(r.closing)}</td></tr>`).join('')}</tbody></table>` : '<p class="mr-empty">No livestock in the stocktake. The section is left out.</p>')
        + (d.liveSales && (d.liveSales.ytd.head || d.liveSales.bud.head) ? sysCard('Cattle sales vs budget (management report)', (() => {
            const S = d.liveSales, hd = o => o.head ? '$' + n0(o.dollars / o.head) : '–';
            return `<table class="mr-t"><thead><tr><th></th><th class="r">${monthShort(_month)}</th><th class="r">Season to date</th><th class="r">Budget to date</th></tr></thead><tbody>
              <tr><td>Head sold</td><td class="r">${n0(S.month.head)}</td><td class="r">${n0(S.ytd.head)}</td><td class="r">${n0(S.bud.head)}</td></tr>
              <tr><td>$/hd</td><td class="r">${hd(S.month)}</td><td class="r">${hd(S.ytd)}</td><td class="r">${S.bud.head ? '$' + n0(S.bud.dollars / S.bud.head) : '–'}</td></tr>
              <tr><td>Gross sales</td><td class="r">$${n0(S.month.dollars)}</td><td class="r">$${n0(S.ytd.dollars)}</td><td class="r">$${n0(S.bud.dollars)}</td></tr></tbody></table>
              <p class="mr-help" style="margin:6px 0 0">Shown in $/hd — sale weights are dressed and the budget is liveweight, so $/kg is left off the investor report.</p>`;
          })()) : '')
        + _pickList('Comments from the management report', 'Comments on the cattle card. Ticked comments print as quotes (up to three).', (d.liveComments || []).map(x => ({ id: x.id, meta: `<b>${esc(x.who)}</b> · ${x.date}${x.month ? ' · re ' + x.month : ''}`, text: x.text })), 'comments', write, 'livestock')
        + area('livestock', 'text', 'Commentary', 'Sales, weights and prices, calving, losses.', 3);
      break;
    case 'whs':
      body = `<div class="mr-row">${numIn('whs', 'lti', 'Lost-time injuries', 'min="0"')}${numIn('whs', 'near', 'Near misses', 'min="0"')}${numIn('whs', 'inductions', 'Inductions', 'min="0"')}${numIn('whs', 'training', 'Training sessions', 'min="0"')}</div>`
        + area('whs', 'text', 'Commentary', 'Incidents, near misses and what was done about them.', 3);
      break;
    case 'marketing':
      body = sysCard('Contracts, budget prices and daily price feeds', d.marketing.rows.length ? `<table class="mr-t"><thead><tr><th>Commodity</th><th class="r">Est. production</th><th class="r">Contracted</th><th class="r">Avg price</th><th class="r">Budget</th></tr></thead><tbody>${d.marketing.rows.map(r => `<tr><td>${esc(r.commodity)}</td><td class="r">${r.est != null ? n0(r.est) + ' ' + esc(r.unit) : '–'}</td><td class="r">${n0(r.contracted)} ${esc(r.unit)}</td><td class="r">${r.avg != null ? '$' + n0(r.avg) : '–'}</td><td class="r">${r.budget != null ? '$' + n0(r.budget) : '–'}</td></tr>`).join('')}</tbody></table><p class="mr-help" style="margin:8px 0 0">Price charts are drawn for up to two contracted commodities that have daily prices.</p>` : '<p class="mr-empty">No contracts or budgeted crops this season.</p>')
        + area('marketing', 'text', 'Commentary', 'Contracting progress against budget and the market.', 3);
      break;
    case 'other':
      body = area('other', 'text', 'Other updates', 'Infrastructure, staff, wet season preparation…', 4) + area('other', 'next', 'Coming up next month', 'Main jobs planned for next month.', 3);
      break;
    case 'snapshot': {
      const sn = d.snapshot;
      const m = v => v == null ? '–' : '$' + n0(v);
      body = `<p class="mr-help">Prints one economics table per commodity (area, production, yield, price, income · cattle: head, $/hd, income), six to a page, at the end of the report.</p>` + sysCard('Farming income from the Management Report and crop plan', sn?.rows?.length ? `<table class="mr-t"><thead><tr><th>Commodity</th><th class="r">Budget</th><th class="r">Forecast</th><th class="r">Invoiced to date</th></tr></thead><tbody>${sn.rows.map(r => `<tr><td>${esc(r.name)}</td><td class="r">${m(r.budget)}</td><td class="r">${r.forecast != null ? m(r.forecast) : r.live ? m(r.budget) + ' <span style="color:#8a94a6">(budget)</span>' : '–'}</td><td class="r">${m(r.invoiced)}</td></tr>`).join('')}<tr style="font-weight:700"><td>Total</td><td class="r">${m(sn.total.budget)}</td><td class="r">${m(sn.total.forecast)}</td><td class="r">${m(sn.total.invoiced)}</td></tr></tbody></table>` : '<p class="mr-empty">No farming income set up in the Management Report for this season. The page is left out.</p>')
        + `<label style="display:flex;gap:8px;align-items:center;margin:10px 0;font-size:13px"><input type="checkbox" id="mr-snap-summary" ${_content.snapshot?.summary === true ? 'checked' : ''} ${write ? '' : 'disabled'}> Also add a summary page before the commodity tables (budget / forecast / invoiced tiles and totals)</label>`
        + area('snapshot', 'text', 'Commentary (optional)', 'e.g. forecast is below budget because cotton area moved to Cavalcade.', 3);
      break; }
    case 'photos': {
      const items = _content.photos?.items || [];
      body = `<p class="mr-help">Up to four photos print on the last page, with their captions.</p><div class="mr-photos">${[0, 1, 2, 3].map(i => _photoCard(i, items[i], write)).join('')}</div>`;
      break; }
  }
  main.innerHTML = `<div class="mr-sechead"><h2>${SECTIONS.indexOf(s) + 1} · ${s.label}</h2>${include}</div>${body}`;
  if (!write) main.querySelectorAll('input,textarea,button').forEach(x => { if (!x.closest('.mr-keepon')) x.disabled = true; });
  _wireSection(main);
  if (s.key === 'outlook') { _loadEcmwf(main, write); _loadBom(main, write); }
}



// ── ECMWF seasonal forecast for the farm (on demand, at report time) ──────────
let _ecmwfCache = {};
function _nextMonth(m) { const [y, mm] = m.split('-').map(Number); return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`; }
async function _loadEcmwf(main, write) {
  const box = main.querySelector('#mr-ecmwf'); if (!box) return;
  const f = getActiveFarm() || {};
  const lat = f.settings?.latitude, lon = f.settings?.longitude;
  if (lat == null || lon == null) { box.innerHTML = `<p class="mr-help" style="color:#9A5B13">This farm has no latitude / longitude in Farm Settings, so the ECMWF forecast can't be fetched.</p>`; return; }
  const start = _nextMonth(_month);
  const key = `${lat},${lon},${start}`;
  try {
    if (!_ecmwfCache[key]) {
      const r = await fetch(`/.netlify/functions/seasonal-outlook?lat=${lat}&lon=${lon}&start=${start}`);
      _ecmwfCache[key] = await r.json();
    }
  } catch (e) { _ecmwfCache[key] = { ok: false, error: e.message }; }
  const E = _ecmwfCache[key];
  if (!E?.ok) { box.innerHTML = `<p class="mr-help" style="color:#9A5B13">Couldn't get the ECMWF forecast just now${E?.error ? ` (${esc(E.error)})` : ''}. Use the BOM figures below instead.</p>`; return; }
  const issued = `ECMWF, ${new Date(E.fetchedAt).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const apply = () => {
    const set = (k, v) => { _set('outlook', k, v); const el = main.querySelector(`#f-outlook-${k}`); if (el) el.value = v; };
    set('period', E.period); set('issued', issued); set('rain', E.rain); set('tmean', E.temp); set('source', E.source);
  };
  const o = _content.outlook || {};
  if (write && (o.rain === undefined || o.rain === '' || o.rain === null)) apply();
  const cur = _content.outlook || {};
  const differs = cur.rain !== E.rain || cur.tmean !== E.temp || cur.period !== E.period;
  box.innerHTML = `<section class="mr-card"><div class="mr-cardhead"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2F6B4F" stroke-width="2" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg><b>ECMWF seasonal forecast</b><span>${esc(E.period)} · for the farm's location · ${E.members} model runs</span></div>
    <div class="mr-cardbody">
      <div class="mr-kv"><span>Rain above average</span><b>${E.rain}% chance</b><span>Forecast vs average</span><b>${n0(E.rainForecastMm)} vs ${n0(E.rainClimateMm)} mm</b>
        <span>Temperature above average</span><b>${E.temp}% chance</b><span>Average temperature</span><b>${E.tempAnomalyC >= 0 ? '+' : ''}${E.tempAnomalyC}°C</b></div>
      ${write && differs ? `<p class="mr-help" style="margin:8px 0 0">The figures below differ from this forecast. <button class="mr-link" id="mr-ecmwf-apply">Use the ECMWF figures</button></p>` : ''}
      <p class="mr-help" style="margin:8px 0 0">Chance that the ${esc(E.period)} total (rain) or average (temperature) beats the model's own long-term average, from ${E.members} ECMWF SEAS5 runs. Data: Open-Meteo, CC BY 4.0. BOM's outlook is below as a cross-check.</p>
    </div></section>`;
  box.querySelector('#mr-ecmwf-apply')?.addEventListener('click', () => { apply(); _loadEcmwf(main, write); });
}

// ── BOM seasonal outlook: pre-fill period, issue date and the farm's state lines ──
let _bomCache = null;
const _STATE_NAMES = { NT: 'Northern Territory', QLD: 'Queensland', NSW: 'New South Wales', VIC: 'Victoria', TAS: 'Tasmania', SA: 'South Australia', WA: 'Western Australia' };
function _farmRegions() {
  const f = getActiveFarm() || {};
  const hay = [f.settings?.state, f.settings?.region, f.location, f.region, f.settings?.locationLabel, f.settings?.weather?.locationLabel, f.name].filter(Boolean).join(' ');
  const out = [];
  Object.entries(_STATE_NAMES).forEach(([ab, full]) => { if (new RegExp(`\\b${ab}\\b`).test(hay) || hay.includes(full)) out.push(full); });
  if (out.some(r => ['Northern Territory', 'Queensland', 'Western Australia'].includes(r))) out.push('northern Australia');
  if (out.some(r => ['New South Wales', 'Victoria', 'South Australia', 'Tasmania'].includes(r))) out.push('south-eastern Australia');
  if (out.some(r => ['New South Wales', 'Queensland', 'Victoria'].includes(r))) out.push('eastern Australia');
  return out;
}
async function _loadBom(main, write) {
  const box = main.querySelector('#mr-bom'); if (!box) return;
  try {
    if (!_bomCache) {
      const r = await fetch('/.netlify/functions/bom-outlook');
      _bomCache = await r.json();
    }
  } catch (e) { _bomCache = { ok: false, error: e.message }; }
  const B = _bomCache;
  if (!B?.ok) { box.innerHTML = `<p class="mr-help" style="color:#9A5B13">Couldn't reach the BOM outlook just now${B?.error ? ` (${esc(B.error)})` : ''}. Enter the period and issue date by hand.</p>`; return; }
  const o = _content.outlook || {};
  // First time (or nothing entered): fill period and issue date — only where the farm has no
  // coordinates, since otherwise the ECMWF forecast for the farm fills them
  const f = getActiveFarm() || {};
  const hasCoords = f.settings?.latitude != null && f.settings?.longitude != null;
  if (write && !hasCoords && !o.period && !o.issued && (B.period || B.issued)) {
    if (B.period) _set('outlook', 'period', B.period);
    if (B.issued) _set('outlook', 'issued', B.issued);
    const pi = main.querySelector('#f-outlook-period'), ii = main.querySelector('#f-outlook-issued');
    if (pi && B.period) pi.value = B.period; if (ii && B.issued) ii.value = B.issued;
  }
  const cur = _content.outlook || {};
  const newer = !/ecmwf/i.test(cur.source || cur.issued || '') && cur.issued && B.issued && cur.issued !== B.issued;
  const regs = _farmRegions();
  const lines = regs.length ? regs.flatMap(r => (B.regions?.[r] || []).map(t => ({ r, t }))) : Object.entries(B.regions || {}).flatMap(([r, ts]) => ts.map(t => ({ r, t })));
  const uniq = [...new Map(lines.map(x => [x.t, x])).values()].slice(0, 6);
  // Keep BOM's text with the report so the PDF can print it under the outlook
  if (write) {
    const bom = { title: B.title || null, issued: B.issued || null, url: B.url, overview: (B.overview || []).slice(0, 3), lines: uniq.slice(0, 3).map(x => x.t) };
    if (JSON.stringify(bom) !== JSON.stringify(_content.outlook?.bom || null)) _set('outlook', 'bom', bom);
  }
  box.innerHTML = `<section class="mr-card"><div class="mr-cardhead"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2F6B4F" stroke-width="2" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/></svg><b>From BOM</b><span>${esc(B.title || 'Climate outlook')}${B.issued ? ` · issued ${esc(B.issued)}` : ''}</span></div>
    <div class="mr-cardbody">
      ${newer ? `<p class="mr-help" style="color:#9A5B13;margin:0 0 8px">BOM has issued a newer outlook (${esc(B.issued)}) than the one in this report (${esc(cur.issued)}). ${write ? '<button class="mr-link" id="mr-bom-apply">Use the newer period and date</button>' : ''} Then re-check the three chances on the map.</p>` : ''}
      ${B.overview?.length ? `<div class="mr-label" style="margin-bottom:4px">National overview</div><ul style="margin:0 0 10px 18px;padding:0;font-size:13px;line-height:1.5">${B.overview.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
      ${uniq.length ? `<div class="mr-label" style="margin-bottom:4px">${regs.length ? esc(regs.filter(r => B.regions?.[r]).join(' / ')) : 'By region'}</div>
        ${uniq.map(x => `<div class="mr-note" style="padding:6px 0"><div class="mr-notebody"><span>${esc(x.t)}</span></div>${write ? `<button class="mr-link" data-bom-add="${esc(x.t)}">Add to text</button>` : ''}</div>`).join('')}` : `<p class="mr-help" style="margin:0">BOM's summary doesn't name ${regs.length ? esc(regs[0]) : 'a region'} this time; see the map.</p>`}
      <label style="display:flex;gap:8px;align-items:center;margin-top:10px;font-size:13px"><input type="checkbox" id="mr-bom-show" ${(_content.outlook?.showBom ?? true) ? 'checked' : ''} ${write ? '' : 'disabled'}> Print BOM's ${regs.length ? 'state and ' : ''}national lines under the outlook in the report (up to two)</label>
      <p class="mr-help" style="margin:6px 0 0">Source: <a href="${esc(B.url)}" target="_blank" rel="noopener">BOM long-range forecast</a>.</p>
    </div></section>`;
  box.querySelector('#mr-bom-show')?.addEventListener('change', e => _set('outlook', 'showBom', e.target.checked));
  box.querySelector('#mr-bom-apply')?.addEventListener('click', () => {
    if (B.period) { _set('outlook', 'period', B.period); const el = main.querySelector('#f-outlook-period'); if (el) el.value = B.period; }
    if (B.issued) { _set('outlook', 'issued', B.issued); const el = main.querySelector('#f-outlook-issued'); if (el) el.value = B.issued; }
    _loadBom(main, write);
  });
  box.querySelectorAll('[data-bom-add]').forEach(b => b.addEventListener('click', () => {
    const ta = main.querySelector('#f-outlook-text'); if (!ta) return;
    ta.value = (ta.value ? ta.value.trim() + ' ' : '') + `BOM: ${b.dataset.bomAdd}`;
    _set('outlook', 'text', ta.value);
  }));
}

function _pickList(title, help, items, key, write, group = 'cropping') {
  const picked = _content[group]?.[key] || [];
  return `<section class="mr-card"><div class="mr-cardhead"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2F6B4F" stroke-width="2" aria-hidden="true"><path d="M4 4h16v12H8l-4 4z"/></svg><b>${title}</b><span>${help}</span></div>
  ${items.length ? items.map(it => `<div class="mr-note"><input type="checkbox" data-pick="${key}" data-pick-group="${group}" value="${esc(it.id)}" ${picked.includes(it.id) ? 'checked' : ''} aria-label="Include in report" ${write ? '' : 'disabled'}><div class="mr-notebody"><span class="mr-notemeta">${it.meta}</span><span>“${esc(it.text)}”</span></div>${write ? `<button class="mr-link" data-append="${esc(it.text)}" data-append-to="${group}">Add to commentary</button>` : ''}</div>`).join('') : `<p class="mr-empty" style="padding:10px 16px">None recorded${group === 'cropping' ? ' this month' : ' yet'}.</p>`}</section>`;
}
function _photoSlot(sec, key, label, write, isYield) {
  const v = isYield ? (_content.yield?.image ? { url: _content.yield.image } : null) : _content[sec]?.[key];
  return `<div class="mr-field"><span class="mr-label">${label}</span><div class="mr-photoslot">${v?.url ? `<img src="${esc(v.url)}" alt="${esc(label)}">` : `<span>No image yet</span>`}
  ${write ? `<label class="mr-btn mr-upload">${v?.url ? 'Replace' : 'Upload'}<input type="file" accept="image/*" data-upload="${sec}|${key}" hidden></label>${v?.url ? `<button class="mr-link" data-clear="${sec}|${key}">Remove</button>` : ''}` : ''}</div></div>`;
}
function _photoCard(i, p, write) {
  return `<div class="mr-photocard"><div class="mr-photoslot">${p?.url ? `<img src="${esc(p.url)}" alt="${esc(p.caption || 'Photo')}">` : '<span>Photo ' + (i + 1) + '</span>'}</div>
  ${write ? `<div style="display:flex;gap:8px;align-items:center"><label class="mr-btn mr-upload">${p?.url ? 'Replace' : 'Upload'}<input type="file" accept="image/*" data-photo="${i}" hidden></label>${p?.url ? `<button class="mr-link" data-photo-clear="${i}">Remove</button>` : ''}</div>` : ''}
  <input class="mr-input" type="text" data-caption="${i}" placeholder="Caption" value="${esc(p?.caption || '')}" aria-label="Caption for photo ${i + 1}" ${write ? '' : 'disabled'}></div>`;
}

function _wireSection(main) {
  main.querySelector('#mr-include')?.addEventListener('change', e => _set(_section, 'include', e.target.checked));
  main.querySelector('#mr-snap-summary')?.addEventListener('change', e => _set('snapshot', 'summary', e.target.checked));
  main.querySelectorAll('textarea[data-sec],input[data-sec]').forEach(x => x.addEventListener('input', () => {
    const v = x.type === 'number' ? (x.value === '' ? '' : parseFloat(x.value)) : x.value;
    _set(x.dataset.sec, x.dataset.key, v);
  }));
  main.querySelectorAll('[data-refc]').forEach(x => x.addEventListener('change', async () => {
    const r = { ...(_content.cropping?.reforecasts || {}) };
    if (x.value === '') delete r[x.dataset.refc]; else r[x.dataset.refc] = parseFloat(x.value);
    _set('cropping', 'reforecasts', r);
    await _rebuild();
  }));
  main.querySelectorAll('[data-pick]').forEach(x => x.addEventListener('change', () => {
    const key = x.dataset.pick, group = x.dataset.pickGroup || 'cropping';
    let list = [...(_content[group]?.[key] || [])];
    if (x.checked) list.push(x.value); else list = list.filter(v => v !== x.value);
    if ((key === 'fieldNotes' || key === 'comments') && list.length > 3) { x.checked = false; toast('Up to three fit in the report', 'warning'); return; }
    _set(group, key, list);
  }));
  main.querySelectorAll('[data-append]').forEach(b => b.addEventListener('click', () => {
    const sec = b.dataset.appendTo || 'cropping';
    const ta = main.querySelector(`#f-${sec}-text`); if (!ta) return;
    ta.value = (ta.value ? ta.value.trim() + '\n\n' : '') + b.dataset.append;
    _set(sec, 'text', ta.value);
  }));
  main.querySelectorAll('[data-upload]').forEach(inp => inp.addEventListener('change', async () => {
    const [sec, key] = inp.dataset.upload.split('|');
    const url = await _uploadImage(inp.files[0]); if (!url) return;
    if (sec === 'yield') _set('yield', 'image', url); else _set(sec, key, { url, caption: _content[sec]?.[key]?.caption || '' });
    _drawSection(true);
  }));
  main.querySelectorAll('[data-clear]').forEach(b => b.addEventListener('click', () => {
    const [sec, key] = b.dataset.clear.split('|');
    if (sec === 'yield') _set('yield', 'image', null); else _set(sec, key, null);
    _drawSection(true);
  }));
  const items = () => [...(_content.photos?.items || [])];
  main.querySelectorAll('[data-photo]').forEach(inp => inp.addEventListener('change', async () => {
    const url = await _uploadImage(inp.files[0]); if (!url) return;
    const it = items(); const i = +inp.dataset.photo; it[i] = { ...(it[i] || {}), url };
    _set('photos', 'items', it); _drawSection(true);
  }));
  main.querySelectorAll('[data-photo-clear]').forEach(b => b.addEventListener('click', () => {
    const it = items(); it[+b.dataset.photoClear] = null; _set('photos', 'items', it); _drawSection(true);
  }));
  main.querySelectorAll('[data-caption]').forEach(x => x.addEventListener('input', () => {
    const it = items(); const i = +x.dataset.caption; it[i] = { ...(it[i] || {}), caption: x.value }; _set('photos', 'items', it);
  }));
}

async function _rebuild() {
  const farm = getActiveFarm();
  _data = await buildReportData(farm, getActiveSeason(), _month, _content);
  _drawSection(canWrite() && _report?.status !== 'final');
}

// Shrink photos before upload so the PDF stays a sensible size
async function _uploadImage(file) {
  if (!file) return null;
  const farm = getActiveFarm();
  try {
    const img = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(img.width, img.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.width * scale); cv.height = Math.round(img.height * scale);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.85));
    const path = `monthly-reports/${farm.id}/${_month}/${Date.now()}.jpg`;
    toast('Uploading…');
    return await uploadFile('cfm-documents', path, new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
  } catch (e) { toast('Upload failed: ' + e.message.slice(0, 80), 'error'); return null; }
}

// ── Preview, export, finalise ────────────────────────────────────────────
function _pages() { return renderPages({ farm: getActiveFarm(), month: _month, content: _content, data: _data }); }

function _drawPreview() {
  const box = _el.querySelector('#mr-preview');
  const pages = _pages();
  box.innerHTML = `<style>${PAGE_CSS}</style><div class="mr-pages">${pages.map(p => `<div class="mr-pagewrap">${p}</div>`).join('')}</div>`;
  requestAnimationFrame(() => {
    box.querySelectorAll('.rp-page').forEach(pg => {
      const limit = pg.getBoundingClientRect().bottom - 64;   // footer band
      const over = [...pg.querySelectorAll('*')].some(e => !e.closest('.rp-foot') && e.getClientRects().length && e.getBoundingClientRect().bottom > limit + 1);
      if (over) {
        const warn = document.createElement('div');
        warn.className = 'mr-overflow';
        warn.textContent = `Page ${pg.dataset.page} is too full and will be cut off. Shorten its commentary or leave a section out.`;
        pg.parentElement.prepend(warn);
      }
    });
  });
}

function _export() {
  const farm = getActiveFarm();
  const title = `${farm.name} — Monthly report — ${monthLabel(_month)}`;
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  doc.open(); doc.write(printDocument(_pages(), title)); doc.close();
  const go = async () => {
    try { await doc.fonts?.ready; } catch {}
    await Promise.all([...doc.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })));
    frame.contentWindow.focus();
    frame.contentWindow.print();
    setTimeout(() => frame.remove(), 60000);
  };
  setTimeout(go, 300);
  toast('Choose “Save as PDF” in the print window');
}

async function _finalise(btn) {
  if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Click again to finalise'; setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ''; btn.innerHTML = 'Finalise &amp; export PDF'; } }, 4000); return; }
  btn.disabled = true;
  try {
    clearTimeout(_saveTimer); await _save();
    const farm = getActiveFarm();
    _data = await buildReportData(farm, getActiveSeason(), _month, _content);
    const now = new Date().toISOString();
    await dbUpdate('monthly_reports', _report.id, { status: 'final', snapshot: _data, content: _content, finalised_at: now, finalised_by: getSession()?.user?.id || null, updated_at: now });
    _lastSavedAt = now;
    _report = { ..._report, status: 'final', snapshot: _data, finalised_at: now };
    toast('Report finalised', 'success');
    _draw(); _export();
  } catch (e) { btn.disabled = false; toast('Could not finalise: ' + e.message.slice(0, 100), 'error'); }
}
async function _reopen(btn) {
  if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.textContent = 'Click again to reopen'; return; }
  const now = new Date().toISOString();
  await dbUpdate('monthly_reports', _report.id, { status: 'draft', snapshot: null, finalised_at: null, finalised_by: null, updated_at: now });
  _lastSavedAt = now;
  toast('Reopened as a draft. Figures will refresh from the system.', 'success');
  _loadMonth();
}

// ── Styles (match the agreed mockup) ─────────────────────────────────────
function _css() {
  return `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&display=swap"><style>
  .mr-wrap{display:flex;flex-direction:column;font-family:Inter,Arial,sans-serif;color:#1A2535;background:#F3F2EC;min-height:100%;margin:-16px;border-radius:0}
  .mr-loading{padding:40px;color:#5B6472}
  .mr-warn{margin:12px 20px 0;padding:10px 14px;border:1px solid #d97706;background:#fffbeb;border-radius:8px;font-size:13px;color:#92400e}
  .mr-bar{padding:18px 24px;display:flex;align-items:center;gap:14px;flex-wrap:wrap;border-bottom:1px solid #E4E2D9;background:#FBFBF8}
  .mr-crumb{font-size:12px;color:#5B6472}
  .mr-title{margin:0;font-family:'Space Grotesk',Arial,sans-serif;font-size:24px;font-weight:700}
  .mr-select{height:38px;border:1px solid #CFCCC1;border-radius:8px;padding:0 10px;font:500 14px Inter,Arial,sans-serif;background:#FFF;color:#1A2535}
  .mr-pill{font-size:12px;font-weight:600;background:#F6E9D2;color:#7A4E0E;border-radius:999px;padding:4px 12px}
  .mr-pill.final{background:#E3EFE7;color:#2F6B4F}
  .mr-saved{font-size:12px;color:#5B6472}
  .mr-actions{margin-left:auto;display:flex;gap:10px;flex-wrap:wrap}
  .mr-btn{height:40px;padding:0 16px;border:1px solid #CFCCC1;background:#FBFBF8;border-radius:8px;font:600 14px Inter,Arial,sans-serif;color:#1A2535;cursor:pointer;display:inline-flex;align-items:center}
  .mr-btn--go{border:0;background:#2F6B4F;color:#FFF}
  .mr-btn:disabled{opacity:.6;cursor:default}
  .mr-body{display:flex;flex-wrap:wrap;flex:1}
  .mr-nav{flex:1 1 260px;max-width:310px;border-right:1px solid #E4E2D9;background:#FBFBF8;padding:18px 14px;display:flex;flex-direction:column;gap:4px}
  .mr-navlabel{font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#5B6472;padding:0 10px 8px}
  .mr-navitem{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:10px;border-radius:8px;border:1px solid transparent;background:transparent;font:14px Inter,Arial,sans-serif;color:#1A2535;text-align:left;cursor:pointer}
  .mr-navitem span:last-child{font-size:12px;white-space:nowrap}
  .mr-navitem.on{background:#E8F1EC;border-color:#2F6B4F;font-weight:600}
  .mr-hint{margin:14px 10px 0;font-size:12px;line-height:1.5;color:#5B6472}
  .mr-main{flex:999 1 560px;min-width:0;padding:22px 30px 40px;display:flex;flex-direction:column;gap:18px}
  .mr-sechead{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
  .mr-sechead h2{margin:0;font-family:'Space Grotesk',Arial,sans-serif;font-size:22px}
  .mr-inc{margin-left:auto;display:flex;gap:8px;align-items:center;font-size:13px}
  .mr-card{background:#FBFBF8;border:1px solid #E4E2D9;border-radius:12px;overflow:hidden}
  .mr-cardhead{display:flex;align-items:center;gap:10px;padding:12px 16px;flex-wrap:wrap;font-size:13px}
  .mr-cardhead span{font-size:12px;color:#5B6472}
  .mr-cardbody{border-top:1px solid #E4E2D9;padding:12px 16px;overflow-x:auto}
  .mr-t{width:100%;border-collapse:collapse;font-size:13px}
  .mr-t th,.mr-t td{padding:8px 10px;border-bottom:1px solid #E4E2D9;text-align:left}
  .mr-t th{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5B6472;background:#F7F6F1;font-weight:600}
  .mr-t .r{text-align:right}
  .mr-kv{display:grid;grid-template-columns:repeat(4,auto);gap:6px 16px;font-size:13px;justify-content:start}
  .mr-kv span{color:#5B6472}
  .mr-field{display:flex;flex-direction:column;gap:6px}
  .mr-label{font-size:13px;font-weight:600}
  .mr-input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #CFCCC1;border-radius:10px;font:14px/1.55 Inter,Arial,sans-serif;color:#1A2535;background:#FFF}
  textarea.mr-input{resize:vertical;font-size:15px}
  .mr-mini{width:96px;padding:5px 8px;text-align:right;font-size:13px}
  .mr-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:14px}
  .mr-help{margin:0;font-size:13px;color:#5B6472;line-height:1.5}
  .mr-empty{margin:0;font-size:13px;color:#5B6472}
  .mr-note{display:flex;gap:14px;padding:12px 16px;border-top:1px solid #E4E2D9;align-items:flex-start}
  .mr-note input{margin-top:3px;width:16px;height:16px}
  .mr-notebody{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;font-size:14px;line-height:1.5}
  .mr-notemeta{font-size:12px;color:#5B6472}
  .mr-link{border:0;background:none;color:#2F6B4F;font:500 13px Inter,Arial,sans-serif;cursor:pointer;white-space:nowrap;padding:0}
  .mr-photoslot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:13px;color:#5B6472}
  .mr-photoslot img{width:220px;height:150px;object-fit:cover;border-radius:10px;background:#E3E8E1}
  .mr-photoslot>span{width:220px;height:150px;border-radius:10px;background:#E3E8E1;display:flex;align-items:center;justify-content:center}
  .mr-upload{height:36px;font-size:13px}
  .mr-photos{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:18px}
  .mr-photocard{display:flex;flex-direction:column;gap:8px}
  .mr-photocard .mr-photoslot img,.mr-photocard .mr-photoslot>span{width:100%}
  .mr-preview{padding:24px;overflow-x:auto}
  .mr-pages{display:flex;flex-direction:column;gap:24px;align-items:center}
  .mr-pagewrap{box-shadow:0 2px 12px rgba(26,37,53,.12);display:flex;flex-direction:column}
  .mr-overflow{background:#FDE2E1;color:#9B1C1C;font-size:13px;font-weight:600;padding:8px 12px}
  </style>`;
}
