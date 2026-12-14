import { describe, expect, it } from "vitest";
import {
  extractSchemaPinBudgetBindings,
  resolvePinChargeAmount,
  resolvePinChargeState,
} from "../src/services/pin-budget-charge.service.js";
import {
  calculateBudgetItemTotal,
  calculatePinTotalBudget,
  createPinSchema,
  importPinItemsSchema,
} from "../src/domain/pin.js";

describe("PIN budget calculations", () => {
  it("computes line item total cost accurately for decimals and negative reallocations", () => {
    expect(calculateBudgetItemTotal(12, 2, 6266.27)).toBe(150390.48);
    expect(calculateBudgetItemTotal(3, 2, 12500)).toBe(75000);
    expect(calculateBudgetItemTotal(2, 2, -2500)).toBe(-10000);
    expect(calculateBudgetItemTotal(0, 2, 12500)).toBe(0);
  });

  it("sums mixed positive and negative line items with cent-exact precision", () => {
    const total = calculatePinTotalBudget([
      { totalCost: 150390.48 },
      { totalCost: 75000.0 },
      { totalCost: -10000.0 },
      { totalCost: 0.1 },
      { totalCost: 0.2 },
    ]);
    expect(total).toBe(215390.78);
  });
});

describe("PIN budget charge rules", () => {
  it("deducts only on approved/completed", () => {
    expect(resolvePinChargeState("approved")).toBe("deducted");
    expect(resolvePinChargeState("Completed")).toBe("deducted");
    expect(resolvePinChargeState("in_progress")).toBe("pending");
    expect(resolvePinChargeState("in_review")).toBe("pending");
    expect(resolvePinChargeState("returned")).toBe("pending");
    expect(resolvePinChargeState("rejected")).toBe("released");
    expect(resolvePinChargeState("cancelled")).toBe("released");
  });

  it("uses cost field when numeric, else item unit cost", () => {
    expect(resolvePinChargeAmount({ costField: "cost" }, { cost: 1200.5 }, 99)).toBe(1200.5);
    expect(resolvePinChargeAmount({ costField: "cost" }, {}, 99)).toBe(99);
    expect(resolvePinChargeAmount({}, { cost: 5 }, 42)).toBe(42);
  });

  it("extracts bindings with defaults", () => {
    const bindings = extractSchemaPinBudgetBindings({
      sections: [
        {
          fields: [
            {
              key: "item",
              label: "Item",
              type: "entity_lookup",
              dataSource: { kind: "entity", entity: "pin_budget_items", costField: "cost", overBudgetPolicy: "block" },
            },
            { key: "x", type: "entity_lookup", dataSource: { kind: "entity", entity: "pin_budget_items" } },
          ],
        },
      ],
    });
    expect(bindings).toHaveLength(2);
    expect(bindings[0]).toMatchObject({ fieldKey: "item", costField: "cost", overBudgetPolicy: "block" });
    expect(bindings[1].overBudgetPolicy).toBe("warn");
  });
});

describe("PIN validation schemas", () => {
  it("accepts a valid PIN with positive and negative reallocation items", () => {
    const result = createPinSchema.safeParse({
      pinNumber: "2100.PMFT.BH08.RG05.2610-020",
      projectName: "2026 PMFTC BA Deployment - MB TTKD Festival 2026",
      poNumber: "PO-2026-001",
      projectDuration: "Oct 15 - Oct 17, 2026",
      items: [
        {
          budgetId: "BUDGET06",
          budgetType: "Initial Budget",
          description: "Vehicle - Commuter Van",
          quantity: 3,
          uom: "unit",
          noOfDays: 2,
          unitCost: 12500,
          remarks: "BH Team - Van",
          glNumber: "504010",
          glCategory: "Rentals",
          forms: "TSRF",
        },
        {
          budgetId: "VAR02",
          budgetType: "Cost Reallocation",
          description: "Airfare",
          quantity: 2,
          uom: "pax",
          noOfDays: 2,
          unitCost: -2500,
          remarks: "Budget28 - 10k for allocation to Holding Area",
          glNumber: "504047",
          glCategory: "Transportation/Travel/Delivery Expense",
          forms: "TAF",
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("rejects negative quantity and duplicate budget IDs", () => {
    const negativeQty = createPinSchema.safeParse({
      pinNumber: "PIN-01",
      projectName: "Test Project",
      items: [
        {
          budgetId: "BUDGET01",
          budgetType: "Initial Budget",
          description: "Van",
          quantity: -1,
          uom: "unit",
          noOfDays: 1,
          unitCost: 1000,
        },
      ],
    });
    expect(negativeQty.success).toBe(false);

    const duplicateIds = importPinItemsSchema.safeParse({
      items: [
        {
          budgetId: "BUDGET01",
          budgetType: "Initial Budget",
          description: "Item 1",
          quantity: 1,
          uom: "unit",
          noOfDays: 1,
          unitCost: 100,
        },
        {
          budgetId: "budget01",
          budgetType: "Initial Budget",
          description: "Item 2",
          quantity: 1,
          uom: "unit",
          noOfDays: 1,
          unitCost: 200,
        },
      ],
    });
    expect(duplicateIds.success).toBe(false);
  });

  it("blocks duplicate (description, budgetType, forms) on a PIN while allowing variation budget types and distinct forms", () => {
    const duplicateSameTypeAndForm = createPinSchema.safeParse({
      pinNumber: "PIN-DUP-01",
      projectName: "Duplicate Check",
      items: [
        {
          budgetId: "BUDGET01",
          budgetType: "Initial Budget",
          description: "Fuel Allowance",
          quantity: 1,
          uom: "lot",
          noOfDays: 1,
          unitCost: 2000,
          forms: "TSRF",
        },
        {
          budgetId: "BUDGET02",
          budgetType: "  initial   budget ",
          description: " fuel   allowance ",
          quantity: 1,
          uom: "lot",
          noOfDays: 1,
          unitCost: 2000,
          forms: "tsrf",
        },
      ],
    });
    expect(duplicateSameTypeAndForm.success).toBe(false);
    if (!duplicateSameTypeAndForm.success) {
      expect(duplicateSameTypeAndForm.error.issues[0]?.message).toContain("BUDGET01");
    }

    const allowedVariationsAndForms = createPinSchema.safeParse({
      pinNumber: "PIN-VAR-01",
      projectName: "Variation Check",
      items: [
        {
          budgetId: "BUDGET01",
          budgetType: "Initial Budget",
          description: "Fuel Allowance",
          quantity: 1,
          uom: "lot",
          noOfDays: 1,
          unitCost: 2000,
          forms: "TSRF",
        },
        {
          budgetId: "VAR01",
          budgetType: "Budget Addition",
          description: "Fuel Allowance",
          quantity: 1,
          uom: "lot",
          noOfDays: 1,
          unitCost: 1500,
          forms: "TSRF",
        },
        {
          budgetId: "BUDGET02",
          budgetType: "Initial Budget",
          description: "Fuel Allowance",
          quantity: 1,
          uom: "lot",
          noOfDays: 1,
          unitCost: 1000,
          forms: "RFCA",
        },
      ],
    });
    expect(allowedVariationsAndForms.success).toBe(true);
  });
});

