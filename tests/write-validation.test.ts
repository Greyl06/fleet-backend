import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app } from "../src/app.js";

const admin = { "x-user-role": "admin", "x-user-id": "validation-admin" };

describe("write routes validate their input", () => {
  it("refuses a PR with a negative or fractional amount", async () => {
    for (const amount of [-1, 10.5, "500"]) {
      const res = await request(app)
        .post("/api/procurement/pr")
        .set(admin)
        .send({ department: "Fleet", purpose: "Brake pads", amount });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/amount/);
    }
  });

  it("refuses an unknown work-order fulfillment status", async () => {
    const res = await request(app)
      .patch(`/api/procurement/orders/${randomUUID()}/status`)
      .set(admin)
      .send({ status: "teleported" });
    expect(res.status).toBe(400);
  });

  it("refuses a user with an unrecognised role or status", async () => {
    const badRole = await request(app)
      .post("/api/users")
      .set(admin)
      .send({
        name: "X",
        email: `x-${randomUUID()}@example.com`,
        role: "overlord",
      });
    expect(badRole.status).toBe(400);
    expect(badRole.body.error).toMatch(/role/);

    const badStatus = await request(app)
      .put(`/api/users/${randomUUID()}`)
      .set(admin)
      .send({ status: "banished" });
    expect(badStatus.status).toBe(400);
  });

  it("refuses a non-numeric odometer reading", async () => {
    const res = await request(app)
      .post(`/api/vehicles/${randomUUID()}/mileage`)
      .set(admin)
      .send({ endingKm: "12k" });
    expect(res.status).toBe(400);
  });
});
