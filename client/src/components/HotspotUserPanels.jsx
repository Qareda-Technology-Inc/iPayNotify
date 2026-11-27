import { useEffect, useState } from 'react';
import { apiFetch } from '../api.js';
import { routerDisplayName } from '../utils/routerDisplayName.js';
import { Modal } from './Modal.jsx';

const inputCls =
  'w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-slate-100 outline-none ring-emerald-500/40 focus:ring-2';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;

function money(cents, currency = 'GHS') {
  const n = Number(cents);
  if (!Number.isFinite(n)) return '';
  return `${currency} ${(n / 100).toFixed(2)}`;
}

/** "25" or "25.50" → cents; blank → undefined (the server uses the site's plan price). */
function centsFrom(value) {
  const s = String(value ?? '').trim();
  if (!s) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return Math.round(n * 100);
}

function useHotspotServers(routerId, onError) {
  const [servers, setServers] = useState([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!routerId) {
      setServers([]);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    apiFetch(`/api/hotspot/routers/${routerId}/servers`)
      .then((data) => {
        if (!cancelled) setServers(Array.isArray(data?.servers) ? data.servers : []);
      })
      .catch((e) => {
        if (cancelled) return;
        setServers([]);
        onError(e.message || 'Could not load hotspot servers');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [routerId, onError]);
  return { servers, loading };
}

/** Add a named hotspot user (e.g. "richmond") on a plan, instead of generating tickets. */
export function AddHotspotUserPanel({ routers, packages, onError, onInfo, onCreated }) {
  const [routerId, setRouterId] = useState('');
  const [hotspotServer, setHotspotServer] = useState('');
  const [packageId, setPackageId] = useState('');
  const [username, setUsername] = useState('');
  const [passwordMode, setPasswordMode] = useState(/** @type {'none'|'auto'|'own'} */ ('none'));
  const [password, setPassword] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [amount, setAmount] = useState('');
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState(null);
  const { servers, loading: serversLoading } = useHotspotServers(routerId, onError);

  useEffect(() => {
    setRouterId((id) => id || (routers[0]?._id ? String(routers[0]._id) : ''));
  }, [routers]);
  useEffect(() => {
    setPackageId((pid) =>
      pid && packages.some((p) => String(p._id) === pid) ? pid : packages[0]?._id ? String(packages[0]._id) : ''
    );
  }, [packages]);
  useEffect(() => {
    setHotspotServer((cur) => {
      if (cur && servers.some((s) => s.name === cur)) return cur;
      return (servers.find((s) => !s.disabled) || servers[0])?.name || '';
    });
  }, [servers]);

  const plan = packages.find((p) => String(p._id) === String(packageId));
  const nameOk = NAME_RE.test(username.trim());

  async function onSubmit(e) {
    e.preventDefault();
    onError('');
    onInfo('');
    setCreated(null);
    const amountCents = centsFrom(amount);
    if (Number.isNaN(amountCents)) {
      onError('Amount received must be a number, e.g. 20 or 20.50.');
      return;
    }
    setSaving(true);
    try {
      const out = await apiFetch('/api/hotspot/users', {
        method: 'POST',
        body: JSON.stringify({
          routerId,
          hotspotServer,
          packageId,
          username: username.trim(),
          ...(passwordMode === 'auto' ? { generatePassword: true } : {}),
          ...(passwordMode === 'own' ? { password } : {}),
          customerName: customerName.trim() || undefined,
          customerPhone: customerPhone.trim() || undefined,
          ...(amountCents !== undefined ? { amountCents } : {}),
        }),
      });
      setCreated(out);
      onInfo(
        `Added user ${out.user.code} on ${plan?.name || 'the plan'}` +
          (out.sale ? ` — recorded as a sale of ${money(out.sale.amountCents, plan?.currency)}.` : '.')
      );
      if (!out.pushedToRouter) {
        onError(
          `${out.user.code} was saved but not added to the router${out.routerError ? ` (${out.routerError})` : ''}. ` +
            'Use “Sync” on the user once the router is online.'
        );
      }
      setUsername('');
      setPassword('');
      setCustomerName('');
      setCustomerPhone('');
      setAmount('');
      await onCreated(out);
    } catch (err) {
      onError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5 shadow-xl">
      <h3 className="text-sm font-semibold text-white">Add a user</h3>
      <p className="mt-1 text-xs text-slate-400">
        For customers who log in with their own name instead of a ticket. When the plan runs out, use{' '}
        <strong className="text-slate-300">Renew</strong> on the user — the name stays the same.
      </p>
      <form onSubmit={onSubmit} className="mt-4 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">User name</span>
            <input
              className={`${inputCls} font-mono`}
              value={username}
              onChange={(e) => setUsername(e.target.value.replace(/\s/g, ''))}
              placeholder="e.g. richmond"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={32}
              required
            />
            <span className={`mt-1.5 block text-xs ${username && !nameOk ? 'text-amber-300' : 'text-slate-500'}`}>
              3–32 letters or numbers, no spaces. Typed exactly the same on the login page.
            </span>
          </label>
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Password</span>
            <select className={inputCls} value={passwordMode} onChange={(e) => setPasswordMode(e.target.value)}>
              <option value="none">No password — name only</option>
              <option value="auto">Make one for me</option>
              <option value="own">Type a password</option>
            </select>
            {passwordMode === 'own' && (
              <input
                className={`${inputCls} mt-2 font-mono`}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password"
                autoComplete="new-password"
                maxLength={32}
                required
              />
            )}
          </label>
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Plan</span>
            <select className={inputCls} value={packageId} onChange={(e) => setPackageId(e.target.value)} required>
              {packages.length === 0 ? (
                <option value="">No hotspot plans — add one under Packages</option>
              ) : (
                packages.map((p) => (
                  <option key={p._id} value={p._id}>
                    {p.name}
                  </option>
                ))
              )}
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Amount received (GHS)</span>
            <input
              className={inputCls}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              placeholder={plan ? `Plan price (${money(plan.priceCents, plan.currency)})` : 'Plan price'}
            />
            <span className="mt-1.5 block text-xs text-slate-500">Leave blank for the site’s plan price. 0 if free.</span>
          </label>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Router</span>
            <select className={inputCls} value={routerId} onChange={(e) => setRouterId(e.target.value)} required>
              {routers.map((r) => (
                <option key={r._id} value={r._id}>
                  {routerDisplayName(r)}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Hotspot server</span>
            <select
              className={inputCls}
              value={hotspotServer}
              onChange={(e) => setHotspotServer(e.target.value)}
              disabled={serversLoading}
            >
              <option value="">{serversLoading ? 'Loading servers…' : 'Any hotspot server on this router'}</option>
              {servers.map((s) => (
                <option key={s.name} value={s.name} disabled={s.disabled}>
                  {s.name}
                  {s.disabled ? ' (disabled)' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Customer name (optional)</span>
            <input className={inputCls} value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
          </label>
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-300">Phone (optional)</span>
            <input
              className={inputCls}
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
              inputMode="tel"
              placeholder="e.g. 0244123456"
            />
            <span className="mt-1.5 block text-xs text-slate-500">They get their login details by SMS.</span>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={saving || !nameOk || !packageId || !routerId}
            className="rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {saving ? 'Adding…' : 'Add user'}
          </button>
          {created && (
            <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-100">
              User name <strong className="font-mono">{created.user.code}</strong>
              {created.user.password ? (
                <>
                  {' '}
                  · password <strong className="font-mono">{created.user.password}</strong>
                </>
              ) : (
                ' · no password'
              )}
            </p>
          )}
        </div>
      </form>
    </section>
  );
}

/** Give a named user a fresh period, on the same plan or another one. */
export function RenewHotspotUserModal({ user, packages, onClose, onRenewed }) {
  const [packageId, setPackageId] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!user) return;
    setPackageId(String(user.packageId?._id || user.packageId || packages[0]?._id || ''));
    setAmount('');
    setError('');
  }, [user, packages]);

  const plan = packages.find((p) => String(p._id) === String(packageId));

  async function onSubmit(e) {
    e.preventDefault();
    const amountCents = centsFrom(amount);
    if (Number.isNaN(amountCents)) {
      setError('Amount received must be a number, e.g. 20 or 20.50.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const out = await apiFetch(`/api/hotspot/users/${user._id}/renew`, {
        method: 'POST',
        body: JSON.stringify({ packageId, ...(amountCents !== undefined ? { amountCents } : {}) }),
      });
      await onRenewed(out, plan);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={Boolean(user)}
      onClose={() => !busy && onClose()}
      title={user ? `Renew ${user.code}` : 'Renew'}
      subtitle="Starts a fresh period. The time and data start again at their next login."
      size="sm"
    >
      <form onSubmit={onSubmit} className="space-y-4">
        <label className="block text-sm">
          <span className="mb-1.5 block font-medium text-slate-300">Plan</span>
          <select className={inputCls} value={packageId} onChange={(e) => setPackageId(e.target.value)} required>
            {packages.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          <span className="mb-1.5 block font-medium text-slate-300">Amount received (GHS)</span>
          <input
            className={inputCls}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            inputMode="decimal"
            placeholder={plan ? `Plan price (${money(plan.priceCents, plan.currency)})` : 'Plan price'}
          />
          <span className="mt-1.5 block text-xs text-slate-500">Leave blank for the site’s plan price. 0 if free.</span>
        </label>
        {error && (
          <p role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => !busy && onClose()}
            className="rounded-lg border border-slate-600 px-4 py-2 text-sm text-slate-300 hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || !packageId}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {busy ? 'Renewing…' : 'Renew'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
