import { z } from "zod";

export const askSupportSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().trim().min(1).max(1000),
});
