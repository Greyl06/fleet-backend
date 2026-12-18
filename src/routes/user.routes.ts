import { Router, Request, Response } from "express";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../db/connection.js";
import { users, localCredentials } from "../db/schema.js";
import { requirePermission } from "../middleware/auth.js";
import { sendError } from "../http/errors.js";
import { parseBody, requireUuid } from "../http/validation.js";
import { mapInternalRole } from "../auth/abilities.js";
import { z } from "zod";

const knownRole = z
  .string()
  .trim()
  .refine((role) => mapInternalRole(role) !== null, "is not a recognised role");

const userFields = {
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().toLowerCase().email().max(320),
  role: knownRole,
  department: z.string().trim().min(1).max(200),
  status: z.enum(["active", "inactive", "suspended"]),
};

const createUserSchema = z.object({
  name: userFields.name,
  email: userFields.email,
  role: userFields.role.default("driver"),
  department: userFields.department.default("Fleet Operations"),
  status: userFields.status.default("active"),
});

const updateUserSchema = z.object(userFields).partial();

export const userRouter = Router();

userRouter.get(
  "/drivers",
  requirePermission("read", "Vehicle"),
  async (_req: Request, res: Response) => {
    try {
      const list = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(and(eq(users.role, "driver"), eq(users.status, "active")))
        .orderBy(asc(users.name));
      res.json(list);
    } catch (err: unknown) {
      sendError(res, err);
    }
  },
);

userRouter.use(requirePermission("manage", "all"));

// GET /api/users - List all users
userRouter.get("/", async (_req: Request, res: Response) => {
  try {
    const list = await db.select().from(users);
    const credentials = await db.select({ userId: localCredentials.userId }).from(localCredentials);
    const localUsers = new Set(credentials.map((credential) => credential.userId));
    res.json(list.map((user) => ({ ...user, hasLocalPassword: localUsers.has(user.id) })));
  } catch (err: unknown) {
    sendError(res, err);
  }
});

// POST /api/users - Create new user
userRouter.post("/", async (req: Request, res: Response) => {
  try {
    const { name, email, role, department, status } = parseBody(createUserSchema, req.body);

    const [created] = await db
      .insert(users)
      .values({
        name,
        email,
        role,
        department,
        status,
        lastActive: new Date(),
      })
      .returning();

    res.status(201).json(created);
  } catch (err: unknown) {
    sendError(res, err);
  }
});

// PUT /api/users/:id - Update user
userRouter.put("/:id", async (req: Request, res: Response) => {
  try {
    const { name, email, role, department, status } = parseBody(updateUserSchema, req.body);
    const [updated] = await db
      .update(users)
      .set({
        name,
        email,
        role,
        department,
        status,
        updatedAt: new Date(),
      })
      .where(eq(users.id, requireUuid(req.params.id, "User id")))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    res.json(updated);
  } catch (err: unknown) {
    sendError(res, err);
  }
});

// DELETE /api/users/:id - Delete user
userRouter.delete("/:id", async (req: Request, res: Response) => {
  try {
    await db.delete(users).where(eq(users.id, String(req.params.id)));
    res.json({
      message: "User deleted successfully",
      id: String(req.params.id),
    });
  } catch (err: unknown) {
    sendError(res, err);
  }
});
