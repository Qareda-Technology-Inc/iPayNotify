import express from 'express';
import mongoose from 'mongoose';
import { HotspotVoucher } from '../models/index.js';
import {
  buildTicketFilter,
  deleteTickets,
  deleteUnusedTickets,
  generateVouchers,
  MAX_UNUSED_DELETE,
  unusedDeletePreview,
  listHotspotServersForRouter,
  listTicketBatches,
  listTickets,
  MAX_TICKETS_PER_BATCH,
  previewVouchers,
  ticketStats,
  reconcileHotspotVoucherUsage,
  removeVoucherFromRouter,
  syncRouterVouchers,
  syncVoucherToRouter,
} from '../services/hotspotService.js';
import { syncHotspotExpiryScheduler } from '../services/hotspotExpirySchedulerService.js';
import {
  createHotspotUser,
  importRouterUsers,
  listRouterUsersToImport,
  renewHotspotUser,
  updateHotspotUser,
} from '../services/hotspotUserService.js';
import { pushCaptivePortalToRouter } from '../services/captivePortalPushService.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import {
  archiveLinkedUsage,
  backfillOnlineVouchers,
  issueIdsForSellerKey,
  sellerCodeHoldings,
} from '../services/ticketLedgerService.js';
import { requireRoles } from '../middleware/requireRoles.js';
import { orgQuery } from '../utils/tenantScope.js';

export const hotspotRouter = express.Router();

hotspotRouter.use(requireRoles('super_admin', 'org_admin', 'org_staff', 'ticket_manager'));

hotspotRouter.get(
  '/routers/:id/servers',
  asyncHandler(async (req, res) => {
    res.json(await listHotspotServersForRouter(req.params.id, req.organizationId));
  })
);

hotspotRouter.post(
  '/routers/:id/sync-expiry-scheduler',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    const result = await syncHotspotExpiryScheduler(req.params.id, req.organizationId);
    res.json(result);
  })
);

/** Body: { dryRun?: boolean } — re-add unused tickets missing from the router (max 200 per call). */
hotspotRouter.post(
  '/routers/:id/sync-tickets',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    res.json(
      await syncRouterVouchers({
        routerId: req.params.id,
        organizationId: req.organizationId,
        dryRun: Boolean(req.body?.dryRun),
      })
    );
  })
);

hotspotRouter.post(
  '/routers/:id/push-captive-portal',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    res.json(
      await pushCaptivePortalToRouter(req.params.id, req.organizationId, {
        hotspotServer: req.body?.hotspotServer,
      })
    );
  })
);

hotspotRouter.post(
  '/vouchers/preview',
  asyncHandler(async (req, res) => {
    const { count = 1, packageId, routerId, hotspotServer } = req.body;
    if (!packageId) {
      return res.status(400).json({ error: 'packageId is required' });
    }
    if (!routerId) {
      return res.status(400).json({ error: 'routerId is required' });
    }
    const preview = await previewVouchers({
      count,
      packageId,
      routerId,
      hotspotServer,
      organizationId: req.organizationId,
    });
    res.json(preview);
  })
);
/** `seller`: a seller key from /vouchers/sellers, or `stock` for codes not handed to any seller. */
async function ticketFilterFromQuery(req, { withStatus = true, defaultStatus = '' } = {}) {
  const src = { ...req.query, ...(req.method === 'POST' ? req.body : {}) };
  const seller = String(src.seller || '').trim();
  const sellerFilter =
    seller === 'stock'
      ? { inStock: true }
      : seller
        ? { issueSaleIds: await issueIdsForSellerKey(req.organizationId, seller) }
        : {};
  return buildTicketFilter({
    ...sellerFilter,
    base: orgQuery(req.organizationId),
    status: withStatus ? String(src.status || defaultStatus || '') : '',
    routerId: src.routerId,
    packageId: src.packageId,
    batch: src.batch,
    q: src.q,
    type: src.type,
  });
}

/** Sellers that were handed codes, with how many of them are still not activated. */
hotspotRouter.get(
  '/vouchers/sellers',
  asyncHandler(async (req, res) => {
    res.json(await sellerCodeHoldings(req.organizationId));
  })
);

/** GET /vouchers?status=unused|active|expired&routerId=&packageId=&batch=&q=&page=&limit= */
hotspotRouter.get(
  '/vouchers',
  asyncHandler(async (req, res) => {
    res.json(
      await listTickets(await ticketFilterFromQuery(req), {
        page: req.query.page,
        limit: req.query.limit,
      })
    );
  })
);

hotspotRouter.get(
  '/vouchers/stats',
  asyncHandler(async (req, res) => {
    res.json(await ticketStats(await ticketFilterFromQuery(req, { withStatus: false })));
  })
);

hotspotRouter.get(
  '/vouchers/batches',
  asyncHandler(async (req, res) => {
    res.json(await listTicketBatches(orgQuery(req.organizationId), { limit: req.query.limit }));
  })
);

/** Tickets for printing. Unused only unless `status` is given explicitly. */
hotspotRouter.get(
  '/vouchers/export',
  asyncHandler(async (req, res) => {
    const filter = await ticketFilterFromQuery(req, { defaultStatus: 'unused' });
    const max = 3000;
    const items = await HotspotVoucher.find(filter)
      .populate('packageId', 'name priceCents currency')
      .populate('routerId', 'name comment host')
      .sort({ createdAt: -1, code: 1 })
      .limit(max + 1)
      .lean();
    res.json({ items: items.slice(0, max), truncated: items.length > max });
  })
);

/**
 * POST /vouchers/bulk-delete
 * Body: { ids: string[] } or { status: 'expired', routerId?, packageId?, batch? }.
 * Filter deletes are limited to expired tickets so live stock is never wiped by accident.
 */
hotspotRouter.post(
  '/vouchers/bulk-delete',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    const ids = Array.isArray(req.body?.ids)
      ? req.body.ids.map(String).filter((id) => mongoose.isValidObjectId(id))
      : [];
    let filter;
    if (!ids.length && req.body?.status === 'unused') {
      /* Unused codes for the current filter. `dryRun` returns the counts; the real delete must send
         `confirmCount` equal to what the admin was shown, so a changed filter or new stock is never wiped. */
      const organizationId = req.organizationId;
      if (organizationId) await backfillOnlineVouchers(organizationId);
      const unusedFilter = await ticketFilterFromQuery(req);
      const preview = await unusedDeletePreview(unusedFilter);
      if (req.body?.dryRun === true) return res.json(preview);
      if (Number(req.body?.confirmCount) !== preview.deletable) {
        return res.status(409).json({
          error: `The number of unused codes changed (now ${preview.deletable}). Check again and confirm.`,
          ...preview,
        });
      }
      if (preview.deletable > MAX_UNUSED_DELETE) {
        return res.status(400).json({
          error: `That is ${preview.deletable} codes. Delete up to ${MAX_UNUSED_DELETE} at a time — narrow it by router, plan or batch.`,
        });
      }
      return res.json({ ...preview, ...(await deleteUnusedTickets(unusedFilter)) });
    }
    if (ids.length) {
      filter = { $and: [orgQuery(req.organizationId), { _id: { $in: ids.slice(0, 2000) } }] };
    } else if (req.body?.status === 'expired') {
      filter = await ticketFilterFromQuery(req);
    } else {
      return res.status(400).json({ error: 'Pass ticket ids, or status "expired" to clear expired tickets.' });
    }
    const vouchers = await HotspotVoucher.find(filter).limit(5000);
    res.json(await deleteTickets(vouchers));
  })
);

hotspotRouter.post(
  '/vouchers/generate',
  asyncHandler(async (req, res) => {
    const { count = 1, packageId, routerId, hotspotServer, codes, pushToRouter } = req.body;
    if (!packageId) {
      return res.status(400).json({ error: 'packageId is required' });
    }
    if (!routerId) {
      return res.status(400).json({ error: 'routerId is required' });
    }
    const n = Math.min(MAX_TICKETS_PER_BATCH, Math.max(1, Number(count) || 1));
    const vouchers = await generateVouchers({
      count: n,
      packageId,
      routerId,
      hotspotServer,
      codes,
      pushToRouter: pushToRouter !== false,
      /* Never save tickets the router does not have: refuse when it is offline. */
      requireRouter: pushToRouter !== false,
      organizationId: req.organizationId,
    });
    const pushed = pushToRouter !== false;
    const failedById = new Map((vouchers.routerPush?.failed || []).map((f) => [f.id, f.error]));
    res.status(201).json(
      vouchers.map((v) => ({
        id: v._id,
        batchId: v.batchId,
        code: v.code,
        password: v.password && v.password !== v.code ? v.password : undefined,
        codeType: v.codeType,
        hotspotServer: v.hotspotServer || '',
        profileName: v.profileName,
        validUntil: v.validUntil,
        dataLimitBytes: v.dataLimitBytes,
        timeLimitSeconds: v.timeLimitSeconds,
        elapsedSeconds: v.elapsedSeconds,
        usersPerTicket: v.usersPerTicket,
        speedUpMbps: v.speedUpMbps,
        speedDownMbps: v.speedDownMbps,
        packageId: v.packageId,
        mikrotikInternalId: v.mikrotikInternalId || null,
        pushedToRouter: pushed && !failedById.has(String(v._id)),
        routerError: failedById.get(String(v._id)) || undefined,
      }))
    );
  })
);

/** Named hotspot user: a typed user name (and optional password) on a plan, instead of a generated ticket. */
function hotspotUserJson(out) {
  const v = out.user;
  return {
    user: {
      _id: v._id,
      code: v.code,
      password: v.password || '',
      packageId: v.packageId,
      routerId: v.routerId,
      hotspotServer: v.hotspotServer || '',
      customerName: v.customerName || '',
      customerPhone: v.customerPhone || '',
      renewedAt: v.renewedAt,
    },
    pushedToRouter: !out.routerError,
    routerError: out.routerError,
    sale: out.sale,
  };
}

/** Body: { routerId, packageId, username, password?, generatePassword?, hotspotServer?, customerName?, customerPhone?, amountCents? } */
hotspotRouter.post(
  '/users',
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const out = await createHotspotUser({
      organizationId: req.organizationId,
      routerId: b.routerId,
      packageId: b.packageId,
      username: b.username,
      password: b.password,
      generatePassword: b.generatePassword === true,
      hotspotServer: b.hotspotServer,
      customerName: b.customerName,
      customerPhone: b.customerPhone,
      amountCents: b.amountCents,
      adminEmail: req.admin?.email,
    });
    res.status(201).json(hotspotUserJson(out));
  })
);

/** Body: { packageId?, amountCents? } — fresh period; the clock starts at the next login. */
hotspotRouter.post(
  '/users/:id/renew',
  asyncHandler(async (req, res) => {
    const out = await renewHotspotUser(req.params.id, {
      organizationId: req.organizationId,
      packageId: req.body?.packageId,
      amountCents: req.body?.amountCents,
      adminEmail: req.admin?.email,
    });
    res.json(hotspotUserJson(out));
  })
);

/** Body: { username?, password?, generatePassword?, hotspotServer?, customerName?, customerPhone? } — fields left out stay. */
hotspotRouter.patch(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const b = req.body || {};
    const out = await updateHotspotUser(req.params.id, {
      organizationId: req.organizationId,
      username: b.username,
      password: b.password,
      generatePassword: b.generatePassword === true,
      hotspotServer: b.hotspotServer,
      customerName: b.customerName,
      customerPhone: b.customerPhone,
    });
    res.json(hotspotUserJson(out));
  })
);

/** Hotspot users already on the router that QareFi does not have yet. */
hotspotRouter.get(
  '/routers/:id/router-users',
  asyncHandler(async (req, res) => {
    res.json(await listRouterUsersToImport({ routerId: req.params.id, organizationId: req.organizationId }));
  })
);

/** Body: { users: [{ name, packageId }] } — nothing is changed on the router and no sale is recorded. */
hotspotRouter.post(
  '/routers/:id/import-users',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    res.json(
      await importRouterUsers({
        routerId: req.params.id,
        organizationId: req.organizationId,
        users: req.body?.users,
      })
    );
  })
);

hotspotRouter.post(
  '/vouchers/reconcile',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    const summary = await reconcileHotspotVoucherUsage(req.organizationId);
    res.json(summary);
  })
);

hotspotRouter.post(
  '/vouchers/:id/sync',
  asyncHandler(async (req, res) => {
    const v = await HotspotVoucher.findOne({
      _id: req.params.id,
      ...orgQuery(req.organizationId),
    });
    if (!v) return res.status(404).json({ error: 'Not found' });
    await syncVoucherToRouter(v);
    res.json(v);
  })
);

hotspotRouter.delete(
  '/vouchers/:id',
  requireRoles('super_admin', 'org_admin', 'org_staff'),
  asyncHandler(async (req, res) => {
    const v = await HotspotVoucher.findOne({
      _id: req.params.id,
      ...orgQuery(req.organizationId),
    });
    if (!v) return res.status(404).json({ error: 'Not found' });
    try {
      await removeVoucherFromRouter(v);
    } catch {
      /* router may be offline — still delete DB row */
    }
    await archiveLinkedUsage([v]);
    await HotspotVoucher.deleteOne({ _id: v._id });
    res.json({ ok: true });
  })
);
