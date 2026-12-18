import { describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { app } from "../src/app.js";
import { normalizeErrorBody } from "../src/http/errors.js";

const admin = { "x-user-role": "admin", "x-user-id": "error-shape-admin" };

function expectErrorShape(body: Record<string, unknown>) {
  expect(typeof body.error).toBe("string");
  expect(typeof body.code).toBe("string");
  expect(typeof body.message).toBe("string");
  expect(String(body.message).length).toBeGreaterThan(0);
}

describe("normalizeErrorBody", () => {
  it("gives every error body a code and a readable message", () => {
    expect(normalizeErrorBody(404, { error: "Vehicle not found" })).toEqual({
      error: "Vehicle not found",
      code: "NotFound",
      message: "Vehicle not found",
    });
    // Middleware style: short title in error, detail in message.
    expect(
      normalizeErrorBody(401, { error: "Unauthorized", message: "Authentication required." }),
    ).toEqual({ error: "Unauthorized", code: "Unauthorized", message: "Authentication required." });
    // Existing codes and endpoint fields are kept.
    expect(
      normalizeErrorBody(409, { error: "Changed", code: "FORM_VERSION_CHANGED", details: ["x"] }),
    ).toEqual({ error: "Changed", code: "FORM_VERSION_CHANGED", message: "Changed", details: ["x"] });
    expect(normalizeErrorBody(500, {})).toEqual({
      error: "An unexpected error occurred.",
      code: "InternalServerError",
      message: "An unexpected error occurred.",
    });
  });

  it("leaves successful and non-object bodies alone", () => {
    expect(normalizeErrorBody(200, { message: "ok" })).toEqual({ message: "ok" });
    expect(normalizeErrorBody(400, ["a"])).toEqual(["a"]);
  });
});

describe("API error responses", () => {
  it("share one shape across middleware, validation and not-found handlers", async () => {
    const forbidden = await request(app)
      .get("/api/users")
      .set({ "x-user-role": "driver", "x-user-id": "error-shape-driver" });
    expect(forbidden.status).toBe(403);
    expectErrorShape(forbidden.body);
    expect(forbidden.body.code).toBe("Forbidden");

    const invalid = await request(app)
      .post("/api/procurement/pr")
      .set(admin)
      .send({ department: "Fleet", purpose: "Tyres", amount: -5 });
    expect(invalid.status).toBe(400);
    expectErrorShape(invalid.body);
    expect(invalid.body.message).toBe(invalid.body.error);

    const missing = await request(app)
      .get(`/api/forms/missing-${randomUUID()}`)
      .set(admin);
    expect(missing.status).toBe(404);
    expectErrorShape(missing.body);
    expect(missing.body.code).toBe("NotFound");
  });

  it("does not change health probe bodies", async () => {
    const live = await request(app).get("/health/live");
    expect(live.body).toEqual({ status: "ok" });
  });
});
