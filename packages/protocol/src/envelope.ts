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

export type DecodeResult = { ok: true; envelope: Envelope } | { ok: false; error: string };

export function decodeEnvelope(raw: string): DecodeResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
  const parsed = Envelope.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: z.prettifyError(parsed.error) };
  }
  return { ok: true, envelope: parsed.data };
}

export function encodeEnvelope(envelope: Envelope): string {
  return JSON.stringify(envelope);
}
