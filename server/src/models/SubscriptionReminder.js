import mongoose from 'mongoose';

/**
 * Super admin's own reminder list for subscriptions customers renew outside the app
 * (Starlink, ticket subscriptions, remote access…). The renewal date is fixed: marking it
 * renewed moves it one month on the same day, however late the customer paid.
 */
const subscriptionReminderSchema = new mongoose.Schema(
  {
    customerName: { type: String, trim: true, required: true },
    phone: { type: String, trim: true },
    /** What it is, e.g. "Starlink", "Ticket subscription", "Remote access". */
    service: { type: String, trim: true },
    renewalDate: { type: Date, required: true },
    /** Day of the month it renews (1–31); short months use their last day. */
    billingDay: { type: Number, required: true, min: 1, max: 31 },
    graceDays: { type: Number, default: 21, min: 0, max: 90 },
    /** Price of one month, paid online on the renew page (to the platform's Hubtel account). */
    priceCents: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'GHS' },
    /** Renew ID for the online renew page; unique across PPPoE lines too. */
    renewCode: { type: String, trim: true, uppercase: true, sparse: true, unique: true },
    lastRenewedAt: { type: Date },
    /** Online payments already applied: one payment renews once. */
    paidTransactionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  },
  { timestamps: true }
);

subscriptionReminderSchema.index({ renewalDate: 1 });

export const SubscriptionReminder =
  mongoose.models.SubscriptionReminder || mongoose.model('SubscriptionReminder', subscriptionReminderSchema);
