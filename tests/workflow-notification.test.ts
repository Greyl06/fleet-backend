import { describe, expect, it } from "vitest";
import {
  dispatchWorkflowTransitionEmail,
  renderWorkflowEmailSubject,
} from "../src/services/workflow-notification.service.js";

describe("workflow notification service", () => {
  it("renders subject templates with fallback when empty", () => {
    expect(
      renderWorkflowEmailSubject("[{{formName}}] {{submissionNumber}}: {{fromStage}} -> {{toStage}}", {
        submissionNumber: "TSRF-2026-0001",
        formName: "Transportation Service Request",
        fromStage: "BU Head Approval",
        toStage: "Fleet Pre-Plotting",
        actorName: "Marco Reyes",
        status: "in_progress",
      })
    ).toBe("[Transportation Service Request] TSRF-2026-0001: BU Head Approval -> Fleet Pre-Plotting");

    expect(
      renderWorkflowEmailSubject("", {
        submissionNumber: "TSRF-2026-0002",
        formName: "TSRF",
        fromStage: "Draft",
        toStage: "CE Review",
        actorName: "Juan",
        status: "in_progress",
      })
    ).toBe("[Fleet Hub] TSRF TSRF-2026-0002 — CE Review");
  });

  it("skips email dispatch cleanly when notifyByEmail is disabled", async () => {
    const result = await dispatchWorkflowTransitionEmail({
      submissionId: "sub-1",
      submissionNumber: "TSRF-2026-0003",
      formKey: "tsrf",
      formName: "TSRF",
      fromStageLabel: "Draft",
      toStageId: "fleet",
      toStageLabel: "Fleet Plotting",
      statusCategory: "in_review",
      actorName: "Requester",
      actorRole: "department_requester",
      comment: null,
      createdById: "user-1",
      departmentHeadUserId: null,
      workflow: { stages: [], transitions: [] },
      transition: {
        from: "draft",
        to: "fleet",
        roles: ["department_requester"],
        notifyByEmail: false,
      },
    });

    expect(result).toEqual({
      sent: false,
      recipients: [],
      reason: "disabled",
    });
  });
});
