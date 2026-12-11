// modules/monthly-report/report-data.js
// Builds the system figures for one farm-month of the Monthly Report.
// Everything is read live; nothing is cached. buildReportData(farm, season, month)
// returns a plain object that the page renderer draws and that is frozen into
// monthly_reports.snapshot when the report is finalised.
//
// month = 'YYYY-MM'. Season = 'YYYY-YY' running Jul–Jun.

import { dbSelect } from '../../js/supabase-client.js?v=1794969436166';

const num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
const norm = s => String(s || '').trim().toLowerCase();
const pad = n => String(n).padStart(2, '0');
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

export const monthLabel = m => { const [y, mm] = m.split('-').map(Number); return `${['January','February','March','April','May','June','July','August','September','October','November','December'][mm - 1]} ${y}`; };
export const monthShort = m => MONTHS[parseInt(m.slice(5, 7)) - 1];

export function monthEnd(m) {
  const [y, mm] = m.split('-').map(Number);
  return `${y}-${pad(mm)}-${pad(new Date(Date.UTC(y, mm, 0)).getUTCDate())}`;
}
export function prevMonth(m) {
  const [y, mm] = m.split('-').map(Number);
  return mm === 1 ? `${y - 1}-12` : `${y}-${pad(mm - 1)}`;
}
export function seasonStart(season) { return `${parseInt(season.slice(0, 4))}-07-01`; }
export function seasonMonths(season) {
  const y = parseInt(season.slice(0, 4));
  return [7, 8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6].map(m => `${m >= 7 ? y : y + 1}-${pad(m)}`);
}
const daysIn = m => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();

// ── Fetch everything once ──────────────────────────────────────────────────
async function fetchAll(farm, season, month) {
  const fid = farm.id;
  const sStart = seasonStart(season);
  const mEnd = monthEnd(month);
  const y0 = parseInt(season.slice(0, 4));
  const lastYearStart = `${y0 - 1}-07-01`;
  const station = farm.settings?.weather?.bomStationId || fid;
  const safe = p => p.catch(e => { console.warn('[monthly-report]', e.message); return []; });
  const [
    planEntries, plantSessions, mgmtIncome, mgmtTypes, contracts, invoices,
    obs, overrides, averages, extractionSites, meterReads, waterAccounts, waterUsage,
    stockItems, stockMoves, deliveryCosts, agroReports, commodities, mgmtComments, profiles, stands,
  ] = await Promise.all([
    safe(dbSelect('crop_plan_entries', `farm_id=eq.${fid}&select=*`)),
    safe(dbSelect('planting_sessions', `farm_id=eq.${fid}&select=id,season_label,field_name,sub_block,commodity,variety,notes,closing_notes,status,created_at,updated_at,operator_default,crop_plan_entry_id,is_replant`)),
    safe(dbSelect('mgmt_income', `farm_id=eq.${fid}&season=eq.${season}&select=*`)),
    safe(dbSelect('mgmt_crop_types', `farm_id=eq.${fid}&season=eq.${season}&select=*`)),
    safe(dbSelect('forward_contracts', `farm_id=eq.${fid}&select=*`)),
    safe(dbSelect('invoices', `farm_id=eq.${fid}&invoice_date=gte.${sStart}&invoice_date=lte.${mEnd}&select=*`)),
    safe(dbSelect('weather_observations', `farm_id=eq.${fid}&station_id=eq.${station}&obs_date=gte.${lastYearStart}&obs_date=lte.${mEnd}&order=obs_date.asc&limit=800`)),
    safe(dbSelect('weather_monthly_overrides', `farm_id=eq.${fid}&year=gte.${y0 - 1}&year=lte.${y0 + 1}`)),
    safe(dbSelect('weather_station_averages', `station_id=eq.${station}&order=month.asc`)),
    safe(dbSelect('extraction_sites', `farm_id=eq.${fid}&select=*&order=name.asc`)),
    safe(dbSelect('meter_reads', `farm_id=eq.${fid}&select=*&order=read_date.asc`)),
    safe(dbSelect('water_accounts', `farm_id=eq.${fid}&select=*`)),
    safe(dbSelect('water_usage', `farm_id=eq.${fid}&select=*`)),
    safe(dbSelect('stock_items', `farm_id=eq.${fid}&select=*`)),
    safe(dbSelect('stock_movements', `farm_id=eq.${fid}&occurred_on=lte.${mEnd}&select=id,item_id,movement_type,signed_qty,qty,unit,occurred_on,reason_code,source_ref,attributes`)),
    safe(dbSelect('delivery_costs', `farm_id=eq.${fid}&select=movement_id,unit_cost`)),
    safe(dbSelect('agronomy_reports', `farm_id=eq.${fid}&report_date=gte.${month}-01&report_date=lte.${mEnd}&order=report_date.asc`)),
    safe(dbSelect('commodities', 'select=*')),
    safe(dbSelect('management_comments', `farm_id=eq.${fid}&season=eq.${season}&row_key=like.income:*&select=*&order=created_at.desc`)),
    safe(dbSelect('user_profiles', 'select=id,full_name&limit=500')),
    safe(dbSelect('crop_stands', `farm_id=eq.${fid}&select=*`)),
  ]);
  let rows = [];
  const sesInSeason = plantSessions.filter(s => (s.season_label || '').includes(season));
  for (let i = 0; i < sesInSeason.length; i += 60) {
    const ids = sesInSeason.slice(i, i + 60).map(s => s.id).join(',');
    rows.push(...await safe(dbSelect('planting_rows', `session_id=in.(${ids})&select=session_id,row_date,hectares,operator,notes`)));
  }
  let prices = [];
  // Price series for: this season's contracts, contracts signed during the season (any crop
  // year, e.g. carry-over cotton) and the season's budgeted farming commodities
  const winStart = (() => { const [y, m] = month.split('-').map(Number); const d = new Date(Date.UTC(y, m - 6, 1)); return d.toISOString().slice(0, 10); })();
  const pStart = winStart < sStart ? winStart : sStart;
  const conDate = c => (c.contract_date || c.created_at || '').slice(0, 10);
  const seasonCons = contracts.filter(c => c.crop_year === season || (conDate(c) >= (winStart < sStart ? winStart : sStart) && conDate(c) <= mEnd));
  const contractComms = [...new Set([...seasonCons.map(c => norm(c.commodity)),
    ...mgmtIncome.filter(i => i.section === 'farming').map(i => norm(i.name))])];
  const commIds = [...new Set([
    ...commodities.filter(c => contractComms.includes(norm(c.name))).map(c => c.id),
    ...seasonCons.map(c => c.commodity_id).filter(Boolean),
  ])];
  if (commIds.length) {
    prices = (await _allPrices(commIds, pStart, mEnd, 'commodity_id,region,price_per_unit,price_date,unit,grade'))
      .sort((a, b) => a.price_date < b.price_date ? -1 : a.price_date > b.price_date ? 1 : 0);
  }
  return { planEntries, sessions: sesInSeason, rows, mgmtIncome, mgmtTypes, contracts, invoices, obs, overrides, averages,
    extractionSites, meterReads, waterAccounts, waterUsage, stockItems, stockMoves, deliveryCosts, agroReports, commodities, prices,
    mgmtComments, profiles, stands };
}

// ── Weather ────────────────────────────────────────────────────────────────
function rainForMonth(D, m) {
  const [y, mm] = m.split('-').map(Number);
  const ov = D.overrides.find(o => +o.year === y && +o.month === mm && o.rainfall_mm != null);
  if (ov) return num(ov.rainfall_mm);
  const days = D.obs.filter(o => o.obs_date?.startsWith(m));
  return days.length ? days.reduce((t, o) => t + num(o.rainfall_mm), 0) : null;
}
function weather(D, season, month) {
  const avg = mm => D.averages.find(a => +a.month === mm) || null;
  const months = seasonMonths(season);
  const upto = months.slice(0, months.indexOf(month) + 1);
  const mm = +month.slice(5, 7);
  const ly = `${+month.slice(0, 4) - 1}-${month.slice(5, 7)}`;
  const chart = upto.map(m => ({ label: monthShort(m), rain: rainForMonth(D, m), lta: avg(+m.slice(5, 7)) ? num(avg(+m.slice(5, 7)).avg_rainfall_mm) : null }));
  const sum = (arr, k) => arr.some(x => x[k] != null) ? arr.reduce((t, x) => t + (x[k] || 0), 0) : null;
  const lyUpto = upto.map(m => `${+m.slice(0, 4) - 1}-${m.slice(5, 7)}`);
  const lySeason = lyUpto.map(m => rainForMonth(D, m));
  const days = D.obs.filter(o => o.obs_date?.startsWith(month));
  const avgOf = k => { const v = days.filter(d => d[k] != null).map(d => num(d[k])); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const a = avg(mm);
  return {
    month: { rain: rainForMonth(D, month), lta: a ? num(a.avg_rainfall_mm) : null, last: rainForMonth(D, ly) },
    season: { rain: sum(chart, 'rain'), lta: sum(chart, 'lta'), last: lySeason.some(v => v != null) ? lySeason.reduce((t, v) => t + (v || 0), 0) : null },
    chart,
    rainDays: days.length ? days.filter(d => num(d.rainfall_mm) >= 1).length : null,
    tmax: avgOf('temp_max'), tmin: avgOf('temp_min'),
    tmaxLta: a?.avg_temp_max != null ? num(a.avg_temp_max) : null,
    tminLta: a?.avg_temp_min != null ? num(a.avg_temp_min) : null,
    hotDays: days.length ? days.filter(d => num(d.temp_max) > 38).length : null,
    hasObs: days.length > 0,
  };
}

// ── Water ──────────────────────────────────────────────────────────────────
function water(D, month) {
  const y = +month.slice(0, 4), mm = +month.slice(5, 7);
  const wy0 = mm >= 7 ? y : y - 1;
  const wyLabel = `${wy0}-${String(wy0 + 1).slice(2)}`;
  const wyStart = `${wy0}-07-01`, mEnd = monthEnd(month), mStart = `${month}-01`;
  const accounts = D.waterAccounts.filter(a => a.water_year === wyLabel);
  const licence = accounts.length ? accounts.reduce((t, a) => t + num(a.opening_allocation_ml), 0)
    : D.extractionSites.reduce((t, s) => t + num(s.extraction_limit_ml_year), 0);
  const inRange = (d, a, b) => d && d >= a && d <= b;
  const useReads = D.meterReads.length > 0;
  const usedTo = end => useReads
    ? D.meterReads.filter(r => inRange(r.read_date, wyStart, end)).reduce((t, r) => t + num(r.volume_since_last), 0)
    : D.waterUsage.filter(u => inRange(u.usage_date, wyStart, end)).reduce((t, u) => t + num(u.ml_used), 0);
  const used = usedTo(mEnd);
  const pmEnd = monthEnd(prevMonth(month));
  const usedPrev = pmEnd >= wyStart ? usedTo(pmEnd) : 0;
  const lastReadBy = (site, d) => D.meterReads.filter(r => r.site_id === site.id && r.read_date <= d).pop();
  const bores = D.extractionSites.map(s => ({
    name: s.name,
    start: lastReadBy(s, pmEnd)?.reading ?? null,
    end: lastReadBy(s, mEnd)?.reading ?? null,
    used: D.meterReads.filter(r => r.site_id === s.id && inRange(r.read_date, mStart, mEnd)).reduce((t, r) => t + num(r.volume_since_last), 0),
  }));
  return { waterYear: wyLabel, licence: licence || null, used, usedMonth: used - usedPrev, bores, has: !!(licence || used || bores.length) };
}

// ── Cropping ───────────────────────────────────────────────────────────────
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

function plantedBy(D, end) {
  const out = {};
  D.rows.filter(r => r.row_date && r.row_date <= end).forEach(r => {
    const s = D.sessions.find(x => x.id === r.session_id);
    if (!s || s.is_replant) return;   // replants never add planted ha
    const k = norm(s.commodity);
    out[k] = (out[k] || 0) + num(r.hectares);
  });
  return out;
}
function cropping(D, season, month, reforecasts = {}) {
  // Same basis as the Management Report forecast, as at the end of the report month:
  // a plan line planted by then counts at planted ha under the crop actually planted,
  // otherwise at plan ha; less area taken out. Active permanent stands count at their ha.
  const mEnd = monthEnd(month);
  const ents = D.planEntries.filter(e => (e.season_label || '').includes(season));
  const phase = l => /^winter/i.test(l || '') ? 'Winter' : 'Summer';
  const haBy = {};
  D.rows.filter(r => r.row_date && r.row_date <= mEnd).forEach(r => { haBy[r.session_id] = (haBy[r.session_id] || 0) + num(r.hectares); });
  const byCrop = {};
  const bucket = name => byCrop[norm(name)] ||= { crop: name, planHa: 0, plantedHa: 0, outHa: 0, fcHa: 0, yieldTarget: [] };
  ents.forEach(e => {
    const mine = D.sessions.filter(s => !s.is_replant).filter(s => s.crop_plan_entry_id ? s.crop_plan_entry_id === e.id
      : (s.field_name === e.paddock_name && (s.sub_block || '') === (e.sub_block || '') && phase(s.season_label) === phase(e.season_label)));
    const planted = mine.reduce((t, s) => t + (haBy[s.id] || 0), 0);
    const out = num(e.area_loss_ha);
    const crop = planted > 0 ? (mine.find(s => haBy[s.id])?.commodity || e.commodity) : e.commodity;
    if (!crop || norm(crop) === 'fallow') return;
    const c = bucket(crop);
    // planted ha plus any of the plan not yet planted; plan ha where nothing is planted yet
    if (planted > 0) { c.plantedHa += planted; c.fcHa += Math.max(0, Math.max(planted, num(e.planned_ha)) - out); }
    else c.fcHa += Math.max(0, num(e.planned_ha) - out);
    c.outHa += out;
    if (e.commodity && norm(e.commodity) === norm(crop)) c.planHa += num(e.planned_ha);
    if (e.yield_target_t_ha) c.yieldTarget.push(num(e.yield_target_t_ha));
  });
  const y = parseInt(season.slice(0, 4));
  (D.stands || []).filter(st => st.established_on <= mEnd && (!st.ended_on || st.ended_on >= `${y}-07-01`)).forEach(st => {
    if (!st.commodity) return;
    const c = bucket(st.commodity); c.fcHa += num(st.ha); c.plantedHa += num(st.ha); c.permanent = true;
  });
  return Object.values(byCrop).sort((a, b) => b.fcHa - a.fcHa).map(c => {
    const priceOf = t => num(D.mgmtIncome.find(i => i.id === t.income_id)?.budget_price);
    const mt = D.mgmtTypes.filter(t => norm(t.crop_type) === norm(c.crop) && !t.expected_month)
      .sort((a, b) => num(b.budget_yield) * priceOf(b) - num(a.budget_yield) * priceOf(a))[0];
    const parent = mt && D.mgmtIncome.find(i => i.id === mt.income_id);
    const unit = parent?.unit === 'bales' ? 'b' : (parent?.unit || 't');
    // Budget comes only from the Management Report crop types — never from the crop plan,
    // so changing the plan can't move the budget. No match = no budget (flagged in the builder).
    const budgetHa = mt?.area_ha != null ? num(mt.area_ha) : null;
    const budgetYield = mt?.budget_yield != null ? num(mt.budget_yield) : null;
    const planYield = c.yieldTarget.length ? c.yieldTarget.reduce((a, b) => a + b, 0) / c.yieldTarget.length : null;
    const refc = reforecasts[norm(c.crop)];
    const reYield = refc != null && refc !== '' ? num(refc) : (budgetYield ?? planYield);
    return {
      crop: c.crop, commodity: parent?.name || c.crop, unit, budgetHa, planHa: c.planHa, plantedHa: c.plantedHa, outHa: c.outHa,
      forecastHa: c.fcHa, permanent: !!c.permanent, noBudget: !mt, mainTypeId: mt?.id || null,
      budgetYield, reYield, reforecastChanged: refc != null && refc !== '' && budgetYield != null && num(refc) !== budgetYield,
      budgetProd: budgetYield != null && budgetHa != null ? budgetHa * budgetYield : null,
      estProd: reYield != null ? c.fcHa * reYield : null,
    };
  });
}

// ── Notes from the field and agronomist ────────────────────────────────────
function fieldNotes(D, month) {
  const mStart = `${month}-01`, mEnd = monthEnd(month);
  const inM = d => d && d >= mStart && d <= mEnd;
  const out = [];
  D.sessions.forEach(s => {
    const sRows = D.rows.filter(r => r.session_id === s.id).sort((a, b) => (a.row_date || '').localeCompare(b.row_date || ''));
    const first = sRows[0]?.row_date || (s.created_at || '').slice(0, 10);
    const last = sRows[sRows.length - 1]?.row_date || (s.updated_at || '').slice(0, 10);
    const where = `${s.field_name}${s.sub_block ? ' · ' + s.sub_block : ''}`;
    const who = s.operator_default || 'Planting operator';
    if (s.notes && inM(first)) out.push({ id: `s-${s.id}`, date: first, where, crop: s.commodity, who, kind: s.is_replant ? 'Replant opened' : 'Session opened', text: s.notes });
    sRows.filter(r => r.notes && inM(r.row_date)).forEach((r, i) => out.push({ id: `r-${s.id}-${r.row_date}-${i}`, date: r.row_date, where, crop: s.commodity, who: r.operator || who, kind: `${s.is_replant ? 'Replant' : 'Daily entry'} · ${Math.round(num(r.hectares))} ha`, text: r.notes }));
    if (s.closing_notes && s.status === 'closed' && inM(last)) {
      const ha = sRows.reduce((t, r) => t + num(r.hectares), 0);
      out.push({ id: `c-${s.id}`, date: last, where, crop: s.commodity, who, kind: `${s.is_replant ? 'Replant closed' : 'Session closed'} · ${Math.round(ha)} ha`, text: s.closing_notes });
    }
  });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
function agronomist(D) {
  return D.agroReports.map(r => ({
    id: r.id, date: r.report_date, who: [r.agronomist_name, r.agronomist_company].filter(Boolean).join(', '),
    text: r.notes || '',
  }));
}

// ── Inputs (stock ledger) ──────────────────────────────────────────────────
const INPUT_CATS = [['seed', 'Seed'], ['fertiliser', 'Fertiliser'], ['chemical', 'Chemical'], ['fuel', 'Fuel']];
function inputs(D, season, month) {
  const sStart = seasonStart(season), mEnd = monthEnd(month), pmEnd = monthEnd(prevMonth(month));
  const costByMove = Object.fromEntries(D.deliveryCosts.map(c => [c.movement_id, num(c.unit_cost)]));
  return INPUT_CATS.map(([cat, label]) => {
    const items = D.stockItems.filter(i => i.category === cat);
    if (!items.length) return null;
    let used = 0, usedV = 0, onHand = 0, onHandV = 0, onHandPrev = 0, onHandPrevV = 0;
    const units = new Set();
    items.forEach(it => {
      const mv = D.stockMoves.filter(m => m.item_id === it.id);
      if (!mv.length) return;
      const attrs = typeof it.attributes === 'string' ? JSON.parse(it.attributes || '{}') : (it.attributes || {});
      // Average cost: opening cost and delivered costs, weighted by quantity
      let q = 0, v = 0;
      mv.forEach(m => {
        const inQty = num(m.signed_qty);
        if (m.reason_code === 'opening_balance' && inQty > 0 && attrs.opening_unit_cost) { q += inQty; v += inQty * num(attrs.opening_unit_cost); }
        if (m.movement_type === 'delivery' && costByMove[m.id] != null) { q += inQty; v += inQty * costByMove[m.id]; }
      });
      const avgCost = q ? v / q : null;
      const bal = end => mv.filter(m => m.occurred_on <= end).reduce((t, m) => t + num(m.signed_qty), 0);
      const u = -mv.filter(m => m.movement_type === 'usage' && m.occurred_on >= sStart && m.occurred_on <= mEnd).reduce((t, m) => t + num(m.signed_qty), 0);
      const oh = Math.max(0, bal(mEnd)), ohp = Math.max(0, bal(pmEnd));
      used += u; onHand += oh; onHandPrev += ohp;
      if (avgCost != null) { usedV += u * avgCost; onHandV += oh * avgCost; onHandPrevV += ohp * avgCost; }
      units.add(it.unit || mv[0]?.unit || '');
    });
    const unit = units.size === 1 ? [...units][0] : null;
    return { cat, label, used: unit ? used : null, onHand: unit ? onHand : null, unit, usedV, onHandV, onHandPrevV };
  }).filter(Boolean);
}

// ── Livestock ──────────────────────────────────────────────────────────────
function livestock(D, month) {
  const items = D.stockItems.filter(i => i.category === 'livestock');
  if (!items.length) return null;
  const mStart = `${month}-01`, mEnd = monthEnd(month);
  const cls = it => {
    const a = typeof it.attributes === 'string' ? JSON.parse(it.attributes || '{}') : (it.attributes || {});
    const c = a.class || it.name || 'Other';
    return c.charAt(0).toUpperCase() + c.slice(1);
  };
  const rows = {};
  items.forEach(it => {
    const k = cls(it);
    const r = rows[k] ||= { cls: k, opening: 0, births: 0, purchases: 0, sales: 0, deaths: 0, transfers: 0, closing: 0 };
    D.stockMoves.filter(m => m.item_id === it.id).forEach(m => {
      const q = num(m.signed_qty);
      if (m.occurred_on < mStart) { r.opening += q; return; }
      if (m.occurred_on > mEnd) return;
      const t = m.movement_type;
      if (t === 'natural_increase') r.births += q;
      else if (t === 'purchase') r.purchases += q;
      else if (t === 'sale') r.sales -= q;
      else if (t === 'death') r.deaths -= q;
      else r.transfers += q;   // transfers, reclass, adjustments
    });
    r.closing = r.opening + r.births + r.purchases - r.sales - r.deaths + r.transfers;
  });
  const list = Object.values(rows).filter(r => r.opening || r.closing || r.sales || r.births);
  const total = list.reduce((t, r) => { Object.keys(t).forEach(k => k !== 'cls' && (t[k] += r[k])); return t; }, { cls: 'Total', opening: 0, births: 0, purchases: 0, sales: 0, deaths: 0, transfers: 0, closing: 0 });
  return { rows: list, total, hasTransfers: list.some(r => r.transfers) };
}


// ── Livestock sales vs budget (same basis as the management report cattle card) ──
// Budget lines: mgmt_crop_types under a livestock farming line — budget_units = head,
// budget_yield = kg/hd, price_override = $/kg, expected_month = sale month (blank = spread).
const SEASON_M = [7, 8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6];
function liveRows(D) {
  return D.mgmtIncome.filter(i => i.section === 'farming' &&
    (D.commodities.find(c => norm(c.name) === norm(i.name))?.is_livestock || ['hd', 'head'].includes(norm(i.unit))));
}
function liveSales(D, season, month) {
  const rows = liveRows(D);
  if (!rows.length) return null;
  const sStart = seasonStart(season), mStart = `${month}-01`, mEnd = monthEnd(month);
  const toIdx = SEASON_M.indexOf(+month.slice(5, 7));
  const names = rows.map(r => norm(r.name));
  const sale = inv => {
    let b = inv.batches; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
    const d = (Array.isArray(b) ? b : []).flatMap(x => x.lines || []).find(l => l.type === 'income' && l.description)?.description
      || (inv.line_items || [])[0]?.commodity || '';
    return names.includes(norm(d)) && inv.season === season;
  };
  const agg = (from, to) => D.invoices.filter(sale).filter(inv => {
    const d = (inv.left_farm_date || inv.invoice_date || '').slice(0, 10);
    return d >= from && d <= to;
  }).reduce((t, inv) => {
    const lines = Array.isArray(inv.livestock_lines) ? inv.livestock_lines : [];
    const head = lines.length ? lines.reduce((a, l) => a + num(l.head), 0) : num(inv.total_qty);
    lines.forEach(l => { if (num(l.avg_weight_kg) && num(l.head)) { t.kg += num(l.head) * num(l.avg_weight_kg); t.kgHead += num(l.head); } });
    t.head += head; t.dollars += num(inv.gross_amount) + num(inv.total_quality_adj);
    return t;
  }, { head: 0, kg: 0, kgHead: 0, dollars: 0 });
  const bud = { head: 0, kg: 0, dollars: 0 };
  D.mgmtTypes.filter(t => rows.some(r => r.id === t.income_id)).forEach(t => {
    const share = t.expected_month ? (SEASON_M.indexOf(t.expected_month) <= toIdx ? 1 : 0) : (toIdx + 1) / 12;
    const h = num(t.budget_units), w = num(t.budget_yield), pr = num(t.price_override);
    bud.head += h * share; bud.kg += h * w * share; bud.dollars += h * w * pr * share;
  });
  return { name: rows[0].name, month: agg(mStart, mEnd), ytd: agg(sStart, mEnd), bud, rowIds: rows.map(r => r.id) };
}
// Management report comments on the livestock card, for the manager to pick from
function liveComments(D) {
  const ids = liveRows(D).map(r => `income:${r.id}`);
  const who = Object.fromEntries((D.profiles || []).map(p => [p.id, p.full_name]));
  return (D.mgmtComments || []).filter(c => ids.includes(c.row_key)).map(c => ({
    id: c.id, text: c.comment, who: who[c.created_by] || 'Unknown user',
    date: (c.created_at || '').slice(0, 10), month: c.month || null,
  }));
}


// ── Management report snapshot: farming income by commodity ───────────────
// Budget  = Management Report crop types (area × yield, or production override) × budget price;
//           livestock lines: head × kg × $/kg.
// Forecast = crop plan forecast production (same basis as the cropping table) × budget price;
//           livestock has no forecast, so its budget is carried.
// Invoiced = sales invoices for the commodity and season, dated up to the end of the month.

// Forecast price for a commodity as at the report month end: this season's contracted volume at
// its average contract price, the rest at the 30-day average daily market price (budget price
// where there's no market price)
function fcPriceFor(D, farm, season, month, name, prod, budget) {
  const end = monthEnd(month);
  const from = new Date(new Date(end + 'T00:00:00Z').getTime() - 30 * 864e5).toISOString().slice(0, 10);
  const k = norm(name);
  const comm = D.commodities.find(c => norm(c.name) === k);
  const cs = D.contracts.filter(c => c.crop_year === season && norm(c.commodity) === k && (c.contract_date || c.created_at || '').slice(0, 10) <= end);
  const cqAll = cs.reduce((t, c) => t + num(c.quantity), 0);
  const cAvg = cqAll ? cs.reduce((t, c) => t + num(c.quantity) * num(c.price_per_unit), 0) / cqAll : null;
  let ps = comm ? D.prices.filter(p => p.commodity_id === comm.id && p.price_date >= from && p.price_date <= end) : [];
  const regions = {}; ps.forEach(p => { if (p.region) regions[p.region] = (regions[p.region] || 0) + 1; });
  const pref = farm.settings?.cottonRegion;
  const region = (pref && regions[pref]) ? pref : Object.entries(regions).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  if (region) ps = ps.filter(p => p.region === region);
  const hy = String(parseInt(season.slice(0, 4)) + 1);
  if (ps.some(p => String(p.grade || '') === hy)) ps = ps.filter(p => String(p.grade || '') === hy);
  const byDay = {}; ps.forEach(p => { byDay[p.price_date] = num(p.price_per_unit); });
  const vals = Object.values(byDay);
  const avg30 = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  const cq = Math.min(cqAll, prod || cqAll), open = Math.max(0, (prod || 0) - cq);
  const openP = avg30 ?? budget;
  const price = prod ? (cq * (cAvg || 0) + open * (openP || 0)) / prod : (cAvg ?? openP ?? budget);
  return { price, contracted: cq, contractAvg: cAvg, open, avg30, region };
}

function snapshot(D, season, month, crops, liveS, farm) {
  const mEnd = monthEnd(month);
  const liveIds = new Set(liveRows(D).map(r => r.id));
  const batchesOf = inv => { let b = inv.batches; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } } return Array.isArray(b) ? b : []; };
  const firstDesc = inv => batchesOf(inv).flatMap(x => x.lines || []).find(l => l.type === 'income' && l.description)?.description
      || (inv.line_items || [])[0]?.commodity || '';
  // Sold quantity on an invoice: sale batches only (expense-only batches and seed transfers are never sales)
  const soldQty = inv => {
    if (inv.sale_type === 'seed_transfer') return 0;
    const bs = batchesOf(inv);
    if (bs.length) return bs.filter(x => (x.lines || []).some(l => l.type === 'income' && l.line_type !== 'qa' && l.description && l.description !== 'Quality adjustment'))
      .reduce((t, x) => t + num(x.qty), 0);
    return num(inv.total_qty);
  };
  const rows = D.mgmtIncome.filter(i => i.section === 'farming').map(inc => {
    const types = D.mgmtTypes.filter(t => t.income_id === inc.id);
    const price = num(inc.budget_price);
    const live = liveIds.has(inc.id);
    const invs = D.invoices.filter(inv => inv.season === season && norm(firstDesc(inv)) === norm(inc.name)
      && ((inv.left_farm_date || inv.invoice_date || '').slice(0, 10) <= mEnd));
    const invoiced = invs.reduce((t, inv) => t + num(inv.gross_amount) + num(inv.total_quality_adj), 0);
    const unit = inc.unit === 'bales' ? 'b' : (inc.unit || 't');
    if (live) {
      const bY = types.reduce((t, x) => ({ head: t.head + num(x.budget_units), dollars: t.dollars + num(x.budget_units) * num(x.budget_yield) * num(x.price_override) }), { head: 0, dollars: 0 });
      const L = liveS && liveS.rowIds?.includes(inc.id) ? liveS : null;
      return { name: inc.name, live: true, budget: bY.dollars, forecast: null, invoiced,
        detail: { budgetYear: bY, budgetTo: L ? { head: L.bud.head, dollars: L.bud.dollars } : null,
                  actual: L ? { head: L.ytd.head, dollars: L.ytd.dollars } : { head: invs.reduce((t, i) => t + soldQty(i), 0), dollars: invoiced } } };
    }
    const bArea = types.reduce((t, x) => t + num(x.area_ha), 0);
    const bProd = types.reduce((t, x) => t + (num(x.budget_production) || num(x.area_ha) * num(x.budget_yield)), 0);
    let fArea = 0, fProd = 0, aArea = 0, hasPlan = false;
    types.filter(x => !x.expected_month).forEach(x => {
      const c = crops.find(cr => norm(cr.crop) === norm(x.crop_type));
      if (!c) return;
      hasPlan = true; fArea += c.forecastHa || 0; aArea += Math.max(0, (c.plantedHa || 0) - (c.outHa || 0));
      if (!c.mainTypeId || c.mainTypeId === x.id) fProd += c.estProd || 0;
      else {
        const main = D.mgmtTypes.find(t => t.id === c.mainTypeId);
        // e.g. cotton seed: forecast lint × (seed yield ÷ lint yield)
        fProd += num(main?.budget_yield) ? (c.estProd || 0) * num(x.budget_yield) / num(main.budget_yield) : (c.forecastHa || 0) * num(x.budget_yield);
      }
    });
    const sold = invs.reduce((t, i) => t + soldQty(i), 0);
    const fp = hasPlan ? fcPriceFor(D, farm || {}, season, month, inc.name, fProd, price || null) : null;
    return { name: inc.name, live: false, unit, budget: bProd * price, forecast: hasPlan ? fProd * (fp.price || 0) : null, invoiced,
      detail: { price, fcPrice: fp, budget: { area: bArea, prod: bProd, yld: bArea ? bProd / bArea : null },
                forecast: hasPlan ? { area: fArea, prod: fProd, yld: fArea ? fProd / fArea : null } : null,
                actual: { area: aArea || null, sold: sold || null, price: sold ? invoiced / sold : null } } };
  }).filter(r => r.budget || r.forecast || r.invoiced)
    .sort((a, b) => (b.forecast ?? b.budget) - (a.forecast ?? a.budget));
  const tot = rows.reduce((t, r) => ({ budget: t.budget + r.budget, forecast: t.forecast + (r.forecast ?? r.budget), invoiced: t.invoiced + r.invoiced }), { budget: 0, forecast: 0, invoiced: 0 });
  return { rows, total: tot };
}

// ── Marketing ──────────────────────────────────────────────────────────────
function marketing(D, farm, season, month, crops) {
  const mEnd = monthEnd(month);
  // Chart window: the six months up to the end of the report month
  const [wy, wm] = month.split('-').map(Number);
  const winStart = new Date(Date.UTC(wy, wm - 6, 1)).toISOString().slice(0, 10);
  const conDate = c => (c.contract_date || c.created_at || '').slice(0, 10);
  const cons = D.contracts.filter(c => c.crop_year === season && conDate(c) <= mEnd);
  const harvestYr = String(parseInt(season.slice(0, 4)) + 1);

  // Daily price series for a commodity (this season's crop year where the feed has one;
  // the farm's cotton region where set, else the region with most prices)
  const seriesFor = (name, extraIds = []) => {
    const comm = D.commodities.find(c => norm(c.name) === norm(name));
    const ids = new Set([comm?.id, ...extraIds].filter(Boolean));
    let ps = D.prices.filter(p => ids.has(p.commodity_id));
    const pref = farm.settings?.cottonRegion;
    const regions = {};
    ps.forEach(p => { if (p.region) regions[p.region] = (regions[p.region] || 0) + 1; });
    const region = (pref && regions[pref]) ? pref : Object.entries(regions).sort((a, b) => b[1] - a[1])[0]?.[0];
    // The chosen region's prices, plus prices with no region recorded on days the region has none
    const regionDays = new Set(ps.filter(p => p.region === region).map(p => p.price_date));
    ps = ps.filter(p => p.region === region || (!p.region && !regionDays.has(p.price_date)));
    // Feeds that quote several crop years a day (cotton): use this season's crop year; on days
    // before it was quoted, use the nearest crop year quoted that day (noted on the page)
    const graded = ps.some(p => /^\d{4}$/.test(String(p.grade || '')));
    const byDay = {}, used = new Set();
    let seasonFrom = null;
    if (graded) {
      const days = {};
      ps.forEach(p => { (days[p.price_date] ||= []).push(p); });
      Object.entries(days).forEach(([d, list]) => {
        const exact = list.find(p => String(p.grade) === harvestYr);
        const pick = exact || list.filter(p => /^\d{4}$/.test(String(p.grade || ''))).sort((a, b) => Math.abs(+a.grade - +harvestYr) - Math.abs(+b.grade - +harvestYr) || +b.grade - +a.grade)[0] || list[0];
        byDay[d] = { v: num(pick.price_per_unit), fb: !exact };
        if (exact) { if (!seasonFrom || d < seasonFrom) seasonFrom = d; } else if (pick.grade) used.add(String(pick.grade));
      });
    } else ps.forEach(p => { byDay[p.price_date] = { v: num(p.price_per_unit), fb: false }; });
    const yr = g => `${+g - 1}-${String(g).slice(2)}`;
    return { comm, region: region || null, series: Object.entries(byDay).sort().map(([d, o]) => ({ d, v: o.v, fb: o.fb })),
      fallbackYears: [...used].sort().map(yr), seasonFrom, cropYear: yr(harvestYr) };
  };

  const comms = [...new Set([...cons.map(c => c.commodity), ...D.mgmtIncome.filter(i => i.section === 'farming').map(i => i.name)])].filter(Boolean);
  const rows = comms.map(name => {
    const k = norm(name);
    const cs = cons.filter(c => norm(c.commodity) === k);
    const qty = cs.reduce((t, c) => t + num(c.quantity), 0);
    const val = cs.reduce((t, c) => t + num(c.quantity) * num(c.price_per_unit), 0);
    const est = crops.filter(c => norm(c.commodity) === k || norm(c.crop) === k).reduce((t, c) => t + (c.estProd || 0), 0);
    const inc = D.mgmtIncome.find(i => i.section === 'farming' && norm(i.name) === k);
    const unit = cs[0]?.unit || (inc?.unit === 'bales' ? 'b' : inc?.unit) || '';
    const S = seriesFor(name, cs.map(c => c.commodity_id));
    const last = S.series.filter(p => p.d <= mEnd).pop() || null;
    return { commodity: name, unit, est: est || null, contracted: qty, pct: est ? qty / est : null, avg: qty ? val / qty : null,
      uncontracted: est ? Math.max(0, est - qty) : null, budget: inc?.budget_price != null ? num(inc.budget_price) : null,
      market: last ? last.v : null, marketDate: last ? last.d : null, marketRegion: S.region, contracts: cs };
  }).filter(r => r.contracted || r.est || r.market != null);
  const contractedPrev = cons.filter(c => conDate(c) <= monthEnd(prevMonth(month)));

  // Charts: any budgeted or contracted commodity with a price feed. Window = last 6 months.
  // Dots = every contract signed in the window, whatever its crop year (coloured by crop year).
  const signed = D.contracts.filter(c => { const d = conDate(c); return d >= winStart && d <= mEnd; });
  const chartNames = [...new Set([...rows.map(r => r.commodity), ...signed.map(c => c.commodity)].filter(Boolean))];
  const charts = chartNames.map(name => {
    const k = norm(name);
    const r = rows.find(x => norm(x.commodity) === k);
    const inc = D.mgmtIncome.find(i => i.section === 'farming' && norm(i.name) === k);
    const dots = signed.filter(c => norm(c.commodity) === k);
    const S = seriesFor(name, dots.map(c => c.commodity_id));
    const unit = r?.unit || dots[0]?.unit || (S.comm && /cotton/i.test(S.comm.name) ? 'b' : 't');
    const cur = dots.filter(c => c.crop_year === season);
    const avgCur = cur.length ? cur.reduce((t, c) => t + num(c.quantity) * num(c.price_per_unit), 0) / Math.max(1, cur.reduce((t, c) => t + num(c.quantity), 0)) : null;
    return {
      commodity: name, unit: unit === 'bales' ? 'b' : unit, region: S.region, from: winStart, to: mEnd,
      fallbackYears: S.fallbackYears.length && S.series.some(p => p.d >= winStart && p.d < (S.seasonFrom || '9999')) ? S.fallbackYears : [],
      seasonFrom: S.seasonFrom, cropYear: S.cropYear,
      series: S.series.filter(p => p.d >= winStart && p.d <= mEnd),
      contracts: dots.map(c => ({ d: conDate(c), q: num(c.quantity), p: num(c.price_per_unit), cy: c.crop_year || null })),
      season, avg: r?.avg ?? avgCur, budget: r?.budget ?? (inc?.budget_price != null ? num(inc.budget_price) : null),
    };
  }).filter(ch => ch.series.length > 1)
    .sort((a, b) => (b.contracts.length > 0) - (a.contracts.length > 0) || b.series.length - a.series.length)
    .slice(0, 2);
  return { rows: rows.map(({ contracts, ...x }) => x), charts, winStart,
    contractedQtyPrev: Object.fromEntries(rows.map(r => [r.commodity, contractedPrev.filter(c => norm(c.commodity) === norm(r.commodity)).reduce((t, c) => t + num(c.quantity), 0)])) };
}

// ── What changed this month ────────────────────────────────────────────────
function changes(D, season, month, cur, prevCrops, prevInputsV, prevWater, prevLive) {
  const rows = [];
  const pm = prevMonth(month);
  rows.push({ k: 'Rainfall in month', a: rainForMonth(D, pm), b: cur.weather.month.rain, u: 'mm' });
  const pPlant = Object.values(plantedBy(D, monthEnd(pm))).reduce((a, b) => a + b, 0);
  const cPlant = Object.values(plantedBy(D, monthEnd(month))).reduce((a, b) => a + b, 0);
  if (pPlant || cPlant) rows.push({ k: 'Crop planted this season', a: pPlant, b: cPlant, u: 'ha' });
  cur.crops.filter(c => c.reforecastChanged).forEach(c => {
    const p = prevCrops.find(x => x.crop === c.crop);
    rows.push({ k: `${c.crop} yield reforecast`, a: p?.reYield ?? c.budgetYield, b: c.reYield, u: `${c.unit}/ha`, dp: 1, flag: true });
  });
  if (cur.livestock) rows.push({ k: 'Cattle on hand', a: prevLive, b: cur.livestock.total.closing, u: 'hd' });
  if (cur.liveSales && (cur.liveSales.ytd.head || cur.liveSales.bud.head)) {
    const p = liveSales(D, season, pm);
    rows.push({ k: 'Cattle sales this season', a: p?.ytd.dollars || 0, b: cur.liveSales.ytd.dollars, u: '$' });
  }
  cur.marketing.rows.filter(r => r.contracted).slice(0, 2).forEach(r => rows.push({ k: `${r.commodity} contracted`, a: cur.marketing.contractedQtyPrev[r.commodity] || 0, b: r.contracted, u: r.unit }));
  const ohV = cur.inputs.reduce((t, i) => t + i.onHandV, 0);
  if (ohV || prevInputsV) rows.push({ k: 'Inputs on hand', a: prevInputsV, b: ohV, u: '$' });
  if (cur.water.has) rows.push({ k: 'Water used to date', a: prevWater, b: cur.water.used, u: 'ML' });
  return rows;
}

// ── Entry point ────────────────────────────────────────────────────────────
export async function buildReportData(farm, season, month, content = {}) {
  const D = await fetchAll(farm, season, month);
  const refc = content.cropping?.reforecasts || {};
  const crops = cropping(D, season, month, refc);
  const pm = prevMonth(month);
  const prevCrops = cropping(D, season, pm, content.cropping?.reforecastsPrev || {});
  const cur = {
    weather: weather(D, season, month),
    water: water(D, month),
    crops,
    fieldNotes: fieldNotes(D, month),
    agronomist: agronomist(D),
    inputs: inputs(D, season, month),
    livestock: livestock(D, month),
    liveSales: liveSales(D, season, month),
    liveComments: liveComments(D),
  };
  cur.marketing = marketing(D, farm, season, month, crops);
  cur.snapshot = snapshot(D, season, month, crops, cur.liveSales, farm);
  const prevInputsV = cur.inputs.reduce((t, i) => t + i.onHandPrevV, 0);
  const prevWater = water(D, pm).used;
  const prevLive = cur.livestock ? cur.livestock.total.opening : null;
  cur.changes = changes(D, season, month, cur, prevCrops, prevInputsV, prevWater, prevLive);
  cur.builtAt = new Date().toISOString();
  cur.month = month; cur.season = season;
  return cur;
}
