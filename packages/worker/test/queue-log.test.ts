import { afterEach, expect, test } from "bun:test";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { logQueueChange } from "../src/worker.ts";

afterEach(() => reset());

test("logs a queue crossing its thresholds at the matching level", async () => {
  const records: LogRecord[] = [];
  await configure({
    sinks: { memory: (record) => records.push(record) },
    loggers: [{ category: ["pi-lot"], lowestLevel: "debug", sinks: ["memory"] }],
  });
  logQueueChange({ peer: "hub", level: "high", size: 800, limit: 1000 });
  logQueueChange({ peer: "hub", level: "full", size: 1000, limit: 1000 });
  logQueueChange({ peer: "hub", level: "ok", size: 500, limit: 1000 });
  expect(records.map((r) => [r.level, r.message.join("")])).toEqual([
    ["warning", "hub.queue.high"],
    ["error", "hub.queue.full"],
    ["info", "hub.queue.recovered"],
  ]);
});
