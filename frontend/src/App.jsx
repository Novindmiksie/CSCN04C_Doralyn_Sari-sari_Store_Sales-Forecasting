import { useEffect, useMemo, useState } from 'react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000').replace(/\/$/, '');
const MAX_RECORDS = 5000;
const COLORS = { Low: '#e45858', Medium: '#e5b735', High: '#31a66c' };
const RANGE_COLOR = '#4338ca';

function StorefrontLogo() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 10v9h16v-9M3 10l2-6h14l2 6"/><path d="M3 10a2.5 2.5 0 0 0 5 0 2.5 2.5 0 0 0 5 0 2.5 2.5 0 0 0 5 0 2 2 0 0 0 3 0M9 19v-5h6v5"/></svg>;
}

function SlidersIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h7m4 0h5M4 17h3m4 0h9M11 4v6m-4 4v6"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>;
}

function DashboardIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 18h6M14 15h6"/></svg>;
}

function CalendarIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="4" y="6" width="16" height="14" rx="2"/><path d="M8 3v6m8-6v6M4 10h16m-12 4h2m3 0h2m-7 3h2"/></svg>;
}

function localDateString(date = new Date()) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}
function money(value) {
  return new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', maximumFractionDigits: 0 }).format(Number(value) || 0);
}
async function readResponse(response) {
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok) {
    const detail = body?.detail || body?.error || `Request failed (${response.status}).`;
    throw new Error(Array.isArray(detail) ? detail.map((item) => item.msg).join(' ') : detail);
  }
  return body;
}
function salesLevel(value, low, high) {
  if (value <= low) return 'Low';
  if (value >= high) return 'High';
  return 'Medium';
}
function automaticThresholds(records) {
  const values = records.map((r) => r.total_sales_php).filter(Number.isFinite).sort((a, b) => a - b);
  if (!values.length) return { low: 0, high: Number.MAX_SAFE_INTEGER };
  const quantile = (fraction) => {
    const position = (values.length - 1) * fraction;
    const lower = Math.floor(position); const upper = Math.ceil(position);
    return values[lower] + (values[upper] - values[lower]) * (position - lower);
  };
  return { low: quantile(0.33), high: quantile(0.66) };
}
function smoothPath(points, tension = 0.38) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  return points.reduce((path, point, index) => {
    if (index === 0) return `M ${point.x} ${point.y}`;
    const previous = points[index - 1];
    const before = points[index - 2] || previous;
    const after = points[index + 1] || point;
    const dx = (point.x - before.x) * tension / 6;
    const ex = (after.x - previous.x) * tension / 6;
    const dy = (point.y - before.y) * tension / 6;
    const ey = (after.y - previous.y) * tension / 6;
    return `${path} C ${previous.x + dx} ${previous.y + dy}, ${point.x - ex} ${point.y - ey}, ${point.x} ${point.y}`;
  }, '');
}
function smoothSegments(points, categories, tension = 0.38) {
  return points.slice(1).map((point, index) => {
    const previous = points[index];
    const before = points[index - 1] || previous;
    const after = points[index + 2] || point;
    const dx = (point.x - before.x) * tension / 6;
    const ex = (after.x - previous.x) * tension / 6;
    const dy = (point.y - before.y) * tension / 6;
    const ey = (after.y - previous.y) * tension / 6;
    return {
      d: `M ${previous.x} ${previous.y} C ${previous.x + dx} ${previous.y + dy}, ${point.x - ex} ${point.y - ey}, ${point.x} ${point.y}`,
      color: COLORS[categories[index + 1]],
      category: categories[index + 1].toLowerCase(),
      start: previous,
      end: point,
    };
  });
}
function Chart({ records, forecast, thresholds }) {
  const [activeIndex, setActiveIndex] = useState(null);
  const chart = useMemo(() => {
    const actual = [...records].slice(-30).map((row) => ({ date: row.Date, value: row.total_sales_php, type: 'actual', category: salesLevel(row.total_sales_php, thresholds.low, thresholds.high) }));
    const future = (forecast?.predictions || []).map((row) => ({ ...row, value: row.predicted_total_sales_php, type: 'forecast' }));
    const points = [...actual, ...future];
    if (!points.length) return null;
    const values = points.flatMap((p) => [p.value, p.lower_total_sales_php ?? p.value, p.upper_total_sales_php ?? p.value]);
    const lo = Math.max(0, Math.min(...values) * 0.88);
    const hi = Math.max(...values, lo + 1) * 1.12;
    const x = (i) => 88 + (i / Math.max(1, points.length - 1)) * 880;
    const y = (v) => 350 - ((v - lo) / Math.max(1, hi - lo)) * 300;
    const historyPoints = actual.map((p, i) => ({ x: x(i), y: y(p.value) }));
    const weekStarts = points.map((point) => {
      const date = new Date(`${point.date}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
      return date.toISOString().slice(0, 10);
    });
    const weekBreaks = weekStarts.flatMap((week, i) => i > 0 && week !== weekStarts[i - 1] ? [(x(i - 1) + x(i)) / 2] : []);
    const historyPath = smoothPath(historyPoints);
    const historySegments = smoothSegments(historyPoints, actual.map((p) => p.category));
    const forecastPoints = future.map((p, i) => ({ x: x(actual.length + i), y: y(p.value) }));
    const bridgedForecastPoints = actual.length ? [{ x: x(actual.length - 1), y: y(actual.at(-1).value) }, ...forecastPoints] : forecastPoints;
    const forecastCategories = actual.length ? [actual.at(-1).category, ...future.map((p) => p.category)] : future.map((p) => p.category);
    const forecastSegments = smoothSegments(bridgedForecastPoints, forecastCategories);
    const intervalUpper = future.length ? [{ x: x(actual.length - 1), y: y(actual.at(-1)?.value ?? future[0].value) }, ...future.map((p, i) => ({ x: x(actual.length + i), y: y(p.upper_total_sales_php ?? p.value) }))] : [];
    const intervalLower = future.length ? [...future.map((p, i) => ({ x: x(actual.length + i), y: y(p.lower_total_sales_php ?? p.value) })).reverse(), { x: x(actual.length - 1), y: y(actual.at(-1)?.value ?? future[0].value) }] : [];
    const lowerPath = smoothPath(intervalLower).replace(/^M [^ ]+ [^ ]+/, '');
    const intervalArea = future.length ? `${smoothPath(intervalUpper)} L ${intervalLower[0].x} ${intervalLower[0].y} ${lowerPath} Z` : '';
    const upperPath = smoothPath(intervalUpper);
    const lowerBoundary = smoothPath([...intervalLower].reverse());
    const tickIndexes = Array.from({ length: Math.min(7, points.length) }, (_, i) => Math.round(i * (points.length - 1) / Math.max(1, Math.min(7, points.length) - 1)));
    return { points, actual, future, historySegments, forecastSegments, intervalArea, upperPath, lowerBoundary, x, y, lo, hi, tickIndexes, weekBreaks };
  }, [records, forecast, thresholds]);
  if (!chart) return <div className="chart-empty">Add sales records to see your trend.</div>;
  const { points, actual, future, historySegments, forecastSegments, intervalArea, upperPath, lowerBoundary, x, y, lo, hi, tickIndexes, weekBreaks } = chart;
  const active = activeIndex == null ? null : points[activeIndex];
  const tooltipX = activeIndex == null ? 50 : Math.min(80, Math.max(20, (x(activeIndex) - 88) / 880 * 100));
  const tooltipY = activeIndex == null ? 50 : Math.max(6, (y(active.value) - 38) / 390 * 100);
  return <div className="chart-wrap" onPointerLeave={() => setActiveIndex(null)}>
    <div className={`chart-tooltip${active ? ' is-visible' : ''}`} aria-hidden={!active} style={{ left: `${tooltipX}%`, top: `${tooltipY}%` }}>
      {active && <><strong>{new Date(`${active.date}T00:00:00`).toLocaleDateString('en-PH', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })} · {active.type === 'forecast' ? 'Forecast' : 'Past sales'}</strong>
      <span><i style={{ background: COLORS[active.category] }}/>Sales: {money(active.value)} ({active.category})</span>
      {active.type === 'forecast' && <span><i className="tooltip-range"/>Expected range: {money(active.lower_total_sales_php)} – {money(active.upper_total_sales_php)}</span>}</>}
    </div>
    <svg className="sales-chart" viewBox="0 0 1000 405" role="img" aria-label="Sales history and future expected range chart">
      {[0, 1, 2, 3, 4].map((i) => { const value = lo + (hi - lo) * i / 4; const yy = y(value); return <g key={i}><line x1="88" x2="980" y1={yy} y2={yy} className="grid-line"/><text x="76" y={yy + 4} textAnchor="end" className="axis-label">{money(value)}</text></g>; })}
      {weekBreaks.map((xx) => <line key={xx} x1={xx} x2={xx} y1="50" y2="350" className="week-separator"/>)}
      <defs>{Object.entries(COLORS).map(([level, color]) => <linearGradient key={level} id={`history-fill-${level.toLowerCase()}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity=".16"/><stop offset="100%" stopColor={color} stopOpacity=".01"/></linearGradient>)}</defs>
      {historySegments.map((segment, i) => <path key={`history-fill-${i}`} d={`${segment.d} L ${segment.end.x} 350 L ${segment.start.x} 350 Z`} fill={`url(#history-fill-${segment.category})`}/>)}
      {intervalArea && <path d={intervalArea} className="interval-area"/>}
      {upperPath && <path d={upperPath} fill="none" stroke={RANGE_COLOR} strokeOpacity=".28" strokeWidth="1.5" strokeDasharray="2 5"/>}
      {lowerBoundary && <path d={lowerBoundary} fill="none" stroke={RANGE_COLOR} strokeOpacity=".28" strokeWidth="1.5" strokeDasharray="2 5"/>}
      {historySegments.map((segment, i) => <path key={`history-${i}`} d={segment.d} fill="none" stroke={segment.color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>)}
      {forecastSegments.map((segment, i) => <path key={`forecast-${i}`} d={segment.d} fill="none" stroke={segment.color} strokeWidth="3" strokeDasharray="6 6" strokeLinecap="round" strokeLinejoin="round"/>)}
      {points.map((p, i) => <g key={p.date} className="chart-point" tabIndex="0" role="button" aria-label={`${p.type === 'forecast' ? 'Forecast' : 'Past sales'} ${p.date}: ${money(p.value)}${p.type === 'forecast' ? `, range ${money(p.lower_total_sales_php)} to ${money(p.upper_total_sales_php)}` : ''}`} onPointerEnter={() => setActiveIndex(i)} onFocus={() => setActiveIndex(i)} onBlur={() => setActiveIndex(null)} onClick={() => setActiveIndex(i)}>
        <circle cx={x(i)} cy={y(p.value)} r="14" fill="transparent"/><circle cx={x(i)} cy={y(p.value)} r={activeIndex === i ? 6.5 : 4.5} fill={COLORS[p.category]} stroke="#ffffff" strokeWidth="2"/>
      </g>)}
      {activeIndex != null && <circle className="active-point-ring" cx={x(activeIndex)} cy={y(points[activeIndex].value)} r="9" stroke={COLORS[points[activeIndex].category]} />}
      {tickIndexes.map((i) => <text key={i} x={x(i)} y="391" textAnchor={i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle'} className="axis-label">{new Date(`${points[i].date}T00:00:00`).toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric' })}</text>)}
    </svg>
  </div>;
}

export default function App() {
  const [records, setRecords] = useState([]);
  const [addedDates, setAddedDates] = useState(new Set());
  const [draft, setDraft] = useState({ date: '', sales: '' });
  const [thresholds, setThresholds] = useState({ low: '', high: '' });
  const [loading, setLoading] = useState(true);
  const [forecasting, setForecasting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [forecast, setForecast] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [chartRevision, setChartRevision] = useState(0);
  const [historySearch, setHistorySearch] = useState('');
  const [historyField, setHistoryField] = useState('all');
  const [historyFacet, setHistoryFacet] = useState('all');
  const [historyAscending, setHistoryAscending] = useState(false);
  const [editingDate, setEditingDate] = useState('');
  const [editSales, setEditSales] = useState('');
  const [activeTab, setActiveTab] = useState('dashboard');
  const today = localDateString();
  const newestRows = useMemo(() => [...records].sort((a, b) => b.Date.localeCompare(a.Date)).slice(0, 5), [records]);

  async function loadCsv() {
    const data = await fetch(`${API_BASE}/api/sales-data`).then(readResponse);
    if (!Array.isArray(data)) throw new Error('Sales data is in an unexpected format.');
    const loadedRecords = data.map((r) => ({ Date: r.Date, total_sales_php: Number(r.total_sales_php), note: r.note || '', source: r.source || 'Historical sales' })).sort((a, b) => a.Date.localeCompare(b.Date));
    const defaults = automaticThresholds(loadedRecords);
    setRecords(loadedRecords);
    setThresholds((current) => ({ low: current.low || String(Math.round(defaults.low)), high: current.high || String(Math.round(defaults.high)) }));
  }
  useEffect(() => {
    document.documentElement.removeAttribute('data-theme');
    loadCsv().catch((e) => setError(`${e.message} Check that the sales service is running.`)).finally(() => setLoading(false));
  }, []);
  function updateDraft(field, value) { setDraft((d) => ({ ...d, [field]: value })); setError(''); setNotice(''); }
  async function addSale(event) {
    event.preventDefault(); setError(''); setNotice('');
    const { date, sales } = draft;
    if (!date) return setError('Choose a date.');
    const parsed = new Date(`${date}T00:00:00`);
    if (Number.isNaN(parsed.getTime()) || localDateString(parsed) !== date) return setError('Choose a valid date.');
    if (date > today) return setError('Choose today or an earlier date.');
    if (records.some((r) => r.Date === date)) return setError('There is already a sales entry for this date.');
    if (records.length >= MAX_RECORDS) return setError('The API reached its 5,000 record limit.');
    if (!sales.trim() || !Number.isFinite(Number(sales))) return setError('Enter the total sales amount.');
    if (Number(sales) < 0) return setError('Sales cannot be below ₱0.');
    try {
      const saved = await fetch(`${API_BASE}/api/sales-data`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ Date: date, total_sales_php: Number(sales) }) }).then(readResponse);
      setRecords((rows) => [...rows, saved].sort((a, b) => a.Date.localeCompare(b.Date)));
      setAddedDates((old) => new Set(old).add(date)); setForecast(null); setDraft({ date: '', sales: '' });
      setNotice('Sales saved to the CSV. Generate a new forecast to include this entry.');
    } catch (e) { setError(`${e.message} The record was not saved.`); }
  }
  function recordIsEditable(recordDate) {
    const cutoff = new Date(`${today}T00:00:00`);
    cutoff.setDate(cutoff.getDate() - 6);
    return recordDate >= localDateString(cutoff) && recordDate <= today;
  }
  async function saveEditedSale(recordDate) {
    const amount = Number(editSales);
    if (!editSales.trim() || !Number.isFinite(amount) || amount < 0) return setError('Enter a valid sales amount of ₱0 or more.');
    try {
      const saved = await fetch(`${API_BASE}/api/sales-data/${recordDate}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ total_sales_php: amount }) }).then(readResponse);
      setRecords((rows) => rows.map((row) => row.Date === recordDate ? { ...row, ...saved } : row));
      setEditingDate(''); setForecast(null); setError(''); setNotice('Sales record updated in the CSV. Generate a new forecast to include this change.');
    } catch (e) { setError(`${e.message} The record was not changed.`); }
  }
  async function deleteSale(record) {
    if (!window.confirm(`Delete the sales record for ${record.Date} (${money(record.total_sales_php)})? This will remove it from the CSV.`)) return;
    try {
      await fetch(`${API_BASE}/api/sales-data/${record.Date}`, { method: 'DELETE' }).then(readResponse);
      setRecords((rows) => rows.filter((row) => row.Date !== record.Date)); setForecast(null); setError('');
      setNotice(`Sales record for ${record.Date} deleted from the CSV.`);
    } catch (e) { setError(`${e.message} The record was not deleted.`); }
  }
  async function generateForecast() {
    if (!records.length) return setError('No sales history is available yet.');
    const hasLow = thresholds.low !== ''; const hasHigh = thresholds.high !== '';
    if (hasLow !== hasHigh) return setError('Enter both the low and high sales amounts.');
    const params = new URLSearchParams();
    if (hasLow) {
      const low = Number(thresholds.low); const high = Number(thresholds.high);
      if (!Number.isFinite(low) || !Number.isFinite(high) || low < 0 || high <= low) return setError('The high amount must be greater than the non-negative low amount.');
      params.set('low_threshold', String(low));
      params.set('high_threshold', String(high));
    }
    setForecasting(true); setError(''); setNotice('');
    try {
      const query = params.toString();
      const data = await fetch(`${API_BASE}/api/predict${query ? `?${query}` : ''}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(records) }).then(readResponse);
      setForecast(data);
      setChartRevision((revision) => revision + 1);
      if (!hasLow && data.thresholds) setThresholds({ low: String(data.thresholds.low_max), high: String(data.thresholds.high_min) });
    } catch (e) { setError(`${e.message} Check the service and try again.`); }
    finally { setForecasting(false); }
  }
  async function reload() {
    setRefreshing(true); setLoading(true); setError(''); setNotice(''); setForecast(null); setAddedDates(new Set());
    try { await loadCsv(); setNotice('Sales history reloaded.'); } catch (e) { setError(`${e.message} Check that the sales service is running.`); }
    finally { setLoading(false); setRefreshing(false); setChartRevision((revision) => revision + 1); }
  }
  const automatic = automaticThresholds(records);
  const chartThresholds = {
    low: thresholds.low !== '' ? Number(thresholds.low) : Number(forecast?.thresholds?.low_max ?? automatic.low),
    high: thresholds.high !== '' ? Number(thresholds.high) : Number(forecast?.thresholds?.high_min ?? automatic.high),
  };
  const currentWeekStart = new Date(`${today}T00:00:00`);
  currentWeekStart.setDate(currentWeekStart.getDate() - 6);
  const previousWeekStart = new Date(currentWeekStart);
  previousWeekStart.setDate(previousWeekStart.getDate() - 7);
  const currentWeekStartString = localDateString(currentWeekStart);
  const previousWeekStartString = localDateString(previousWeekStart);
  const lastWeek = records.filter((row) => row.Date >= currentWeekStartString && row.Date <= today);
  const priorWeek = records.filter((row) => row.Date >= previousWeekStartString && row.Date < currentWeekStartString);
  const lastWeekTotal = lastWeek.reduce((sum, row) => sum + row.total_sales_php, 0);
  const priorWeekTotal = priorWeek.reduce((sum, row) => sum + row.total_sales_php, 0);
  const weekChange = priorWeekTotal ? ((lastWeekTotal - priorWeekTotal) / priorWeekTotal) * 100 : null;
  const typicalSales = records.length ? records.reduce((sum, row) => sum + row.total_sales_php, 0) / records.length : 0;
  const weekdayAverages = records.reduce((days, row) => {
    const day = new Date(`${row.Date}T00:00:00`).getDay();
    days[day].total += row.total_sales_php; days[day].count += 1; return days;
  }, Array.from({ length: 7 }, () => ({ total: 0, count: 0 })));
  const busiestWeekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    .map((name, day) => ({ name, average: weekdayAverages[day].count ? weekdayAverages[day].total / weekdayAverages[day].count : -1 }))
    .sort((a, b) => b.average - a.average)[0];
  const predictedRows = forecast?.predictions || [];
  const expectedLow = predictedRows.reduce((sum, row) => sum + Number(row.lower_total_sales_php || 0), 0);
  const expectedHigh = predictedRows.reduce((sum, row) => sum + Number(row.upper_total_sales_php || 0), 0);
  const sortField = historyField === 'all' ? 'date' : historyField;
  const levelOrder = { Low: 0, Medium: 1, High: 2 };
  const filteredHistory = [...records].sort((a, b) => {
    let comparison = 0;
    if (sortField === 'total') comparison = a.total_sales_php - b.total_sales_php;
    else if (sortField === 'level') comparison = levelOrder[salesLevel(a.total_sales_php, chartThresholds.low, chartThresholds.high)] - levelOrder[salesLevel(b.total_sales_php, chartThresholds.low, chartThresholds.high)];
    else comparison = a.Date.localeCompare(b.Date);
    return historyAscending ? comparison : -comparison;
  }).filter((row) => {
    const level = salesLevel(row.total_sales_php, chartThresholds.low, chartThresholds.high);
    const month = row.Date.slice(0, 7);
    if (historyFacet !== 'all') {
      if (historyField === 'date' && month !== historyFacet) return false;
      if (historyField === 'total') {
        const amount = row.total_sales_php;
        const [minValue, maxValue] = historyFacet.split(':');
        const min = Number(minValue);
        const max = maxValue === '' ? Infinity : Number(maxValue);
        if (amount < min || amount >= max) return false;
      }
      if (historyField === 'level' && level !== historyFacet) return false;
    }
    const query = historySearch.trim().toLowerCase();
    if (!query) return true;
    const normalizedQuery = query.replace(/[₱,\s]/g, '');
    const fields = {
      date: `${row.Date} ${new Date(`${row.Date}T00:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })}`.toLowerCase(),
      total: `${row.total_sales_php} ${money(row.total_sales_php)}`.toLowerCase(),
      level: level.toLowerCase(),
    };
    const matches = (field) => field === 'total' ? fields.total.includes(query) || fields.total.replace(/[₱,\s]/g, '').includes(normalizedQuery) : fields[field].includes(query);
    return historyField === 'all' ? Object.keys(fields).some(matches) : matches(historyField);
  });
  const monthOptions = [...new Set(records.map((row) => row.Date.slice(0, 7)))].sort((a, b) => b.localeCompare(a));
  const rangeLabel = records.length ? (() => {
    const dates = records.map((row) => row.Date).sort();
    const format = (value) => new Date(`${value.slice(0, 7)}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
    return `${format(dates[0])} – ${format(dates.at(-1))}`;
  })() : 'No sales history yet';
  const facetOptions = historyField === 'date'
    ? monthOptions.map((month) => ({ value: month, label: new Date(`${month}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' }) }))
    : historyField === 'total'
      ? [{ value: '0:50000', label: '₱0–₱49,999' }, { value: '50000:100000', label: '₱50,000–₱99,999' }, { value: '100000:200000', label: '₱100,000–₱199,999' }, { value: '200000:', label: '₱200,000+' }]
      : historyField === 'level' ? ['Low', 'Medium', 'High'].map((level) => ({ value: level, label: level })) : [];
  const sortLabel = sortField === 'date'
    ? historyAscending ? 'Oldest date ↑' : 'Newest date ↓'
    : sortField === 'total'
      ? historyAscending ? 'Lowest sales ↑' : 'Highest sales ↓'
      : historyAscending ? 'Low to high ↑' : 'High to low ↓';

  return <main className={`page-shell ${refreshing ? 'is-refreshing' : ''} ${forecasting ? 'is-forecasting' : ''}`}>
    <header className="topbar"><a className="brand" href="#top" onClick={(event) => { event.preventDefault(); setActiveTab('dashboard'); }}><span className="brand-mark"><StorefrontLogo/></span><span>Doralyn Sari-sari Store Sales</span></a>
      <div className="top-actions"><nav className="header-tabs" role="tablist" aria-label="Dashboard sections"><button className="header-tab" type="button" role="tab" aria-selected={activeTab === 'dashboard'} onClick={() => setActiveTab('dashboard')}><DashboardIcon/><span>Dashboard</span></button><button className="header-tab" type="button" role="tab" aria-selected={activeTab === 'history'} onClick={() => setActiveTab('history')}><CalendarIcon/><span>History of Sales</span></button></nav><details className="settings header-levels"><summary><SlidersIcon/><span>Sales Level</span></summary><div className="header-levels-panel"><p>Set the sales amount that separates low and medium days, and the amount that separates medium and high days.</p>
          <div className="settings-fields"><label htmlFor="low-cutoff">Low / medium cutoff</label><div className="money-input"><span>₱</span><input id="low-cutoff" type="number" min="0" step="1" placeholder="Enter amount" value={thresholds.low} onChange={(e) => { setThresholds({ ...thresholds, low: e.target.value }); setForecast(null); }}/></div>
            <label htmlFor="high-cutoff">Medium / high cutoff</label><div className="money-input"><span>₱</span><input id="high-cutoff" type="number" min="0" step="1" placeholder="Enter amount" value={thresholds.high} onChange={(e) => { setThresholds({ ...thresholds, high: e.target.value }); setForecast(null); }}/></div></div>
          <p className="sales-level-help">Values were filled from your sales history and can be adjusted here.</p></div></details></div>
    </header>
    <section className="page-title" id="top"><div><p className="eyebrow">{activeTab === 'history' ? rangeLabel : 'STORE DASHBOARD'}</p><h1>{activeTab === 'history' ? 'History of Sales' : 'Doralyn Sari-sari Store Sales'}</h1></div><button className="quiet-button" type="button" onClick={reload} disabled={loading}>↻ Refresh</button></section>
    {error && <div className="message message-error" role="alert">{error}</div>}{notice && <div className="message message-success" role="status">{notice}</div>}
    {activeTab === 'history' ? <section className="history-page card"><div className="history-page-heading"><div><p className="eyebrow">{rangeLabel}</p><h2>Search and review daily records</h2></div><span className="record-count">{filteredHistory.length.toLocaleString()} records</span></div>
      <div className="history-controls"><label className="visually-hidden" htmlFor="history-search">Search history</label><input id="history-search" type="search" placeholder="Search total sale, date, or level" value={historySearch} onChange={(e) => setHistorySearch(e.target.value)}/><label className="visually-hidden" htmlFor="history-field">Search field</label><select id="history-field" value={historyField} onChange={(e) => { setHistoryField(e.target.value); setHistoryFacet('all'); setHistoryAscending(false); }}><option value="all">All fields</option><option value="total">Total sale</option><option value="date">Date</option><option value="level">Level</option></select><label className="visually-hidden" htmlFor="history-facet">Filter by {historyField === 'all' ? 'value' : historyField}</label><select id="history-facet" value={historyFacet} onChange={(e) => setHistoryFacet(e.target.value)} disabled={!facetOptions.length}><option value="all">{historyField === 'date' ? 'All dates' : historyField === 'total' ? 'All sales' : historyField === 'level' ? 'All levels' : 'Any value'}</option>{facetOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select><button className="history-sort" type="button" onClick={() => setHistoryAscending((ascending) => !ascending)}>{sortLabel}</button></div>
      <p className="record-edit-note">You can edit or delete records from the past 6 days. Records that are 7 days old or older are locked.</p>
      <div className="history-page-table"><table><thead><tr><th>Date</th><th>Total sales</th><th>Level classification</th><th>Source</th></tr></thead><tbody>{filteredHistory.map((row) => {
        const editable = recordIsEditable(row.Date);
        const editing = editingDate === row.Date;
        const level = salesLevel(editing ? Number(editSales) || 0 : row.total_sales_php, chartThresholds.low, chartThresholds.high);
        return <tr key={row.Date} className={editing ? 'history-row-editing' : ''}>
          <td><div className="history-date-cell"><span>{new Date(`${row.Date}T00:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })}</span>{editable && <span className="history-row-actions">{editing ? <><button type="button" onClick={() => saveEditedSale(row.Date)}>Save</button><button type="button" onClick={() => setEditingDate('')}>Cancel</button></> : <><button type="button" onClick={() => { setEditingDate(row.Date); setEditSales(String(row.total_sales_php)); setError(''); }}>Edit</button><button className="delete-record-button" type="button" onClick={() => deleteSale(row)}>Delete</button></>}</span>}</div></td>
          <td>{editing ? <input className="history-edit-input" type="number" min="0" step="0.01" aria-label={`Edit total sales for ${row.Date}`} value={editSales} onChange={(event) => setEditSales(event.target.value)}/> : money(row.total_sales_php)}</td>
          <td><span className={`history-level level-${level.toLowerCase()}`}>{level}</span></td><td>{row.note || row.source || (addedDates.has(row.Date) ? 'Added this session' : 'Historical sales')}</td>
        </tr>;
      })}</tbody></table>{!filteredHistory.length && <p className="muted history-empty">No matching sales records.</p>}</div>
      <p className="history-footnote">Records are sorted by {sortField === 'date' ? 'date' : sortField === 'total' ? 'total sales' : 'sales level'} in {historyAscending ? 'ascending' : 'descending'} order.</p>
    </section> : <>
      <section className="metrics-grid" aria-label="Sales metrics">
        <article className="metric-card"><div className="metric-heading"><span>Last 7 Days Total</span><i className="metric-icon metric-icon-neutral">₱</i></div><strong>{money(lastWeekTotal)}</strong><p className={weekChange == null ? '' : weekChange >= 0 ? 'metric-up' : 'metric-down'}>{weekChange == null ? `${lastWeek.length} recent sales days` : `${weekChange >= 0 ? '▲ Up' : '▼ Down'} ${Math.abs(weekChange).toFixed(0)}% vs. the week before`}</p></article>
        <article className="metric-card"><div className="metric-heading"><span>Typical Daily Sales</span><i className="metric-icon metric-icon-warm">◷</i></div><strong>{money(typicalSales)}</strong><p>{busiestWeekday?.average >= 0 ? `${busiestWeekday.name}s are usually your busiest` : 'Add sales history to see a pattern'}</p></article>
        <article className="metric-card metric-card-outlook"><div className="metric-heading"><span>Next 7 Days Outlook</span><i className="metric-icon metric-icon-blue">✧</i></div><strong>{forecast ? money(forecast.summary?.total_forecast) : '—'}</strong><p>{forecast ? `Expected range: ${money(expectedLow)} – ${money(expectedHigh)}` : 'Generate a forecast to see your outlook'}</p></article>
      </section>
      <section className="card entry-card"><div className="card-heading"><div><p className="eyebrow">QUICK ENTRY</p><h2>Add a day</h2></div><span className="card-icon">＋</span></div>
        <form onSubmit={addSale} noValidate><label htmlFor="sales-date">Date</label><input id="sales-date" type="date" max={today} value={draft.date} onChange={(e) => updateDraft('date', e.target.value)} disabled={loading || !records.length}/>
          <label htmlFor="sales-total">Total sales</label><div className="money-input"><span>₱</span><input id="sales-total" type="number" min="0" step="0.01" placeholder="0" value={draft.sales} onChange={(e) => updateDraft('sales', e.target.value)} disabled={loading || !records.length}/></div>
          <button className="primary-button full-button" type="submit" disabled={loading || !records.length}>Save sales</button><p className="field-hint">Each date once. Zero is okay for a closed day.</p></form>
        <p className="entry-note">New entries stay in this session and are included in forecasts.</p>
      </section>
      <div className="dashboard-grid">
        <section className="card forecast-card"><div className="forecast-heading"><div><p className="eyebrow">SALES OUTLOOK</p><h2>Sales History &amp; Future Expected Range</h2><p className="muted">Solid lines show past sales; dotted lines show expected sales. Point colors show Low, Medium, and High days.</p></div><button className="primary-button forecast-button" type="button" onClick={generateForecast} disabled={loading || forecasting || !records.length}>{forecasting ? 'Refreshing forecast…' : forecast ? 'Update 7-day forecast' : 'Generate 7-day forecast'}</button></div>
          <div className="chart-meta"><div className="chart-legend"><span><i className="legend-solid"/>Past Daily Sales</span><span><i className="legend-dotted"/>Expected Sales</span><span><i className="legend-range"/>Expected Range (Lowest to Highest)</span></div><div className="chart-levels"><span><i className="level-low-key"/>Low</span><span><i className="level-medium-key"/>Medium</span><span><i className="level-high-key"/>High</span></div></div>
          <Chart key={chartRevision} records={records} forecast={forecast} thresholds={chartThresholds}/>
          {!forecast ? <p className="chart-caption">Generate the 7-day forecast to see your likely sales range.</p> : <><div className="summary-row"><div><span>Expected 7-day sales</span><strong>{money(forecast.summary?.total_forecast)}</strong></div><div><span>Expected per day</span><strong>{money(forecast.summary?.average_daily)}</strong></div><div><span>History used</span><strong>{Number(forecast.observed_days || 0).toLocaleString()} days</strong></div></div>
            <div className="forecast-days">{forecast.predictions?.map((row) => <div className="forecast-day" key={row.date}><span>{new Date(`${row.date}T00:00:00`).toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric' })}</span><strong>{money(row.lower_total_sales_php)}–{money(row.upper_total_sales_php)}</strong><em className={`level-dot level-${String(row.category).toLowerCase()}`}>{row.category}</em></div>)}</div>
            <p className="chart-caption">Approximate 80% range based on similar past days.</p>{forecast.warnings?.map((w) => <p className="forecast-warning" key={w}>{w}</p>)}</>}
          <p className="estimate-disclaimer">Disclaimer: Forecasts are rough estimates based on a limited sample of sales data. Actual sales may vary.</p>
        </section>
      </div>
    </>}
    <footer>Doralyn Sari-sari Store Sales <span>·</span> Simple planning for your store</footer>
  </main>;
}
