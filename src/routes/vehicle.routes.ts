import { Router, Request, Response } from "express";
import { VehicleService } from "../services/vehicle.service.js";
import { requirePermission } from "../middleware/auth.js";
import { sendError } from "../http/errors.js";
import { parseBody, requireUuid } from "../http/validation.js";
import { z } from "zod";

const km = z.number().int().min(0).max(10_000_000);

const createVehicleSchema = z.object({
  plateNumber: z.string().trim().min(1).max(50),
  model: z.string().trim().max(200).optional(),
  // Vehicle types come from the VEHICLE_TYPES reference list, so any code is allowed.
  vehicleType: z.string().trim().min(1).max(100).optional(),
  assignedDriver: z.string().trim().max(200).optional(),
  currentKm: km.optional(),
  lastPmsKm: km.optional(),
  pmsIntervalKm: z.number().int().min(100).max(1_000_000).optional(),
});

const mileageSchema = z.object({ endingKm: km });

type VehicleTypeCode = NonNullable<
  Parameters<typeof VehicleService.createVehicle>[0]["vehicleType"]
>;

export const vehicleRouter = Router();

// GET /api/vehicles - List all vehicles with live PMS calculations
vehicleRouter.get(
  "/",
  requirePermission("read", "Vehicle"),
  async (req: Request, res: Response) => {
    try {
      const list = await VehicleService.listVehicles();
      res.json(list);
    } catch (err: unknown) {
      sendError(res, err);
    }
  },
);

// GET /api/vehicles/:id
vehicleRouter.get(
  "/:id",
  requirePermission("read", "Vehicle"),
  async (req: Request, res: Response) => {
    try {
      const vehicle = await VehicleService.getVehicleById(
        String(req.params.id),
      );
      if (!vehicle) {
        res.status(404).json({ error: "Vehicle not found" });
        return;
      }
      res.json(vehicle);
    } catch (err: unknown) {
      sendError(res, err);
    }
  },
);

// POST /api/vehicles - Register new vehicle
vehicleRouter.post(
  "/",
  requirePermission("create", "Vehicle"),
  async (req: Request, res: Response) => {
    try {
      const {
        plateNumber,
        model,
        vehicleType,
        assignedDriver,
        currentKm,
        lastPmsKm,
        pmsIntervalKm,
      } = parseBody(createVehicleSchema, req.body);

      const vehicle = await VehicleService.createVehicle({
        plateNumber,
        model,
        vehicleType: vehicleType as VehicleTypeCode | undefined,
        assignedDriver,
        currentKm,
        lastPmsKm,
        pmsIntervalKm,
      });

      res.status(201).json(vehicle);
    } catch (err: unknown) {
      sendError(res, err);
    }
  },
);

// POST /api/vehicles/:id/mileage - Direct odometer update
vehicleRouter.post(
  "/:id/mileage",
  requirePermission("update", "Vehicle"),
  async (req: Request, res: Response) => {
    try {
      const { endingKm } = parseBody(mileageSchema, req.body);

      const updated = await VehicleService.updateMileage(
        requireUuid(req.params.id, "Vehicle id"),
        endingKm,
      );
      res.json(updated);
    } catch (err: unknown) {
      sendError(res, err);
    }
  },
);
