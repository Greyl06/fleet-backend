import { describe, expect, it } from "vitest";
import { evaluateFormState, resolveStagePermissions, sectionAccessKey } from "../src/domain/form-evaluation.js";
import {
  effectiveReadWorkflow,
  validateReadGrants,
  submissionVisibility,
  restrictedRequesterStages,
} from "../src/domain/submission-access.js";
import {
  validateFormSchema,
  validateFormSubmission,
  evaluateFormCutoff,
  validateFormWorkflow,
  projectReportableFields,
} from "../src/domain/form-definition.js";
import {
  buildAllowedWorkflowRoles,
  transitionRoles,
  userMatchesRoles,
} from "../src/domain/workflow-roles.js";

const validSchema = {
  key: "tsrf",
  name: "Transportation Service Request Form",
  sections: [
    {
      id: "request",
      title: "Request",
      fields: [
        {
          id: "department",
          key: "department",
          type: "lookup",
          label: "Department",
          dataSource: { kind: "lov", listCode: "DEPARTMENTS" },
        },
        {
          id: "project",
          key: "project",
          type: "text",
          label: "Project",
          required: true,
        },
      ],
    },
  ],
};

describe("validateFormSchema", () => {
  it("enforces nested conditions, legacy allowlists and stage ceilings together", async () => {
    const schema = { sections: [
      { id: "input", title: "Input", fields: [
        { key: "entity", type: "text", label: "Entity" },
        { key: "reference", type: "text", label: "Reference" },
        { key: "urgent", type: "checkbox", label: "Urgent" },
      ] },
      { id: "details", title: "Details", visibility: { mode: "show_when", match: "all", conditions: [
        { field: "entity", operator: "in", value: ["GVE", "GVI"] },
        { match: "any", conditions: [
          { field: "reference", operator: "is_empty" },
          { field: "urgent", operator: "eq", value: true },
        ] },
      ] }, fields: [{ key: "purpose", type: "text", label: "Purpose", required: true,
        rules: [{ when: { field: "entity", operator: "is_not_empty" }, show: true, enabled: true }] }] },
    ] };
    expect(validateFormSchema(schema, new Set())).toEqual([]);
    for (const entity of [undefined, null, "", "OTHER"]) {
      const evaluation = evaluateFormState(schema, { entity });
      expect(evaluation.fields.purpose).toEqual({ visible: false, required: false, enabled: false });
    }
    expect((await validateFormSubmission(schema, { entity: "GVI" }, async () => null)).errors)
      .toContain("Purpose is required.");
    const permissions = resolveStagePermissions(schema, {
      [sectionAccessKey("details")]: { department_requester: "read" },
      purpose: { department_requester: "edit" },
    }, "department_requester", "edit");
    const data = { entity: "GVE" };
    expect(evaluateFormState(schema, data, permissions).fields.purpose)
      .toEqual({ visible: true, required: false, enabled: false });
    expect((await validateFormSubmission(schema, data, async () => null, undefined, undefined, permissions)).errors)
      .toEqual([]);
    expect((await validateFormSubmission(schema, { ...data, purpose: "tamper" },
      async () => null, undefined, undefined, permissions)).errors)
      .toContain('Read-only field "purpose" cannot be changed.');
    const legacy = { sections: [{ fields: [
      { key: "entity", type: "text", label: "Entity" },
      { key: "answer", type: "text", label: "Answer", required: true,
        rules: [{ when: { field: "entity", operator: "eq", value: "GVE" }, show: true }] },
    ] }] };
    expect((await validateFormSubmission(legacy, {}, async () => null)).errors).toEqual([]);
    expect((await validateFormSubmission(legacy, { entity: "GVE" }, async () => null)).errors)
      .toContain("Answer is required.");
  });
  it("lets unset fields inherit an explicit section permission, else the default", () => {
    const schema = { sections: [{ id: "details", fields: [
      { key: "purpose", type: "text", label: "Purpose" },
      { key: "crew", type: "repeater", label: "Crew", rowFields: [{ key: "name", type: "text", label: "Name" }] },
    ] }] };
    const role = "department_requester";
    expect(resolveStagePermissions(schema, {}, role, "hidden"))
      .toMatchObject({ [sectionAccessKey("details")]: "edit", purpose: "hidden", crew: "hidden", "crew.name": "hidden" });
    expect(resolveStagePermissions(schema, { [sectionAccessKey("details")]: { [role]: "edit" } }, role, "hidden"))
      .toMatchObject({ purpose: "edit", crew: "edit", "crew.name": "edit" });
    expect(resolveStagePermissions(schema, {
      [sectionAccessKey("details")]: { [role]: "read" }, purpose: { [role]: "edit" },
    }, role, "hidden")).toMatchObject({ purpose: "read", crew: "read" });
  });
  it("adds only version-specific read grants and distinguishes restricted data", () => {
    const workflow = {
      stages: [
        { id: "submitted", fieldPermissions: {} },
        {
          id: "returned",
          fieldPermissions: { project: { department_requester: "edit" } },
        },
      ],
    };
    const policy = {
      revision: 1,
      readGrants: { submitted: { department_requester: ["project"] } },
    };
    expect(
      validateReadGrants(validSchema, workflow, policy.readGrants),
    ).toEqual([]);
    expect(
      validateReadGrants(validSchema, workflow, {
        missing: { department_requester: ["secret"] },
      }),
    ).not.toEqual([]);
    expect(effectiveReadWorkflow(workflow, policy)).toMatchObject({
      stages: [
        { fieldPermissions: { project: { department_requester: "read" } } },
        { fieldPermissions: { project: { department_requester: "edit" } } },
      ],
    });
    expect(workflow.stages[0].fieldPermissions).toEqual({});
    expect(submissionVisibility(validSchema, { project: "Stored" }, {})).toBe(
      "restricted",
    );
    expect(submissionVisibility(validSchema, {}, {})).toBe("empty");
    expect(restrictedRequesterStages(validSchema, workflow)).toEqual([
      "submitted",
      "returned",
    ]);
  });
  it("accepts structurally valid schemas with existing LOV sources", () => {
    expect(validateFormSchema(validSchema, new Set(["DEPARTMENTS"]))).toEqual(
      [],
    );
  });

  it("rejects duplicate keys, unknown rule fields, and unknown LOV sources", () => {
    const invalid = structuredClone(validSchema);
    invalid.sections[0].fields[1].key = "department";
    invalid.sections[0].fields[1].rules = [
      { when: { field: "missing", operator: "exists" } },
    ];
    invalid.sections[0].fields[0].dataSource.listCode = "MISSING";

    expect(validateFormSchema(invalid, new Set(["DEPARTMENTS"]))).toEqual(
      expect.arrayContaining([
        'Field key "department" is duplicated.',
        'Field "Project" rule references an unknown field.',
        'Field "Department" references unknown LOV list "MISSING".',
      ]),
    );
  });

  it("allows conditional required fields without a default because hidden fields skip validation", () => {
    const invalid = structuredClone(validSchema);
    invalid.sections[0].fields[1].rules = [
      {
        when: { field: "department", operator: "exists" },
        show: false,
      },
    ];
    expect(validateFormSchema(invalid, new Set(["DEPARTMENTS"]))).toEqual([]);
  });

  it("validates section rules against another input field and rejects non-visibility actions", () => {
    const schema = {
      sections: [
        { title: "Input", fields: [{ key: "count", type: "number", label: "Count" }] },
        { title: "Details", fields: [{ key: "note", type: "text", label: "Note" }],
          rules: [{ when: { field: "count", operator: "eq", value: 3 }, show: false }] },
      ],
    };
    expect(validateFormSchema(schema, new Set())).toEqual([]);
    const invalid = structuredClone(schema);
    invalid.sections[1].rules = [
      { when: { field: "note", operator: "eq", value: 3 }, show: false, required: true },
      { when: { field: "count", operator: "eq", value: "3" }, show: false },
    ];
    expect(validateFormSchema(invalid, new Set())).toEqual(expect.arrayContaining([
      'Section "Details" rule must reference a field in another section.',
      'Section "Details" rules support visibility only.',
      'Section "Details" rule requires numeric match values.',
    ]));
  });
});

describe("validateFormWorkflow", () => {
  const workflow = {
    initialStage: "submitted",
    stages: [
      { id: "submitted", label: "Submitted", statusCategory: "in_review" },
      { id: "rejected", label: "Rejected", statusCategory: "rejected" },
    ],
    transitions: [
      {
        from: "submitted",
        to: "rejected",
        roles: ["approver"],
        reasonRequired: true,
      },
    ],
    cutoff: {
      time: "16:00",
      timezone: "Asia/Manila",
      latePolicy: "flag_and_exception_approval",
      exceptionStage: "submitted",
    },
  };

  it("accepts configured stages, authorized transitions, and cutoff policy", () => {
    expect(validateFormWorkflow(workflow, validSchema)).toEqual([]);
  });

  it("rejects missing stage roles, reasons, and invalid cutoff settings", () => {
    const invalid = structuredClone(workflow);
    invalid.transitions[0].roles = [];
    invalid.transitions[0].reasonRequired = false;
    invalid.cutoff.time = "29:90";
    invalid.stages[0].fieldPermissions = { missing: { unknown_role: "write" } };
    expect(validateFormWorkflow(invalid, validSchema)).toEqual(
      expect.arrayContaining([
        "Workflow transition 1 must contain valid roles.",
        "Transitions to Rejected must require a reason.",
        "Cutoff time must use 24-hour HH:MM format.",
        'Stage "Submitted" permissions reference an unknown field.',
        'Stage "Submitted" has an unknown field permission role.',
        'Stage "Submitted" has an invalid field permission.',
      ]),
    );
  });

  it("accepts specific system roles only when they are in the allowed role set", () => {
    const specific = structuredClone(workflow);
    specific.transitions[0].roles = ["fleet_manager"];
    expect(validateFormWorkflow(specific, validSchema)).toEqual([
      "Workflow transition 1 must contain valid roles.",
    ]);
    const allowed = buildAllowedWorkflowRoles(["fleet_manager", "custom_unmapped"]);
    expect(validateFormWorkflow(specific, validSchema, allowed)).toEqual([]);

    const unmapped = structuredClone(workflow);
    unmapped.transitions[0].roles = ["custom_unmapped"];
    expect(validateFormWorkflow(unmapped, validSchema, allowed)).toEqual([
      "Workflow transition 1 must contain valid roles.",
    ]);
  });

  it("validates custom statusListCode and dynamic allowedStatuses", () => {
    const customWorkflow = {
      initialStage: "queued",
      statusListCode: "CUSTOM_STATUSES",
      stages: [
        { id: "queued", label: "Queued", statusCategory: "queued_status" },
        { id: "done", label: "Done", statusCategory: "done_status" },
      ],
      transitions: [
        { from: "queued", to: "done", roles: ["approver"] },
      ],
    };

    expect(
      validateFormWorkflow(
        customWorkflow,
        validSchema,
        undefined,
        new Set(["queued_status", "done_status"]),
        new Set(["CUSTOM_STATUSES"]),
      ),
    ).toEqual([]);

    expect(
      validateFormWorkflow(
        customWorkflow,
        validSchema,
        undefined,
        new Set(["queued_status"]),
        new Set(["WORKFLOW_STATUSES"]),
      ),
    ).toEqual(
      expect.arrayContaining([
        'Workflow status reference list "CUSTOM_STATUSES" does not exist.',
        'Workflow stage "done" has an invalid system status category.',
      ]),
    );
  });
});

describe("workflow role matching", () => {
  it("matches a user by canonical group or by specific system role", () => {
    const fleetManager = { role: "fleet_team", systemRole: "fleet_manager" };
    const logisticsOfficer = { role: "fleet_team", systemRole: "logistics_officer" };
    expect(userMatchesRoles(fleetManager, ["fleet_team"])).toBe(true);
    expect(userMatchesRoles(logisticsOfficer, ["fleet_team"])).toBe(true);
    expect(userMatchesRoles(fleetManager, ["fleet_manager"])).toBe(true);
    expect(userMatchesRoles(logisticsOfficer, ["fleet_manager"])).toBe(false);
    expect(userMatchesRoles(undefined, ["fleet_team"])).toBe(false);
  });

  it("reads legacy single-role transitions and drops non-string entries", () => {
    expect(transitionRoles({ role: "approver" })).toEqual(["approver"]);
    expect(transitionRoles({ roles: ["finance", 3, null] })).toEqual(["finance"]);
    expect(transitionRoles({})).toEqual([]);
  });
});

describe("evaluateFormCutoff", () => {
  it("evaluates after-cutoff submissions in the configured timezone", () => {
    const onTime = evaluateFormCutoff(new Date("2026-10-02T07:59:00.000Z"), {
      time: "16:00",
      timezone: "Asia/Manila",
      latePolicy: "flag",
    });
    const afterCutoff = evaluateFormCutoff(
      new Date("2026-10-02T08:01:00.000Z"),
      {
        time: "16:00",
        timezone: "Asia/Manila",
        latePolicy: "flag",
      },
    );
    expect(onTime.isLate).toBe(false);
    expect(afterCutoff.isLate).toBe(true);
    expect(afterCutoff.reason).toContain("Asia/Manila");
  });
});

describe("validateFormSubmission", () => {
  it("uses row-local typed visibility sources instead of same-named root sources", async () => {
    const schema = { sections: [{ title: "Input", fields: [
      { key: "flag", type: "text", label: "Root flag" },
      { key: "rows", type: "repeater", label: "Rows", rowFields: [
        { key: "flag", type: "checkbox", label: "Row flag" },
        { key: "answer", type: "text", label: "Answer", required: true, visibility: {
          mode: "show_when", match: "all", conditions: [{ field: "flag", operator: "eq", value: true }],
        } },
      ] },
    ] }] };
    expect(validateFormSchema(schema, new Set())).toEqual([]);
    const result = await validateFormSubmission(schema, {
      flag: "root", rows: [{ flag: false }, { flag: true }],
    }, async () => null);
    expect(result.errors).toEqual(["Answer is required."]);
    const tamper = await validateFormSubmission(schema, {
      flag: "root", rows: [{ flag: false, answer: "hidden" }],
    }, async () => null);
    expect(tamper.errors).toContain('Hidden field "rows[0].answer" cannot be submitted.');
  });

  it("applies explicit All/Any visibility and typed comparisons like the frontend", async () => {
    const conditions = [
      { field: "entity", operator: "eq", value: "GVE" },
      { field: "count", operator: "in", value: [2, 3] },
      { field: "flag", operator: "eq", value: false },
    ];
    const schema = {
      sections: [
        { title: "Input", fields: [
          { key: "entity", type: "text", label: "Entity" },
          { key: "count", type: "number", label: "Count" },
          { key: "flag", type: "checkbox", label: "Flag" },
        ] },
        { title: "Details", visibility: { mode: "show_when", match: "all", conditions },
          fields: [{ key: "note", type: "text", label: "Note", required: true,
            rules: [{ when: { field: "entity", operator: "exists" }, show: true }] }] },
      ],
    };
    expect(validateFormSchema(schema, new Set())).toEqual([]);
    const validate = (data: unknown, previous?: Record<string, unknown>) =>
      validateFormSubmission(schema, data, async () => null, async () => null, previous);
    for (const entity of [undefined, "", "OTHER", "GVE"]) {
      const result = await validate({ entity, count: 2, flag: false });
      expect(result.errors.includes("Note is required.")).toBe(entity === "GVE");
    }
    expect((await validate({ entity: "OTHER", count: 2, flag: false, note: "tamper" })).errors)
      .toContain('Hidden field "note" cannot be submitted.');
    const previous = { entity: "GVE", count: 2, flag: false, note: "saved" };
    expect((await validate({ ...previous, entity: "OTHER" }, previous)).errors).toEqual([]);
    expect((await validate({ ...previous, entity: "OTHER", note: "" }, previous)).errors)
      .toContain('Hidden field "note" cannot be submitted.');
    schema.sections[1].visibility.match = "any";
    expect((await validate({ entity: "OTHER", count: 0, flag: false })).errors)
      .toContain("Note is required.");
    schema.sections[1].visibility.mode = "hide_when";
    expect((await validate({ entity: "OTHER", count: 0, flag: false })).errors).toEqual([]);
    schema.sections[1].visibility.match = "all";
    expect((await validate({ entity: "GVE", count: "2", flag: false })).errors)
      .toContain("Note is required.");
  });

  it("rejects ambiguous, empty, mistyped and self-section visibility conditions", () => {
    const schema = {
      sections: [
        { title: "Input", fields: [{ key: "count", type: "number", label: "Count" }] },
        { title: "Details", fields: [{ key: "note", type: "text", label: "Note" }],
          visibility: { mode: "show_when", match: "all",
            conditions: [{ field: "count", operator: "eq", value: "3" }] },
          rules: [{ when: { field: "count", operator: "exists" }, show: true }] },
      ],
    };
    expect(validateFormSchema(schema, new Set())).toEqual(expect.arrayContaining([
      'Section "Details" cannot mix visibility conditions with legacy visibility effects.',
      'Section "Details" visibility requires valid typed match values.',
    ]));
    schema.sections[1].visibility.conditions[0].field = "note";
    expect(validateFormSchema(schema, new Set())).toContain(
      'Section "Details" visibility references an unavailable source field.',
    );
    schema.sections[1].visibility.conditions = [];
    expect(validateFormSchema(schema, new Set())).toContain(
      'Section "Details" has an invalid visibility configuration.',
    );
  });

  it("validates hidden sections and preserves unchanged answers on updates", async () => {
    const schema = {
      sections: [
        { title: "Input", fields: [{ key: "count", type: "number", label: "Count" }] },
        { title: "Details", rules: [{ when: { field: "count", operator: "eq", value: 3 }, show: false }],
          fields: [{ key: "note", type: "text", label: "Note", required: true,
            rules: [{ when: { field: "count", operator: "exists" }, show: true }] }] },
      ],
    };
    const validate = (data: unknown, previous?: Record<string, unknown>) =>
      validateFormSubmission(schema, data, async () => null, async () => null, previous);
    expect((await validate({ count: 3 })).errors).toEqual([]);
    expect((await validate({ count: 2 })).errors).toContain("Note is required.");
    expect((await validate({ count: 3, note: "sent" })).errors)
      .toContain('Hidden field "note" cannot be submitted.');
    const previous = { count: 2, note: "saved" };
    expect((await validate({ count: 3, note: "saved" }, previous)).errors).toEqual([]);
    expect((await validate({ count: 3, note: "changed" }, previous)).errors)
      .toContain('Hidden field "note" cannot be submitted.');
  });

  it("validates required fields and snapshots active LOV labels", async () => {
    const result = await validateFormSubmission(
      validSchema,
      { department: "IT", project: "Fleet pickup" },
      async (listCode, code) =>
        listCode === "DEPARTMENTS" && code === "IT"
          ? "Information Technology"
          : null,
    );
    expect(result.errors).toEqual([]);
    expect(result.labelSnapshots).toEqual({
      department: { code: "IT", label: "Information Technology" },
    });
  });

  it("rejects unknown fields, missing required values, and invalid LOV options", async () => {
    const result = await validateFormSubmission(
      validSchema,
      { department: "NO_SUCH_DEPARTMENT", unexpected: "tampered" },
      async () => null,
    );
    expect(result.errors).toEqual(
      expect.arrayContaining([
        'Unknown field "unexpected".',
        "Project is required.",
        'Field "department" has an invalid or inactive option.',
      ]),
    );
  });

  it("validates active entity lookups and snapshots the entity label", async () => {
    const schema = structuredClone(validSchema);
    schema.sections[0].fields.push({
      id: "vehicle",
      key: "vehicleId",
      type: "entity_lookup",
      label: "Fleet Vehicle",
      required: true,
      dataSource: {
        kind: "entity",
        entity: "vehicles",
        valueField: "id",
        labelField: "plateNumber",
      },
    });
    const result = await validateFormSubmission(
      schema,
      { department: "IT", project: "Request", vehicleId: "vehicle-id" },
      async () => "Information Technology",
      async (entity, id) =>
        entity === "vehicles" && id === "vehicle-id" ? "ABC-1234" : null,
    );
    expect(result.errors).toEqual([]);
    expect(result.labelSnapshots.vehicleId).toEqual({
      code: "vehicle-id",
      label: "ABC-1234",
    });
  });

  it("rejects submitted values hidden by a matching rule and invalid repeater bounds", async () => {
    const schema = {
      ...validSchema,
      sections: [
        {
          ...validSchema.sections[0],
          fields: [
            ...validSchema.sections[0].fields,
            {
              id: "confidential",
              key: "confidential",
              type: "text",
              label: "Confidential",
              rules: [
                {
                  when: { field: "department", operator: "eq", value: "IT" },
                  show: false,
                },
              ],
            },
            {
              id: "passengers",
              key: "passengers",
              type: "repeater",
              label: "Passengers",
              required: true,
              minRows: 1,
              maxRows: 2,
              rowFields: [
                {
                  id: "passenger-name",
                  key: "name",
                  type: "text",
                  label: "Name",
                  required: true,
                },
              ],
            },
          ],
        },
      ],
    };
    const result = await validateFormSubmission(
      schema,
      {
        department: "IT",
        project: "Request",
        confidential: "hidden",
        passengers: [{}, {}, {}],
      },
      async () => "Information Technology",
    );
    expect(result.errors).toEqual(
      expect.arrayContaining([
        'Hidden field "confidential" cannot be submitted.',
        "Passengers allows at most 2 rows.",
        "Name is required.",
      ]),
    );
  });

  it("preserves unchanged hidden answers on updates but rejects hidden modifications", async () => {
    const schema = {
      sections: [{
        fields: [
          { key: "choice", type: "text", label: "Choice" },
          {
            key: "answer", type: "text", label: "Answer",
            rules: [{ when: { field: "choice", operator: "eq", value: "hide" }, show: false }],
          },
          {
            key: "rows", type: "repeater", label: "Rows",
            rowFields: [{
              key: "note", type: "text", label: "Note",
              rules: [{ when: { field: "choice", operator: "eq", value: "hide" }, show: false }],
            }],
          },
        ],
      }],
    };
    const previous = { choice: "show", answer: "saved", rows: [{ note: "saved note" }] };
    const unchanged = { ...previous, choice: "hide" };
    const validate = (data: unknown, previousData?: Record<string, unknown>) =>
      validateFormSubmission(schema, data, async () => null, async () => null, previousData);

    expect((await validate(unchanged, previous)).errors).toEqual([]);
    expect((await validate(unchanged)).errors).toEqual(expect.arrayContaining([
      'Hidden field "answer" cannot be submitted.',
      'Hidden field "rows[0].note" cannot be submitted.',
    ]));
    expect((await validate(
      { ...unchanged, answer: "changed", rows: [{ note: "changed" }] },
      previous,
    )).errors).toEqual(expect.arrayContaining([
      'Hidden field "answer" cannot be submitted.',
      'Hidden field "rows[0].note" cannot be submitted.',
    ]));
  });
});

describe("projectReportableFields", () => {
  it("excludes top-level and nested PII from report projections", () => {
    const schema = {
      sections: [
        {
          id: "request",
          fields: [
            {
              key: "project",
              type: "text",
              meta: { reportable: true, pii: false },
            },
            {
              key: "driverMobile",
              type: "text",
              meta: { reportable: true, pii: true },
            },
            {
              key: "passengers",
              type: "repeater",
              meta: { reportable: true, pii: false },
              rowFields: [
                {
                  key: "name",
                  type: "text",
                  meta: { reportable: true, pii: true },
                },
                {
                  key: "role",
                  type: "text",
                  meta: { reportable: true, pii: false },
                },
              ],
            },
          ],
        },
      ],
    };

    expect(
      projectReportableFields(schema, {
        project: "Vehicle delivery",
        driverMobile: "555-0100",
        passengers: [
          { name: "Passenger Name", role: "Technician" },
          { name: "Another Passenger", role: "Auditor" },
        ],
      }),
    ).toEqual({
      project: "Vehicle delivery",
      passengers: [{ role: "Technician" }, { role: "Auditor" }],
    });
  });
});

describe("PIN & PIN budget item entity lookups", () => {
  it("validates pins and pin_budget_items schema config including dependsOnField", () => {
    const pinSchema = {
      sections: [
        {
          id: "trip-details",
          title: "Details",
          fields: [
            {
              key: "pinId",
              type: "entity_lookup",
              label: "Project PIN",
              dataSource: { kind: "entity", entity: "pins", valueField: "id", labelField: "pinNumber" },
            },
            {
              key: "pinBudgetItemId",
              type: "entity_lookup",
              label: "TSRF Budget Line Item",
              dataSource: {
                kind: "entity",
                entity: "pin_budget_items",
                valueField: "id",
                labelField: "description",
                filterByForm: "TSRF",
                dependsOnField: "pinId",
              },
            },
          ],
        },
      ],
    };
    expect(validateFormSchema(pinSchema, new Set())).toEqual([]);

    const badDepSchema = {
      sections: [
        {
          id: "trip-details",
          title: "Details",
          fields: [
            {
              key: "pinBudgetItemId",
              type: "entity_lookup",
              label: "TSRF Budget Line Item",
              dataSource: {
                kind: "entity",
                entity: "pin_budget_items",
                valueField: "id",
                labelField: "description",
                filterByForm: "TSRF",
                dependsOnField: "missingPin",
              },
            },
          ],
        },
      ],
    };
    expect(validateFormSchema(badDepSchema, new Set())).toContain(
      'Field "TSRF Budget Line Item" dependsOnField references an unknown field.',
    );
  });

  it("passes field and submission values context to resolveEntityLabel", async () => {
    const schema = {
      sections: [
        {
          id: "trip-details",
          fields: [
            {
              key: "pinId",
              type: "entity_lookup",
              label: "Project PIN",
              dataSource: { kind: "entity", entity: "pins", valueField: "id", labelField: "pinNumber" },
            },
            {
              key: "pinBudgetItemId",
              type: "entity_lookup",
              label: "TSRF Budget Line Item",
              dataSource: {
                kind: "entity",
                entity: "pin_budget_items",
                valueField: "id",
                labelField: "description",
                filterByForm: "TSRF",
                dependsOnField: "pinId",
              },
            },
          ],
        },
      ],
    };

    const result = await validateFormSubmission(
      schema,
      {
        pinId: "11111111-1111-1111-1111-111111111111",
        pinBudgetItemId: "22222222-2222-2222-2222-222222222222",
      },
      async () => null,
      async (entity, id, context) => {
        if (entity === "pins" && id === "11111111-1111-1111-1111-111111111111") {
          return "PIN-001 — Test Project";
        }
        if (
          entity === "pin_budget_items" &&
          id === "22222222-2222-2222-2222-222222222222" &&
          context?.values.pinId === "11111111-1111-1111-1111-111111111111"
        ) {
          return "BUDGET06 · Vehicle - Commuter Van";
        }
        return null;
      },
    );

    expect(result.errors).toEqual([]);
    expect(result.labelSnapshots).toEqual({
      pinId: {
        code: "11111111-1111-1111-1111-111111111111",
        label: "PIN-001 — Test Project",
      },
      pinBudgetItemId: {
        code: "22222222-2222-2222-2222-222222222222",
        label: "BUDGET06 · Vehicle - Commuter Van",
      },
    });
  });

  it("supports dynamic radio, signature, calculation, autoFillFrom, and section layout in schema validation", () => {
    const schema = {
      sections: [
        {
          id: "requestor",
          title: "Requestor Details",
          columnSpan: "half",
          styleVariant: "default",
          fields: [
            {
              key: "entity",
              label: "Entity",
              type: "radio",
              choiceLayout: "horizontal",
              dataSource: { kind: "lov", listCode: "ENTITIES" },
            },
            {
              key: "tripType",
              label: "Trip Type",
              type: "radio",
              options: [
                { value: "asset", label: "If Asset" },
                { value: "rental", label: "If Rental" },
              ],
            },
          ],
        },
        {
          id: "fleet",
          title: "Fleet Processing",
          columnSpan: "half",
          styleVariant: "shaded",
          badgeText: "To be filled up by FLEET",
          fields: [
            {
              key: "vendor",
              label: "Vendor",
              type: "lookup",
              dataSource: { kind: "lov", listCode: "VENDORS" },
            },
            {
              key: "rateCard",
              label: "Rate Card",
              type: "number",
              autoFillFrom: { sourceField: "vendor", attributeKey: "rate_card" },
            },
            { key: "diesel", label: "Diesel/Gas", type: "number" },
            { key: "meal", label: "Meal", type: "number" },
            {
              key: "estimatedBudget",
              label: "Estimated Budget",
              type: "number",
              calculation: { operation: "sum", sourceFields: ["diesel", "meal"] },
            },
            { key: "receivedSignature", label: "Signature", type: "signature" },
          ],
        },
      ],
    };

    const errors = validateFormSchema(schema, new Set(["ENTITIES", "VENDORS"]));
    expect(errors).toEqual([]);
  });

  it("accepts and validates form layout templates, step groups, and line-item display", () => {
    const valid = {
      layout: { mode: "wizard", showReviewStep: true, showProgress: false },
      sections: [
        {
          id: "trip",
          title: "Trip",
          step: "Trip Details",
          fields: [
            {
              key: "stops",
              label: "Stops",
              type: "repeater",
              repeaterDisplay: "table",
              rowFields: [{ key: "location", label: "Location", type: "text" }],
            },
          ],
        },
      ],
    };
    expect(validateFormSchema(valid, new Set())).toEqual([]);

    const invalid = structuredClone(valid) as Record<string, any>;
    invalid.layout = { mode: "carousel" };
    invalid.sections[0].step = "x".repeat(61);
    invalid.sections[0].fields[0].repeaterDisplay = "grid";
    const errors = validateFormSchema(invalid, new Set());
    expect(errors).toEqual(
      expect.arrayContaining([
        "Form layout has an invalid template.",
        'Section "Trip" step name must be at most 60 characters.',
        'Field "Stops" has an invalid line-item display.',
      ]),
    );
  });

  it("rejects invalid calculation, autoFillFrom, and section columnSpan configurations", () => {
    const schema = {
      sections: [
        {
          id: "s1",
          title: "Section 1",
          columnSpan: "third",
          fields: [
            { key: "textA", label: "Text A", type: "text" },
            {
              key: "total",
              label: "Total",
              type: "number",
              calculation: { operation: "sum", sourceFields: ["textA", "missingField"] },
              autoFillFrom: { sourceField: "textA", attributeKey: "rate" },
            },
          ],
        },
      ],
    };

    const errors = validateFormSchema(schema, new Set());
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it("validates executive_approver workflow stage, specific_user scope, and email notification config", () => {
    const schema = {
      sections: [
        {
          id: "s1",
          title: "General",
          fields: [{ key: "purpose", label: "Purpose", type: "text" }],
        },
      ],
    };

    const validWorkflow = {
      initialStage: "draft",
      stages: [
        { id: "draft", label: "Draft", statusCategory: "draft", isInitial: true },
        {
          id: "bu_head",
          label: "BU Head Approval",
          statusCategory: "in_review",
          approverScope: "department_head",
        },
        {
          id: "ce_review",
          label: "Chief Executive Approval",
          statusCategory: "in_review",
          approverScope: "specific_user",
          assignedUserId: "user-ce-1",
        },
        { id: "done", label: "Approved", statusCategory: "approved", isTerminal: true },
      ],
      transitions: [
        {
          from: "draft",
          to: "bu_head",
          label: "Submit to BU Head",
          roles: ["department_requester"],
          notifyByEmail: true,
          notifyTargets: ["target_stage_roles", "requestor"],
          emailSubjectTemplate: "[{{formName}}] {{submissionNumber}} -> {{toStage}}",
        },
        { from: "bu_head", to: "ce_review", label: "Send to CE", roles: ["approver"] },
        { from: "ce_review", to: "done", label: "Approve", roles: ["executive_approver"] },
      ],
      cutoff: { time: "12:00", timezone: "Asia/Manila", latePolicy: "flag" },
    };

    expect(validateFormWorkflow(validWorkflow, schema)).toEqual([]);

    const missingAssigneeWorkflow = {
      ...validWorkflow,
      stages: validWorkflow.stages.map((stage) =>
        stage.id === "ce_review" ? { ...stage, assignedUserId: undefined } : stage
      ),
    };
    const errors = validateFormWorkflow(missingAssigneeWorkflow, schema);
    expect(errors.some((msg) => msg.toLowerCase().includes("assigned user"))).toBe(true);
  });

  it("validates radio LOV snapshots, signature data, and applies calculated fields on the server", async () => {
    const schema = {
      sections: [
        {
          id: "s1",
          title: "General",
          fields: [
            {
              key: "entity",
              label: "Entity",
              type: "radio",
              required: true,
              dataSource: { kind: "lov", listCode: "ENTITIES" },
            },
            { key: "diesel", label: "Diesel", type: "number" },
            { key: "meal", label: "Meal", type: "number" },
            {
              key: "budgetTotal",
              label: "Budget Total",
              type: "number",
              calculation: { operation: "sum", sourceFields: ["diesel", "meal"] },
            },
            { key: "sig", label: "Signature", type: "signature", required: true },
          ],
        },
      ],
    };

    const { applyCalculatedFields } = await import("../src/domain/form-evaluation.js");
    const computed = applyCalculatedFields(schema, {
      entity: "GVI",
      diesel: 1200,
      meal: 450,
      sig: "signed:Marco Reyes",
    });
    expect(computed.budgetTotal).toBe(1650);

    const valid = await validateFormSubmission(
      schema,
      computed,
      async (_listCode, code) => (code === "GVI" ? "GVI Corp" : null)
    );
    expect(valid.errors).toEqual([]);
    expect(valid.labelSnapshots.entity).toEqual({ code: "GVI", label: "GVI Corp" });

    const invalid = await validateFormSubmission(
      schema,
      { entity: "INVALID", sig: 123 },
      async () => null
    );
    expect(invalid.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("supports display-only heading fields and rejects submitted values for them", async () => {
    const schema = {
      sections: [
        {
          id: "plotting",
          title: "Plotting Details",
          fields: [
            {
              key: "budget_heading",
              label: "Estimated Budget (as needed)",
              type: "heading",
              content: "Fuel and meal estimates",
            },
            { key: "diesel", label: "Diesel/Gas", type: "number" },
          ],
        },
      ],
    };

    expect(validateFormSchema(schema, new Set())).toEqual([]);

    const invalidRefSchema = {
      sections: [
        {
          id: "plotting",
          title: "Plotting Details",
          fields: [
            { key: "budget_heading", label: "Estimated Budget", type: "heading" },
            {
              key: "diesel",
              label: "Diesel/Gas",
              type: "number",
              visibility: {
                mode: "show_when",
                match: "all",
                conditions: [{ field: "budget_heading", operator: "exists" }],
              },
            },
          ],
        },
      ],
    };
    expect(validateFormSchema(invalidRefSchema, new Set())).toContain(
      'Field "Diesel/Gas" visibility references an unavailable source field.',
    );

    const validSubmission = await validateFormSubmission(
      schema,
      { diesel: 1200 },
      async () => null,
    );
    expect(validSubmission.errors).toEqual([]);

    const rejectedSubmission = await validateFormSubmission(
      schema,
      { budget_heading: "should-fail", diesel: 1200 },
      async () => null,
    );
    expect(rejectedSubmission.errors).toContain(
      'Display-only field "budget_heading" cannot be submitted.',
    );
  });
});
