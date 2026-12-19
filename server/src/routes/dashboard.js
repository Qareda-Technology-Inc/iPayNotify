import express from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { requireRoles } from '../middleware/requireRoles.js';
import { getDashboardSummary } from '../services/dashboardStatsService.js';
import { getOrgAnalytics } from '../services/orgAnalyticsService.js';

export const dashboardRouter = express.Router();

dashboardRouter.use(requireRoles('super_admin', 'org_admin', 'org_staff', 'ticket_manager'));

dashboardRouter.get(
  '/summary',
  asyncHandler(async (req, res) => {
    res.json(await getDashboardSummary(req.organizationId));
  })
);

/** GET /analytics?from=&to=&tz=&routerId= — one organisation's sales and usage (org admins). */
dashboardRouter.get(
  '/analytics',
  requireRoles('super_admin', 'org_admin'),
  asyncHandler(async (req, res) => {
    if (!req.organizationId) return res.status(400).json({ error: 'Choose an organisation first.' });
    const from = new Date(String(req.query.from || ''));
    const to = new Date(String(req.query.to || ''));
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      return res.status(400).json({ error: 'Choose a valid period.' });
    }
    if (from > new Date()) return res.status(400).json({ error: 'That period has not started yet.' });
    if (to - from > 400 * 86400000) return res.status(400).json({ error: 'Pick a period of 400 days or less.' });
    const tz = /^[A-Za-z_]+\/[A-Za-z_]+$/.test(String(req.query.tz || '')) ? String(req.query.tz) : 'Africa/Accra';
    const routerId = mongoose.isValidObjectId(String(req.query.routerId || '')) ? String(req.query.routerId) : '';
    res.json(await getOrgAnalytics(req.organizationId, { from, to, tz, routerId }));
  })
);
