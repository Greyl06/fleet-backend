import { Router, Request, Response } from "express";
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import {
  formDefinitions,
  formSubmissions,
  formVersions,
  pinBudgetCharges,
  pinBudgetItems,
  projectPins,
} from "../db/schema.js";
import { requirePermission } from "../middleware/auth.js";
import {
  NotFoundError,
  ValidationError,
  sendError,
} from "../http/errors.js";
import {
  buildPinBudgetItemDedupKey,
  calculateBudgetItemTotal,
  calculatePinTotalBudget,
  createPinSchema,
  findDuplicatePinBudgetItem,
  formatBudgetAmount,
  formatDuplicatePinItemMessage,
  importPinItemsSchema,
  pinBudgetItemInputSchema,
  roundCurrency,
  toNumericString,
  updatePinSchema,
  type PinBudgetItemInput,
} from "../domain/pin.js";

export const pinsRouter = Router();
pinsRouter.use(requirePermission("read", "LovList"));

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertValidUuid(value: string, label: string): string {
  if (!UUID_REGEX.test(value)) {
    throw new ValidationError(`${label} must be a valid UUID.`);
  }
  return value;
}

type PinRow = typeof projectPins.$inferSelect;
type PinItemRow = typeof pinBudgetItems.$inferSelect;

interface ItemChargeRollup {
  pendingCost: number;
  deductedCost: number;
}

type DbExecutor = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db;

async function loadItemChargeRollups(
  executor: DbExecutor,
  pinIds: string[],
): Promise<Map<string, ItemChargeRollup>> {
  const map = new Map<string, ItemChargeRollup>();
  if (pinIds.length === 0) return map;

  const rows = await executor
    .select({
      pinBudgetItemId: pinBudgetCharges.pinBudgetItemId,
      chargeState: pinBudgetCharges.chargeState,
      total: sql<string>`COALESCE(SUM(${pinBudgetCharges.amount}), 0)`,
    })
    .from(pinBudgetCharges)
    .where(
      and(
        inArray(pinBudgetCharges.pinId, pinIds),
        inArray(pinBudgetCharges.chargeState, ["pending", "deducted"]),
      ),
    )
    .groupBy(pinBudgetCharges.pinBudgetItemId, pinBudgetCharges.chargeState);

  for (const row of rows) {
    const entry = map.get(row.pinBudgetItemId) ?? {
      pendingCost: 0,
      deductedCost: 0,
    };
    const amount = roundCurrency(Number(row.total));
    if (row.chargeState === "pending") {
      entry.pendingCost = amount;
    } else if (row.chargeState === "deducted") {
      entry.deductedCost = amount;
    }
    map.set(row.pinBudgetItemId, entry);
  }

  return map;
}

function serializePinItem(item: PinItemRow, rollup?: ItemChargeRollup) {
  const totalCost = Number(item.totalCost);
  const pendingCost = roundCurrency(rollup?.pendingCost ?? 0);
  const deductedCost = roundCurrency(rollup?.deductedCost ?? 0);
  const remainingBudget = roundCurrency(totalCost - deductedCost);
  return {
    id: item.id,
    pinId: item.pinId,
    budgetId: item.budgetId,
    budgetType: item.budgetType,
    description: item.description,
    quantity: Number(item.quantity),
    uom: item.uom,
    noOfDays: Number(item.noOfDays),
    unitCost: Number(item.unitCost),
    totalCost,
    pendingCost,
    deductedCost,
    remainingBudget,
    remarks: item.remarks,
    glNumber: item.glNumber,
    glCategory: item.glCategory,
    forms: item.forms,
    sortOrder: item.sortOrder,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function serializePin(
  pin: PinRow,
  items?: PinItemRow[],
  rollupsByItemId?: Map<string, ItemChargeRollup>,
) {
  const serializedItems = items
    ? items.map((item) => serializePinItem(item, rollupsByItemId?.get(item.id)))
    : undefined;
  const tsrfItemCount = items
    ? items.filter((item) => item.forms.trim().toUpperCase() === "TSRF").length
    : 0;
  const totalBudget = Number(pin.totalBudget);
  const pendingBudget = serializedItems
    ? calculatePinTotalBudget(
        serializedItems.map((item) => ({ totalCost: item.pendingCost })),
      )
    : 0;
  const deductedBudget = serializedItems
    ? calculatePinTotalBudget(
        serializedItems.map((item) => ({ totalCost: item.deductedCost })),
      )
    : 0;
  const remainingBudget = roundCurrency(totalBudget - deductedBudget);
  return {
    id: pin.id,
    pinNumber: pin.pinNumber,
    projectName: pin.projectName,
    poNumber: pin.poNumber,
    projectDuration: pin.projectDuration,
    totalBudget,
    pendingBudget,
    deductedBudget,
    remainingBudget,
    status: pin.status,
    itemCount: items ? items.length : 0,
    tsrfItemCount,
    ...(serializedItems ? { items: serializedItems } : {}),
    createdAt: pin.createdAt,
    updatedAt: pin.updatedAt,
  };
}

function toDbItemValues(
  pinId: string,
  input: PinBudgetItemInput,
  fallbackSortOrder: number,
) {
  const totalCost = calculateBudgetItemTotal(
    input.quantity,
    input.noOfDays,
    input.unitCost,
  );
  return {
    pinId,
    budgetId: input.budgetId.trim(),
    budgetType: input.budgetType.trim(),
    description: input.description.trim(),
    quantity: toNumericString(input.quantity),
    uom: input.uom.trim(),
    noOfDays: toNumericString(input.noOfDays),
    unitCost: toNumericString(input.unitCost),
    totalCost: toNumericString(totalCost),
    remarks: input.remarks.trim(),
    glNumber: input.glNumber.trim(),
    glCategory: input.glCategory.trim(),
    forms: input.forms.trim(),
    sortOrder: input.sortOrder ?? fallbackSortOrder,
    updatedAt: new Date(),
  };
}

async function recalculatePinTotal(
  executor: DbExecutor,
  pinId: string,
): Promise<number> {
  const rows = await executor
    .select({ totalCost: pinBudgetItems.totalCost })
    .from(pinBudgetItems)
    .where(eq(pinBudgetItems.pinId, pinId));
  const totalBudget = calculatePinTotalBudget(
    rows.map((row) => ({ totalCost: Number(row.totalCost) })),
  );
  await executor
    .update(projectPins)
    .set({
      totalBudget: toNumericString(totalBudget),
      updatedAt: new Date(),
    })
    .where(eq(projectPins.id, pinId));
  return totalBudget;
}

function parseOrThrow<T>(
  result:
    | { success: true; data: T }
    | { success: false; error: { issues: Array<{ message: string }> } },
): T {
  if (!result.success) {
    throw new ValidationError(
      result.error.issues[0]?.message ?? "Invalid request payload.",
    );
  }
  return result.data;
}

pinsRouter.get("/", async (req: Request, res: Response) => {
  try {
    const conditions = [];
    if (req.query.status === "active" || req.query.status === "inactive") {
      conditions.push(eq(projectPins.status, req.query.status));
    }
    if (typeof req.query.q === "string" && req.query.q.trim()) {
      const pattern = `%${req.query.q.trim()}%`;
      conditions.push(
        or(
          ilike(projectPins.pinNumber, pattern),
          ilike(projectPins.projectName, pattern),
          ilike(projectPins.poNumber, pattern),
        )!,
      );
    }

    const pins = await db
      .select()
      .from(projectPins)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(projectPins.createdAt), asc(projectPins.pinNumber));

    if (pins.length === 0) {
      return res.json([]);
    }

    const includeItems = req.query.includeItems === "true";
    const pinIds = pins.map((pin) => pin.id);
    const items = await db
      .select()
      .from(pinBudgetItems)
      .where(inArray(pinBudgetItems.pinId, pinIds))
      .orderBy(asc(pinBudgetItems.sortOrder), asc(pinBudgetItems.budgetId));

    const itemsByPin = new Map<string, PinItemRow[]>();
    for (const item of items) {
      const list = itemsByPin.get(item.pinId) ?? [];
      list.push(item);
      itemsByPin.set(item.pinId, list);
    }
    const rollups = await loadItemChargeRollups(db, pinIds);

    res.json(
      pins.map((pin) => {
        const pinItems = itemsByPin.get(pin.id) ?? [];
        const base = serializePin(pin, pinItems, rollups);
        if (!includeItems) {
          const { items: _omit, ...summary } = base;
          return summary;
        }
        return base;
      }),
    );
  } catch (error) {
    sendError(res, error);
  }
});

// Registered before /:id so "budget-items" is never parsed as a PIN UUID.
pinsRouter.get("/budget-items", async (req: Request, res: Response) => {
  try {
    const conditions = [];
    const activeOnly = req.query.activeOnly !== "false";
    if (activeOnly) {
      conditions.push(eq(projectPins.status, "active"));
    }
    if (typeof req.query.pinId === "string" && req.query.pinId.trim()) {
      conditions.push(
        eq(
          pinBudgetItems.pinId,
          assertValidUuid(req.query.pinId.trim(), "PIN ID"),
        ),
      );
    }

    const rows = await db
      .select({
        item: pinBudgetItems,
        pinNumber: projectPins.pinNumber,
        projectName: projectPins.projectName,
        poNumber: projectPins.poNumber,
        projectDuration: projectPins.projectDuration,
        pinTotalBudget: projectPins.totalBudget,
      })
      .from(pinBudgetItems)
      .innerJoin(projectPins, eq(pinBudgetItems.pinId, projectPins.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(pinBudgetItems.sortOrder), asc(pinBudgetItems.budgetId));

    const formsFilter =
      typeof req.query.forms === "string"
        ? req.query.forms.trim().toUpperCase()
        : "";
    const glCategoryFilter =
      typeof req.query.glCategory === "string"
        ? req.query.glCategory.trim().toLowerCase()
        : "";
    const keywordFilter =
      typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";

    const filtered = rows.filter((row) => {
      if (
        formsFilter &&
        row.item.forms.trim().toUpperCase() !== formsFilter
      ) {
        return false;
      }
      if (
        glCategoryFilter &&
        row.item.glCategory.trim().toLowerCase() !== glCategoryFilter
      ) {
        return false;
      }
      if (
        keywordFilter &&
        !row.item.description.toLowerCase().includes(keywordFilter)
      ) {
        return false;
      }
      return true;
    });

    const uniquePinIds = Array.from(
      new Set(filtered.map((row) => row.item.pinId)),
    );
    const rollups = await loadItemChargeRollups(db, uniquePinIds);

    res.json(
      filtered.map((row) => {
        const serialized = serializePinItem(
          row.item,
          rollups.get(row.item.id),
        );
        return {
          ...serialized,
          pinNumber: row.pinNumber,
          projectName: row.projectName,
          poNumber: row.poNumber,
          projectDuration: row.projectDuration,
          pinTotalBudget: Number(row.pinTotalBudget),
          label: `${serialized.budgetId} · ${serialized.description} (${serialized.quantity} ${serialized.uom || "unit"} × ${serialized.noOfDays}d · Rem: ₱${formatBudgetAmount(serialized.remainingBudget)})`,
        };
      }),
    );
  } catch (error) {
    sendError(res, error);
  }
});

pinsRouter.get("/:id/charges", async (req: Request, res: Response) => {
  try {
    const pinId = assertValidUuid(String(req.params.id), "PIN ID");
    const [pin] = await db
      .select({ id: projectPins.id })
      .from(projectPins)
      .where(eq(projectPins.id, pinId));
    if (!pin) throw new NotFoundError("Project PIN not found.");

    const rows = await db
      .select({
        id: pinBudgetCharges.id,
        submissionId: pinBudgetCharges.submissionId,
        fieldKey: pinBudgetCharges.fieldKey,
        pinBudgetItemId: pinBudgetCharges.pinBudgetItemId,
        amount: pinBudgetCharges.amount,
        chargeState: pinBudgetCharges.chargeState,
        overBudgetPolicy: pinBudgetCharges.overBudgetPolicy,
        createdAt: pinBudgetCharges.createdAt,
        updatedAt: pinBudgetCharges.updatedAt,
        budgetId: pinBudgetItems.budgetId,
        itemDescription: pinBudgetItems.description,
        submissionNumber: formSubmissions.submissionNumber,
        submissionStatus: formSubmissions.status,
        stage: formSubmissions.stage,
        createdByName: formSubmissions.createdByName,
        formKey: formDefinitions.key,
        formName: formDefinitions.name,
      })
      .from(pinBudgetCharges)
      .innerJoin(
        pinBudgetItems,
        eq(pinBudgetCharges.pinBudgetItemId, pinBudgetItems.id),
      )
      .innerJoin(
        formSubmissions,
        eq(pinBudgetCharges.submissionId, formSubmissions.id),
      )
      .innerJoin(
        formVersions,
        eq(formSubmissions.formVersionId, formVersions.id),
      )
      .innerJoin(
        formDefinitions,
        eq(formVersions.formDefinitionId, formDefinitions.id),
      )
      .where(eq(pinBudgetCharges.pinId, pinId))
      .orderBy(desc(pinBudgetCharges.updatedAt));

    res.json(
      rows.map((row) => ({
        id: row.id,
        submissionId: row.submissionId,
        submissionNumber: row.submissionNumber,
        formKey: row.formKey,
        formName: row.formName,
        fieldKey: row.fieldKey,
        pinBudgetItemId: row.pinBudgetItemId,
        budgetId: row.budgetId,
        itemDescription: row.itemDescription,
        amount: roundCurrency(Number(row.amount)),
        chargeState: row.chargeState,
        overBudgetPolicy: row.overBudgetPolicy,
        submissionStatus: row.submissionStatus,
        stage: row.stage,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    );
  } catch (error) {
    sendError(res, error);
  }
});

pinsRouter.get("/:id", async (req: Request, res: Response) => {
  try {
    const pinId = assertValidUuid(String(req.params.id), "PIN ID");
    const [pin] = await db
      .select()
      .from(projectPins)
      .where(eq(projectPins.id, pinId));
    if (!pin) throw new NotFoundError("Project PIN not found.");

    const items = await db
      .select()
      .from(pinBudgetItems)
      .where(eq(pinBudgetItems.pinId, pin.id))
      .orderBy(asc(pinBudgetItems.sortOrder), asc(pinBudgetItems.budgetId));
    const rollups = await loadItemChargeRollups(db, [pin.id]);

    res.json(serializePin(pin, items, rollups));
  } catch (error) {
    sendError(res, error);
  }
});

pinsRouter.post(
  "/",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const payload = parseOrThrow(createPinSchema.safeParse(req.body));

      const created = await db.transaction(async (tx) => {
        const [pin] = await tx
          .insert(projectPins)
          .values({
            pinNumber: payload.pinNumber,
            projectName: payload.projectName,
            poNumber: payload.poNumber,
            projectDuration: payload.projectDuration,
            totalBudget: "0.00",
            status: payload.status,
          })
          .returning();

        let insertedItems: PinItemRow[] = [];
        if (payload.items.length > 0) {
          insertedItems = await tx
            .insert(pinBudgetItems)
            .values(
              payload.items.map((item, index) =>
                toDbItemValues(pin.id, item, index),
              ),
            )
            .returning();
        }

        const totalBudget = await recalculatePinTotal(tx, pin.id);
        return serializePin(
          { ...pin, totalBudget: toNumericString(totalBudget) },
          insertedItems,
        );
      });

      res.status(201).json(created);
    } catch (error) {
      sendError(res, error);
    }
  },
);

pinsRouter.put(
  "/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const pinId = assertValidUuid(String(req.params.id), "PIN ID");
      const payload = parseOrThrow(updatePinSchema.safeParse(req.body));

      const updated = await db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(projectPins)
          .where(eq(projectPins.id, pinId));
        if (!existing) throw new NotFoundError("Project PIN not found.");

        const [pin] = await tx
          .update(projectPins)
          .set({
            ...(payload.pinNumber !== undefined
              ? { pinNumber: payload.pinNumber }
              : {}),
            ...(payload.projectName !== undefined
              ? { projectName: payload.projectName }
              : {}),
            ...(payload.poNumber !== undefined
              ? { poNumber: payload.poNumber }
              : {}),
            ...(payload.projectDuration !== undefined
              ? { projectDuration: payload.projectDuration }
              : {}),
            ...(payload.status !== undefined ? { status: payload.status } : {}),
            updatedAt: new Date(),
          })
          .where(eq(projectPins.id, pinId))
          .returning();

        if (payload.items !== undefined) {
          const existingRows = await tx
            .select({
              id: pinBudgetItems.id,
              budgetId: pinBudgetItems.budgetId,
            })
            .from(pinBudgetItems)
            .where(eq(pinBudgetItems.pinId, pinId));
          const existingByBudgetId = new Map(
            existingRows.map((row) => [
              row.budgetId.trim().toLowerCase(),
              row.id,
            ]),
          );
          const keptIds = new Set(
            payload.items
              .map((item) =>
                existingByBudgetId.get(item.budgetId.trim().toLowerCase()),
              )
              .filter((id): id is string => Boolean(id)),
          );
          const removedIds = existingRows
            .map((row) => row.id)
            .filter((id) => !keptIds.has(id));

          if (removedIds.length > 0) {
            await tx
              .delete(pinBudgetItems)
              .where(inArray(pinBudgetItems.id, removedIds));
          }

          for (const [index, item] of payload.items.entries()) {
            const values = toDbItemValues(pinId, item, index);
            const existingId = existingByBudgetId.get(
              item.budgetId.trim().toLowerCase(),
            );
            if (existingId) {
              await tx
                .update(pinBudgetItems)
                .set(values)
                .where(eq(pinBudgetItems.id, existingId));
            } else {
              await tx.insert(pinBudgetItems).values(values);
            }
          }
        }

        const totalBudget = await recalculatePinTotal(tx, pinId);
        const items = await tx
          .select()
          .from(pinBudgetItems)
          .where(eq(pinBudgetItems.pinId, pinId))
          .orderBy(asc(pinBudgetItems.sortOrder), asc(pinBudgetItems.budgetId));
        const rollups = await loadItemChargeRollups(tx, [pinId]);

        return serializePin(
          { ...pin, totalBudget: toNumericString(totalBudget) },
          items,
          rollups,
        );
      });

      res.json(updated);
    } catch (error) {
      sendError(res, error);
    }
  },
);

pinsRouter.delete(
  "/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const pinId = assertValidUuid(String(req.params.id), "PIN ID");
      if (req.query.permanent === "true") {
        const [deleted] = await db
          .delete(projectPins)
          .where(eq(projectPins.id, pinId))
          .returning();
        if (!deleted) throw new NotFoundError("Project PIN not found.");
        return res.json({
          message: "Project PIN permanently deleted.",
          id: deleted.id,
        });
      }

      const [updated] = await db
        .update(projectPins)
        .set({ status: "inactive", updatedAt: new Date() })
        .where(eq(projectPins.id, pinId))
        .returning();
      if (!updated) throw new NotFoundError("Project PIN not found.");

      const items = await db
        .select()
        .from(pinBudgetItems)
        .where(eq(pinBudgetItems.pinId, updated.id))
        .orderBy(asc(pinBudgetItems.sortOrder), asc(pinBudgetItems.budgetId));
      const rollups = await loadItemChargeRollups(db, [updated.id]);
      res.json(serializePin(updated, items, rollups));
    } catch (error) {
      sendError(res, error);
    }
  },
);

pinsRouter.post(
  "/:id/items",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const pinId = assertValidUuid(String(req.params.id), "PIN ID");
      const input = parseOrThrow(pinBudgetItemInputSchema.safeParse(req.body));

      const result = await db.transaction(async (tx) => {
        const [pin] = await tx
          .select({ id: projectPins.id })
          .from(projectPins)
          .where(eq(projectPins.id, pinId));
        if (!pin) throw new NotFoundError("Project PIN not found.");

        const existingItems = await tx
          .select({
            budgetId: pinBudgetItems.budgetId,
            budgetType: pinBudgetItems.budgetType,
            description: pinBudgetItems.description,
            forms: pinBudgetItems.forms,
            sortOrder: pinBudgetItems.sortOrder,
          })
          .from(pinBudgetItems)
          .where(eq(pinBudgetItems.pinId, pinId));
        if (
          existingItems.some(
            (row) =>
              row.budgetId.trim().toLowerCase() ===
              input.budgetId.trim().toLowerCase(),
          )
        ) {
          throw new ValidationError(
            `Budget ID "${input.budgetId.trim()}" is already added to this PIN.`,
          );
        }
        const incomingKey = buildPinBudgetItemDedupKey(input);
        const dupExisting = existingItems.find(
          (row) => buildPinBudgetItemDedupKey(row) === incomingKey,
        );
        if (dupExisting) {
          throw new ValidationError(
            formatDuplicatePinItemMessage(input, dupExisting.budgetId),
          );
        }
        const nextSortOrder =
          existingItems.reduce(
            (max, item) => Math.max(max, item.sortOrder),
            -1,
          ) + 1;

        const [item] = await tx
          .insert(pinBudgetItems)
          .values(toDbItemValues(pinId, input, nextSortOrder))
          .returning();

        const totalBudget = await recalculatePinTotal(tx, pinId);
        return { item: serializePinItem(item), totalBudget };
      });

      res.status(201).json(result);
    } catch (error) {
      sendError(res, error);
    }
  },
);

pinsRouter.put(
  "/:id/items/:itemId",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const pinId = assertValidUuid(String(req.params.id), "PIN ID");
      const itemId = assertValidUuid(
        String(req.params.itemId),
        "Budget item ID",
      );
      const input = parseOrThrow(pinBudgetItemInputSchema.safeParse(req.body));

      const result = await db.transaction(async (tx) => {
        const [existing] = await tx
          .select()
          .from(pinBudgetItems)
          .where(
            and(
              eq(pinBudgetItems.id, itemId),
              eq(pinBudgetItems.pinId, pinId),
            ),
          );
        if (!existing) throw new NotFoundError("PIN budget item not found.");

        const siblingItems = await tx
          .select({
            id: pinBudgetItems.id,
            budgetId: pinBudgetItems.budgetId,
            budgetType: pinBudgetItems.budgetType,
            description: pinBudgetItems.description,
            forms: pinBudgetItems.forms,
          })
          .from(pinBudgetItems)
          .where(eq(pinBudgetItems.pinId, pinId));
        const others = siblingItems.filter((row) => row.id !== itemId);
        if (
          others.some(
            (row) =>
              row.budgetId.trim().toLowerCase() ===
              input.budgetId.trim().toLowerCase(),
          )
        ) {
          throw new ValidationError(
            `Budget ID "${input.budgetId.trim()}" is already added to this PIN.`,
          );
        }
        const incomingKey = buildPinBudgetItemDedupKey(input);
        const dupOther = others.find(
          (row) => buildPinBudgetItemDedupKey(row) === incomingKey,
        );
        if (dupOther) {
          throw new ValidationError(
            formatDuplicatePinItemMessage(input, dupOther.budgetId),
          );
        }

        const values = toDbItemValues(pinId, input, existing.sortOrder);
        const [updated] = await tx
          .update(pinBudgetItems)
          .set(values)
          .where(
            and(
              eq(pinBudgetItems.id, itemId),
              eq(pinBudgetItems.pinId, pinId),
            ),
          )
          .returning();

        const totalBudget = await recalculatePinTotal(tx, pinId);
        const rollups = await loadItemChargeRollups(tx, [pinId]);
        return {
          item: serializePinItem(updated, rollups.get(updated.id)),
          totalBudget,
        };
      });

      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  },
);

pinsRouter.delete(
  "/:id/items/:itemId",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const pinId = assertValidUuid(String(req.params.id), "PIN ID");
      const itemId = assertValidUuid(
        String(req.params.itemId),
        "Budget item ID",
      );

      const result = await db.transaction(async (tx) => {
        const [deleted] = await tx
          .delete(pinBudgetItems)
          .where(
            and(
              eq(pinBudgetItems.id, itemId),
              eq(pinBudgetItems.pinId, pinId),
            ),
          )
          .returning();
        if (!deleted) throw new NotFoundError("PIN budget item not found.");

        const totalBudget = await recalculatePinTotal(tx, pinId);
        return { id: deleted.id, totalBudget };
      });

      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  },
);

pinsRouter.post(
  "/:id/items/import",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const pinId = assertValidUuid(String(req.params.id), "PIN ID");
      const payload = parseOrThrow(importPinItemsSchema.safeParse(req.body));

      const result = await db.transaction(async (tx) => {
        const [pin] = await tx
          .select({ id: projectPins.id })
          .from(projectPins)
          .where(eq(projectPins.id, pinId));
        if (!pin) throw new NotFoundError("Project PIN not found.");

        const existingItems = await tx
          .select({
            budgetId: pinBudgetItems.budgetId,
            budgetType: pinBudgetItems.budgetType,
            description: pinBudgetItems.description,
            forms: pinBudgetItems.forms,
            sortOrder: pinBudgetItems.sortOrder,
          })
          .from(pinBudgetItems)
          .where(eq(pinBudgetItems.pinId, pinId));

        const mergedByBudgetId = new Map<
          string,
          { budgetId: string; budgetType: string; description: string; forms?: string }
        >();
        for (const row of existingItems) {
          mergedByBudgetId.set(row.budgetId.trim().toLowerCase(), row);
        }
        for (const row of payload.items) {
          mergedByBudgetId.set(row.budgetId.trim().toLowerCase(), row);
        }
        const mergedDup = findDuplicatePinBudgetItem(
          Array.from(mergedByBudgetId.values()),
        );
        if (mergedDup) {
          throw new ValidationError(
            formatDuplicatePinItemMessage(
              mergedDup.duplicate,
              mergedDup.firstBudgetId,
            ),
          );
        }

        let nextSortOrder =
          existingItems.reduce(
            (max, item) => Math.max(max, item.sortOrder),
            -1,
          ) + 1;

        for (const item of payload.items) {
          const values = toDbItemValues(pinId, item, nextSortOrder++);
          await tx
            .insert(pinBudgetItems)
            .values(values)
            .onConflictDoUpdate({
              target: [pinBudgetItems.pinId, pinBudgetItems.budgetId],
              set: {
                budgetType: values.budgetType,
                description: values.description,
                quantity: values.quantity,
                uom: values.uom,
                noOfDays: values.noOfDays,
                unitCost: values.unitCost,
                totalCost: values.totalCost,
                remarks: values.remarks,
                glNumber: values.glNumber,
                glCategory: values.glCategory,
                forms: values.forms,
                updatedAt: new Date(),
              },
            });
        }

        const totalBudget = await recalculatePinTotal(tx, pinId);
        const allItems = await tx
          .select()
          .from(pinBudgetItems)
          .where(eq(pinBudgetItems.pinId, pinId))
          .orderBy(asc(pinBudgetItems.sortOrder), asc(pinBudgetItems.budgetId));
        const rollups = await loadItemChargeRollups(tx, [pinId]);

        return {
          imported: payload.items.length,
          items: allItems.map((row) =>
            serializePinItem(row, rollups.get(row.id)),
          ),
          totalBudget,
        };
      });

      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  },
);

