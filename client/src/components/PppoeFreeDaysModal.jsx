import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { Modal } from './Modal.jsx';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function monthDefaults(d = new Date()) {
  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return { label: `${MONTHS[d.getMonth()]} ${d.getFullYear()} free month`, days: daysInMonth };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Only org admins (and super admins) may give free days; staff never see the button. */
export function useCanGiveFreeDays() {
  const [ok, setOk] = useState(false);
  useEffect(() => {
    apiFetch('/api/auth/me')
      .then((m) => setOk(['super_admin', 'org_admin'].includes(m?.admin?.role)))
      .catch(() => setOk(false));
  }, []);
  return ok;
}

export function PppoeFreeDaysModal({ open, onClose, onDone }) {
  const [label, setLabel] = useState('');
  const [days, setDays] = useState(31);
  const [withEnded, setWithEnded] = useState(false);
  const [endedWithin, setEndedWithin] = useState(30);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!open) return;
    const d = monthDefaults();
    setLabel(d.label);
    setDays(d.days);
    setWithEnded(false);
    setEndedWithin(30);
    setPreview(null);
    setResult(null);
    setErr('');
  }, [open]);

  const body = (dryRun) => JSON.stringify({
    label,
    days: Number(days),
    includeExpiredWithinDays: withEnded ? Number(endedWithin) : 0,
    dryRun,
  });

  async function check() {
    setBusy(true);
    setErr('');
    try {
      setPreview(await apiFetch('/api/pppoe/free-days', { method: 'POST', body: body(true) }));
    } catch (e) {
      setErr(e.message || 'Could not check');
    } finally {
      setBusy(false);
    }
  }

  async function give() {
    setBusy(true);
    setErr('');
    try {
      const r = await apiFetch('/api/pppoe/free-days', { method: 'POST', body: body(false) });
      setResult(r);
      onDone?.(r);
    } catch (e) {
      setErr(e.message || 'Could not give free days');
    } finally {
      setBusy(false);
    }
  }

  const editing = () => setPreview(null);
  const total = preview ? preview.active + preview.recentlyEnded : 0;
  const input =
    'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2 text-sm text-white focus:border-amber-500 focus:outline-none';

  let footer;
  if (result) {
    footer = (
      <button type="button" onClick={onClose} className="rounded-lg bg-slate-700 px-4 py-2 text-sm font-medium text-white hover:bg-slate-600">
        Done
      </button>
    );
  } else if (preview) {
    footer = (
      <>
        <button type="button" disabled={busy} onClick={editing} className="rounded-lg border border-slate-600 px-4 py-2 text-sm text-slate-200 hover:bg-slate-800 disabled:opacity-50">
          Back
        </button>
        <button
          type="button"
          disabled={busy || total === 0}
          onClick={give}
          className="rounded-lg bg-gradient-to-r from-amber-500 to-orange-500 px-4 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50"
        >
          {busy ? 'Giving…' : `Give ${plural(total, 'customer')} ${plural(preview.days, 'free day')}`}
        </button>
      </>
    );
  } else {
    footer = (
      <>
        <button type="button" onClick={onClose} className="rounded-lg border border-slate-600 px-4 py-2 text-sm text-slate-200 hover:bg-slate-800">
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !label.trim() || !(Number(days) >= 1)}
          onClick={check}
          className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
        >
          {busy ? 'Checking…' : 'Check who gets it'}
        </button>
      </>
    );
  }

  return (
    <Modal
      open={open}
      onClose={busy ? undefined : onClose}
      title="Give free days"
      subtitle="Every customer's own paid-until date moves forward, whatever day they normally pay."
      footer={<div className="flex justify-end gap-2">{footer}</div>}
    >
      {err && (
        <p className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200" role="alert">
          {err}
        </p>
      )}

      {result ? (
        <div className="space-y-3 text-sm text-slate-300" role="status">
          <p className="rounded-lg border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-emerald-100">
            {result.granted > 0 && <>Gave {plural(result.granted, 'customer')} {plural(result.days, 'free day')}. </>}
            {result.reenabled > 0 && <>Switched {plural(result.reenabled, 'customer')} back on for {plural(result.days, 'day')}. </>}
            {result.granted + result.reenabled === 0 && 'Nobody was changed.'}
          </p>
          {result.changedMeanwhile > 0 && (
            <p className="text-amber-200">
              {plural(result.changedMeanwhile, 'customer')} renewed or changed while this ran and {result.changedMeanwhile === 1 ? 'was' : 'were'} skipped. Run it again with the same name to include them; nobody gets it twice.
            </p>
          )}
          <p className="text-xs text-slate-500">
            Billing already uses the new dates. The routers are being updated in the background; customers who are online stay connected.
          </p>
        </div>
      ) : preview ? (
        <div className="space-y-3 text-sm text-slate-300">
          <p>
            <span className="font-medium text-white">{preview.label}</span> · {plural(preview.days, 'day')}
          </p>
          <ul className="space-y-1.5">
            <li>
              <span className="font-semibold text-white">{preview.active}</span> active{' '}
              {preview.active === 1 ? 'customer gets' : 'customers get'} {plural(preview.days, 'day')} added to their date
            </li>
            {withEnded && (
              <li>
                <span className="font-semibold text-white">{preview.recentlyEnded}</span> recently ended{' '}
                {preview.recentlyEnded === 1 ? 'customer is' : 'customers are'} switched back on for {plural(preview.days, 'day')}
              </li>
            )}
          </ul>
          {(preview.alreadyGiven > 0 || preview.suspended > 0 || preview.endedLongAgo > 0) && (
            <div className="rounded-lg border border-slate-700 bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
              <p className="font-medium text-slate-300">Left out</p>
              {preview.alreadyGiven > 0 && <p>{plural(preview.alreadyGiven, 'customer')} already got this promo</p>}
              {preview.suspended > 0 && <p>{plural(preview.suspended, 'suspended customer')}</p>}
              {preview.endedLongAgo > 0 && (
                <p>
                  {plural(preview.endedLongAgo, 'customer')} whose plan already ended
                  {withEnded ? ` more than ${plural(Number(endedWithin), 'day')} ago` : ''}
                </p>
              )}
            </div>
          )}
          {total === 0 && <p className="text-amber-200">Nobody would get free days with these settings.</p>}
        </div>
      ) : (
        <div className="space-y-4">
          <label className="block text-sm text-slate-300">
            Promo name
            <input className={input} value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />
            <span className="mt-1 block text-xs text-slate-500">
              A customer can only get a promo with the same name once, so pressing it twice is safe.
            </span>
          </label>
          <label className="block text-sm text-slate-300">
            Free days
            <input className={input} type="number" min={1} max={92} value={days} onChange={(e) => setDays(e.target.value)} />
            <span className="mt-1 block text-xs text-slate-500">
              Example: paid until 10 Dec → 10 Jan with 31 days.
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm text-slate-300">
            <input type="checkbox" className="mt-1" checked={withEnded} onChange={(e) => setWithEnded(e.target.checked)} />
            <span>
              Also switch back on customers whose plan ended in the last{' '}
              <input
                type="number"
                min={1}
                max={365}
                value={endedWithin}
                disabled={!withEnded}
                aria-label="Ended within days"
                onChange={(e) => setEndedWithin(e.target.value)}
                className="w-16 rounded border border-slate-700 bg-slate-950/60 px-1.5 py-0.5 text-sm text-white disabled:opacity-50"
              />{' '}
              days
              <span className="block text-xs text-slate-500">They get the free days counted from today.</span>
            </span>
          </label>
        </div>
      )}
    </Modal>
  );
}
