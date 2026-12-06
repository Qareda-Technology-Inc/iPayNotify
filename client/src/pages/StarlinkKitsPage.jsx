import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../api.js';
import { Modal } from '../components/Modal.jsx';


function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-GB', { timeZone: 'Africa/Accra', day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtMoney(cents, currency = 'GHS') {
  return `${currency} ${((Number(cents) || 0) / 100).toFixed(2)}`;
}

/** "2027-01-05" for a date input. */
function dayInput(d) {
  return d ? new Date(d).toISOString().slice(0, 10) : '';
}

/** Same rule as the server: same billing day each month, last day of shorter months. */
function addBillingMonths(due, months, billingDay) {
  const d = new Date(due);
  const total = d.getUTCMonth() + months;
  const year = d.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(billingDay || d.getUTCDate(), last)));
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const STATUS = {
  overdue: { label: 'Overdue', tone: 'bg-red-500/15 text-red-200 ring-red-500/30' },
  grace: { label: 'Not renewed', tone: 'bg-amber-500/15 text-amber-200 ring-amber-500/30' },
  due_soon: { label: 'Due soon', tone: 'bg-sky-500/15 text-sky-200 ring-sky-500/30' },
  paid: { label: 'Paid up', tone: 'bg-emerald-500/10 text-emerald-200 ring-emerald-500/30' },
  cancelled: { label: 'Cancelled', tone: 'bg-slate-800 text-slate-400 ring-slate-700' },
};

function statusDetail(k) {
  if (k.status === 'overdue') return `Grace ended ${fmtDate(k.graceEndsAt)}`;
  if (k.status === 'grace') return `${plural(k.graceDaysLeft, 'day')} of grace left (until ${fmtDate(k.graceEndsAt)})`;
  if (k.status === 'due_soon') return k.daysToDue === 0 ? 'Due today' : `In ${plural(k.daysToDue, 'day')}`;
  if (k.status === 'paid') return `In ${plural(k.daysToDue, 'day')}`;
  return '';
}

function StatusPill({ status }) {
  const s = STATUS[status] || STATUS.paid;
  return <span className={`inline-block rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${s.tone}`}>{s.label}</span>;
}

const input =
  'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2 text-sm text-white focus:border-sky-500 focus:outline-none';
const btn = 'rounded-lg border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const primary = 'rounded-lg bg-sky-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50';

function Field({ label, hint, children }) {
  return (
    <label className="block text-sm text-slate-300">
      {label}
      {children}
      {hint ? <span className="mt-1 block text-xs text-slate-500">{hint}</span> : null}
    </label>
  );
}

const EMPTY = {
  customerName: '',
  phone: '',
  email: '',
  kitNumber: '',
  starlinkAccount: '',
  location: '',
  planName: '',
  price: '',
  nextDueDate: '',
  billingDay: '',
  graceDays: '21',
  periodMonths: '1',
  smsReminders: true,
  notes: '',
};

function KitFormModal({ open, kit, onClose, onSaved }) {
  const [f, setF] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return;
    setErr('');
    setF(
      kit
        ? {
            customerName: kit.customerName || '',
            phone: kit.phone || '',
            email: kit.email || '',
            kitNumber: kit.kitNumber || '',
            starlinkAccount: kit.starlinkAccount || '',
            location: kit.location || '',
            planName: kit.planName || '',
            price: kit.priceCents ? String(kit.priceCents / 100) : '',
            nextDueDate: dayInput(kit.nextDueDate),
            billingDay: String(kit.billingDay || ''),
            graceDays: String(kit.graceDays ?? 21),
            periodMonths: String(kit.periodMonths || 1),
            smsReminders: kit.smsReminders !== false,
            notes: kit.notes || '',
          }
        : EMPTY
    );
  }, [open, kit]);

  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const dueDay = f.nextDueDate ? Number(f.nextDueDate.slice(8, 10)) : null;

  async function save() {
    setBusy(true);
    setErr('');
    try {
      const body = {
        customerName: f.customerName,
        phone: f.phone,
        email: f.email,
        kitNumber: f.kitNumber,
        starlinkAccount: f.starlinkAccount,
        location: f.location,
        planName: f.planName,
        priceCents: Math.round((Number(f.price) || 0) * 100),
        graceDays: f.graceDays,
        periodMonths: f.periodMonths,
        smsReminders: f.smsReminders,
        notes: f.notes,
      };
      if (!kit || f.nextDueDate !== dayInput(kit.nextDueDate)) body.nextDueDate = f.nextDueDate;
      if (f.billingDay && Number(f.billingDay) !== (kit ? kit.billingDay : dueDay)) body.billingDay = f.billingDay;
      const saved = await apiFetch(kit ? `/api/starlink-kits/${kit._id}` : '/api/starlink-kits', {
        method: kit ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      onSaved(saved);
    } catch (e) {
      setErr(e.message || 'Could not save');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      size="lg"
      title={kit ? `Edit ${kit.kitNumber}` : 'Add Starlink kit'}
      subtitle="The renewal date stays on the same day every month, even when a customer pays late."
      footer={
        <>
          <button type="button" className={btn} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={primary}
            disabled={busy || !f.customerName.trim() || !f.kitNumber.trim() || !f.nextDueDate}
            onClick={save}
          >
            {busy ? 'Saving…' : kit ? 'Save' : 'Add kit'}
          </button>
        </>
      }
    >
      {err && (
        <p className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Customer name">
          <input className={input} value={f.customerName} onChange={set('customerName')} />
        </Field>
        <Field label="Phone" hint="Reminders and the renew link go here.">
          <input className={input} type="tel" value={f.phone} onChange={set('phone')} placeholder="024 123 4567" />
        </Field>
        <Field label="Kit number">
          <input className={`${input} font-mono uppercase`} value={f.kitNumber} onChange={set('kitNumber')} placeholder="KIT304125361" />
        </Field>
        <Field label="Starlink account (optional)">
          <input className={`${input} font-mono`} value={f.starlinkAccount} onChange={set('starlinkAccount')} placeholder="ACC-…" />
        </Field>
        <Field label="Plan (optional)">
          <input className={input} value={f.planName} onChange={set('planName')} placeholder="Residential, Roam 50GB…" />
        </Field>
        <Field label="Location (optional)">
          <input className={input} value={f.location} onChange={set('location')} />
        </Field>
        <Field label="Price per period (GHS)" hint="What the customer pays you. Needed for online renewal.">
          <input className={input} type="number" min="0" step="0.01" value={f.price} onChange={set('price')} />
        </Field>
        <Field
          label="Next renewal date"
          hint={dueDay ? `Billing day: the ${dueDay}${dueDay > 28 ? ' (last day in shorter months)' : ''} of each month.` : 'The date this kit is next due.'}
        >
          <input className={input} type="date" value={f.nextDueDate} onChange={set('nextDueDate')} />
        </Field>
        <Field label="Grace days" hint="Days after the renewal date to pay before it is overdue. 21 = 3 weeks.">
          <input className={input} type="number" min="0" max="90" value={f.graceDays} onChange={set('graceDays')} />
        </Field>
        <Field label="Months per period">
          <input className={input} type="number" min="1" max="12" value={f.periodMonths} onChange={set('periodMonths')} />
        </Field>
        <Field label="Email (optional)">
          <input className={input} type="email" value={f.email} onChange={set('email')} />
        </Field>
        <Field label="Billing day (optional)" hint="Only if it differs from the date's day, e.g. due on the 31st but the next date is 28 Feb.">
          <input className={input} type="number" min="1" max="31" value={f.billingDay} onChange={set('billingDay')} placeholder={dueDay ? String(dueDay) : ''} />
        </Field>
      </div>
      <label className="mt-4 flex items-start gap-2 text-sm text-slate-300">
        <input type="checkbox" className="mt-1" checked={f.smsReminders} onChange={set('smsReminders')} />
        <span>
          SMS reminders to the customer
          <span className="block text-xs text-slate-500">7, 3 and 1 day before, on the day, then during grace.</span>
        </span>
      </label>
      <Field label="Notes">
        <textarea className={input} rows={2} value={f.notes} onChange={set('notes')} />
      </Field>
    </Modal>
  );
}

function RenewModal({ open, kit, onClose, onDone }) {
  const [periods, setPeriods] = useState(1);
  const [method, setMethod] = useState('cash');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open || !kit) return;
    setPeriods(1);
    setMethod('cash');
    setAmount(kit.priceCents ? String(kit.priceCents / 100) : '');
    setNote('');
    setNotify(Boolean(kit.phone));
    setErr('');
  }, [open, kit]);

  if (!kit) return null;
  const n = Math.min(12, Math.max(1, Number(periods) || 1));
  const toDue = addBillingMonths(kit.nextDueDate, n * (kit.periodMonths || 1), kit.billingDay);

  async function renew() {
    setBusy(true);
    setErr('');
    try {
      const saved = await apiFetch(`/api/starlink-kits/${kit._id}/renew`, {
        method: 'POST',
        body: JSON.stringify({
          periods: n,
          method,
          amountCents: Math.round((Number(amount) || 0) * 100),
          note,
          notifyCustomer: notify,
        }),
      });
      onDone(saved);
    } catch (e) {
      setErr(e.message || 'Could not renew');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title={`Renew ${kit.kitNumber}`}
      subtitle={`${kit.customerName}${kit.planName ? ` · ${kit.planName}` : ''}`}
      footer={
        <>
          <button type="button" className={btn} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={primary} disabled={busy} onClick={renew}>
            {busy ? 'Saving…' : `Record ${plural(n, 'period')} paid`}
          </button>
        </>
      }
    >
      {err && (
        <p className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      )}
      <p className="mb-4 rounded-lg border border-slate-700 bg-slate-950/40 px-3 py-2 text-sm text-slate-300">
        Renewal date moves from <span className="font-medium text-white">{fmtDate(kit.nextDueDate)}</span> to{' '}
        <span className="font-medium text-emerald-300">{fmtDate(toDue)}</span>
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Periods paid">
          <input
            className={input}
            type="number"
            min="1"
            max="12"
            value={periods}
            onChange={(e) => {
              setPeriods(e.target.value);
              const p = Math.min(12, Math.max(1, Number(e.target.value) || 1));
              if (kit.priceCents) setAmount(String((kit.priceCents * p) / 100));
            }}
          />
        </Field>
        <Field label="Paid by">
          <select className={input} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">Cash</option>
            <option value="momo">MoMo to the office</option>
            <option value="bank">Bank</option>
            <option value="other">Other</option>
          </select>
        </Field>
        <Field label="Amount received (GHS)">
          <input className={input} type="number" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Note (optional)">
          <input className={input} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <label className="mt-4 flex items-center gap-2 text-sm text-slate-300">
        <input type="checkbox" checked={notify} disabled={!kit.phone} onChange={(e) => setNotify(e.target.checked)} />
        SMS the customer their next renewal date
      </label>
      <p className="mt-3 text-xs text-slate-500">
        Customers who pay online are renewed on their own; use this for cash and other payments.
      </p>
    </Modal>
  );
}

function DetailsModal({ open, kitId, isAdmin, onClose, onChanged, onEdit, onRenew }) {
  const [kit, setKit] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(() => {
    if (!kitId) return;
    apiFetch(`/api/starlink-kits/${kitId}`)
      .then(setKit)
      .catch((e) => setErr(e.message || 'Could not load'));
  }, [kitId]);

  useEffect(() => {
    if (!open) return;
    setKit(null);
    setErr('');
    setCopied(false);
    load();
  }, [open, load]);

  async function act(path, opts, confirmText) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setErr('');
    try {
      const out = await apiFetch(path, opts);
      onChanged();
      if (opts.method === 'DELETE') onClose();
      else setKit((k) => ({ ...k, ...out }));
    } catch (e) {
      setErr(e.message || 'Could not save');
    } finally {
      setBusy(false);
    }
  }

  const last = kit?.renewals?.[kit.renewals.length - 1];

  return (
    <Modal open={open} onClose={busy ? undefined : onClose} size="lg" title={kit ? kit.kitNumber : 'Kit'} subtitle={kit?.customerName}>
      {err && (
        <p className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      )}
      {!kit ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div className="space-y-5 text-sm">
          <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
            <p>
              <span className="text-slate-500">Renewal date</span>
              <br />
              <span className="text-white">{fmtDate(kit.nextDueDate)}</span> <StatusPill status={kit.status} />
              <span className="block text-xs text-slate-400">{statusDetail(kit)}</span>
            </p>
            <p>
              <span className="text-slate-500">Price</span>
              <br />
              <span className="text-white">{fmtMoney(kit.priceCents, kit.currency)}</span>
              <span className="text-slate-500"> / {kit.periodMonths > 1 ? `${kit.periodMonths} months` : 'month'}</span>
            </p>
            <p>
              <span className="text-slate-500">Phone</span>
              <br />
              <span className="text-white">{kit.phone || '—'}</span>
            </p>
            <p>
              <span className="text-slate-500">Starlink account</span>
              <br />
              <span className="font-mono text-white">{kit.starlinkAccount || '—'}</span>
            </p>
            <p className="sm:col-span-2">
              <span className="text-slate-500">Online renew link (ID {kit.renewCode})</span>
              <br />
              <span className="break-all font-mono text-xs text-sky-300">{kit.renewUrl}</span>{' '}
              <button
                type="button"
                className="ml-1 text-xs text-sky-400 hover:underline"
                onClick={() => {
                  navigator.clipboard?.writeText(kit.renewUrl).then(() => setCopied(true));
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            </p>
            {kit.notes ? <p className="sm:col-span-2 text-slate-300">{kit.notes}</p> : null}
          </div>

          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn} onClick={() => onRenew(kit)} disabled={busy || kit.cancelled}>
              Renew
            </button>
            <button type="button" className={btn} onClick={() => onEdit(kit)} disabled={busy}>
              Edit
            </button>
            <button
              type="button"
              className={btn}
              disabled={busy}
              onClick={() =>
                act(`/api/starlink-kits/${kit._id}`, { method: 'PATCH', body: JSON.stringify({ cancelled: !kit.cancelled }) },
                  kit.cancelled ? null : 'Stop tracking this kit? No more reminders will be sent. You can switch it back on later.')
              }
            >
              {kit.cancelled ? 'Track again' : 'Stop tracking'}
            </button>
            {isAdmin && last && last.method !== 'online' ? (
              <button
                type="button"
                className={btn}
                disabled={busy}
                onClick={() =>
                  act(`/api/starlink-kits/${kit._id}/undo-renewal`, { method: 'POST' },
                    `Undo the last renewal? The renewal date goes back to ${fmtDate(last.fromDue)}.`)
                }
              >
                Undo last renewal
              </button>
            ) : null}
            {isAdmin ? (
              <button
                type="button"
                className="rounded-lg border border-red-500/40 px-3 py-1.5 text-xs text-red-200 hover:bg-red-500/10 disabled:opacity-50"
                disabled={busy}
                onClick={() =>
                  act(`/api/starlink-kits/${kit._id}`, { method: 'DELETE' },
                    `Delete ${kit.kitNumber} and its renewal history? This cannot be undone. Use "Stop tracking" to keep the history.`)
                }
              >
                Delete
              </button>
            ) : null}
          </div>

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Renewals</h3>
            {kit.renewals?.length ? (
              <ul className="divide-y divide-slate-800 rounded-lg border border-slate-800">
                {[...kit.renewals].reverse().map((r, i) => (
                  <li key={i} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <span className="text-slate-300">
                      {fmtDate(r.fromDue)} → <span className="text-white">{fmtDate(r.toDue)}</span>
                      <span className="text-slate-500"> · {r.method === 'online' ? 'Paid online' : r.method}</span>
                      {r.note ? <span className="text-slate-500"> · {r.note}</span> : null}
                    </span>
                    <span className="text-xs text-slate-500">
                      {fmtMoney(r.amountCents, kit.currency)} · {fmtDate(r.at)}
                      {r.by ? ` · ${r.by}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-slate-500">No renewals recorded yet.</p>
            )}
          </div>

          {kit.payments?.length ? (
            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Online payments</h3>
              <ul className="divide-y divide-slate-800 rounded-lg border border-slate-800">
                {kit.payments.map((p) => (
                  <li key={p._id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                    <span className="text-slate-300">
                      {new Date(p.createdAt).toLocaleString('en-GB', { timeZone: 'Africa/Accra' })} · {p.customerPhone}
                    </span>
                    <span className={p.status === 'paid' ? 'text-emerald-300' : p.status === 'failed' ? 'text-red-300' : 'text-slate-400'}>
                      {fmtMoney(p.amountCents, p.currency)} · {p.status}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}

const FILTERS = [
  { id: 'attention', label: 'Needs renewing', match: (k) => k.status === 'grace' || k.status === 'overdue' },
  { id: 'due_soon', label: 'Due in 7 days', match: (k) => k.status === 'due_soon' },
  { id: 'paid', label: 'Paid up', match: (k) => k.status === 'paid' },
  { id: 'all', label: 'All', match: (k) => k.status !== 'cancelled' },
  { id: 'cancelled', label: 'Cancelled', match: (k) => k.status === 'cancelled' },
];

export function StarlinkKitsPage() {
  const [data, setData] = useState({ kits: [], summary: null });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [role, setRole] = useState(null);
  const [form, setForm] = useState({ open: false, kit: null });
  const [renewing, setRenewing] = useState(null);
  const [details, setDetails] = useState(null);
  const [reminderNote, setReminderNote] = useState('');

  const load = useCallback(() => {
    apiFetch('/api/starlink-kits')
      .then((d) => {
        setData(d);
        setErr('');
      })
      .catch((e) => setErr(e.message || 'Could not load kits'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
    apiFetch('/api/auth/me')
      .then((m) => setRole(m?.admin?.role || null))
      .catch(() => setRole(null));
  }, [load]);

  const isAdmin = role === 'super_admin' || role === 'org_admin';
  const s = data.summary || { total: 0, paid: 0, due_soon: 0, grace: 0, overdue: 0, cancelled: 0 };

  const rows = useMemo(() => {
    const f = FILTERS.find((x) => x.id === filter) || FILTERS[3];
    const needle = q.trim().toLowerCase();
    return data.kits.filter(
      (k) =>
        f.match(k) &&
        (!needle ||
          [k.customerName, k.kitNumber, k.phone, k.starlinkAccount, k.location, k.renewCode]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(needle)))
    );
  }, [data.kits, filter, q]);

  async function sendReminders() {
    setReminderNote('Sending…');
    try {
      const r = await apiFetch('/api/starlink-kits/reminders/run', { method: 'POST' });
      setReminderNote(
        r.sent || r.adminDigests
          ? `Sent ${plural(r.sent, 'customer reminder')}${r.adminDigests ? ' and the admin list' : ''}.`
          : 'Nothing to send today: every reminder due today has already gone out.'
      );
    } catch (e) {
      setReminderNote(e.message || 'Could not send reminders');
    }
  }

  const cards = [
    { id: 'attention', label: 'Needs renewing', value: s.grace + s.overdue, sub: `${s.grace} in grace · ${s.overdue} overdue`, tone: s.grace + s.overdue ? 'text-amber-300' : 'text-white' },
    { id: 'due_soon', label: 'Due in 7 days', value: s.due_soon, tone: 'text-sky-300' },
    { id: 'paid', label: 'Paid up', value: s.paid, tone: 'text-emerald-300' },
    { id: 'all', label: 'All kits', value: s.total, tone: 'text-white' },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-white">Starlink kits</h1>
          <p className="mt-1 text-sm text-slate-400">
            Each kit renews on the same day every month. Customers get reminders and can renew online with their renew ID.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isAdmin ? (
            <button type="button" className={btn} onClick={sendReminders}>
              Send today&apos;s reminders
            </button>
          ) : null}
          <button type="button" className={primary} onClick={() => setForm({ open: true, kit: null })}>
            Add kit
          </button>
        </div>
      </div>
      {reminderNote ? <p className="text-sm text-slate-400">{reminderNote}</p> : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => setFilter(c.id)}
            className={`rounded-xl border px-4 py-3 text-left transition ${
              filter === c.id ? 'border-sky-500/60 bg-sky-500/5' : 'border-slate-800 bg-slate-900/60 hover:border-slate-700'
            }`}
          >
            <span className="block text-xs text-slate-400">{c.label}</span>
            <span className={`mt-1 block text-2xl font-semibold ${c.tone}`}>{c.value}</span>
            {c.sub ? <span className="block text-[11px] text-slate-500">{c.sub}</span> : null}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
              filter === f.id ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            {f.label}
          </button>
        ))}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search name, kit, phone…"
          className="ml-auto w-full rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-1.5 text-sm text-white sm:w-64"
        />
      </div>

      {err && (
        <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      )}

      <div className="overflow-x-auto rounded-xl border border-slate-800">
        <table className="w-full min-w-[760px] text-sm">
          <thead className="bg-slate-900/80 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Customer</th>
              <th className="px-4 py-2.5">Kit</th>
              <th className="px-4 py-2.5">Renewal date</th>
              <th className="px-4 py-2.5">Status</th>
              <th className="px-4 py-2.5 text-right">Price</th>
              <th className="px-4 py-2.5" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                  Loading…
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                  {data.kits.length ? 'No kits in this list.' : 'No kits yet. Add your first Starlink kit.'}
                </td>
              </tr>
            ) : (
              rows.map((k) => (
                <tr key={k._id} className="hover:bg-slate-900/50">
                  <td className="px-4 py-2.5">
                    <button type="button" className="text-left text-white hover:underline" onClick={() => setDetails(k._id)}>
                      {k.customerName}
                    </button>
                    <span className="block text-xs text-slate-500">{k.phone || 'No phone'}</span>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className="font-mono text-slate-200">{k.kitNumber}</span>
                    <span className="block text-xs text-slate-500">{k.planName || '—'}</span>
                  </td>
                  <td className="px-4 py-2.5 text-slate-200">{fmtDate(k.nextDueDate)}</td>
                  <td className="px-4 py-2.5">
                    <StatusPill status={k.status} />
                    <span className="block text-xs text-slate-500">{statusDetail(k)}</span>
                  </td>
                  <td className="px-4 py-2.5 text-right text-slate-200">{k.priceCents ? fmtMoney(k.priceCents, k.currency) : '—'}</td>
                  <td className="px-4 py-2.5 text-right">
                    <div className="flex justify-end gap-2">
                      {k.status !== 'cancelled' ? (
                        <button type="button" className={btn} onClick={() => setRenewing(k)}>
                          Renew
                        </button>
                      ) : null}
                      <button type="button" className={btn} onClick={() => setDetails(k._id)}>
                        Details
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <KitFormModal
        open={form.open}
        kit={form.kit}
        onClose={() => setForm({ open: false, kit: null })}
        onSaved={() => {
          setForm({ open: false, kit: null });
          load();
        }}
      />
      <RenewModal
        open={Boolean(renewing)}
        kit={renewing}
        onClose={() => setRenewing(null)}
        onDone={() => {
          setRenewing(null);
          load();
        }}
      />
      <DetailsModal
        open={Boolean(details)}
        kitId={details}
        isAdmin={isAdmin}
        onClose={() => setDetails(null)}
        onChanged={load}
        onEdit={(kit) => {
          setDetails(null);
          setForm({ open: true, kit });
        }}
        onRenew={(kit) => {
          setDetails(null);
          setRenewing(kit);
        }}
      />
    </div>
  );
}

