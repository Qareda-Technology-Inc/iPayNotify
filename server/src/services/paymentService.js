import crypto from 'crypto';
import mongoose from 'mongoose';
import { Transaction, PppoeAccount, PlanPackage, User, Router, HotspotVoucher } from '../models/index.js';
import { resolveDefaultOrganizationId } from '../db/defaultOrganizationId.js';
import { normalizeGhanaMsisdn } from '../utils/phoneGhana.js';
import { normalizeRenewCode } from '../utils/renewCode.js';
import { config } from '../config.js';
import { syncPppoeAccountToRouter } from './pppoeService.js';
import { generateVouchers, pushSavedVouchersToRouter } from './hotspotService.js';
import {
  buildHubtelCheckoutSession,
  fetchHubtelTransactionStatus,
  hubtelAmountMatchesTx,
  hubtelProviderReference,
  resolveHubtelCallbackUrl,
} from '../integrations/hubtel.js';
import {
  chargeMobileMoney,
  momoProviderForMsisdn,
  normalizeMomoProvider,
  submitChargeOtp,
  verifyTransaction as verifyPaystackTransaction,
} from '../integrations/paystack.js';
import { extendPaidUntilByPackage } from '../utils/duration.js';
import { notifyTransactionPaidSms } from './paymentSmsService.js';
import { notifyTransactionPaidAdminEmail } from './paymentAdminNotifyService.js';
import { resolveOrgBilling } from './orgBillingService.js';
import { settlePaidTransactionToWallet } from './orgWalletService.js';
import { sitePlanQuery, sitePriceMap } from './portalContextService.js';
import { applyOrgBillPayment } from './orgPlatformBillingService.js';
import { assertNoRecentRenewalForPortal } from './renewalGuardService.js';
import { fulfillStarlinkRenewalTransaction, notifyStarlinkRenewalPaid } from './starlinkKitService.js';

export function newClientReference() {
  return `QF-${crypto.randomBytes(12).toString('hex')}`;
}

function publicBase() {
  return config.publicAppUrl.replace(/\/$/, '');
}

function mergeTxMeta(tx, patch) {
  const prev = tx.meta && typeof tx.meta === 'object' ? { ...tx.meta } : {};
  tx.meta = { ...prev, ...patch };
}

/** Pending tx + payload for in-app draft checkout UI (test only). */
async function finalizeDraftCheckout(tx, draft) {
  const prev = tx.meta && typeof tx.meta === 'object' ? { ...tx.meta } : {};
  tx.providerReference = 'draft-hubtel';
  tx.meta = { ...prev, paymentUi: 'draft_hubtel' };
  await tx.save();
  return {
    mode: 'draft_hubtel',
    clientReference: tx.clientReference,
    amountGhs: draft.amountGhs,
    amountCents: draft.amountCents,
    currency: draft.currency,
    description: draft.description,
    packageName: draft.packageName,
    merchantName: draft.merchantName,
    customerMsisdn: draft.customerMsisdn,
    customerName: draft.customerName || '',
  };
}

function checkoutResponseFromHubtel(tx, session, extras = {}) {
  if (session.mock && session.checkoutUrl) {
    return {
      clientReference: tx.clientReference,
      checkoutUrl: session.checkoutUrl,
      ...extras,
    };
  }
  return {
    mode: 'hubtel_checkout',
    clientReference: tx.clientReference,
    purchaseInfo: session.purchaseInfo,
    hubtelConfig: session.config,
    ...extras,
  };
}

/**
 * Open the Hubtel checkout (or the test draft checkout) for a pending tx that is already saved.
 * Used by payments that are not PPPoE or hotspot, e.g. Starlink kit renewals.
 */
export async function startHubtelCheckoutForTx(tx, { description, packageName, customerMsisdn, customerName }) {
  const amountGhs = tx.amountCents / 100;
  const billing = await resolveOrgBilling(tx.organizationId);
  if (config.paymentDraftCheckout) {
    return finalizeDraftCheckout(tx, {
      amountGhs,
      amountCents: tx.amountCents,
      currency: tx.currency,
      description,
      packageName,
      merchantName: billing.merchantDisplayName,
      customerMsisdn,
      customerName,
    });
  }
  const session = buildHubtelCheckoutSession({
    amountGhs,
    description: `${billing.merchantDisplayName}: ${description}`,
    customerMsisdn,
    clientReference: tx.clientReference,
    hubtel: billing.hubtel,
    publicAppBaseUrl: publicBase(),
  });
  if (!session.ok) {
    tx.status = 'failed';
    mergeTxMeta(tx, { hubtelError: session.error });
    await tx.save();
    const err = new Error(session.error || 'Could not start payment');
    err.status = session.status || 502;
    throw err;
  }
  mergeTxMeta(tx, {
    hubtelCheckout: true,
    hubtelCallbackUrl: session.config?.callbackUrl || resolveHubtelCallbackUrl(billing.hubtel),
  });
  await tx.save();
  return checkoutResponseFromHubtel(tx, session, {
    amountCents: tx.amountCents,
    currency: tx.currency,
    packageName,
  });
}

function populateRenewAccount(q) {
  return q.populate('packageId').populate('routerId').populate('userId', 'fullName phone');
}

function phoneLookupVariants(raw) {
  const msisdn = normalizeGhanaMsisdn(raw);
  if (!msisdn) return [];
  const local10 = `0${msisdn.slice(3)}`;
  const nine = msisdn.slice(3);
  const digits = String(raw).replace(/\D/g, '');
  return [...new Set([msisdn, local10, nine, digits].filter(Boolean))];
}

/**
 * Resolve one PPPoE line for public renew.
 * Priority: renewCode (global) → phone (exactly one line) → secretName+routerId (site-bound).
 */
export async function findPppoeForRenewal({ renewCode, phone, secretName, routerId } = {}) {
  const code = normalizeRenewCode(renewCode);
  if (code) {
    const account = await populateRenewAccount(PppoeAccount.findOne({ renewCode: code }));
    return account ? [account] : [];
  }

  const phoneVariants = phoneLookupVariants(phone);
  if (phoneVariants.length) {
    const users = await User.find({ phone: { $in: phoneVariants } })
      .select('_id')
      .lean();
    if (!users.length) return [];
    const userIds = users.map((u) => u._id);
    return populateRenewAccount(PppoeAccount.find({ userId: { $in: userIds }, disabled: false }));
  }

  const secret = String(secretName || '').trim();
  const rid = routerId != null ? String(routerId).trim() : '';
  if (!secret) return [];
  /** Multi-tenant: never search usernames across all orgs without a venue. */
  if (!rid || !mongoose.isValidObjectId(rid)) return [];
  return populateRenewAccount(PppoeAccount.find({ secretName: secret, routerId: rid }));
}

function quoteFromAccount(account, pkg) {
  const amountCents = pkg?.priceCents ?? 0;
  const linkedUser =
    account.userId && typeof account.userId === 'object' ? account.userId : null;
  const customerName = String(linkedUser?.fullName || '').trim();
  const customerPhone =
    normalizeGhanaMsisdn(linkedUser?.phone) || String(linkedUser?.phone || '').trim() || '';
  return {
    needRouterSelection: false,
    renewCode: account.renewCode || null,
    secretName: account.secretName,
    packageName: pkg?.name || 'Custom',
    amountCents,
    currency: pkg?.currency || 'GHS',
    durationDays: Number(pkg?.durationDays) > 0 ? Number(pkg.durationDays) : null,
    routerId: String(account.routerId?._id || account.routerId),
    routerName: account.routerId?.name || account.routerId?.comment || null,
    paidUntil: account.paidUntil,
    needsPrice: amountCents <= 0,
    customerName: customerName || null,
    customerPhone: customerPhone || null,
    hasLinkedCustomer: Boolean(linkedUser),
    organizationId: account.organizationId ? String(account.organizationId) : null,
  };
}

async function packageForAccount(account) {
  if (!account.packageId) return null;
  if (account.packageId.priceCents != null) return account.packageId;
  return PlanPackage.findById(account.packageId);
}

/**
 * @param {{ renewCode?: string, phone?: string, secretName?: string, routerId?: string }} input
 */
export async function quotePppoeRenewal(input = {}) {
  const { renewCode, phone, secretName, routerId } = input;
  const hasCode = Boolean(normalizeRenewCode(renewCode));
  const hasPhone = Boolean(normalizeGhanaMsisdn(phone) || String(phone || '').replace(/\D/g, '').length >= 9);
  const hasSecret = Boolean(String(secretName || '').trim());

  if (!hasCode && !hasPhone && !hasSecret) {
    const err = new Error('Enter your renew ID, registered phone, or PPPoE username');
    err.status = 400;
    throw err;
  }

  if (hasSecret && !hasCode && !hasPhone) {
    if (!routerId || !mongoose.isValidObjectId(String(routerId))) {
      const err = new Error(
        'PPPoE username needs your ISP renew link (?r=site), or use your renew ID / phone instead.'
      );
      err.status = 400;
      throw err;
    }
  }

  const matches = await findPppoeForRenewal({ renewCode, phone, secretName, routerId });
  if (matches.length === 0) {
    const err = new Error(
      hasCode
        ? 'No account found for that renew ID'
        : hasPhone
          ? 'No account found for that phone number'
          : 'No PPPoE account found for that username at this site'
    );
    err.status = 404;
    throw err;
  }
  if (matches.length > 1) {
    const err = new Error(
      'Several lines match that phone. Use your renew ID from your ISP (or SMS) instead.'
    );
    err.status = 409;
    throw err;
  }

  const account = matches[0];
  const pkg = await packageForAccount(account);
  return quoteFromAccount(account, pkg);
}

export async function createPppoeRenewalCheckout({
  renewCode,
  phone,
  secretName,
  routerId,
  customerMsisdn,
  customerName,
  payAgain = false,
}) {
  const quote = await quotePppoeRenewal({ renewCode, phone, secretName, routerId });
  if (quote.needsPrice) {
    const err = new Error(
      'This account has no package price — assign a PPPoE package with price in admin'
    );
    err.status = 400;
    throw err;
  }

  const matches = await findPppoeForRenewal({ renewCode, phone, secretName, routerId });
  const account = matches[0];
  if (!account) {
    const err = new Error('No PPPoE account found');
    err.status = 404;
    throw err;
  }
  await assertNoRecentRenewalForPortal(account, { payAgain });
  const pkg = await packageForAccount(account);

  const linkedUser =
    account.userId && typeof account.userId === 'object' ? account.userId : null;
  const resolvedPhone =
    normalizeGhanaMsisdn(customerMsisdn) ||
    normalizeGhanaMsisdn(quote.customerPhone) ||
    normalizeGhanaMsisdn(linkedUser?.phone) ||
    '';
  const resolvedName =
    String(customerName || '').trim() ||
    String(quote.customerName || '').trim() ||
    String(linkedUser?.fullName || '').trim() ||
    '';

  const clientReference = newClientReference();
  const orgId =
    account.organizationId ||
    (pkg?._id
      ? (await PlanPackage.findById(pkg._id).select('organizationId').lean())?.organizationId
      : null) ||
    (await resolveDefaultOrganizationId());
  const tx = await Transaction.create({
    ...(orgId ? { organizationId: orgId } : {}),
    userId: account.userId?._id || account.userId,
    packageId: pkg?._id,
    pppoeAccountId: account._id,
    amountCents: quote.amountCents,
    currency: quote.currency,
    status: 'pending',
    kind: 'renewal',
    clientReference,
    provider: 'hubtel',
    customerPhone: resolvedPhone,
    customerName: resolvedName || undefined,
    meta: {
      secretName: account.secretName,
      renewCode: account.renewCode || undefined,
      fulfillment: 'pending',
    },
  });

  const amountGhs = quote.amountCents / 100;
  const billing = await resolveOrgBilling(orgId);

  if (config.paymentDraftCheckout) {
    return finalizeDraftCheckout(tx, {
      amountGhs,
      amountCents: quote.amountCents,
      currency: quote.currency,
      description: `PPPoE renewal — ${account.secretName}`,
      packageName: quote.packageName,
      merchantName: billing.merchantDisplayName,
      customerMsisdn: resolvedPhone,
      customerName: resolvedName,
    });
  }

  const session = buildHubtelCheckoutSession({
    amountGhs,
    description: `${billing.merchantDisplayName}: PPPoE renewal — ${account.secretName}`,
    customerMsisdn: resolvedPhone,
    clientReference,
    hubtel: billing.hubtel,
    publicAppBaseUrl: publicBase(),
  });
  if (!session.ok) {
    tx.status = 'failed';
    mergeTxMeta(tx, { hubtelError: session.error });
    await tx.save();
    const err = new Error(session.error || 'Could not start payment');
    err.status = session.status || 502;
    throw err;
  }
  mergeTxMeta(tx, {
    hubtelCheckout: true,
    hubtelCallbackUrl: session.config?.callbackUrl || resolveHubtelCallbackUrl(billing.hubtel),
  });
  await tx.save();
  return checkoutResponseFromHubtel(tx, session, {
    amountCents: quote.amountCents,
    currency: quote.currency,
    packageName: quote.packageName,
  });
}

/** `$(server-name)` from the login page; unreplaced placeholders and junk are dropped. */
function cleanHotspotServerName(value) {
  const s = String(value || '').trim();
  if (!s || s.length > 64 || s.includes('$(') || /[\u0000-\u001f"\\]/.test(s)) return '';
  return s;
}

export async function createHotspotPurchaseCheckout({
  packageId,
  routerId,
  hotspotServer,
  customerMsisdn,
  customerName,
  momoProvider,
}) {
  const pkg = await PlanPackage.findById(packageId);
  if (!pkg || pkg.kind !== 'hotspot') {
    const err = new Error('Invalid hotspot package');
    err.status = 400;
    throw err;
  }
  /* The portal only lists active plans; refuse a deactivated one posted by id. */
  if (pkg.isActive === false) {
    const err = new Error('This package is no longer available');
    err.status = 400;
    throw err;
  }
  /* This site's own price when it has one, so each site charges what its pages show. */
  const amountCents = (await sitePriceMap(routerId)).get(String(pkg._id)) ?? pkg.priceCents ?? 0;
  if (amountCents <= 0) {
    const err = new Error('Package has no price set');
    err.status = 400;
    throw err;
  }

  const routerDoc = await Router.findById(routerId)
    .select('organizationId captivePortal.hotspotServer')
    .lean();
  if (!routerDoc) {
    const err = new Error('Router not found');
    err.status = 404;
    throw err;
  }
  const routerOrg = routerDoc.organizationId ? String(routerDoc.organizationId) : '';
  const pkgOrg = pkg.organizationId ? String(pkg.organizationId) : '';
  if (!routerOrg || !pkgOrg || routerOrg !== pkgOrg) {
    const err = new Error('Package is not available at this site');
    err.status = 400;
    throw err;
  }
  /* Same plans the site's login and buy pages offer (site choice, "Plans & prices" ticks). */
  /* $and, not a spread: the site query may already constrain _id to the site's chosen plans. */
  const soldHere = await PlanPackage.exists({ $and: [await sitePlanQuery(routerOrg, routerId), { _id: pkg._id }] });
  if (!soldHere) {
    const err = new Error('Package is not available at this site');
    err.status = 400;
    throw err;
  }

  const clientReference = newClientReference();
  const orgId = routerDoc.organizationId || pkg.organizationId || (await resolveDefaultOrganizationId());
  const resolvedPhone =
    normalizeGhanaMsisdn(customerMsisdn) || String(customerMsisdn || '').trim() || '';
  const resolvedName = String(customerName || '').trim() || undefined;
  const usePaystack = config.hotspotPaymentProvider === 'paystack' && !config.paymentDraftCheckout;
  const network = usePaystack ? normalizeMomoProvider(momoProvider) || momoProviderForMsisdn(resolvedPhone) : '';
  if (usePaystack && !network) {
    const err = new Error('Choose your mobile money network (MTN, Telecel or AirtelTigo).');
    err.status = 400;
    throw err;
  }
  const tx = await Transaction.create({
    ...(orgId ? { organizationId: orgId } : {}),
    packageId: pkg._id,
    amountCents,
    currency: pkg.currency || 'GHS',
    status: 'pending',
    kind: 'voucher',
    clientReference,
    provider: usePaystack ? 'paystack' : 'hubtel',
    customerPhone: resolvedPhone || undefined,
    customerName: resolvedName,
    meta: {
      ...(usePaystack ? { momoProvider: network } : {}),
      routerId: String(routerId),
      hotspotServer:
        cleanHotspotServerName(hotspotServer) ||
        cleanHotspotServerName(routerDoc.captivePortal?.hotspotServer),
      fulfillment: 'pending',
    },
  });

  if (resolvedPhone) {
    const phoneOr = [{ phone: resolvedPhone }];
    if (resolvedPhone.startsWith('233') && resolvedPhone.length >= 12) {
      phoneOr.push({ phone: `0${resolvedPhone.slice(3)}` });
    }
    const linkedUser = await User.findOne({
      organizationId: orgId,
      $or: phoneOr,
    })
      .select('_id')
      .lean();
    if (linkedUser) {
      tx.userId = linkedUser._id;
      await tx.save();
    }
  }

  const amountGhs = amountCents / 100;
  const billing = await resolveOrgBilling(orgId);

  if (config.paymentDraftCheckout) {
    return finalizeDraftCheckout(tx, {
      amountGhs,
      amountCents,
      currency: tx.currency,
      description: `Hotspot — ${pkg.name}`,
      packageName: pkg.name,
      merchantName: billing.merchantDisplayName,
      customerMsisdn: resolvedPhone,
      customerName: resolvedName,
    });
  }

  if (usePaystack) {
    return startPaystackCharge(tx, {
      msisdn: resolvedPhone,
      provider: network,
      metadata: { kind: 'voucher', packageName: pkg.name, merchant: billing.merchantDisplayName },
      extras: { amountCents, currency: tx.currency, packageName: pkg.name },
    });
  }

  const session = buildHubtelCheckoutSession({
    amountGhs,
    description: `${billing.merchantDisplayName} - Wi-Fi ticket - ${pkg.name}`,
    customerMsisdn: resolvedPhone,
    clientReference,
    hubtel: billing.hubtel,
    publicAppBaseUrl: publicBase(),
  });
  if (!session.ok) {
    tx.status = 'failed';
    mergeTxMeta(tx, { hubtelError: session.error });
    await tx.save();
    const err = new Error(session.error || 'Could not start payment');
    err.status = session.status || 502;
    throw err;
  }
  mergeTxMeta(tx, {
    hubtelCheckout: true,
    hubtelCallbackUrl: session.config?.callbackUrl || resolveHubtelCallbackUrl(billing.hubtel),
  });
  await tx.save();
  return checkoutResponseFromHubtel(tx, session, {
    amountCents,
    currency: tx.currency,
    packageName: pkg.name,
  });
}

/* ---------------- Paystack (hotspot Mobile Money) ---------------- */

function paystackCheckoutResponse(tx, charge, extras = {}) {
  return {
    mode: 'paystack_momo',
    clientReference: tx.clientReference,
    next: charge.state === 'otp' ? 'otp' : charge.state === 'paid' ? 'done' : 'approve',
    displayText: charge.displayText,
    momoProvider: tx.meta?.momoProvider || '',
    ...extras,
  };
}

async function startPaystackCharge(tx, { msisdn, provider, metadata, extras }) {
  let charge;
  try {
    charge = await chargeMobileMoney({
      reference: tx.clientReference,
      amountCents: tx.amountCents,
      currency: tx.currency || 'GHS',
      msisdn,
      provider,
      metadata: { ...metadata, clientReference: tx.clientReference },
    });
  } catch (e) {
    tx.status = 'failed';
    mergeTxMeta(tx, { paystackError: e.message, paymentFailed: true });
    await tx.save();
    throw e;
  }
  mergeTxMeta(tx, {
    paystackCharge: { state: charge.state, displayText: charge.displayText, at: new Date().toISOString(), ...charge.raw },
  });
  if (charge.state === 'failed') {
    tx.status = 'failed';
    mergeTxMeta(tx, { paymentFailed: true });
    await tx.save();
    const err = new Error(charge.displayText || 'The mobile money payment could not start. Check the number and try again.');
    err.status = 402;
    throw err;
  }
  await tx.save();
  if (charge.state === 'paid') await reconcilePaystackPayment(tx.clientReference);
  return paystackCheckoutResponse(tx, charge, extras);
}

/** Customer typed the code Paystack sent by SMS (some numbers / networks need it). */
export async function submitPaystackOtp(clientReference, otp) {
  const tx = await Transaction.findOne({ clientReference, provider: 'paystack' });
  if (!tx) {
    const err = new Error('Payment not found');
    err.status = 404;
    throw err;
  }
  if (tx.status !== 'pending') return { mode: 'paystack_momo', clientReference, next: 'done', status: tx.status };
  if (!/^\d{4,8}$/.test(String(otp || '').trim())) {
    const err = new Error('Enter the code from the SMS.');
    err.status = 400;
    throw err;
  }
  const charge = await submitChargeOtp({ reference: clientReference, otp });
  mergeTxMeta(tx, {
    paystackCharge: { state: charge.state, displayText: charge.displayText, at: new Date().toISOString(), ...charge.raw },
  });
  await tx.save();
  if (charge.state === 'failed') {
    const err = new Error(charge.displayText || 'That code did not work. Check the SMS and try again.');
    err.status = 400;
    throw err;
  }
  if (charge.state === 'paid') await reconcilePaystackPayment(clientReference);
  return paystackCheckoutResponse(tx, charge);
}

/**
 * Ask Paystack whether a payment went through and apply it. Paystack's verify answer is the only
 * thing that marks a Paystack payment paid (webhooks just trigger this check).
 */
export async function reconcilePaystackPayment(clientReference) {
  const tx = await Transaction.findOne({ clientReference, provider: 'paystack' }).lean();
  if (!tx) return { ok: false, reason: 'not_found' };
  if (tx.status === 'paid') return { ok: true, status: 'paid', applied: false };
  let v;
  try {
    v = await verifyPaystackTransaction(clientReference);
  } catch (e) {
    return { ok: false, reason: 'paystack_unreachable', error: e.message };
  }
  await Transaction.updateOne(
    { _id: tx._id },
    { $set: { 'meta.statusCheckAt': new Date(), 'meta.paystackVerify': { state: v.state, ...v.raw } } }
  );
  if (v.state === 'paid') {
    const currencyOk = !v.currency || String(v.currency).toUpperCase() === String(tx.currency || 'GHS').toUpperCase();
    if (v.amountCents == null || v.amountCents < tx.amountCents || !currencyOk) {
      await Transaction.updateOne(
        { _id: tx._id },
        { $set: { 'meta.paystackAmountMismatch': { amountCents: v.amountCents, currency: v.currency } } }
      );
      return { ok: true, status: 'pending', reason: 'amount_mismatch' };
    }
    const r = await markTransactionPaidByReference(clientReference, {
      provider: 'paystack',
      TransactionId: v.paystackId || clientReference,
      amountCents: v.amountCents,
      currency: v.currency,
      gatewayResponse: v.raw?.gateway_response || null,
    });
    return { ok: true, status: 'paid', applied: Boolean(r.ok && !r.duplicate) };
  }
  if (v.state === 'failed' && tx.status === 'pending') {
    await markTransactionFailedByReference(clientReference, {
      provider: 'paystack',
      failedVia: 'paystack_verify',
      Message: v.displayText || 'Payment failed',
    });
    return { ok: true, status: 'failed' };
  }
  return { ok: true, status: tx.status };
}

/** Background safety net: check recent unpaid Paystack charges (missed or delayed webhooks). */
export async function reconcileRecentPaystackPayments({ limit = 25 } = {}) {
  const now = Date.now();
  const rows = await Transaction.find({
    provider: 'paystack',
    status: 'pending',
    createdAt: { $gte: new Date(now - RECONCILE_WINDOW_MS), $lte: new Date(now - 30 * 1000) },
  })
    .sort({ createdAt: -1 })
    .limit(200)
    .select('clientReference createdAt meta.statusCheckAt')
    .lean();
  const summary = { candidates: rows.length, checked: 0, paid: 0 };
  for (const row of rows) {
    if (summary.checked >= limit) break;
    const age = now - new Date(row.createdAt).getTime();
    const last = row.meta?.statusCheckAt ? new Date(row.meta.statusCheckAt).getTime() : 0;
    if (last && now - last < statusCheckIntervalMs(age)) continue;
    summary.checked += 1;
    const out = await reconcilePaystackPayment(row.clientReference);
    if (out.status === 'paid' && out.applied) summary.paid += 1;
    if (out.reason === 'paystack_unreachable') break;
  }
  if (summary.paid) console.log('[paystack.reconcile] background', summary);
  return summary;
}

/** Status check for whichever provider took this payment. */
export async function reconcilePaymentStatus(clientReference) {
  const tx = await Transaction.findOne({ clientReference }).select('provider').lean();
  if (tx?.provider === 'paystack') return reconcilePaystackPayment(clientReference);
  return reconcilePaymentFromHubtelStatus(clientReference);
}

export async function getTransactionByReference(clientReference) {
  return Transaction.findOne({ clientReference }).lean();
}

/**
 * Call Hubtel Transaction Status Check and optionally sync local status.
 * Status Check often 403 until Render egress IP is whitelisted by Hubtel.
 *
 * @param {string} clientReference
 * @param {{ apply?: boolean, applyUnpaidAsFailed?: boolean }} [opts]
 *   apply — mark paid when Hubtel says Paid (default true)
 *   applyUnpaidAsFailed — mark failed when Hubtel says Unpaid (admin default true; pay-return false)
 */
export async function checkTransactionStatusWithHubtel(clientReference, opts = {}) {
  const apply = opts.apply !== false;
  const applyUnpaidAsFailed = Boolean(opts.applyUnpaidAsFailed);
  const ref = String(clientReference || '').trim();
  if (!ref) return { ok: false, reason: 'missing_ref' };

  const tx = await Transaction.findOne({ clientReference: ref });
  if (!tx) return { ok: false, reason: 'not_found' };

  const billing = await resolveOrgBilling(tx.organizationId);
  const check = await fetchHubtelTransactionStatus(ref, billing.hubtel);

  const checkedAt = new Date().toISOString();
  mergeTxMeta(tx, {
    statusCheckAt: checkedAt,
    statusCheckHttp: check.httpStatus,
    statusCheck: check.body,
    statusCheckResult: {
      hubtelStatus: check.hubtelStatus || 'Unknown',
      paid: Boolean(check.paid),
      unpaid: Boolean(check.unpaid),
      transactionId: check.transactionId || '',
      error: check.error || null,
    },
  });
  await tx.save();

  const base = {
    ok: Boolean(check.ok),
    clientReference: ref,
    localStatus: tx.status,
    hubtelStatus: check.hubtelStatus || 'Unknown',
    hubtelPaid: Boolean(check.paid),
    hubtelUnpaid: Boolean(check.unpaid),
    httpStatus: check.httpStatus,
    transactionId: check.transactionId || '',
    amount: check.amount,
    checkedAt,
    body: check.body,
    url: check.url,
  };

  if (!check.ok) {
    const reason =
      check.httpStatus === 403
        ? 'status_check_ip_blocked'
        : check.error === 'missing_config_or_ref'
          ? 'hubtel_not_configured'
          : 'status_check_failed';
    return {
      ...base,
      ok: false,
      reason,
      message:
        reason === 'status_check_ip_blocked'
          ? 'Hubtel Status Check returned 403. Ask Hubtel to whitelist this server’s outbound IP.'
          : reason === 'hubtel_not_configured'
            ? 'Hubtel Status Check is not configured (merchant account / credentials).'
            : `Hubtel Status Check failed (HTTP ${check.httpStatus || 0}).`,
      applied: false,
    };
  }

  let applied = false;
  let applyResult = null;
  /* Status Check is authenticated server-to-server, but still refuse a Paid for the wrong amount. */
  const amountCheck =
    check.amount != null ? hubtelAmountMatchesTx({ Amount: check.amount }, tx.amountCents) : { ok: true };
  if (check.paid && !amountCheck.ok) {
    console.error('[hubtel.reconcile] Paid at Hubtel but amount mismatch — not applying', {
      clientReference: ref,
      expectedCents: amountCheck.expectedCents,
      gotCents: amountCheck.gotCents,
    });
    return {
      ...base,
      ok: true,
      applied: false,
      reason: 'amount_mismatch',
      expectedCents: amountCheck.expectedCents,
      gotCents: amountCheck.gotCents,
      message: 'Hubtel: Paid, but the amount does not match this transaction — not applied.',
    };
  }
  if (apply && check.paid && (tx.status === 'pending' || tx.status === 'failed')) {
    const payload = check.body && typeof check.body === 'object' ? check.body : {};
    const enriched = {
      ...payload,
      TransactionId: check.transactionId || hubtelProviderReference(payload) || undefined,
      reconciledVia: 'hubtel_status_check',
    };
    applyResult = await markTransactionPaidByReference(ref, enriched);
    applied = Boolean(applyResult?.ok);
    console.log('[hubtel.reconcile] marked paid via status check', ref, applyResult);
  } else if (apply && check.paid && tx.status === 'paid') {
    applyResult = { ok: true, duplicate: true };
  } else if (applyUnpaidAsFailed && check.unpaid && tx.status === 'pending') {
    applyResult = await markTransactionFailedByReference(ref, {
      ...(check.body && typeof check.body === 'object' ? check.body : {}),
      failedVia: 'hubtel_status_check_unpaid',
      Message: 'Unpaid at Hubtel (customer cancelled or never completed payment)',
    });
    applied = Boolean(applyResult?.ok);
    console.log('[hubtel.reconcile] marked failed — Hubtel Unpaid', ref, applyResult);
  }

  const fresh = await Transaction.findOne({ clientReference: ref }).lean();
  let message;
  if (check.paid) {
    message = applied
      ? 'Hubtel: Paid — local transaction marked paid and fulfilled.'
      : fresh?.status === 'paid'
        ? 'Hubtel: Paid — already paid locally.'
        : 'Hubtel: Paid.';
  } else if (check.unpaid) {
    message = applied
      ? 'Hubtel: Unpaid (not paid) — local transaction marked failed (cancelled / abandoned).'
      : 'Hubtel: Unpaid — payment was not completed. Note: responseCode 0000 only means the Status Check API call succeeded, not that the customer paid.';
  } else {
    message = `Hubtel status: ${check.hubtelStatus || 'Unknown'}.`;
  }

  return {
    ...base,
    ok: true,
    localStatus: fresh?.status || tx.status,
    applied,
    applyResult,
    message,
  };
}

/**
 * Apply a success callback that was held because Status Check could not be reached. Used when
 * HUBTEL_TRUST_UNVERIFIED_CALLBACKS is on, or when a super admin has seen the payment Paid in Hubtel.
 * The held callback already carried the right amount; it is checked again here.
 */
export async function releaseHeldCallbackPayment(clientReference, extra = {}, { allowClientReported = false } = {}) {
  const ref = String(clientReference || '').trim();
  const tx = await Transaction.findOne({ clientReference: ref }).lean();
  if (!tx) return { ok: false, reason: 'not_found' };
  if (tx.status === 'paid') return { ok: true, duplicate: true, status: 'paid' };
  /* Only the payment screen said paid (a browser event anyone can send): a super admin who has
     checked the Hubtel dashboard may confirm it; the trust flag never does. */
  const clientOnly = !tx.meta?.callbackUnverified && Boolean(tx.meta?.clientReportedPaidAt);
  if (tx.status !== 'pending' || !(tx.meta?.callbackUnverified || (allowClientReported && clientOnly))) {
    return { ok: false, reason: 'not_held', status: tx.status };
  }
  const held = !clientOnly && tx.meta.callback && typeof tx.meta.callback === 'object' ? tx.meta.callback : {};
  if (!clientOnly) {
    const amt = hubtelAmountMatchesTx(held, tx.amountCents);
    if (amt.skipped || !amt.ok) return { ok: false, reason: 'amount_mismatch' };
  }
  console.warn('[hubtel.callback] releasing held callback without Status Check', { clientReference: ref, ...extra });
  const out = await markTransactionPaidByReference(ref, { ...held, paidUnverified: true, ...extra });
  const fresh = await Transaction.findById(tx._id).select('status').lean();
  /* Paid is what matters here; delivery problems stay on the Needs attention list. */
  return fresh?.status === 'paid' ? { ...out, ok: true, status: 'paid' } : out;
}

/** Pay-return / SDK success path — only promote to paid; never fail on Unpaid (customer may still pay). */
export async function reconcilePaymentFromHubtelStatus(clientReference) {
  let out = await checkTransactionStatusWithHubtel(clientReference, {
    apply: true,
    applyUnpaidAsFailed: false,
  });
  /* Hubtel did not answer: with the trust flag on, a held success callback is good enough. */
  if (out.localStatus === 'pending' && out.ok === false && config.hubtel.trustUnverifiedCallbacks) {
    await releaseHeldCallbackPayment(clientReference, { releasedVia: 'trust_flag' });
    const fresh = await Transaction.findOne({ clientReference }).select('status').lean();
    if (fresh?.status === 'paid') out = { ...out, localStatus: 'paid', applied: true };
  }
  if (out.localStatus === 'paid') {
    return { ok: true, status: 'paid', alreadyPaid: !out.applied, via: 'status_check', ...out };
  }
  return {
    ok: false,
    reason: out.reason || (out.hubtelUnpaid ? 'not_paid_at_hubtel' : 'status_check_failed'),
    httpStatus: out.httpStatus,
    status: out.localStatus,
    ...out,
  };
}

/**
 * Hubtel success callback. The callback URL is public and the clientReference is known to the
 * buyer's browser, so the body alone is never proof of payment: it must carry a matching amount,
 * and Hubtel Status Check must confirm Paid. When Status Check is unavailable (IP not whitelisted,
 * network), the tx stays pending with `callbackUnverified` and the reconcile jobs apply it once
 * Status Check answers — unless HUBTEL_TRUST_UNVERIFIED_CALLBACKS=true.
 */
export async function confirmHubtelCallbackPayment(clientReference, payload = {}) {
  const ref = String(clientReference || '').trim();
  const tx = await Transaction.findOne({ clientReference: ref });
  if (!tx) return { ok: false, reason: 'not_found' };
  if (tx.status === 'paid') return markTransactionPaidByReference(ref, payload);

  const amt = hubtelAmountMatchesTx(payload, tx.amountCents);
  if (amt.skipped || !amt.ok) {
    const reason = amt.skipped ? 'amount_missing' : 'amount_mismatch';
    console.error(`[hubtel.callback] ${reason} — refusing to mark paid`, {
      clientReference: ref,
      expectedCents: tx.amountCents,
      gotCents: amt.gotCents ?? null,
    });
    mergeTxMeta(tx, {
      callbackRejected: { at: new Date().toISOString(), reason, payload },
    });
    await tx.save();
    return { ok: false, reason, expectedCents: tx.amountCents, gotCents: amt.gotCents ?? null };
  }

  const verified = await checkTransactionStatusWithHubtel(ref, { apply: false });
  const enriched = {
    ...payload,
    TransactionId: hubtelProviderReference(payload) || verified.transactionId || undefined,
  };

  if (verified.ok && verified.hubtelPaid) {
    if (verified.reason === 'amount_mismatch') return { ok: false, reason: 'amount_mismatch' };
    return markTransactionPaidByReference(ref, { ...enriched, verifiedVia: 'hubtel_status_check' });
  }

  if (verified.ok) {
    /* Hubtel answered and says it is not paid: the callback was forged or premature. */
    console.error('[hubtel.callback] Status Check says not paid — ignoring success callback', {
      clientReference: ref,
      hubtelStatus: verified.hubtelStatus,
    });
    const fresh = await Transaction.findById(tx._id);
    mergeTxMeta(fresh, {
      callbackRejected: {
        at: new Date().toISOString(),
        reason: 'not_paid_at_hubtel',
        hubtelStatus: verified.hubtelStatus,
        payload,
      },
    });
    await fresh.save();
    return { ok: false, reason: 'not_paid_at_hubtel', hubtelStatus: verified.hubtelStatus };
  }

  if (config.hubtel.trustUnverifiedCallbacks) {
    console.warn('[hubtel.callback] Status Check unavailable — trusting callback (HUBTEL_TRUST_UNVERIFIED_CALLBACKS)', {
      clientReference: ref,
      reason: verified.reason,
    });
    return markTransactionPaidByReference(ref, { ...enriched, paidUnverified: true });
  }

  console.warn('[hubtel.callback] Status Check unavailable — holding as pending until verified', {
    clientReference: ref,
    reason: verified.reason,
  });
  const fresh = await Transaction.findById(tx._id);
  mergeTxMeta(fresh, {
    callback: enriched,
    callbackUnverified: { at: new Date().toISOString(), reason: verified.reason },
  });
  await fresh.save();
  return { ok: true, pendingVerification: true, reason: verified.reason };
}

/**
 * Browser SDK success / failure / cancel — logs on API host.
 * Soft cancel (close/cancelled) only records meta — keeps pending so a late MoMo success
 * or merchant callback can still mark paid. Hard failure marks failed.
 */
export async function recordHubtelClientCheckoutEvent({
  clientReference,
  event,
  payload = {},
}) {
  const ref = String(clientReference || '').trim();
  const kind = String(event || 'unknown').trim().toLowerCase() || 'unknown';
  console.log('[hubtel.clientEvent]', kind, ref || '(no ref)', 'keys=', Object.keys(payload || {}).slice(0, 15).join(','));

  if (!ref) return { ok: false, reason: 'missing_ref' };
  const tx = await Transaction.findOne({ clientReference: ref });
  if (!tx) return { ok: false, reason: 'not_found' };

  /** Ignore griefing on stale checkouts (refs older than 6h). */
  const ageMs = Date.now() - new Date(tx.createdAt || 0).getTime();
  if (ageMs > 6 * 60 * 60 * 1000 && kind !== 'success') {
    return { ok: false, reason: 'checkout_expired', status: tx.status };
  }

  mergeTxMeta(tx, {
    clientCheckoutEvent: {
      at: new Date().toISOString(),
      event: kind,
      payload,
    },
    /* Sticky: later close/cancel events overwrite clientCheckoutEvent. Not proof of payment. */
    ...(kind === 'success' && !tx.meta?.clientReportedPaidAt ? { clientReportedPaidAt: new Date().toISOString() } : {}),
  });
  await tx.save();

  if (kind === 'success' && (tx.status === 'pending' || tx.status === 'failed')) {
    const reconciled = await reconcilePaymentFromHubtelStatus(ref);
    /* If Status Check blocked, still try mark paid only when we already trust callback path —
       here we only reconcile; SDK success alone does not force paid without Hubtel confirmation. */
    return {
      ok: true,
      recorded: true,
      status: (await Transaction.findOne({ clientReference: ref }).lean())?.status,
      reconciled,
    };
  }

  if ((kind === 'failure' || kind === 'failed') && tx.status === 'pending') {
    const result = await markTransactionFailedByReference(ref, {
      ...(payload && typeof payload === 'object' ? payload : {}),
      failedVia: `client_${kind}`,
      Message: 'Customer payment failed in Hubtel checkout',
    });
    console.log('[hubtel.clientEvent] marked failed', kind, ref, result);
    return { ok: true, recorded: true, status: 'failed', failed: true, ...result };
  }

  if (kind === 'cancelled' || kind === 'canceled' || kind === 'close') {
    /* Soft cancel: do not mark failed — Hubtel may still complete MoMo after UI close. */
    mergeTxMeta(tx, {
      clientCancelledAt: new Date().toISOString(),
      clientCancelledSoft: true,
    });
    await tx.save();
    return { ok: true, recorded: true, status: tx.status, softCancel: true };
  }

  return { ok: true, recorded: true, status: tx.status };
}

async function notifyPaidChannels(tx, context) {
  try {
    await notifyTransactionPaidSms(tx, context);
  } catch (e) {
    mergeTxMeta(tx, {
      smsNotification: {
        status: 'failed',
        at: new Date().toISOString(),
        error: e?.message || 'sms_threw',
      },
    });
  }
  try {
    await notifyTransactionPaidAdminEmail(tx, context);
  } catch (e) {
    mergeTxMeta(tx, {
      adminEmailNotification: {
        status: 'failed',
        at: new Date().toISOString(),
        error: e?.message || 'email_threw',
      },
    });
  }
}

function needsPaidNotifications(tx) {
  const sms = tx.meta?.smsNotification?.status;
  const email = tx.meta?.adminEmailNotification?.status;
  return sms !== 'sent' || email !== 'sent';
}

/** Hubtel callback, status poll and cron can all fulfil the same tx at once. */
const voucherFulfillInFlight = new Set();

/**
 * The code is saved on the tx before the router push, so a router that is offline or slow
 * never loses a paid code: later attempts reuse it and only retry the push.
 */
async function fulfillVoucherTransaction(tx) {
  const key = String(tx._id);
  if (voucherFulfillInFlight.has(key)) return { ok: false, reason: 'in_progress' };
  voucherFulfillInFlight.add(key);
  try {
    const fresh = await Transaction.findById(tx._id).select('hotspotVoucherId meta').lean();
    if (fresh?.meta?.fulfillment === 'done') return { ok: true, already: true };
    if (fresh?.hotspotVoucherId) tx.hotspotVoucherId = fresh.hotspotVoucherId;

    let v = tx.hotspotVoucherId ? await HotspotVoucher.findById(tx.hotspotVoucherId) : null;
    const attempts = Number(tx.meta?.routerPushAttempts || 0) + 1;
    let serverName = cleanHotspotServerName(tx.meta?.hotspotServer);
    if (!serverName) {
      const r = await Router.findById(tx.meta.routerId).select('captivePortal.hotspotServer').lean();
      serverName = cleanHotspotServerName(r?.captivePortal?.hotspotServer);
    }
    try {
      if (v && !v.hotspotServer && serverName) {
        v.hotspotServer = serverName;
        await v.save();
      }
      if (!v) {
        [v] = await generateVouchers({
          count: 1,
          packageId: tx.packageId,
          routerId: tx.meta.routerId,
          hotspotServer: serverName,
          pushToRouter: false,
          source: 'online',
        });
        tx.hotspotVoucherId = v._id;
        mergeTxMeta(tx, { fulfillment: 'router_pending', voucherCode: v.code });
        await tx.save();
      }
      await pushSavedVouchersToRouter([v]);
    } catch (e) {
      console.error('[voucher.fulfill] failed', tx.clientReference, `attempt=${attempts}`, e?.message || e);
      mergeTxMeta(tx, {
        fulfillment: v ? 'router_pending' : 'pending',
        routerPushAttempts: attempts,
        routerPushError: { at: new Date().toISOString(), error: e?.message || 'push_failed' },
      });
      await tx.save();
      return { ok: false, reason: v ? 'router_push_failed' : 'voucher_create_failed', code: v?.code };
    }

    const pkg = await PlanPackage.findById(tx.packageId);
    mergeTxMeta(tx, {
      fulfillment: 'done',
      voucherCode: v.code,
      routerPushAttempts: attempts,
      routerPushError: null,
    });
    await notifyPaidChannels(tx, {
      kind: 'voucher',
      code: v.code,
      voucherCode: v.code,
      validUntil: v.validUntil,
      packageName: pkg?.name,
    });
    await tx.save();
    return { ok: true, kind: 'voucher', code: v.code };
  } finally {
    voucherFulfillInFlight.delete(key);
  }
}

export async function syncRenewalToRouter(tx, acc) {
  try {
    await syncPppoeAccountToRouter(acc);
    mergeTxMeta(tx, { routerSyncPending: false, routerSyncError: null });
    return true;
  } catch (e) {
    console.error('[renewal.fulfill] router sync failed', tx.clientReference || tx._id, e?.message || e);
    mergeTxMeta(tx, {
      routerSyncPending: true,
      routerSyncError: { at: new Date().toISOString(), error: e?.message || 'sync_failed' },
    });
    return false;
  }
}

/**
 * The callback, the pay-return status poll and the checkout success event can all confirm the
 * same payment at once; the atomic claim lets exactly one of them extend paidUntil.
 * A router sync failure never re-runs the extension, only the sync.
 */
async function fulfillRenewalTransaction(txDoc) {
  const tx = await Transaction.findOneAndUpdate(
    {
      _id: txDoc._id,
      status: 'paid',
      'meta.renewedUntil': { $exists: false },
      'meta.renewClaimedAt': { $exists: false },
    },
    { $set: { 'meta.renewClaimedAt': new Date().toISOString() } },
    { new: true }
  );
  if (!tx) return { ok: true, already: true };

  const acc = await PppoeAccount.findById(tx.pppoeAccountId);
  if (!acc) {
    mergeTxMeta(tx, { fulfillment: 'failed', reason: 'account_missing' });
    await tx.save();
    return { ok: false, reason: 'account_missing' };
  }
  const pkg = tx.packageId
    ? await PlanPackage.findById(tx.packageId)
    : acc.packageId
      ? await PlanPackage.findById(acc.packageId)
      : null;
  const now = new Date();
  const base = acc.paidUntil > now ? acc.paidUntil : now;
  acc.paidUntil = extendPaidUntilByPackage(base, pkg);
  acc.disabled = false;
  await acc.save();
  mergeTxMeta(tx, {
    fulfillment: 'done',
    renewedFrom: base.toISOString(),
    renewedUntil: acc.paidUntil,
  });
  await tx.save();

  await syncRenewalToRouter(tx, acc);
  let customerNameForSms = tx.customerName;
  if (!String(customerNameForSms || '').trim() && tx.userId) {
    const u = await User.findById(tx.userId).select('fullName').lean();
    customerNameForSms = u?.fullName;
  }
  await notifyPaidChannels(tx, {
    kind: 'renewal',
    renewalType: 'pppoe',
    paidUntil: acc.paidUntil,
    secretName: acc.secretName,
    routerId: acc.routerId,
    packageDoc: pkg && typeof pkg.toObject === 'function' ? pkg.toObject() : pkg,
    packageName: pkg?.name,
    customerName: customerNameForSms,
  });
  await tx.save();
  return { ok: true, kind: 'renewal', paidUntil: acc.paidUntil };
}

/**
 * Cron safety net: paid voucher codes that never reached the router, and paid renewals whose
 * router sync failed (paidUntil is already extended; only the sync is retried).
 */
export async function retryPaidFulfillments({ maxAgeHours = 24, limit = 50 } = {}) {
  const since = new Date(Date.now() - Math.max(1, Number(maxAgeHours) || 24) * 60 * 60 * 1000);
  const cap = Math.min(200, Math.max(1, Number(limit) || 50));
  const vouchers = await Transaction.find({
    kind: 'voucher',
    status: 'paid',
    createdAt: { $gte: since },
    'meta.fulfillment': { $in: ['pending', 'router_pending'] },
  })
    .sort({ createdAt: 1 })
    .limit(cap);
  const summary = { checked: vouchers.length, done: 0, failed: 0, renewalSyncs: 0, renewalSyncFailed: 0 };
  for (const tx of vouchers) {
    const r = await fulfillPaidTransaction(tx);
    if (r.ok) summary.done += 1;
    else summary.failed += 1;
  }

  const renewals = await Transaction.find({
    kind: 'renewal',
    status: 'paid',
    createdAt: { $gte: since },
    'meta.routerSyncPending': true,
  })
    .sort({ createdAt: 1 })
    .limit(cap);
  summary.checked += renewals.length;
  for (const tx of renewals) {
    const acc = tx.pppoeAccountId ? await PppoeAccount.findById(tx.pppoeAccountId) : null;
    if (!acc) {
      mergeTxMeta(tx, { routerSyncPending: false });
      await tx.save();
      continue;
    }
    const ok = await syncRenewalToRouter(tx, acc);
    await tx.save();
    if (ok) summary.renewalSyncs += 1;
    else summary.renewalSyncFailed += 1;
  }

  /* Paid renewals never extended: fulfilment never ran, or crashed after claiming. */
  const staleClaim = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const unapplied = await Transaction.find({
    kind: { $in: ['renewal', 'starlink_renewal'] },
    status: 'paid',
    createdAt: { $gte: since },
    updatedAt: { $lte: new Date(Date.now() - 60 * 1000) },
    'meta.renewedUntil': { $exists: false },
    'meta.fulfillment': { $ne: 'failed' },
    $or: [{ 'meta.renewClaimedAt': { $exists: false } }, { 'meta.renewClaimedAt': { $lte: staleClaim } }],
  })
    .sort({ createdAt: 1 })
    .limit(cap)
    .select('_id')
    .lean();
  summary.renewalsApplied = 0;
  for (const row of unapplied) {
    await Transaction.updateOne(
      { _id: row._id, 'meta.renewedUntil': { $exists: false } },
      { $unset: { 'meta.renewClaimedAt': '' } }
    );
    try {
      const r = await fulfillPaidTransaction({ _id: row._id });
      if (r?.ok && !r.already) summary.renewalsApplied += 1;
    } catch (e) {
      console.error('[renewal.retry] failed', String(row._id), e?.message || e);
    }
  }
  if (summary.renewalsApplied) console.log('[renewal.retry] applied stuck paid renewals', summary.renewalsApplied);
  return summary;
}

export async function fulfillPaidTransaction(txDoc) {
  const tx =
    txDoc instanceof Transaction ? txDoc : await Transaction.findById(txDoc._id || txDoc);
  if (!tx || tx.status !== 'paid') return { ok: false, reason: 'not_paid' };

  /* Organisation paying its platform bill: no customer SMS, no wallet credit. */
  if (tx.kind === 'org_subscription') return applyOrgBillPayment(tx);

  /** Already fulfilled: still retry SMS / admin email if they never succeeded. */
  if (tx.meta?.fulfillment === 'done' && tx.kind === 'starlink_renewal') {
    if (needsPaidNotifications(tx)) {
      await notifyStarlinkRenewalPaid(tx);
      await tx.save();
    }
    return { ok: true, already: true };
  }
  if (tx.meta?.fulfillment === 'done') {
    if (needsPaidNotifications(tx)) {
      const notifyCtx = {
        kind: tx.kind,
        packageName: undefined,
        secretName: tx.meta?.secretName,
        paidUntil: tx.meta?.renewedUntil,
        voucherCode: tx.meta?.voucherCode,
        code: tx.meta?.voucherCode,
        validUntil: undefined,
        routerId: tx.meta?.routerId,
        customerName: tx.customerName,
      };
      if (tx.kind === 'renewal' && tx.pppoeAccountId) {
        const acc = await PppoeAccount.findById(tx.pppoeAccountId).lean();
        const pkg = tx.packageId ? await PlanPackage.findById(tx.packageId).lean() : null;
        notifyCtx.paidUntil = acc?.paidUntil || notifyCtx.paidUntil;
        notifyCtx.secretName = acc?.secretName || notifyCtx.secretName;
        notifyCtx.routerId = acc?.routerId || notifyCtx.routerId;
        notifyCtx.packageDoc = pkg;
        notifyCtx.packageName = pkg?.name;
        notifyCtx.renewalType = 'pppoe';
      } else if (tx.kind === 'voucher') {
        const pkg = tx.packageId ? await PlanPackage.findById(tx.packageId).lean() : null;
        notifyCtx.packageName = pkg?.name;
        notifyCtx.code = notifyCtx.voucherCode;
      }
      await notifyPaidChannels(tx, notifyCtx);
      await tx.save();
    }
    return { ok: true, already: true };
  }

  if (tx.kind === 'renewal' && tx.pppoeAccountId) {
    return fulfillRenewalTransaction(tx);
  }

  if (tx.kind === 'starlink_renewal' && tx.starlinkKitId) {
    return fulfillStarlinkRenewalTransaction(tx);
  }

  if (tx.kind === 'voucher' && tx.packageId && tx.meta?.routerId) {
    return fulfillVoucherTransaction(tx);
  }

  mergeTxMeta(tx, { fulfillment: 'skipped', reason: 'unknown_kind' });
  await tx.save();
  return { ok: false, reason: 'unknown_kind' };
}

export async function markTransactionFailedByReference(clientReference, providerData = {}) {
  const tx = await Transaction.findOne({ clientReference });
  if (!tx) return { ok: false, reason: 'not_found' };
  if (tx.status !== 'pending') {
    return { ok: false, reason: 'not_pending', status: tx.status };
  }
  tx.status = 'failed';
  mergeTxMeta(tx, { callback: providerData, paymentFailed: true });
  await tx.save();
  return { ok: true };
}

/**
 * Write only these meta fields (and top-level fields) of a payment. Confirmations of one payment
 * race, and saving a whole older copy would wipe marks another one just wrote.
 */
async function writeTxMetaFields(tx, metaFields, fields = {}) {
  const $set = { ...fields };
  for (const [k, v] of Object.entries(metaFields)) $set[`meta.${k}`] = v;
  await Transaction.updateOne({ _id: tx._id }, { $set });
  Object.assign(tx, fields);
  tx.meta = { ...(tx.meta && typeof tx.meta === 'object' ? tx.meta : {}), ...metaFields };
  if (typeof tx.unmarkModified === 'function') {
    for (const k of ['meta', ...Object.keys(fields)]) tx.unmarkModified(k);
  }
}

export async function markTransactionPaidByReference(clientReference, providerData = {}) {
  /* Atomic: when several confirmations race, only one moves the tx to paid. */
  let tx = await Transaction.findOneAndUpdate(
    { clientReference, status: { $in: ['pending', 'failed'] } },
    { $set: { status: 'paid' } },
    { new: true }
  );
  const claimedPaid = Boolean(tx);
  if (!tx) tx = await Transaction.findOne({ clientReference });
  if (!tx) return { ok: false, reason: 'not_found' };
  if (!claimedPaid && tx.status !== 'paid') {
    return { ok: false, reason: 'not_payable', status: tx.status };
  }
  if (!claimedPaid) {
    await fulfillPaidTransaction(tx);
    tx = (await Transaction.findById(tx._id)) || tx;
    try {
      await settlePaidTransactionToWallet(tx);
      await writeTxMetaFields(tx, { walletSettleFailed: null });
    } catch (e) {
      console.error('[wallet] settle duplicate path failed', e?.message || e);
      await writeTxMetaFields(tx, {
        walletSettleFailed: {
          at: new Date().toISOString(),
          error: e?.message || 'settle_failed',
        },
      });
    }
    return { ok: true, duplicate: true };
  }
  await writeTxMetaFields(
    tx,
    { callback: providerData, paymentFailed: false },
    {
      providerReference:
        providerData.financialTransactionId ||
        providerData.FinancialTransactionId ||
        providerData.TransactionId ||
        providerData.transactionId ||
        providerData.ProviderRef ||
        providerData.providerRef ||
        tx.providerReference ||
        '',
    }
  );
  const result = await fulfillPaidTransaction(tx);
  /* Fulfilment saves its own copy of the tx; reload so the saves below do not overwrite it. */
  tx = (await Transaction.findById(tx._id)) || tx;
  try {
    await settlePaidTransactionToWallet(tx);
    await writeTxMetaFields(tx, { walletSettleFailed: null });
  } catch (e) {
    console.error('[wallet] settle failed', e?.message || e);
    await writeTxMetaFields(tx, {
      walletSettleFailed: {
        at: new Date().toISOString(),
        error: e?.message || 'settle_failed',
      },
    });
  }
  return { ok: true, ...result };
}

/**
 * Mark abandoned Hubtel checkouts as failed (pending longer than maxAgeHours).
 * Safe for cron — does not touch paid txs.
 */
export async function expireStalePendingPayments({ maxAgeHours = 24, limit = 200 } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, Number(maxAgeHours) || 24) * 60 * 60 * 1000);
  const stale = await Transaction.find({
    status: 'pending',
    createdAt: { $lt: cutoff },
  })
    .sort({ createdAt: 1 })
    .limit(Math.min(500, Math.max(1, Number(limit) || 200)))
    .select('clientReference meta.callbackUnverified meta.clientReportedPaidAt')
    .lean();

  let expired = 0;
  let rescued = 0;
  let held = 0;
  for (const row of stale) {
    /* A paid-but-unconfirmed checkout must never be expired: ask Hubtel first. */
    let checked = false;
    try {
      const chk = await reconcilePaymentStatus(row.clientReference);
      if (chk.status === 'paid') {
        rescued += 1;
        continue;
      }
      /* `ok` comes from the Status Check result: true means Hubtel answered. */
      checked = chk.ok === true;
    } catch (e) {
      console.warn('[payments] stale status check failed', row.clientReference, e?.message || e);
    }
    /* Hubtel (or the customer's payment screen) said paid but Status Check could not answer:
       keep it, and on Needs attention, until it does or an admin confirms it. */
    if ((row.meta?.callbackUnverified || row.meta?.clientReportedPaidAt) && !checked) {
      held += 1;
      continue;
    }
    const r = await markTransactionFailedByReference(row.clientReference, {
      failedVia: 'stale_pending_expiry',
      Message: `Abandoned pending checkout (older than ${maxAgeHours}h)`,
    });
    if (r.ok) expired += 1;
  }
  if (expired > 0 || rescued > 0 || held > 0) {
    console.log('[payments] expired stale pending', { expired, rescued, held, cutoff: cutoff.toISOString() });
  }
  return { scanned: stale.length, expired, rescued, held, cutoff: cutoff.toISOString() };
}

const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
let lastStatusCheckBlockedLogAt = 0;

/** How long to wait between Hubtel checks for one checkout, by its age. */
function statusCheckIntervalMs(ageMs) {
  if (ageMs < 15 * 60 * 1000) return 60 * 1000;
  if (ageMs < 60 * 60 * 1000) return 3 * 60 * 1000;
  if (ageMs < 6 * 60 * 60 * 1000) return 10 * 60 * 1000;
  return 30 * 60 * 1000;
}

/**
 * Background safety net for missing Hubtel callbacks: ask Hubtel about recent unconfirmed
 * checkouts (pending, or failed by the browser SDK) and apply the ones that were paid.
 */
export async function reconcileRecentHubtelPayments({ limit = 25 } = {}) {
  const now = Date.now();
  const rows = await Transaction.find({
    provider: 'hubtel',
    'meta.hubtelCheckout': true,
    createdAt: { $gte: new Date(now - RECONCILE_WINDOW_MS), $lte: new Date(now - 45 * 1000) },
    $or: [
      { status: 'pending' },
      { status: 'failed', 'meta.callback.failedVia': { $in: ['client_failure', 'client_failed'] } },
    ],
  })
    .sort({ createdAt: -1 })
    .limit(200)
    .select('clientReference createdAt meta.statusCheckAt')
    .lean();

  const summary = { candidates: rows.length, checked: 0, paid: 0, blocked: false };
  for (const row of rows) {
    if (summary.checked >= limit) break;
    const age = now - new Date(row.createdAt).getTime();
    const last = row.meta?.statusCheckAt ? new Date(row.meta.statusCheckAt).getTime() : 0;
    if (last && now - last < statusCheckIntervalMs(age)) continue;
    summary.checked += 1;
    let out;
    try {
      out = await reconcilePaymentFromHubtelStatus(row.clientReference);
    } catch (e) {
      console.warn('[hubtel.reconcile] background check failed', row.clientReference, e?.message || e);
      continue;
    }
    if (out.status === 'paid' && out.applied) summary.paid += 1;
    if (out.reason === 'status_check_ip_blocked' || out.reason === 'hubtel_not_configured') {
      summary.blocked = out.reason;
      if (now - lastStatusCheckBlockedLogAt > 60 * 60 * 1000) {
        lastStatusCheckBlockedLogAt = now;
        console.error(
          `[hubtel.reconcile] Status Check unavailable (${out.reason}) — paid checkouts rely on Hubtel callbacks only. ` +
            'Ask Hubtel to whitelist the API server outbound IP.'
        );
      }
      break;
    }
  }
  if (summary.paid) console.log('[hubtel.reconcile] background', summary);
  return summary;
}
