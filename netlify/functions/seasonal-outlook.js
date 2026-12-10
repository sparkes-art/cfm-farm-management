// netlify/functions/seasonal-outlook.js
// ECMWF SEAS5 seasonal outlook for one location, via Open-Meteo, fetched on demand when the
// Monthly Report is built. Returns, for the three calendar months starting `start` (YYYY-MM):
//   rain:  % chance the 3-month rainfall is above the model's climate average
//   temp:  % chance the 3-month average temperature is above the model's climate average
// Method: the monthly ensemble-mean forecast and its anomaly against the model's own climate
// (bias-free) set the centre; the 51 ensemble members' daily values give the spread around it.
// GET /.netlify/functions/seasonal-outlook?lat=-13.8&lon=131.2&start=2026-12

const API = 'https://seasonal-api.open-meteo.com/v1/seasonal';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=21600' } });

export default async function handler(req) {
  const u = new URL(req.url);
  const lat = parseFloat(u.searchParams.get('lat')), lon = parseFloat(u.searchParams.get('lon'));
  if (isNaN(lat) || isNaN(lon)) return json({ ok: false, error: 'lat and lon are required' }, 400);
  const now = new Date();
  const start = /^\d{4}-\d{2}$/.test(u.searchParams.get('start') || '') ? u.searchParams.get('start')
    : `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const months = [0, 1, 2].map(i => { const d = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7) - 1 + i, 1)); return d.toISOString().slice(0, 7); });
  const periodEnd = new Date(Date.UTC(+months[2].slice(0, 4), +months[2].slice(5, 7), 0)).toISOString().slice(0, 10);
  const days = Math.min(215, Math.max(1, Math.ceil((new Date(periodEnd) - now) / 864e5) + 1));
  const q = `latitude=${lat}&longitude=${lon}&models=ecmwf_seas5`;
  try {
    const [mr, dr] = await Promise.all([
      fetch(`${API}?${q}&monthly=precipitation_mean,precipitation_anomaly,temperature_2m_mean,temperature_2m_anomaly`),
      fetch(`${API}?${q}&daily=precipitation_sum,temperature_2m_mean&forecast_days=${days}`),
    ]);
    const M = await mr.json(), D = await dr.json();
    if (M.error || D.error) throw new Error(M.reason || D.reason || 'Open-Meteo error');

    // Centre: monthly ensemble-mean forecast vs the model's own climate, summed over the period
    const idx = months.map(m => (M.monthly?.time || []).findIndex(t => t.startsWith(m)));
    if (idx.some(i => i < 0)) throw new Error(`Forecast doesn't cover ${months.join(', ')} yet`);
    const pick = k => idx.map(i => M.monthly[k][i]);
    const rainFc = pick('precipitation_mean').reduce((a, b) => a + b, 0);
    const rainClim = idx.reduce((t, i) => t + M.monthly.precipitation_mean[i] - M.monthly.precipitation_anomaly[i], 0);
    const tAnom = pick('temperature_2m_anomaly').reduce((a, b) => a + b, 0) / 3;

    // Spread: each member's departure from the ensemble mean over the forecast days inside the period
    const inP = (D.daily?.time || []).map((t, i) => (t >= `${months[0]}-01` && t <= periodEnd) ? i : -1).filter(i => i >= 0);
    const members = k => Object.keys(D.daily).filter(x => x === k || x.startsWith(k + '_member'));
    const rainM = members('precipitation_sum').map(k => inP.reduce((t, i) => t + (D.daily[k][i] || 0), 0));
    const tempM = members('temperature_2m_mean').map(k => inP.reduce((t, i) => t + (D.daily[k][i] ?? 0), 0) / Math.max(1, inP.length));
    const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
    if (rainM.length < 10 || !inP.length) throw new Error('Not enough ensemble members returned');
    const rMean = mean(rainM), tMean = mean(tempM);
    // Rainfall spreads in proportion (it can't go below zero); temperature spreads additively
    const rainRuns = rainM.map(v => rMean > 0 ? rainFc * v / rMean : rainFc);
    const tempRuns = tempM.map(v => tAnom + (v - tMean));
    const pct = a => Math.round(100 * a.filter(Boolean).length / a.length);

    return json({
      ok: true, source: 'ECMWF SEAS5 via Open-Meteo',
      period: `${MON[+months[0].slice(5) - 1]} to ${MON[+months[2].slice(5) - 1]}`, months,
      rain: pct(rainRuns.map(v => v > rainClim)), temp: pct(tempRuns.map(v => v > 0)),
      rainForecastMm: Math.round(rainFc), rainClimateMm: Math.round(rainClim), tempAnomalyC: Math.round(tAnom * 10) / 10,
      members: rainM.length, fetchedAt: now.toISOString(), gridLat: D.latitude, gridLon: D.longitude,
    });
  } catch (e) {
    return json({ ok: false, error: e.message }, 502);
  }
}
