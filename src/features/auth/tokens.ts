import jwt from "jsonwebtoken";
import type { Environment } from "../../config/env.js";
import type { AuthenticatedUser, UserRole } from "./types.js";

const roles = new Set<UserRole>(["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"]);

export function issueToken(user: AuthenticatedUser, env: Environment): string {
  return jwt.sign({ role: user.role }, env.JWT_SECRET, {
    algorithm: "HS256",
    subject: user.id,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    expiresIn: "1h",
  });
}

export function verifyToken(
  token: string,
  env: Environment,
): AuthenticatedUser {
  const payload = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ["HS256"],
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  });
  if (
    typeof payload === "string" ||
    !payload.sub ||
    typeof payload["role"] !== "string" ||
    !roles.has(payload["role"] as UserRole)
  ) {
    throw new Error("Invalid token claims");
  }
  return { id: payload.sub, role: payload["role"] as UserRole };
}
