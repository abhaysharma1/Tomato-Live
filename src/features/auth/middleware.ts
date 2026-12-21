import type { Request, RequestHandler } from "express";
import { AppError } from "../../shared/http/errors.js";
import type { AuthenticatedRequest, UserRole } from "./types.js";
import { verifyToken } from "./tokens.js";
import type { Environment } from "../../config/env.js";

export function requireAuth(env: Environment): RequestHandler {
  return (request, _response, next) => {
    const authorization = request.header("authorization");
    const match = authorization?.match(/^Bearer ([^\s]+)$/);
    if (!match) {
      next(
        new AppError(401, "UNAUTHORIZED", "A valid bearer token is required"),
      );
      return;
    }
    try {
      const token = match[1];
      if (!token) throw new Error("Missing bearer token");
      (request as AuthenticatedRequest).auth = verifyToken(token, env);
      next();
    } catch {
      next(
        new AppError(401, "UNAUTHORIZED", "Bearer token is invalid or expired"),
      );
    }
  };
}

export function requireRole(...allowed: UserRole[]): RequestHandler {
  return (request, _response, next) => {
    const authRequest = request as AuthenticatedRequest;
    if (!authRequest.auth) {
      next(new AppError(401, "UNAUTHORIZED", "Authentication is required"));
    } else if (!allowed.includes(authRequest.auth.role)) {
      next(new AppError(403, "FORBIDDEN", "This role is not permitted"));
    } else {
      next();
    }
  };
}

export function requireOwnership(
  ownerId: (request: Request) => string | undefined,
): RequestHandler {
  return (request, _response, next) => {
    const authRequest = request as AuthenticatedRequest;
    if (!authRequest.auth) {
      next(new AppError(401, "UNAUTHORIZED", "Authentication is required"));
    } else if (ownerId(request) !== authRequest.auth.id) {
      next(new AppError(403, "FORBIDDEN", "Resource access is not permitted"));
    } else {
      next();
    }
  };
}
