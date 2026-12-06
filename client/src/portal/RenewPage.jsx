import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { formatRemainingFromPaidUntil } from '../utils/remainingTime.js';
import { publicFetch } from '../api.js';
import { usePortalContext, getPortalSlugFromLocation } from './usePortalContext.js';
import { DraftCheckoutPrompt } from './DraftCheckoutPrompt.jsx';
import { HubtelCheckout } from './HubtelCheckout.jsx';
import { PortalBrandHeader } from './PortalBrandHeader.jsx';

function DetailRow({ label, children }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-slate-800/80 py-2.5 last:border-0">
      <span className="shrink-0 text-slate-500">{label}</span>
      <span className="text-right text-slate-100">{children}</span>
    </div>
  );
}

function kitDate(d) {
  if (!d) return '';
  return new Date(d).toLocaleDateString('en-GB', {
    timeZone: 'Africa/Accra',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

const NO_PRICE_PPPOE = 'This line has no renewal price. Ask your ISP to link a PPPoE package with a price.';
const NO_PRICE_KIT = 'This Starlink kit has no renewal price yet. Ask your provider to set it.';
const noPriceMessage = (q) => (q?.type === 'starlink' ? NO_PRICE_KIT : NO_PRICE_PPPOE);

/** Starlink kit bill: the renewal date is fixed, so paying late does not move the next one. */
function KitQuote({ quote }) {
  const statusLine =
    quote.status === 'grace'
      ? `Not renewed yet — ${quote.graceDaysLeft} day${quote.graceDaysLeft === 1 ? '' : 's'} left to renew (by ${kitDate(quote.graceEndsAt)})`
      : quote.status === 'overdue'
        ? `Overdue — grace ended ${kitDate(quote.graceEndsAt)}`
        : quote.daysToDue === 0
          ? 'Due today'
          : `Due in ${quote.daysToDue} day${quote.daysToDue === 1 ? '' : 's'}`;
  const tone = quote.status === 'grace' || quote.status === 'overdue' ? 'text-amber-300' : 'text-slate-100';
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-1 text-sm">
      {quote.renewCode ? (
        <DetailRow label="Renew ID">
          <span className="font-mono">{quote.renewCode}</span>
        </DetailRow>
      ) : null}
      <DetailRow label="Starlink kit">
        <span className="font-mono">{quote.kitNumber}</span>
      </DetailRow>
      {quote.customerName ? <DetailRow label="Customer">{quote.customerName}</DetailRow> : null}
      <DetailRow label="Plan">{quote.planName}</DetailRow>
      <DetailRow label="Renewal date">{kitDate(quote.nextDueDate)}</DetailRow>
      <DetailRow label="Status">
        <span className={tone}>{statusLine}</span>
      </DetailRow>
      <DetailRow label="Amount">
        <span className="text-lg font-semibold text-emerald-400">
          {(quote.amountCents / 100).toFixed(2)} {quote.currency}
        </span>
      </DetailRow>
      <DetailRow label="Next renewal after pay">
        <span className="text-emerald-300">{kitDate(quote.nextDueAfterPay)}</span>
      </DetailRow>
    </div>
  );
}

function estimateNewPaidUntil(paidUntil, durationDays) {
  const days = Number(durationDays);
  if (!Number.isFinite(days) || days <= 0) return null;
  const now = Date.now();
  const current = paidUntil ? new Date(paidUntil).getTime() : NaN;
  const base = Number.isFinite(current) && current > now ? current : now;
  return new Date(base + days * 86400000);
}

/**
 * Online renew: platform-unique renew ID (or registered phone).
 * On-site / captive (?r=): PPPoE username still works for that venue only.
 */
export function RenewPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  /* SMS links carry the renew ID (?id=) so the customer lands on their bill, ready to pay. */
  const linkedRenewId = String(searchParams.get('id') || '').trim();
  const { ctx, loading: ctxLoading, error: ctxError } = usePortalContext();
  const [lookupMode, setLookupMode] = useState('renewCode');
  const [lookupValue, setLookupValue] = useState(linkedRenewId);
  const [quote, setQuote] = useState(null);
  const [msisdn, setMsisdn] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  /** A payment for this line is going through or was just paid: { code, message }. */
  const [repeatWarning, setRepeatWarning] = useState(null);
  const [step, setStep] = useState('lookup');
  const [draftCheckout, setDraftCheckout] = useState(null);
  const [hubtelSession, setHubtelSession] = useState(null);
  /** Remember how we found the quote so checkout uses the same key. */
  const [lookupPayload, setLookupPayload] = useState(null);

  const siteReady = Boolean(ctx?.resolved && ctx.router?.id);
  const portalSlug = getPortalSlugFromLocation();
  const renewHome = portalSlug
    ? `/portal/renew?r=${encodeURIComponent(portalSlug)}`
    : '/portal/renew';
  const returnPath = (ref) =>
    `/portal/pay/return?ref=${encodeURIComponent(ref)}${portalSlug ? `&r=${encodeURIComponent(portalSlug)}` : ''}`;

  function buildLookupBody(value) {
    const v = String(value || '').trim();
    if (!v) return null;
    if (lookupMode === 'phone') {
      return { phone: v };
    }
    if (lookupMode === 'secretName') {
      return {
        secretName: v,
        portalSlug: portalSlug || undefined,
      };
    }
    return { renewCode: v };
  }

  function applyQuote(data, body) {
    setQuote(data);
    setLookupPayload(body);
    setMsisdn(String(data?.customerPhone || '').trim());
    setStep('review');
  }

  const autoQuoted = useRef(false);
  useEffect(() => {
    if (!linkedRenewId || autoQuoted.current) return;
    autoQuoted.current = true;
    const body = { renewCode: linkedRenewId };
    setLoading(true);
    publicFetch('/api/public/renew/quote', { method: 'POST', body: JSON.stringify(body) })
      .then((data) => {
        if (data.needsPrice) {
          setError(noPriceMessage(data));
          return;
        }
        applyQuote(data, body);
      })
      .catch((err) => setError(err.message || 'Could not find this renew ID. Check it and try again.'))
      .finally(() => setLoading(false));
  }, [linkedRenewId]);

  async function doQuote(e) {
    e.preventDefault();
    setError('');
    if (lookupMode === 'secretName' && !siteReady) {
      setError(
        'Site not detected for username lookup. Use your renew ID or registered phone instead.'
      );
      return;
    }
    const body = buildLookupBody(lookupValue);
    if (!body) {
      setError('Enter your renew ID, phone, or PPPoE username');
      return;
    }
    setLoading(true);
    setQuote(null);
    try {
      const data = await publicFetch('/api/public/renew/quote', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (data.needsPrice) {
        setError(noPriceMessage(data));
        return;
      }
      applyQuote(data, body);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function doCheckout(e) {
    e.preventDefault();
    setError('');
    const phoneForPay = String(msisdn || quote?.customerPhone || '').trim();
    if (!phoneForPay) {
      setError('Enter the MoMo / mobile money number that will pay.');
      return;
    }
    setLoading(true);
    try {
      const data = await publicFetch('/api/public/renew/checkout', {
        method: 'POST',
        body: JSON.stringify({
          ...(lookupPayload || {}),
          customerMsisdn: phoneForPay,
          customerName: quote?.customerName || undefined,
          ...(repeatWarning ? { payAgain: true } : {}),
        }),
      });
      if (data.mode === 'draft_hubtel') {
        setDraftCheckout(data);
        return;
      }
      if (data.mode === 'hubtel_checkout' && data.purchaseInfo && data.hubtelConfig) {
        setHubtelSession(data);
        return;
      }
      if (!data.checkoutUrl) {
        setError('No payment session returned. Try again or contact support.');
        return;
      }
      window.location.href = data.checkoutUrl;
    } catch (err) {
      if (err.code === 'renewal_payment_pending' || err.code === 'renewal_recently_paid') {
        setRepeatWarning({ code: err.code, message: err.message });
      } else {
        setError(err.message);
      }
    } finally {
      setLoading(false);
    }
  }

  const modes = [
    { id: 'renewCode', label: 'Renew ID' },
    { id: 'phone', label: 'Phone' },
    ...(siteReady ? [{ id: 'secretName', label: 'PPPoE username' }] : []),
  ];

  const inputLabel =
    lookupMode === 'phone'
      ? 'Registered phone'
      : lookupMode === 'secretName'
        ? 'PPPoE username'
        : 'Renew ID';

  const inputPlaceholder =
    lookupMode === 'phone'
      ? 'e.g. 0244123456'
      : lookupMode === 'secretName'
        ? 'Your PPP login name'
        : 'e.g. QF7K2M9P';

  const previewUntil = quote && quote.type !== 'starlink'
    ? estimateNewPaidUntil(quote.paidUntil, quote.durationDays)
    : null;

  return (
    <div className="mx-auto max-w-md px-4 py-10">
      <DraftCheckoutPrompt
        open={!!draftCheckout}
        payload={draftCheckout}
        onClose={() => setDraftCheckout(null)}
        onComplete={(ref) =>
          navigate(
            `/portal/pay/return?ref=${encodeURIComponent(ref)}${
              portalSlug ? `&r=${encodeURIComponent(portalSlug)}` : ''
            }`
          )
        }
      />
      <HubtelCheckout
        open={!!hubtelSession}
        purchaseInfo={hubtelSession?.purchaseInfo}
        hubtelConfig={hubtelSession?.hubtelConfig}
        onClose={() => {
          const ref = hubtelSession?.clientReference;
          if (ref) {
            publicFetch('/api/public/payment/hubtel-client-event', {
              method: 'POST',
              body: JSON.stringify({ clientReference: ref, event: 'cancelled', payload: {} }),
            }).catch(() => {});
          }
          setHubtelSession(null);
          /* MoMo may already be approved on the phone; let the return page confirm with Hubtel. */
          if (ref) navigate(`${returnPath(ref)}&closed=1`);
        }}
        onFailure={(payload) => {
          const ref = hubtelSession?.clientReference;
          if (ref) {
            publicFetch('/api/public/payment/hubtel-client-event', {
              method: 'POST',
              body: JSON.stringify({ clientReference: ref, event: 'failure', payload }),
            }).catch(() => {});
          }
          setHubtelSession(null);
          if (ref) navigate(`${returnPath(ref)}&closed=1`);
          else setError('Payment was not completed. You can try again.');
        }}
        onSuccess={(payload) => {
          const ref = hubtelSession?.clientReference;
          setHubtelSession(null);
          if (ref) {
            publicFetch('/api/public/payment/hubtel-client-event', {
              method: 'POST',
              body: JSON.stringify({ clientReference: ref, event: 'success', payload }),
            }).catch(() => {});
            navigate(returnPath(ref));
          }
        }}
      />
      <PortalBrandHeader
        branding={ctx?.branding}
        routerName={siteReady ? ctx?.router?.name : ''}
        title="Renew service"
        subtitle={
          step === 'lookup'
            ? siteReady
              ? 'Best: use your Renew ID from SMS. Phone or PPPoE username also work at this site.'
              : 'Use your Renew ID from SMS (recommended), or your registered phone.'
            : ''
        }
      />

      {ctxLoading && (
        <p className="mt-2 text-sm text-slate-500">Checking site link…</p>
      )}

      {ctxError && !siteReady && (
        <p className="mt-4 rounded border border-slate-700/80 bg-slate-900/50 px-3 py-2 text-sm text-slate-400">
          {ctxError} You can still renew with your renew ID or phone.
        </p>
      )}

      {step === 'lookup' && (
        <form onSubmit={doQuote} className="mt-8 space-y-4">
          <div className="flex flex-wrap gap-2">
            {modes.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  setLookupMode(m.id);
                  setLookupValue('');
                  setError('');
                }}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                  lookupMode === m.id
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
          <label className="block text-sm">
            <span className="text-slate-300">{inputLabel}</span>
            <input
              required
              value={lookupValue}
              onChange={(e) => setLookupValue(e.target.value)}
              placeholder={inputPlaceholder}
              autoCapitalize={lookupMode === 'renewCode' ? 'characters' : 'off'}
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2.5 font-mono outline-none ring-emerald-500/40 focus:ring-2"
            />
          </label>
          {lookupMode === 'renewCode' && (
            <p className="text-xs text-slate-500">
              Your renew ID looks like QF7K2M9P — check your reminder SMS or ask your ISP. Starlink
              customers can also enter their kit number.
            </p>
          )}
          {lookupMode === 'phone' && (
            <p className="text-xs text-slate-500">
              Use the phone number registered on your account (not always the MoMo wallet).
            </p>
          )}
          {error && (
            <p className="rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            {loading ? 'Looking up…' : 'Look up account'}
          </button>
        </form>
      )}

      {step === 'review' && quote && (
        <form onSubmit={doCheckout} className="mt-8 space-y-4">
          {quote.type === 'starlink' ? (
            <KitQuote quote={quote} />
          ) : (
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-1 text-sm">
            {quote.renewCode ? (
              <DetailRow label="Renew ID">
                <span className="font-mono">{quote.renewCode}</span>
              </DetailRow>
            ) : null}
            <DetailRow label="PPPoE username">
              <span className="font-mono">{quote.secretName}</span>
            </DetailRow>
            {quote.customerName ? (
              <DetailRow label="Customer">{quote.customerName}</DetailRow>
            ) : null}
            {quote.routerName ? (
              <DetailRow label="Site">{quote.routerName}</DetailRow>
            ) : null}
            <DetailRow label="Package">{quote.packageName}</DetailRow>
            {quote.durationDays ? (
              <DetailRow label="Adds">{quote.durationDays} day{quote.durationDays === 1 ? '' : 's'}</DetailRow>
            ) : null}
            <DetailRow label="Amount">
              <span className="text-lg font-semibold text-emerald-400">
                {(quote.amountCents / 100).toFixed(2)} {quote.currency}
              </span>
            </DetailRow>
            {quote.paidUntil ? (
              <>
                <DetailRow label="Expires now">
                  {new Date(quote.paidUntil).toLocaleString()}
                </DetailRow>
                <DetailRow label="Time left">
                  {formatRemainingFromPaidUntil(quote.paidUntil)}
                </DetailRow>
              </>
            ) : null}
            {previewUntil ? (
              <DetailRow label="After pay">
                <span className="text-emerald-300">{previewUntil.toLocaleString()}</span>
              </DetailRow>
            ) : null}
          </div>
          )}

          <label className="block text-sm">
            <span className="text-slate-300">MoMo number to pay with</span>
            <input
              required
              type="tel"
              value={msisdn}
              onChange={(e) => setMsisdn(e.target.value)}
              placeholder="e.g. 0244123456"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2.5 font-mono outline-none ring-emerald-500/40 focus:ring-2"
            />
            <span className="mt-1 block text-xs text-slate-500">
              Hubtel will prompt this number to approve the payment.
            </span>
          </label>

          {error && (
            <p className="rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              {error}
            </p>
          )}
          {repeatWarning && (
            <p
              role="alert"
              className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-100"
            >
              {repeatWarning.message}
            </p>
          )}
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            {loading
              ? 'Please wait…'
              : repeatWarning?.code === 'renewal_recently_paid'
                ? 'Pay for another period'
                : repeatWarning
                  ? 'Pay again anyway'
                  : 'Proceed to checkout'}
          </button>
          <button
            type="button"
            onClick={() => {
              setStep('lookup');
              setQuote(null);
              setLookupPayload(null);
              setMsisdn('');
              setError('');
              setRepeatWarning(null);
            }}
            className="w-full text-sm text-slate-500"
          >
            Back
          </button>
          <a href={renewHome} className="hidden" aria-hidden>
            home
          </a>
        </form>
      )}
    </div>
  );
}
