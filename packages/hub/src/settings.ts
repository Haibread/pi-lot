// What the owner configures by file rather than by flag: the projects of `hub.yaml`, and
// `RULES.md` next to it as the hub agent's system prompt. Read at start-up and on `/reload`.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { BranchName, WorkstationName } from "@pi-lot/protocol";
import { z } from "zod";
import { SYSTEM_PROMPT } from "./agent.ts";

export const Project = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  description: z.string().min(1).optional(),
  keywords: z.array(z.string().min(1)).default([]),
  repository: z.string().min(1).optional(),
  path: z.string().refine(isAbsolute, "expected an absolute path"),
  workstations: z.array(WorkstationName).min(1),
  baseBranch: BranchName.optional(),
  offline: z.enum(["fallback", "refuse"]).default("fallback"),
});
export type Project = z.infer<typeof Project>;

export const HubFile = z.strictObject({
  projects: z
    .array(Project)
    .default([])
    .refine((projects) => new Set(projects.map((p) => p.name)).size === projects.length, {
      message: "project names must be unique",
    }),
});
export type HubFile = z.infer<typeof HubFile>;

export interface Settings {
  projects: Project[];
  rules: string;
  rulesFile: string | null;
}

export type SettingsResult = { ok: true; settings: Settings } | { ok: false; error: string };

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function rulesPath(configFile: string): string {
  return join(dirname(configFile), "RULES.md");
}

// A missing hub.yaml declares no project, and a missing RULES.md keeps the built-in prompt.
export function loadSettings(configFile: string): SettingsResult {
  let yaml: string | null;
  let rules: string | null;
  const rulesFile = rulesPath(configFile);
  try {
    yaml = readOptional(configFile);
    rules = readOptional(rulesFile);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  let raw: unknown;
  try {
    raw = yaml === null ? {} : (Bun.YAML.parse(yaml) ?? {});
  } catch (error) {
    return { ok: false, error: `${configFile}: ${(error as Error).message}` };
  }
  const parsed = HubFile.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `${configFile}:\n${z.prettifyError(parsed.error)}` };
  }
  if (rules !== null && rules.trim() === "") {
    return { ok: false, error: `${rulesFile} is empty` };
  }
  return {
    ok: true,
    settings: {
      projects: parsed.data.projects,
      rules: rules ?? SYSTEM_PROMPT,
      rulesFile: rules === null ? null : rulesFile,
    },
  };
}
