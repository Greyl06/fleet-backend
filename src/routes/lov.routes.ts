import { Router, Request, Response } from "express";
import { and, asc, eq, gte, ilike, isNull, lte, or } from "drizzle-orm";
import { db } from "../db/connection.js";
import { lovAttributes, lovItems, lovLists, users } from "../db/schema.js";
import { requirePermission } from "../middleware/auth.js";
import { mapInternalRole } from "../auth/abilities.js";
import { sendError, ValidationError } from "../http/errors.js";

export const lovRouter = Router();
lovRouter.use(requirePermission("read", "LovList"));

const parseJson = (
  value: string,
  fallback: Record<string, unknown> | unknown[] = {},
) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLovSource(value: unknown): "manual" | "erp_sync" {
  return value === "erp_sync" ? "erp_sync" : "manual";
}

function normalizeExternalId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

function normalizeLineItemLabel(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

async function assertUniqueLineItemLabel(
  list: { id: string; code: string },
  label: string,
  excludeItemId?: string,
): Promise<void> {
  if (list.code !== "LINE_ITEMS") return;
  const target = normalizeLineItemLabel(label);
  const existing = await db
    .select({ id: lovItems.id, label: lovItems.label })
    .from(lovItems)
    .where(eq(lovItems.listId, list.id));
  if (
    existing.some(
      (row) =>
        row.id !== excludeItemId &&
        normalizeLineItemLabel(row.label) === target,
    )
  ) {
    throw new ValidationError(
      `Line item "${label.trim()}" already exists in Line Items catalog.`,
    );
  }
}

function parseOptionalDate(value: unknown, label: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime()))
    throw new ValidationError(`${label} must be a valid date.`);
  return date;
}

async function validateItemAttributes(
  listId: string,
  value: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(value)) throw new ValidationError("Item attributes must be an object.");
  const definitions = await db
    .select()
    .from(lovAttributes)
    .where(eq(lovAttributes.listId, listId));
  const definitionsByKey = new Map(
    definitions.map((definition) => [definition.key, definition]),
  );

  for (const key of Object.keys(value)) {
    if (!definitionsByKey.has(key))
      throw new ValidationError(`Attribute "${key}" is not defined for this LOV list.`);
  }

  definitions.forEach((definition) => {
    const hasValue = Object.prototype.hasOwnProperty.call(
      value,
      definition.key,
    );
    const attributeValue = value[definition.key];
    if (definition.required && !hasValue)
      throw new ValidationError(`Attribute "${definition.key}" is required.`);
    if (!hasValue) return;

    const validType =
      definition.type === "text"
        ? typeof attributeValue === "string"
        : definition.type === "number"
          ? typeof attributeValue === "number" &&
            Number.isFinite(attributeValue)
          : definition.type === "boolean"
            ? typeof attributeValue === "boolean"
            : definition.type === "select"
              ? typeof attributeValue === "string"
              : false;
    if (!validType)
      throw new ValidationError(
        `Attribute "${definition.key}" must be a ${definition.type} value.`,
      );
    if (definition.type === "select") {
      const options = parseJson(definition.optionsJson, []);
      const validOptions = Array.isArray(options)
        ? options.map((option) => (isRecord(option) ? option.value : option))
        : [];
      if (!validOptions.includes(attributeValue))
        throw new ValidationError(`Attribute "${definition.key}" has an invalid option.`);
    }
  });
  return value;
}

async function validateParentItem(
  list: typeof lovLists.$inferSelect,
  parentId: unknown,
  itemId?: string,
): Promise<string | null> {
  if (parentId === undefined || parentId === null || parentId === "")
    return null;
  if (typeof parentId !== "string")
    throw new ValidationError("Parent item ID must be a string.");
  if (!list.supportsHierarchy)
    throw new ValidationError("This LOV list does not support parent items.");
  if (parentId === itemId)
    throw new ValidationError("An LOV item cannot be its own parent.");

  const [parent] = await db
    .select({ id: lovItems.id, parentId: lovItems.parentId })
    .from(lovItems)
    .where(
      and(
        eq(lovItems.id, parentId),
        eq(lovItems.listId, list.id),
        eq(lovItems.status, "active"),
      ),
    );
  if (!parent)
    throw new ValidationError("Parent item must be active and belong to this LOV list.");

  let ancestorId = parent.parentId;
  while (ancestorId) {
    if (ancestorId === itemId)
      throw new ValidationError("Parent assignment would create an LOV hierarchy cycle.");
    const [ancestor] = await db
      .select({ parentId: lovItems.parentId })
      .from(lovItems)
      .where(eq(lovItems.id, ancestorId));
    ancestorId = ancestor?.parentId ?? null;
  }
  return parentId;
}

async function validateApprovalUser(
  listCode: string,
  approvalUserId: unknown,
): Promise<string | null> {
  if (
    approvalUserId === undefined ||
    approvalUserId === null ||
    approvalUserId === ""
  )
    return null;
  if (listCode !== "DEPARTMENTS" || typeof approvalUserId !== "string") {
    throw new ValidationError(
      "Approval user can only be assigned to a department LOV item.",
    );
  }
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, approvalUserId));
  const role = user?.status === "active" ? mapInternalRole(user.role) : null;
  if (!user || (role !== "approver" && role !== "admin")) {
    throw new ValidationError(
      "Department approver must be an active user with the Approver or Administrator role.",
    );
  }
  return user.id;
}

// Everything the app needs at sign-in in three queries, instead of one request for the lists
// plus two per list. Same shapes and access as the per-list GET endpoints.
lovRouter.get("/snapshot", async (_req: Request, res: Response) => {
  try {
    const [lists, attributes, items] = await Promise.all([
      db.select().from(lovLists).orderBy(asc(lovLists.name)),
      db.select().from(lovAttributes).orderBy(asc(lovAttributes.sortOrder)),
      db.select().from(lovItems).orderBy(asc(lovItems.sortOrder), asc(lovItems.label)),
    ]);
    res.json({
      lists,
      attributes: attributes.map((attribute) => ({
        ...attribute,
        options: parseJson(attribute.optionsJson, []),
      })),
      items: items.map((item) => ({ ...item, attrs: parseJson(item.attrsJson) })),
    });
  } catch (error) {
    sendError(res, error);
  }
});

lovRouter.get("/lists", async (_req: Request, res: Response) => {
  try {
    res.json(await db.select().from(lovLists).orderBy(asc(lovLists.name)));
  } catch (error) {
    sendError(res, error);
  }
});

lovRouter.post(
  "/lists",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const {
        code,
        name,
        description = "",
        isSystem = false,
        supportsHierarchy = false,
        source,
      } = req.body;
      if (!code || !name)
        return res.status(400).json({ error: "code and name are required" });
      const [list] = await db
        .insert(lovLists)
        .values({
          code,
          name,
          description,
          isSystem,
          supportsHierarchy,
          source: normalizeLovSource(source),
        })
        .returning();
      res.status(201).json(list);
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.get("/lists/:code", async (req: Request, res: Response) => {
  try {
    const [list] = await db
      .select()
      .from(lovLists)
      .where(eq(lovLists.code, String(req.params.code)));
    if (!list) return res.status(404).json({ error: "LOV list not found" });
    const attributes = await db
      .select()
      .from(lovAttributes)
      .where(eq(lovAttributes.listId, list.id))
      .orderBy(asc(lovAttributes.sortOrder));
    res.json({
      ...list,
      attributes: attributes.map((attribute) => ({
        ...attribute,
        options: parseJson(attribute.optionsJson, []),
      })),
    });
  } catch (error) {
    sendError(res, error);
  }
});

lovRouter.put(
  "/lists/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const [list] = await db
        .update(lovLists)
        .set({
          name: req.body.name,
          description: req.body.description,
          supportsHierarchy: req.body.supportsHierarchy,
          status: req.body.status,
          ...(req.body.source !== undefined
            ? { source: normalizeLovSource(req.body.source) }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(lovLists.id, String(req.params.id)))
        .returning();
      if (!list) return res.status(404).json({ error: "LOV list not found" });
      res.json(list);
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.delete(
  "/lists/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const [list] = await db
        .select()
        .from(lovLists)
        .where(eq(lovLists.id, String(req.params.id)));
      if (!list) return res.status(404).json({ error: "LOV list not found" });
      const CORE_SYSTEM_LISTS = new Set([
        "DEPARTMENTS",
        "VEHICLE_TYPES",
        "MAINTENANCE_CATEGORIES",
        "VENDORS",
        "WORKFLOW_STATUSES",
        "BUDGET_TYPES",
        "UOM",
        "BUDGET_FORMS",
        "GL_ACCOUNTS",
        "LINE_ITEMS",
      ]);
      if (list.isSystem || CORE_SYSTEM_LISTS.has(list.code)) {
        return res
          .status(400)
          .json({ error: "Core system reference lists cannot be deleted." });
      }
      await db.delete(lovLists).where(eq(lovLists.id, list.id));
      res.json({
        message: `List "${list.name}" deleted successfully`,
        id: list.id,
      });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.post(
  "/lists/:code/items/import",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const [list] = await db
        .select()
        .from(lovLists)
        .where(eq(lovLists.code, String(req.params.code)));
      if (!list) return res.status(404).json({ error: "LOV list not found" });

      const sourceRows: unknown = req.body?.items;
      if (!Array.isArray(sourceRows) || sourceRows.length === 0)
        return res
          .status(400)
          .json({ error: "At least one import item is required." });
      if (sourceRows.length > 1000)
        return res
          .status(400)
          .json({ error: "An import cannot exceed 1000 items." });

      const seenCodes = new Set<string>();
      const seenLineItemLabels = new Set<string>();
      const rows: Array<{
        code: string;
        label: string;
        status: "active" | "inactive";
        attrs: Record<string, unknown>;
        externalId?: string | null;
        source?: "manual" | "erp_sync";
      }> = [];
      for (const [index, source] of sourceRows.entries()) {
        if (!isRecord(source))
          return res
            .status(400)
            .json({ error: `Row ${index + 2} must be an object.` });
        const code = typeof source.code === "string" ? source.code.trim() : "";
        const label =
          typeof source.label === "string" ? source.label.trim() : "";
        if (!code || !label)
          return res
            .status(400)
            .json({ error: `Row ${index + 2} requires code and label.` });
        if (seenCodes.has(code))
          return res
            .status(400)
            .json({ error: `Duplicate code "${code}" in import.` });
        seenCodes.add(code);
        if (list.code === "LINE_ITEMS") {
          const normLabel = normalizeLineItemLabel(label);
          if (seenLineItemLabels.has(normLabel)) {
            return res.status(400).json({
              error: `Row ${index + 2}: Line item "${label}" is duplicated in import.`,
            });
          }
          seenLineItemLabels.add(normLabel);
        }
        if (source.status !== "active" && source.status !== "inactive")
          return res
            .status(400)
            .json({ error: `Row ${index + 2} has an invalid status.` });
        try {
          const attrs = await validateItemAttributes(list.id, source.attrs);
          rows.push({
            code,
            label,
            status: source.status,
            attrs,
            ...(source.externalId !== undefined
              ? { externalId: normalizeExternalId(source.externalId) }
              : {}),
            ...(source.source !== undefined
              ? { source: normalizeLovSource(source.source) }
              : {}),
          });
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          return res.status(400).json({
            error: `Row ${index + 2}: ${error.message}`,
          });
        }
      }

      const items = await db.transaction(async (transaction) => {
        if (list.code === "LINE_ITEMS") {
          const existingRows = await transaction
            .select({ code: lovItems.code, label: lovItems.label })
            .from(lovItems)
            .where(eq(lovItems.listId, list.id));
          const mergedByCode = new Map<string, string>();
          for (const existingRow of existingRows) {
            mergedByCode.set(existingRow.code, existingRow.label);
          }
          for (const row of rows) {
            mergedByCode.set(row.code, row.label);
          }
          const labelToCode = new Map<string, string>();
          for (const [entryCode, entryLabel] of mergedByCode.entries()) {
            const norm = normalizeLineItemLabel(entryLabel);
            const conflictCode = labelToCode.get(norm);
            if (conflictCode && conflictCode !== entryCode) {
              throw new ValidationError(
                `Line item "${entryLabel.trim()}" already exists in Line Items catalog under code "${conflictCode}".`,
              );
            }
            labelToCode.set(norm, entryCode);
          }
        }
        const imported = [];
        for (const row of rows) {
          const [existing] = await transaction
            .select({
              attrsJson: lovItems.attrsJson,
              externalId: lovItems.externalId,
              source: lovItems.source,
            })
            .from(lovItems)
            .where(
              and(eq(lovItems.listId, list.id), eq(lovItems.code, row.code)),
            );
          const existingAttrs = existing ? parseJson(existing.attrsJson) : {};
          const attrs = isRecord(existingAttrs)
            ? { ...existingAttrs, ...row.attrs }
            : row.attrs;
          const nextExternalId =
            row.externalId !== undefined
              ? row.externalId
              : (existing?.externalId ?? null);
          const nextSource =
            row.source !== undefined
              ? row.source
              : (existing?.source ?? "manual");
          const [item] = await transaction
            .insert(lovItems)
            .values({
              listId: list.id,
              code: row.code,
              label: row.label,
              status: row.status,
              attrsJson: JSON.stringify(attrs),
              externalId: nextExternalId,
              source: nextSource,
            })
            .onConflictDoUpdate({
              target: [lovItems.listId, lovItems.code],
              set: {
                label: row.label,
                status: row.status,
                attrsJson: JSON.stringify(attrs),
                externalId: nextExternalId,
                source: nextSource,
                updatedAt: new Date(),
              },
            })
            .returning();
          imported.push({ ...item, attrs: parseJson(item.attrsJson) });
        }
        return imported;
      });

      res.json({ imported: items.length, items });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.get("/lists/:code/items", async (req: Request, res: Response) => {
  try {
    const [list] = await db
      .select()
      .from(lovLists)
      .where(eq(lovLists.code, String(req.params.code)));
    if (!list) return res.status(404).json({ error: "LOV list not found" });
    const conditions = [eq(lovItems.listId, list.id)];
    if (req.query.status) {
      conditions.push(
        eq(lovItems.status, String(req.query.status) as "active" | "inactive"),
      );
      if (req.query.status === "active") {
        const now = new Date();
        conditions.push(
          or(isNull(lovItems.effectiveFrom), lte(lovItems.effectiveFrom, now))!,
          or(isNull(lovItems.effectiveTo), gte(lovItems.effectiveTo, now))!,
        );
      }
    }
    if (req.query.parentId)
      conditions.push(eq(lovItems.parentId, String(req.query.parentId)));
    if (req.query.q)
      conditions.push(
        or(
          ilike(lovItems.code, `%${String(req.query.q)}%`),
          ilike(lovItems.label, `%${String(req.query.q)}%`),
        )!,
      );
    const items = await db
      .select()
      .from(lovItems)
      .where(and(...conditions))
      .orderBy(asc(lovItems.sortOrder), asc(lovItems.label));
    res.json(
      items.map((item) => ({ ...item, attrs: parseJson(item.attrsJson) })),
    );
  } catch (error) {
    sendError(res, error);
  }
});

lovRouter.post(
  "/lists/:code/items",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const [list] = await db
        .select()
        .from(lovLists)
        .where(eq(lovLists.code, String(req.params.code)));
      if (!list) return res.status(404).json({ error: "LOV list not found" });
      const {
        code,
        label,
        approvalUserId,
        parentId = null,
        sortOrder = 0,
        status = "active",
        effectiveFrom,
        effectiveTo,
        attrs = {},
        externalId,
        source,
      } = req.body;
      if (!code || !label)
        return res.status(400).json({ error: "code and label are required" });
      await assertUniqueLineItemLabel(list, String(label));
      const validatedAttrs = await validateItemAttributes(list.id, attrs);
      const validatedParentId = await validateParentItem(list, parentId);
      const fromDate = parseOptionalDate(effectiveFrom, "Effective from");
      const toDate = parseOptionalDate(effectiveTo, "Effective to");
      if (fromDate && toDate && fromDate > toDate)
        throw new ValidationError("Effective from must not be after effective to.");
      const validatedApprovalUserId = await validateApprovalUser(
        list.code,
        approvalUserId,
      );
      const [item] = await db
        .insert(lovItems)
        .values({
          listId: list.id,
          code,
          label,
          parentId: validatedParentId,
          sortOrder,
          status,
          effectiveFrom: fromDate,
          effectiveTo: toDate,
          attrsJson: JSON.stringify(validatedAttrs),
          approvalUserId: validatedApprovalUserId,
          externalId: normalizeExternalId(externalId),
          source: normalizeLovSource(source),
        })
        .returning();
      res.status(201).json({ ...item, attrs: parseJson(item.attrsJson) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.put(
  "/items/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const {
        code,
        label,
        parentId,
        sortOrder,
        status,
        effectiveFrom,
        effectiveTo,
        attrs,
        approvalUserId,
        externalId,
        source,
      } = req.body;
      const [existingItem] = await db
        .select({
          listId: lovLists.id,
          listCode: lovLists.code,
          attrsJson: lovItems.attrsJson,
          parentId: lovItems.parentId,
          effectiveFrom: lovItems.effectiveFrom,
          effectiveTo: lovItems.effectiveTo,
        })
        .from(lovItems)
        .innerJoin(lovLists, eq(lovItems.listId, lovLists.id))
        .where(eq(lovItems.id, String(req.params.id)));
      if (!existingItem)
        return res.status(404).json({ error: "LOV item not found" });
      const [list] = await db
        .select()
        .from(lovLists)
        .where(eq(lovLists.id, existingItem.listId));
      if (!list) return res.status(404).json({ error: "LOV list not found" });
      if (typeof label === "string" && label.trim()) {
        await assertUniqueLineItemLabel(list, label, String(req.params.id));
      }
      const validatedAttrs = await validateItemAttributes(
        list.id,
        attrs === undefined ? parseJson(existingItem.attrsJson) : attrs,
      );
      const validatedParentId = await validateParentItem(
        list,
        parentId === undefined ? existingItem.parentId : parentId,
        String(req.params.id),
      );
      const fromDate =
        effectiveFrom === undefined
          ? existingItem.effectiveFrom
          : parseOptionalDate(effectiveFrom, "Effective from");
      const toDate =
        effectiveTo === undefined
          ? existingItem.effectiveTo
          : parseOptionalDate(effectiveTo, "Effective to");
      if (fromDate && toDate && fromDate > toDate)
        throw new ValidationError("Effective from must not be after effective to.");
      const validatedApprovalUserId =
        approvalUserId === undefined
          ? undefined
          : await validateApprovalUser(existingItem.listCode, approvalUserId);
      const [item] = await db
        .update(lovItems)
        .set({
          code,
          label,
          parentId: validatedParentId,
          sortOrder,
          status,
          effectiveFrom: fromDate,
          effectiveTo: toDate,
          attrsJson: JSON.stringify(validatedAttrs),
          approvalUserId:
            validatedApprovalUserId === undefined
              ? undefined
              : validatedApprovalUserId,
          ...(externalId !== undefined
            ? { externalId: normalizeExternalId(externalId) }
            : {}),
          ...(source !== undefined
            ? { source: normalizeLovSource(source) }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(lovItems.id, String(req.params.id)))
        .returning();
      if (!item) return res.status(404).json({ error: "LOV item not found" });
      res.json({ ...item, attrs: parseJson(item.attrsJson) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.delete(
  "/items/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      if (req.query.permanent === "true") {
        const [deleted] = await db
          .delete(lovItems)
          .where(eq(lovItems.id, String(req.params.id)))
          .returning();
        if (!deleted)
          return res.status(404).json({ error: "LOV item not found" });
        return res.json({
          message: "LOV item permanently deleted",
          id: deleted.id,
        });
      }
      const [item] = await db
        .update(lovItems)
        .set({ status: "inactive", updatedAt: new Date() })
        .where(eq(lovItems.id, String(req.params.id)))
        .returning();
      if (!item) return res.status(404).json({ error: "LOV item not found" });
      res.json({ ...item, attrs: parseJson(item.attrsJson) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.get(
  "/lists/:code/attributes",
  async (req: Request, res: Response) => {
    try {
      const [list] = await db
        .select()
        .from(lovLists)
        .where(eq(lovLists.code, String(req.params.code)));
      if (!list) return res.status(404).json({ error: "LOV list not found" });
      const attributes = await db
        .select()
        .from(lovAttributes)
        .where(eq(lovAttributes.listId, list.id))
        .orderBy(asc(lovAttributes.sortOrder));
      res.json(
        attributes.map((attribute) => ({
          ...attribute,
          options: parseJson(attribute.optionsJson, []),
        })),
      );
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.post(
  "/lists/:code/attributes",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const [list] = await db
        .select()
        .from(lovLists)
        .where(eq(lovLists.code, String(req.params.code)));
      if (!list) return res.status(404).json({ error: "LOV list not found" });
      const {
        key,
        label,
        type = "text",
        required = false,
        showInGrid = true,
        sortOrder = 0,
        options = [],
      } = req.body;
      if (!key || !label)
        return res.status(400).json({ error: "key and label are required" });
      const [attribute] = await db
        .insert(lovAttributes)
        .values({
          listId: list.id,
          key,
          label,
          type,
          required,
          showInGrid,
          sortOrder,
          optionsJson: JSON.stringify(options),
        })
        .returning();
      res.status(201).json({ ...attribute, options });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.put(
  "/attributes/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const { key, label, type, required, showInGrid, sortOrder, options } =
        req.body;
      const [attribute] = await db
        .update(lovAttributes)
        .set({
          key,
          label,
          type,
          required,
          showInGrid,
          sortOrder,
          optionsJson:
            options === undefined ? undefined : JSON.stringify(options),
        })
        .where(eq(lovAttributes.id, String(req.params.id)))
        .returning();
      if (!attribute)
        return res.status(404).json({ error: "LOV attribute not found" });
      res.json({ ...attribute, options: parseJson(attribute.optionsJson, []) });
    } catch (error) {
      sendError(res, error);
    }
  },
);

lovRouter.delete(
  "/attributes/:id",
  requirePermission("manage", "LovList"),
  async (req: Request, res: Response) => {
    try {
      const [attribute] = await db
        .delete(lovAttributes)
        .where(eq(lovAttributes.id, String(req.params.id)))
        .returning();
      if (!attribute)
        return res.status(404).json({ error: "LOV attribute not found" });
      res.json({ id: attribute.id });
    } catch (error) {
      sendError(res, error);
    }
  },
);
