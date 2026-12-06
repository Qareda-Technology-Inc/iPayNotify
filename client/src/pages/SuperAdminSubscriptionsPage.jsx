import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { Modal } from '../components/Modal.jsx';

function fmtDate(d) {
  return d ? new Date(d).toLocaleDateString('en-GB', { timeZone: 'Africa/Accra', day: 'numeric', month: 'short', year: 'numeric' }) : '—';
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

function Status({ r }) {
  if (r.status === 'overdue') return <span className="text-red-300">Overdue — grace ended {fmtDate(r.graceEndsAt)}</span>;
  if (r.status === 'grace') return <span className="text-amber-300">Not renewed — {plural(r.graceDaysLeft, 'day')} of grace left</span>;
  if (r.status === 'due_soon') return <span className="text-sky-300">{r.daysToRenewal === 0 ? 'Due today' : `Due in ${plural(r.daysToRenewal, 'day')}`}</span>;
  return <span className="text-slate-400">In {plural(r.daysToRenewal, 'day')}</span>;
}

const EMPTY = { customerName: '', phone: '', service: '', price: '', renewalDate: '', graceDays: '21' };
const input =
  'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2 text-sm text-white focus:border-amber-500 focus:outline-none';
const btn = 'rounded-lg border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50';

export function SuperAdminSubscriptionsPage() {
  const [rows, setRows] = useState([]);
  const [err, setErr] = useState('');
  const [editing, setEditing] = useState(null); // null | 'new' | row
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(() => {
    apiFetch('/api/super-admin/subscriptions')
      .then((d) => {
        setRows(d);
        setErr('');
      })
      .catch((e) => setErr(e.message || 'Could not load'));
  }, []);
  useEffect(load, [load]);

  function open(row) {
    setEditing(row || 'new');
    setForm(
      row
        ? {
            customerName: row.customerName,
            phone: row.phone || '',
            service: row.service || '',
            price: row.priceCents ? String(row.priceCents / 100) : '',
            renewalDate: new Date(row.renewalDate).toISOString().slice(0, 10),
            graceDays: String(row.graceDays ?? 21),
          }
        : EMPTY
    );
    setErr('');
  }

  async function run(fn) {
    setBusy(true);
    setErr('');
    try {
      await fn();
      load();
      return true;
    } catch (e) {
      setErr(e.message || 'Something went wrong');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    const isNew = editing === 'new';
    const ok = await run(() =>
      apiFetch(isNew ? '/api/super-admin/subscriptions' : `/api/super-admin/subscriptions/${editing._id}`, {
        method: isNew ? 'POST' : 'PATCH',
        body: JSON.stringify({ ...form, priceCents: Math.round((Number(form.price) || 0) * 100) }),
      })
    );
    if (ok) setEditing(null);
  }

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">Subscription reminders</h1>
          <p className="mt-1 text-sm text-slate-400">
            Renewal dates stay on the same day each month. Customers renew online with their renew link; you get a daily email and SMS for those due soon, in grace or overdue.
          </p>
        </div>
        <button
          type="button"
          onClick={() => open(null)}
          className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400"
        >
          Add
        </button>
      </div>

      {note ? <p className="text-sm text-emerald-300">{note}</p> : null}
      {err && !editing && (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-800">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-slate-900/80 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Customer</th>
              <th className="px-4 py-2.5">Phone</th>
              <th className="px-4 py-2.5">Renewal date</th>
              <th className="px-4 py-2.5">Grace</th>
              <th className="px-4 py-2.5 text-right">Price</th>
              <th className="px-4 py-2.5" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                  Nothing yet. Add a customer and their renewal date.
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r._id}>
                  <td className="px-4 py-2.5 text-white">
                    {r.customerName}
                    {r.service ? <span className="block text-xs text-slate-500">{r.service}</span> : null}
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">{r.phone || '—'}</td>
                  <td className="px-4 py-2.5">
                    <span className="text-slate-200">{fmtDate(r.renewalDate)}</span>
                    <span className="block text-xs">
                      <Status r={r} />
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-slate-300">{plural(r.graceDays, 'day')}</td>
                  <td className="px-4 py-2.5 text-right text-slate-200">
                    {r.priceCents ? `${r.currency || 'GHS'} ${(r.priceCents / 100).toFixed(2)}` : '—'}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        className={btn}
                        disabled={busy}
                        title="Moves the renewal date one month, same day"
                        onClick={() => run(() => apiFetch(`/api/super-admin/subscriptions/${r._id}/renewed`, { method: 'POST' }))}
                      >
                        Mark renewed
                      </button>
                      <button
                        type="button"
                        className={btn}
                        disabled={busy || !r.phone || !r.priceCents}
                        title={!r.priceCents ? 'Set a price first' : !r.phone ? 'Add a phone number first' : 'SMS the date, amount and renew link'}
                        onClick={async () => {
                          setNote('');
                          if (await run(() => apiFetch(`/api/super-admin/subscriptions/${r._id}/sms-link`, { method: 'POST' }))) {
                            setNote(`Renew link sent to ${r.customerName}.`);
                          }
                        }}
                      >
                        SMS link
                      </button>
                      <button
                        type="button"
                        className={btn}
                        disabled={!r.renewUrl}
                        title={r.renewUrl}
                        onClick={() => navigator.clipboard?.writeText(r.renewUrl).then(() => setNote(`Renew link for ${r.customerName} copied.`))}
                      >
                        Copy link
                      </button>
                      <button type="button" className={btn} disabled={busy} onClick={() => open(r)}>
                        Edit
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={Boolean(editing)}
        onClose={busy ? undefined : () => setEditing(null)}
        size="sm"
        title={editing === 'new' ? 'Add subscription' : 'Edit subscription'}
        footer={
          <>
            {editing && editing !== 'new' ? (
              <button
                type="button"
                className="mr-auto rounded-lg border border-red-500/40 px-3 py-2 text-sm text-red-200 hover:bg-red-500/10"
                disabled={busy}
                onClick={async () => {
                  if (!window.confirm(`Delete the reminder for ${editing.customerName}?`)) return;
                  if (await run(() => apiFetch(`/api/super-admin/subscriptions/${editing._id}`, { method: 'DELETE' }))) setEditing(null);
                }}
              >
                Delete
              </button>
            ) : null}
            <button type="button" className={btn} disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !form.customerName.trim() || !form.renewalDate}
              onClick={save}
              className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
            >
              {busy ? 'Saving…' : 'Save'}
            </button>
          </>
        }
      >
        {err && (
          <p className="mb-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
            {err}
          </p>
        )}
        <div className="space-y-3">
          <label className="block text-sm text-slate-300">
            Customer name
            <input className={input} value={form.customerName} onChange={set('customerName')} />
          </label>
          <label className="block text-sm text-slate-300">
            Phone number
            <input className={input} type="tel" value={form.phone} onChange={set('phone')} placeholder="024 123 4567" />
          </label>
          <label className="block text-sm text-slate-300">
            Subscription (optional)
            <input className={input} list="subscription-kinds" value={form.service} onChange={set('service')} placeholder="Starlink, Ticket subscription…" />
            <datalist id="subscription-kinds">
              <option value="Starlink" />
              <option value="Ticket subscription" />
              <option value="Remote access" />
            </datalist>
          </label>
          <label className="block text-sm text-slate-300">
            Price per month (GHS)
            <input className={input} type="number" min="0" step="0.01" value={form.price} onChange={set('price')} />
            <span className="mt-1 block text-xs text-slate-500">What the customer pays when they renew online.</span>
          </label>
          <label className="block text-sm text-slate-300">
            Renewal date
            <input className={input} type="date" value={form.renewalDate} onChange={set('renewalDate')} />
          </label>
          <label className="block text-sm text-slate-300">
            Grace period (days)
            <input className={input} type="number" min="0" max="90" value={form.graceDays} onChange={set('graceDays')} />
          </label>
        </div>
      </Modal>
    </div>
  );
}
