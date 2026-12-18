import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";

const admin = { "x-user-role": "admin", "x-user-id": "lov-snapshot-admin" };

describe("GET /api/lov/snapshot", () => {
  it("returns the same lists, attributes and items as the per-list endpoints", async () => {
    const snapshot = await request(app).get("/api/lov/snapshot").set(admin);
    expect(snapshot.status).toBe(200);
    const lists = await request(app).get("/api/lov/lists").set(admin);
    const listCodes = (lists.body as Array<{ code: string }>).map((list) => list.code);
    // Other test files may add lists meanwhile; every list known before must be present.
    const snapshotCodes = new Set(
      (snapshot.body.lists as Array<{ code: string }>).map((list) => list.code),
    );
    expect(listCodes.filter((code) => !snapshotCodes.has(code))).toEqual([]);

    // Compare the list with the most items, so the check is not vacuous.
    const itemCount = (listId: string) =>
      (snapshot.body.items as Array<{ listId: string }>).filter((row) => row.listId === listId)
        .length;
    const sample = (snapshot.body.lists as Array<{ id: string; code: string }>)
      .filter((list) => listCodes.includes(list.code))
      .sort((a, b) => itemCount(b.id) - itemCount(a.id))[0];
    expect(sample).toBeDefined();
    const [metadata, items] = await Promise.all([
      request(app).get(`/api/lov/lists/${encodeURIComponent(sample!.code)}`).set(admin),
      request(app).get(`/api/lov/lists/${encodeURIComponent(sample!.code)}/items`).set(admin),
    ]);
    const byList = <T extends { listId: string; id: string }>(rows: T[]) =>
      rows
        .filter((row) => row.listId === sample!.id)
        .map((row) => row.id)
        .sort();
    const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
    // Rows that tie on sort order and label have no defined order, so compare as sets.
    expect(byList(snapshot.body.attributes)).toEqual(ids(metadata.body.attributes));
    expect(byList(snapshot.body.items)).toEqual(ids(items.body));
    expect(itemCount(sample!.id)).toBeGreaterThan(0);
    const item = snapshot.body.items.find((row: { listId: string }) => row.listId === sample!.id);
    expect(typeof item.attrs).toBe("object");
  });
});
