import { z } from "zod";

export function roundCurrency(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded =
    Math.round((value + Math.sign(value) * Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
}

export function toNumericString(value: number): string {
  return roundCurrency(value).toFixed(2);
}

export function calculateBudgetItemTotal(
  quantity: number,
  noOfDays: number,
  unitCost: number,
): number {
  return roundCurrency(quantity * noOfDays * unitCost);
}

export function calculatePinTotalBudget(
  items: Array<{ totalCost: number }>,
): number {
  const totalCents = items.reduce(
    (sum, item) => sum + Math.round(roundCurrency(item.totalCost) * 100),
    0,
  );
  const total = totalCents / 100;
  return Object.is(total, -0) || total === 0 ? 0 : total;
}

export function formatBudgetAmount(value: number): string {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(roundCurrency(value));
}

export const pinBudgetItemInputSchema = z.object({
  budgetId: z
    .string()
    .trim()
    .min(1, "Budget ID is required.")
    .max(64, "Budget ID must be at most 64 characters."),
  budgetType: z
    .string()
    .trim()
    .min(1, "Budget Type is required.")
    .max(100, "Budget Type must be at most 100 characters."),
  description: z
    .string()
    .trim()
    .min(1, "Items/Description is required.")
    .max(500, "Items/Description must be at most 500 characters."),
  quantity: z
    .number()
    .finite("Quantity must be a valid number.")
    .min(0, "Quantity must be 0 or greater."),
  uom: z.string().trim().max(50).optional().default(""),
  noOfDays: z
    .number()
    .finite("No. of Days must be a valid number.")
    .min(0, "No. of Days must be 0 or greater."),
  unitCost: z.number().finite("Unit Cost must be a valid number."),
  remarks: z.string().trim().max(1000).optional().default(""),
  glNumber: z.string().trim().max(64).optional().default(""),
  glCategory: z.string().trim().max(200).optional().default(""),
  forms: z.string().trim().max(64).optional().default(""),
  sortOrder: z.number().int().min(0).optional(),
});

export type PinBudgetItemInput = z.infer<typeof pinBudgetItemInputSchema>;

export function normalizePinItemKeyPart(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function buildPinBudgetItemDedupKey(item: {
  description: string;
  budgetType: string;
  forms?: string;
}): string {
  return [
    normalizePinItemKeyPart(item.description),
    normalizePinItemKeyPart(item.budgetType),
    normalizePinItemKeyPart(item.forms ?? ""),
  ].join("|");
}

export function findDuplicatePinBudgetItem(
  items: Array<{
    budgetId: string;
    description: string;
    budgetType: string;
    forms?: string;
  }>,
): { firstBudgetId: string; duplicate: { budgetId: string; description: string; budgetType: string; forms?: string } } | null {
  const seen = new Map<string, string>();
  for (const item of items) {
    const key = buildPinBudgetItemDedupKey(item);
    const existingBudgetId = seen.get(key);
    if (existingBudgetId !== undefined) {
      return { firstBudgetId: existingBudgetId, duplicate: item };
    }
    seen.set(key, item.budgetId.trim());
  }
  return null;
}

export function formatDuplicatePinItemMessage(
  item: { description: string; budgetType: string; forms?: string },
  conflictBudgetId: string,
): string {
  const formsSuffix = item.forms?.trim() ? ` (${item.forms.trim()})` : "";
  return `"${item.description.trim()}" is already added under ${item.budgetType.trim()}${formsSuffix} as ${conflictBudgetId}. Edit ${conflictBudgetId} to update quantity/days, or choose a variation Budget Type.`;
}

function hasUniqueBudgetIds(items: Array<{ budgetId: string }>): boolean {
  const seen = new Set<string>();
  for (const item of items) {
    const key = item.budgetId.trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

const pinItemsArraySchema = (duplicateIdMessage: string) =>
  z
    .array(pinBudgetItemInputSchema)
    .max(1000, "A PIN cannot have more than 1000 items.")
    .refine(hasUniqueBudgetIds, {
      message: duplicateIdMessage,
    })
    .superRefine((items, ctx) => {
      const dup = findDuplicatePinBudgetItem(items);
      if (dup) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: formatDuplicatePinItemMessage(dup.duplicate, dup.firstBudgetId),
        });
      }
    });

export const createPinSchema = z.object({
  pinNumber: z
    .string()
    .trim()
    .min(1, "Pin Number is required.")
    .max(120, "Pin Number must be at most 120 characters."),
  projectName: z
    .string()
    .trim()
    .min(1, "Project Name is required.")
    .max(300, "Project Name must be at most 300 characters."),
  poNumber: z.string().trim().max(120).optional().default(""),
  projectDuration: z.string().trim().max(200).optional().default(""),
  status: z.enum(["active", "inactive"]).optional().default("active"),
  items: pinItemsArraySchema("Duplicate Budget ID found in PIN items.")
    .optional()
    .default([]),
});

export const updatePinSchema = z.object({
  pinNumber: z
    .string()
    .trim()
    .min(1, "Pin Number is required.")
    .max(120, "Pin Number must be at most 120 characters.")
    .optional(),
  projectName: z
    .string()
    .trim()
    .min(1, "Project Name is required.")
    .max(300, "Project Name must be at most 300 characters.")
    .optional(),
  poNumber: z.string().trim().max(120).optional(),
  projectDuration: z.string().trim().max(200).optional(),
  status: z.enum(["active", "inactive"]).optional(),
  items: pinItemsArraySchema("Duplicate Budget ID found in PIN items.").optional(),
});

export const importPinItemsSchema = z.object({
  items: z
    .array(pinBudgetItemInputSchema)
    .min(1, "At least one budget item is required.")
    .max(1000, "An import cannot exceed 1000 items.")
    .refine(hasUniqueBudgetIds, {
      message: "Duplicate Budget ID found in import.",
    })
    .superRefine((items, ctx) => {
      const dup = findDuplicatePinBudgetItem(items);
      if (dup) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: formatDuplicatePinItemMessage(dup.duplicate, dup.firstBudgetId),
        });
      }
    }),
});

