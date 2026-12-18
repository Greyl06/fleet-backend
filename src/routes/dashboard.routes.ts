import { Router, Request, Response } from "express";
import { desc } from "drizzle-orm";
import { db } from "../db/connection.js";
import {
  vehicles,
  purchaseRequisitions,
  tsrfRequests,
  activityLogs,
  formSubmissions,
} from "../db/schema.js";
import { sendError } from "../http/errors.js";
import type { Subject } from "../auth/abilities.js";

export const dashboardRouter = Router();

// GET /api/dashboard/stats - Real-time aggregated operational metrics (TICKET-106)
// Every signed-in role opens the dashboard, so each section follows the read
// permission of the data behind it; a section the caller cannot read is null.
dashboardRouter.get("/stats", async (req: Request, res: Response) => {
  try {
    const can = (subject: Subject) => req.ability?.can("read", subject) === true;

    let vehicleStats: {
      activeVehicles: number;
      totalVehicles: number;
      pmsDueVehicles: number;
      pmsApproaching: number;
      pmsAlerts: number;
    } | null = null;
    if (can("Vehicle")) {
      const vehicleList = await db
        .select({
          id: vehicles.id,
          status: vehicles.status,
          currentKm: vehicles.currentKm,
          lastPmsKm: vehicles.lastPmsKm,
          pmsIntervalKm: vehicles.pmsIntervalKm,
        })
        .from(vehicles);

      const pmsDueVehicles = vehicleList.filter(
        (v) =>
          v.status === "pms_due" ||
          v.currentKm - v.lastPmsKm >= v.pmsIntervalKm,
      ).length;
      vehicleStats = {
        activeVehicles: vehicleList.filter((v) => v.status === "active").length,
        totalVehicles: vehicleList.length,
        pmsDueVehicles,
        pmsApproaching: vehicleList.filter((v) => {
          const remaining = v.lastPmsKm + v.pmsIntervalKm - v.currentKm;
          return remaining > 0 && remaining <= 500 && v.status === "active";
        }).length,
        pmsAlerts: pmsDueVehicles,
      };
    }

    let prStats: { pendingPrs: number; pendingPrTotalValue: number } | null = null;
    if (can("PurchaseRequisition")) {
      const pendingPrs = (
        await db
          .select({
            status: purchaseRequisitions.status,
            amount: purchaseRequisitions.amount,
          })
          .from(purchaseRequisitions)
      ).filter((pr) => pr.status === "pending");
      prStats = {
        pendingPrs: pendingPrs.length,
        pendingPrTotalValue: pendingPrs.reduce((sum, pr) => sum + (pr.amount || 0), 0),
      };
    }

    let tsrfStats: { openTsrfCount: number; dispatchedCount: number } | null = null;
    if (can("TSRFRequest")) {
      const tsrfs = await db
        .select({ tripStatus: tsrfRequests.tripStatus })
        .from(tsrfRequests);
      const submissions = await db
        .select({ status: formSubmissions.status })
        .from(formSubmissions);

      const openLegacy = tsrfs.filter((t) =>
        ["requested", "approved", "dispatched", "in_transit"].includes(t.tripStatus),
      ).length;
      const openSubmissions = submissions.filter((s) =>
        ["draft", "in_review", "in_progress"].includes(s.status),
      ).length;
      tsrfStats = {
        openTsrfCount: openLegacy + openSubmissions,
        dispatchedCount: tsrfs.filter((t) =>
          ["dispatched", "in_transit"].includes(t.tripStatus),
        ).length,
      };
    }

    let recentActivity: Array<{
      id: string;
      userName: string | null;
      userRole: string | null;
      action: string;
      module: string;
      description: string;
      severity: string;
      createdAt: Date;
    }> | null = null;
    if (can("AuditLog")) {
      const recentLogs = await db
        .select()
        .from(activityLogs)
        .orderBy(desc(activityLogs.createdAt))
        .limit(10);
      recentActivity = recentLogs.map((log) => ({
        id: log.id,
        userName: log.userName,
        userRole: log.userRole,
        action: log.action,
        module: log.module,
        description: log.description,
        severity: log.severity,
        createdAt: log.createdAt,
      }));
    }

    res.json({
      activeVehicles: vehicleStats?.activeVehicles ?? null,
      totalVehicles: vehicleStats?.totalVehicles ?? null,
      pmsDueVehicles: vehicleStats?.pmsDueVehicles ?? null,
      pmsApproaching: vehicleStats?.pmsApproaching ?? null,
      pmsAlerts: vehicleStats?.pmsAlerts ?? null,
      pendingPrs: prStats?.pendingPrs ?? null,
      pendingPrTotalValue: prStats?.pendingPrTotalValue ?? null,
      openTsrfCount: tsrfStats?.openTsrfCount ?? null,
      dispatchedCount: tsrfStats?.dispatchedCount ?? null,
      recentActivity,
    });
  } catch (err: unknown) {
    sendError(res, err);
  }
});
