import { statSync } from "node:fs";
import { loadConfig } from "./config.ts";

// The sync loop rewrites the heartbeat at least every 30 s (its long-poll timeout).
const MAX_AGE_MS = 90_000;

try {
  const age = Date.now() - statSync(loadConfig().heartbeatFile).mtimeMs;
  process.exit(age < MAX_AGE_MS ? 0 : 1);
} catch {
  process.exit(1);
}
