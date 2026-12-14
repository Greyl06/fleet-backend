import { and, eq, ne, notInArray, sql } from "drizzle-orm";
import { db } from "../db/connection.js";
import { pinBudgetCharges, pinBudgetItems } from "../db/schema.js";
import { evaluateFormState, isRecord } from "../domain/form-evaluation.js";
import {
  formatBudgetAmount,
  roundCurrency,
  toNumericString,
} from "../domain/pin.js";

export type PinChargeState = "pending" | "deducted" | "released";
export type OverBudgetPolicy = "warn" | "block";

export class PinBudgetPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinBudgetPolicyError";
  }
}

export interface SchemaPinBudgetBinding {
  fieldKey: string;
  label: string;
  costField?: string;
  overBudgetPolicy: OverBudgetPolicy;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves whether a form submission's PIN budget charge should be pending,
 * deducted from remaining budget, or released.
 *
 * Strictly deducts ONLY when submission status is "approved" or "completed".
 * Any in-flight status ("in_review", "returned", "in_progress", or custom review
 * statuses) remains "pending" (visible in the PIN ledger, not yet deducted).
 */
export function resolvePinChargeState(status: string): PinChargeState {
  const normalized = status.trim().toLowerCase();
  if (normalized === "approved" || normalized === "completed") {
    return "deducted";
  }
  if (
    normalized === "draft" ||
    normalized === "rejected" ||
    normalized === "cancelled"
  ) {
    return "released";
  }
  return "pending";
}

export function extractSchemaPinBudgetBindings(
  schema: unknown,
): SchemaPinBudgetBinding[] {
  if (!isRecord(schema) || !Array.isArray(schema.sections)) {
    return [];
  }

  const bindings: SchemaPinBudgetBinding[] = [];
  for (const section of schema.sections) {
    if (!isRecord(section) || !Array.isArray(section.fields)) continue;
    for (const field of section.fields) {
      if (!isRecord(field)) continue;
      const key = typeof field.key === "string" ? field.key.trim() : "";
      if (!key || field.type !== "entity_lookup") continue;
      if (
        !isRecord(field.dataSource) ||
        field.dataSource.kind !== "entity" ||
        field.dataSource.entity !== "pin_budget_items"
      ) {
        continue;
      }

      const label =
        typeof field.label === "string" && field.label.trim()
          ? field.label.trim()
          : key;
      const costField =
        typeof field.dataSource.costField === "string" &&
        field.dataSource.costField.trim()
          ? field.dataSource.costField.trim()
          : undefined;
      const overBudgetPolicy: OverBudgetPolicy =
        field.dataSource.overBudgetPolicy === "block" ? "block" : "warn";

      bindings.push({
        fieldKey: key,
        label,
        costField,
        overBudgetPolicy,
      });
    }
  }

  return bindings;
}

export function resolvePinChargeAmount(
  binding: Pick<SchemaPinBudgetBinding, "costField">,
  data: Record<string, unknown>,
  itemUnitCost: number,
): number {
  if (binding.costField) {
    const raw = data[binding.costField];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return roundCurrency(raw);
    }
    if (typeof raw === "string" && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return roundCurrency(parsed);
      }
    }
  }

  return roundCurrency(Math.max(0, Number.isFinite(itemUnitCost) ? itemUnitCost : 0));
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function syncSubmissionPinCharges(
  tx: DbTransaction,
  params: {
    submissionId: string;
    schema: unknown;
    data: Record<string, unknown>;
    status: string;
  },
): Promise<void> {
  const bindings = extractSchemaPinBudgetBindings(params.schema);
  if (bindings.length === 0) {
    await tx
      .delete(pinBudgetCharges)
      .where(eq(pinBudgetCharges.submissionId, params.submissionId));
    return;
  }

  let visibleFields: Record<string, { visible: boolean }> | null = null;
  try {
    visibleFields = evaluateFormState(params.schema, params.data).fields;
  } catch {
    visibleFields = null;
  }

  const activeSelections = bindings
    .flatMap((binding) => {
      if (visibleFields && visibleFields[binding.fieldKey]?.visible === false) {
        return [];
      }
      const rawValue = params.data[binding.fieldKey];
      const itemId = typeof rawValue === "string" ? rawValue.trim() : "";
      if (!UUID_REGEX.test(itemId)) {
        return [];
      }
      return [{ binding, itemId }];
    })
    .sort((a, b) => a.itemId.localeCompare(b.itemId));

  if (activeSelections.length === 0) {
    await tx
      .delete(pinBudgetCharges)
      .where(eq(pinBudgetCharges.submissionId, params.submissionId));
    return;
  }

  const chargeState = resolvePinChargeState(params.status);
  const allocatedInSameSubmission = new Map<string, number>();
  const activeFieldKeys: string[] = [];

  for (const { binding, itemId } of activeSelections) {
    const [budgetItem] = await tx
      .select()
      .from(pinBudgetItems)
      .where(eq(pinBudgetItems.id, itemId))
      .for("update");

    if (!budgetItem) {
      continue;
    }

    const amount = resolvePinChargeAmount(
      binding,
      params.data,
      Number(budgetItem.unitCost),
    );

    const [deductedRow] = await tx
      .select({
        otherDeducted: sql<string>`COALESCE(SUM(${pinBudgetCharges.amount}), 0)`,
      })
      .from(pinBudgetCharges)
      .where(
        and(
          eq(pinBudgetCharges.pinBudgetItemId, budgetItem.id),
          eq(pinBudgetCharges.chargeState, "deducted"),
          ne(pinBudgetCharges.submissionId, params.submissionId),
        ),
      );

    const otherDeducted = roundCurrency(Number(deductedRow?.otherDeducted ?? 0));
    const sameSubAllocated = allocatedInSameSubmission.get(budgetItem.id) ?? 0;
    const remainingBeforeThis = roundCurrency(
      Number(budgetItem.totalCost) - otherDeducted - sameSubAllocated,
    );

    if (
      binding.overBudgetPolicy === "block" &&
      chargeState !== "released" &&
      amount > remainingBeforeThis
    ) {
      throw new PinBudgetPolicyError(
        `Requested cost ₱${formatBudgetAmount(amount)} exceeds remaining budget ₱${formatBudgetAmount(remainingBeforeThis)} for ${budgetItem.budgetId} (${budgetItem.description}).`,
      );
    }

    allocatedInSameSubmission.set(
      budgetItem.id,
      roundCurrency(sameSubAllocated + amount),
    );
    activeFieldKeys.push(binding.fieldKey);

    await tx
      .insert(pinBudgetCharges)
      .values({
        submissionId: params.submissionId,
        fieldKey: binding.fieldKey,
        pinId: budgetItem.pinId,
        pinBudgetItemId: budgetItem.id,
        amount: toNumericString(amount),
        chargeState,
        overBudgetPolicy: binding.overBudgetPolicy,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [pinBudgetCharges.submissionId, pinBudgetCharges.fieldKey],
        set: {
          pinId: budgetItem.pinId,
          pinBudgetItemId: budgetItem.id,
          amount: toNumericString(amount),
          chargeState,
          overBudgetPolicy: binding.overBudgetPolicy,
          updatedAt: new Date(),
        },
      });
  }

  if (activeFieldKeys.length === 0) {
    await tx
      .delete(pinBudgetCharges)
      .where(eq(pinBudgetCharges.submissionId, params.submissionId));
  } else {
    await tx
      .delete(pinBudgetCharges)
      .where(
        and(
          eq(pinBudgetCharges.submissionId, params.submissionId),
          notInArray(pinBudgetCharges.fieldKey, activeFieldKeys),
        ),
      );
  }
}

