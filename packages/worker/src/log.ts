import { Writable } from "node:stream";
import {
  configure,
  getLogger,
  getStreamSink,
  jsonLinesFormatter,
  type LogLevel,
  logfmtFormatter,
} from "@logtape/logtape";

export async function configureLogging(level: LogLevel, format: "text" | "json"): Promise<void> {
  await configure({
    sinks: {
      stderr: getStreamSink(Writable.toWeb(process.stderr), {
        formatter: format === "json" ? jsonLinesFormatter : logfmtFormatter,
      }),
    },
    loggers: [
      { category: ["pi-lot"], lowestLevel: level, sinks: ["stderr"] },
      { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["stderr"] },
    ],
  });
}

export const log = getLogger(["pi-lot", "worker"]);
