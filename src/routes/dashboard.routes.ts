import { Router, Request, Response } from "express";
import { desc, eq, inArray, sql } from "drizzle-orm";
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
      // Counted in the database: the dashboard never loads the fleet to count it.
      const dueCondition = sql`(${vehicles.status} = 'pms_due' or ${vehicles.currentKm} - ${vehicles.lastPmsKm} >= ${vehicles.pmsIntervalKm})`;
      const remainingKm = sql`(${vehicles.lastPmsKm} + ${vehicles.pmsIntervalKm} - ${vehicles.currentKm})`;
      const [row] = await db
        .select({
          totalVehicles: sql<string>`count(*)`,
          activeVehicles: sql<string>`count(*) filter (where ${vehicles.status} = 'active')`,
          pmsDueVehicles: sql<string>`count(*) filter (where ${dueCondition})`,
          pmsApproaching: sql<string>`count(*) filter (where ${vehicles.status} = 'active' and ${remainingKm} > 0 and ${remainingKm} <= 500)`,
        })
        .from(vehicles);
      const pmsDueVehicles = Number(row?.pmsDueVehicles ?? 0);
      vehicleStats = {
        activeVehicles: Number(row?.activeVehicles ?? 0),
        totalVehicles: Number(row?.totalVehicles ?? 0),
        pmsDueVehicles,
        pmsApproaching: Number(row?.pmsApproaching ?? 0),
        pmsAlerts: pmsDueVehicles,
      };
    }

    let prStats: { pendingPrs: number; pendingPrTotalValue: number } | null = null;
    if (can("PurchaseRequisition")) {
      const [row] = await db
        .select({
          pendingPrs: sql<string>`count(*)`,
          pendingPrTotalValue: sql<string>`coalesce(sum(${purchaseRequisitions.amount}), 0)`,
        })
        .from(purchaseRequisitions)
        .where(eq(purchaseRequisitions.status, "pending"));
      prStats = {
        pendingPrs: Number(row?.pendingPrs ?? 0),
        pendingPrTotalValue: Number(row?.pendingPrTotalValue ?? 0),
      };
    }

    let tsrfStats: { openTsrfCount: number; dispatchedCount: number } | null = null;
    if (can("TSRFRequest")) {
      const [legacy] = await db
        .select({
          open: sql<string>`count(*) filter (where ${inArray(tsrfRequests.tripStatus, ["requested", "approved", "dispatched", "in_transit"])})`,
          dispatched: sql<string>`count(*) filter (where ${inArray(tsrfRequests.tripStatus, ["dispatched", "in_transit"])})`,
        })
        .from(tsrfRequests);
      const [submissions] = await db
        .select({ open: sql<string>`count(*)` })
        .from(formSubmissions)
        .where(inArray(formSubmissions.status, ["draft", "in_review", "in_progress"]));
      tsrfStats = {
        openTsrfCount: Number(legacy?.open ?? 0) + Number(submissions?.open ?? 0),
        dispatchedCount: Number(legacy?.dispatched ?? 0),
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
