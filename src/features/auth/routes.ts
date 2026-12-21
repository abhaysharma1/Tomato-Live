import { Router } from "express";
import { z } from "zod";
import type { Pool } from "pg";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { requireAuth } from "./middleware.js";
import { AuthService } from "./service.js";
import type { AuthenticatedRequest } from "./types.js";

const registerSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(72),
  display_name: z.string().trim().min(1).max(200),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(72),
});

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(100),
  restaurants: z.number().int().min(0).max(50),
  customers: z.number().int().min(0).max(100),
  near: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10),
});

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(400, "INVALID_INPUT", "Request body is invalid");
  }
  return parsed.data;
}

export function authRoutes(pool: Pool, env: Environment): Router {
  const router = Router();
  const service = new AuthService(pool, env);

  router.post("/auth/register", async (request, response) => {
    const body = parseBody(registerSchema, request.body);
    const result = await service.registerCustomer({
      email: body.email,
      password: body.password,
      displayName: body.display_name,
    });
    response.status(201).json(result);
  });

  router.post("/auth/login", async (request, response) => {
    const body = parseBody(loginSchema, request.body);
    response.status(200).json(await service.login(body.email, body.password));
  });

  router.get("/auth/me", requireAuth(env), (request, response) => {
    response.json((request as AuthenticatedRequest).auth);
  });

  if (env.ENABLE_EVAL_ENDPOINTS) {
    router.post("/eval/actors", async (request, response) => {
      const body = parseBody(actorsSchema, request.body);
      const result = await service.provisionActors({
        riders: body.riders,
        restaurants: body.restaurants,
        customers: body.customers,
        near: body.near,
        riderCapacity: body.rider_capacity,
      });
      response.status(201).json(result);
    });
  }

  return router;
}
