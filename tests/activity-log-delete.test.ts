import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";

const admin = {
  "x-user-role": "admin",
  "x-user-id": "audit-delete-admin",
  "x-user-name": "Audit Delete Admin",
};

describe("Activity log deletion leaves a trail", () => {
  it("records who deleted which entries", async () => {
    const created = await request(app)
      .post("/api/activity-logs")
      .set(admin)
      .send({ action: "Created", module: "Test", description: "entry to delete" });
    expect(created.status).toBe(201);

    const deleted = await request(app)
      .post("/api/activity-logs/bulk-delete")
      .set(admin)
      .send({ ids: [created.body.id] });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deletedIds).toEqual([created.body.id]);

    const trail = await request(app)
      .get("/api/activity-logs?module=Activity%20Log&limit=20")
      .set(admin);
    expect(trail.status).toBe(200);
    const entry = (trail.body as Array<{ metadataJson?: string; metadata?: unknown; userName: string }>).find(
      (row) => JSON.stringify(row).includes(created.body.id),
    );
    expect(entry).toBeDefined();
    expect(entry?.userName).toBe("Audit Delete Admin");
  });
});
