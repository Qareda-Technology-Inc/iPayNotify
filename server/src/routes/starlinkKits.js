import express from 'express';
import {
  listStarlinkKits,
  getStarlinkKit,
  createStarlinkKit,
  updateStarlinkKit,
  deleteStarlinkKit,
  adminRenewStarlinkKit,
  undoLastStarlinkRenewal,
  runStarlinkReminderJob,
  kitStatus,
} from '../services/starlinkKitService.js';
import { Transaction } from '../models/index.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { requireRoles } from '../middleware/requireRoles.js';
import { requireOrgModule } from '../middleware/requireOrgModule.js';
import { logOrgAudit } from '../services/orgAuditService.js';
import { publicRenewUrl } from '../utils/renewLink.js';

export const starlinkKitsRouter = express.Router();

starlinkKitsRouter.use(requireRoles('super_admin', 'org_admin', 'org_staff'));
starlinkKitsRouter.use(requireOrgModule('starlink'));

const adminsOnly = requireRoles('super_admin', 'org_admin');

function view(kit) {
  const k = typeof kit.toObject === 'function' ? kit.toObject() : kit;
  const { remindersSent, ...rest } = k;
  return { ...rest, ...kitStatus(k), renewUrl: k.renewCode ? publicRenewUrl(k.renewCode) : '' };
}

function audit(req, action, kit, meta = {}) {
  void logOrgAudit({
    organizationId: kit.organizationId || req.organizationId,
    actorEmail: req.admin?.email,
    action,
    meta: { kitId: String(kit._id), kitNumber: kit.kitNumber, ...meta },
  });
}

starlinkKitsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    res.json(await listStarlinkKits(req.organizationId));
  })
);

starlinkKitsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const kit = await createStarlinkKit(req.body || {}, req.organizationId);
    audit(req, 'starlink.create', kit);
    res.status(201).json(view(kit));
  })
);

/** Online payments for this kit (newest first), alongside the renewals history on the kit. */
starlinkKitsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const kit = await getStarlinkKit(req.params.id, req.organizationId);
    if (!kit) return res.status(404).json({ error: 'Kit not found.' });
    const payments = await Transaction.find({ starlinkKitId: kit._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('status amountCents currency customerPhone clientReference createdAt meta.renewedUntil')
      .lean();
    res.json({ ...view(kit), payments });
  })
);

starlinkKitsRouter.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const kit = await updateStarlinkKit(req.params.id, req.body || {}, req.organizationId);
    audit(req, 'starlink.update', kit, { fields: Object.keys(req.body || {}) });
    res.json(view(kit));
  })
);

starlinkKitsRouter.delete(
  '/:id',
  adminsOnly,
  asyncHandler(async (req, res) => {
    const kit = await getStarlinkKit(req.params.id, req.organizationId);
    if (!kit) return res.status(404).json({ error: 'Kit not found.' });
    await deleteStarlinkKit(req.params.id, req.organizationId);
    audit(req, 'starlink.delete', kit, { customerName: kit.customerName });
    res.json({ ok: true });
  })
);

/** Record a renewal paid outside the app. Body: { periods, method, amountCents, note, notifyCustomer } */
starlinkKitsRouter.post(
  '/:id/renew',
  asyncHandler(async (req, res) => {
    const out = await adminRenewStarlinkKit(
      req.params.id,
      { ...(req.body || {}), actorEmail: req.admin?.email },
      req.organizationId
    );
    audit(req, 'starlink.renew', out.kit, {
      periods: req.body?.periods ?? 1,
      method: req.body?.method,
      fromDue: out.fromDue,
      toDue: out.toDue,
    });
    res.json(view(out.kit));
  })
);

starlinkKitsRouter.post(
  '/:id/undo-renewal',
  adminsOnly,
  asyncHandler(async (req, res) => {
    const kit = await undoLastStarlinkRenewal(req.params.id, req.organizationId);
    audit(req, 'starlink.undo_renewal', kit, { nextDueDate: kit.nextDueDate });
    res.json(view(kit));
  })
);

/** Send today's reminders now (they also go out daily on their own). */
starlinkKitsRouter.post(
  '/reminders/run',
  adminsOnly,
  asyncHandler(async (req, res) => {
    res.json(await runStarlinkReminderJob({ organizationId: req.organizationId }));
  })
);
