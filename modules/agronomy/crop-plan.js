// modules/agronomy/crop-plan.js
// Crop Plan — dense grid built for 100+ paddocks (design "A2").
//
//   Season       the app's season picker; Summer / Winter within it
//   Tabs         All · Annual · Permanent
//   Annual       one row per paddock/block: plan crop + ha vs actual crop + planted ha,
//                area taken out (comment behind ▸), effective ha, variance, status.
//                Paddocks with nothing planned show as "No plan".
//   Permanent    stands (tree crops, perennial pasture, perennial hay) that carry over
//                every season: established, age, renewal, Renew / Take out.
//
// Actual comes from closed planting sessions in Operations; when a paddock has no
// session, planted ha / crop / date can be entered by hand.
// Effective ha = planted ha − area taken out. Reporting uses effective ha.
//
// Tables: crop_plan_entries (annual), crop_stands (permanent, migration 038),
// planting_sessions / planting_rows (actuals). Paddocks are referenced by name.

import { dbSelect, dbInsert, dbUpdate, dbDelete } from '../../js/supabase-client.js?v=1794969436166';
import { getActiveFarm, getActiveSeason, canWrite } from '../../js/app-state.js?v=1794969436166';
import { toast, openModal } from '../../js/ui.js?v=1794969436166';

// ── Module state ──────────────────────────────────────────────────────────
let _ctx = null;
let _phase = 'Summer';
let _tab = 'all';
let _chip = 'all';
let _search = '';
let _selected = new Set();   // 'e:<entryId>' | 'p:<paddockName>' | 's:<standId>'
let _open = new Set();       // entry ids with the taken-out comment expanded
let _extra = { key: null, stands: [], sessions: [], rows: [], standsMissing: false };

const KINDS = ['Perennial pasture', 'Perennial hay', 'Tree crop'];

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = v => { const n = parseFloat(v); return isNaN(n) ? null : n; };
const fHa = v => v == null ? '—' : Math.round(v).toLocaleString('en-AU');
const fDay = d => d ? new Date(d + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : '';
const fDayY = d => d ? new Date(d + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };   // local date, not UTC

export const seasonOf = l => (l || '').match(/\d{4}-\d{2,4}/)?.[0] || '';
export const phaseOf  = e => (e.season_type === 'Winter' || /^winter/i.test(e.season_label || '')) ? 'Winter' : 'Summer';

// One distinct colour per crop on this farm: every crop name in the plan (all seasons) and the
// stands is sorted and given the next colour, so no two crops share or nearly share a colour and
// a crop keeps its colour when switching Summer/Winter. Fallow is always grey; no reds (red = a problem).
const DISTINCT = ['#2563eb', '#ea7a1a', '#16a34a', '#9333ea', '#0d9488', '#db2777', '#a16207', '#0891b2', '#65a30d', '#7c4a2d', '#4f46e5', '#64748b'];
let _colorMap = new Map();
function buildColorMap() {
  const names = new Set();
  (_ctx?.entries || []).forEach(e => { if (e.commodity) names.add(e.commodity); if (e.actual_commodity) names.add(e.actual_commodity); });
  (_extra?.stands || []).forEach(st => { if (st.commodity) names.add(st.commodity); });
  (_extra?.sessions || []).forEach(se => { if (se.commodity) names.add(se.commodity); });
  const list = [...names].filter(n => !/^fallow/i.test(n)).sort((a, b) => a.localeCompare(b));
  _colorMap = new Map(list.map((n, i) => [n.toLowerCase(), DISTINCT[i % DISTINCT.length]]));
}
function cropColor(c) {
  if (!c) return 'transparent';
  const lc = c.toLowerCase();
  if (lc.startsWith('fallow')) return '#9aa3b2';
  if (_colorMap.has(lc)) return _colorMap.get(lc);
  let h = 0; for (const ch of c) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return DISTINCT[h % DISTINCT.length];
}

function seasonRange(season) {
  const ym = parseInt(getActiveFarm()?.settings?.yearStartMonth || 7);
  const y = parseInt(season.slice(0, 4));
  const start = `${y}-${String(ym).padStart(2, '0')}-01`;
  const endD = new Date(Date.UTC(y + 1, ym - 1, 1)); endD.setUTCDate(endD.getUTCDate() - 1);
  return { start, end: endD.toISOString().slice(0, 10) };
}

const padHa = p => p ? num(p.map_area ?? p.area_ha) : null;
const cropTypeRow = name => (_ctx?.cropTypeRows || []).find(c => c.name === name) || null;

// ── Load stands + Operations actuals (cached per farm/season) ─────────────
async function loadExtra(force) {
  const farm = getActiveFarm(); const farmId = farm?.id || farm;
  const season = getActiveSeason();
  const key = `${farmId}|${season}`;
  if (!force && _extra.key === key) return;
  let stands = [], standsMissing = false;
  try { stands = await dbSelect('crop_stands', `farm_id=eq.${farmId}&order=paddock_name.asc,established_on.asc`); }
  catch { standsMissing = true; }
  let sessions = [], rows = [];
  try {
    const all = await dbSelect('planting_sessions', `farm_id=eq.${farmId}&status=eq.closed&select=id,season_label,field_name,sub_block,commodity,variety,crop_plan_entry_id,is_replant`);
    sessions = all.filter(s => seasonOf(s.season_label) === season && !s.is_replant);   // replants never add planted ha
    for (let i = 0; i < sessions.length; i += 60) {
      const ids = sessions.slice(i, i + 60).map(s => s.id).join(',');
      rows.push(...await dbSelect('planting_rows', `session_id=in.(${ids})&select=session_id,row_date,hectares`));
    }
  } catch (e) { console.warn('[CFM] crop plan actuals load failed:', e.message); }
  _extra = { key, stands, sessions, rows, standsMissing };
}

// ── Derive the season's rows ──────────────────────────────────────────────
function derive() {
  const season = getActiveSeason();
  const { start, end } = seasonRange(season);
  const entries = _ctx.entries.filter(e => seasonOf(e.season_label) === season || e.season_label === season);
  const phaseEntries = entries.filter(e => phaseOf(e) === _phase);

  // Actuals from closed Operations sessions
  const haBySession = {}, dateBySession = {};
  _extra.rows.forEach(r => {
    haBySession[r.session_id] = (haBySession[r.session_id] || 0) + (num(r.hectares) || 0);
    if (r.row_date && (!dateBySession[r.session_id] || r.row_date > dateBySession[r.session_id])) dateBySession[r.session_id] = r.row_date;
  });
  const sessionsFor = e => _extra.sessions.filter(s => s.crop_plan_entry_id
    ? s.crop_plan_entry_id === e.id
    : (s.field_name === e.paddock_name && (s.sub_block || '') === (e.sub_block || '') && phaseOf({ season_label: s.season_label }) === phaseOf(e)));

  const annual = phaseEntries.map(e => {
    const ses = sessionsFor(e);
    const fromOps = ses.length > 0;
    const aHa = fromOps ? ses.reduce((t, s) => t + (haBySession[s.id] || 0), 0) : num(e.planted_ha);
    const aCrop = aHa ? (fromOps ? (ses[0].commodity || e.commodity) : (e.actual_commodity || e.commodity)) : null;
    const aDate = !aHa ? null : fromOps ? ses.map(s => dateBySession[s.id]).filter(Boolean).sort().pop() : e.planted_date;
    const out = num(e.area_loss_ha) || 0;
    const eff = aHa ? Math.max(0, aHa - out) : null;
    const status = !e.commodity ? 'No plan'
      : aHa ? (out && out >= aHa ? 'Abandoned' : 'Planted')
      : e.commodity === 'Fallow' ? 'Fallow' : 'To plant';
    return { e, id: e.id, name: e.paddock_name, block: e.sub_block, pCrop: e.commodity, pVar: e.variety, pHa: num(e.planned_ha),
             aCrop, aHa: aHa || null, aDate, out, eff, fromOps, sessionCount: ses.length, status,
             differs: !!(aCrop && e.commodity && aCrop !== e.commodity) };
  });

  // Permanent stands active in this season
  const stands = _extra.stands.filter(s => s.established_on <= end && (!s.ended_on || s.ended_on >= start)).map(s => {
    const est = s.established_on;
    const ageYrs = Math.max(0, (Date.now() - new Date(est + 'T00:00:00')) / (365.25 * 864e5));
    const renewYear = s.renew_years ? parseInt(est.slice(0, 4)) + s.renew_years : null;
    const status = s.ended_on ? (s.end_type === 'renewed' ? 'Renewed' : 'Taken out')
      : ageYrs < 1 ? 'Establishing'
      : renewYear && new Date().getFullYear() >= renewYear - 1 ? 'Due for renewal' : 'Productive';
    return { s, id: s.id, name: s.paddock_name, block: s.sub_block, crop: s.commodity, variety: s.variety,
             kind: s.kind || cropTypeRow(s.commodity)?.permanent_kind || 'Permanent',
             ha: num(s.ha), est, age: ageYrs, renewYear, status };
  });

  // Paddocks with nothing this season/phase and no standing stand
  const used = new Set([...annual.map(a => a.name), ...stands.filter(s => !s.s.ended_on).map(s => s.name)]);
  const unplanned = _ctx.paddocks.filter(p => !used.has(p.name)).map(p => ({ pad: p, id: 'p:' + p.name, name: p.name, status: 'No plan' }));

  return { season, annual, stands, unplanned };
}

// ── Render ────────────────────────────────────────────────────────────────
export async function renderCropPlanView(ctx) {
  _ctx = ctx;
  if (!getActiveSeason()) {
    ctx.el.innerHTML = `<div class="empty-state"><p>Pick a season at the top of the page to see its crop plan.</p></div>`;
    return;
  }
  if (!ctx.el.dataset.cp3Loaded) ctx.el.innerHTML = '<div class="empty-state"><span class="loading-spinner"></span></div>';
  await loadExtra(true);   // always fresh: stands and Ops sessions change from other screens and users
  ctx.el.dataset.cp3Loaded = '1';
  draw();
}

function draw() {
  const el = _ctx.el;
  const write = canWrite();
  const D = derive();
  const padByName = Object.fromEntries(_ctx.paddocks.map(p => [p.name, p]));
  const q = _search.trim().toLowerCase();
  const hit = (...vals) => !q || vals.some(v => (v || '').toLowerCase().includes(q));

  // ── Annual summary ──────────────────────────────────────────────────────
  const A = {};
  D.annual.forEach(r => {
    if (!r.pCrop) return;
    const t = A[r.pCrop] ||= { crop: r.pCrop, n: 0, plan: 0, planted: 0, out: 0, eff: 0 };
    t.n++; t.plan += r.pHa || 0; t.planted += r.aHa || 0; t.out += r.aHa ? r.out : 0; t.eff += r.eff || 0;
  });
  const aTot = Object.values(A).sort((x, y) => y.plan - x.plan);
  const S = aTot.reduce((s, t) => { s.n += t.n; s.plan += t.plan; s.planted += t.planted; s.out += t.out; s.eff += t.eff; if (t.crop !== 'Fallow') s.crop += t.plan; return s; },
    { n: 0, plan: 0, planted: 0, out: 0, eff: 0, crop: 0 });

  // ── Permanent summary ───────────────────────────────────────────────────
  const P = {};
  D.stands.filter(s => !s.s.ended_on).forEach(s => {
    const t = P[s.crop] ||= { crop: s.crop, kind: s.kind, n: 0, ha: 0, due: 0 };
    t.n++; t.ha += s.ha || 0; if (s.status === 'Due for renewal') t.due++;
  });
  const pTot = Object.values(P).sort((x, y) => y.ha - x.ha);

  // ── Filters ─────────────────────────────────────────────────────────────
  const F = {
    all:     ['All', () => true],
    diff:    ['Planted differs', r => r.differs],
    out:     ['Area taken out', r => r.out > 0 && r.aHa],
    toplant: ['To plant', r => r.status === 'To plant'],
    noplan:  ['No plan', r => r.status === 'No plan'],
  };
  const annRows = [...D.annual, ...D.unplanned];
  const shownAnnual = annRows
    .filter(F[_chip][1])
    .filter(r => hit(r.name, r.block, r.pCrop, r.pVar, r.aCrop))
    .sort((a, b) => (!a.e) - (!b.e) || a.name.localeCompare(b.name, undefined, { numeric: true }) || (a.block || '').localeCompare(b.block || ''));
  const shownStands = D.stands
    .filter(s => hit(s.name, s.block, s.crop, s.variety, s.kind))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  // Keep only selections still on screen
  const visible = new Set([...shownAnnual.map(r => r.e ? 'e:' + r.id : r.id), ...shownStands.map(s => 's:' + s.id)]);
  _selected = new Set([..._selected].filter(id => visible.has(id)));

  const SP = { 'Planted': ['#dbeafe', '#1e40af'], 'To plant': ['#fef3c7', '#92400e'], 'No plan': ['#fde2e1', '#9b1c1c'], 'Fallow': ['#eef0f4', '#4b5565'], 'Abandoned': ['#fde2e1', '#9b1c1c'],
               'Productive': ['#dcfce7', '#166534'], 'Establishing': ['#dbeafe', '#1e40af'], 'Due for renewal': ['#fde2e1', '#9b1c1c'], 'Taken out': ['#eef0f4', '#4b5565'], 'Renewed': ['#eef0f4', '#4b5565'] };
  const sp = st => { const [bg, fg] = SP[st] || SP.Fallow; return `<span class="cp3-pill" style="background:${bg};color:${fg}">${esc(st)}</span>`; };
  buildColorMap();
  const dot = (c, round) => c ? `<span class="cp3-dot" style="background:${cropColor(c)};${round ? 'border-radius:50%' : ''}"></span>` : '';
  const cb = id => write ? `<td class="cp3-cb"><input type="checkbox" class="cp3-sel" data-id="${esc(id)}" ${_selected.has(id) ? 'checked' : ''} aria-label="Select"></td>` : '';
  const th = (t, w, right, cls = '') => `<th scope="col" class="${cls}" style="width:${w}%;${right ? 'text-align:right' : ''}">${t}</th>`;

  const annualRowHtml = r => {
    const pad = padByName[r.name];
    if (!r.e) {
      return `<tr class="cp3-row" data-pad="${esc(r.name)}">${cb(r.id)}
        <th scope="row"><a href="#" class="cp3-hist" data-paddock="${esc(r.name)}">${esc(r.name)}</a></th>
        <td class="cp3-mute">${esc(pad?.type || '')}</td><td class="r cp3-mute">${fHa(padHa(pad))}</td>
        <td class="gl cp3-mute">—</td><td class="r cp3-mute">—</td><td class="gl cp3-mute">—</td><td class="r cp3-mute">—</td><td></td>
        <td class="gl r"></td><td class="r"></td><td class="gl r"></td><td>${sp('No plan')}</td></tr>`;
    }
    const v = r.aHa && r.pHa != null ? r.aHa - r.pHa : null;
    const open = _open.has(r.id);
    const hasComment = r.e.area_out_comment || r.e.area_out_date;
    return `<tr class="cp3-row" data-id="${r.id}">${cb('e:' + r.id)}
      <th scope="row"><a href="#" class="cp3-hist" data-paddock="${esc(r.name)}">${esc(r.name)}</a>${r.block ? `<span class="cp3-mute"> · ${esc(r.block)}</span>` : ''}</th>
      <td class="cp3-mute">${esc(pad?.type || '')}</td>
      <td class="r cp3-mute">${fHa(padHa(pad))}</td>
      <td class="gl">${r.pCrop ? `${dot(r.pCrop)}${esc(r.pCrop)}${r.pVar ? `<span class="cp3-sub">${esc(r.pVar)}</span>` : ''}` : '—'}</td>
      <td class="r">${fHa(r.pHa)}</td>
      <td class="gl"${r.differs ? ' style="background:#fde2e1"' : ''}>${r.aCrop ? `${dot(r.aCrop)}${esc(r.aCrop)}` : '—'}</td>
      <td class="r b"${r.differs ? ' style="background:#fde2e1"' : ''}>${fHa(r.aHa)}${r.fromOps ? '<span class="cp3-ops" title="From Operations planting sessions">ops</span>' : ''}</td>
      <td class="cp3-mute">${fDay(r.aDate)}</td>
      <td class="gl r" style="color:#b42318;${r.out && r.aHa ? 'background:#fef3f2' : ''}">${r.out && r.aHa ? `−${fHa(r.out)}${hasComment ? ` <button class="cp3-caret" data-id="${r.id}" aria-label="${open ? 'Hide' : 'Show'} comment">${open ? '▾' : '▸'}</button>` : ''}` : ''}${open ? `<span class="cp3-note">${esc(r.e.area_out_comment || 'No comment')}${r.e.area_out_date ? `<span class="cp3-mute" style="display:block;margin-top:3px">Taken out ${fDayY(r.e.area_out_date)}</span>` : ''}</span>` : ''}</td>
      <td class="r b">${fHa(r.eff)}</td>
      <td class="gl r" style="color:${v < 0 ? '#b42318' : '#15803d'}">${v == null || v === 0 ? '' : (v > 0 ? '+' : '−') + fHa(Math.abs(v))}</td>
      <td>${sp(r.status)}</td></tr>`;
  };

  const standRowHtml = s => {
    const pad = padByName[s.name];
    const ended = !!s.s.ended_on;
    return `<tr class="cp3-srow" data-id="${s.id}"${ended ? ' style="opacity:.6"' : ''}>${cb('s:' + s.id)}
      <th scope="row"><a href="#" class="cp3-hist" data-paddock="${esc(s.name)}">${esc(s.name)}</a>${s.block ? `<span class="cp3-mute"> · ${esc(s.block)}</span>` : ''}</th>
      <td class="cp3-mute">${esc(pad?.type || '')}</td>
      <td class="r cp3-mute">${fHa(padHa(pad))}</td>
      <td class="gl">${dot(s.crop, true)}${esc(s.crop)}${s.variety ? `<span class="cp3-sub">${esc(s.variety)}</span>` : ''}</td>
      <td class="cp3-mute">${esc(s.kind)}</td>
      <td class="r b">${fHa(s.ha)}</td>
      <td class="gl">${fDayY(s.est)}</td>
      <td class="r cp3-mute">${s.age < 1 ? '&lt;1' : Math.floor(s.age)} yrs</td>
      <td class="cp3-mute">${ended ? `${s.s.end_type === 'renewed' ? 'Renewed' : 'Ended'} ${fDayY(s.s.ended_on)}` : s.renewYear ? `${s.renewYear}${s.renewYear < new Date().getFullYear() ? ' · overdue' : ''}` : '—'}</td>
      <td>${sp(s.status)}</td>
      <td>${write && !ended ? `<span style="display:inline-flex;gap:5px"><button class="cp3-mini cp3-renew" data-id="${s.id}">Renew</button><button class="cp3-mini cp3-takeout" data-id="${s.id}" style="color:#b42318;border-color:#f1c4c0">Take out</button></span>` : ''}</td></tr>`;
  };

  const tabBtn = (k, label, n) => `<button class="cp3-tab" data-tab="${k}"${_tab === k ? ' style="background:#1a2535;color:#fff"' : ''}>${label} <span style="opacity:.7;font-weight:500">${n}</span></button>`;
  const phaseBtn = p => `<button class="cp3-phase" data-phase="${p}"${_phase === p ? ' style="background:#1a2535;color:#fff"' : ''}>${p}</button>`;
  const chip = k => `<button class="cp3-chip" data-chip="${k}"${_chip === k ? ' style="background:#1a2535;color:#fff;border-color:#1a2535"' : ''}>${F[k][0]} ${annRows.filter(F[k][1]).length}</button>`;

  const selEP = [..._selected].filter(id => id.startsWith('e:') || id.startsWith('p:')).length;
  const selE  = [..._selected].filter(id => id.startsWith('e:')).length;
  const selS  = [..._selected].filter(id => id.startsWith('s:')).length;

  el.innerHTML = `
  <style>
    .cp3 { display:flex;flex-direction:column;gap:16px;font-variant-numeric:tabular-nums }
    .cp3 button { font-family:inherit }
    .cp3-seg { display:inline-flex;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--surface,#fff) }
    .cp3-tab,.cp3-phase { border:0;border-right:1px solid var(--border-light,#eef0f4);padding:0 13px;height:34px;font-size:13px;font-weight:600;cursor:pointer;background:transparent;color:var(--ink-mid,#4b5565) }
    .cp3-chip { height:30px;padding:0 11px;border:1px solid var(--border);border-radius:999px;background:var(--surface,#fff);color:var(--ink-mid,#4b5565);font-size:12px;font-weight:600;cursor:pointer }
    .cp3-g { width:100%;border-collapse:separate;border-spacing:0;background:var(--surface,#fff);border:1px solid var(--border);border-radius:8px;font-size:13px }
    .cp3-g th,.cp3-g td { padding:6px 9px;border-bottom:1px solid var(--border-light,#eef0f4);text-align:left;white-space:nowrap;vertical-align:top }
    .cp3-g thead th { position:sticky;top:0;z-index:1;background:var(--page-bg,#fafbfc);font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--hint);border-bottom:1px solid var(--border) }
    .cp3-g tbody th { font-weight:600 }
    .cp3-g tbody tr:last-child td,.cp3-g tbody tr:last-child th { border-bottom:0 }
    .cp3-g tfoot td,.cp3-g tfoot th { border-top:1px solid var(--border);font-weight:700;background:var(--page-bg,#fafbfc) }
    .cp3-g .r { text-align:right } .cp3-g .b { font-weight:600 } .cp3-g .gl { border-left:2px solid var(--border-light,#eef0f4) }
    .cp3-g thead .gl { border-left:2px solid var(--border) }
    .cp3-row,.cp3-srow { cursor:${write ? 'pointer' : 'default'} }
    .cp3-row:hover td,.cp3-row:hover th,.cp3-srow:hover td,.cp3-srow:hover th { background:#f6f8fb }
    .cp3-hist { color:var(--ink);text-decoration:none } .cp3-hist:hover { text-decoration:underline }
    .cp3-mute { color:var(--hint) } .cp3-cb { width:28px }
    .cp3-dot { display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;vertical-align:1px }
    .cp3-sub { font-size:11.5px;color:var(--hint);margin-left:5px }
    .cp3-pill { display:inline-block;font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:999px }
    .cp3-ops { font-size:9.5px;font-weight:700;color:var(--hint);margin-left:4px;text-transform:uppercase }
    .cp3-caret { border:0;background:transparent;padding:0 2px;cursor:pointer;color:#7a271a;font-size:11px }
    .cp3-note { display:block;text-align:left;white-space:normal;max-width:240px;margin-top:4px;padding:6px 8px;border-radius:6px;background:#fff;border:1px solid #f1c4c0;font-size:11.5px;line-height:1.4;color:var(--ink) }
    .cp3-mini { height:26px;padding:0 8px;border:1px solid var(--border);border-radius:6px;background:#fff;font-size:11.5px;font-weight:600;cursor:pointer;color:var(--ink) }
    .cp3-h { font-size:12px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--hint) }
  </style>
  <div class="cp3">
    ${_extra.standsMissing ? `<div style="padding:10px 14px;border:1px solid #d97706;background:#fffbeb;border-radius:8px;font-size:13px;color:#92400e">Permanent stands and area taken out need migration 038 run in Supabase.</div>` : ''}

    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
      <h2 style="margin:0;font-size:var(--text-md);font-weight:700">Crop Plan · ${esc(D.season)}</h2>
      <div class="cp3-seg">${phaseBtn('Summer')}${phaseBtn('Winter')}</div>
      <div class="cp3-seg">${tabBtn('all', 'All', annRows.length + D.stands.length)}${tabBtn('annual', 'Annual', annRows.length)}${tabBtn('perm', 'Permanent', D.stands.length)}</div>
      <div style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input type="search" id="cp3-search" class="form-input" placeholder="Search paddock, crop, variety" value="${esc(_search)}" style="width:230px;font-size:13px;padding:6px 10px">
        <button class="btn btn-secondary btn-sm" id="cp3-csv">Export CSV</button>
        ${write ? `<button class="btn btn-secondary btn-sm" id="cp3-sync" title="Update planted ha from closed planting sessions">Sync actuals from Ops</button>
        <button class="btn btn-secondary btn-sm" id="cp3-bulkplan">☑ Bulk plan</button>
        <button class="btn btn-primary btn-sm" id="cp3-add">+ Add</button>` : ''}
      </div>
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:flex-start">
      <div style="flex:3 1 560px;min-width:0;display:flex;flex-direction:column;gap:6px">
        <span class="cp3-h">Annual crops · ${_phase.toLowerCase()}</span>
        <div style="overflow-x:auto"><table class="cp3-g" style="min-width:620px">
          <thead><tr>${th('Crop', 18)}${th('Paddocks', 9, 1)}${th('Plan ha', 11, 1)}${th('Planted ha', 11, 1)}${th('Taken out', 11, 1)}${th('Effective ha', 12, 1)}${th('To plant', 11, 1)}${th('Planted of plan', 17)}</tr></thead>
          <tbody>${aTot.length ? aTot.map(t => { const fal = t.crop === 'Fallow'; const pct = t.plan ? Math.round(t.planted / t.plan * 100) : 0; return `<tr>
            <th scope="row">${dot(t.crop)}${esc(t.crop)}</th><td class="r">${t.n}</td><td class="r">${fHa(t.plan)}</td><td class="r">${fal ? '—' : fHa(t.planted)}</td>
            <td class="r${t.out ? '' : ' cp3-mute'}" style="${t.out ? 'color:#b42318' : ''}">${t.out ? fHa(t.out) : '—'}</td><td class="r b">${fal ? '—' : fHa(t.eff)}</td><td class="r cp3-mute">${fal ? '—' : fHa(Math.max(0, t.plan - t.planted))}</td>
            <td>${fal ? '—' : `<span style="display:inline-flex;align-items:center;gap:8px"><span style="width:100px;height:6px;border-radius:3px;background:#e6eaf0;overflow:hidden;display:inline-block"><span style="display:block;height:100%;width:${Math.min(100, pct)}%;background:${cropColor(t.crop)}"></span></span><span class="cp3-mute" style="font-size:12px">${pct}%</span></span>`}</td></tr>`; }).join('')
            : `<tr><td colspan="8" class="cp3-mute">No annual crops planned for ${_phase.toLowerCase()} ${esc(D.season)} yet.</td></tr>`}</tbody>
          ${aTot.length ? `<tfoot><tr><th scope="row">Total</th><td class="r">${S.n}</td><td class="r">${fHa(S.plan)}</td><td class="r">${fHa(S.planted)}</td><td class="r${S.out ? '' : ' cp3-mute'}" style="${S.out ? 'color:#b42318' : ''}">${S.out ? fHa(S.out) : '—'}</td><td class="r">${fHa(S.eff)}</td><td class="r">${fHa(Math.max(0, S.crop - S.planted))}</td><td>${S.crop ? Math.round(S.planted / S.crop * 100) : 0}% of cropped plan</td></tr></tfoot>` : ''}
        </table></div>
      </div>
      <div style="flex:2 1 380px;min-width:0;display:flex;flex-direction:column;gap:6px">
        <span class="cp3-h">Permanent · carries over each season</span>
        <div style="overflow-x:auto"><table class="cp3-g" style="min-width:380px">
          <thead><tr>${th('Crop', 30)}${th('Kind', 28)}${th('Paddocks', 12, 1)}${th('ha', 14, 1)}${th('Due renewal', 16, 1)}</tr></thead>
          <tbody>${pTot.length ? pTot.map(t => `<tr><th scope="row">${dot(t.crop, true)}${esc(t.crop)}</th><td class="cp3-mute">${esc(t.kind)}</td><td class="r">${t.n}</td><td class="r b">${fHa(t.ha)}</td><td class="r" style="color:${t.due ? '#b42318' : 'var(--hint)'}">${t.due || '—'}</td></tr>`).join('')
            : `<tr><td colspan="5" class="cp3-mute">No permanent stands recorded.</td></tr>`}</tbody>
        </table></div>
      </div>
    </div>

    ${_selected.size ? `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border:1px solid var(--blue);background:var(--blue-light,#eff6ff);border-radius:8px;font-size:13px;position:sticky;top:0;z-index:3">
      <strong>${_selected.size} selected</strong>
      ${selEP ? `<button class="btn btn-primary btn-sm" id="cp3-b-assign">Assign crop</button><button class="btn btn-secondary btn-sm" id="cp3-b-perm">Mark as permanent stand</button>` : ''}
      ${selE ? `<button class="btn btn-secondary btn-sm" id="cp3-b-remove">Remove from plan</button>` : ''}
      ${selS ? `<span class="cp3-mute">Stands: use Renew / Take out on each row</span>` : ''}
      <button class="btn btn-ghost btn-sm" id="cp3-b-clear" style="margin-left:auto">Clear</button>
    </div>` : ''}

    ${_tab !== 'perm' ? `
    <div style="display:flex;flex-direction:column;gap:10px">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <h3 style="margin:0;font-size:16px;font-weight:700">Annual crops</h3>
        <div style="display:inline-flex;gap:6px;flex-wrap:wrap">${Object.keys(F).map(chip).join('')}</div>
        <span class="cp3-mute" style="margin-left:auto;font-size:12px">Red = planted crop differs from plan · Effective ha = planted − taken out, used for reporting · ▸ shows the comment</span>
      </div>
      <div style="overflow-x:auto">
        <table class="cp3-g" style="min-width:1180px">
          <thead><tr>
            ${write ? `<th scope="col" class="cp3-cb"><input type="checkbox" id="cp3-all-a" aria-label="Select all"></th>` : ''}
            ${th('Paddock', 13)}${th('Type', 7)}${th('Area', 6, 1)}
            ${th('Plan crop', 12, 0, 'gl')}${th('Plan ha', 6, 1)}
            ${th('Actual crop', 11, 0, 'gl')}${th('Planted ha', 7, 1)}${th('Planted', 6)}
            ${th('Taken out', 9, 1, 'gl')}${th('Effective ha', 7, 1)}
            ${th('Var ha', 6, 1, 'gl')}${th('Status', 8)}
          </tr></thead>
          <tbody>${shownAnnual.length ? shownAnnual.map(annualRowHtml).join('') : `<tr><td colspan="13" class="cp3-mute" style="padding:14px">Nothing matches.</td></tr>`}</tbody>
        </table>
      </div>
    </div>` : ''}

    ${_tab !== 'annual' ? `
    <div style="display:flex;flex-direction:column;gap:10px">
      <div style="display:flex;align-items:baseline;gap:10px;flex-wrap:wrap">
        <h3 style="margin:0;font-size:16px;font-weight:700">Permanent crops</h3>
        <span class="cp3-mute" style="font-size:13px">Tree crops, perennial pasture and perennial hay. They roll into every season and only need an entry when renewed or taken out.</span>
        ${write && !_extra.standsMissing ? `<button class="btn btn-secondary btn-sm" id="cp3-add-stand" style="margin-left:auto">+ Add stand</button>` : ''}
      </div>
      <div style="overflow-x:auto">
        <table class="cp3-g" style="min-width:1080px">
          <thead><tr>
            ${write ? `<th scope="col" class="cp3-cb"><input type="checkbox" id="cp3-all-s" aria-label="Select all"></th>` : ''}
            ${th('Paddock', 14)}${th('Type', 7)}${th('Area', 6, 1)}
            ${th('Crop', 13, 0, 'gl')}${th('Kind', 11)}${th('ha', 6, 1)}
            ${th('Established', 9, 0, 'gl')}${th('Age', 6, 1)}${th('Renew', 9)}${th('Status', 9)}${th('Stand', 10)}
          </tr></thead>
          <tbody>${shownStands.length ? shownStands.map(standRowHtml).join('') : `<tr><td colspan="12" class="cp3-mute" style="padding:14px">${_extra.standsMissing ? 'Run migration 038 to record permanent stands.' : 'No permanent stands. Use + Add stand, or tick annual rows and Mark as permanent stand.'}</td></tr>`}</tbody>
        </table>
      </div>
    </div>` : ''}
  </div>`;

  bind(D);
}

// ── Wiring ────────────────────────────────────────────────────────────────
function bind(D) {
  const el = _ctx.el;
  const entryById = id => D.annual.find(r => r.id === id);
  const standById = id => D.stands.find(s => s.id === id);

  el.querySelectorAll('.cp3-phase').forEach(b => b.addEventListener('click', () => { _phase = b.dataset.phase; _selected.clear(); draw(); }));
  el.querySelectorAll('.cp3-tab').forEach(b => b.addEventListener('click', () => { _tab = b.dataset.tab; draw(); }));
  el.querySelectorAll('.cp3-chip').forEach(b => b.addEventListener('click', () => { _chip = b.dataset.chip; draw(); }));

  const s = el.querySelector('#cp3-search');
  s?.addEventListener('input', () => {
    _search = s.value; const pos = s.selectionStart; draw();
    const s2 = el.querySelector('#cp3-search'); s2?.focus(); s2?.setSelectionRange(pos, pos);
  });

  el.querySelector('#cp3-add')?.addEventListener('click', () => openEntryModal(null));
  el.querySelector('#cp3-bulkplan')?.addEventListener('click', () => openBulkPlan(D));
  el.querySelector('#cp3-add-stand')?.addEventListener('click', () => openStandModal(null));
  el.querySelector('#cp3-sync')?.addEventListener('click', async () => { await _ctx.syncOps(); });
  el.querySelector('#cp3-csv')?.addEventListener('click', () => exportCsv(D));

  el.querySelectorAll('.cp3-hist').forEach(a => a.addEventListener('click', ev => { ev.preventDefault(); ev.stopPropagation(); openHistory(a.dataset.paddock); }));
  el.querySelectorAll('.cp3-caret').forEach(b => b.addEventListener('click', ev => {
    ev.stopPropagation(); const id = b.dataset.id; _open.has(id) ? _open.delete(id) : _open.add(id); draw();
  }));

  if (canWrite()) {
    el.querySelectorAll('.cp3-row').forEach(tr => tr.addEventListener('click', ev => {
      if (ev.target.closest('input,button,a')) return;
      if (tr.dataset.pad) openEntryModal(null, tr.dataset.pad);
      else { const r = entryById(tr.dataset.id); if (r) openEntryModal(r); }
    }));
    el.querySelectorAll('.cp3-srow').forEach(tr => tr.addEventListener('click', ev => {
      if (ev.target.closest('input,button,a')) return;
      const st = standById(tr.dataset.id); if (st) openStandModal(st.s);
    }));
    el.querySelectorAll('.cp3-renew').forEach(b => b.addEventListener('click', ev => { ev.stopPropagation(); openEndStand(standById(b.dataset.id).s, 'renewed'); }));
    el.querySelectorAll('.cp3-takeout').forEach(b => b.addEventListener('click', ev => { ev.stopPropagation(); openEndStand(standById(b.dataset.id).s, 'taken_out'); }));
  }

  // Selection
  el.querySelectorAll('.cp3-sel').forEach(c => c.addEventListener('change', () => { c.checked ? _selected.add(c.dataset.id) : _selected.delete(c.dataset.id); draw(); }));
  const selAll = (sel, pfx) => el.querySelector(sel)?.addEventListener('change', ev => {
    el.querySelectorAll('.cp3-sel').forEach(c => { if (pfx.some(p => c.dataset.id.startsWith(p))) ev.target.checked ? _selected.add(c.dataset.id) : _selected.delete(c.dataset.id); });
    draw();
  });
  selAll('#cp3-all-a', ['e:', 'p:']); selAll('#cp3-all-s', ['s:']);
  el.querySelector('#cp3-b-clear')?.addEventListener('click', () => { _selected.clear(); draw(); });

  const selected = () => ({
    entries: [..._selected].filter(i => i.startsWith('e:')).map(i => entryById(i.slice(2))).filter(Boolean),
    pads:    [..._selected].filter(i => i.startsWith('p:')).map(i => _ctx.paddocks.find(p => p.name === i.slice(2))).filter(Boolean),
  });
  el.querySelector('#cp3-b-assign')?.addEventListener('click', () => { const x = selected(); openBulkAssign(x.entries, x.pads); });
  el.querySelector('#cp3-b-perm')?.addEventListener('click', () => { const x = selected(); openBulkPermanent(x.entries, x.pads); });
  el.querySelector('#cp3-b-remove')?.addEventListener('click', () => {
    const { entries } = selected(); if (!entries.length) return;
    openModal({
      title: 'Remove from plan',
      bodyHTML: `<p style="font-size:14px">Remove ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} from the ${_phase.toLowerCase()} ${esc(getActiveSeason())} plan?</p>
        ${entries.some(r => r.aHa) ? `<p style="font-size:13px;color:var(--red)">Some of these have planted area. Their Operations planting sessions stay, but lose their link to the plan.</p>` : ''}`,
      confirmLabel: 'Remove',
      onConfirm: async () => {
        await Promise.all(entries.map(r => dbDelete('crop_plan_entries', r.id)));
        _selected.clear(); toast(`Removed ${entries.length} from the plan`, 'success'); await refresh();
      },
    });
  });
}

async function refresh() { await _ctx.refresh(); }
async function refreshStands() { _extra.key = null; await _ctx.refresh(); }

// ── Option lists ──────────────────────────────────────────────────────────
const cropOptions = (sel, extra = []) => {
  const names = [...new Set([...(_ctx.cropTypes || []), ...extra.filter(Boolean)])];
  return `<option value="">— Select —</option>` + names.map(n => `<option value="${esc(n)}" ${n === sel ? 'selected' : ''}>${esc(n)}</option>`).join('');
};
const paddockOptions = sel => {
  const names = [...new Set([..._ctx.paddocks.map(p => p.name), ...(sel ? [sel] : [])])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return `<option value="">— Select —</option>` + names.map(n => `<option value="${esc(n)}" ${n === sel ? 'selected' : ''}>${esc(n)}</option>`).join('');
};
const padArea = name => padHa(_ctx.paddocks.find(p => p.name === name));
const SECTION = t => `<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);margin:6px 0 6px">${t}</div>`;

// ── Annual entry: add / edit ──────────────────────────────────────────────
function openEntryModal(r, presetPaddock = null) {
  const e = r?.e || null;
  const isEdit = !!e;
  const season = getActiveSeason();
  const phase = isEdit ? phaseOf(e) : _phase;
  const fromOps = !!r?.fromOps;

  const body = `
    <div class="form-row">
      <div class="form-group"><label class="form-label">Paddock *</label><select class="form-select" id="cp3-f-pad">${paddockOptions(e?.paddock_name || presetPaddock)}</select></div>
      <div class="form-group"><label class="form-label">Block <span style="color:var(--hint);font-weight:400">(if split)</span></label><input class="form-input" id="cp3-f-block" value="${esc(e?.sub_block || '')}" placeholder="e.g. North"></div>
      <div class="form-group"><label class="form-label">Season</label><select class="form-select" id="cp3-f-phase">${['Summer', 'Winter'].map(p => `<option ${p === phase ? 'selected' : ''}>${p}</option>`).join('')}</select><div style="font-size:11px;color:var(--hint);margin-top:3px">${esc(season)}</div></div>
    </div>
    ${SECTION('Plan')}
    <div class="form-row">
      <div class="form-group"><label class="form-label">Crop *</label><select class="form-select" id="cp3-f-crop">${cropOptions(e?.commodity, [e?.commodity])}</select></div>
      <div class="form-group"><label class="form-label">Variety</label><input class="form-input" id="cp3-f-var" value="${esc(e?.variety || '')}"></div>
      <div class="form-group"><label class="form-label">Plan ha</label><input class="form-input" id="cp3-f-plan" type="number" min="0" step="0.1" value="${e?.planned_ha ?? ''}"><div id="cp3-f-area" style="font-size:11px;color:var(--hint);margin-top:3px"></div></div>
    </div>
    <div id="cp3-f-permbox" style="display:none;padding:10px 12px;border:1px solid var(--border);border-radius:8px;margin-bottom:10px;font-size:13px">
      <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="cp3-f-perm"> Record as a <strong id="cp3-f-permkind">permanent stand</strong></label>
      <div style="font-size:12px;color:var(--hint);margin:4px 0 0 24px">A permanent stand (pasture, perennial hay, trees) carries over every season and isn't replanted.</div>
      <div class="form-row" id="cp3-f-permfields" style="margin-top:8px">
        <div class="form-group"><label class="form-label">Kind</label><select class="form-select" id="cp3-f-kind">${KINDS.map(k => `<option>${k}</option>`).join('')}</select></div>
        <div class="form-group"><label class="form-label">Established</label><input class="form-input" id="cp3-f-est" type="date" value="${today()}"></div>
        <div class="form-group"><label class="form-label">Renew every (years)</label><input class="form-input" id="cp3-f-renew" type="number" min="0" step="1"></div>
      </div>
    </div>
    <div id="cp3-f-annualfields">
      ${SECTION('Actual')}
      ${fromOps ? `<p style="font-size:13px;margin:0 0 10px">From Operations: <strong>${esc(r.aCrop || '')} · ${fHa(r.aHa)} ha</strong>${r.aDate ? `, last planted ${fDayY(r.aDate)}` : ''} (${r.sessionCount} planting session${r.sessionCount === 1 ? '' : 's'}).</p>` : `
      <div class="form-row">
        <div class="form-group"><label class="form-label">Planted crop <span style="color:var(--hint);font-weight:400">(if not the plan crop)</span></label><select class="form-select" id="cp3-f-acrop">${cropOptions(e?.actual_commodity || '', [e?.actual_commodity])}</select></div>
        <div class="form-group"><label class="form-label">Planted ha</label><input class="form-input" id="cp3-f-planted" type="number" min="0" step="0.1" value="${e?.planted_ha ?? ''}"></div>
        <div class="form-group"><label class="form-label">Planted date</label><input class="form-input" id="cp3-f-pdate" type="date" value="${e?.planted_date || ''}"></div>
      </div>
      <p style="font-size:11.5px;color:var(--hint);margin:-4px 0 10px">Normally filled from Operations when planting sessions close. Enter here only for plantings not recorded there.</p>`}
      ${SECTION('Area taken out')}
      <div class="form-row">
        <div class="form-group"><label class="form-label">Hectares taken out</label><input class="form-input" id="cp3-f-out" type="number" min="0" step="0.1" value="${e?.area_loss_ha ?? ''}" placeholder="0"></div>
        <div class="form-group"><label class="form-label">Date</label><input class="form-input" id="cp3-f-odate" type="date" value="${e?.area_out_date || ''}"></div>
      </div>
      <div class="form-group"><label class="form-label">Comment</label><textarea class="form-input" id="cp3-f-ocomment" rows="2" placeholder="Why it was taken out, inputs stopped…">${esc(e?.area_out_comment || '')}</textarea></div>
    </div>
    <div class="form-group"><label class="form-label">Notes</label><textarea class="form-input" id="cp3-f-notes" rows="2">${esc(e?.notes || '')}</textarea></div>
    ${isEdit ? `<div style="border-top:1px solid var(--border);padding-top:10px"><button type="button" class="btn btn-ghost btn-sm" id="cp3-f-del" style="color:var(--red)">Remove from plan</button></div>` : ''}`;

  const { overlay, close } = openModal({
    title: isEdit ? `${esc(e.paddock_name)}${e.sub_block ? ' · ' + esc(e.sub_block) : ''}` : 'Add to crop plan',
    bodyHTML: body, wide: true, confirmLabel: isEdit ? 'Save' : 'Add',
    onConfirm: async () => {
      const g = id => overlay.querySelector(id);
      const pad = g('#cp3-f-pad').value.trim();
      const block = g('#cp3-f-block').value.trim() || null;
      const ph = g('#cp3-f-phase').value;
      const crop = g('#cp3-f-crop').value;
      if (!pad) throw new Error('Choose a paddock');
      if (!crop) throw new Error('Choose a crop');
      const farm = getActiveFarm(); const farmId = farm?.id || farm;

      // New permanent stand instead of an annual entry
      if (!isEdit && g('#cp3-f-permbox').style.display !== 'none' && g('#cp3-f-perm').checked) {
        const ct = cropTypeRow(crop);
        await dbInsert('crop_stands', {
          farm_id: farmId, paddock_name: pad, sub_block: block, commodity: crop, variety: g('#cp3-f-var').value.trim() || null,
          kind: g('#cp3-f-kind').value || ct?.permanent_kind || null, ha: num(g('#cp3-f-plan').value) ?? padArea(pad),
          established_on: g('#cp3-f-est').value || today(), renew_years: num(g('#cp3-f-renew').value),
          notes: g('#cp3-f-notes').value.trim() || null,
        });
        toast(`${pad} recorded as a permanent ${crop} stand`, 'success');
        await refreshStands(); return;
      }

      const clash = _ctx.entries.find(x => x.id !== e?.id && x.paddock_name === pad && (x.sub_block || null) === block
        && seasonOf(x.season_label) === season && phaseOf(x) === ph);
      if (clash) throw new Error(`${pad}${block ? ' · ' + block : ''} already has a ${ph.toLowerCase()} ${season} entry (${clash.commodity || 'no crop'}). Edit that one instead.`);

      const outHa = num(g('#cp3-f-out').value);
      const row = {
        paddock_name: pad, sub_block: block, season_label: `${ph} ${season}`, season_type: ph,
        commodity: crop, variety: g('#cp3-f-var').value.trim() || null, planned_ha: num(g('#cp3-f-plan').value),
        area_loss_ha: outHa || null, area_out_date: outHa ? (g('#cp3-f-odate').value || today()) : null,
        area_out_comment: outHa ? (g('#cp3-f-ocomment').value.trim() || null) : null,
        notes: g('#cp3-f-notes').value.trim() || null, updated_at: new Date().toISOString(),
      };
      let plantedNow = fromOps ? r.aHa : null;
      if (!fromOps) {
        const planted = num(g('#cp3-f-planted').value);
        const aCrop = g('#cp3-f-acrop').value;
        plantedNow = planted;
        row.planted_ha = planted;
        row.actual_commodity = aCrop && aCrop !== crop ? aCrop : null;
        row.planted_date = g('#cp3-f-pdate').value || null;
        if (planted) { if (!['planted', 'growing', 'harvested'].includes(e?.status)) row.status = 'planted'; }
        else if (!e || ['planted', 'growing', 'harvested'].includes(e.status)) row.status = 'budget';
      }
      if (outHa && plantedNow != null && outHa > plantedNow) throw new Error('Area taken out is more than the planted area');
      if (outHa && !plantedNow) throw new Error('Area can only be taken out once something is planted');
      if (isEdit) await dbUpdate('crop_plan_entries', e.id, row);
      else await dbInsert('crop_plan_entries', { ...row, farm_id: farmId, status: row.status || 'budget' });
      _phase = ph;
      toast(isEdit ? 'Saved' : 'Added to plan', 'success');
      await refresh();
    },
  });

  const g = id => overlay.querySelector(id);
  const plan = g('#cp3-f-plan');
  const showArea = () => {
    const a = padArea(g('#cp3-f-pad').value);
    g('#cp3-f-area').textContent = a != null ? `Paddock area ${fHa(a)} ha` : '';
    if (!isEdit && a != null && !g('#cp3-f-block').value && plan.dataset.touched !== '1') plan.value = a;
  };
  const togglePermFields = () => {
    const perm = g('#cp3-f-permbox').style.display !== 'none' && g('#cp3-f-perm').checked;
    g('#cp3-f-permfields').style.display = perm ? '' : 'none';
    g('#cp3-f-annualfields').style.display = perm ? 'none' : '';
  };
  const showPerm = () => {
    const ct = cropTypeRow(g('#cp3-f-crop').value);
    const on = !isEdit && !_extra.standsMissing;   // always offered when adding
    g('#cp3-f-permbox').style.display = on ? '' : 'none';
    if (on) {
      g('#cp3-f-perm').checked = !!ct?.is_permanent;   // default from the crop type, can be changed
      if (ct?.permanent_kind && KINDS.includes(ct.permanent_kind)) g('#cp3-f-kind').value = ct.permanent_kind;
      if (ct?.renew_years && !g('#cp3-f-renew').value) g('#cp3-f-renew').value = ct.renew_years;
    }
    togglePermFields();
  };
  plan.addEventListener('input', () => { plan.dataset.touched = '1'; });
  g('#cp3-f-pad').addEventListener('change', showArea);
  g('#cp3-f-crop').addEventListener('change', showPerm);
  g('#cp3-f-perm').addEventListener('change', togglePermFields);
  showArea(); showPerm();

  g('#cp3-f-del')?.addEventListener('click', async () => {
    const b = g('#cp3-f-del');
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Click again to remove'; return; }
    try { await dbDelete('crop_plan_entries', e.id); toast('Removed from plan', 'success'); close(); await refresh(); }
    catch (err) { toast('Could not remove: ' + err.message, 'error'); }
  });
}

// ── Permanent stand: add / edit ───────────────────────────────────────────
function openStandModal(st) {
  const isEdit = !!st;
  const body = `
    <div class="form-row">
      <div class="form-group"><label class="form-label">Paddock *</label><select class="form-select" id="cp3-s-pad">${paddockOptions(st?.paddock_name)}</select></div>
      <div class="form-group"><label class="form-label">Block</label><input class="form-input" id="cp3-s-block" value="${esc(st?.sub_block || '')}"></div>
    </div>
    <div class="form-row">
      <div class="form-group"><label class="form-label">Crop *</label><select class="form-select" id="cp3-s-crop">${cropOptions(st?.commodity, [st?.commodity])}</select></div>
      <div class="form-group"><label class="form-label">Variety</label><input class="form-input" id="cp3-s-var" value="${esc(st?.variety || '')}"></div>
      <div class="form-group"><label class="form-label">Kind</label><select class="form-select" id="cp3-s-kind">${KINDS.map(k => `<option ${k === st?.kind ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
    </div>
    <div class="form-row">
      <div class="form-group"><label class="form-label">ha</label><input class="form-input" id="cp3-s-ha" type="number" min="0" step="0.1" value="${st?.ha ?? ''}"></div>
      <div class="form-group"><label class="form-label">Established *</label><input class="form-input" id="cp3-s-est" type="date" value="${st?.established_on || ''}"></div>
      <div class="form-group"><label class="form-label">Renew every (years)</label><input class="form-input" id="cp3-s-renew" type="number" min="0" step="1" value="${st?.renew_years ?? ''}" placeholder="Blank = no planned renewal"></div>
    </div>
    <div class="form-group"><label class="form-label">Notes</label><textarea class="form-input" id="cp3-s-notes" rows="2">${esc(st?.notes || '')}</textarea></div>
    ${isEdit ? `<div style="border-top:1px solid var(--border);padding-top:10px"><button type="button" class="btn btn-ghost btn-sm" id="cp3-s-del" style="color:var(--red)">Delete stand record</button>
      <span style="font-size:11.5px;color:var(--hint);margin-left:6px">Only for a mistake. To end a real stand, use Take out.</span></div>` : ''}`;
  const { overlay, close } = openModal({
    title: isEdit ? `${esc(st.paddock_name)} — ${esc(st.commodity)} stand` : 'Add permanent stand',
    bodyHTML: body, wide: true, confirmLabel: isEdit ? 'Save' : 'Add stand',
    onConfirm: async () => {
      const g = id => overlay.querySelector(id);
      const pad = g('#cp3-s-pad').value, crop = g('#cp3-s-crop').value, est = g('#cp3-s-est').value;
      if (!pad || !crop || !est) throw new Error('Paddock, crop and established date are required');
      const row = { paddock_name: pad, sub_block: g('#cp3-s-block').value.trim() || null, commodity: crop, variety: g('#cp3-s-var').value.trim() || null,
        kind: g('#cp3-s-kind').value, ha: num(g('#cp3-s-ha').value) ?? padArea(pad), established_on: est,
        renew_years: num(g('#cp3-s-renew').value), notes: g('#cp3-s-notes').value.trim() || null };
      const farm = getActiveFarm();
      if (isEdit) await dbUpdate('crop_stands', st.id, row);
      else await dbInsert('crop_stands', { ...row, farm_id: farm?.id || farm });
      toast(isEdit ? 'Stand saved' : 'Stand added', 'success');
      await refreshStands();
    },
  });
  const g = id => overlay.querySelector(id);
  if (!isEdit) {
    g('#cp3-s-crop').addEventListener('change', () => {
      const ct = cropTypeRow(g('#cp3-s-crop').value);
      if (ct?.permanent_kind) g('#cp3-s-kind').value = ct.permanent_kind;
      if (ct?.renew_years && !g('#cp3-s-renew').value) g('#cp3-s-renew').value = ct.renew_years;
    });
    g('#cp3-s-pad').addEventListener('change', () => { const a = padArea(g('#cp3-s-pad').value); if (a != null && !g('#cp3-s-ha').value) g('#cp3-s-ha').value = a; });
  }
  g('#cp3-s-del')?.addEventListener('click', async () => {
    const b = g('#cp3-s-del');
    if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Click again to delete'; return; }
    try { await dbDelete('crop_stands', st.id); toast('Stand record deleted', 'success'); close(); await refreshStands(); }
    catch (err) { toast('Could not delete: ' + err.message, 'error'); }
  });
}

// ── Renew / take out a stand ──────────────────────────────────────────────
function openEndStand(st, type) {
  const renew = type === 'renewed';
  const { overlay } = openModal({
    title: `${renew ? 'Renew' : 'Take out'} — ${esc(st.paddock_name)} ${esc(st.commodity)}`,
    bodyHTML: `
      <p style="font-size:13px;color:var(--hint);margin-top:0">${renew
        ? 'Ends this stand and starts a new one on the same paddock, so its age and renewal date reset. The old stand stays in the paddock\'s history.'
        : 'Ends the stand. The paddock moves back into the annual plan so you can plan what goes in next. The stand stays in the paddock\'s history.'}</p>
      <div class="form-row">
        <div class="form-group"><label class="form-label">${renew ? 'Renewed on' : 'Taken out on'}</label><input class="form-input" id="cp3-e-date" type="date" value="${today()}"></div>
        ${renew ? `<div class="form-group"><label class="form-label">Variety <span style="color:var(--hint);font-weight:400">(if changing)</span></label><input class="form-input" id="cp3-e-var" value="${esc(st.variety || '')}"></div>` : ''}
      </div>
      <div class="form-group"><label class="form-label">Comment</label><textarea class="form-input" id="cp3-e-comment" rows="2"></textarea></div>
      ${renew ? '' : `<label style="display:flex;gap:8px;align-items:center;font-size:13px"><input type="checkbox" id="cp3-e-plan" checked> Plan the next crop for ${esc(st.paddock_name)} now</label>`}`,
    confirmLabel: renew ? 'Renew stand' : 'Take out',
    onConfirm: async () => {
      const g = id => overlay.querySelector(id);
      const date = g('#cp3-e-date').value || today();
      if (date < st.established_on) throw new Error('Date is before the stand was established');
      await dbUpdate('crop_stands', st.id, { ended_on: date, end_type: type, end_comment: g('#cp3-e-comment').value.trim() || null });
      if (renew) {
        await dbInsert('crop_stands', { farm_id: st.farm_id, paddock_name: st.paddock_name, sub_block: st.sub_block, commodity: st.commodity,
          variety: g('#cp3-e-var').value.trim() || st.variety, kind: st.kind, ha: st.ha, established_on: date, renew_years: st.renew_years });
        toast('Stand renewed', 'success');
      } else toast(`${st.paddock_name} taken out of ${st.commodity}`, 'success');
      const planNext = !renew && g('#cp3-e-plan')?.checked;
      await refreshStands();
      if (planNext) setTimeout(() => openEntryModal(null, st.paddock_name), 50);
    },
  });
}


// ── Bulk plan: pick many paddocks from a filterable list and give them one crop ──
function openBulkPlan(D) {
  const season = getActiveSeason();
  const standOn = new Set(D.stands.filter(s => !s.s.ended_on).map(s => s.name));
  const planBy = {};
  D.annual.forEach(r => { (planBy[r.name] ||= []).push(r); });
  const pads = [..._ctx.paddocks].sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true }));
  const types = [...new Set(pads.map(p => p.type).filter(Boolean))].sort();
  const row = p => {
    const plans = planBy[p.name] || [];
    const planted = plans.some(r => r.aHa);
    const stand = standOn.has(p.name);
    const now = stand ? 'Permanent stand' : plans.length ? plans.map(r => `${r.pCrop || '—'}${r.block ? ' (' + r.block + ')' : ''}${r.aHa ? ' · planted' : ''}`).join(', ') : 'No plan';
    const off = stand || planted;
    return `<label class="cp3-bp-row" data-name="${esc(p.name.toLowerCase())}" data-type="${esc(p.type || '')}" style="display:grid;grid-template-columns:22px 1fr 110px 80px 1.3fr;gap:8px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border-light);font-size:13px;${off ? 'opacity:.5' : 'cursor:pointer'}">
      <input type="checkbox" class="cp3-bp-chk" value="${esc(p.name)}" ${off ? 'disabled' : ''}>
      <span style="font-weight:500">${esc(p.name)}</span>
      <span style="color:var(--hint);font-size:12px">${esc(p.type || '')}</span>
      <span style="text-align:right;font-variant-numeric:tabular-nums">${padHa(p) != null ? padHa(p).toFixed(1) + ' ha' : '—'}</span>
      <span style="color:var(--hint);font-size:12px">${esc(now)}</span>
    </label>`;
  };
  const { overlay } = openModal({
    title: `Bulk plan — ${_phase} ${esc(season)}`,
    wide: true,
    bodyHTML: `
      <div class="form-row">
        <div class="form-group"><label class="form-label">Crop *</label><select class="form-select" id="cp3-bp-crop">${cropOptions('')}</select></div>
        <div class="form-group"><label class="form-label">Variety</label><input class="form-input" id="cp3-bp-var" placeholder="Optional"></div>
        <div class="form-group"><label class="form-label">Plan as</label><select class="form-select" id="cp3-bp-as"><option value="annual">Annual crop (${_phase})</option>${_extra.standsMissing ? '' : '<option value="perm">Permanent stand</option>'}</select></div>
      </div>
      <div class="form-row" id="cp3-bp-permf" style="display:none">
        <div class="form-group"><label class="form-label">Kind</label><select class="form-select" id="cp3-bp-kind">${KINDS.map(k => `<option>${k}</option>`).join('')}</select></div>
        <div class="form-group"><label class="form-label">Established</label><input class="form-input" id="cp3-bp-est" type="date" value="${today()}"></div>
        <div class="form-group"><label class="form-label">Renew every (years)</label><input class="form-input" id="cp3-bp-renew" type="number" min="0" step="1"></div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0 8px">
        <input class="form-input" id="cp3-bp-q" placeholder="Search paddocks…" style="flex:1;min-width:160px">
        ${types.length ? `<select class="form-select" id="cp3-bp-type" style="width:auto"><option value="">All types</option>${types.map(t => `<option>${esc(t)}</option>`).join('')}</select>` : ''}
        <button type="button" class="btn btn-ghost btn-sm" id="cp3-bp-all">Select shown</button>
        <button type="button" class="btn btn-ghost btn-sm" id="cp3-bp-none">Clear</button>
      </div>
      <div style="border:1px solid var(--border);border-radius:8px;max-height:380px;overflow:auto">${pads.map(row).join('') || '<p style="padding:14px;color:var(--hint)">No paddocks set up for this farm.</p>'}</div>
      <p id="cp3-bp-sum" style="font-size:12px;color:var(--hint);margin:8px 0 0"></p>
      <p style="font-size:12px;color:var(--hint);margin:4px 0 0">Annual: new paddocks go in at full paddock area; paddocks already planned for ${_phase} keep their hectares and get the new crop. Permanent: each paddock becomes a stand that carries over every season (its ${_phase} plan line is replaced). Planted paddocks and existing stands can't be changed here.</p>`,
    confirmLabel: 'Apply',
    onMounted: ov => {
      const q = ov.querySelector('#cp3-bp-q'), ty = ov.querySelector('#cp3-bp-type'), sum = ov.querySelector('#cp3-bp-sum');
      const asSel = ov.querySelector('#cp3-bp-as'), permF = ov.querySelector('#cp3-bp-permf');
      const syncAs = () => { permF.style.display = asSel.value === 'perm' ? '' : 'none'; };
      asSel.addEventListener('change', syncAs);
      ov.querySelector('#cp3-bp-crop').addEventListener('change', e => {
        const ct = cropTypeRow(e.target.value);
        if (!_extra.standsMissing) asSel.value = ct?.is_permanent ? 'perm' : 'annual';
        if (ct?.permanent_kind && KINDS.includes(ct.permanent_kind)) ov.querySelector('#cp3-bp-kind').value = ct.permanent_kind;
        if (ct?.renew_years) ov.querySelector('#cp3-bp-renew').value = ct.renew_years;
        syncAs();
      });
      const rows = [...ov.querySelectorAll('.cp3-bp-row')];
      const recount = () => {
        const ch = [...ov.querySelectorAll('.cp3-bp-chk:checked')];
        const ha = ch.reduce((t, c) => t + (padHa(pads.find(p => p.name === c.value)) || 0), 0);
        sum.textContent = ch.length ? `${ch.length} paddock${ch.length === 1 ? '' : 's'} selected · ${ha.toLocaleString('en-AU', { maximumFractionDigits: 1 })} ha` : 'No paddocks selected';
      };
      const filter = () => {
        const t = (q.value || '').toLowerCase(), tp = ty?.value || '';
        rows.forEach(r => { const show = r.dataset.name.includes(t) && (!tp || r.dataset.type === tp); r.hidden = !show; r.style.display = show ? 'grid' : 'none'; });
      };
      q.addEventListener('input', filter); ty?.addEventListener('change', filter);
      ov.querySelector('#cp3-bp-all').addEventListener('click', () => { rows.filter(r => !r.hidden).forEach(r => { const c = r.querySelector('.cp3-bp-chk'); if (!c.disabled) c.checked = true; }); recount(); });
      ov.querySelector('#cp3-bp-none').addEventListener('click', () => { ov.querySelectorAll('.cp3-bp-chk').forEach(c => { c.checked = false; }); recount(); });
      ov.addEventListener('change', e => { if (e.target.classList.contains('cp3-bp-chk')) recount(); });
      recount();
    },
    onConfirm: async () => {
      const crop = overlay.querySelector('#cp3-bp-crop').value;
      const variety = overlay.querySelector('#cp3-bp-var').value.trim() || null;
      const names = [...overlay.querySelectorAll('.cp3-bp-chk:checked')].map(c => c.value);
      if (!crop) throw new Error('Choose a crop');
      if (!names.length) throw new Error('Tick at least one paddock');
      const farm = getActiveFarm(); const now = new Date().toISOString();
      if (overlay.querySelector('#cp3-bp-as').value === 'perm') {
        const g = id => overlay.querySelector(id);
        const kind = g('#cp3-bp-kind').value, est = g('#cp3-bp-est').value || today(), renew = num(g('#cp3-bp-renew').value);
        const stands = names.map(n => {
          const plans = (planBy[n] || []).filter(r => !r.aHa);
          const ha = plans.length && plans.every(r => !r.block) ? plans.reduce((t, r) => t + (r.pHa || 0), 0) || padHa(pads.find(p => p.name === n)) : padHa(pads.find(p => p.name === n));
          return { farm_id: farm?.id || farm, paddock_name: n, sub_block: null, commodity: crop, variety, kind, ha, established_on: est,
                   renew_years: renew ?? (cropTypeRow(crop)?.renew_years || null) };
        });
        await dbInsert('crop_stands', stands);
        await Promise.all(names.flatMap(n => (planBy[n] || []).filter(r => !r.aHa)).map(r => dbDelete('crop_plan_entries', r.id)));
        toast(`${crop} recorded as a permanent stand on ${names.length} paddock${names.length === 1 ? '' : 's'}`, 'success');
        await refreshStands(); return;
      }
      const existing = names.flatMap(n => (planBy[n] || []).filter(r => !r.aHa));
      const fresh = names.filter(n => !(planBy[n] || []).length).map(n => pads.find(p => p.name === n));
      await Promise.all(existing.map(r => dbUpdate('crop_plan_entries', r.id, { commodity: crop, ...(variety ? { variety } : {}), updated_at: now })));
      if (fresh.length) await dbInsert('crop_plan_entries', fresh.map(p => ({
        farm_id: farm?.id || farm, paddock_name: p.name, sub_block: null, season_label: `${_phase} ${season}`, season_type: _phase,
        commodity: crop, variety, planned_ha: padHa(p), status: 'budget', updated_at: now })));
      toast(`${crop} planned on ${names.length} paddock${names.length === 1 ? '' : 's'}`, 'success');
      await refresh();
    },
  });
}

// ── Bulk: assign crop ─────────────────────────────────────────────────────
function openBulkAssign(entries, pads) {
  const n = entries.length + pads.length; if (!n) return;
  const season = getActiveSeason();
  const { overlay } = openModal({
    title: `Assign crop to ${n} paddock${n === 1 ? '' : 's'}`,
    bodyHTML: `
      <div class="form-row">
        <div class="form-group"><label class="form-label">Crop *</label><select class="form-select" id="cp3-b-crop">${cropOptions('')}</select></div>
        <div class="form-group"><label class="form-label">Variety</label><input class="form-input" id="cp3-b-var" placeholder="Blank keeps each paddock's variety"></div>
      </div>
      <p style="font-size:12px;color:var(--hint);margin:0">${_phase} ${esc(season)}. ${pads.length ? `${pads.length} unplanned paddock${pads.length === 1 ? '' : 's'} will be added at full paddock area. ` : ''}${entries.length ? `${entries.length} planned entr${entries.length === 1 ? 'y keeps its' : 'ies keep their'} hectares.` : ''}</p>`,
    confirmLabel: 'Assign',
    onConfirm: async () => {
      const crop = overlay.querySelector('#cp3-b-crop').value; const variety = overlay.querySelector('#cp3-b-var').value.trim() || null;
      if (!crop) throw new Error('Choose a crop');
      const farm = getActiveFarm(); const now = new Date().toISOString();
      await Promise.all(entries.map(r => dbUpdate('crop_plan_entries', r.id, { commodity: crop, ...(variety ? { variety } : {}), updated_at: now })));
      if (pads.length) await dbInsert('crop_plan_entries', pads.map(p => ({
        farm_id: farm?.id || farm, paddock_name: p.name, sub_block: null, season_label: `${_phase} ${season}`, season_type: _phase,
        commodity: crop, variety, planned_ha: padHa(p), status: 'budget', updated_at: now })));
      _selected.clear(); toast(`${crop} assigned to ${n} paddock${n === 1 ? '' : 's'}`, 'success'); await refresh();
    },
  });
}

// ── Bulk: mark as permanent stand ─────────────────────────────────────────
function openBulkPermanent(entries, pads) {
  const n = entries.length + pads.length; if (!n) return;
  if (_extra.standsMissing) { toast('Run migration 038 first', 'error'); return; }
  const { overlay } = openModal({
    title: `Mark ${n} paddock${n === 1 ? '' : 's'} as a permanent stand`,
    bodyHTML: `
      <div class="form-row">
        <div class="form-group"><label class="form-label">Crop</label><select class="form-select" id="cp3-p-crop">${cropOptions('')}</select>
          <div style="font-size:11px;color:var(--hint);margin-top:3px">Blank uses each paddock's plan crop</div></div>
        <div class="form-group"><label class="form-label">Kind</label><select class="form-select" id="cp3-p-kind">${KINDS.map(k => `<option>${k}</option>`).join('')}</select></div>
      </div>
      <div class="form-row">
        <div class="form-group"><label class="form-label">Established</label><input class="form-input" id="cp3-p-est" type="date"><div style="font-size:11px;color:var(--hint);margin-top:3px">Blank uses the planted date, else today</div></div>
        <div class="form-group"><label class="form-label">Renew every (years)</label><input class="form-input" id="cp3-p-renew" type="number" min="0" step="1"></div>
      </div>
      <p style="font-size:12px;color:var(--hint);margin:0">Planned-only entries are replaced by the stand. Entries with planted area stay as this season's establishment planting.</p>`,
    confirmLabel: 'Create stands',
    onConfirm: async () => {
      const g = id => overlay.querySelector(id);
      const crop = g('#cp3-p-crop').value, kind = g('#cp3-p-kind').value, est = g('#cp3-p-est').value, renew = num(g('#cp3-p-renew').value);
      const farm = getActiveFarm(); const farmId = farm?.id || farm;
      const rows = [
        ...entries.map(r => ({ name: r.name, block: r.block, crop: crop || r.pCrop, variety: r.pVar, ha: r.aHa || r.pHa, est: est || r.aDate || today(), r })),
        ...pads.map(p => ({ name: p.name, block: null, crop, variety: null, ha: padHa(p), est: est || today() })),
      ];
      if (rows.some(x => !x.crop)) throw new Error('Choose a crop (some paddocks have no plan crop)');
      await dbInsert('crop_stands', rows.map(x => ({ farm_id: farmId, paddock_name: x.name, sub_block: x.block || null, commodity: x.crop, variety: x.variety || null,
        kind, ha: x.ha, established_on: x.est, renew_years: renew ?? (cropTypeRow(x.crop)?.renew_years || null) })));
      await Promise.all(rows.filter(x => x.r && !x.r.aHa).map(x => dbDelete('crop_plan_entries', x.r.id)));
      _selected.clear(); toast(`${rows.length} permanent stand${rows.length === 1 ? '' : 's'} created`, 'success');
      await refreshStands();
    },
  });
  overlay.querySelector('#cp3-p-crop').addEventListener('change', ev => {
    const ct = cropTypeRow(ev.target.value);
    if (ct?.permanent_kind) overlay.querySelector('#cp3-p-kind').value = ct.permanent_kind;
    if (ct?.renew_years) overlay.querySelector('#cp3-p-renew').value = ct.renew_years;
  });
}

// ── Paddock history ───────────────────────────────────────────────────────
function openHistory(name) {
  const p = _ctx.paddocks.find(x => x.name === name);
  const ents = _ctx.entries.filter(e => e.paddock_name === name)
    .sort((a, b) => seasonOf(b.season_label).localeCompare(seasonOf(a.season_label)) || phaseOf(b).localeCompare(phaseOf(a)));
  const stands = _extra.stands.filter(s => s.paddock_name === name).sort((a, b) => b.established_on.localeCompare(a.established_on));
  const td = (v, r) => `<td style="padding:7px 10px;border-top:1px solid var(--border-light);${r ? 'text-align:right' : ''}">${v}</td>`;
  const hd = (h, r) => `<th style="padding:7px 10px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:${r ? 'right' : 'left'}">${h}</th>`;
  openModal({
    title: `${esc(name)} — history`, wide: true, confirmLabel: 'Close', showCancel: false, onConfirm: async () => {},
    bodyHTML: `
      ${p ? `<p style="font-size:12px;color:var(--hint);margin:0 0 10px">${padHa(p) != null ? `Paddock area ${fHa(padHa(p))} ha` : ''}${p.type ? ' · ' + esc(p.type) : ''}</p>` : ''}
      ${stands.length ? `<div style="font-size:12px;font-weight:700;margin:0 0 6px">Permanent stands</div>
      <div style="overflow-x:auto;border:1px solid var(--border);border-radius:8px;margin-bottom:14px"><table style="width:100%;border-collapse:collapse;font-size:13px">
        <thead style="background:var(--page-bg)"><tr>${hd('Crop')}${hd('Kind')}${hd('ha', 1)}${hd('Established')}${hd('Ended')}${hd('Comment')}</tr></thead>
        <tbody>${stands.map(s => `<tr>${td(esc(s.commodity) + (s.variety ? ` · ${esc(s.variety)}` : ''))}${td(esc(s.kind || ''))}${td(fHa(num(s.ha)), 1)}${td(fDayY(s.established_on))}${td(s.ended_on ? `${s.end_type === 'renewed' ? 'Renewed' : 'Taken out'} ${fDayY(s.ended_on)}` : 'Standing')}${td(esc(s.end_comment || ''))}</tr>`).join('')}</tbody>
      </table></div>` : ''}
      ${ents.length ? `<div style="font-size:12px;font-weight:700;margin:0 0 6px">Seasons</div>
      <div style="overflow-x:auto;border:1px solid var(--border);border-radius:8px"><table style="width:100%;border-collapse:collapse;font-size:13px;min-width:600px">
        <thead style="background:var(--page-bg)"><tr>${hd('Season')}${hd('')}${hd('Block')}${hd('Plan')}${hd('Plan ha', 1)}${hd('Planted', 1)}${hd('Taken out', 1)}${hd('Effective', 1)}</tr></thead>
        <tbody>${ents.map(e => { const pl = num(e.planted_ha), out = num(e.area_loss_ha) || 0; return `<tr>${td(`<strong>${esc(seasonOf(e.season_label) || e.season_label)}</strong>`)}${td(phaseOf(e))}${td(esc(e.sub_block || '—'))}${td(esc(e.commodity || '—') + (e.variety ? ` · ${esc(e.variety)}` : ''))}${td(fHa(num(e.planned_ha)), 1)}${td(fHa(pl), 1)}${td(out ? fHa(out) : '—', 1)}${td(pl != null ? fHa(Math.max(0, pl - out)) : '—', 1)}</tr>`; }).join('')}</tbody>
      </table></div>` : (stands.length ? '' : `<p style="color:var(--hint)">${esc(name)} hasn't been in a crop plan yet.</p>`)}`,
  });
}

// ── CSV export ────────────────────────────────────────────────────────────
function exportCsv(D) {
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const pad = n => _ctx.paddocks.find(p => p.name === n);
  const lines = [['Section', 'Paddock', 'Block', 'Type', 'Area ha', 'Plan crop', 'Plan variety', 'Plan ha', 'Actual crop', 'Planted ha', 'Planted date', 'Taken out ha', 'Taken out date', 'Taken out comment', 'Effective ha', 'Status'].map(q).join(',')];
  [...D.annual, ...D.unplanned].forEach(r => lines.push([
    'Annual', r.name, r.block || '', pad(r.name)?.type || '', padHa(pad(r.name)) ?? '',
    r.pCrop || '', r.pVar || '', r.pHa ?? '', r.aCrop || '', r.aHa ?? '', r.aDate || '',
    r.aHa ? (r.out || '') : '', r.e?.area_out_date || '', r.e?.area_out_comment || '', r.eff ?? '', r.status].map(q).join(',')));
  lines.push('');
  lines.push(['Section', 'Paddock', 'Block', 'Crop', 'Variety', 'Kind', 'ha', 'Established', 'Renew every (yrs)', 'Ended', 'Status'].map(q).join(','));
  D.stands.forEach(s => lines.push(['Permanent', s.name, s.block || '', s.crop, s.variety || '', s.kind, s.ha ?? '', s.est, s.s.renew_years ?? '', s.s.ended_on || '', s.status].map(q).join(',')));
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const farm = getActiveFarm();
  a.download = `${(farm?.name || 'farm').replace(/[^A-Za-z0-9]+/g, '_')}_Crop_Plan_${getActiveSeason()}_${_phase}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Effective ha for reporting: planted − taken out (never below zero). */
export function effectiveHa(entry) {
  const pl = num(entry?.planted_ha);
  if (pl == null) return null;
  return Math.max(0, pl - (num(entry.area_loss_ha) || 0));
}
