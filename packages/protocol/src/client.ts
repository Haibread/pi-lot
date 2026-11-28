import { z } from "zod";

export const ClientInput = z.object({
  type: z.literal("message"),
  text: z.string().min(1),
});
export type ClientInput = z.infer<typeof ClientInput>;

export const ClientOutput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reply"), text: z.string() }),
  z.object({ type: z.literal("notice"), text: z.string() }),
  z.object({ type: z.literal("queued"), position: z.number().int().positive() }),
  z.object({ type: z.literal("error"), text: z.string() }),
]);
export type ClientOutput = z.infer<typeof ClientOutput>;
