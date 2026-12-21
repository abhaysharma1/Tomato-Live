import { z } from "zod";

export const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  delivery_location: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  total_minor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
});
