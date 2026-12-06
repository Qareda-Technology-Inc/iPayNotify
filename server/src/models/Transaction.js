import mongoose from 'mongoose';

const transactionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      index: true,
    },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlanPackage' },
    pppoeAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'PppoeAccount' },
    hotspotVoucherId: { type: mongoose.Schema.Types.ObjectId, ref: 'HotspotVoucher' },
    /** Starlink kit subscription renewed by this payment (kind starlink_renewal). */
    starlinkKitId: { type: mongoose.Schema.Types.ObjectId, ref: 'StarlinkKit' },
    amountCents: { type: Number, required: true },
    currency: { type: String, default: 'GHS' },
    status: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'refunded'],
      required: true,
    },
    provider: { type: String, default: 'hubtel' },
    providerReference: { type: String },
    /** Merchant reference sent to Hubtel; used in callbacks to match the transaction */
    clientReference: { type: String, unique: true, sparse: true },
    customerPhone: { type: String },
    customerName: { type: String },
    kind: {
      type: String,
      /** org_subscription = an organisation paying its platform bill (meta.billedOrganizationId). */
      /** starlink_renewal = a customer renewing a Starlink kit subscription (starlinkKitId). */
      /** hotspot_user = an admin created or renewed a named hotspot user (meta.voucherId, meta.action). */
      enum: ['subscription', 'voucher', 'renewal', 'topup', 'org_subscription', 'hotspot_user', 'starlink_renewal'],
      required: true,
    },
    /** Platform take-rate applied when settling the org wallet (basis points). */
    feeBps: { type: Number },
    platformFeeCents: { type: Number },
    /** amountCents − platformFeeCents credited to the vendor wallet. */
    orgNetCents: { type: Number },
    /**
     * Set atomically by the one caller allowed to credit the org wallet for this tx.
     * Kept outside `meta` because callers rewrite `meta` wholesale on save.
     */
    walletClaimedAt: { type: Date, default: null },
    /** When admins were alerted that this payment is stuck (alert once per payment). */
    stuckAlertedAt: { type: Date, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

transactionSchema.index({ userId: 1 });
transactionSchema.index({ status: 1 });
transactionSchema.index({ createdAt: -1 });

export const Transaction =
  mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);
