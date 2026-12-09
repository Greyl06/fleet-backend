import { describe, expect, it } from "vitest";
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

  it("rejects required fields hidden by rules without a default", () => {
    const invalid = structuredClone(validSchema);
    invalid.sections[0].fields[1].rules = [
      {
        when: { field: "department", operator: "exists" },
        show: false,
      },
    ];
    expect(validateFormSchema(invalid, new Set(["DEPARTMENTS"]))).toContain(
      'Required field "Project" is hidden by a rule and has no default.',
    );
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
            rules: [{ when: conditions[0], show: true }] }] },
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
            rules: [{ when: { field: "count", operator: "eq", value: 3 }, show: true }] }] },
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
