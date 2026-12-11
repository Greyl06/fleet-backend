import { describe, expect, it } from "vitest";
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
});

