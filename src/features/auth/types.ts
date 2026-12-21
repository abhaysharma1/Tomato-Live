import type { Request } from "express";

export type UserRole = "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
}

export type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUser;
};
