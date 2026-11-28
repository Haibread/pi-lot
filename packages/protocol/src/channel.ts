import { z } from "zod";
import { Envelope, PROTOCOL_VERSION } from "./envelope.ts";
import {
  type HubCommand,
  HubCommands,
  type HubCommandType,
  type WorkerEvent,
  WorkerEvents,
  type WorkerEventType,
} from "./messages.ts";

export type Parsed<M> =
  | { ok: true; id: string; seq: number; message: M }
  | { ok: false; error: string };

function parseWith<M>(raw: string, schemas: Record<string, z.ZodType>): Parsed<M> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
  const envelope = Envelope.safeParse(json);
  if (!envelope.success) {
    return { ok: false, error: z.prettifyError(envelope.error) };
  }
  const { id, seq, type, body } = envelope.data;
  const schema = schemas[type];
  if (!schema) {
    return { ok: false, error: `unknown message type ${type}` };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, error: `${type}: ${z.prettifyError(parsed.error)}` };
  }
  return { ok: true, id, seq, message: { type, body: parsed.data } as M };
}

export function parseHubCommand(raw: string): Parsed<HubCommand> {
  return parseWith<HubCommand>(raw, HubCommands);
}

export function parseWorkerEvent(raw: string): Parsed<WorkerEvent> {
  return parseWith<WorkerEvent>(raw, WorkerEvents);
}

export class Outbox {
  #seq = 0;

  encode<M extends HubCommand<HubCommandType> | WorkerEvent<WorkerEventType>>(
    message: M,
    id: string = crypto.randomUUID(),
  ): string {
    const envelope: Envelope = {
      v: PROTOCOL_VERSION,
      id,
      seq: this.#seq++,
      type: message.type,
      body: message.body,
    };
    return JSON.stringify(envelope);
  }
}
