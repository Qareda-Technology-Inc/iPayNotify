import mongoose from 'mongoose';

const hotspotVoucherSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      index: true,
    },
    packageId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlanPackage' },
    routerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Router', required: true },
    /** Shared by every ticket created in one generate run. */
    batchId: { type: String, index: true },
    /** Login name (PIN or username). */
    code: { type: String, required: true },
    /** Password when codeType is user_pass; otherwise usually same as code. */
    password: { type: String },
    codeType: { type: String, enum: ['pin', 'user_pass'], default: 'pin' },
    profileName: { type: String, required: true },
    dataLimitBytes: { type: Number },
    /** Online-only time (paused) → MikroTik limit-uptime. */
    timeLimitSeconds: { type: Number },
    /** Wall-clock from first activation (elapsed). Applied to validUntil on first use. */
    elapsedSeconds: { type: Number },
    usersPerTicket: { type: Number, default: 1 },
    speedUpMbps: { type: Number },
    speedDownMbps: { type: Number },
    /** MikroTik /ip/hotspot server name this voucher is bound to. */
    hotspotServer: { type: String, trim: true, default: '' },
    validUntil: { type: Date },
    /** First time this code appeared in /ip/hotspot/active. */
    usedAt: { type: Date },
    /** MAC of the first device that used this ticket (shown to admins; the ticket is not tied to it). */
    lockedMac: { type: String, trim: true, default: '' },
    /** Last reconcile snapshot from MikroTik hotspot user / active. */
    lastSeenAt: { type: Date },
    bytesIn: { type: Number, default: 0 },
    bytesOut: { type: Number, default: 0 },
    mikrotikInternalId: { type: String },
    /** Ticket operations: the issue (TicketSale) that handed this code to a seller. */
    issueSaleId: { type: mongoose.Schema.Types.ObjectId, ref: 'TicketSale', default: null, index: true },
    issuedAt: { type: Date, default: null },
    /**
     * `online` = bought by a customer on the portal; never handed to sellers.
     * `user` = a named hotspot user (e.g. "richmond") added by an admin and renewed in place.
     */
    source: { type: String, enum: ['batch', 'online', 'user'], default: 'batch' },
    /** Named users only: who the account is for. */
    customerName: { type: String, trim: true, default: '' },
    customerPhone: { type: String, trim: true, default: '' },
    /** Named users only: last time an admin renewed it. */
    renewedAt: { type: Date, default: null },
    /** Named users only: brought in from a user that already existed on the router. */
    importedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

hotspotVoucherSchema.index({ validUntil: 1 });
hotspotVoucherSchema.index({ usedAt: 1 });
hotspotVoucherSchema.index({ routerId: 1, code: 1 }, { unique: true });

export const HotspotVoucher =
  mongoose.models.HotspotVoucher || mongoose.model('HotspotVoucher', hotspotVoucherSchema);
