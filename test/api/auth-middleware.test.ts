import express, { type Request } from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { loadEnvironment } from "../../src/config/env.js";
import { createErrorHandler } from "../../src/shared/http/errors.js";
import {
  requireAuth,
  requireOwnership,
  requireRole,
} from "../../src/features/auth/middleware.js";
import { issueToken } from "../../src/features/auth/tokens.js";

describe("auth role and ownership guards", () => {
  const env = loadEnvironment({ NODE_ENV: "test" });
  const app = express();
  app.get(
    "/admin",
    requireAuth(env),
    requireRole("ADMIN"),
    (_request, response) => response.sendStatus(204),
  );
  app.get(
    "/users/:id",
    requireAuth(env),
    requireOwnership((req: Request): string | undefined => {
      const id = req.params["id"];
      return typeof id === "string" ? id : undefined;
    }),
    (_request, response) => response.sendStatus(204),
  );
  app.use(createErrorHandler(pino({ level: "silent" })));

  const token = (id: string, role: "ADMIN" | "CUSTOMER"): string =>
    issueToken({ id, role }, env);

  it("enforces role allowlists", async () => {
    await request(app)
      .get("/admin")
      .set("Authorization", `Bearer ${token("actor-1", "CUSTOMER")}`)
      .expect(403);
    await request(app)
      .get("/admin")
      .set("Authorization", `Bearer ${token("actor-1", "ADMIN")}`)
      .expect(204);
  });

  it("enforces resource ownership", async () => {
    await request(app)
      .get("/users/actor-1")
      .set("Authorization", `Bearer ${token("actor-1", "CUSTOMER")}`)
      .expect(204);
    const denied = await request(app)
      .get("/users/actor-2")
      .set("Authorization", `Bearer ${token("actor-1", "CUSTOMER")}`)
      .expect(403);
    expect(denied.body.error.code).toBe("FORBIDDEN");
  });
});
