import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../src/db/connection.js";
import { tsrfRequests } from "../src/db/schema.js";
import { TsrfService } from "../src/services/tsrf.service.js";
import { ConflictError } from "../src/http/errors.js";

// No vehicle is attached, so only the TSRF row is touched.
describe("TsrfService.completeTrip retries", () => {
  const requestNumber = `TSRF-TEST-${Date.now()}`;
  let tsrfId = "";

  afterAll(async () => {
    if (tsrfId) await db.delete(tsrfRequests).where(eq(tsrfRequests.id, tsrfId));
  });

  it("treats a repeated completion as a no-op and refuses a different reading", async () => {
    const [row] = await db
      .insert(tsrfRequests)
      .values({
        requestNumber,
        department: "Test",
        projectName: "Retry test",
        origin: "A",
        destination: "B",
        departureDate: new Date(),
        callTime: "08:00",
        tripStatus: "dispatched",
      })
      .returning();
    tsrfId = row.id;

    const first = await TsrfService.completeTrip(tsrfId, { endingKm: 1500 });
    expect(first.tsrf.tripStatus).toBe("completed");

    const retry = await TsrfService.completeTrip(tsrfId, { endingKm: 1500 });
    expect(retry.tsrf.tripStatus).toBe("completed");
    expect(retry.tsrf.endingKm).toBe(1500);

    await expect(
      TsrfService.completeTrip(tsrfId, { endingKm: 1600 }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
