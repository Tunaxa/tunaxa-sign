import { z } from "zod";
import { REASON_MAX_LENGTH } from "./constants";

export const ReasonBodySchema = z.object({
  reason: z.string().trim().min(1).max(REASON_MAX_LENGTH),
});
