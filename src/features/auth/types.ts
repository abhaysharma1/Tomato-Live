import type { Request } from "express";

export type UserRole = "CUSTOMER" | "RESTAURANT" | "RIDER" | "ADMIN";

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
  rider_id?: string;
  restaurant_id?: string;
}

export type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUser;
};
