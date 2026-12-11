// modules/stocktake/seed-journal.js
// Seed EOM (end-of-month) journal.
//
// Built from a FINALISED physical stocktake for the period. Two kinds of lines:
//   1. Seed used in planting   Dr Seed expense (per seed group)   Cr Seed inventory
//   2. Stocktake variance      loss: Dr Variance  Cr Inventory    gain: Dr Inventory  Cr Variance
//
// Valued at a per-variety $/kg rate. Default = weighted average of every costed
// inflow up to period end (deliveries with an invoice cost; opening stock at the
// variety's opening/unit cost). Every rate is editable before posting and the
// rates used are stored with the journal.
//
// Posting (to Xero as a draft, or marked as entered manually) also writes the
// variance adjustment movements to the stock ledger, dated period end, so the
// system quantity matches the count going into next month.
//
// Journals live in stock_journals (migration 037). Account codes are saved per
// farm in farms.settings.seedJournal.

import { dbSelect, dbInsert, dbUpdate, dbDelete, getSession, apiFetch } from '../../js/supabase-client.js?v=1794969436166';
import { canWrite } from '../../js/app-state.js?v=1794969436166';
import { toast, openModal } from '../../js/ui.js?v=1794969436166';
import { downloadJournalPdf } from './seed-journal-pdf.js?v=1794969436166';

const GROUPS = ['Cotton', 'Grass', 'Other'];
const esc  = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const r2   = n => Math.round((Number(n) || 0) * 100) / 100;
const fAud = n => (n == null || isNaN(n)) ? '—' : Number(n).toLocaleString('en-AU', { style: 'currency', currency: 'AUD', minimumFractionDigits: 2 });
const fKg  = n => (n == null || isNaN(n)) ? '—' : `${Number(n).toLocaleString('en-AU', { maximumFractionDigits: 1 })} kg`;
export const groupOf = item => {
  const g = (item?.subgroup || 'Other').replace(/\s+seed$/i, '').trim();
  return GROUPS.includes(g) ? g : 'Other';
};

// ── Pure calculations (exported for testing) ───────────────────────────────

/**
 * Opening stock $/kg. Uses attributes.opening_unit_cost; falls back to the
 * variety's unit cost only while no invoiced delivery exists (before the
 * first delivery, unit_cost IS the opening cost).
 */
export function openingCost(item, itemMoves, costByMovement) {
  const oc = parseFloat(item?.attributes?.opening_unit_cost);
  if (!isNaN(oc) && oc > 0) return oc;
  const hasCostedDelivery = itemMoves.some(m => costByMovement[m.id] != null);
  const uc = parseFloat(item?.attributes?.unit_cost);
  return !hasCostedDelivery && !isNaN(uc) && uc > 0 ? uc : null;
}

/**
 * Every inflow up to periodEnd with the cost the weighted average uses.
 * cost is null for inflows with no cost on file (they're left out of the average).
 */
export function rateInflows(item, itemMoves, costByMovement, periodEnd) {
  const out = [];
  const sorted = [...itemMoves].sort((a, b) => (a.occurred_on || '').localeCompare(b.occurred_on || ''));
  sorted.forEach((m, idx) => {
    if (periodEnd && m.occurred_on > periodEnd) return;
    const q = parseFloat(m.signed_qty) || 0;
    if (q <= 0) return;
    const isOpening = m.movement_type === 'adjustment' && (m.reason_code === 'opening_balance' || idx === 0);
    let cost = costByMovement[m.id];
    let source = cost != null ? 'Invoice cost' : null;
    if (cost == null && isOpening) {
      cost = openingCost(item, itemMoves, costByMovement);
      if (cost != null) source = 'Opening stock cost';
    }
    if (cost != null && isNaN(cost)) cost = null;
    out.push({
      date: m.occurred_on, type: isOpening ? 'Opening balance' : _typeLabel(m),
      ref: m.source_ref || '', kg: Math.round(q * 1000) / 1000,
      cost, value: cost != null ? r2(q * cost) : null, source: source || 'No cost on file',
    });
  });
  return out;
}

/** Weighted-average $/kg over costed inflows up to periodEnd. */
export function defaultRate(item, itemMoves, costByMovement, periodEnd) {
  let kg = 0, val = 0, n = 0;
  rateInflows(item, itemMoves, costByMovement, periodEnd).forEach(f => {
    if (f.cost == null) return;
    kg += f.kg; val += f.kg * f.cost; n++;
  });
  if (kg > 0) return { rate: Math.round((val / kg) * 10000) / 10000, basis: `Weighted avg · ${n} costed inflow${n === 1 ? '' : 's'}` };
  const uc = parseFloat(item.attributes?.unit_cost);
  if (uc) return { rate: uc, basis: 'Latest invoice cost' };
  return { rate: null, basis: 'No cost on file — enter a rate' };
}

function _typeLabel(m) {
  if (m.movement_type === 'adjustment' && m.reason_code === 'opening_balance') return 'Opening balance';
  return ({ delivery: 'Delivery', usage: 'Planting usage', adjustment: 'Adjustment', write_off: 'Write-off',
            transfer_in: 'Transfer in', transfer_out: 'Transfer out', sale: 'Sale' })[m.movement_type] || m.movement_type;
}
const _dayBefore = d => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };

/**
 * Full month workings for one variety — what the PDF shows.
 * sessionsById: planting_sessions by id; rowsBySession: planting_rows by session id.
 */
export function itemWorkings({ item, moves, costByMovement, periodStart, periodEnd, sessionsById = {}, rowsBySession = {}, count = null }) {
  const sorted = [...moves].sort((a, b) => (a.occurred_on || '').localeCompare(b.occurred_on || ''));
  const openKg = sorted.filter(m => m.occurred_on < periodStart).reduce((s, m) => s + (parseFloat(m.signed_qty) || 0), 0);
  const openRate = openKg > 0 ? defaultRate(item, moves, costByMovement, _dayBefore(periodStart)).rate : null;

  const inPeriod = sorted.filter(m => m.occurred_on >= periodStart && m.occurred_on <= periodEnd);
  const movements = inPeriod.map(m => {
    const q = parseFloat(m.signed_qty) || 0;
    const row = { date: m.occurred_on, type: _typeLabel(m), kg: Math.round(q * 1000) / 1000,
                  cost: costByMovement[m.id] ?? null, detail: m.note || '', ref: m.source_ref || '' };
    if (m.movement_type === 'delivery') {
      row.detail = [m.source_ref ? `Ref ${m.source_ref}` : '', m.note || ''].filter(Boolean).join(' · ');
    }
    if (m.movement_type === 'usage') {
      const ses = sessionsById[m.source_ref];
      const month = (m.occurred_on || '').slice(0, 7);
      const prs = (rowsBySession[m.source_ref] || []).filter(r => !r.row_date || r.row_date.slice(0, 7) === month);
      const ha = prs.reduce((s, r) => s + (parseFloat(r.hectares) || 0), 0);
      const dates = prs.map(r => r.row_date).filter(Boolean).sort();
      const kpb = parseFloat(m.kg_per_bag) || null;
      row.planting = {
        field: ses ? `${ses.field_name || ''}${ses.sub_block ? ' · ' + ses.sub_block : ''}` : '',
        variety: ses?.variety || '', commodity: ses?.commodity || '',
        first_date: dates[0] || null, last_date: dates[dates.length - 1] || null,
        ha: Math.round(ha * 100) / 100,
        bags: kpb ? Math.round((Math.abs(q) / kpb) * 100) / 100 : null, kg_per_bag: kpb,
        kg: Math.round(Math.abs(q) * 1000) / 1000,
        kg_per_ha: ha > 0 ? Math.round((Math.abs(q) / ha) * 100) / 100 : null,
      };
      row.detail = [row.planting.field, row.planting.variety].filter(Boolean).join(' · ') || 'Planting session';
    }
    return row;
  });

  const inKg  = movements.filter(r => r.kg > 0).reduce((s, r) => s + r.kg, 0);
  const outKg = movements.filter(r => r.kg < 0).reduce((s, r) => s - r.kg, 0);
  const closeKg = openKg + inKg - outKg;
  return {
    opening: { kg: Math.round(openKg * 1000) / 1000, rate: openRate, value: openRate != null ? r2(openKg * openRate) : null, as_at: _dayBefore(periodStart) },
    movements,
    in_kg: Math.round(inKg * 1000) / 1000,
    out_kg: Math.round(outKg * 1000) / 1000,
    closing_kg: Math.round(closeKg * 1000) / 1000,
    count_kg: count?.physical_qty != null ? parseFloat(count.physical_qty) : null,
    count_system_kg: count?.system_qty != null ? parseFloat(count.system_qty) : null,
    rate_inflows: rateInflows(item, moves, costByMovement, periodEnd),
  };
}

/**
 * Build the per-variety workings and the balanced journal.
 * rows: [{ item_id, name, group, used_kg, variance_kg, rate }]
 * acct: { inventory, variance, expense: { Cotton, Grass, Other } }
 */
export function buildJournal(rows, acct, label) {
  const itemLines = rows.map(r => {
    const rate = parseFloat(r.rate);
    const ok   = !isNaN(rate) && rate >= 0;
    return {
      ...r,
      rate:        ok ? rate : null,
      usage_value: ok ? r2(r.used_kg * rate) : null,
      variance_value: ok ? r2(r.variance_kg * rate) : null,   // +gain / −loss
    };
  });

  const lines = [];
  const usageByGroup = {};
  itemLines.forEach(l => { if (l.usage_value) usageByGroup[l.group] = r2((usageByGroup[l.group] || 0) + l.usage_value); });
  const usageTotal = r2(Object.values(usageByGroup).reduce((s, v) => s + v, 0));
  GROUPS.forEach(g => {
    if (!usageByGroup[g]) return;
    lines.push({ kind: 'usage', account_code: acct.expense?.[g] || '', description: `${g} seed used in planting — ${label}`, debit: usageByGroup[g], credit: 0 });
  });
  if (usageTotal) lines.push({ kind: 'usage', account_code: acct.inventory || '', description: `Seed used in planting — ${label}`, debit: 0, credit: usageTotal });

  const gains  = r2(itemLines.reduce((s, l) => s + (l.variance_value > 0 ? l.variance_value : 0), 0));
  const losses = r2(itemLines.reduce((s, l) => s + (l.variance_value < 0 ? -l.variance_value : 0), 0));
  if (losses) {
    lines.push({ kind: 'variance', account_code: acct.variance  || '', description: `Seed stocktake shortfall — ${label}`, debit: losses, credit: 0 });
    lines.push({ kind: 'variance', account_code: acct.inventory || '', description: `Seed stocktake shortfall — ${label}`, debit: 0, credit: losses });
  }
  if (gains) {
    lines.push({ kind: 'variance', account_code: acct.inventory || '', description: `Seed stocktake surplus — ${label}`, debit: gains, credit: 0 });
    lines.push({ kind: 'variance', account_code: acct.variance  || '', description: `Seed stocktake surplus — ${label}`, debit: 0, credit: gains });
  }

  const totalDebit  = r2(lines.reduce((s, l) => s + l.debit, 0));
  const totalCredit = r2(lines.reduce((s, l) => s + l.credit, 0));
  return { itemLines, lines, totalDebit, totalCredit, balanced: totalDebit === totalCredit };
}

/** Xero manual journal CSV import format. */
export function journalCsv(narration, journalDate, lines) {
  const [y, m, d] = journalDate.split('-');
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['*Narration','*Date','Description','*AccountCode','*TaxRate','*Amount','TrackingName1','TrackingOption1','TrackingName2','TrackingOption2'];
  const body = lines.filter(l => l.debit || l.credit).map(l => [
    q(narration), `${d}/${m}/${y}`, q(l.description), q(l.account_code), q('BAS Excluded'),
    r2(l.debit - l.credit).toFixed(2), '', '', '', '',
  ].join(','));
  return [head.join(','), ...body].join('\r\n');
}

// ── Screen ─────────────────────────────────────────────────────────────────

export async function openSeedJournal({ farm, items, period, session, onChange }) {
  if (!period) { toast('Select a stock period first', 'error'); return; }
  const periodYear  = new Date(period.period_start).getFullYear();
  const periodMonth = new Date(period.period_start).getMonth() + 1;
  const periodStart = period.period_start;
  const periodEnd   = period.period_end;
  const label       = new Date(period.period_start).toLocaleDateString('en-AU', { month: 'short', year: 'numeric' });
  const narration   = `Seed EOM journal — ${farm.name} — ${label}`;
  const itemIds     = items.map(i => i.id);

  let existing, movements, costs, counts, unallocated, farmRow, xeroAccounts = [];
  try {
    [existing, movements, costs, counts, unallocated, farmRow] = await Promise.all([
      dbSelect('stock_journals', `farm_id=eq.${farm.id}&category=eq.seed&period_year=eq.${periodYear}&period_month=eq.${periodMonth}&limit=1`),
      itemIds.length
        ? dbSelect('stock_movements', `farm_id=eq.${farm.id}&item_id=in.(${itemIds.join(',')})&select=id,item_id,location_id,movement_type,signed_qty,qty,unit,kg_per_bag,occurred_on,reason_code,source_ref,source_system,note&order=occurred_on.asc`)
        : [],
      dbSelect('delivery_costs', `farm_id=eq.${farm.id}&select=movement_id,unit_cost`).catch(() => []),
      session ? dbSelect('stocktake_counts', `session_id=eq.${session.id}&select=item_id,system_qty,physical_qty`) : [],
      dbSelect('stock_movements', `farm_id=eq.${farm.id}&movement_type=eq.usage&item_id=is.null&occurred_on=gte.${periodStart}&occurred_on=lte.${periodEnd}&select=id`).catch(() => []),
      dbSelect('farms', `id=eq.${farm.id}&select=settings`).catch(() => []),
    ]);
  } catch (e) {
    const missing = /stock_journals/.test(e.message || '');
    toast(missing ? 'EOM journals need migration 037 run in Supabase first' : 'Failed to load journal data: ' + e.message, 'error');
    return;
  }
  existing = existing?.[0] || null;
  const settings = farmRow?.[0]?.settings || farm.settings || {};
  const savedAcct = settings.seedJournal || {};
  const acct = {
    inventory: savedAcct.inventory || '',
    variance:  savedAcct.variance  || '',
    expense:   { Cotton: savedAcct.expense?.Cotton || '', Grass: savedAcct.expense?.Grass || '', Other: savedAcct.expense?.Other || '' },
  };

  try {
    const r = await apiFetch(`/api/xero-accounts?farm_id=${encodeURIComponent(farm.id)}`);
    const d = await r.json();
    if (d?.ok && Array.isArray(d.accounts)) xeroAccounts = d.accounts.filter(a => a.Status !== 'ARCHIVED' && a.Code);
  } catch { /* Xero not connected — free-text codes */ }
  const acctName = code => xeroAccounts.find(a => a.Code === code)?.Name || '';

  // ── Planting sessions behind this month's usage (for the PDF workings) ──
  const usageRefs = [...new Set(movements
    .filter(m => m.movement_type === 'usage' && m.source_ref && m.occurred_on >= periodStart && m.occurred_on <= periodEnd)
    .map(m => m.source_ref))];
  let sessionsById = {}, rowsBySession = {};
  if (usageRefs.length) {
    const [ses, prs] = await Promise.all([
      dbSelect('planting_sessions', `id=in.(${usageRefs.join(',')})&select=id,field_name,sub_block,commodity,variety`).catch(() => []),
      dbSelect('planting_rows', `session_id=in.(${usageRefs.join(',')})&select=session_id,row_date,hectares`).catch(() => []),
    ]);
    sessionsById = Object.fromEntries(ses.map(x => [x.id, x]));
    prs.forEach(r => { (rowsBySession[r.session_id] ||= []).push(r); });
  }

  // ── Per-variety rows ─────────────────────────────────────────────────────
  const costByMovement = Object.fromEntries((costs || []).map(c => [c.movement_id, parseFloat(c.unit_cost)]));
  const countByItem    = Object.fromEntries((counts || []).map(c => [c.item_id, c]));
  const workingsByItem = Object.fromEntries(items.map(item => [item.id, itemWorkings({
    item, moves: movements.filter(m => m.item_id === item.id), costByMovement,
    periodStart, periodEnd, sessionsById, rowsBySession, count: countByItem[item.id],
  })]));
  const savedRate      = Object.fromEntries((existing?.item_lines || []).map(l => [l.item_id, l.rate]));

  const rows = items.map(item => {
    const mv = movements.filter(m => m.item_id === item.id);
    const used = mv.filter(m => m.movement_type === 'usage' && m.occurred_on >= periodStart && m.occurred_on <= periodEnd)
                   .reduce((s, m) => s + Math.abs(parseFloat(m.signed_qty) || 0), 0);
    const c = countByItem[item.id];
    const variance = c && c.physical_qty != null ? (parseFloat(c.physical_qty) - parseFloat(c.system_qty || 0)) : 0;
    const def = defaultRate(item, mv, costByMovement, periodEnd);
    const lastLoc = [...mv].reverse().find(m => m.location_id)?.location_id || null;
    return {
      item_id: item.id, name: item.name, group: groupOf(item),
      used_kg: Math.round(used * 100) / 100,
      variance_kg: Math.round(variance * 100) / 100,
      rate: savedRate[item.id] ?? def.rate,
      default_rate: def.rate, default_basis: def.basis,
      basis: savedRate[item.id] != null && savedRate[item.id] !== def.rate ? 'Edited' : def.basis,
      location_id: lastLoc,
      detail: workingsByItem[item.id],
    };
  }).filter(r => r.used_kg || r.variance_kg);

  // Varieties with stock but nothing to journal — still listed in the PDF stock summary
  const summaryOnly = items
    .filter(item => !rows.some(r => r.item_id === item.id))
    .map(item => {
      const w = workingsByItem[item.id];
      if (!w.opening.kg && !w.movements.length && !w.closing_kg) return null;
      return { item_id: item.id, name: item.name, group: groupOf(item), used_kg: 0, variance_kg: 0,
               rate: null, usage_value: null, variance_value: null, summary_only: true,
               closing_rate: defaultRate(item, movements.filter(m => m.item_id === item.id), costByMovement, periodEnd).rate,
               detail: w };
    }).filter(Boolean);

  const posted   = existing?.status === 'posted';
  const editable = canWrite() && !posted;

  // ── Markup ───────────────────────────────────────────────────────────────
  const acctField = (key, labelTxt, value) => {
    const opts = xeroAccounts.map(a => `<option value="${esc(a.Code)}" ${a.Code === value ? 'selected' : ''}>${esc(a.Code)} — ${esc(a.Name)}</option>`).join('');
    const ctl = xeroAccounts.length
      ? `<select class="form-select sj-acct" data-key="${key}" ${editable ? '' : 'disabled'} style="font-size:12px"><option value="">Select account…</option>${opts}${value && !xeroAccounts.some(a => a.Code === value) ? `<option value="${esc(value)}" selected>${esc(value)}</option>` : ''}</select>`
      : `<input class="form-input sj-acct" data-key="${key}" value="${esc(value)}" placeholder="Xero account code" ${editable ? '' : 'disabled'} style="font-size:12px">`;
    return `<label style="display:flex;flex-direction:column;gap:4px;font-size:11px;font-weight:600;color:var(--hint);text-transform:uppercase;letter-spacing:.05em">${labelTxt}${ctl}</label>`;
  };
  const usedGroups = new Set(rows.filter(r => r.used_kg).map(r => r.group));

  const th = (t, right) => `<th style="padding:7px 10px;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--hint);text-align:${right ? 'right' : 'left'};white-space:nowrap">${t}</th>`;

  const body = `
    <div id="sj-root" style="display:flex;flex-direction:column;gap:16px">
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;font-size:12px;color:var(--hint)">
        <span><strong style="color:var(--ink)">${esc(label)}</strong> · journal date ${new Date(periodEnd).toLocaleDateString('en-AU')}</span>
        <span>· count finalised ${session?.finalised_at ? new Date(session.finalised_at).toLocaleDateString('en-AU') : '—'}</span>
        ${posted ? `<span class="badge badge-success" style="margin-left:auto">Posted ${existing.posted_via === 'xero' ? 'to Xero (draft)' : 'manually'} · ${new Date(existing.posted_at).toLocaleDateString('en-AU')}</span>`
                 : existing ? `<span class="badge badge-warning" style="margin-left:auto">Draft saved</span>` : ''}
      </div>

      ${unallocated?.length && !posted ? `
        <div style="border:1px solid #d97706;background:#fffbeb;border-radius:8px;padding:10px 12px;font-size:12px;color:#92400e">
          ⚠ ${unallocated.length} planting usage${unallocated.length === 1 ? '' : 's'} this month ${unallocated.length === 1 ? 'is' : 'are'} not yet allocated to a seed variety, so ${unallocated.length === 1 ? 'it is' : 'they are'} <strong>not</strong> in this journal. Allocate them on the seed page first.
        </div>` : ''}

      <div>
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-mid);margin-bottom:8px">Xero accounts</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
          ${acctField('inventory', 'Seed inventory (balance sheet)', acct.inventory)}
          ${GROUPS.filter(g => usedGroups.has(g) || acct.expense[g]).map(g => acctField('expense.' + g, `${g} seed expense`, acct.expense[g])).join('')}
          ${acctField('variance', 'Stocktake variance', acct.variance)}
        </div>
        ${xeroAccounts.length ? '' : `<div style="font-size:11px;color:var(--hint);margin-top:6px">Xero isn't connected for this farm, so type the account codes. They're saved as this farm's defaults.</div>`}
      </div>

      <div>
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-mid);margin-bottom:8px">Workings by variety</div>
        ${rows.length ? `
        <div style="overflow-x:auto;border:1px solid var(--border);border-radius:8px">
          <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:720px">
            <thead style="background:var(--page-bg)"><tr>${th('Variety')}${th('Group')}${th('Used', 1)}${th('Count variance', 1)}${th('Rate $/kg', 1)}${th('Usage $', 1)}${th('Variance $', 1)}</tr></thead>
            <tbody>
              ${rows.map(r => `
                <tr style="border-top:1px solid var(--border-light)" data-item="${r.item_id}">
                  <td style="padding:7px 10px;font-weight:500;color:var(--ink)">${esc(r.name)}</td>
                  <td style="padding:7px 10px;color:var(--hint)">${r.group}</td>
                  <td style="padding:7px 10px;text-align:right">${r.used_kg ? fKg(r.used_kg) : '—'}</td>
                  <td style="padding:7px 10px;text-align:right;color:${r.variance_kg < 0 ? 'var(--red)' : r.variance_kg > 0 ? 'var(--blue)' : 'inherit'}">${r.variance_kg ? (r.variance_kg > 0 ? '+' : '−') + fKg(Math.abs(r.variance_kg)) : '—'}</td>
                  <td style="padding:5px 10px;text-align:right">
                    <input class="form-input sj-rate" data-item="${r.item_id}" type="number" min="0" step="0.01" value="${r.rate ?? ''}" ${editable ? '' : 'disabled'}
                      style="width:90px;font-size:12px;text-align:right;padding:3px 6px${r.rate == null ? ';border-color:var(--red)' : ''}">
                    <div class="sj-basis" style="font-size:10px;color:var(--hint);margin-top:2px">${esc(r.basis)}</div>
                  </td>
                  <td class="sj-uval" style="padding:7px 10px;text-align:right;font-weight:600"></td>
                  <td class="sj-vval" style="padding:7px 10px;text-align:right;font-weight:600"></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : `<div style="padding:16px;border:1px dashed var(--border);border-radius:8px;text-align:center;color:var(--hint);font-size:13px">No seed used and no count variances this month. There's nothing to journal.</div>`}
      </div>

      <div>
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-mid);margin-bottom:8px">Journal</div>
        <div id="sj-journal"></div>
      </div>

      <div id="sj-actions" style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;border-top:1px solid var(--border);padding-top:12px">
        <button class="btn btn-secondary btn-sm" id="sj-pdf">⬇ PDF report</button>
        <button class="btn btn-secondary btn-sm" id="sj-csv">⬇ Export CSV for Xero</button>
        ${editable ? `
          <button class="btn btn-secondary btn-sm" id="sj-save">Save draft</button>
          <button class="btn btn-secondary btn-sm" id="sj-manual">Mark as entered in Xero</button>
          <button class="btn btn-primary btn-sm" id="sj-push">Push to Xero as draft →</button>` : ''}
      </div>
    </div>`;

  const { overlay, close } = openModal({ title: '📄 Seed EOM Journal', bodyHTML: body, wide: true });
  const root = overlay.querySelector('#sj-root');

  // ── Live recompute ──────────────────────────────────────────────────────
  let current = null;
  const readAcct = () => {
    root.querySelectorAll('.sj-acct').forEach(el => {
      const k = el.dataset.key, v = el.value.trim();
      if (k.startsWith('expense.')) acct.expense[k.slice(8)] = v; else acct[k] = v;
    });
  };
  const recompute = () => {
    readAcct();
    root.querySelectorAll('.sj-rate').forEach(el => {
      const r = rows.find(x => x.item_id === el.dataset.item);
      if (!r) return;
      r.rate = el.value === '' ? null : parseFloat(el.value);
      const b = el.parentElement.querySelector('.sj-basis');
      if (b && editable) b.textContent = r.rate === r.default_rate ? defaultRateBasis(r) : (r.rate == null ? 'Enter a rate' : 'Edited');
      el.style.borderColor = r.rate == null ? 'var(--red)' : '';
    });
    current = posted
      ? { itemLines: existing.item_lines, lines: existing.journal_lines, totalDebit: Number(existing.total_debit), totalCredit: Number(existing.total_debit), balanced: true }
      : buildJournal(rows, acct, label);
    current.itemLines.forEach(l => {
      const tr = root.querySelector(`tr[data-item="${l.item_id}"]`);
      if (!tr) return;
      tr.querySelector('.sj-uval').textContent = l.used_kg ? fAud(l.usage_value) : '—';
      const vv = tr.querySelector('.sj-vval');
      vv.textContent = l.variance_kg ? fAud(l.variance_value) : '—';
      vv.style.color = l.variance_value < 0 ? 'var(--red)' : '';
    });
    const jl = current.lines;
    root.querySelector('#sj-journal').innerHTML = jl.length ? `
      <div style="overflow-x:auto;border:1px solid var(--border);border-radius:8px">
        <table style="width:100%;border-collapse:collapse;font-size:12px;min-width:620px">
          <thead style="background:var(--page-bg)"><tr>${th('Account')}${th('Description')}${th('Debit', 1)}${th('Credit', 1)}</tr></thead>
          <tbody>
            ${jl.map(l => `
              <tr style="border-top:1px solid var(--border-light)">
                <td style="padding:7px 10px;white-space:nowrap">${l.account_code ? `<strong>${esc(l.account_code)}</strong> <span style="color:var(--hint)">${esc(l.account_name || acctName(l.account_code))}</span>` : `<span style="color:var(--red)">Account not set</span>`}</td>
                <td style="padding:7px 10px;color:var(--ink-mid)">${esc(l.description)}</td>
                <td style="padding:7px 10px;text-align:right">${l.debit ? fAud(l.debit) : ''}</td>
                <td style="padding:7px 10px;text-align:right">${l.credit ? fAud(l.credit) : ''}</td>
              </tr>`).join('')}
            <tr style="border-top:2px solid var(--ink);font-weight:700">
              <td style="padding:8px 10px" colspan="2">Total ${current.balanced ? '<span style="color:var(--green);font-weight:600;font-size:11px">✓ balances</span>' : '<span style="color:var(--red);font-size:11px">does not balance</span>'}</td>
              <td style="padding:8px 10px;text-align:right">${fAud(current.totalDebit)}</td>
              <td style="padding:8px 10px;text-align:right">${fAud(current.totalCredit)}</td>
            </tr>
          </tbody>
        </table>
      </div>` : `<div style="font-size:12px;color:var(--hint)">No journal lines.</div>`;
  };
  const defaultRateBasis = r => {
    const it = items.find(i => i.id === r.item_id);
    return defaultRate(it, movements.filter(m => m.item_id === r.item_id), costByMovement, periodEnd).basis;
  };
  root.addEventListener('input', e => { if (e.target.matches('.sj-rate')) recompute(); });
  root.addEventListener('change', e => { if (e.target.matches('.sj-acct')) recompute(); });
  recompute();

  // ── Validation / persistence ────────────────────────────────────────────
  const problems = () => {
    const p = [];
    if (!current.lines.length) p.push('There are no journal lines.');
    if (rows.some(r => r.rate == null)) p.push('Every variety needs a $/kg rate.');
    if (current.lines.some(l => !l.account_code)) p.push('Every journal line needs a Xero account.');
    if (!current.balanced) p.push('The journal does not balance.');
    return p;
  };

  const saveDraft = async () => {
    readAcct();
    const userId = getSession()?.user?.id || null;
    // Farm default accounts
    const newSettings = { ...settings, seedJournal: { inventory: acct.inventory, variance: acct.variance, expense: { ...acct.expense } } };
    await dbUpdate('farms', farm.id, { settings: newSettings });
    farm.settings = newSettings;

    const payload = {
      farm_id: farm.id, category: 'seed', period_year: periodYear, period_month: periodMonth,
      period_id: period.id || null, stocktake_session_id: session?.id || null,
      journal_date: periodEnd, narration,
      item_lines: [
        ...current.itemLines.map(({ item_id, name, group, used_kg, variance_kg, rate, usage_value, variance_value, location_id, default_rate, default_basis, detail }) =>
          ({ item_id, name, group, used_kg, variance_kg, rate, usage_value, variance_value, location_id,
             default_rate, rate_basis: rate === default_rate ? default_basis : 'Edited before posting', detail })),
        ...summaryOnly,
      ],
      journal_lines: current.lines.map(l => ({ ...l, account_name: acctName(l.account_code) || l.account_name || '' })),
      total_debit: current.totalDebit,
    };
    if (existing) {
      await dbUpdate('stock_journals', existing.id, payload);
      existing = { ...existing, ...payload };
    } else {
      existing = await dbInsert('stock_journals', { ...payload, created_by: userId });
    }
    return existing;
  };

  // Variance adjustments so the ledger matches the count. Returns inserted ids.
  const writeAdjustments = async () => {
    const ids = [];
    try {
      for (const l of current.itemLines) {
        if (!l.variance_kg) continue;
        const mv = await dbInsert('stock_movements', {
          farm_id: farm.id, item_id: l.item_id, location_id: l.location_id || null,
          movement_type: 'adjustment', direction: l.variance_kg > 0 ? 1 : -1,
          qty: Math.abs(l.variance_kg), unit: 'kg', occurred_on: periodEnd,
          reason_code: 'other', source_ref: existing.id,
          note: `Stocktake variance — seed EOM journal ${label}`,
        });
        if (mv?.id) ids.push(mv.id);
      }
    } catch (e) {
      await removeAdjustments(ids);
      throw new Error('Could not write the stock adjustments: ' + e.message);
    }
    return ids;
  };
  const removeAdjustments = async ids => { for (const id of ids) await dbDelete('stock_movements', id).catch(() => {}); };

  const busy = (on) => root.querySelectorAll('#sj-actions button').forEach(b => { b.disabled = on; });

  // PDF of the journal and its workings. Posted journals use exactly what was saved.
  const makePdf = async (journalRow) => {
    const j = journalRow || existing;
    const isPosted = j?.status === 'posted';
    let itemLinesForPdf = isPosted || (j && j.item_lines?.length && !editable)
      ? (j.item_lines || [])
      : [
          ...current.itemLines.map(l => ({ ...l, rate_basis: l.rate === l.default_rate ? l.default_basis : 'Edited' })),
          ...summaryOnly,
        ];

    // Journals saved before workings were stored have no detail: rebuild it from
    // the stock records, leaving out the variance adjustments the posting wrote.
    let recalculatedAt = null;
    if (itemLinesForPdf.some(l => !l.detail)) {
      const excl = new Set(j?.adjustment_movement_ids || []);
      const keep = m => !excl.has(m.id) && !(j && m.movement_type === 'adjustment' && m.source_ref === j.id);
      const movesFor = item => movements.filter(m => m.item_id === item.id && keep(m));
      const wFor = item => itemWorkings({ item, moves: movesFor(item), costByMovement,
        periodStart, periodEnd, sessionsById, rowsBySession, count: countByItem[item.id] });
      const saved = new Set(itemLinesForPdf.map(l => l.item_id));
      itemLinesForPdf = itemLinesForPdf.map(l => {
        if (l.detail) return l;
        const it = items.find(i => i.id === l.item_id);
        if (!it) return l;
        const def = defaultRate(it, movesFor(it), costByMovement, periodEnd);
        return { ...l, detail: wFor(it), default_rate: l.default_rate ?? def.rate,
                 rate_basis: l.rate_basis || (l.rate === def.rate ? def.basis : 'Edited before posting') };
      });
      items.filter(it => !saved.has(it.id)).forEach(it => {
        const w = wFor(it);
        if (!w.opening.kg && !w.movements.length && !w.closing_kg) return;
        itemLinesForPdf.push({ item_id: it.id, name: it.name, group: groupOf(it), used_kg: 0, variance_kg: 0,
          rate: null, summary_only: true, closing_rate: defaultRate(it, movesFor(it), costByMovement, periodEnd).rate, detail: w });
      });
      recalculatedAt = new Date().toISOString();
    }
    // Names for the people involved (user_profiles.full_name; email for the current user as fallback)
    const me = getSession()?.user;
    const ids = [...new Set([j?.posted_by, j?.created_by, session?.finalised_by].filter(Boolean))];
    const profiles = ids.length
      ? await dbSelect('user_profiles', `id=in.(${ids.join(',')})&select=id,full_name`).catch(() => [])
      : [];
    const nameOf = id => {
      if (!id) return '';
      const p = profiles.find(x => x.id === id);
      return p?.full_name || (id === me?.id ? me?.email : '') || 'Unknown user';
    };
    const linesForPdf = isPosted ? (j.journal_lines || [])
      : current.lines.map(l => ({ ...l, account_name: acctName(l.account_code) || l.account_name || '' }));
    await downloadJournalPdf({
      farmName: farm.name, farmId: farm.id, label, periodStart, periodEnd, narration,
      journalDate: periodEnd,
      status: isPosted ? 'posted' : 'draft',
      postedVia: j?.posted_via || null, postedAt: j?.posted_at || null, xeroId: j?.xero_journal_id || null,
      countFinalisedAt: session?.finalised_at || null,
      recalculatedAt,
      countFinalisedBy: nameOf(session?.finalised_by),
      postedBy:   isPosted ? nameOf(j?.posted_by) : '',
      draftedBy:  nameOf(j?.created_by),
      preparedBy: nameOf(me?.id) || me?.email || '',
      lines: linesForPdf,
      items: itemLinesForPdf,
      fileName: `${farm.name.replace(/[^A-Za-z0-9]+/g, '_')}_Seed_EOM_${periodYear}-${String(periodMonth).padStart(2, '0')}${isPosted ? '' : '_DRAFT'}.pdf`,
    });
  };
  const pdfAfterPost = async () => {
    try {
      const fresh = await dbSelect('stock_journals', `id=eq.${existing.id}&limit=1`);
      await makePdf(fresh[0] || existing);
    } catch (e) { toast('Journal posted, but the PDF failed: ' + e.message + '. Reopen the journal and click PDF report.', 'error'); }
  };

  root.querySelector('#sj-pdf')?.addEventListener('click', async () => {
    busy(true);
    try { await makePdf(); } catch (e) { toast('PDF failed: ' + e.message, 'error'); }
    busy(false);
  });

  root.querySelector('#sj-csv')?.addEventListener('click', () => {
    const csv  = journalCsv(narration, periodEnd, current.lines);
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${farm.id}_seed_EOM_${periodYear}-${String(periodMonth).padStart(2, '0')}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  root.querySelector('#sj-save')?.addEventListener('click', async () => {
    busy(true);
    try { await saveDraft(); toast('Draft journal saved', 'success'); onChange?.(); }
    catch (e) { toast('Save failed: ' + e.message, 'error'); }
    busy(false);
  });

  root.querySelector('#sj-manual')?.addEventListener('click', async () => {
    const p = problems(); if (p.length) { toast(p.join(' '), 'error'); return; }
    const varLines = current.itemLines.filter(l => l.variance_kg).length;
    if (!confirm(`Mark this journal as entered in Xero?\n\nIt will be locked${varLines ? `, and ${varLines} stock adjustment${varLines === 1 ? '' : 's'} will be written so the system quantities match the count` : ''}.`)) return;
    busy(true);
    let ids = [];
    try {
      await saveDraft();
      ids = await writeAdjustments();
      await dbUpdate('stock_journals', existing.id, {
        status: 'posted', posted_via: 'manual', posted_at: new Date().toISOString(),
        posted_by: getSession()?.user?.id || null, adjustment_movement_ids: ids,
      });
      toast('Journal locked as posted — downloading PDF', 'success');
      await pdfAfterPost();
      close(); onChange?.();
    } catch (e) {
      await removeAdjustments(ids);
      toast(e.message, 'error'); busy(false);
    }
  });

  root.querySelector('#sj-push')?.addEventListener('click', async () => {
    const p = problems(); if (p.length) { toast(p.join(' '), 'error'); return; }
    busy(true);
    let ids = [];
    try {
      await saveDraft();
      ids = await writeAdjustments();
      if (ids.length) await dbUpdate('stock_journals', existing.id, { adjustment_movement_ids: ids });
      const res = await apiFetch('/api/xero-push-journal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ journal_id: existing.id, user_id: getSession()?.user?.id || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Push failed (${res.status})`);
      toast('Journal sent to Xero as a draft — downloading PDF', 'success');
      await pdfAfterPost();
      close(); onChange?.();
    } catch (e) {
      if (ids.length) {
        await removeAdjustments(ids);
        await dbUpdate('stock_journals', existing.id, { adjustment_movement_ids: [] }).catch(() => {});
      }
      toast(e.message, 'error'); busy(false);
    }
  });
}
