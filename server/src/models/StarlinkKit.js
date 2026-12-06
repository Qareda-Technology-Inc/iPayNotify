import mongoose from 'mongoose';

/**
 * One Starlink kit whose subscription we track. Billing works like Starlink's own:
 * the renewal date is fixed to the kit's billing day and never moves, even when the
 * customer pays late. After the renewal date the customer has `graceDays` to pay.
 */
const starlinkKitSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    /** Optional link to a billing customer. */
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    customerName: { type: String, trim: true, required: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true },
    /** Starlink kit number, e.g. KIT304125361. */
    kitNumber: { type: String, trim: true, uppercase: true, required: true },
    /** Starlink account number, e.g. ACC-2345678-12345-6. */
    starlinkAccount: { type: String, trim: true },
    location: { type: String, trim: true },
    /** Starlink plan, e.g. Residential, Roam 50GB. */
    planName: { type: String, trim: true },
    /** What the customer pays us per period. */
    priceCents: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'GHS' },
    /** Day of the month the bill is due (1–31). Short months use their last day. */
    billingDay: { type: Number, required: true, min: 1, max: 31 },
    periodMonths: { type: Number, default: 1, min: 1, max: 12 },
    /** Start of the first unpaid period: the renewal date. Paid up to here. */
    nextDueDate: { type: Date, required: true },
    graceDays: { type: Number, default: 21, min: 0, max: 90 },
    /** Platform-unique public renew ID; shares the namespace with PPPoE renew IDs. */
    renewCode: { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    /** SMS the customer before the date and during grace. */
    smsReminders: { type: Boolean, default: true },
    /** Stopped tracking (kit returned / service ended). */
    cancelled: { type: Boolean, default: false },
    notes: { type: String, trim: true },
    lastRenewedAt: { type: Date },
    /** Each renewal: who, how and which periods it covered. */
    renewals: {
      type: [
        {
          _id: false,
          at: { type: Date, default: Date.now },
          periods: { type: Number, default: 1 },
          fromDue: { type: Date },
          toDue: { type: Date },
          method: { type: String, enum: ['online', 'cash', 'momo', 'bank', 'other'], default: 'other' },
          amountCents: { type: Number, default: 0 },
          by: { type: String },
          transactionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
          note: { type: String },
        },
      ],
      default: [],
    },
    /** Reminder SMS already sent, one per due date and step (e.g. "before-3", "grace-7"). */
    remindersSent: {
      type: [{ _id: false, due: { type: Date }, step: { type: String }, at: { type: Date } }],
      default: [],
    },
  },
  { timestamps: true }
);

starlinkKitSchema.index({ organizationId: 1, kitNumber: 1 }, { unique: true });
starlinkKitSchema.index({ nextDueDate: 1 });
starlinkKitSchema.index({ phone: 1 });

export const StarlinkKit = mongoose.models.StarlinkKit || mongoose.model('StarlinkKit', starlinkKitSchema);
