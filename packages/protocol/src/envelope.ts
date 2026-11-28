import { z } from "zod";

export const PROTOCOL_VERSION = 1;

export const Envelope = z.object({
  v: z.literal(PROTOCOL_VERSION),
  id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  type: z.string().min(1),
  body: z.unknown(),
});

export type Envelope = z.infer<typeof Envelope>;
