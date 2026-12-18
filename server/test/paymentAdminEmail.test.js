import { describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => []);

/* No real email is sent. */
vi.mock('../src/integrations/mail.js', async (o) => ({
  ...(await o()),
  sendSmtpMail: vi.fn(async (m) => {
    sent.push(m);
    return { ok: true };
  }),
}));

const { Admin, Transaction } = await import('../src/models/index.js');
const { notifyTransactionPaidAdminEmail } = await import('../src/services/paymentAdminNotifyService.js');
const { createHotspotPackage, createOrg, createRouter } = await import('./helpers/fixtures.js');

describe('admin email for a paid ticket', () => {
  it('shows type, amount, site, package, voucher code and phone; no references', async () => {
    const org = await createOrg();
    await Admin.create({ email: `owner${Date.now()}@isp.test`, role: 'org_admin', status: 'active', organizationId: org._id, passwordHash: 'x' });
    const router = await createRouter(org, { name: 'Osu Hostel' });
    const pkg = await createHotspotPackage(org, { name: '1 Day', priceCents: 800 });
    const tx = await Transaction.create({
      organizationId: org._id,
      packageId: pkg._id,
      amountCents: 800,
      currency: 'GHS',
      status: 'paid',
      kind: 'voucher',
      clientReference: 'QF-test-ref-123',
      providerReference: 'PROV-999',
      customerPhone: '233241234567',
      meta: { routerId: String(router._id) },
    });

    sent.length = 0;
    await notifyTransactionPaidAdminEmail(tx, { kind: 'voucher', voucherCode: '48213907', packageName: '1 Day' });

    expect(sent).toHaveLength(1);
    const m = sent[0];
    expect(m.subject).toMatch(/ — Hotspot ticket paid \(GHS 8\.00\) at Osu Hostel$/);
    expect(m.text).toContain('Type: Hotspot ticket\nAmount: GHS 8.00\nSite: Osu Hostel\nPackage: 1 Day\nVoucher code: 48213907\nPhone: 233241234567');
    expect(m.html).toContain('Osu Hostel');
    expect(m.html).toContain('48213907');
    for (const body of [m.text, m.html]) {
      expect(body).not.toMatch(/QF-test-ref-123|PROV-999|reference/i);
    }
  });
});
