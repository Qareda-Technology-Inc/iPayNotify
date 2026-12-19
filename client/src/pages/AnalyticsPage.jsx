import { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import { getActingOrganizationId } from '../authStorage.js';
import { PERIOD_PRESETS, isoDate, money, rangeFor, rangeLabel } from './tickets/common.js';

/* Colours checked for colour-blind separation and contrast on this dark background. */
const SERIES = [
  { key: 'onlineCents', label: 'Online tickets (MoMo)', color: '#338ced' },
  { key: 'ticketCents', label: 'Printed and seller tickets', color: '#e76624' },
  { key: 'renewalCents', label: 'PPPoE and other renewals', color: '#00a888' },
];
const ACCENT = SERIES[0].color;
const CHART_H = 220;
const PAD = { top: 12, right: 8, bottom: 24, left: 52 };

const selectCls = 'mt-1 block w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm';
const num = (n) => Number(n || 0).toLocaleString('en-GH');

function axisNumber(n) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${+(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString('en-GH');
}

/** Round axis steps: 0, 50, 100… `whole` for counts. */
function ticksFor(max, whole) {
  if (!(max > 0)) return [0, 1];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw) || 10 * mag;
  if (whole) step = Math.max(1, Math.ceil(step));
  const out = [0];
  while (out[out.length - 1] < max) out.push(+(out.length * step).toFixed(6));
  return out;
}

const dayDate = (key) => new Date(`${key}T00:00:00Z`);
const dayLabel = (d, opts) => d.toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });

/** Days up to 6 weeks, then weeks, then months, so columns stay readable. */
function bucketDays(days) {
  const mode = days.length <= 45 ? 'day' : days.length <= 190 ? 'week' : 'month';
  const buckets = new Map();
  days.forEach((d, i) => {
    const date = dayDate(d.day);
    const key = mode === 'day' ? d.day : mode === 'week' ? `w${Math.floor(i / 7)}` : d.day.slice(0, 7);
    const b = buckets.get(key) || { key, first: date, last: date, onlineCents: 0, ticketCents: 0, renewalCents: 0 };
    b.last = date;
    for (const s of SERIES) b[s.key] += d[s.key];
    buckets.set(key, b);
  });
  const rows = [...buckets.values()].map((b) => {
    const short = { day: 'numeric', month: 'short' };
    const label =
      mode === 'month' ? dayLabel(b.first, { month: 'short', year: 'numeric' }) : dayLabel(b.first, short);
    const title =
      mode === 'day'
        ? dayLabel(b.first, { weekday: 'short', ...short })
        : mode === 'week'
          ? `${dayLabel(b.first, short)} – ${dayLabel(b.last, short)}`
          : label;
    return { ...b, label, title };
  });
  return { mode, rows };
}

function useWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Rounded top corners, square at the bottom. */
function topRounded(x, y, w, h) {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/**
 * Stacked columns with a tooltip on hover, touch and keyboard focus.
 * rows: [{ key, label, title, values: number[] }], one value per series.
 */
function ColumnChart({ rows, series, format, axis = axisNumber, whole = false, showTotal = false, label }) {
  const [ref, width] = useWidth();
  const [active, setActive] = useState(null);
  const totals = rows.map((r) => r.values.reduce((a, b) => a + Math.max(0, b), 0));
  const ticks = ticksFor(Math.max(0, ...totals), whole);
  const top = ticks[ticks.length - 1];
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = CHART_H - PAD.top - PAD.bottom;
  const band = rows.length ? plotW / rows.length : 0;
  const barW = Math.max(2, Math.min(24, band - 2));
  const y = (v) => PAD.top + plotH - (v / top) * plotH;
  const every = Math.max(1, Math.ceil(56 / Math.max(1, band)));
  const hit = active != null ? rows[active] : null;
  const tipX = hit ? PAD.left + band * (active + 0.5) : 0;

  return (
    <div ref={ref} className="relative mt-3" onPointerLeave={() => setActive(null)}>
      {width ? (
        <svg width={width} height={CHART_H} role="group" aria-label={label}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} stroke={t === 0 ? '#475569' : '#1e293b'} />
              <text x={PAD.left - 8} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#94a3b8">
                {axis(t)}
              </text>
            </g>
          ))}
          {rows.map((r, i) => {
            const x = PAD.left + band * i + (band - barW) / 2;
            let base = 0;
            const parts = r.values.map((v, k) => ({ v: Math.max(0, v), k })).filter((p) => p.v > 0);
            return (
              <g key={r.key} opacity={active == null || active === i ? 1 : 0.55}>
                {parts.map((p, n) => {
                  const y1 = y(base + p.v);
                  /* 2px gap between stacked parts */
                  const h = Math.max(1, y(base) - y1 - (n > 0 ? 2 : 0));
                  base += p.v;
                  return n === parts.length - 1 ? (
                    <path key={p.k} d={topRounded(x, y1, barW, h)} fill={series[p.k].color} />
                  ) : (
                    <rect key={p.k} x={x} y={y1} width={barW} height={h} fill={series[p.k].color} />
                  );
                })}
                {i % every === 0 ? (
                  <text x={PAD.left + band * (i + 0.5)} y={CHART_H - 6} textAnchor="middle" fontSize="11" fill="#94a3b8">
                    {r.label}
                  </text>
                ) : null}
                <rect
                  x={PAD.left + band * i}
                  y={PAD.top}
                  width={band}
                  height={plotH}
                  fill="transparent"
                  tabIndex={0}
                  role="img"
                  aria-label={`${r.title}: ${series.map((s, k) => `${s.label} ${format(r.values[k])}`).join(', ')}`}
                  style={{ outline: 'none' }}
                  onPointerEnter={() => setActive(i)}
                  onPointerDown={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                />
              </g>
            );
          })}
        </svg>
      ) : (
        <div style={{ height: CHART_H }} />
      )}
      {hit ? (
        <div
          className="pointer-events-none absolute top-0 z-10 w-max max-w-[min(280px,80%)] rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs shadow-lg"
          style={tipX > width / 2 ? { right: width - tipX + 14 } : { left: tipX + 14 }}
        >
          <p className="text-slate-400">{hit.title}</p>
          {showTotal ? <p className="mt-1 text-sm font-semibold text-white">{format(totals[active])}</p> : null}
          {series.map((s, k) => (
            <p key={s.label} className="mt-1 flex items-center gap-2">
              <span className="h-0.5 w-3 shrink-0 rounded" style={{ background: s.color }} />
              <span className="font-semibold text-white">{format(hit.values[k])}</span>
              <span className="text-slate-400">{s.label}</span>
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Panel({ title, sub, children }) {
  return (
    <section className="min-w-0 rounded-2xl border border-slate-800 bg-slate-900 p-4">
      <h3 className="text-sm font-semibold text-white">{title}</h3>
      {sub ? <p className="mt-0.5 text-xs text-slate-400">{sub}</p> : null}
      {children}
    </section>
  );
}

function Empty() {
  return <p className="py-10 text-center text-sm text-slate-500">Nothing in this period.</p>;
}

/** Change from the period before. `points` compares percentages. */
function Change({ now, before, points = false }) {
  if (now == null || before == null || (!points && !before)) {
    return <span className="text-slate-500">No earlier figures</span>;
  }
  const diff = points ? now - before : ((now - before) / before) * 100;
  const rounded = Math.round(diff);
  if (!rounded) return <span className="text-slate-400">Same as the period before</span>;
  return (
    <span className={rounded > 0 ? 'text-emerald-300' : 'text-red-300'}>
      {rounded > 0 ? '▲ Up' : '▼ Down'} {num(Math.abs(rounded))}
      {points ? ' points' : '%'} <span className="text-slate-500">on the period before</span>
    </span>
  );
}

function Tile({ label, value, sub, children }) {
  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
      <p className="text-xs text-slate-400">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-white">{value}</p>
      <p className="mt-1 text-xs">{children}</p>
      {sub ? <p className="mt-1 text-xs text-slate-500">{sub}</p> : null}
    </div>
  );
}

const TOP = 8;

/** Biggest first; the rest are added together. */
function RankedBars({ rows, unit }) {
  if (!rows.length) return <Empty />;
  const shown = rows.slice(0, TOP);
  const rest = rows.slice(TOP);
  if (rest.length) {
    shown.push({
      key: 'rest',
      label: `${rest.length} more`,
      qty: rest.reduce((n, r) => n + r.qty, 0),
      cents: rest.reduce((n, r) => n + r.cents, 0),
    });
  }
  const max = Math.max(1, ...shown.map((r) => r.cents));
  return (
    <ul className="mt-4 space-y-3">
      {shown.map((r) => (
        <li key={r.key || 'none'}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 truncate text-slate-200" title={r.label}>
              {r.label}
            </span>
            <span className="shrink-0 text-white">
              {money(r.cents)}
              <span className="ml-2 text-xs text-slate-400">
                {num(r.qty)} {unit}
                {r.qty === 1 ? '' : 's'}
              </span>
            </span>
          </div>
          <div className="mt-1.5 h-2">
            <div
              className="h-2 rounded-r"
              style={{ width: `${Math.max(0, (r.cents / max) * 100)}%`, minWidth: r.cents > 0 ? 2 : 0, background: ACCENT }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

const hourLabel = (h) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
const rate = (p) => (p?.started ? (p.paid / p.started) * 100 : null);

export function AnalyticsPage() {
  const [preset, setPreset] = useState('month');
  const [customFrom, setCustomFrom] = useState(isoDate(new Date()));
  const [customTo, setCustomTo] = useState(isoDate(new Date()));
  const [routerId, setRouterId] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const actingId = getActingOrganizationId();

  const range = useMemo(() => rangeFor(preset, customFrom, customTo), [preset, customFrom, customTo]);

  /* A super admin switching organisation starts again: the old one's router and figures do not apply. */
  const [shownOrg, setShownOrg] = useState(actingId);
  if (shownOrg !== actingId) {
    setShownOrg(actingId);
    setRouterId('');
    setData(null);
  }

  useEffect(() => {
    let cancelled = false;
    const q = new URLSearchParams({
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Accra',
    });
    if (routerId) q.set('routerId', routerId);
    setLoading(true);
    setErr('');
    apiFetch(`/api/dashboard/analytics?${q}`)
      .then((d) => !cancelled && setData(d))
      .catch((e) => !cancelled && setErr(e.message || 'Could not load analytics'))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [range, routerId, actingId]);

  const sales = useMemo(() => {
    const { mode, rows } = bucketDays(data?.days || []);
    return { mode, rows: rows.map((r) => ({ ...r, values: SERIES.map((s) => r[s.key]) })) };
  }, [data]);

  const t = data?.totals;
  const p = data?.previousTotals;
  const hours = data?.activationHours || [];
  const peak = hours.length && Math.max(...hours) > 0 ? hours.indexOf(Math.max(...hours)) : null;
  const payRate = rate(t?.payments);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Period">
          {PERIOD_PRESETS.map((x) => (
            <button
              key={x.id}
              type="button"
              aria-pressed={preset === x.id}
              onClick={() => setPreset(x.id)}
              className={`rounded-lg border px-2.5 py-2 text-xs ${
                preset === x.id
                  ? 'border-indigo-500 bg-indigo-500/15 text-indigo-100'
                  : 'border-slate-700 text-slate-400 hover:text-white'
              }`}
            >
              {x.label}
            </button>
          ))}
        </div>
        {preset === 'custom' ? (
          <>
            <label className="text-xs text-slate-400">
              From
              <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className={selectCls} />
            </label>
            <label className="text-xs text-slate-400">
              To
              <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className={selectCls} />
            </label>
          </>
        ) : null}
        <label className="w-full text-xs text-slate-400 sm:w-56">
          Router
          <select value={routerId} onChange={(e) => setRouterId(e.target.value)} className={selectCls}>
            <option value="">All routers</option>
            {(data?.routers || []).map((r) => (
              <option key={r._id} value={r._id}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {err ? (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      ) : null}
      {!data && loading ? <p className="text-sm text-slate-500">Loading…</p> : null}

      {data && !err ? (
        <div className={`space-y-5 transition-opacity ${loading ? 'opacity-50' : ''}`} aria-busy={loading}>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Tile label="Sales" value={money(t.cents)} sub={rangeLabel(range)}>
              <Change now={t.cents} before={p.cents} />
            </Tile>
            <Tile label="Tickets sold" value={num(t.ticketQty)} sub={`${num(t.renewalQty)} renewal${t.renewalQty === 1 ? '' : 's'} as well`}>
              <Change now={t.ticketQty} before={p.ticketQty} />
            </Tile>
            <Tile label="Tickets activated" value={num(t.activations)} sub="First login with the code">
              <Change now={t.activations} before={p.activations} />
            </Tile>
            <Tile
              label="MoMo payments completed"
              value={payRate == null ? '—' : `${Math.round(payRate)}%`}
              sub={t.payments.started ? `${num(t.payments.paid)} of ${num(t.payments.started)} started` : 'No online payments'}
            >
              <Change now={payRate} before={rate(p.payments)} points />
            </Tile>
          </div>

          <Panel title="Sales" sub={`GHS per ${sales.mode}`}>
            {t.cents > 0 ? (
              <>
                <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-300">
                  {SERIES.map((s) => (
                    <li key={s.key} className="flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} />
                      {s.label} <span className="text-white">{money(t[s.key])}</span>
                    </li>
                  ))}
                </ul>
                <ColumnChart
                  label={`Sales per ${sales.mode}`}
                  rows={sales.rows}
                  series={SERIES}
                  format={money}
                  axis={(v) => axisNumber(v / 100)}
                  showTotal
                />
                <details className="mt-3 text-xs text-slate-400">
                  <summary className="cursor-pointer hover:text-white">Show as a table</summary>
                  <div className="mt-2 max-h-72 overflow-auto">
                    <table className="w-full min-w-[480px] text-right">
                      <thead className="text-slate-500">
                        <tr>
                          <th className="py-1 text-left font-medium">Period</th>
                          {SERIES.map((s) => (
                            <th key={s.key} className="py-1 pl-3 font-medium">
                              {s.label}
                            </th>
                          ))}
                          <th className="py-1 pl-3 font-medium">Total</th>
                        </tr>
                      </thead>
                      <tbody className="tabular-nums text-slate-300">
                        {sales.rows.map((r) => (
                          <tr key={r.key} className="border-t border-slate-800">
                            <td className="py-1 text-left">{r.title}</td>
                            {r.values.map((v, i) => (
                              <td key={SERIES[i].key} className="py-1 pl-3">
                                {money(v)}
                              </td>
                            ))}
                            <td className="py-1 pl-3 text-white">{money(r.values.reduce((a, b) => a + b, 0))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </>
            ) : (
              <Empty />
            )}
          </Panel>

          <div className="grid gap-5 lg:grid-cols-2">
            <Panel title="Best-selling plans" sub="Hotspot ticket sales">
              <RankedBars rows={data.plans} unit="ticket" />
            </Panel>
            <Panel title="Sales by router" sub="Tickets and renewals">
              <RankedBars rows={data.sites} unit="sale" />
            </Panel>
          </div>

          <Panel
            title="Busiest hours"
            sub={
              peak == null
                ? 'When customers activate tickets'
                : `When customers activate tickets. Busiest: ${hourLabel(peak)} to ${hourLabel((peak + 1) % 24)}.`
            }
          >
            {peak == null ? (
              <Empty />
            ) : (
              <ColumnChart
                label="Tickets activated per hour of the day"
                rows={hours.map((v, h) => ({
                  key: h,
                  label: hourLabel(h),
                  title: `${hourLabel(h)} to ${hourLabel((h + 1) % 24)}`,
                  values: [v],
                }))}
                series={[{ label: 'activated', color: ACCENT }]}
                format={num}
                whole
              />
            )}
          </Panel>

          <p className="text-xs text-slate-500">
            Printed and seller codes count as sold when a customer first uses them, as in the Ticket report. Deleted tickets
            are no longer counted.
          </p>
        </div>
      ) : null}
    </div>
  );
}
