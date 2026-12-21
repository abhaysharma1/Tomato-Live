import type { UserRole } from "../auth/types.js";

export interface OrderActor {
  id: string;
  role: UserRole;
}

export interface CreateOrderInput {
  restaurant_id: string;
  delivery_location: { lat: number; lng: number };
  total_minor: number;
}

export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "READY"
  | "PICKED_UP"
  | "DELIVERED"
  | "CANCELLED";

export interface OrderResponse {
  id: string;
  status: OrderStatus;
  total: number;
  payment_status: string;
  dispatch_status: string;
  created_at: string;
  updated_at: string;
}

export interface StoredIdempotentResponse {
  response_status: number;
  response_body: OrderResponse;
  request_hash: Buffer;
}
