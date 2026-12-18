import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { ensureDatabaseAndTables } from "../src/db/migrate.js";
import { pool } from "../src/db/connection.js";
import { randomUUID } from "node:crypto";
import { db } from "../src/db/connection.js";
import {
  departments,
  lovItems,
  lovLists,
  users,
  formDefinitions,
  formVersions,
  formSubmissions,
  formSubmissionEvents,
  formVersionReadAccessRevisions,
  activityLogs,
} from "../src/db/schema.js";
import { eq, and, sql, inArray } from "drizzle-orm";
import { actionForRequest } from "../src/middleware/activity-audit.js";
import {
  csvCell,
  manilaDateBoundary,
  reportQuerySchema,
} from "../src/domain/reporting.js";

async function temporarilyAssignDepartmentApprover(
  code: string,
): Promise<() => Promise<void>> {
  const [departmentList] = await db
    .select({ id: lovLists.id })
    .from(lovLists)
    .where(eq(lovLists.code, "DEPARTMENTS"));
  const [department] = departmentList
    ? await db
        .select()
        .from(lovItems)
        .where(
          and(eq(lovItems.listId, departmentList.id), eq(lovItems.code, code)),
        )
    : [];
  const [administrator] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, "superadmin@hulma.com"));
  if (!department || !administrator)
    throw new Error("Department test setup is missing seeded records.");
  const previousApprovalUserId = department.approvalUserId;
  await db
    .update(lovItems)
    .set({ approvalUserId: administrator.id })
    .where(eq(lovItems.id, department.id));
  return async () => {
    await db
      .update(lovItems)
      .set({ approvalUserId: previousApprovalUserId })
      .where(eq(lovItems.id, department.id));
  };
}

async function publishRestrictedFixture(
  versionId: string,
  extra: Record<string, unknown> = {},
) {
  const [version] = await db
    .select()
    .from(formVersions)
    .where(eq(formVersions.id, versionId));
  const workflow = JSON.parse(version.workflowJson);
  return request(app)
    .post(`/api/forms/versions/${versionId}/publish`)
    .send({
      acknowledgeRestrictedStages: workflow.stages.map(
        (stage: { id: string }) => stage.id,
      ),
      ...extra,
    });
}

describe("Activity audit classification", () => {
  it("validates Manila calendar ranges and neutralizes spreadsheet formulas", () => {
    expect(reportQuerySchema.safeParse({ from: "2026-02-30" }).success).toBe(
      false,
    );
    expect(
      reportQuerySchema.safeParse({ from: "2026-10-13", to: "2026-10-12" })
        .success,
    ).toBe(false);
    expect(reportQuerySchema.safeParse({ pageSize: "101" }).success).toBe(
      false,
    );
    expect(manilaDateBoundary("2026-10-12").toISOString()).toBe(
      "2026-10-11T16:00:00.000Z",
    );
    expect(manilaDateBoundary("2026-10-12", true).toISOString()).toBe(
      "2026-10-12T16:00:00.000Z",
    );
    expect(csvCell(' =HYPERLINK("evil")')).toBe('"\' =HYPERLINK(""evil"")"');
    expect(csvCell('hello,"world"\nnext')).toBe('"hello,""world""\nnext"');
  });
  it("describes workflow transitions without including request payload values", () => {
    const path = "/api/forms/submissions/submission-id/transition";
    expect(
      actionForRequest("POST", path, {
        toStage: "cancelled",
        comment: "Private reason",
      }),
    ).toBe("Cancelled");
    expect(actionForRequest("POST", path, { toStage: "submitted" })).toBe(
      "Resubmitted",
    );
    expect(actionForRequest("POST", path, { toStage: "completed" })).toBe(
      "Completed",
    );
    expect(
      actionForRequest("POST", "/api/tsrf/request-id/endorse", {
        action: "reject",
      }),
    ).toBe("Rejected");
  });
});

describe("Fleet Backend API Integration Tests", () => {
  it("reports beyond 500 records with scoped privacy, evidence and audited CSV", async () => {
    const key = `REPORT_${randomUUID()}`;
    const [definition] = await db
      .insert(formDefinitions)
      .values({ key, name: "Reporting regression" })
      .returning();
    const schema = {
      sections: [
        {
          id: "main",
          fields: [
            {
              key: "public",
              label: "Public",
              type: "text",
              meta: { reportable: true },
            },
            {
              key: "hidden",
              label: "Hidden",
              type: "text",
              meta: { reportable: true },
            },
            {
              key: "phone",
              label: "Phone",
              type: "text",
              meta: { reportable: true, pii: true },
            },
            {
              key: "crew",
              label: "Crew",
              type: "repeater",
              meta: { reportable: true },
              rowFields: [
                {
                  key: "name",
                  label: "Name",
                  type: "text",
                  meta: { reportable: true, pii: true },
                },
                {
                  key: "role",
                  label: "Role",
                  type: "text",
                  meta: { reportable: true },
                },
              ],
            },
          ],
        },
      ],
    };
    const workflow = {
      stages: [
        {
          id: "submitted",
          fieldPermissions: {
            public: { department_requester: "read" },
            hidden: {
              admin: "hidden",
              auditor: "hidden",
              department_requester: "hidden",
            },
          },
        },
      ],
      transitions: [
        { from: "submitted", to: "completed", roles: ["fleet_team"] },
      ],
    };
    const [version] = await db
      .insert(formVersions)
      .values({
        formDefinitionId: definition.id,
        version: 1,
        schemaJson: JSON.stringify(schema),
        workflowJson: JSON.stringify(workflow),
        status: "published",
      })
      .returning();
    try {
      const created = await db
        .insert(formSubmissions)
        .values(
          Array.from({ length: 501 }, (_, index) => ({
            submissionNumber: `${key}-${index}`,
            formVersionId: version.id,
            stage: "submitted",
            status: "in_review" as const,
            createdById: index === 0 ? "report-owner" : "other-owner",
            createdByName: "Requestor",
            createdByRole: "department_requester",
            dataJson: JSON.stringify({
              public: "=SUM(1,2)",
              hidden: "hidden-secret",
              phone: "pii-secret",
              crew: [{ name: "passenger-secret", role: "Technician" }],
            }),
            labelSnapshotsJson: JSON.stringify({
              public: { code: "saved", label: "Historical Label" },
              hidden: { label: "hidden-label" },
            }),
            createdAt: new Date(
              index === 0 ? "2026-10-11T16:00:00Z" : "2026-10-12T15:59:59Z",
            ),
            isLate: index === 0,
          })),
        )
        .returning({ id: formSubmissions.id });
      await db
        .insert(formSubmissionEvents)
        .values({
          submissionId: created[0].id,
          toStage: "submitted",
          action: "submitted",
          actorId: "report-owner",
          actorName: "Requestor",
          actorRole: "department_requester",
          comment: "private-comment",
        });
      const filters = {
        formKey: key,
        from: "2026-10-12",
        to: "2026-10-12",
        pageSize: "100",
      };
      const report = await request(app)
        .get("/api/reports/submissions")
        .set("x-user-role", "auditor")
        .query(filters);
      expect(report.status).toBe(200);
      expect(report.body.meta.total).toBe(501);
      expect(report.body.rows).toHaveLength(100);
      expect(report.body.summary).toMatchObject({ pending: 501, late: 1 });
      expect(report.body.rows[0].data).toEqual({
        public: "=SUM(1,2)",
        crew: [{ role: "Technician" }],
      });
      expect(report.body.rows[0].labels).toEqual({
        public: "Historical Label",
      });
      const lastPage = await request(app)
        .get("/api/reports/submissions")
        .set("x-user-role", "auditor")
        .query({ ...filters, page: "6" });
      expect(lastPage.body.rows).toHaveLength(1);
      const owner = await request(app)
        .get("/api/reports/submissions")
        .set("x-user-role", "department_requester")
        .set("x-user-id", "report-owner")
        .query(filters);
      expect(owner.body.meta).toMatchObject({ total: 1, scope: "own" });
      expect(owner.body.rows[0].data).toEqual({ public: "=SUM(1,2)" });
      const events = await request(app)
        .get(`/api/reports/submissions/${created[0].id}/events`)
        .set("x-user-role", "auditor");
      expect(events.status).toBe(200);
      expect(events.body[0].action).toBe("submitted");
      expect(events.body[0].comment).toBeUndefined();
      const denied = await request(app)
        .get(`/api/reports/submissions/${created[0].id}/events`)
        .set("x-user-role", "department_requester")
        .set("x-user-id", "other-owner");
      expect(denied.status).toBe(404);
      const legacy = await request(app).get(
        `/api/forms/${key}/submissions/report`,
      );
      expect(JSON.stringify(legacy.body)).not.toContain("hidden-secret");
      const exported = await request(app)
        .post("/api/reports/submissions/export")
        .set("x-user-role", "auditor")
        .send(filters);
      expect(exported.status).toBe(200);
      expect(exported.type).toBe("text/csv");
      expect(exported.text.split("\r\n")).toHaveLength(503);
      expect(exported.text).not.toMatch(
        /hidden-secret|pii-secret|passenger-secret|private-comment/,
      );
      const audit = await request(app)
        .get("/api/reports/activity")
        .set("x-user-role", "auditor")
        .query({ module: "Reports", action: "Exported" });
      expect(audit.status).toBe(200);
      expect(audit.body.rows[0].action).toBe("Exported");
      expect(audit.body.rows[0].metadataJson).toBeUndefined();
      expect(
        (
          await request(app)
            .get("/api/reports/activity")
            .set("x-user-role", "finance")
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .get("/api/reports/submissions")
            .query({ from: "2026-02-30" })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(app)
            .post("/api/forms")
            .set("x-user-role", "auditor")
            .send({})
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .get("/api/reports/submissions")
            .set("x-user-role", "procurement")
        ).status,
      ).toBe(403);
      const afterRange = await request(app)
        .get("/api/reports/submissions")
        .query({ formKey: key, from: "2026-10-13", to: "2026-10-13" });
      expect(afterRange.body.meta.total).toBe(0);
      const signupOptions = await request(app).get("/api/auth/signup/options");
      expect(
        signupOptions.body.roles.some(
          (role: { key: string }) => role.key === "auditor",
        ),
      ).toBe(false);
      for (let batch = 0; batch < 10; batch += 1) {
        await db.insert(formSubmissions).values(
          Array.from({ length: 950 }, (_, index) => ({
            submissionNumber: `${key}-limit-${batch}-${index}`,
            formVersionId: version.id,
            stage: "submitted",
            dataJson: "{}",
            createdById: "limit-test",
            createdByName: "Limit Test",
            createdByRole: "department_requester",
            createdAt: new Date("2026-10-12T12:00:00Z"),
          })),
        );
      }
      const oversized = await request(app)
        .post("/api/reports/submissions/export")
        .set("x-user-role", "auditor")
        .send(filters);
      expect(oversized.status).toBe(422);
      expect(oversized.body.error).toContain("10,000");
    } finally {
      await db
        .delete(formSubmissionEvents)
        .where(
          sql`submission_id in (select id from form_submissions where form_version_id = ${version.id})`,
        );
      await db
        .delete(formSubmissions)
        .where(eq(formSubmissions.formVersionId, version.id));
      await db.delete(formVersions).where(eq(formVersions.id, version.id));
      await db
        .delete(formDefinitions)
        .where(eq(formDefinitions.id, definition.id));
    }
  }, 30000);

  beforeAll(async () => {
    await ensureDatabaseAndTables();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("exposes form workflow actions only to the assigned approver and enforces return reasons", async () => {
    const key = `ACTIONS_${randomUUID()}`;
    const [head] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, "superadmin@hulma.com"));
    const [definition] = await db
      .insert(formDefinitions)
      .values({ key, name: "Action regression" })
      .returning();
    const workflow = {
      initialStage: "submitted",
      stages: [
        {
          id: "submitted",
          label: "Submitted",
          statusCategory: "in_review",
          fieldPermissions: { project: { department_requester: "read" } },
        },
        {
          id: "endorsement",
          label: "Endorsement",
          statusCategory: "in_review",
        },
        { id: "returned", label: "Returned", statusCategory: "returned" },
      ],
      transitions: [
        { from: "submitted", to: "endorsement", roles: ["approver", "admin"] },
        { from: "submitted", to: "returned", roles: ["approver", "admin"] },
      ],
    };
    const [version] = await db
      .insert(formVersions)
      .values({
        formDefinitionId: definition.id,
        version: 1,
        status: "published",
        schemaJson: JSON.stringify({
          sections: [
            {
              id: "main",
              fields: [{ key: "project", label: "Project", type: "text" }],
            },
          ],
        }),
        workflowJson: JSON.stringify(workflow),
      })
      .returning();
    const [submission] = await db
      .insert(formSubmissions)
      .values({
        submissionNumber: key,
        formVersionId: version.id,
        stage: "submitted",
        status: "in_review",
        departmentHeadUserId: head.id,
        createdById: "action-owner",
        createdByName: "Requestor",
        createdByRole: "department_requester",
        dataJson: JSON.stringify({ project: "Saved request details" }),
        labelSnapshotsJson: "{}",
      })
      .returning();
    const path = `/api/forms/submissions/${submission.id}`;
    const assignedHeaders = { "x-user-role": "approver", "x-user-id": head.id };
    try {
      const assigned = await request(app).get(path).set(assignedHeaders);
      expect(assigned.status).toBe(200);
      expect(assigned.body.formSchema.version).toBe(1);
      expect(assigned.body.formSchema.status).toBe("published");
      expect(assigned.body.data.project).toBe("Saved request details");
      expect(assigned.body.availableTransitions).toEqual([
        {
          toStage: "endorsement",
          label: "Endorsement",
          statusCategory: "in_review",
          reasonRequired: false,
        },
        {
          toStage: "returned",
          label: "Returned",
          statusCategory: "returned",
          reasonRequired: true,
        },
      ]);
      const unassigned = await request(app)
        .get(path)
        .set({ "x-user-role": "approver", "x-user-id": "another-approver" });
      expect(unassigned.body.availableTransitions).toEqual([]);
      const registerPath = `/api/forms/${key}/submissions?assigned=me`;
      const mineForHead = await request(app).get(registerPath).set(assignedHeaders);
      expect(mineForHead.status).toBe(200);
      expect(mineForHead.body.rows.map((row: { id: string }) => row.id)).toEqual([
        submission.id,
      ]);
      expect(mineForHead.body.summary.awaitingMe).toBe(1);
      const mineForOther = await request(app)
        .get(registerPath)
        .set({ "x-user-role": "approver", "x-user-id": "another-approver" });
      expect(mineForOther.body.rows).toEqual([]);
      const forbidden = await request(app)
        .post(`${path}/transition`)
        .set({ "x-user-role": "approver", "x-user-id": "another-approver" })
        .send({ toStage: "endorsement" });
      expect(forbidden.status).toBe(403);
      const owner = await request(app)
        .get(path)
        .set({
          "x-user-role": "department_requester",
          "x-user-id": "action-owner",
        });
      expect(owner.body.availableTransitions).toEqual([]);
      expect(owner.body.data.project).toBe("Saved request details");
      const missingReason = await request(app)
        .post(`${path}/transition`)
        .set(assignedHeaders)
        .send({ toStage: "returned" });
      expect(missingReason.status).toBe(400);
      const returned = await request(app)
        .post(`${path}/transition`)
        .set(assignedHeaders)
        .send({ toStage: "returned", comment: "Please revise the schedule" });
      expect(returned.status).toBe(200);
      expect(returned.body.stage).toBe("returned");
      const finalDetail = await request(app).get(path).set(assignedHeaders);
      expect(finalDetail.body.availableTransitions).toEqual([]);
      const returnedForHead = await request(app)
        .get(`/api/forms/${key}/submissions?assigned=me`)
        .set(assignedHeaders);
      expect(returnedForHead.body.rows).toEqual([]);
      const returnedForOwner = await request(app)
        .get(`/api/forms/${key}/submissions?assigned=me`)
        .set({ "x-user-role": "department_requester", "x-user-id": "action-owner" });
      expect(returnedForOwner.body.rows.map((row: { id: string }) => row.id)).toEqual([
        submission.id,
      ]);
      const events = await request(app)
        .get(`${path}/events`)
        .set(assignedHeaders);
      expect(events.body.at(-1).comment).toBe("Please revise the schedule");
    } finally {
      await db
        .delete(formSubmissionEvents)
        .where(eq(formSubmissionEvents.submissionId, submission.id));
      await db
        .delete(formSubmissions)
        .where(eq(formSubmissions.id, submission.id));
      await db.delete(formVersions).where(eq(formVersions.id, version.id));
      await db
        .delete(formDefinitions)
        .where(eq(formDefinitions.id, definition.id));
    }
  });

  describe("GET /api/health", () => {
    it("corrects historical read access without changing records and scopes paginated registers", async () => {
      const key = `access_${randomUUID()}`;
      const [definition] = await db
        .insert(formDefinitions)
        .values({ key, name: "Historical access" })
        .returning();
      const [other] = await db
        .insert(formDefinitions)
        .values({ key: `other_${randomUUID()}`, name: "Other form" })
        .returning();
      const schema = {
        key,
        name: "Original name",
        sections: [
          {
            id: "main",
            fields: [
              {
                key: "project",
                type: "text",
                label: "Project",
                meta: { reportable: true },
              },
              {
                key: "crew",
                type: "repeater",
                label: "Crew",
                meta: { reportable: true },
                rowFields: [
                  {
                    key: "name",
                    type: "text",
                    label: "Name",
                    meta: { reportable: true },
                  },
                  { key: "internal", type: "text", label: "Internal" },
                ],
              },
            ],
          },
        ],
      };
      const workflow = {
        stages: [
          {
            id: "submitted",
            statusCategory: "in_review",
            fieldPermissions: {},
          },
          { id: "returned", statusCategory: "returned", fieldPermissions: {} },
        ],
        transitions: [],
      };
      const [version] = await db
        .insert(formVersions)
        .values({
          formDefinitionId: definition.id,
          version: 1,
          status: "archived",
          schemaJson: JSON.stringify(schema),
          workflowJson: JSON.stringify(workflow),
        })
        .returning();
      const [otherVersion] = await db
        .insert(formVersions)
        .values({
          formDefinitionId: other.id,
          version: 1,
          status: "published",
          schemaJson: JSON.stringify(schema),
          workflowJson: "{}",
        })
        .returning();
      const [currentVersion] = await db
        .insert(formVersions)
        .values({
          formDefinitionId: definition.id,
          version: 2,
          status: "published",
          schemaJson: JSON.stringify(schema),
          workflowJson: JSON.stringify(workflow),
        })
        .returning();
      const payload = JSON.stringify({
        project: "Saved project",
        crew: [{ name: "Passenger", internal: "private-secret" }],
      });
      const created = await db
        .insert(formSubmissions)
        .values(
          Array.from({ length: 102 }, (_, index) => ({
            submissionNumber: `${key}-${index}`,
            formVersionId: version.id,
            stage: "submitted",
            status: "in_review" as const,
            createdById: index === 101 ? "other-owner" : "history-owner",
            createdByName: "Owner",
            createdByRole: "department_requester",
            dataJson: payload,
            labelSnapshotsJson: "{}",
          })),
        )
        .returning();
      const owner = {
        "x-user-role": "department_requester",
        "x-user-id": "history-owner",
      };
      const path = `/api/forms/submissions/${created[0].id}`;
      const policyPath = `/api/forms/versions/${version.id}/read-access`;
      try {
        const before = await request(app).get(path).set(owner);
        const stale = await request(app)
          .post(`/api/forms/${key}/submissions`)
          .set(owner)
          .send({
            expectedFormVersionId: version.id,
            data: { project: "Uncommitted" },
          });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe("FORM_VERSION_CHANGED");
        const [noStaleRows] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(formSubmissions)
          .where(eq(formSubmissions.formVersionId, currentVersion.id));
        expect(noStaleRows.total).toBe(0);
        expect(before.body.visibility).toBe("restricted");
        expect(before.body.data).toEqual({});
        expect((await request(app).get(policyPath).set(owner)).status).toBe(
          403,
        );
        const bad = await request(app)
          .put(policyPath)
          .send({
            expectedRevision: 0,
            reason: "Bad parent",
            readGrants: { submitted: { department_requester: ["crew.name"] } },
          });
        expect(bad.status).toBe(422);
        const grant = {
          expectedRevision: 0,
          reason: "Restore approved request fields",
          readGrants: {
            submitted: {
              department_requester: ["project", "crew", "crew.name"],
            },
          },
        };
        const applied = await request(app).put(policyPath).send(grant);
        expect(applied.status).toBe(200);
        expect(applied.body.revision).toBe(1);
        expect((await request(app).put(policyPath).send(grant)).status).toBe(
          409,
        );
        const visible = await request(app).get(path).set(owner);
        expect(visible.body.data).toEqual({
          project: "Saved project",
          crew: [{ name: "Passenger" }],
        });
        expect(visible.body.fieldAccess.project).toBe("read");
        expect(visible.body.visibility).toBe("partially_restricted");
        expect(
          (
            await request(app)
              .get(`/api/forms/submissions/${created[101].id}`)
              .set(owner)
          ).status,
        ).toBe(404);
        expect(
          (
            await request(app)
              .get(path)
              .query({ formKey: other.key })
              .set(owner)
          ).status,
        ).toBe(404);
        const register = await request(app)
          .get(`/api/forms/${key}/submissions`)
          .set(owner)
          .query({ page: 2, pageSize: 10, formVersionId: version.id });
        expect(register.status).toBe(200);
        expect(register.body.meta.total).toBe(101);
        expect(register.body.rows).toHaveLength(10);
        expect(register.body.rows[0]).toMatchObject({
          formKey: key,
          formName: "Original name",
          version: 1,
          versionStatus: "archived",
        });
        expect(register.body.rows[0].data.crew).toEqual([
          { name: "Passenger" },
        ]);
        expect(
          (
            await request(app)
              .get(`/api/forms/${key}/submissions`)
              .set(owner)
              .query({ formVersionId: otherVersion.id })
          ).status,
        ).toBe(404);
        const hiddenSearch = await request(app)
          .get(`/api/forms/${key}/submissions`)
          .set(owner)
          .query({ search: "private-secret" });
        expect(hiddenSearch.body.meta.total).toBe(0);
        const report = await request(app)
          .get("/api/reports/submissions")
          .set(owner)
          .query({ formKey: key });
        expect(report.body.rows[0].data).toEqual({
          project: "Saved project",
          crew: [{ name: "Passenger" }],
        });
        await db
          .update(formSubmissions)
          .set({ stage: "returned", status: "returned" })
          .where(eq(formSubmissions.id, created[0].id));
        expect((await request(app).get(path).set(owner)).body.visibility).toBe(
          "restricted",
        );
        const returnedGrant = await request(app)
          .put(policyPath)
          .send({
            expectedRevision: 1,
            reason: "Read-only returned-stage correction",
            readGrants: { returned: { department_requester: ["project"] } },
          });
        expect(returnedGrant.body.revision).toBe(2);
        expect(
          (await request(app).get(path).set(owner)).body.fieldAccess.project,
        ).toBe("read");
        expect(
          (
            await request(app)
              .patch(`${path}/data`)
              .set(owner)
              .send({ data: { project: "Unauthorized edit" } })
          ).status,
        ).toBe(403);
        const revoked = await request(app)
          .put(policyPath)
          .send({
            expectedRevision: 2,
            reason: "Revoke supplementary access",
            readGrants: {},
          });
        expect(revoked.body.revision).toBe(3);
        expect(
          (await request(app).get(`${policyPath}/history`)).body,
        ).toHaveLength(3);
        expect(
          (
            await request(app)
              .get(`/api/forms/submissions/${created[1].id}`)
              .set(owner)
          ).body.data,
        ).toEqual({});
        const [unchangedVersion] = await db
          .select()
          .from(formVersions)
          .where(eq(formVersions.id, version.id));
        const [unchangedSubmission] = await db
          .select()
          .from(formSubmissions)
          .where(eq(formSubmissions.id, created[1].id));
        expect(unchangedVersion.workflowJson).toBe(version.workflowJson);
        expect(unchangedVersion.schemaJson).toBe(version.schemaJson);
        expect(unchangedSubmission.dataJson).toBe(payload);
      } finally {
        await db
          .delete(formVersionReadAccessRevisions)
          .where(eq(formVersionReadAccessRevisions.formVersionId, version.id));
        await db
          .delete(formSubmissions)
          .where(eq(formSubmissions.formVersionId, version.id));
        await db
          .delete(formVersions)
          .where(
            inArray(formVersions.id, [
              version.id,
              otherVersion.id,
              currentVersion.id,
            ]),
          );
        await db
          .delete(formDefinitions)
          .where(inArray(formDefinitions.id, [definition.id, other.id]));
        await db
          .delete(activityLogs)
          .where(
            sql`${activityLogs.metadataJson}::jsonb ->> 'formVersionId' = ${version.id}`,
          );
      }
    });
    it("should return health status", async () => {
      const res = await request(app).get("/api/health");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
    });
  });

  describe("Generic LOV Engine", () => {
    it("should expose seeded lists and soft-deactivate items", async () => {
      const listsRes = await request(app)
        .get("/api/lov/lists")
        .set("x-user-role", "department_requester");
      expect(listsRes.status).toBe(200);
      expect(
        listsRes.body.some(
          (list: { code: string }) => list.code === "DEPARTMENTS",
        ),
      ).toBe(true);
      expect(
        listsRes.body.some(
          (list: { code: string }) => list.code === "ENTITIES",
        ),
      ).toBe(true);
      const entityItemsRes = await request(app).get(
        "/api/lov/lists/ENTITIES/items?status=active",
      );
      expect(
        entityItemsRes.body.map((item: { code: string }) => item.code),
      ).toEqual(expect.arrayContaining(["GVE", "HULMA"]));

      const futureCode = `FUTURE_${Date.now()}`;
      const futureItem = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: futureCode,
          label: "Future Department",
          effectiveFrom: new Date(Date.now() + 86_400_000).toISOString(),
          attrs: { head: "Future Head" },
        });
      expect(futureItem.status).toBe(201);
      const activeItems = await request(app).get(
        "/api/lov/lists/DEPARTMENTS/items?status=active",
      );
      expect(
        activeItems.body.some(
          (item: { code: string }) => item.code === futureCode,
        ),
      ).toBe(false);
      const catalogItems = await request(app).get(
        "/api/lov/lists/DEPARTMENTS/items",
      );
      expect(
        catalogItems.body.some(
          (item: { code: string }) => item.code === futureCode,
        ),
      ).toBe(true);
      const legacyFutureDepartmentRequest = await request(app)
        .post("/api/tsrf")
        .set("x-user-role", "department_requester")
        .send({
          department: futureCode,
          projectName: "Future department test",
          origin: "Origin",
          destination: "Destination",
          departureDate: "2026-10-07T08:00:00.000Z",
          callTime: "08:00",
          submissionDate: "2026-01-01T00:00:00.000Z",
        });
      expect(legacyFutureDepartmentRequest.status).toBe(400);

      const deniedWrite = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .set("x-user-role", "department_requester")
        .send({ code: "DENIED", label: "Denied" });
      expect(deniedWrite.status).toBe(403);

      const unknownAttribute = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: `INVALID_ATTR_${Date.now()}`,
          label: "Invalid Attribute Department",
          attrs: { unconfigured: "value" },
        });
      expect(unknownAttribute.status).toBe(400);

      const wrongAttributeType = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: `INVALID_TYPE_${Date.now()}`,
          label: "Invalid Type Department",
          attrs: { head: 42 },
        });
      expect(wrongAttributeType.status).toBe(400);

      const hierarchyNotSupported = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: `INVALID_PARENT_${Date.now()}`,
          label: "Invalid Parent Department",
          parentId: "00000000-0000-4000-8000-000000000001",
          attrs: { head: "Test Head" },
        });
      expect(hierarchyNotSupported.status).toBe(400);

      const invalidEffectiveRange = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: `INVALID_DATES_${Date.now()}`,
          label: "Invalid Dates Department",
          effectiveFrom: "2026-12-01T00:00:00.000Z",
          effectiveTo: "2026-11-01T00:00:00.000Z",
          attrs: { head: "Test Head" },
        });
      expect(invalidEffectiveRange.status).toBe(400);

      const invalidVehicleCategory = await request(app)
        .post("/api/lov/lists/VEHICLE_TYPES/items")
        .send({
          code: `INVALID_CATEGORY_${Date.now()}`,
          label: "Invalid Vehicle Category",
          attrs: { category: "unknown", pms_interval_km: 5000 },
        });
      expect(invalidVehicleCategory.status).toBe(400);

      const missingRequiredVehicleAttribute = await request(app)
        .post("/api/lov/lists/VEHICLE_TYPES/items")
        .send({
          code: `MISSING_CATEGORY_${Date.now()}`,
          label: "Missing Vehicle Category",
          attrs: { pms_interval_km: 5000 },
        });
      expect(missingRequiredVehicleAttribute.status).toBe(400);

      const hierarchyCode = `HIERARCHY_${Date.now()}`;
      const hierarchyList = await request(app).post("/api/lov/lists").send({
        code: hierarchyCode,
        name: "Test Hierarchy",
        supportsHierarchy: true,
      });
      expect(hierarchyList.status).toBe(201);
      const rootItem = await request(app)
        .post(`/api/lov/lists/${hierarchyCode}/items`)
        .send({ code: "ROOT", label: "Root" });
      expect(rootItem.status).toBe(201);
      const childItem = await request(app)
        .post(`/api/lov/lists/${hierarchyCode}/items`)
        .send({ code: "CHILD", label: "Child", parentId: rootItem.body.id });
      expect(childItem.status).toBe(201);
      const hierarchyCycle = await request(app)
        .put(`/api/lov/items/${rootItem.body.id}`)
        .send({ parentId: childItem.body.id });
      expect(hierarchyCycle.status).toBe(400);

      const attributeKey = `test_attr_${Date.now()}`;
      const attributeRes = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/attributes")
        .send({ key: attributeKey, label: "Test Attribute", type: "text" });
      expect(attributeRes.status).toBe(201);
      expect(attributeRes.body.key).toBe(attributeKey);

      const attributesRes = await request(app).get(
        "/api/lov/lists/DEPARTMENTS/attributes",
      );
      expect(
        attributesRes.body.some(
          (attribute: { key: string }) => attribute.key === attributeKey,
        ),
      ).toBe(true);
      const deleteAttributeRes = await request(app).delete(
        `/api/lov/attributes/${attributeRes.body.id}`,
      );
      expect(deleteAttributeRes.status).toBe(200);

      const itemRes = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: `TEST_${Date.now()}`,
          label: "Test Department",
          attrs: { head: "Test Head" },
        });
      expect(itemRes.status).toBe(201);
      expect(itemRes.body.attrs.head).toBe("Test Head");

      const invalidItemUpdate = await request(app)
        .put(`/api/lov/items/${itemRes.body.id}`)
        .send({ attrs: { unconfigured: "value" } });
      expect(invalidItemUpdate.status).toBe(400);

      const validItemUpdate = await request(app)
        .put(`/api/lov/items/${itemRes.body.id}`)
        .send({ label: "Updated Test Department" });
      expect(validItemUpdate.status).toBe(200);
      expect(validItemUpdate.body.attrs.head).toBe("Test Head");

      const deactivateRes = await request(app).delete(
        `/api/lov/items/${itemRes.body.id}`,
      );
      expect(deactivateRes.status).toBe(200);
      expect(deactivateRes.body.status).toBe("inactive");
    });

    it("imports LOV items atomically with upsert-by-code behavior", async () => {
      const listCode = `IMPORT_${Date.now()}`;
      const list = await request(app)
        .post("/api/lov/lists")
        .set("x-user-role", "admin")
        .send({ code: listCode, name: "Import Test List" });
      expect(list.status).toBe(201);
      const attribute = await request(app)
        .post(`/api/lov/lists/${listCode}/attributes`)
        .set("x-user-role", "admin")
        .send({ key: "note", label: "Note", type: "text" });
      expect(attribute.status).toBe(201);

      const firstCode = `ITEM_${Date.now()}`;
      const importPath = `/api/lov/lists/${listCode}/items/import`;
      const createRes = await request(app)
        .post(importPath)
        .set("x-user-role", "admin")
        .send({
          items: [
            {
              code: firstCode,
              label: "Initial",
              status: "active",
              attrs: { note: "Keep this value" },
            },
          ],
        });
      expect(createRes.status).toBe(200);
      expect(createRes.body.imported).toBe(1);

      const upsertRes = await request(app)
        .post(importPath)
        .set("x-user-role", "admin")
        .send({
          items: [
            {
              code: firstCode,
              label: "Updated",
              status: "inactive",
              attrs: {},
            },
          ],
        });
      expect(upsertRes.status).toBe(200);
      expect(upsertRes.body.items[0]).toMatchObject({
        code: firstCode,
        label: "Updated",
        status: "inactive",
        attrs: { note: "Keep this value" },
      });

      const rollbackCode = `ROLLBACK_${Date.now()}`;
      const invalidBatch = await request(app)
        .post("/api/lov/lists/VEHICLE_TYPES/items/import")
        .set("x-user-role", "admin")
        .send({
          items: [
            {
              code: rollbackCode,
              label: "Must Roll Back",
              status: "active",
              attrs: { category: "light", pms_interval_km: 5000 },
            },
            {
              code: `INVALID_${Date.now()}`,
              label: "Invalid",
              status: "active",
              attrs: { category: "not-a-category", pms_interval_km: 5000 },
            },
          ],
        });
      expect(invalidBatch.status).toBe(400);
      const catalog = await request(app).get(
        `/api/lov/lists/VEHICLE_TYPES/items?q=${rollbackCode}`,
      );
      expect(catalog.body).toHaveLength(0);

      const duplicateBatch = await request(app)
        .post(importPath)
        .set("x-user-role", "admin")
        .send({
          items: [
            { code: "DUPLICATE", label: "One", status: "active", attrs: {} },
            { code: "DUPLICATE", label: "Two", status: "active", attrs: {} },
          ],
        });
      expect(duplicateBatch.status).toBe(400);

      const denied = await request(app)
        .post(importPath)
        .set("x-user-role", "department_requester")
        .send({
          items: [
            { code: "DENIED", label: "Denied", status: "active", attrs: {} },
          ],
        });
      expect(denied.status).toBe(403);
    });

    it("backfills inactive legacy catalog rows without duplicating on startup", async () => {
      const code = `INACTIVE_BACKFILL_${Date.now()}`;
      await db.insert(departments).values({
        code,
        name: "Inactive Backfill Department",
        head: "Historical Head",
        isActive: false,
      });

      await ensureDatabaseAndTables();
      const [departmentList] = await db
        .select({ id: lovLists.id })
        .from(lovLists)
        .where(eq(lovLists.code, "DEPARTMENTS"));
      const backfilledItems = await db
        .select()
        .from(lovItems)
        .where(
          and(eq(lovItems.listId, departmentList.id), eq(lovItems.code, code)),
        );
      expect(backfilledItems).toHaveLength(1);
      expect(backfilledItems[0]).toMatchObject({
        label: "Inactive Backfill Department",
        status: "inactive",
      });
      expect(JSON.parse(backfilledItems[0].attrsJson)).toEqual({
        head: "Historical Head",
      });

      await db
        .update(lovItems)
        .set({ label: "Canonical LOV Edit" })
        .where(eq(lovItems.id, backfilledItems[0].id));
      await db
        .update(departments)
        .set({ name: "Stale Legacy Label" })
        .where(eq(departments.code, code));
      await ensureDatabaseAndTables();
      const repeatedItems = await db
        .select()
        .from(lovItems)
        .where(
          and(eq(lovItems.listId, departmentList.id), eq(lovItems.code, code)),
        );
      expect(repeatedItems).toHaveLength(1);
      expect(repeatedItems[0].status).toBe("inactive");
      expect(repeatedItems[0].label).toBe("Canonical LOV Edit");
    });

    it("keeps legacy reference-data routes mapped to canonical LOV items", async () => {
      const departmentCode = `LEGACY_DEPT_${Date.now()}`;
      const department = await request(app)
        .post("/api/reference-data/departments")
        .set("x-user-role", "admin")
        .send({
          code: departmentCode,
          name: "Legacy Department",
          head: "Dept Head",
        });
      expect(department.status).toBe(201);
      expect(department.body).toMatchObject({
        code: departmentCode,
        name: "Legacy Department",
        head: "Dept Head",
        isActive: true,
      });
      const departmentLov = await request(app).get(
        `/api/lov/lists/DEPARTMENTS/items?q=${departmentCode}`,
      );
      expect(departmentLov.body[0]).toMatchObject({
        code: departmentCode,
        label: "Legacy Department",
        attrs: { head: "Dept Head" },
      });

      const updatedDepartment = await request(app)
        .put(`/api/reference-data/departments/${department.body.id}`)
        .set("x-user-role", "admin")
        .send({ head: "Updated Head" });
      expect(updatedDepartment.status).toBe(200);
      const departmentList = await request(app).get(
        `/api/lov/lists/DEPARTMENTS/items?q=${departmentCode}`,
      );
      expect(departmentList.body[0].attrs.head).toBe("Updated Head");

      const vehicleCode = `LEGACY_VEHICLE_${Date.now()}`;
      const vehicle = await request(app)
        .post("/api/reference-data/vehicle-types")
        .set("x-user-role", "admin")
        .send({
          code: vehicleCode,
          label: "Legacy Vehicle",
          category: "heavy",
          pmsIntervalKm: 7500,
        });
      expect(vehicle.status).toBe(201);
      const vehicleLov = await request(app).get(
        `/api/lov/lists/VEHICLE_TYPES/items?q=${vehicleCode}`,
      );
      expect(vehicleLov.body[0].attrs).toMatchObject({
        category: "heavy",
        pms_interval_km: 7500,
      });

      const categoryCode = `LEGACY_MAINT_${Date.now()}`;
      const category = await request(app)
        .post("/api/reference-data/maintenance-categories")
        .set("x-user-role", "admin")
        .send({
          code: categoryCode,
          name: "Legacy Maintenance",
          description: "Legacy detail",
        });
      expect(category.status).toBe(201);
      const categoryLov = await request(app).get(
        `/api/lov/lists/MAINTENANCE_CATEGORIES/items?q=${categoryCode}`,
      );
      expect(categoryLov.body[0].attrs.description).toBe("Legacy detail");

      const vendorName = `Legacy Vendor ${Date.now()}`;
      const vendor = await request(app)
        .post("/api/reference-data/vendors")
        .set("x-user-role", "admin")
        .send({ name: vendorName, phone: "123", specialization: "Service" });
      expect(vendor.status).toBe(201);
      const vendorCode = vendorName.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
      const vendorLov = await request(app).get(
        `/api/lov/lists/VENDORS/items?q=${vendorCode}`,
      );
      expect(vendorLov.body[0].attrs).toMatchObject({
        phone: "123",
        specialization: "Service",
      });

      const deactivated = await request(app)
        .delete(`/api/reference-data/departments/${department.body.id}`)
        .set("x-user-role", "admin");
      expect(deactivated.status).toBe(200);
      const activeDepartments = await request(app).get(
        `/api/lov/lists/DEPARTMENTS/items?status=active&q=${departmentCode}`,
      );
      expect(activeDepartments.body).toHaveLength(0);
      const historicalDepartment = await request(app).get(
        `/api/lov/lists/DEPARTMENTS/items?q=${departmentCode}`,
      );
      expect(historicalDepartment.body[0].status).toBe("inactive");
    });
  });

  describe("Role management authorization", () => {
    it("should keep role policy writes admin-only and disabled until wired", async () => {
      const mutations = () => [
        request(app).post("/api/roles").send({ key: "test", label: "Test" }),
        request(app).put("/api/roles/test-role").send({ label: "Test" }),
        request(app).delete("/api/roles/test-role"),
        request(app)
          .post("/api/roles/permissions")
          .send({ key: "test:permission", label: "Test" }),
        request(app)
          .put("/api/roles/permissions/test:permission")
          .send({ label: "Test" }),
        request(app).delete("/api/roles/permissions/test:permission"),
      ];

      const responses = await Promise.all(
        mutations().map((mutation) =>
          mutation.set("x-user-role", "department_requester"),
        ),
      );

      expect(responses.map((response) => response.status)).toEqual(
        Array(6).fill(403),
      );

      const adminResponses = await Promise.all(
        mutations().map((mutation) => mutation.set("x-user-role", "admin")),
      );
      expect(adminResponses.map((response) => response.status)).toEqual(
        Array(6).fill(409),
      );
    });
  });

  describe("Legacy reference data authorization", () => {
    it("should deny non-admin reference data mutations", async () => {
      const responses = await Promise.all([
        request(app)
          .post("/api/reference-data/vendors")
          .set("x-user-role", "department_requester")
          .send({ name: "Denied Vendor" }),
        request(app)
          .put("/api/reference-data/vendors/test-id")
          .set("x-user-role", "department_requester")
          .send({ name: "Denied Vendor" }),
        request(app)
          .delete("/api/reference-data/vendors/test-id")
          .set("x-user-role", "department_requester"),
      ]);
      expect(responses.map((response) => response.status)).toEqual([
        403, 403, 403,
      ]);
    });
  });

  describe("Versioned Form Definitions", () => {
    it("enforces section stage ceilings and conditional editability on returned edits", async () => {
      const key = `engine-${randomUUID()}`;
      const schema = {
        key, name: "Engine access", version: 1, status: "draft", sections: [
          { id: "input", title: "Input", fields: [
            { id: "locked", key: "locked", type: "checkbox", label: "Locked", section: "input" },
            { id: "note", key: "note", type: "text", label: "Note", section: "input",
              editableWhen: { match: "all", conditions: [{ field: "locked", operator: "equals", value: false }] } },
          ] },
          { id: "details", title: "Details", fields: [
            { id: "purpose", key: "purpose", type: "text", label: "Purpose", section: "details", required: true },
          ] },
        ],
      };
      const permissions = {
        locked: { department_requester: "edit" }, note: { department_requester: "edit" },
        purpose: { department_requester: "edit" }, "@section:details": { department_requester: "hidden" },
      };
      const workflow = {
        initialStage: "submitted", stages: [
          { id: "submitted", label: "Submitted", statusCategory: "in_review", fieldPermissions: permissions },
          { id: "returned", label: "Returned", statusCategory: "returned", fieldPermissions: permissions },
        ],
        transitions: [{ from: "submitted", to: "returned", roles: ["admin"], reasonRequired: true }],
      };
      const created = await request(app).post("/api/forms").send({ key, name: schema.name, schema, workflow });
      expect(created.status).toBe(201);
      expect((await publishRestrictedFixture(created.body.version.id)).status).toBe(200);
      const headers = { "x-user-role": "department_requester", "x-user-id": `owner-${key}` };
      const submitted = await request(app).post(`/api/forms/${key}/submissions`).set(headers)
        .send({ data: { locked: true } });
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
      const path = `/api/forms/submissions/${submitted.body.id}`;
      expect((await request(app).post(`${path}/transition`).send({ toStage: "returned", comment: "Correct values" })).status).toBe(200);
      const hidden = await request(app).patch(`${path}/data`).set(headers).send({ data: { purpose: "tamper" } });
      expect(hidden.status).toBe(403);
      const disabled = await request(app).patch(`${path}/data`).set(headers).send({ data: { note: "tamper" } });
      expect(disabled.status).toBe(422);
      expect(disabled.body.details).toContain('Read-only field "note" cannot be changed.');
      const allowed = await request(app).patch(`${path}/data`).set(headers)
        .send({ data: { locked: false, note: "Allowed" } });
      expect(allowed.status).toBe(200);
      const detail = await request(app).get(path).set(headers);
      expect(detail.body.fieldAccess).not.toHaveProperty("purpose");
      expect(detail.body.data.note).toBe("Allowed");
    });
    it("rejects requestor-submitted values for fields hidden at the initial stage", async () => {
      const key = `hidden-field-${Date.now()}`;
      const createRes = await request(app)
        .post("/api/forms")
        .send({
          key,
          name: "Hidden Field Form",
          schema: {
            key,
            name: "Hidden Field Form",
            version: 1,
            status: "draft",
            sections: [
              {
                id: "trip",
                title: "Trip",
                fields: [
                  {
                    id: "ending-km",
                    key: "endingKm",
                    type: "number",
                    label: "Ending Odometer (km)",
                    section: "trip",
                  },
                ],
              },
            ],
          },
          workflow: {
            initialStage: "submitted",
            stages: [
              {
                id: "submitted",
                label: "Submitted",
                statusCategory: "in_review",
                fieldPermissions: {
                  endingKm: { department_requester: "hidden" },
                },
              },
            ],
            transitions: [],
            cutoff: {
              time: "23:59",
              timezone: "Asia/Manila",
              latePolicy: "flag",
            },
          },
        });
      expect(createRes.status).toBe(201);
      const publishRes = await publishRestrictedFixture(
        createRes.body.version.id,
      );
      expect(publishRes.status).toBe(200);

      const submission = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({ data: { endingKm: 999999 } });
      expect(submission.status).toBe(422);
      expect(submission.body.details).toContain(
        'Hidden field "endingKm" cannot be submitted.',
      );
    });

    it("updates the assigned vehicle odometer only when dynamic TSRFs complete", async () => {
      const key = `odometer-form-${Date.now()}`;
      const vehicle = await request(app)
        .post("/api/vehicles")
        .send({
          plateNumber: `ODOMETER-${Date.now()}`,
          model: "Odometer Test Vehicle",
          currentKm: 1000,
          lastPmsKm: 0,
          pmsIntervalKm: 5000,
        });
      expect(vehicle.status).toBe(201);

      const createRes = await request(app)
        .post("/api/forms")
        .send({
          key,
          name: "Odometer Form",
          schema: {
            key,
            name: "Odometer Form",
            version: 1,
            status: "draft",
            sections: [
              {
                id: "trip",
                title: "Trip",
                fields: [
                  {
                    id: "assigned-vehicle",
                    key: "assignedVehicleId",
                    type: "entity_lookup",
                    label: "Fleet Vehicle",
                    section: "trip",
                    required: true,
                    dataSource: {
                      kind: "entity",
                      entity: "vehicles",
                      valueField: "id",
                      labelField: "plateNumber",
                    },
                  },
                  {
                    id: "ending-km",
                    key: "endingKm",
                    type: "number",
                    label: "Ending Odometer (km)",
                    section: "trip",
                    required: true,
                  },
                ],
              },
            ],
          },
          workflow: {
            initialStage: "in_progress",
            stages: [
              {
                id: "in_progress",
                label: "In Progress",
                statusCategory: "in_progress",
                fieldPermissions: { endingKm: { fleet_team: "edit" } },
              },
              {
                id: "completed",
                label: "Completed",
                statusCategory: "completed",
              },
            ],
            transitions: [
              {
                from: "in_progress",
                to: "completed",
                roles: ["fleet_team"],
                requiredFields: ["endingKm"],
              },
            ],
            cutoff: {
              time: "23:59",
              timezone: "Asia/Manila",
              latePolicy: "flag",
            },
          },
        });
      expect(createRes.status).toBe(201);
      const publishRes = await publishRestrictedFixture(
        createRes.body.version.id,
      );
      expect(publishRes.status).toBe(200);

      const submission = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({ data: { assignedVehicleId: vehicle.body.id, endingKm: 5200 } });
      expect(submission.status).toBe(201);
      const completed = await request(app)
        .post(`/api/forms/submissions/${submission.body.id}/transition`)
        .set("x-user-role", "fleet_team")
        .send({ toStage: "completed" });
      expect(completed.status).toBe(200);

      const vehicleList = await request(app)
        .get("/api/vehicles")
        .set("x-user-role", "fleet_team");
      expect(
        vehicleList.body.find(
          (item: { id: string }) => item.id === vehicle.body.id,
        ),
      ).toMatchObject({ currentKm: 5200, status: "pms_due" });

      const lowerVehicle = await request(app)
        .post("/api/vehicles")
        .send({
          plateNumber: `ODOMETER-LOW-${Date.now()}`,
          model: "Lower Reading Test Vehicle",
          currentKm: 1200,
          lastPmsKm: 0,
          pmsIntervalKm: 5000,
        });
      expect(lowerVehicle.status).toBe(201);
      const lowerSubmission = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({
          data: { assignedVehicleId: lowerVehicle.body.id, endingKm: 1100 },
        });
      expect(lowerSubmission.status).toBe(201);
      const rejectedDecrease = await request(app)
        .post(`/api/forms/submissions/${lowerSubmission.body.id}/transition`)
        .set("x-user-role", "fleet_team")
        .send({ toStage: "completed" });
      expect(rejectedDecrease.status).toBe(422);
      const vehicleAfterRejectedDecrease = await request(app)
        .get("/api/vehicles")
        .set("x-user-role", "fleet_team");
      expect(
        vehicleAfterRejectedDecrease.body.find(
          (item: { id: string }) => item.id === lowerVehicle.body.id,
        ),
      ).toMatchObject({ currentKm: 1200, status: "active" });
    });

    it("routes late dynamic submissions to the configured exception stage", async () => {
      const key = `late-form-${Date.now()}`;
      const createRes = await request(app)
        .post("/api/forms")
        .send({
          key,
          name: "Late Submission Form",
          schema: {
            key,
            name: "Late Submission Form",
            version: 1,
            status: "draft",
            sections: [
              {
                id: "request",
                title: "Request",
                fields: [
                  {
                    id: "project",
                    key: "project",
                    type: "text",
                    label: "Project",
                    section: "request",
                    required: true,
                  },
                ],
              },
            ],
          },
          workflow: {
            initialStage: "submitted",
            stages: [
              {
                id: "submitted",
                label: "Submitted",
                statusCategory: "in_review",
              },
              {
                id: "exception_review",
                label: "Exception Review",
                statusCategory: "in_review",
              },
            ],
            transitions: [],
            cutoff: {
              time: "00:00",
              timezone: "Asia/Manila",
              latePolicy: "flag_and_exception_approval",
              exceptionStage: "exception_review",
            },
          },
        });
      expect(createRes.status).toBe(201);
      const publishRes = await publishRestrictedFixture(
        createRes.body.version.id,
      );
      expect(publishRes.status).toBe(200);

      const submitRes = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({ data: { project: "Late project" } });
      expect(submitRes.status).toBe(201);
      expect(submitRes.body).toMatchObject({
        stage: "exception_review",
        status: "in_review",
        isLate: true,
      });
      expect(submitRes.body.cutoffReason).toContain("Asia/Manila");
      const events = await request(app).get(
        `/api/forms/submissions/${submitRes.body.id}/events`,
      );
      expect(events.status).toBe(200);
      expect(events.body[0]).toMatchObject({
        fromStage: null,
        toStage: "exception_review",
        action: "submitted_after_cutoff",
      });
    });

    it("records form and workflow changes in Activity History without storing payloads", async () => {
      const key = `audited-form-${randomUUID()}`;
      const actorId = randomUUID();
      const actorName = `Form Auditor ${randomUUID()}`;
      const headers = {
        "x-user-role": "admin",
        "x-user-id": actorId,
        "x-user-name": actorName,
      };
      const schema = {
        key,
        name: "Audited TSRF Form",
        version: 1,
        status: "draft",
        sections: [
          {
            id: "request",
            title: "Request",
            fields: [
              {
                id: "project",
                key: "project",
                type: "text",
                label: "Project",
                section: "request",
              },
            ],
          },
        ],
      };
      const workflow = {
        initialStage: "submitted",
        stages: [
          { id: "submitted", label: "Submitted", statusCategory: "in_review" },
        ],
        transitions: [],
      };
      const created = await request(app)
        .post("/api/forms")
        .set(headers)
        .send({ key, name: schema.name, schema, workflow });
      expect(created.status).toBe(201);

      const updatedWorkflow = {
        ...workflow,
        stages: [
          {
            ...workflow.stages[0],
            fieldPermissions: { project: { department_requester: "edit" } },
          },
        ],
      };
      const updated = await request(app)
        .put(`/api/forms/versions/${created.body.version.id}`)
        .set(headers)
        .send({ schema, workflow: updatedWorkflow });
      expect(updated.status).toBe(200);

      const published = await request(app)
        .post(`/api/forms/versions/${created.body.version.id}/publish`)
        .set(headers);
      expect(published.status).toBe(200);

      const logs = await request(app)
        .get("/api/activity-logs?module=Form Builder")
        .set(headers);
      expect(logs.status).toBe(200);
      const formLogs = logs.body
        .filter((entry: { userName: string }) => entry.userName === actorName)
        .map(
          (entry: {
            action: string;
            description: string;
            metadataJson: string;
          }) => ({
            ...entry,
            metadata: JSON.parse(entry.metadataJson) as Record<string, unknown>,
          }),
        );

      expect(formLogs).toHaveLength(3);
      expect(
        formLogs.map(
          (entry: { metadata: Record<string, unknown> }) =>
            entry.metadata.operation,
        ),
      ).toEqual(
        expect.arrayContaining([
          "form_definition_created",
          "form_draft_updated",
          "form_version_published",
        ]),
      );
      const workflowEdit = formLogs.find(
        (entry: { metadata: Record<string, unknown> }) =>
          entry.metadata.operation === "form_draft_updated",
      );
      expect(workflowEdit?.description).toContain("workflow");
      expect(workflowEdit?.metadata).toMatchObject({
        formKey: key,
        formVersion: 1,
      });
      expect(workflowEdit?.metadata).not.toHaveProperty("schema");
      expect(workflowEdit?.metadata).not.toHaveProperty("workflow");
    });

    it("validates versioned driver lookups against active driver users", async () => {
      const driverOptions = await request(app)
        .get("/api/users/drivers")
        .set("x-user-role", "department_requester");
      expect(driverOptions.status).toBe(200);
      expect(driverOptions.body.length).toBeGreaterThan(0);
      expect(driverOptions.body[0]).toEqual({
        id: expect.any(String),
        name: expect.any(String),
      });
      const driverId = driverOptions.body[0].id as string;
      const key = `driver-form-${randomUUID()}`;
      const schema = {
        key,
        name: "Driver Lookup Form",
        version: 1,
        status: "draft",
        sections: [
          {
            id: "dispatch",
            title: "Dispatch",
            fields: [
              {
                id: "driver",
                key: "driverId",
                type: "entity_lookup",
                label: "Assigned Driver",
                section: "dispatch",
                required: true,
                dataSource: {
                  kind: "entity",
                  entity: "drivers",
                  valueField: "id",
                  labelField: "name",
                },
              },
            ],
          },
        ],
      };
      const workflow = {
        initialStage: "submitted",
        stages: [
          { id: "submitted", label: "Submitted", statusCategory: "in_review" },
        ],
        transitions: [],
      };
      const created = await request(app)
        .post("/api/forms")
        .send({ key, name: schema.name, schema, workflow });
      expect(created.status).toBe(201);
      const published = await publishRestrictedFixture(created.body.version.id);
      expect(published.status).toBe(200);

      const submitted = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({ data: { driverId } });
      expect(submitted.status).toBe(201);
      expect(submitted.body.labelSnapshots.driverId).toEqual({
        code: driverId,
        label: driverOptions.body[0].name,
      });

      const invalidDriver = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({ data: { driverId: randomUUID() } });
      expect(invalidDriver.status).toBe(422);
      expect(invalidDriver.body.details).toContain(
        'Field "driverId" has an invalid or unavailable entity.',
      );
    });

    it("allows only the owner to edit and resubmit a returned submission", async () => {
      const key = `returned-form-${Date.now()}`;
      const ownerId = `returned-owner-${Date.now()}`;
      const schema = {
        key,
        name: "Returned Form",
        version: 1,
        status: "draft",
        sections: [
          {
            id: "request",
            title: "Request",
            fields: [
              {
                id: "project",
                key: "project",
                type: "text",
                label: "Project",
                section: "request",
                required: true,
              },
              {
                id: "passengers",
                key: "passengers",
                type: "repeater",
                label: "Passengers",
                section: "request",
                rowFields: [
                  {
                    id: "passenger-name",
                    key: "name",
                    type: "text",
                    label: "Name",
                    section: "passenger",
                    rules: [{
                      when: { field: "project", operator: "eq", value: "Hide name" },
                      show: false,
                    }],
                  },
                  {
                    id: "passenger-role",
                    key: "role",
                    type: "text",
                    label: "Role",
                    section: "passenger",
                  },
                ],
              },
            ],
          },
          {
            id: "extra-details",
            title: "Extra Details",
            visibility: {
              mode: "show_when",
              match: "all",
              conditions: [{ field: "project", operator: "neq", value: "Hide details" }],
            },
            fields: [{
              id: "extra", key: "extra", type: "text", label: "Extra", section: "extra-details",
            }],
          },
        ],
      };
      const workflow = {
        initialStage: "submitted",
        stages: [
          {
            id: "submitted",
            label: "Submitted",
            statusCategory: "in_review",
            fieldPermissions: {
              project: { department_requester: "edit" },
              extra: { department_requester: "edit" },
            },
          },
          {
            id: "returned",
            label: "Returned",
            statusCategory: "returned",
            fieldPermissions: {
              project: { department_requester: "edit" },
              extra: { department_requester: "edit" },
              passengers: { department_requester: "read" },
              "passengers.name": { department_requester: "edit" },
              "passengers.role": { department_requester: "read" },
            },
          },
          { id: "cancelled", label: "Cancelled", statusCategory: "cancelled" },
        ],
        transitions: [
          {
            from: "submitted",
            to: "returned",
            roles: ["admin"],
            reasonRequired: true,
          },
          {
            from: "returned",
            to: "submitted",
            roles: ["department_requester"],
            action: "resubmitted",
          },
          {
            from: "submitted",
            to: "cancelled",
            roles: ["department_requester", "admin"],
            reasonRequired: true,
          },
        ],
      };
      const createRes = await request(app).post("/api/forms").send({
        key,
        name: "Returned Form",
        schema,
        workflow,
      });
      expect(createRes.status).toBe(201);
      const publishRes = await publishRestrictedFixture(
        createRes.body.version.id,
      );
      expect(publishRes.status).toBe(200);

      const ownerHeaders = {
        "x-user-role": "department_requester",
        "x-user-id": ownerId,
      };
      const submitRes = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set(ownerHeaders)
        .send({
          data: {
            project: "Original project",
            extra: "Saved detail",
            passengers: [{ name: "Ana", role: "Driver" }],
          },
        });
      expect(submitRes.status).toBe(201);

      const activeEdit = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { project: "Edited too early" } });
      expect(activeEdit.status).toBe(403);

      const returned = await request(app)
        .post(`/api/forms/submissions/${submitRes.body.id}/transition`)
        .send({ toStage: "returned", comment: "Please correct the project." });
      expect(returned.status).toBe(200);
      expect(returned.body.status).toBe("returned");

      const returnedDetail = await request(app)
        .get(`/api/forms/submissions/${submitRes.body.id}`)
        .set(ownerHeaders);
      expect(returnedDetail.status).toBe(200);
      expect(returnedDetail.body.fieldAccess).toEqual({
        project: "edit",
        extra: "edit",
        passengers: "read",
        "passengers.name": "edit",
        "passengers.role": "read",
      });
      expect(returnedDetail.body.data.passengers).toEqual([
        { name: "Ana", role: "Driver" },
      ]);
      expect(returnedDetail.body.resubmitStage).toBe("submitted");

      const ownerEdit = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({
          data: {
            project: "Corrected project",
            passengers: [{ name: "Ana Reyes" }],
          },
        });
      expect(ownerEdit.status).toBe(200);

      const hideSavedAnswer = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { project: "Hide name" } });
      expect(hideSavedAnswer.status).toBe(200);

      const editHiddenAnswer = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { passengers: [{ name: "Changed while hidden" }] } });
      expect(editHiddenAnswer.status).toBe(422);
      expect(editHiddenAnswer.body.details).toContain(
        'Hidden field "passengers[0].name" cannot be submitted.',
      );

      const showSavedAnswer = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { project: "Corrected project" } });
      expect(showSavedAnswer.status).toBe(200);

      const hideSavedSection = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { project: "Hide details" } });
      expect(hideSavedSection.status).toBe(200);
      const editHiddenSection = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { extra: "Changed while hidden" } });
      expect(editHiddenSection.status).toBe(422);
      expect(editHiddenSection.body.details).toContain(
        'Hidden field "extra" cannot be submitted.',
      );
      const clearHiddenSection = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { extra: "" } });
      expect(clearHiddenSection.status).toBe(422);
      const showSavedSection = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { project: "Corrected project" } });
      expect(showSavedSection.status).toBe(200);

      const readOnlyChildTamper = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(ownerHeaders)
        .send({ data: { passengers: [{ name: "Ana Reyes", role: "Admin" }] } });
      expect(readOnlyChildTamper.status).toBe(403);

      const preservedData = await request(app).get(
        `/api/forms/submissions/${submitRes.body.id}`,
      );
      expect(preservedData.body.data.extra).toBe("Saved detail");
      expect(preservedData.body.data.passengers).toEqual([
        { name: "Ana Reyes", role: "Driver" },
      ]);

      const otherOwnerHeaders = {
        "x-user-role": "department_requester",
        "x-user-id": `${ownerId}-other`,
      };
      const otherOwnerEdit = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(otherOwnerHeaders)
        .send({ data: { project: "Unauthorized project" } });
      expect(otherOwnerEdit.status).toBe(404);

      const resubmitted = await request(app)
        .post(`/api/forms/submissions/${submitRes.body.id}/transition`)
        .set(ownerHeaders)
        .send({ toStage: "submitted" });
      expect(resubmitted.status).toBe(200);
      expect(resubmitted.body).toMatchObject({
        stage: "submitted",
        status: "in_review",
      });

      const events = await request(app)
        .get(`/api/forms/submissions/${submitRes.body.id}/events`)
        .set(ownerHeaders);
      expect(events.status).toBe(200);
      expect(
        events.body.map((event: { action: string }) => event.action),
      ).toContain("data_updated");
      expect(
        events.body.map((event: { action: string }) => event.action),
      ).toContain("resubmitted");

      const cancellationRequest = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set(ownerHeaders)
        .send({ data: { project: "Cancellation test", passengers: [] } });
      expect(cancellationRequest.status).toBe(201);
      const otherOwnerCancel = await request(app)
        .post(
          `/api/forms/submissions/${cancellationRequest.body.id}/transition`,
        )
        .set(otherOwnerHeaders)
        .send({ toStage: "cancelled", comment: "Not my request" });
      expect(otherOwnerCancel.status).toBe(404);
      const missingCancelReason = await request(app)
        .post(
          `/api/forms/submissions/${cancellationRequest.body.id}/transition`,
        )
        .set(ownerHeaders)
        .send({ toStage: "cancelled" });
      expect(missingCancelReason.status).toBe(400);
      const ownerCancelled = await request(app)
        .post(
          `/api/forms/submissions/${cancellationRequest.body.id}/transition`,
        )
        .set(ownerHeaders)
        .send({ toStage: "cancelled", comment: "Trip is no longer required." });
      expect(ownerCancelled.status).toBe(200);
      expect(ownerCancelled.body).toMatchObject({
        stage: "cancelled",
        status: "cancelled",
      });
      const deniedTransitionHistory = await request(app)
        .get("/api/activity-logs?module=TSRF")
        .set(ownerHeaders);
      expect(deniedTransitionHistory.status).toBe(403);
      const transitionHistory = await request(app)
        .get("/api/activity-logs?module=TSRF")
        .set("x-user-role", "admin");
      expect(transitionHistory.status).toBe(200);
      const cancellationAudit = transitionHistory.body.find(
        (entry: { metadataJson: string }) => {
          const metadata = JSON.parse(entry.metadataJson) as Record<
            string,
            unknown
          >;
          return (
            metadata.actorId === ownerId &&
            metadata.path ===
              `/api/forms/submissions/${cancellationRequest.body.id}/transition`
          );
        },
      );
      expect(cancellationAudit).toBeDefined();
      const cancellationMetadata = JSON.parse(
        cancellationAudit.metadataJson,
      ) as Record<string, unknown>;
      expect(cancellationMetadata).not.toHaveProperty("body");
      expect(cancellationMetadata).not.toHaveProperty("comment");
    });

    it("should create a draft form and publish its version", async () => {
      const key = `test-form-${Date.now()}`;
      const plateNumber = `FORM-LOOKUP-${Date.now()}`;
      const vehicleRes = await request(app).post("/api/vehicles").send({
        plateNumber,
        model: "Test Commuter Van",
        vehicleType: "commuter_van",
        currentKm: 100,
        lastPmsKm: 0,
        pmsIntervalKm: 5000,
      });
      expect(vehicleRes.status).toBe(201);
      const vehicleLookupRes = await request(app)
        .get("/api/vehicles")
        .set("x-user-role", "department_requester");
      expect(vehicleLookupRes.status).toBe(200);
      expect(
        vehicleLookupRes.body.some(
          (vehicle: { id: string }) => vehicle.id === vehicleRes.body.id,
        ),
      ).toBe(true);
      const schema = {
        key,
        name: "Test Form",
        version: 1,
        status: "draft",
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
                section: "request",
                required: true,
                dataSource: { kind: "lov", listCode: "DEPARTMENTS" },
                meta: { reportable: true, pii: false },
              },
              {
                id: "project",
                key: "project",
                type: "text",
                label: "Project",
                section: "request",
                required: true,
                meta: { reportable: true, pii: true },
              },
              {
                id: "dispatch-notes",
                key: "dispatch_notes",
                type: "text",
                label: "Dispatch Notes",
                section: "request",
              },
              {
                id: "vehicle",
                key: "vehicleId",
                type: "entity_lookup",
                label: "Fleet Vehicle",
                section: "request",
                required: true,
                dataSource: {
                  kind: "entity",
                  entity: "vehicles",
                  valueField: "id",
                  labelField: "plateNumber",
                },
                meta: { reportable: true, pii: false },
              },
              {
                id: "crew",
                key: "crew",
                type: "repeater",
                label: "Crew",
                section: "request",
                defaultValue: [{
                  name: "Crew member",
                  vehicleRef: vehicleRes.body.id,
                  privateNote: "Confidential note",
                }],
                rowFields: [
                  {
                    id: "crew-name",
                    key: "name",
                    type: "text",
                    label: "Crew Name",
                    section: "request",
                  },
                  {
                    id: "crew-vehicle",
                    key: "vehicleRef",
                    type: "entity_lookup",
                    label: "Crew Vehicle",
                    section: "request",
                    dataSource: {
                      kind: "entity",
                      entity: "vehicles",
                      valueField: "id",
                      labelField: "plateNumber",
                    },
                  },
                  {
                    id: "crew-private-note",
                    key: "privateNote",
                    type: "text",
                    label: "Private Note",
                    section: "request",
                  },
                ],
              },
            ],
          },
        ],
      };
      const workflow = {
        initialStage: "submitted",
        stages: [
          {
            id: "submitted",
            label: "Submitted",
            statusCategory: "in_review",
            fieldPermissions: {
              project: { department_requester: "edit" },
              dispatch_notes: {
                department_requester: "hidden",
                fleet_team: "edit",
              },
              crew: { department_requester: "read" },
              "crew.name": { department_requester: "edit" },
              "crew.vehicleRef": { department_requester: "read" },
            },
          },
          { id: "rejected", label: "Rejected", statusCategory: "rejected" },
        ],
        transitions: [
          {
            from: "submitted",
            to: "rejected",
            roles: ["admin"],
            reasonRequired: true,
          },
        ],
      };
      const createRes = await request(app).post("/api/forms").send({
        key,
        name: "Test Form",
        schema,
        workflow,
      });
      expect(createRes.status).toBe(201);
      expect(createRes.body.version.version).toBe(1);

      const blockedPublish = await request(app).post(
        `/api/forms/versions/${createRes.body.version.id}/publish`,
      );
      expect(blockedPublish.status).toBe(422);
      expect(blockedPublish.body.code).toBe("RESTRICTED_STAGE_ACCESS");
      const publishRes = await publishRestrictedFixture(
        createRes.body.version.id,
      );
      expect(publishRes.status).toBe(200);
      expect(publishRes.body.status).toBe("published");

      // Verify that deleting a published version is blocked
      const deletePublishedRes = await request(app).delete(
        `/api/forms/versions/${createRes.body.version.id}`,
      );
      expect(deletePublishedRes.status).toBe(400);

      // Create a draft version v2
      const createdDraftRes = await request(app)
        .post(`/api/forms/${createRes.body.id}/versions`)
        .send({ schema, workflow });
      expect(createdDraftRes.status).toBe(201);
      expect(createdDraftRes.body.version).toBe(2);
      expect(createdDraftRes.body.status).toBe("draft");

      // Successfully delete the draft version
      const deleteDraftRes = await request(app).delete(
        `/api/forms/versions/${createdDraftRes.body.id}`,
      );
      expect(deleteDraftRes.status).toBe(200);
      expect(deleteDraftRes.body.success).toBe(true);

      // Verify draft is deleted and not found anymore
      const deleteAgainRes = await request(app).delete(
        `/api/forms/versions/${createdDraftRes.body.id}`,
      );
      expect(deleteAgainRes.status).toBe(404);

      const futureDepartmentCode = `FUTURE_SUBMIT_${Date.now()}`;
      const futureDepartment = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: futureDepartmentCode,
          label: "Future Request Department",
          effectiveFrom: new Date(Date.now() + 86_400_000).toISOString(),
          attrs: { head: "Future Head" },
        });
      expect(futureDepartment.status).toBe(201);
      const futureDepartmentSubmission = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({
          data: {
            department: futureDepartmentCode,
            project: "Future department test",
            vehicleId: vehicleRes.body.id,
          },
        });
      expect(futureDepartmentSubmission.status).toBe(422);
      expect(futureDepartmentSubmission.body.details).toContain(
        'Field "department" has an invalid or inactive option.',
      );

      const historicalDepartmentCode = `HISTORICAL_${Date.now()}`;
      const historicalDepartment = await request(app)
        .post("/api/lov/lists/DEPARTMENTS/items")
        .send({
          code: historicalDepartmentCode,
          label: "Historical Department Label",
          attrs: { head: "Historical Head" },
        });
      expect(historicalDepartment.status).toBe(201);
      const restoreDepartmentApprover =
        await temporarilyAssignDepartmentApprover(historicalDepartmentCode);
      const submitRes = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({
          data: {
            department: historicalDepartmentCode,
            project: "Test project",
            vehicleId: vehicleRes.body.id,
            crew: [
              {
                name: "Crew member",
                vehicleRef: vehicleRes.body.id,
                privateNote: "Confidential note",
              },
            ],
          },
        });
      await restoreDepartmentApprover();
      expect(submitRes.status).toBe(201);
      expect(submitRes.body.formVersionId).toBe(createRes.body.version.id);
      expect(submitRes.body.stage).toBe("submitted");
      expect(submitRes.body.currentAssignee).toMatchObject({
        name: "Super Administrator",
        role: "admin",
      });
      expect(submitRes.body.currentResponsibleRoles).toContain("admin");
      expect(submitRes.body.labelSnapshots.department).toEqual({
        code: historicalDepartmentCode,
        label: "Historical Department Label",
      });
      expect(submitRes.body.labelSnapshots.vehicleId).toEqual({
        code: vehicleRes.body.id,
        label: plateNumber,
      });

      const reportRes = await request(app).get(
        `/api/forms/${key}/submissions/report`,
      );
      expect(reportRes.status).toBe(200);
      expect(reportRes.body[0].data).toEqual({
        department: historicalDepartmentCode,
        vehicleId: vehicleRes.body.id,
      });
      expect(reportRes.body[0].data.project).toBeUndefined();
      expect(reportRes.body[0].currentAssignee).toMatchObject({
        name: "Super Administrator",
        role: "admin",
      });
      expect(reportRes.body[0].currentResponsibleRoles).toContain("admin");

      const otherRequesterReport = await request(app)
        .get(`/api/forms/${key}/submissions/report`)
        .set("x-user-role", "department_requester")
        .set("x-user-id", "another-requester");
      expect(otherRequesterReport.status).toBe(200);
      expect(otherRequesterReport.body).toEqual([]);

      const requesterEdit = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set("x-user-role", "department_requester")
        .send({ data: { project: "Updated project" } });
      expect(requesterEdit.status).toBe(403);

      const requesterDispatchTamper = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set("x-user-role", "department_requester")
        .send({ data: { dispatch_notes: "Tampered dispatch detail" } });
      expect(requesterDispatchTamper.status).toBe(403);

      const fleetDispatchEdit = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set("x-user-role", "fleet_team")
        .send({ data: { dispatch_notes: "Vehicle assigned" } });
      expect(fleetDispatchEdit.status).toBe(200);

      const ownerDetail = await request(app)
        .get(`/api/forms/submissions/${submitRes.body.id}`)
        .set("x-user-role", "department_requester");
      expect(ownerDetail.status).toBe(200);
      expect(ownerDetail.body.data.project).toBe("Test project");
      expect(ownerDetail.body.availableTransitions).toEqual([]);
      expect(ownerDetail.body.fieldAccess).toMatchObject({
        project: "edit",
        "crew.name": "edit",
        "crew.vehicleRef": "read",
      });
      expect(ownerDetail.body.fieldAccess.department).toBeUndefined();
      expect(ownerDetail.body.fieldAccess["crew.privateNote"]).toBeUndefined();
      expect(ownerDetail.body.data.department).toBeUndefined();
      expect(ownerDetail.body.data.vehicleId).toBeUndefined();
      expect(ownerDetail.body.data.dispatch_notes).toBeUndefined();
      expect(ownerDetail.body.data.crew).toEqual([
        { name: "Crew member", vehicleRef: vehicleRes.body.id },
      ]);
      const crewField = ownerDetail.body.formSchema.sections[0].fields.find(
        (field: { key: string }) => field.key === "crew",
      );
      expect(
        crewField.rowFields.map((field: { key: string }) => field.key),
      ).toEqual(["name", "vehicleRef"]);
      expect(ownerDetail.body.labelSnapshots.department).toBeUndefined();
      expect(ownerDetail.body.labelSnapshots.vehicleId).toBeUndefined();
      expect(ownerDetail.body.labelSnapshots["crew[0].vehicleRef"]).toEqual({
        code: vehicleRes.body.id,
        label: plateNumber,
      });
      expect(
        ownerDetail.body.formSchema.sections[0].fields.some(
          (field: { key: string }) => field.key === "dispatch_notes",
        ),
      ).toBe(false);
      expect(ownerDetail.body.formSchema.key).toBe(key);
      expect(ownerDetail.body.formSchema.sections).toHaveLength(1);
      expect(ownerDetail.body.currentAssignee).toMatchObject({
        name: "Super Administrator",
        role: "admin",
      });
      expect(ownerDetail.body.currentResponsibleRoles).toContain("admin");
      expect(ownerDetail.body.dataJson).toBeUndefined();
      expect(ownerDetail.body.labelSnapshotsJson).toBeUndefined();

      const otherRequesterHeaders = {
        "x-user-role": "department_requester",
        "x-user-id": "another-requester",
      };
      const otherRequesterDetail = await request(app)
        .get(`/api/forms/submissions/${submitRes.body.id}`)
        .set(otherRequesterHeaders);
      expect(otherRequesterDetail.status).toBe(404);

      const otherRequesterEvents = await request(app)
        .get(`/api/forms/submissions/${submitRes.body.id}/events`)
        .set(otherRequesterHeaders);
      expect(otherRequesterEvents.status).toBe(404);

      const otherRequesterEdit = await request(app)
        .patch(`/api/forms/submissions/${submitRes.body.id}/data`)
        .set(otherRequesterHeaders)
        .send({ data: { project: "Unauthorized update" } });
      expect(otherRequesterEdit.status).toBe(404);

      const tamperedRes = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({
          data: {
            department: "IT",
            project: "Test project",
            vehicleId: vehicleRes.body.id,
            unknown_field: "tampered",
          },
        });
      expect(tamperedRes.status).toBe(422);

      const unauthorizedTransition = await request(app)
        .post(`/api/forms/submissions/${submitRes.body.id}/transition`)
        .set("x-user-role", "department_requester")
        .send({ toStage: "rejected", comment: "Not authorized" });
      expect(unauthorizedTransition.status).toBe(403);

      const missingReason = await request(app)
        .post(`/api/forms/submissions/${submitRes.body.id}/transition`)
        .send({ toStage: "rejected" });
      expect(missingReason.status).toBe(400);

      const adminDetail = await request(app).get(
        `/api/forms/submissions/${submitRes.body.id}`,
      );
      expect(adminDetail.body.availableTransitions).toEqual([
        {
          toStage: "rejected",
          label: "Rejected",
          statusCategory: "rejected",
          reasonRequired: true,
        },
      ]);

      const transitionRes = await request(app)
        .post(`/api/forms/submissions/${submitRes.body.id}/transition`)
        .send({
          toStage: "rejected",
          comment: "Request details were incomplete",
        });
      expect(transitionRes.status).toBe(200);
      expect(transitionRes.body.status).toBe("rejected");

      const eventsRes = await request(app).get(
        `/api/forms/submissions/${submitRes.body.id}/events`,
      );
      expect(eventsRes.status).toBe(200);
      expect(eventsRes.body).toHaveLength(3);
      expect(eventsRes.body[2].comment).toBe("Request details were incomplete");

      const deactivateDepartment = await request(app)
        .delete(`/api/lov/items/${historicalDepartment.body.id}`)
        .set("x-user-role", "admin");
      expect(deactivateDepartment.status).toBe(200);
      const historicalDetail = await request(app)
        .get(`/api/forms/submissions/${submitRes.body.id}`)
        .set("x-user-role", "admin");
      expect(historicalDetail.status).toBe(200);
      expect(historicalDetail.body.labelSnapshots.department).toEqual({
        code: historicalDepartmentCode,
        label: "Historical Department Label",
      });
      expect(historicalDetail.body.data.department).toBe(
        historicalDepartmentCode,
      );
      const inactiveDepartmentSubmission = await request(app)
        .post(`/api/forms/${key}/submissions`)
        .set("x-user-role", "department_requester")
        .send({
          data: {
            department: historicalDepartmentCode,
            project: "Should fail",
            vehicleId: vehicleRes.body.id,
          },
        });
      expect(inactiveDepartmentSubmission.status).toBe(422);

      const getRes = await request(app).get(`/api/forms/${key}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.versions[0].status).toBe("published");

      const draftRes = await request(app)
        .post(`/api/forms/${createRes.body.id}/versions`)
        .send({ schema: { ...schema, version: 2 } });
      expect(draftRes.status).toBe(201);

      const renamedSchema = {
        ...schema,
        sections: schema.sections.map((section) => ({
          ...section,
          fields: section.fields.map((field) =>
            field.id === "project" ? { ...field, key: "project_title" } : field,
          ),
        })),
      };
      const renamedDraft = await request(app)
        .put(`/api/forms/versions/${draftRes.body.id}`)
        .send({ schema: renamedSchema, workflow });
      expect(renamedDraft.status).toBe(200);
      const rejectedKeyChange = await request(app).post(
        `/api/forms/versions/${draftRes.body.id}/publish`,
      );
      expect(rejectedKeyChange.status).toBe(422);
      expect(rejectedKeyChange.body.details).toContain(
        'Published field key "project" must be retained.',
      );

      const relabeledSchema = {
        ...schema,
        sections: schema.sections.map((section) => ({
          ...section,
          fields: section.fields.map((field) =>
            field.id === "project"
              ? { ...field, label: "Project Title" }
              : field,
          ),
        })),
      };
      const relabeledDraft = await request(app)
        .put(`/api/forms/versions/${draftRes.body.id}`)
        .send({ schema: relabeledSchema, workflow });
      expect(relabeledDraft.status).toBe(200);
      const publishedLabelChange = await publishRestrictedFixture(
        draftRes.body.id,
      );
      expect(publishedLabelChange.status).toBe(200);

      // Verify unconfirmed retirement is rejected, while confirmed retirement succeeds
      const draft3Res = await request(app)
        .post(`/api/forms/${createRes.body.id}/versions`)
        .send({
          schema: {
            ...schema,
            version: 3,
            sections: schema.sections.map((section) => ({
              ...section,
              fields: section.fields.filter((f) => f.id !== "dispatch-notes"),
            })),
          },
          workflow,
        });
      expect(draft3Res.status).toBe(201);

      const unconfirmedRetire = await request(app).post(
        `/api/forms/versions/${draft3Res.body.id}/publish`,
      );
      expect(unconfirmedRetire.status).toBe(422);
      expect(unconfirmedRetire.body.canRetire).toBe(true);

      const confirmedRetire = await publishRestrictedFixture(
        draft3Res.body.id,
        { confirmRetiredKeys: ["dispatch_notes"] },
      );
      expect(confirmedRetire.status).toBe(200);
      expect(confirmedRetire.body.retiredKeys).toContain("dispatch_notes");

      const managerRead = await request(app)
        .get(`/api/forms/${key}`)
        .set("x-user-role", "department_requester");
      expect(managerRead.status).toBe(403);

      const publicRead = await request(app)
        .get(`/api/forms/published/${key}`)
        .set("x-user-role", "department_requester");
      expect(publicRead.status).toBe(200);
      expect(publicRead.body.versions).toHaveLength(1);
      expect(publicRead.body.versions[0].version).toBe(3);
    });

    it("should deny form management to requestors and reject invalid schemas at publish time", async () => {
      const forbidden = await request(app)
        .post("/api/forms")
        .set("x-user-role", "department_requester")
        .send({ key: "forbidden", name: "Forbidden", schema: {} });
      expect(forbidden.status).toBe(403);

      const key = `invalid-form-${Date.now()}`;
      const invalidSchema = {
        key,
        name: "Invalid Form",
        sections: [
          {
            id: "request",
            title: "Request",
            fields: [
              {
                id: "a",
                key: "duplicate",
                type: "text",
                label: "First",
                section: "request",
              },
              {
                id: "b",
                key: "duplicate",
                type: "text",
                label: "Second",
                section: "request",
              },
            ],
          },
        ],
      };
      const created = await request(app)
        .post("/api/forms")
        .send({ key, name: "Invalid Form", schema: invalidSchema });
      expect(created.status).toBe(201);

      const published = await request(app).post(
        `/api/forms/versions/${created.body.version.id}/publish`,
      );
      expect(published.status).toBe(422);
      expect(published.body.details).toContain(
        'Field key "duplicate" is duplicated.',
      );
    });

    it("should activate an archived version and archive the previous published version", async () => {
      const key = `test-activate-${Date.now()}`;
      const schema = {
        key,
        name: "Test Activate Form",
        version: 1,
        status: "draft",
        sections: [
          {
            id: "request",
            title: "Request",
            fields: [
              {
                id: "title",
                key: "title",
                type: "text",
                label: "Title",
                section: "request",
                required: true,
              },
            ],
          },
        ],
      };
      const workflow = {
        initialStage: "submitted",
        stages: [
          {
            id: "submitted",
            label: "Submitted",
            statusCategory: "in_review",
            fieldPermissions: { title: { department_requester: "edit" } },
          },
          { id: "approved", label: "Approved", statusCategory: "approved" },
        ],
        transitions: [
          { from: "submitted", to: "approved", roles: ["admin"], reasonRequired: false },
        ],
      };

      const createRes = await request(app).post("/api/forms").send({
        key,
        name: "Test Activate Form",
        schema,
        workflow,
      });
      expect(createRes.status).toBe(201);
      const v1Id = createRes.body.version.id;

      // Publish v1
      const pub1 = await publishRestrictedFixture(v1Id);
      expect(pub1.status).toBe(200);
      expect(pub1.body.status).toBe("published");

      // Create and publish v2
      const v2Res = await request(app)
        .post(`/api/forms/${createRes.body.id}/versions`)
        .send({ schema: { ...schema, version: 2 }, workflow });
      expect(v2Res.status).toBe(201);
      const v2Id = v2Res.body.id;
      const pub2 = await publishRestrictedFixture(v2Id);
      expect(pub2.status).toBe(200);
      expect(pub2.body.status).toBe("published");

      // Verify v1 is now archived
      const [v1AfterV2] = await db
        .select()
        .from(formVersions)
        .where(eq(formVersions.id, v1Id));
      expect(v1AfterV2.status).toBe("archived");

      // Activate v1 back to active/published
      const activateRes = await request(app).post(
        `/api/forms/versions/${v1Id}/activate`,
      );
      expect(activateRes.status).toBe(200);
      expect(activateRes.body.status).toBe("published");
      expect(activateRes.body.version).toBe(1);

      // Verify v2 is now archived
      const [v2AfterActivate] = await db
        .select()
        .from(formVersions)
        .where(eq(formVersions.id, v2Id));
      expect(v2AfterActivate.status).toBe("archived");
    });
  });

  describe("Module B: Vehicle Registry & PMS Calculations", () => {
    let testVehicleId: string;

    it("should register a new vehicle with active status", async () => {
      const plate = `TEST-${Math.floor(1000 + Math.random() * 9000)}`;
      const res = await request(app).post("/api/vehicles").send({
        plateNumber: plate,
        model: "Toyota HiAce Commuter",
        vehicleType: "commuter_van",
        assignedDriver: "Juan Dela Cruz",
        currentKm: 1000,
        lastPmsKm: 0,
        pmsIntervalKm: 5000,
      });

      expect(res.status).toBe(201);
      expect(res.body.plateNumber).toBe(plate);
      expect(res.body.status).toBe("active");
      testVehicleId = res.body.id;
    });

    it("should list vehicles and include computed PMS status", async () => {
      const res = await request(app).get("/api/vehicles");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      const found = res.body.find((v: any) => v.id === testVehicleId);
      expect(found).toBeDefined();
      expect(found.computedPmsStatus).toBe("active");
      expect(found.nextPmsDueKm).toBe(5000);
    });

    it("should flag vehicle as pms_due when odometer passes threshold", async () => {
      const res = await request(app)
        .post(`/api/vehicles/${testVehicleId}/mileage`)
        .send({ endingKm: 5200 });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("pms_due");
      expect(res.body.currentKm).toBe(5200);
    });
  });

  describe("Module A: TSRF Requests & 4:00 PM Cutoff", () => {
    it("should flag TSRF as isFlaggedAfterCutoff if submitted after 16:00", async () => {
      const restoreDepartmentApprover =
        await temporarilyAssignDepartmentApprover("IT");
      try {
        // 16:30 Manila: the server clock decides, so simulate it.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-09-23T16:30:00+08:00"));
        const res = await request(app)
          .post("/api/tsrf")
          .send({
            department: "IT",
            projectName: "Asset Retrieval and KE Biometric Project",
            origin: "MMG Warehouse",
            destination: "Kingston Excell",
            stops: [
              {
                stopOrder: 1,
                locationName: "MMG Warehouse",
                address: "Building 4, MMG Complex",
                waitingTimeMinutes: 15,
              },
              {
                stopOrder: 2,
                locationName: "Kingston Excell",
                address: "Kingston Industrial Park",
                waitingTimeMinutes: 30,
              },
            ],
            passengers: [
              { name: "John Doe", department: "IT", role: "Hardware Tech" },
              {
                name: "Jane Smith",
                department: "Operations",
                role: "Asset Auditor",
              },
            ],
            cargo: [
              {
                description: "KE Biometric Terminals",
                quantity: 10,
                isFragile: true,
              },
            ],
            vehicleType: "commuter_van",
            departureDate: "2026-09-24T08:00:00",
            callTime: "07:30 AM",
            // Ignored by the server: clients cannot choose their submission time.
            submissionDate: "2026-09-23T09:00:00+08:00",
          });

        expect(res.status).toBe(201);
        expect(res.body.isFlaggedAfterCutoff).toBe(true);
        expect(res.body.cutoffReason).toContain(
          "after the daily cut-off time (16:00)",
        );
      } finally {
        vi.useRealTimers();
        await restoreDepartmentApprover();
      }
    });

    it("should not flag TSRF if submitted before 16:00", async () => {
      const restoreDepartmentApprover =
        await temporarilyAssignDepartmentApprover("LOG");
      try {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-09-23T14:15:00+08:00"));
        const res = await request(app).post("/api/tsrf").send({
          department: "LOG",
          projectName: "Regional Hub Delivery",
          origin: "Central Depot",
          destination: "North Hub",
          departureDate: "2026-09-25T09:00:00",
          callTime: "08:30 AM",
        });

        expect(res.status).toBe(201);
        expect(res.body.isFlaggedAfterCutoff).toBe(false);
        expect(res.body.cutoffReason).toBeNull();
      } finally {
        vi.useRealTimers();
        await restoreDepartmentApprover();
      }
    });
  });

  describe("Module C: Centralized PR Gatekeeper & Procurement Integration", () => {
    let vehicleId: string;
    let workOrderId: string;
    let prId: string;

    beforeAll(async () => {
      const vRes = await request(app)
        .post("/api/vehicles")
        .send({
          plateNumber: `PR-GATE-${Math.floor(1000 + Math.random() * 9000)}`,
          model: "Isuzu Elf 6W",
          vehicleType: "truck_6w",
          currentKm: 3000,
          lastPmsKm: 0,
          pmsIntervalKm: 5000,
        });
      vehicleId = vRes.body.id;

      // Create a Purchase Requisition (starts pending)
      const prRes = await request(app).post("/api/procurement/pr").send({
        department: "Fleet Operations",
        purpose: "Brake pads and rotor replacement",
        amount: 25000,
      });
      prId = prRes.body.id;
    });

    it("should create repair work order locked in pending PR approval", async () => {
      const woRes = await request(app).post("/api/maintenance/repair").send({
        vehicleId,
        description: "Brake pad replacement and hydraulic fluid flush",
        linkedPrId: prId,
      });

      expect(woRes.status).toBe(201);
      expect(woRes.body.order.procurementFulfillmentStatus).toBe(
        "pending_pr_approval",
      );
      workOrderId = woRes.body.order.id;
    });

    it("should BLOCK work order unlock when linked PR is still pending", async () => {
      const unlockRes = await request(app)
        .post(`/api/maintenance/work-order/${workOrderId}/unlock`)
        .send({ prId });

      expect(unlockRes.status).toBe(403);
      expect(unlockRes.body.error).toBe("PR Gating Block");
      expect(unlockRes.body.message).toContain('must be in "approved" status');
    });

    it("should UNLOCK work order once Finance approves the PR", async () => {
      // Step 1: Finance approves PR
      const approveRes = await request(app)
        .patch(`/api/procurement/pr/${prId}/approve`)
        .send({ approverName: "Jane Finance Officer" });

      expect(approveRes.status).toBe(200);
      expect(approveRes.body.status).toBe("approved");

      // Step 2: Unlock work order through PR Gatekeeper
      const unlockRes = await request(app)
        .post(`/api/maintenance/work-order/${workOrderId}/unlock`)
        .send({ prId });

      expect(unlockRes.status).toBe(200);
      expect(unlockRes.body.status).toBe("unlocked");
      expect(unlockRes.body.order.procurementFulfillmentStatus).toBe(
        "pr_approved",
      );
    });

    it("should allow Procurement to advance fulfillment status through completion to vehicle operational", async () => {
      const unauthorized = await request(app)
        .patch(`/api/procurement/orders/${workOrderId}/status`)
        .set("x-user-role", "department_requester")
        .send({ status: "in_maintenance" });
      expect(unauthorized.status).toBe(403);

      const invalidJump = await request(app)
        .patch(`/api/procurement/orders/${workOrderId}/status`)
        .set("x-user-role", "procurement")
        .send({ status: "vehicle_operational" });
      expect(invalidJump.status).toBe(409);

      const unchangedOrders = await request(app)
        .get("/api/procurement/orders")
        .set("x-user-role", "procurement");
      const unchangedOrder = unchangedOrders.body.find(
        (order: { id: string }) => order.id === workOrderId,
      );
      expect(unchangedOrder.procurementFulfillmentStatus).toBe("pr_approved");

      const vehicleBeforeCompletion = await request(app).get(
        `/api/vehicles/${vehicleId}`,
      );
      expect(vehicleBeforeCompletion.body.status).toBe("in_maintenance");

      // 1. Move to in_maintenance
      const step1 = await request(app)
        .patch(`/api/procurement/orders/${workOrderId}/status`)
        .set("x-user-role", "procurement")
        .send({ status: "in_maintenance" });
      expect(step1.status).toBe(200);
      expect(step1.body.procurementFulfillmentStatus).toBe("in_maintenance");

      // 2. Move to work_completed
      const step2 = await request(app)
        .patch(`/api/procurement/orders/${workOrderId}/status`)
        .set("x-user-role", "procurement")
        .send({ status: "work_completed" });
      expect(step2.status).toBe(200);
      expect(step2.body.procurementFulfillmentStatus).toBe("work_completed");
      const vehicleBeforeRelease = await request(app).get(
        `/api/vehicles/${vehicleId}`,
      );
      expect(vehicleBeforeRelease.body.status).toBe("in_maintenance");

      // 3. Move to vehicle_operational -> resets vehicle status to active
      const step3 = await request(app)
        .patch(`/api/procurement/orders/${workOrderId}/status`)
        .set("x-user-role", "procurement")
        .send({ status: "vehicle_operational" });
      expect(step3.status).toBe(200);
      expect(step3.body.procurementFulfillmentStatus).toBe(
        "vehicle_operational",
      );

      // Verify vehicle status is active again
      const vCheck = await request(app).get(`/api/vehicles/${vehicleId}`);
      expect(vCheck.body.status).toBe("active");
    });

    it("should return 404 for a missing procurement work order", async () => {
      const response = await request(app)
        .patch(`/api/procurement/orders/${randomUUID()}/status`)
        .set("x-user-role", "procurement")
        .send({ status: "in_maintenance" });
      expect(response.status).toBe(404);
    });
  });
});
